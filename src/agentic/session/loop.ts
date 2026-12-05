/**
 * The agent session loop — our own thin tool loop (research/13 §2 state machine, research/14 §6 hybrid design).
 *
 *   briefing (anonymized, rendered once) → [request: budget.reserve(worst case) → provider.send → settle]
 *     refusal → HOLD_REFUSAL · max_tokens → HOLD_TRUNCATED · send error → HOLD_LLM_ERROR · other stop w/o calls → HOLD_LLM_ERROR
 *     tool_use (investigation) → executed in order, sequentially (budget `left` in every envelope; extra calls beyond
 *       the budget answered TOOL_BUDGET_EXHAUSTED; DUPLICATE_CALL from cache, not charged; errors as is_error results)
 *     tool_use submit_decision → injected validateProposal → ACCEPTED/HOLD (end, nothing more is sent)
 *       | rejected: 1st → is_error result with codes + numbers → loop (one retry) · 2nd → HOLD_REJECTED
 *     end_turn without a tool call → 1st: the static nudge → loop · 2nd: HOLD_NO_TERMINAL
 *   request # > maxRequests → HOLD_STEP_LIMIT; reservation denied / input or session-output limit → HOLD_BUDGET.
 *
 * The conversation is append-only and built once: `system` and `tools` are byte-identical across requests, assistant
 * turns are appended verbatim (`raw`), the briefing is anonymized before the first send (prefix check, caching).
 * Tool calls run through the `liquidityos-agent` Hedera Agent Kit plugin by default (src/adapters/agentkit/agent-plugin.ts);
 * the loop records the transcript itself (Agent Kit hooks skip post-call stages on failures; research/14 §4.1).
 */
import { agentKitInvoker } from '../../adapters/agentkit/agent-plugin.ts';
import { LlmProviderError, addUsage, emptyUsage, type LlmUsage } from '../../agent/llm/types.ts';
import type { ReserveMeta, SettleMeta } from '../../agent/budget.ts';
import { sha256Hex } from '../../lib/hash.ts';
import {
  DEFAULT_SESSION_LIMITS,
  type AgentDecision,
  type LoopMessage,
  type LoopRequest,
  type LoopResponse,
  type LoopToolDef,
  type LoopUserPart,
  type SessionEnd,
  type SessionLimits,
  type SessionOutcome,
  type SessionSnapshot,
  type ToolLoopProvider,
  type ValidationResult,
} from '../contract.ts';
import { providerLastExchange, providerSettings } from '../llm/types.ts';
import { ToolSession, type ToolCallOutcome, type ToolInvoker } from '../tools/executor.ts';
import { createAgentTools } from '../tools/registry.ts';
import type { ToolDef, ToolImpls } from '../tools/types.ts';
import { ALIAS_MAP_HASH, anonymizeString, anonymizeValue, poolAlias } from './anonymize.ts';
import { renderBriefing, ruleForModel } from './briefing.ts';
import { formatForDisplay, jcs } from './canonical.ts';
import { canonicalTools, NUDGE_TEXT, promptVersion, SYSTEM_PROMPT, systemHash, toolsHash } from './prompt.ts';
import { publicBlocks, publicMessage, Transcript, type ControlEvent } from './transcript.ts';

/** The subset of `LlmBudget` the loop uses (reserve → settle per request). */
export interface SessionBudget {
  reserve(worstCaseUsd: number, meta?: ReserveMeta): string | null;
  settle(token: string, actualUsd: number, meta: SettleMeta): void;
}

