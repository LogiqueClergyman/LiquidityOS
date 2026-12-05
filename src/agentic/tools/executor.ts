/**
 * Per-session tool execution (research/13 §2, §5): ordinals `t<n>`, the investigation budget (`left` in every
 * envelope, TOOL_BUDGET_EXHAUSTED), the memory-tool sub-budget, DUPLICATE_CALL (identical name + canonical args:
 * answered without running and not charged), seeds sha256(sessionId ‖ ordinal ‖ canonical(args)), error envelopes
 * (ARGS_INVALID_JSON / ARGS_SCHEMA / UNKNOWN_ALIAS / ARG_RANGE / UNKNOWN_TOOL charged; INTERNAL and budget/duplicate
 * answers not charged), anonymization + display rounding + the 4,000-char cap with deterministic truncation.
 *
 * The parse + run step goes through a `ToolInvoker`: `directInvoker` (in-process) or the Hedera Agent Kit runner
 * (src/adapters/agentkit/agent-plugin.ts), which executes the same tools through the kit's tool pipeline with a
 * per-session call-limit policy. Both produce byte-identical envelopes.
 */
import { sha256Hex } from '../../lib/hash.ts';
import type { MemoryReader, SessionSnapshot, ToolContext, ToolEnvelope, ToolErrorCode, AgentDecision } from '../contract.ts';
import { anonymizeString, anonymizeValue } from '../session/anonymize.ts';
import { jcs, renderCapped } from '../session/canonical.ts';
import { TOOL_NAMES } from './registry.ts';
import type { EvaluatedCall, ImplResult, ToolDef } from './types.ts';

export interface ToolCallRequest {
  toolUseId: string;
  name: string;
  /** Parsed input as delivered by the provider (Anthropic object; OpenAI: ignored when `rawArguments` is present). */
  input: unknown;
  /** OpenAI-compatible: the raw `function.arguments` string (the source of truth; JSON errors → ARGS_INVALID_JSON). */
  rawArguments?: string;
}

export type InvokeOutcome =
  | { kind: 'parse_error'; err: ToolErrorCode; hint: string }
  | { kind: 'result'; parsed: unknown; result: ImplResult }
  /** Blocked by a pre-execution policy (Agent Kit session call-limit policy). */
  | { kind: 'blocked'; reason: string }
  /** The tool threw (our bug): INTERNAL, not charged. */
  | { kind: 'internal'; message: string };

export interface ToolInvoker {
  readonly name: string;
  invoke(tool: ToolDef, ctx: ToolContext, args: unknown): Promise<InvokeOutcome>;
  /** Release resources (e.g. the Agent Kit runner's offline client). Called by runSession for invokers it created. */
  close?(): void;
}

/** In-process parse + run. */
export const directInvoker: ToolInvoker = {
  name: 'direct',
  async invoke(tool, ctx, args) {
    const p = tool.parse(args);
    if (!p.ok) return { kind: 'parse_error', err: p.err, hint: p.hint };
    try {
      return { kind: 'result', parsed: p.value, result: tool.run(ctx, p.value) };
    } catch (e) {
      return { kind: 'internal', message: e instanceof Error ? e.message : String(e) };
    }
  },
};

/** sha256(sessionId ‖ ordinal ‖ canonical(args)), '|'-separated. Monte Carlo tools seed from it. */
export function deriveSeed(sessionId: string, ordinal: number, args: unknown): string {
  return sha256Hex(`${sessionId}|${ordinal}|${jcs(args)}`);
}

export interface ToolCallOutcome {
  ordinal: number;
  id: string;
  toolUseId: string;
  name: string;
  /** The model's input as received (JSON value; the raw string when it was not valid JSON). Aliased. */
  input: unknown;
  seed: string;
  terminal: boolean;
  /** Investigation calls: the envelope sent back. Terminal calls: undefined (the loop builds the validation result). */
  envelope?: ToolEnvelope;
  /** Exact `tool_result` content (canonical JSON). Terminal: set by `completeTerminal`. */
  content: string;
  isError: boolean;
  charged: boolean;
  outputHash: string;
  /** Terminal only: the parsed decision (real keys) or the parse failure. */
  decision?: { ok: true; value: AgentDecision } | { ok: false; err: ToolErrorCode; hint: string };
  /** Investigation calls that ran: the parsed input (real keys). */
  parsed?: unknown;
}

