/**
 * Deterministic scripted tool-loop provider: replays a fixed list of responses (tests, `verify`). Every request is
 * serialized byte-stably and recorded (`requests`, `requestHashes`); `expectedRequestHashes` makes it fail on the first
 * request whose bytes differ from a recorded run (verify: "request bytes must match").
 *
 * Default serialization: `{"meta":<jcs of system/tools/maxTokens/ttl>,"messages":[<jcs of each message>…]}` — messages
 * last, so request n without its closing `]}` is a byte prefix of request n+1 (append-only conversation). A provider's
 * own wire format can be reproduced instead by passing `serialize` (e.g. `buildAnthropicLoopBody` + JSON.stringify).
 */
import { LlmProviderError, emptyUsage, type LlmErrorKind, type LlmProviderName, type LlmUsage } from '../../agent/llm/types.ts';
import { sha256Hex } from '../../lib/hash.ts';
import type { LoopBlock, LoopMessage, LoopRequest, LoopResponse, LoopStopReason, ToolLoopProvider } from '../contract.ts';
import { jcs } from '../session/canonical.ts';
import type { TranscriptPrivate, TranscriptRecord } from '../session/transcript.ts';

export type ScriptedStep =
  | {
      content: LoopBlock[];
      stopReason: LoopStopReason;
      /** Provider content for verbatim resend (default: `content`). */
      raw?: unknown;
      /** Exact raw response body (verify replay: reproduces the recorded rawHash); default jcs(raw). */
      rawBody?: string;
      usage?: Partial<LlmUsage>;
      costUsd?: number;
      requestId?: string;
    }
  | { error: { kind: LlmErrorKind; message?: string; status?: number; mayHaveBilled?: boolean } };

export interface ScriptedProviderOptions {
  name?: LlmProviderName;
  model?: string;
  serialize?: (req: LoopRequest) => string;
  expectedRequestHashes?: readonly string[];
  /** Reservation estimate per request (default 0.001 USD). */
  worstCaseUsd?: number | ((req: LoopRequest) => number);
  /** Settings reported for the transcript header (verify: the recorded provider's settings). */
  settings?: Record<string, unknown>;
}

function wireMessage(m: LoopMessage): unknown {
  return m.role === 'user' ? { role: 'user', content: m.content } : { role: 'assistant', raw: m.raw };
}

/** Default byte-stable serialization of a loop request (see the module doc). */
export function canonicalLoopRequest(req: LoopRequest): string {
  const meta = jcs({ maxTokens: req.maxTokens, staticCacheTtl: req.staticCacheTtl, system: req.system, tools: req.tools });
  return `{"meta":${meta},"messages":[${req.messages.map((m) => jcs(wireMessage(m))).join(',')}]}`;
}