export interface RunSessionOptions {
  snap: SessionSnapshot;
  provider: ToolLoopProvider;
  impls: ToolImpls;
  /** USD budget (LlmBudget); null/undefined = no USD budget (verify, tests). */
  budget?: SessionBudget | null;
  limits?: Partial<SessionLimits>;
  /** Memory-tool calls per session (default 3). */
  maxMemoryCalls?: number;
  /** TTL of the static prefix breakpoint; default '1h' in replay, '5m' live (research/13 §6). */
  staticCacheTtl?: '5m' | '1h';
  /**
   * How tool calls are executed. Default 'agent-kit': through the `liquidityos-agent` Hedera Agent Kit plugin and the
   * kit's tool runner with the session call-limit policy (offline client; pass `agentKitInvoker({ client })` to reuse
   * one). 'direct' = in-process. Both produce byte-identical tool outputs; the runner name is in the transcript header.
   */
  invoker?: 'agent-kit' | 'direct' | ToolInvoker | ((session: ToolSession) => ToolInvoker);
  /** Per-request timeout passed to the provider. */
  requestTimeoutMs?: number;
  /** Tool set override (default: createAgentTools(impls)). */
  tools?: ToolDef[];
  codeVersion?: string | null;
}

export interface SessionRunResult {
  outcome: SessionOutcome;
  transcript: Transcript;
  briefing: string;
  /** sha256 of the exact request bytes, in order. */
  requestBodyHashes: string[];
  /** The final conversation (append-only). */
  messages: LoopMessage[];
  validations: ValidationResult[];
}

export function forcedHold(end: SessionEnd): AgentDecision {
  return { decision: 'HOLD', target: null, rule: null, justification: `forced HOLD: ${end}`, cites: [], confidence: 'low', memory: null };
}

/** Model-form (aliased) decision for the transcript. */
export function decisionForTranscript(d: AgentDecision): Record<string, unknown> {
  return {
    decision: d.decision,
    target: d.target
      ? { legs: d.target.legs.map((l) => ({ pool: poolAlias(l.pool), widthPct: l.widthPct, fracNav: l.fracNav })), ...(d.target.idleUsdShare !== undefined && d.target.idleUsdShare !== null ? { idleUsdShare: d.target.idleUsdShare } : {}) }
      : null,
    rule: d.rule ? ruleForModel(d.rule) : null,
    justification: anonymizeString(d.justification),
    cites: d.cites,
    confidence: d.confidence,
  };
}

function settleStatus(stop: LoopResponse['stopReason']): SettleMeta['status'] {
  if (stop === 'refusal') return 'refusal';
  if (stop === 'max_tokens') return 'truncated';
  if (stop === 'other') return 'error';
  return 'ok';
}

const REJECT_HINT_1 = 'Rejected. Fix the proposal (evaluate the fixed target first) or submit HOLD; one attempt left.';
const REJECT_HINT_2 = 'Rejected again: the session ends with HOLD.';

export async function runSession(opts: RunSessionOptions): Promise<SessionRunResult> {
  const created: { invoker: ToolInvoker | null } = { invoker: null };
  try {
    return await runSessionInner(opts, created);
  } finally {
    created.invoker?.close?.();
  }
}

