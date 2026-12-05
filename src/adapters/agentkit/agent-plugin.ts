/**
 * `liquidityos-agent` — the agent session's 12 tools as a Hedera Agent Kit v4 plugin (research/14 §6 "hybrid": our own
 * thin loop; the tools are real Agent Kit tools run through the kit's tool runner; no LangChain at runtime).
 *
 * - Investigation tools are `BaseQueryTool`s (toolType 'query', no secondary action); `submit_decision` is a `BaseTool`
 *   (toolType 'other') whose core action only parses — validation stays in the loop. Nothing here can sign or submit:
 *   execution of an accepted decision keeps using `liquidityos-saucerswap` + `ExecutorStrategy`.
 * - Lifecycle (installed 4.2.0 `BaseTool.execute`): [pre hooks] → normalizeParams (= the tool's strict zod parse +
 *   alias resolution; never throws, parse failures are returned as data so the model gets ARGS_SCHEMA / UNKNOWN_ALIAS /
 *   ARG_RANGE) → coreAction (= the pure `run` on the frozen snapshot) → no secondary action → [post hooks].
 * - `SessionCallLimitPolicy` (`AbstractPolicy`, pre stage) mirrors the loop's investigation budget (and the memory-tool
 *   sub-budget) from the shared session state; a block surfaces as `raw.status:'ERROR'` and is answered with
 *   TOOL_BUDGET_EXHAUSTED (not charged).
 * - `AgentKitToolRunner` is a `ToolInvoker`: it discovers the plugin's tools with `ToolDiscovery`, builds a
 *   `HederaAgentAPI` (client with a ledger id, no operator: nothing can be signed; no network call is made by these
 *   tools) and dispatches every call with `api.run(method, args)` — the kit's own runner. The loop records the
 *   transcript itself (kit hooks skip post stages on failures, research/14 §4.1). Envelopes are byte-identical to the
 *   in-process runner (the JSON round trip of `api.run` is invisible after canonical rendering).
 */
import {
  AbstractPolicy,
  BaseQueryTool,
  BaseTool,
  HederaAgentAPI,
  TOOL_TYPE,
  ToolDiscovery,
  type AbstractHook,
  type Context,
  type Plugin,
  type PreToolExecutionParams,
  type Tool,
} from '@hashgraph/hedera-agent-kit';
import { Client } from '@hiero-ledger/sdk';
import type { z } from 'zod';
import type { ToolContext } from '../../agentic/contract.ts';
import type { InvokeOutcome, ToolInvoker, ToolSession } from '../../agentic/tools/executor.ts';
import type { ImplResult, ToolDef, ToolParseResult } from '../../agentic/tools/types.ts';

export const AGENT_PLUGIN_NAME = 'liquidityos-agent';
export const AGENT_PLUGIN_VERSION = '0.1.0';
const BLOCK_MARKER = 'blocked by policy';

/** Per-session state read by the kit tools and the policy (sessions are sequential: one current call at a time). */
export interface AgentPluginSession {
  readonly tools: readonly ToolDef[];
  /** Context of the call being executed (set by the runner around `api.run`). */
  current: ToolContext | null;
  /** Why a further call of `method` must be refused now (null = allowed) — shared with the loop's ToolSession. */
  budgetBlock(method: string): string | null;
}

interface KitRaw {
  status?: string;
  error?: string;
  parseError?: { err: string; hint: string };
  parsed?: unknown;
  result?: ImplResult;
}

async function coreFor(def: ToolDef, session: AgentPluginSession, parsed: ToolParseResult<unknown>): Promise<{ raw: KitRaw; humanMessage: string }> {
  if (!parsed.ok) return { raw: { parseError: { err: parsed.err, hint: parsed.hint } }, humanMessage: `${def.name}: ${parsed.err}` };
  const ctx = session.current;
  if (!ctx) throw new Error(`${def.name}: no session call context`);
  const result = def.run(ctx, parsed.value);
  return { raw: { parsed: parsed.value, result }, humanMessage: result.ok ? `${def.name}: ok` : `${def.name}: ${result.err}` };
}

function quietError(name: string, error: unknown): { raw: KitRaw; humanMessage: string } {
  const message = `Failed to execute ${name}${error instanceof Error ? `: ${error.message}` : ''}`;
  return { raw: { status: 'ERROR', error: message }, humanMessage: message }; // no console noise (BaseTool logs by default)
}

/** Read-only investigation tool. */
export class AgentQueryTool extends BaseQueryTool {
  readonly method: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodObject;

  constructor(
    private readonly def: ToolDef,
    private readonly session: AgentPluginSession,
  ) {
    super();
    this.method = def.name;
    this.name = def.name;
    this.description = def.description;
    this.parameters = def.zodSchema;
  }

  async normalizeParams(params: unknown): Promise<ToolParseResult<unknown>> {
    return this.def.parse(params);
  }

  async coreAction(parsed: ToolParseResult<unknown>): Promise<{ raw: KitRaw; humanMessage: string }> {
    return coreFor(this.def, this.session, parsed);
  }

  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }

  override async handleError(error: unknown): Promise<{ raw: KitRaw; humanMessage: string }> {
    return quietError(this.name, error);
  }
}

/** The terminal `submit_decision` tool: parses only (the loop validates). */
export class AgentTerminalTool extends BaseTool {
  readonly method: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodObject;
  override toolType = TOOL_TYPE.OTHER;

