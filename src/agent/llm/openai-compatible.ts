/**
 * OpenAI-compatible Chat Completions provider (plain fetch): OpenCode Console, OpenRouter, Groq,
 * Ollama (`http://localhost:11434/v1`), vLLM, LM Studio, ...
 *
 *   POST {baseURL}/chat/completions
 *   { model, messages:[{role:'system'},{role:'user'}], max_tokens,
 *     response_format:{ type:'json_schema', json_schema:{ name, schema, strict:true } } }
 *
 * Adaptations on a 400 (each at most once, remembered for the provider's lifetime):
 *   - server rejects json_schema → `response_format:{type:'json_object'}` with the schema appended
 *     to the system prompt (json_object mode needs the word "JSON" in the messages; it is there);
 *   - server demands `max_completion_tokens` instead of `max_tokens` → switch the parameter.
 * Retries at most once on 5xx / timeout / connection errors; never on other 4xx (incl. 429).
 * No sampling parameters are sent (some servers reject them; determinism comes from validation).
 */
import { computeCost, estimateTokens, worstCaseCostUsd, type PriceOverride } from './pricing.ts';
import { LlmProviderError, parseJsonLoose, type LlmProvider, type LlmRequest, type LlmResult, type LlmUsage } from './types.ts';
import { DECISION_SCHEMA_NAME } from '../schema.ts';

export interface OpenAiCompatibleOptions {
  baseURL: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  maxRetries?: 0 | 1;
  fetch?: typeof fetch;
  schemaName?: string;
  priceOverride?: PriceOverride;
  /** Extra headers (e.g. OpenRouter's HTTP-Referer / X-Title). Never put secrets here. */
  headers?: Record<string, string>;
  recommendedMaxOutputTokens?: number;
}

interface ChatCompletionResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string | null; refusal?: string | null; reasoning_content?: string | null };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  };
}

/**
 * OpenAI strict mode requires a `type` on every schema node; the Anthropic-style transform drops
 * `type` next to `enum`. Re-add it (string/number/boolean) where it can be inferred.
 */