async function runSessionInner(opts: RunSessionOptions, created: { invoker: ToolInvoker | null }): Promise<SessionRunResult> {
  const { snap, provider, impls } = opts;
  const limits: SessionLimits = { ...DEFAULT_SESSION_LIMITS, ...opts.limits };
  const maxMemoryCalls = opts.maxMemoryCalls ?? 3;
  const staticCacheTtl = opts.staticCacheTtl ?? (snap.mode === 'replay' ? '1h' : '5m');
  const budget = opts.budget ?? null;

  // ── built ONCE per session (prefix check): tools, system, briefing ──
  const tools = opts.tools ?? createAgentTools(impls);
  const loopTools: LoopToolDef[] = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputJsonSchema, strict: true }));
  const system = SYSTEM_PROMPT;
  const toolsJson = canonicalTools(loopTools);
  const pv = promptVersion(loopTools, system);
  const briefing = renderBriefing(snap, { maxInvestigationCalls: limits.maxInvestigationCalls, maxMemoryCalls });

  const session = new ToolSession({ snap, tools, memory: impls.memory, maxInvestigationCalls: limits.maxInvestigationCalls, maxMemoryCalls });
  const inv = opts.invoker ?? 'agent-kit';
  if (inv === 'agent-kit' || typeof inv === 'function') {
    created.invoker = (inv === 'agent-kit' ? agentKitInvoker() : inv)(session);
    session.invoker = created.invoker;
  } else if (inv !== 'direct') {
    session.invoker = inv;
  }

  const transcript = new Transcript(snap.sessionId);
  transcript.append({
    type: 'header',
    v: 1,
    sessionId: snap.sessionId,
    runId: snap.runId,
    seq: snap.seq,
    mode: snap.mode,
    promptVersion: pv,
    systemHash: systemHash(system),
    toolsHash: toolsHash(loopTools),
    nudgeHash: sha256Hex(NUDGE_TEXT),
    briefingHash: sha256Hex(briefing),
    provider: provider.name,
    model: provider.model,
    settings: { ...providerSettings(provider), staticCacheTtl, maxTokens: limits.maxTokensPerRequest },
    snapshotHash: sha256Hex(jcs(snap)),
    memoryHead: snap.memory.head,
    aliasMapHash: ALIAS_MAP_HASH,
    limits: { ...limits, maxMemoryCalls },
    toolRunner: session.invoker.name,
    codeVersion: opts.codeVersion ?? null,
  });

  const messages: LoopMessage[] = [{ role: 'user', content: [{ type: 'text', text: briefing }] }];
  let sentMessages = 0;
  let requests = 0;
  let nudged = false;
  let rejections = 0;
  let usage: LlmUsage = emptyUsage();
  let costUsd = 0;
  const requestBodyHashes: string[] = [];
  const validations: ValidationResult[] = [];

  const control = (event: ControlEvent, detail: Record<string, unknown> = {}): void => {
    transcript.append({ type: 'control', event, n: requests, detail });
  };

  const finish = (end: SessionEnd, decision: AgentDecision, validation: ValidationResult | null): SessionRunResult => {
    const forced = end !== 'ACCEPTED' && end !== 'HOLD';
    transcript.append({
      type: 'outcome',
      end,
      decision: decisionForTranscript(decision),
      decisionHash: sha256Hex(jcs(decision)),
      holdReason: forced ? end : null,
      cites: decision.cites,
      confidence: decision.confidence,
      memoryOps: decision.memory ? anonymizeValue(decision.memory) : null,
      totals: {
        requests,
        toolCalls: session.calls.length,
        charged: session.charged,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        costUsd,
      },
    });
    const outcome: SessionOutcome = {
      sessionId: snap.sessionId,
      end,
      decision,
      validation,
      transcriptHash: transcript.head,
      toolRoot: transcript.toolRoot(),
      promptVersion: pv,
      provider: provider.name,
      model: provider.model,
      requests,
      toolCalls: session.calls.length,
      usage,
      costUsd,
    };
    return { outcome, transcript, briefing, requestBodyHashes, messages, validations };
  };

  const toolRecord = (c: ToolCallOutcome): void => {
    transcript.append({
      type: 'tool',
      ordinal: c.ordinal,
      id: c.id,
      toolUseId: c.toolUseId,
      name: anonymizeString(c.name),
      input: anonymizeValue(c.input),
      seed: c.seed,
      output: c.content,
      outputHash: c.outputHash,
      isError: c.isError,
      charged: c.charged,
      terminal: c.terminal,
    });
  };

  for (;;) {
    // ── per-request gates ──
    if (requests >= limits.maxRequests) {
      control('STEP_LIMIT', { maxRequests: limits.maxRequests });
      return finish('HOLD_STEP_LIMIT', forcedHold('HOLD_STEP_LIMIT'), null);
    }
    if (usage.outputTokens >= limits.maxOutputTokensPerSession) {
      control('OUTPUT_LIMIT', { outputTokens: usage.outputTokens, limit: limits.maxOutputTokensPerSession });
      return finish('HOLD_BUDGET', forcedHold('HOLD_BUDGET'), null);
    }
    const req: LoopRequest = { system, tools: loopTools, messages: [...messages], maxTokens: limits.maxTokensPerRequest, staticCacheTtl };
    if (opts.requestTimeoutMs !== undefined) req.timeoutMs = opts.requestTimeoutMs;
    const estInput = Math.ceil((system.length + toolsJson.length + JSON.stringify(messages.map((m) => (m.role === 'user' ? m.content : m.raw))).length) / 3);
    if (estInput > limits.maxInputTokensPerRequest) {
      control('INPUT_LIMIT', { estInputTokens: estInput, limit: limits.maxInputTokensPerRequest });
      return finish('HOLD_BUDGET', forcedHold('HOLD_BUDGET'), null);
    }
    const worst = provider.worstCaseUsd(req);
    let token: string | null = null;
    if (budget) {
      token = budget.reserve(worst, { provider: provider.name, model: provider.model, promptHash: pv });
      if (token === null) {
        control('BUDGET_DENY', { worstCaseUsd: worst });
        return finish('HOLD_BUDGET', forcedHold('HOLD_BUDGET'), null);
      }
    }

    requests += 1;
    const n = requests;
    const newMessages = messages.slice(sentMessages).map(publicMessage);
    let res: LoopResponse;
    try {
      res = await provider.send(req);
    } catch (e) {
      const err = e instanceof LlmProviderError ? e : new LlmProviderError(e instanceof Error ? e.message : String(e), { kind: 'bad_response', cause: e });
      if (budget && token) {
        budget.settle(token, err.mayHaveBilled ? worst : 0, {
          status: err.kind === 'timeout' ? 'timeout' : 'error',
          provider: provider.name,
          model: provider.model,
          promptHash: pv,
          error: `${err.kind}: ${err.message}`,
        });
      }
      transcript.append({ type: 'request', n, bodyHash: '', bodyChars: 0, newMessages });
      control('LLM_ERROR', { kind: err.kind, status: err.status ?? null, message: anonymizeString(err.message).slice(0, 200) });
      return finish('HOLD_LLM_ERROR', forcedHold('HOLD_LLM_ERROR'), null);
    }
    usage = addUsage(usage, res.usage);
    costUsd += res.costUsd;
    if (budget && token) {
      budget.settle(token, res.costUsd, {
        status: settleStatus(res.stopReason),
        provider: provider.name,
        model: provider.model,
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cacheReadTokens: res.usage.cacheReadTokens,
        cacheWriteTokens: res.usage.cacheWriteTokens,
        latencyMs: res.latencyMs,
        promptHash: pv,
        outputHash: res.rawHash,
      });
    }
    const exchange = providerLastExchange(provider);
    requestBodyHashes.push(res.requestBodyHash);
    transcript.append({ type: 'request', n, bodyHash: res.requestBodyHash, bodyChars: exchange?.body.length ?? 0, newMessages });
    transcript.priv.requests.push({ n, body: exchange?.body ?? null });
    sentMessages = messages.length;
    transcript.append({
      type: 'response',
      n,
      rawHash: res.rawHash,
      content: publicBlocks(res.content),
      stopReason: res.stopReason,
      usage: { ...res.usage },
      requestId: res.requestId ?? null,
      costUsd: res.costUsd,
      priceVersion: String(providerSettings(provider).priceVersion ?? 'pricing.ts'),
    });
    transcript.priv.responses.push({ n, content: res.content, raw: res.raw, rawBody: exchange?.rawBody ?? null, latencyMs: res.latencyMs });
    messages.push({ role: 'assistant', content: res.content, raw: res.raw });

    if (res.stopReason === 'refusal') {
      control('REFUSAL');
      return finish('HOLD_REFUSAL', forcedHold('HOLD_REFUSAL'), null);
    }
    if (res.stopReason === 'max_tokens') {
      control('TRUNCATED');
      return finish('HOLD_TRUNCATED', forcedHold('HOLD_TRUNCATED'), null);
    }
    const uses = res.content.filter((b): b is Extract<LoopResponse['content'][number], { type: 'tool_use' }> => b.type === 'tool_use');
    if (uses.length === 0) {
      if (res.stopReason === 'other') {
        control('LLM_ERROR', { stopReason: 'other' });
        return finish('HOLD_LLM_ERROR', forcedHold('HOLD_LLM_ERROR'), null);
      }
      if (nudged) {
        control('NO_TERMINAL');
        return finish('HOLD_NO_TERMINAL', forcedHold('HOLD_NO_TERMINAL'), null);
      }
      nudged = true;
      control('NUDGE');
      messages.push({ role: 'user', content: [{ type: 'text', text: NUDGE_TEXT }] });
      continue;
    }

    const results: LoopUserPart[] = [];
    for (const [i, u] of uses.entries()) {
      const t0 = performance.now();
      const call = await session.execute({ toolUseId: u.id, name: u.name, input: u.input, ...(u.rawArguments !== undefined ? { rawArguments: u.rawArguments } : {}) });
      transcript.priv.tools.push({ ordinal: call.ordinal, cpuMs: performance.now() - t0 });
      if (!call.terminal) {
        toolRecord(call);
        if (call.envelope && !call.envelope.ok && call.envelope.err === 'DUPLICATE_CALL') control('DUPLICATE_CALL', { id: call.id });
        results.push({ type: 'tool_result', toolUseId: u.id, content: call.content, isError: call.isError });
        continue;
      }

      // ── terminal: validation ──
      const attempt = (rejections + 1) as 1 | 2;
      let validation: ValidationResult;
      const parsed = call.decision;
      if (!parsed || !parsed.ok) {
        validation = { accepted: false, codes: ['SCHEMA'], forModel: { err: parsed?.err ?? 'ARGS_SCHEMA', hint: parsed?.hint ?? 'invalid input' } };
      } else {
        try {
          validation = await impls.validateProposal({
            snap,
            decision: parsed.value,
            attempt,
            evaluations: [...session.evaluations],
            outputs: { ...session.outputs, B: briefing },
          });
        } catch (e) {
          // a validator crash is our bug: no retry, forced HOLD (recorded)
          validation = { accepted: false, codes: ['POLICY'], forModel: { hint: 'internal validation error' } };
          validations.push(validation);
          const content = jcs({ id: call.id, rejected: ['POLICY'], hint: 'internal validation error' });
          session.completeTerminal(call, content, true);
          toolRecord(call);
          control('LLM_ERROR', { validator: anonymizeString(e instanceof Error ? e.message : String(e)).slice(0, 200) });
          return finish('HOLD_REJECTED', forcedHold('HOLD_REJECTED'), validation);
        }
      }
      validations.push(validation);
      const accepted = validation.accepted && parsed !== undefined && parsed.ok;
      const numbers = formatForDisplay(anonymizeValue(validation.forModel));
      const content = accepted
        ? jcs({ accepted: true, id: call.id })
        : jcs({ hint: attempt === 1 ? REJECT_HINT_1 : REJECT_HINT_2, id: call.id, left: session.left, numbers, rejected: validation.codes });
      session.completeTerminal(call, content, !accepted);
      toolRecord(call);
      transcript.append({
        type: 'validation',
        attempt,
        callId: call.id,
        inputHash: sha256Hex(jcs(call.input)),
        result: accepted ? 'ACCEPTED' : 'REJECTED',
        codes: [...validation.codes],
        forModel: numbers,
        full: anonymizeValue({
          risk: validation.risk ?? null,
          mandate: validation.mandate ?? null,
          policy: validation.policy ?? null,
          costUsd: validation.costUsd ?? null,
          requiresCosign: validation.requiresCosign ?? false,
        }),
      });
      if (accepted && parsed?.ok) {
        if (i < uses.length - 1) control('UNANSWERED_CALLS', { after: call.id, count: uses.length - 1 - i });
        return finish(parsed.value.decision === 'HOLD' ? 'HOLD' : 'ACCEPTED', parsed.value, validation);
      }
      rejections += 1;
      if (rejections >= 2) {
        control('REJECTED_FINAL', { codes: validation.codes });
        return finish('HOLD_REJECTED', forcedHold('HOLD_REJECTED'), validation);
      }
      control('RETRY', { codes: validation.codes });
      results.push({ type: 'tool_result', toolUseId: u.id, content, isError: true });
    }
    messages.push({ role: 'user', content: results });
  }
}