export interface ToolSessionOptions {
  snap: SessionSnapshot;
  tools: readonly ToolDef[];
  memory: MemoryReader;
  maxInvestigationCalls: number;
  maxMemoryCalls?: number;
  invoker?: ToolInvoker;
}

const HINT_MAX = 300;

export class ToolSession {
  readonly snap: SessionSnapshot;
  readonly maxInvestigationCalls: number;
  readonly maxMemoryCalls: number;
  invoker: ToolInvoker;
  readonly toolDefs: readonly ToolDef[];
  private readonly tools: Map<string, ToolDef>;
  private readonly memory: MemoryReader;
  private readonly executed = new Map<string, string>(); // name|jcs(args) → first id
  ordinal = 0;
  charged = 0;
  memoryCalls = 0;
  readonly calls: ToolCallOutcome[] = [];
  readonly evaluations: EvaluatedCall[] = [];
  /** Model-visible content by call id ('t<n>'). */
  readonly outputs: Record<string, string> = {};

  constructor(opts: ToolSessionOptions) {
    this.snap = opts.snap;
    this.maxInvestigationCalls = opts.maxInvestigationCalls;
    this.maxMemoryCalls = opts.maxMemoryCalls ?? 3;
    this.invoker = opts.invoker ?? directInvoker;
    this.toolDefs = [...opts.tools];
    this.tools = new Map(opts.tools.map((t) => [t.name, t]));
    this.memory = opts.memory;
  }

  get left(): number {
    return Math.max(0, this.maxInvestigationCalls - this.charged);
  }

  /** Why a further investigation call of `name` would be refused now (null = allowed). Shared with the Agent Kit policy. */
  budgetBlock(name: string): string | null {
    if (this.charged >= this.maxInvestigationCalls) return 'investigation budget used: call submit_decision now';
    const t = this.tools.get(name);
    if (t?.memoryTool && this.memoryCalls >= this.maxMemoryCalls) return `memory-tool budget (${this.maxMemoryCalls}) used`;
    return null;
  }

  isTerminal(name: string): boolean {
    return this.tools.get(name)?.terminal ?? false;
  }

  private context(ordinal: number, seed: string): ToolContext {
    return { snap: this.snap, ordinal, seed, memory: this.memory };
  }

  private finish(base: Omit<ToolCallOutcome, 'content' | 'isError' | 'outputHash' | 'envelope'>, envelope: ToolEnvelope): ToolCallOutcome {
    const content = jcs(envelope);
    const out: ToolCallOutcome = { ...base, envelope, content, isError: !envelope.ok, outputHash: sha256Hex(content) };
    this.calls.push(out);
    this.outputs[out.id] = content;
    return out;
  }

  private errorEnvelope(id: string, err: ToolErrorCode, hint: string): ToolEnvelope {
    return { ok: false, id, left: this.left, err, hint: anonymizeString(hint).slice(0, HINT_MAX) };
  }

  private okEnvelope(id: string, data: unknown, maxChars: number): ToolEnvelope {
    const anon = anonymizeValue(data);
    const overhead = jcs({ data: null, id, left: this.left, ok: true, truncated: true }).length - 'null'.length;
    const capped = renderCapped(anon, Math.max(16, maxChars - overhead));
    return capped.truncated ? { ok: true, id, left: this.left, data: capped.value, truncated: true } : { ok: true, id, left: this.left, data: capped.value };
  }