export function ensureSchemaTypes(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(ensureSchemaTypes);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'properties' && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, ensureSchemaTypes(pv)]));
    } else if (k === 'items' || k === 'anyOf' || k === 'allOf' || k === '$defs') {
      out[k] =
        k === '$defs' && v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([dk, dv]) => [dk, ensureSchemaTypes(dv)]))
          : ensureSchemaTypes(v);
    } else {
      out[k] = v;
    }
  }
  if (out.type === undefined && Array.isArray(out.enum) && out.enum.length > 0) {
    const kinds = new Set(out.enum.map((x) => typeof x));
    if (kinds.size === 1) {
      const t = [...kinds][0];
      if (t === 'string' || t === 'boolean') out.type = t;
      if (t === 'number') out.type = out.enum.every((x) => Number.isInteger(x)) ? 'integer' : 'number';
    }
  }
  return out;
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = 'openai-compatible' as const;
  readonly model: string;
  readonly recommendedMaxOutputTokens: number;
  private readonly url: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: 0 | 1;
  private readonly fetchFn: typeof fetch;
  private readonly schemaName: string;
  private readonly priceOverride: PriceOverride | undefined;
  private readonly extraHeaders: Record<string, string>;
  /** Learned server capabilities (sticky across calls). */
  private jsonSchemaSupported = true;
  private tokenParam: 'max_tokens' | 'max_completion_tokens' = 'max_tokens';

  constructor(opts: OpenAiCompatibleOptions) {
    if (!opts.baseURL) throw new LlmProviderError('openai-compatible provider needs a base URL (OPENAI_COMPAT_BASE_URL)', { kind: 'config' });
    if (!opts.model) throw new LlmProviderError('openai-compatible provider needs a model (LLM_MODEL)', { kind: 'config' });
    this.model = opts.model;
    this.url = `${trimSlash(opts.baseURL)}/chat/completions`;
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    this.maxRetries = opts.maxRetries ?? 1;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.schemaName = opts.schemaName ?? DECISION_SCHEMA_NAME;
    this.priceOverride = opts.priceOverride;
    this.extraHeaders = opts.headers ?? {};
    this.recommendedMaxOutputTokens = opts.recommendedMaxOutputTokens ?? 2048;
  }

  estimateWorstCaseUsd(req: LlmRequest): number {
    // json_object fallback appends the schema to the system prompt: include it in the estimate.
    const schemaChars = JSON.stringify(req.jsonSchema).length;
    return worstCaseCostUsd(this.model, estimateTokens(req.system) + estimateTokens(req.user) + Math.ceil(schemaChars / 3), req.maxOutputTokens, this.priceOverride);
  }

  /** Whether the server accepted (or has not yet rejected) json_schema response_format. */
  get usesJsonSchema(): boolean {
    return this.jsonSchemaSupported;
  }

  buildBody(req: LlmRequest): Record<string, unknown> {
    const schema = ensureSchemaTypes(req.jsonSchema);
    const system = this.jsonSchemaSupported
      ? req.system
      : `${req.system}\n\nReply with a single JSON object (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(schema)}`;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: req.user },
      ],
      [this.tokenParam]: req.maxOutputTokens,
      response_format: this.jsonSchemaSupported
        ? { type: 'json_schema', json_schema: { name: this.schemaName, schema, strict: true } }
        : { type: 'json_object' },
    };
    return body;
  }

  private async post(body: Record<string, unknown>, timeoutMs: number): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...this.extraHeaders };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    try {
      res = await this.fetchFn(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new LlmProviderError(`openai-compatible request timed out after ${timeoutMs} ms`, { kind: 'timeout', retryable: true, mayHaveBilled: true, cause: e });
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new LlmProviderError(`openai-compatible connection error: ${msg.slice(0, 200)}`, { kind: 'network', retryable: true, cause: e });
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw new LlmProviderError('openai-compatible: failed to read response body', { kind: 'network', retryable: true, mayHaveBilled: true, cause: e });
    }
    return { status: res.status, text };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const timeout = req.timeoutMs ?? this.timeoutMs;
    const started = Date.now();
    let attempts = 0;
    let transientRetries = 0;
    let adaptations = 0;
    let payload: ChatCompletionResponse | undefined;
    for (;;) {
      attempts += 1;
      let r: { status: number; text: string };
      try {
        r = await this.post(this.buildBody(req), timeout);
      } catch (e) {
        const err = e instanceof LlmProviderError ? e : new LlmProviderError(String(e), { kind: 'network', retryable: true });
        if (err.retryable && transientRetries < this.maxRetries) {
          transientRetries += 1;
          continue;
        }
        throw new LlmProviderError(err.message, {
          kind: err.kind,
          retryable: err.retryable,
          mayHaveBilled: err.mayHaveBilled,
          attempts,
          cause: err,
          ...(err.status !== undefined ? { status: err.status } : {}),
        });
      }
      if (r.status >= 200 && r.status < 300) {
        try {
          payload = JSON.parse(r.text) as ChatCompletionResponse;
        } catch {
          throw new LlmProviderError('openai-compatible: response is not JSON', { kind: 'bad_response', status: r.status, attempts, mayHaveBilled: true });
        }
        break;
      }
      const snippet = r.text.slice(0, 300);
      if (r.status === 400 && adaptations < 3) {
        const lower = r.text.toLowerCase();
        if (this.tokenParam === 'max_tokens' && lower.includes('max_completion_tokens')) {
          this.tokenParam = 'max_completion_tokens';
          adaptations += 1;
          continue;
        }
        if (this.jsonSchemaSupported) {
          this.jsonSchemaSupported = false; // fall back to json_object (+ schema in the prompt)
          adaptations += 1;
          continue;
        }
      }
      if (r.status >= 500 && transientRetries < this.maxRetries) {
        transientRetries += 1;
        continue;
      }
      throw new LlmProviderError(`openai-compatible HTTP ${r.status}: ${snippet}`, {
        kind: 'http',
        status: r.status,
        retryable: r.status >= 500,
        attempts,
      });
    }

    const latencyMs = Date.now() - started;
    if (!payload || typeof payload !== 'object') {
      throw new LlmProviderError('openai-compatible: empty response', { kind: 'bad_response', attempts, mayHaveBilled: true });
    }
    const choice = payload.choices?.[0];
    if (!choice?.message) throw new LlmProviderError('openai-compatible: response has no choices[0].message', { kind: 'bad_response', attempts, mayHaveBilled: true });
    const text = typeof choice.message.content === 'string' ? choice.message.content : '';
    const finish = choice.finish_reason ?? 'unknown';
    const refusalText = typeof choice.message.refusal === 'string' && choice.message.refusal.length > 0 ? choice.message.refusal : undefined;
    const refusal = refusalText !== undefined || finish === 'content_filter';

    const pu = payload.usage ?? {};
    const promptTokens = pu.prompt_tokens ?? 0;
    const cached = Math.min(pu.prompt_tokens_details?.cached_tokens ?? 0, promptTokens);
    const usage: LlmUsage = {
      inputTokens: promptTokens - cached,
      outputTokens: pu.completion_tokens ?? 0,
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
    const rt = pu.completion_tokens_details?.reasoning_tokens;
    if (typeof rt === 'number') usage.thinkingTokens = rt;
    const model = payload.model || this.model;
    const cost = computeCost(model, usage, this.priceOverride);
    const result: LlmResult = {
      text,
      parsed: refusal ? null : parseJsonLoose(text),
      usage,
      stopReason: refusal && finish === 'stop' ? 'refusal' : finish,
      model,
      latencyMs,
      costUsd: cost.usd,
      priced: cost.priced,
      refusal,
      attempts,
    };
    if (refusalText) result.refusalDetail = refusalText.slice(0, 200);
    if (typeof payload.id === 'string') result.requestId = payload.id;
    return result;
  }
}
