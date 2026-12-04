/**
 * Provider-neutral LLM adapter contract for the decision step (PRD §6, research/05).
 *
 * A provider sends ONE structured-output request and reports text, token usage and cost.
 * It never validates the decision semantically: that is done in `src/agent/decide.ts`.
 */

export type LlmProviderName = 'anthropic' | 'openai-compatible' | 'stub';

export interface LlmUsage {
  /** Uncached input tokens (Anthropic `input_tokens`; OpenAI `prompt_tokens − cached_tokens`). */
  inputTokens: number;
  /** Output tokens, including any thinking tokens (billed as output). */
  outputTokens: number;
  cacheReadTokens: number;
  /** All cache-write tokens. Priced at the 1h rate unless `cacheWrite5mTokens` splits some off. */
  cacheWriteTokens: number;
  /** Part of `cacheWriteTokens` written with the 5-minute TTL (Anthropic `cache_creation.ephemeral_5m_input_tokens`). */
  cacheWrite5mTokens?: number;
  /** Informational: thinking tokens inside `outputTokens`. */
  thinkingTokens?: number;
}

export interface LlmRequest {
  system: string;
  user: string;
  /** Provider-ready JSON schema for the output (see `DECISION_JSON_SCHEMA`). */
  jsonSchema: object;
  maxOutputTokens: number;
  /** Put a 1h cache breakpoint on the (static) system prompt where supported. */
  cacheSystem?: boolean;
  /** Per-attempt timeout in ms. */
  timeoutMs?: number;
}

export interface LlmResult {
  /** Concatenated text output (the JSON document, if the model complied). */
  text: string;
  /** `JSON.parse(text)` when it parses, else null. NOT schema-validated. */
  parsed: unknown | null;
  usage: LlmUsage;
  /** Raw provider stop reason (`end_turn`, `max_tokens`, `refusal`, `stop`, `length`, ...). */
  stopReason: string;
  /** Model id reported by the provider. */
  model: string;
  latencyMs: number;
  costUsd: number;
  /** False when the model is not in the price table and no price override was given (cost reported as 0). */
  priced?: boolean;
  refusal?: boolean;
  /** Short refusal category/explanation, when the provider reports one. */
  refusalDetail?: string;
  requestId?: string;
  /** Number of HTTP attempts made (retries + adaptations). */
  attempts?: number;
}

export interface LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  /** Suggested `max_tokens` for the decision call on this model (thinking counts toward it). */
  readonly recommendedMaxOutputTokens?: number;
  complete(req: LlmRequest): Promise<LlmResult>;
  /** Upper-bound USD cost of `req` for the budget reservation (uses the provider's price override). */
  estimateWorstCaseUsd?(req: LlmRequest): number;
}

export type LlmErrorKind =
  | 'config' // missing key / base URL
  | 'timeout' // request timed out (server may have billed)
  | 'network' // connection failed before a response
  | 'http' // non-2xx response
  | 'spend_limit' // provider-side spend cap reached (never retried)
  | 'bad_response'; // 2xx but unusable body

export class LlmProviderError extends Error {
  readonly kind: LlmErrorKind;
  readonly status?: number;
  /** Whether a retry (or a fallback model) is worthwhile: 5xx, timeout, network. */
  readonly retryable: boolean;
  /** True when the provider may have billed the call (timeouts): keep the budget reservation. */
  readonly mayHaveBilled: boolean;
  readonly attempts: number;

  constructor(
    message: string,
    opts: { kind: LlmErrorKind; status?: number; retryable?: boolean; mayHaveBilled?: boolean; attempts?: number; cause?: unknown },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'LlmProviderError';
    this.kind = opts.kind;
    if (opts.status !== undefined) this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.mayHaveBilled = opts.mayHaveBilled ?? false;
    this.attempts = opts.attempts ?? 1;
  }
}

export function emptyUsage(): LlmUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  const out: LlmUsage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
  if (a.cacheWrite5mTokens !== undefined || b.cacheWrite5mTokens !== undefined) {
    out.cacheWrite5mTokens = (a.cacheWrite5mTokens ?? 0) + (b.cacheWrite5mTokens ?? 0);
  }
  if (a.thinkingTokens !== undefined || b.thinkingTokens !== undefined) {
    out.thinkingTokens = (a.thinkingTokens ?? 0) + (b.thinkingTokens ?? 0);
  }
  return out;
}

/** Best-effort JSON parse of a model reply: plain JSON, a ```json fenced block, or the outermost {...}. */
export function parseJsonLoose(text: string): unknown | null {
  const t = text.trim();
  if (t === '') return null;
  const candidates: string[] = [t];
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence?.[1] !== undefined) candidates.push(fence[1]);
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(t.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c) as unknown;
    } catch {
      // try the next shape
    }
  }
  return null;
}