  /** Execute one tool call (sequentially; never throws for model mistakes). */
  async execute(req: ToolCallRequest): Promise<ToolCallOutcome> {
    this.ordinal += 1;
    const ordinal = this.ordinal;
    const id = `t${ordinal}`;
    let args: unknown = req.input;
    let jsonError = false;
    if (req.rawArguments !== undefined) {
      try {
        args = JSON.parse(req.rawArguments) as unknown;
      } catch {
        args = req.rawArguments;
        jsonError = true;
      }
    }
    const seed = deriveSeed(this.snap.sessionId, ordinal, args);
    const base = { ordinal, id, toolUseId: req.toolUseId, name: req.name, input: args, seed };

    // ── terminal tool: parse only (validation is the loop's job) ──
    if (this.isTerminal(req.name)) {
      const tool = this.tools.get(req.name) as ToolDef;
      let decision: ToolCallOutcome['decision'];
      if (jsonError) decision = { ok: false, err: 'ARGS_INVALID_JSON', hint: 'arguments are not valid JSON' };
      else {
        const inv = await this.invoker.invoke(tool, this.context(ordinal, seed), args);
        if (inv.kind === 'result' && inv.result.ok) decision = { ok: true, value: inv.result.data as AgentDecision };
        else if (inv.kind === 'parse_error') decision = { ok: false, err: inv.err, hint: inv.hint };
        else if (inv.kind === 'result' && !inv.result.ok) decision = { ok: false, err: inv.result.err, hint: inv.result.hint };
        else decision = { ok: false, err: 'INTERNAL', hint: 'internal error' };
      }
      const out: ToolCallOutcome = { ...base, terminal: true, charged: false, content: '', isError: false, outputHash: '', decision };
      this.calls.push(out);
      return out;
    }

    const inv = { ...base, terminal: false };
    // ── budget (not charged) ──
    if (this.charged >= this.maxInvestigationCalls) {
      return this.finish({ ...inv, charged: false }, this.errorEnvelope(id, 'TOOL_BUDGET_EXHAUSTED', 'TOOL_BUDGET_EXHAUSTED: call submit_decision now'));
    }
    // ── model mistakes before execution (charged) ──
    if (jsonError) {
      this.charged += 1;
      return this.finish({ ...inv, charged: true }, this.errorEnvelope(id, 'ARGS_INVALID_JSON', 'arguments are not valid JSON; send one JSON object'));
    }
    const tool = this.tools.get(req.name);
    if (!tool) {
      this.charged += 1;
      return this.finish({ ...inv, charged: true }, this.errorEnvelope(id, 'UNKNOWN_TOOL', `unknown tool; use one of ${[...this.tools.keys()].join(', ')}`));
    }
    // ── duplicate (not charged) ──
    const key = `${req.name}|${jcs(args)}`;
    const first = this.executed.get(key);
    if (first !== undefined) {
      return this.finish({ ...inv, charged: false }, this.errorEnvelope(id, 'DUPLICATE_CALL', `identical to ${first}: reuse that result`));
    }
    // ── memory sub-budget (not charged) ──
    if (tool.memoryTool && this.memoryCalls >= this.maxMemoryCalls) {
      return this.finish({ ...inv, charged: false }, this.errorEnvelope(id, 'TOOL_BUDGET_EXHAUSTED', `memory-tool budget (${this.maxMemoryCalls}) used`));
    }

    const res = await this.invoker.invoke(tool, this.context(ordinal, seed), args);
    if (res.kind === 'blocked') {
      return this.finish({ ...inv, charged: false }, this.errorEnvelope(id, 'TOOL_BUDGET_EXHAUSTED', 'TOOL_BUDGET_EXHAUSTED: call submit_decision now'));
    }
    if (res.kind === 'internal' || (res.kind === 'result' && !res.result.ok && res.result.err === 'INTERNAL')) {
      return this.finish({ ...inv, charged: false }, this.errorEnvelope(id, 'INTERNAL', 'internal error (not charged); try another call'));
    }
    this.executed.set(key, id);
    this.charged += 1;
    if (tool.memoryTool) this.memoryCalls += 1;
    if (res.kind === 'parse_error') return this.finish({ ...inv, charged: true }, this.errorEnvelope(id, res.err, res.hint));
    if (!res.result.ok) return this.finish({ ...inv, charged: true, parsed: res.parsed }, this.errorEnvelope(id, res.result.err, res.result.hint));
    if (req.name === TOOL_NAMES.EVALUATE_TARGET) {
      const p = res.parsed as { target: EvaluatedCall['target']; rule: EvaluatedCall['rule'] };
      this.evaluations.push({ ordinal, id, target: p.target, rule: p.rule, seed, data: res.result.data });
    }
    return this.finish({ ...inv, charged: true, parsed: res.parsed }, this.okEnvelope(id, res.result.data, tool.maxOutputChars));
  }

  /** Record the content sent back for a terminal call (validation result); returns the updated outcome. */
  completeTerminal(call: ToolCallOutcome, content: string, isError: boolean): ToolCallOutcome {
    call.content = content;
    call.isError = isError;
    call.outputHash = sha256Hex(content);
    this.outputs[call.id] = content;
    return call;
  }
}