export class ScriptedProvider implements ToolLoopProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  readonly requests: string[] = [];
  readonly requestHashes: string[] = [];
  private readonly steps: ScriptedStep[];
  private readonly opts: ScriptedProviderOptions;
  private last: { body: string; rawBody: string } | null = null;

  constructor(steps: readonly ScriptedStep[], opts: ScriptedProviderOptions = {}) {
    this.steps = [...steps];
    this.opts = opts;
    this.name = opts.name ?? 'stub';
    this.model = opts.model ?? 'scripted';
  }

  get remaining(): number {
    return this.steps.length;
  }

  settings(): Record<string, unknown> {
    return this.opts.settings ?? { scripted: true };
  }

  worstCaseUsd(req: LoopRequest): number {
    const w = this.opts.worstCaseUsd;
    if (typeof w === 'function') return w(req);
    return w ?? 0.001;
  }

  async send(req: LoopRequest): Promise<LoopResponse> {
    const body = (this.opts.serialize ?? canonicalLoopRequest)(req);
    const hash = sha256Hex(body);
    const n = this.requests.length;
    this.requests.push(body);
    this.requestHashes.push(hash);
    const expected = this.opts.expectedRequestHashes?.[n];
    if (this.opts.expectedRequestHashes && expected !== hash) {
      throw new LlmProviderError(`scripted: request ${n + 1} bytes differ from the recorded run`, { kind: 'bad_response' });
    }
    const step = this.steps.shift();
    if (!step) throw new LlmProviderError('scripted: no response left', { kind: 'bad_response' });
    if ('error' in step) {
      throw new LlmProviderError(step.error.message ?? `scripted ${step.error.kind}`, {
        kind: step.error.kind,
        ...(step.error.status !== undefined ? { status: step.error.status } : {}),
        mayHaveBilled: step.error.mayHaveBilled ?? false,
      });
    }
    const raw = step.raw ?? step.content;
    const rawBody = step.rawBody ?? jcs(raw);
    const usage: LlmUsage = { ...emptyUsage(), ...step.usage };
    const out: LoopResponse = {
      content: step.content,
      raw,
      stopReason: step.stopReason,
      usage,
      costUsd: step.costUsd ?? 0,
      latencyMs: 0,
      requestBodyHash: hash,
      rawHash: sha256Hex(rawBody),
    };
    if (step.requestId !== undefined) out.requestId = step.requestId;
    this.last = { body, rawBody };
    return out;
  }

  lastExchange(): { body: string; rawBody: string } | null {
    return this.last;
  }
}

// ───────────────────────────────── step builders (tests, verify) ─────────────────────────────────

/** A response with one tool call (Anthropic-style input object). Default id: derived from (name, input) — pass `id` for repeated calls. */
export function toolCallStep(name: string, input: unknown, opts: { id?: string; text?: string; thinking?: unknown; usage?: Partial<LlmUsage>; costUsd?: number } = {}): ScriptedStep {
  const content: LoopBlock[] = [];
  if (opts.thinking !== undefined) content.push({ type: 'thinking', raw: opts.thinking });
  if (opts.text !== undefined) content.push({ type: 'text', text: opts.text });
  content.push({ type: 'tool_use', id: opts.id ?? `toolu_${sha256Hex(`${name}|${jcs(input)}`).slice(0, 16)}`, name, input });
  return { content, stopReason: 'tool_use', ...(opts.usage ? { usage: opts.usage } : {}), ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}) };
}

/** A text-only end of turn. */
export function textStep(text: string, stopReason: LoopStopReason = 'end_turn'): ScriptedStep {
  return { content: [{ type: 'text', text }], stopReason };
}

/**
 * verify: the scripted steps that replay a recorded session (public records + private sidecar): verbatim content, raw
 * provider content, exact raw bodies, stop reasons, usage, costs, request ids, and a final provider error if the session
 * ended with one. Replaying them through `runSession` with the recorded provider's serializer/settings and
 * `expectedRequestHashes` must reproduce every request byte, every hash and the transcript head.
 */
export function replayScript(records: readonly TranscriptRecord[], priv: TranscriptPrivate): ScriptedStep[] {
  const steps: ScriptedStep[] = [];
  const byN = new Map(priv.responses.map((r) => [r.n, r]));
  for (const rec of records) {
    if (rec.type === 'response') {
      const p = byN.get(rec.n);
      if (!p) throw new Error(`replayScript: private response ${rec.n} missing`);
      const step: ScriptedStep = { content: p.content, raw: p.raw, stopReason: rec.stopReason as LoopStopReason, usage: rec.usage as Partial<LlmUsage>, costUsd: rec.costUsd };
      if (p.rawBody !== null) step.rawBody = p.rawBody;
      if (rec.requestId !== null) step.requestId = rec.requestId;
      steps.push(step);
    } else if (rec.type === 'control' && rec.event === 'LLM_ERROR' && typeof rec.detail.kind === 'string') {
      const status = typeof rec.detail.status === 'number' ? { status: rec.detail.status } : {};
      steps.push({ error: { kind: rec.detail.kind as LlmErrorKind, ...status } });
    }
  }
  return steps;
}
