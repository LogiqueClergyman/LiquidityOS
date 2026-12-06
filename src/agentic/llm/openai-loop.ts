/**
 * OpenAI-compatible Chat Completions tool-loop provider (plain fetch; OpenRouter, OpenAI, Groq, vLLM, …) for cheap
 * development models (research/13 §7).
 *
 *   POST {baseURL}/chat/completions
 *   { model, max_tokens | max_completion_tokens, tool_choice:'auto', parallel_tool_calls:false (when supported),
 *     reasoning_effort? , ...extraBody (e.g. OpenRouter provider pinning), tools:[{type:'function', function:{name,
 *     description, parameters, strict}}], messages:[system, …] }            (messages last → byte-prefix property)
 *
 * - Never `tool_choice:'required'` (one loop shape across models), no sampling parameters.
 * - Tool calls: `function.arguments` is a STRING; it is passed on as `rawArguments` (input = parsed JSON or null). A JSON
 *   failure is answered by the loop with ARGS_INVALID_JSON — no silent repair (verify must attribute every input).
 * - finish_reason: tool_calls → tool_use; stop WITH tool_calls → tool_use; stop → end_turn; length → max_tokens;
 *   content_filter (or a `refusal` message) → refusal; anything else → other.
 * - Assistant turns are resent as {role, content, tool_calls} built deterministically from the raw message (reasoning
 *   fields are recorded, never echoed; a tool call's `extra_content`, e.g. Gemini's thought signature, is resent as is). Tool results → one {role:'tool'} message per call, in order.
 * - Usage: prompt_tokens − cached_tokens = uncached input; cached_tokens = cache reads; completion_tokens (incl.
 *   reasoning_tokens) = output. Cost from our price table / the configured per-MTok prices, never the provider's.
 * - Retries at most `maxRetries` (default 1) on 5xx / timeout / connection errors; never on other 4xx. HTTP 429 is
 *   retried only when `rateLimitRetries` > 0 (opt-in, separate counter, back-off per rateLimitWaitMs).
 */