  constructor(
    private readonly def: ToolDef,
    private readonly session: AgentPluginSession,
  ) {
    super();
    this.method = def.name;
    this.name = def.name;
    this.description = def.description;
    this.parameters = def.zodSchema;
  }

  async normalizeParams(params: unknown): Promise<ToolParseResult<unknown>> {
    return this.def.parse(params);
  }

  async coreAction(parsed: ToolParseResult<unknown>): Promise<{ raw: KitRaw; humanMessage: string }> {
    return coreFor(this.def, this.session, parsed);
  }

  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }

  override async handleError(error: unknown): Promise<{ raw: KitRaw; humanMessage: string }> {
    return quietError(this.name, error);
  }
}

/** Pre-stage policy: blocks an investigation call when the session's budget (or memory sub-budget) is used up. */
export class SessionCallLimitPolicy extends AbstractPolicy {
  readonly name = 'liquidityos-session-call-limit';
  readonly description = 'caps the investigation tool calls of one agent session';
  readonly relevantTools: string[];

  constructor(private readonly session: AgentPluginSession) {
    super();
    this.relevantTools = session.tools.filter((t) => t.investigation).map((t) => t.name);
  }

  protected override shouldBlockPreToolExecution(_params: PreToolExecutionParams, method: string): boolean {
    return this.session.budgetBlock(method) !== null;
  }
}

/** The plugin (Hedera Agent Kit `Plugin`): one instance per session (its tools read the session's frozen snapshot). */
export function liquidityOsAgentPlugin(session: AgentPluginSession): Plugin {
  return {
    name: AGENT_PLUGIN_NAME,
    version: AGENT_PLUGIN_VERSION,
    description: 'LiquidityOS agent session tools: read-only analysis of a frozen snapshot, memory reads, and the terminal submit_decision (no transactions).',
    tools: (_context: Context): Tool[] => session.tools.map((def) => (def.terminal ? new AgentTerminalTool(def, session) : new AgentQueryTool(def, session))),
  };
}

export interface AgentKitRunnerOptions {
  tools: readonly ToolDef[];
  budgetBlock: (method: string) => string | null;
  /** A client with a ledger id (no operator needed). Default: an offline `Client.forTestnet()` closed by `close()`. */
  client?: Client;
  /** Extra hooks after the call-limit policy (e.g. audit hooks). */
  extraHooks?: AbstractHook[];
}

/** `ToolInvoker` that runs every call through the kit's tool runner (`HederaAgentAPI.run`). */
export class AgentKitToolRunner implements ToolInvoker {
  /** Recorded in the transcript header (venue-neutral wording: the transcript holds anonymized content only). */
  readonly name = 'agent-kit:liquidityos-agent';
  readonly api: HederaAgentAPI;
  readonly session: AgentPluginSession;
  readonly policy: SessionCallLimitPolicy;
  readonly discovered: string[];
  private readonly ownsClient: boolean;
  private readonly client: Client;

  constructor(opts: AgentKitRunnerOptions) {
    this.session = { tools: opts.tools, current: null, budgetBlock: opts.budgetBlock };
    this.policy = new SessionCallLimitPolicy(this.session);
    const context: Context = { hooks: [this.policy, ...(opts.extraHooks ?? [])] };
    const configuration = { plugins: [liquidityOsAgentPlugin(this.session)], tools: opts.tools.map((t) => t.name), context };
    const tools = ToolDiscovery.createFromConfiguration(configuration).getAllTools(context, configuration);
    this.discovered = tools.map((t) => `${t.method}:${t.toolType ?? 'other'}`);
    this.ownsClient = opts.client === undefined;
    this.client = opts.client ?? Client.forTestnet();
    this.api = new HederaAgentAPI(this.client, context, tools);
  }

  async invoke(tool: ToolDef, ctx: ToolContext, args: unknown): Promise<InvokeOutcome> {
    this.session.current = ctx;
    try {
      const text = await this.api.run(tool.name, args);
      const out = JSON.parse(text) as { raw?: KitRaw };
      const raw = out.raw ?? {};
      if (raw.status === 'ERROR') {
        const msg = raw.error ?? '';
        return msg.includes(BLOCK_MARKER) ? { kind: 'blocked', reason: msg } : { kind: 'internal', message: msg };
      }
      if (raw.parseError) return { kind: 'parse_error', err: raw.parseError.err as never, hint: raw.parseError.hint };
      if (raw.result) return { kind: 'result', parsed: raw.parsed, result: raw.result };
      return { kind: 'internal', message: 'unexpected kit tool output' };
    } catch (e) {
      return { kind: 'internal', message: e instanceof Error ? e.message : String(e) };
    } finally {
      this.session.current = null;
    }
  }

  close(): void {
    if (this.ownsClient) this.client.close();
  }
}

/** Factory for `runSession({ invoker })`: the session's tools run through the Agent Kit plugin with its call-limit policy. */
export function agentKitInvoker(opts: { client?: Client; extraHooks?: AbstractHook[]; onCreate?: (r: AgentKitToolRunner) => void } = {}): (s: ToolSession) => ToolInvoker {
  return (s: ToolSession) => {
    const runner = new AgentKitToolRunner({
      tools: s.toolDefs,
      budgetBlock: (m) => s.budgetBlock(m),
      ...(opts.client ? { client: opts.client } : {}),
      ...(opts.extraHooks ? { extraHooks: opts.extraHooks } : {}),
    });
    opts.onCreate?.(runner);
    return runner;
  };
}