import { computeCost, worstCaseCostUsd, type PriceOverride } from '../../agent/llm/pricing.ts';
import { LlmProviderError, type LlmUsage } from '../../agent/llm/types.ts';
import { sha256Hex } from '../../lib/hash.ts';
import type { LoopBlock, LoopMessage, LoopRequest, LoopResponse, LoopStopReason, ToolLoopProvider } from '../contract.ts';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export interface OpenAiLoopOptions {
  baseURL: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  maxRetries?: 0 | 1;
  fetch?: typeof fetch;
  /** Extra headers (e.g. OpenRouter HTTP-Referer / X-Title). Never secrets. */
  headers?: Record<string, string>;
  /** Send `parallel_tool_calls:false` (only where the server supports the parameter). Default true. */
  parallelToolCallsParam?: boolean;
  /** `reasoning_effort` (omitted when undefined). */
  reasoningEffort?: ReasoningEffort;
  tokenParam?: 'max_tokens' | 'max_completion_tokens';
  strictTools?: boolean;
  /** Per-MTok prices for models not in the table (env-provided, see parsePriceOverride). */
  price?: PriceOverride;
  /** Extra body fields fixed for the run (e.g. {provider:{order:[…], allow_fallbacks:false}}). */
  extraBody?: Record<string, unknown>;
  /** Retries on HTTP 429 only (not billed), after Retry-After (capped) or 2 s × 2^n. Default 0 (429 → error).
   *  For rate-limited free tiers (NVIDIA NIM trial, Groq); the request bytes are unchanged, so verify is unaffected. */
  rateLimitRetries?: number;
  /** Retries on 5xx / timeout / connection errors WITH exponential back-off (5 s × 2^(n−1), capped at 120 s, or
   *  Retry-After). When set it replaces `maxRetries` (immediate single retry). For sheddable tiers (Gemini Flex: 503
   *  at capacity). A retried timeout may have been billed. */
  transientRetries?: number;
  /** Sheddable-tier fallback (with `extraBody.service_tier`, e.g. Gemini Flex): a request whose flex attempt times out
   *  after `afterMs`, or is refused at capacity (503 / 429), is re-sent once on the standard tier (service_tier
   *  removed) with the full timeout; that response is priced at `priceMultiplier` × the configured (flex) price.
   *  Counted in requestStats.tierFallbacks. A timed-out flex attempt may still have been billed. */
  tierFallback?: { afterMs: number; priceMultiplier: number };
  /** Test hook for the 429 back-off wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** Max wait for one 429 back-off. */
export const RATE_LIMIT_MAX_WAIT_MS = 30_000;
/** Max wait for one transient (5xx / timeout / network) back-off. */
export const TRANSIENT_MAX_WAIT_MS = 120_000;

/** A price sheet × k (the standard-tier price of a request that fell back from a 50%-priced tier). */
export function scalePrice(p: PriceOverride, k: number): PriceOverride {
  return {
    inputPerMTok: p.inputPerMTok * k,
    outputPerMTok: p.outputPerMTok * k,
    ...(p.cacheReadPerMTok !== undefined ? { cacheReadPerMTok: p.cacheReadPerMTok * k } : {}),
    ...(p.cacheWritePerMTok !== undefined ? { cacheWritePerMTok: p.cacheWritePerMTok * k } : {}),
  };
}

/** Transient back-off: Retry-After when present, else 5 s × 2^(n−1); capped. */
export function transientWaitMs(retryAfter: string | null, n: number, now = Date.now()): number {
  if (retryAfter) {
    const s = Number(retryAfter);
    if (Number.isFinite(s) && s >= 0) return Math.min(TRANSIENT_MAX_WAIT_MS, Math.ceil(s * 1000));
    const t = Date.parse(retryAfter);
    if (Number.isFinite(t)) return Math.min(TRANSIENT_MAX_WAIT_MS, Math.max(0, t - now));
  }
  return Math.min(TRANSIENT_MAX_WAIT_MS, 5000 * 2 ** Math.max(0, n - 1));
}

/**
 * Request reliability counters of a provider (cumulative; diff two snapshots for one run). `requests` = send() calls;
 * `failedAttempts` = HTTP attempts that failed (429, 5xx, timeout, network, bad response), before any retry;
 * `retries` = attempts re-sent; `unrecovered` = send() calls that still threw after every retry (→ the session holds).
 */
export interface LlmRequestStats {
  requests: number;
  ok: number;
  failedAttempts: number;
  retries: number;
  unrecovered: number;
  byCause: Record<string, number>;
  waitMs: number;
  /** Requests re-sent on the standard tier after a slow / refused sheddable-tier attempt. */
  tierFallbacks?: number;
}

export function emptyRequestStats(): LlmRequestStats {
  return { requests: 0, ok: 0, failedAttempts: 0, retries: 0, unrecovered: 0, byCause: {}, waitMs: 0, tierFallbacks: 0 };
}

/** b − a (per-run stats from two cumulative snapshots). */
export function diffRequestStats(a: LlmRequestStats | null | undefined, b: LlmRequestStats): LlmRequestStats {
  const z = a ?? emptyRequestStats();
  const byCause: Record<string, number> = {};
  for (const [k, v] of Object.entries(b.byCause)) {
    const d = v - (z.byCause[k] ?? 0);
    if (d) byCause[k] = d;
  }
  return { requests: b.requests - z.requests, ok: b.ok - z.ok, failedAttempts: b.failedAttempts - z.failedAttempts, retries: b.retries - z.retries, unrecovered: b.unrecovered - z.unrecovered, byCause, waitMs: b.waitMs - z.waitMs, tierFallbacks: (b.tierFallbacks ?? 0) - (z.tierFallbacks ?? 0) };
}

/** 429 back-off: Retry-After seconds (or HTTP date) when present, else 2 s × 2^(n−1); capped. */
export function rateLimitWaitMs(retryAfter: string | null, n: number, now = Date.now()): number {
  if (retryAfter) {
    const s = Number(retryAfter);
    if (Number.isFinite(s) && s >= 0) return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.ceil(s * 1000));
    const t = Date.parse(retryAfter);
    if (Number.isFinite(t)) return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(0, t - now));
  }
  return Math.min(RATE_LIMIT_MAX_WAIT_MS, 2000 * 2 ** Math.max(0, n - 1));
}

interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  /** Provider extension, resent verbatim: Gemini 3+ puts the tool call's thought signature here
   *  ({google: {thought_signature}}), and multi-step function calling fails (400) without it. */
  extra_content?: unknown;
}

interface WireMessage {
  role?: string;
  content?: string | null;
  refusal?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: WireToolCall[] | null;
}

interface WireResponse {
  id?: string;
  model?: string;
  error?: { message?: string; code?: unknown };
  choices?: Array<{ finish_reason?: string | null; message?: WireMessage }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  };
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

/** Assistant message to resend: {role, content, tool_calls} from the raw message (or rebuilt from blocks). */
function assistantWire(m: Extract<LoopMessage, { role: 'assistant' }>): Record<string, unknown> {
  const raw = m.raw as WireMessage | null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw.role === 'assistant' || 'tool_calls' in raw || 'content' in raw)) {
    const out: Record<string, unknown> = { role: 'assistant', content: raw.content ?? null };
    if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
      out.tool_calls = raw.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function?.name, arguments: c.function?.arguments ?? '' }, ...(c.extra_content !== undefined ? { extra_content: c.extra_content } : {}) }));
    }
    return out;
  }
  const text = m.content.filter((b): b is Extract<LoopBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('');
  const calls = m.content.filter((b): b is Extract<LoopBlock, { type: 'tool_use' }> => b.type === 'tool_use');
  const out: Record<string, unknown> = { role: 'assistant', content: text === '' ? null : text };
  if (calls.length > 0) {
    out.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.rawArguments ?? JSON.stringify(c.input ?? {}) } }));
  }
  return out;
}

export function toOpenAiMessages(system: string, messages: readonly LoopMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'assistant') {
      out.push(assistantWire(m));
      continue;
    }
    for (const p of m.content) {
      if (p.type === 'tool_result') out.push({ role: 'tool', tool_call_id: p.toolUseId, content: p.content });
      else out.push({ role: 'user', content: p.text });
    }
  }
  return out;
}

export function mapOpenAiStop(finish: string | null | undefined, hasCalls: boolean, refusal: boolean): LoopStopReason {
  if (refusal) return 'refusal';
  if (hasCalls && (finish === 'tool_calls' || finish === 'stop' || finish === 'function_call')) return 'tool_use';
  switch (finish) {
    case 'tool_calls':
      return 'tool_use'; // tool_calls without calls: treated as tool_use with nothing to run (loop: no-terminal path)
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return 'other';
  }
}

export function usageFromOpenAi(u: WireResponse['usage']): LlmUsage {
  const prompt = u?.prompt_tokens ?? 0;
  const cached = Math.min(prompt, u?.prompt_tokens_details?.cached_tokens ?? 0);
  const usage: LlmUsage = { inputTokens: prompt - cached, outputTokens: u?.completion_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
  const r = u?.completion_tokens_details?.reasoning_tokens;
  if (typeof r === 'number') usage.thinkingTokens = r;
  return usage;
}

export class OpenAiLoopProvider implements ToolLoopProvider {
  readonly name = 'openai-compatible' as const;
  readonly model: string;
  private readonly url: string;
  private readonly opts: OpenAiLoopOptions;
  private readonly fetchFn: typeof fetch;
  private last: { body: string; rawBody: string } | null = null;
  private readonly stats: LlmRequestStats = emptyRequestStats();

  constructor(opts: OpenAiLoopOptions) {
    if (!opts.baseURL) throw new LlmProviderError('openai-compatible loop provider needs a base URL', { kind: 'config' });
    if (!opts.model) throw new LlmProviderError('openai-compatible loop provider needs a model', { kind: 'config' });
    this.model = opts.model;
    this.url = `${trimSlash(opts.baseURL)}/chat/completions`;
    this.opts = opts;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  settings(): Record<string, unknown> {
    return {
      tool_choice: 'auto',
      parallel_tool_calls: this.opts.parallelToolCallsParam === false ? 'not sent' : false,
      reasoning_effort: this.opts.reasoningEffort ?? 'not sent',
      tokenParam: this.opts.tokenParam ?? 'max_tokens',
      strict: this.opts.strictTools ?? true,
      extraBody: this.opts.extraBody ?? null,
      price: this.opts.price ?? null,
      ...(this.opts.rateLimitRetries ? { rateLimitRetries: this.opts.rateLimitRetries } : {}),
      ...(this.opts.transientRetries !== undefined ? { transientRetries: this.opts.transientRetries } : {}),
      ...(this.opts.tierFallback ? { tierFallback: this.opts.tierFallback } : {}),
    };
  }

  /** Cumulative request reliability counters (a copy). */
  requestStats(): LlmRequestStats {
    return { ...this.stats, byCause: { ...this.stats.byCause } };
  }

  private failed(cause: string): void {
    this.stats.failedAttempts += 1;
    this.stats.byCause[cause] = (this.stats.byCause[cause] ?? 0) + 1;
  }

  buildBody(req: LoopRequest): Record<string, unknown> {
    // stream:false explicitly: some OpenAI-compatible servers (NVIDIA NIM catalog schemas) default `stream` to true.
    const body: Record<string, unknown> = { model: this.model, [this.opts.tokenParam ?? 'max_tokens']: req.maxTokens, tool_choice: 'auto', stream: false };
    if (this.opts.parallelToolCallsParam !== false) body.parallel_tool_calls = false;
    if (this.opts.reasoningEffort !== undefined) body.reasoning_effort = this.opts.reasoningEffort;
    for (const [k, v] of Object.entries(this.opts.extraBody ?? {})) body[k] = v;
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema, strict: (this.opts.strictTools ?? true) && t.strict },
    }));
    body.messages = toOpenAiMessages(req.system, req.messages);
    return body;
  }

  worstCaseUsd(req: LoopRequest): number {
    return worstCaseCostUsd(this.model, Math.ceil(JSON.stringify(this.buildBody(req)).length / 3), req.maxTokens, this.opts.price);
  }

  private async post(bodyText: string, timeoutMs: number, attempts: number): Promise<{ status: number; text: string; requestId: string | null; retryAfter: string | null; asyncReqId: string | null }> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...(this.opts.headers ?? {}) };
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;
    let res: Response;
    try {
      res = await this.fetchFn(this.url, { method: 'POST', headers, body: bodyText, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new LlmProviderError('openai-compatible request timed out', { kind: 'timeout', retryable: true, mayHaveBilled: true, attempts, cause: e });
      }
      throw new LlmProviderError(`openai-compatible connection error: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`, {
        kind: 'network',
        retryable: true,
        attempts,
        cause: e,
      });
    }
    const text = await res.text();
    return { status: res.status, text, requestId: res.headers.get('x-request-id'), retryAfter: res.headers.get('retry-after'), asyncReqId: res.headers.get('nvcf-reqid') };
  }

  async send(req: LoopRequest): Promise<LoopResponse> {
    const body = this.buildBody(req);
    const flexText = JSON.stringify(body);
    const timeout = req.timeoutMs ?? this.opts.timeoutMs ?? 60_000;
    const tf = this.opts.tierFallback && body.service_tier !== undefined && body.service_tier !== 'default' ? this.opts.tierFallback : null;
    let onStandard = false;
    let bodyText = flexText;
    const toStandard = (): boolean => {
      if (!tf || onStandard) return false;
      const { service_tier: _drop, ...std } = body;
      bodyText = JSON.stringify(std);
      onStandard = true;
      this.stats.tierFallbacks = (this.stats.tierFallbacks ?? 0) + 1;
      return true;
    };
    const backoff = this.opts.transientRetries !== undefined;
    const maxRetries = backoff ? Math.max(0, Math.floor(this.opts.transientRetries ?? 0)) : (this.opts.maxRetries ?? 1);
    const maxRateLimit = Math.max(0, Math.floor(this.opts.rateLimitRetries ?? 0));
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
    const started = Date.now();
    let attempts = 0;
    let rateLimited = 0;
    let retryAfter: string | null = null;
    this.stats.requests += 1;
    for (;;) {
      attempts += 1;
      retryAfter = null;
      try {
        const r = await this.post(bodyText, tf && !onStandard ? Math.min(timeout, tf.afterMs) : timeout, attempts);
        retryAfter = r.retryAfter;
        if ((r.status === 429 || r.status === 503) && tf && !onStandard) {
          this.failed(`http_${r.status}_flex`);
          attempts -= 1;
          toStandard();
          continue;
        }
        if (r.status === 429 && rateLimited < maxRateLimit) {
          rateLimited += 1;
          attempts -= 1; // a 429 is not an attempt against maxRetries (not billed, never processed)
          this.failed('http_429');
          this.stats.retries += 1;
          const w = rateLimitWaitMs(r.retryAfter, rateLimited);
          this.stats.waitMs += w;
          await sleep(w);
          continue;
        }
        if (r.status === 202) {
          // NVIDIA cloud functions answer 202 + NVCF-REQID when a request is queued past the gateway timeout; the result must
          // be polled (not supported). Not retried: the queued request may still run and bill.
          throw new LlmProviderError(`openai-compatible HTTP 202: request queued asynchronously${r.asyncReqId ? ` (NVCF-REQID ${r.asyncReqId})` : ''}; result polling is not supported`, {
            kind: 'http',
            status: 202,
            retryable: false,
            mayHaveBilled: true,
            attempts,
          });
        }
        if (r.status < 200 || r.status >= 300) {
          throw new LlmProviderError(`openai-compatible HTTP ${r.status}: ${r.text.slice(0, 300)}`, { kind: 'http', status: r.status, retryable: r.status >= 500, attempts });
        }
        let parsed: WireResponse;
        try {
          parsed = JSON.parse(r.text) as WireResponse;
        } catch (e) {
          throw new LlmProviderError('openai-compatible response is not JSON', { kind: 'bad_response', attempts, cause: e });
        }
        if (parsed.error) throw new LlmProviderError(`openai-compatible error: ${String(parsed.error.message ?? '').slice(0, 300)}`, { kind: 'bad_response', attempts });
        const choice = parsed.choices?.[0];
        const msg = choice?.message;
        if (!choice || !msg) throw new LlmProviderError('openai-compatible response has no choices[0].message', { kind: 'bad_response', attempts });
        const content: LoopBlock[] = [];
        const reasoning = msg.reasoning_content ?? msg.reasoning;
        if (typeof reasoning === 'string' && reasoning !== '') content.push({ type: 'thinking', raw: { type: 'reasoning', text: reasoning } });
        if (typeof msg.content === 'string' && msg.content !== '') content.push({ type: 'text', text: msg.content });
        const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        calls.forEach((c, i) => {
          const rawArguments = c.function?.arguments ?? '';
          let input: unknown = null;
          try {
            input = JSON.parse(rawArguments) as unknown;
          } catch {
            input = null;
          }
          content.push({ type: 'tool_use', id: c.id ?? `${parsed.id ?? 'call'}_${i}`, name: c.function?.name ?? '', input, rawArguments });
        });
        const refusal = typeof msg.refusal === 'string' && msg.refusal !== '';
        const usage = usageFromOpenAi(parsed.usage);
        const out: LoopResponse = {
          content,
          raw: msg,
          stopReason: mapOpenAiStop(choice.finish_reason, calls.length > 0, refusal),
          usage,
          costUsd: computeCost(this.model, usage, onStandard && tf && this.opts.price ? scalePrice(this.opts.price, tf.priceMultiplier) : this.opts.price).usd,
          latencyMs: Date.now() - started,
          requestBodyHash: sha256Hex(bodyText),
          rawHash: sha256Hex(r.text),
        };
        const rid = parsed.id ?? r.requestId;
        if (rid) out.requestId = rid;
        this.last = { body: bodyText, rawBody: r.text };
        this.stats.ok += 1;
        return out;
      } catch (e) {
        const err = e instanceof LlmProviderError ? e : new LlmProviderError(e instanceof Error ? e.message : String(e), { kind: 'bad_response', attempts, cause: e });
        this.failed(err.status !== undefined ? `http_${err.status}` : err.kind);
        if (err.kind === 'timeout' && tf && !onStandard) {
          attempts -= 1;
          toStandard();
          continue;
        }
        if (err.retryable && attempts <= maxRetries) {
          this.stats.retries += 1;
          if (backoff) {
            const w = transientWaitMs(retryAfter, attempts);
            this.stats.waitMs += w;
            await sleep(w);
          }
          continue;
        }
        this.stats.unrecovered += 1;
        throw err;
      }
    }
  }

  lastExchange(): { body: string; rawBody: string } | null {
    return this.last;
  }
}
