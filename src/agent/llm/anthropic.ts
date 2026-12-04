/**
 * Anthropic Messages API provider (also works against an Anthropic-compatible gateway via baseURL).
 *
 * Request shape (verified against the installed @anthropic-ai/sdk 1.16.0 typings, API 2026-10-21):
 *   messages.create({
 *     model, max_tokens,
 *     system: [{ type:'text', text, cache_control:{ type:'ephemeral', ttl:'1h' } }],
 *     messages: [{ role:'user', content:[{ type:'text', text }] }],
 *     output_config: { format: { type:'json_schema', schema }, effort? },   // native structured output
 *     thinking?: { type:'between_tools' } (Sonnet 5.5) | { type:'disabled' } (Haiku 5.5),
 *   }, { timeout, maxRetries: 0 })
 * Never sent: temperature / top_p / top_k (400 on API 2026-10-21), tools / tool_choice (forced
 * tool use is a 400 on Sonnet/Opus 5.5).
 *
 * Retries: SDK retries are disabled (they would retry 429s, including the spend-cap 429 that has
 * no retry-after). We retry at most once, only on 5xx / timeout / connection errors.
 */
import Anthropic, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, type ClientOptions } from '@anthropic-ai/sdk';
import { computeCost, estimateTokens, normalizeModelId, worstCaseCostUsd, type PriceOverride } from './pricing.ts';
import { LlmProviderError, parseJsonLoose, type LlmProvider, type LlmRequest, type LlmResult, type LlmUsage } from './types.ts';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_TIMEOUT_MS = 45_000;

export interface AnthropicModelProfile {
  /** Omitted → API default (adaptive thinking on 5.5 models). */
  thinking?: Anthropic.ThinkingConfigParam;
  effort?: NonNullable<Anthropic.OutputConfig['effort']>;
  maxOutputTokens: number;
}

/**
 * Per-model settings (research/05 §2.4, §5.2). Do not share one parameter set across models:
 *  - Sonnet 5.5: lowest thinking setting is `between_tools` (`disabled` → 400); effort ≤ high.
 *  - Haiku 5.5: `disabled` allowed at effort ≤ high.
 *  - Opus 5.5: thinking cannot be disabled → leave adaptive, larger max_tokens.
 *  - Unknown models (gateways, older ids): send neither thinking nor effort.
 */
export function anthropicProfileFor(model: string): AnthropicModelProfile {
  switch (normalizeModelId(model)) {
    case 'claude-sonnet-5-5':
      return { thinking: { type: 'between_tools' }, effort: 'medium', maxOutputTokens: 2048 };
    case 'claude-haiku-5-5':
      return { thinking: { type: 'disabled' }, effort: 'medium', maxOutputTokens: 2048 };
    case 'claude-opus-5-5':
      return { effort: 'medium', maxOutputTokens: 6144 };
    default:
      return { maxOutputTokens: 4096 };
  }
}

/** Minimal surface of the SDK client we use (lets tests inject a fake). */
export interface AnthropicMessagesClient {
  messages: {
    create(body: Anthropic.MessageCreateParamsNonStreaming, options?: Anthropic.RequestOptions): PromiseLike<Anthropic.Message>;
  };
}

export interface AnthropicProviderOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
  /** Retries on 5xx/timeout/connection errors (0 or 1). Default 1. */
  maxRetries?: 0 | 1;
  /** Custom fetch (tests, proxies). Passed to the SDK client. */
  fetch?: typeof fetch;
  /** Fully custom client (tests). Overrides apiKey/baseURL/fetch. */
  client?: AnthropicMessagesClient;
  profile?: Partial<AnthropicModelProfile>;
  priceOverride?: PriceOverride;
}

export function buildAnthropicRequest(model: string, req: LlmRequest, profile: AnthropicModelProfile): Anthropic.MessageCreateParamsNonStreaming {
  const systemBlock: Anthropic.TextBlockParam = { type: 'text', text: req.system };
  if (req.cacheSystem) systemBlock.cache_control = { type: 'ephemeral', ttl: '1h' };
  const outputConfig: Anthropic.OutputConfig = {
    format: { type: 'json_schema', schema: req.jsonSchema as Record<string, unknown> },
  };
  if (profile.effort) outputConfig.effort = profile.effort;
  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: req.maxOutputTokens,
    system: [systemBlock],
    messages: [{ role: 'user', content: [{ type: 'text', text: req.user }] }],
    output_config: outputConfig,
  };
  if (profile.thinking) body.thinking = profile.thinking;
  return body;
}

function errorCode(e: APIError): string | undefined {
  const body = e.error as { error?: { details?: { error_code?: unknown }; type?: unknown } } | undefined;
  const code = body?.error?.details?.error_code;
  return typeof code === 'string' ? code : undefined;
}

/** Map an SDK error to our error type. Order matters: timeout ⊂ connection ⊂ APIError. */
export function classifyAnthropicError(e: unknown, attempts: number): LlmProviderError {
  if (e instanceof LlmProviderError) return e;
  if (e instanceof APIConnectionTimeoutError) {
    return new LlmProviderError('Anthropic request timed out', { kind: 'timeout', retryable: true, mayHaveBilled: true, attempts, cause: e });
  }
  if (e instanceof APIUserAbortError) {
    return new LlmProviderError('Anthropic request aborted', { kind: 'timeout', retryable: false, mayHaveBilled: true, attempts, cause: e });
  }
  if (e instanceof APIConnectionError) {
    return new LlmProviderError(`Anthropic connection error: ${e.message}`, { kind: 'network', retryable: true, attempts, cause: e });
  }
  if (e instanceof APIError) {
    const status = e.status ?? 0;
    const code = errorCode(e);
    if (status === 429 && code === 'enforced_spend_limit_reached') {
      return new LlmProviderError('Anthropic spend limit reached (429 enforced_spend_limit_reached)', { kind: 'spend_limit', status, attempts, cause: e });
    }
    const msg = `Anthropic HTTP ${status}${code ? ` (${code})` : ''}: ${e.message.slice(0, 300)}`;
    return new LlmProviderError(msg, { kind: 'http', status, retryable: status >= 500, attempts, cause: e });
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof TypeError && /fetch failed|network|ECONN|ENOTFOUND|socket/i.test(msg)) {
    return new LlmProviderError(`Anthropic connection error: ${msg.slice(0, 300)}`, { kind: 'network', retryable: true, attempts, cause: e });
  }
  return new LlmProviderError(`Anthropic call failed: ${msg.slice(0, 300)}`, { kind: 'bad_response', attempts, cause: e });
}

export function usageFromAnthropic(u: Anthropic.Usage | undefined | null): LlmUsage {
  const usage: LlmUsage = {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
  const w5 = u?.cache_creation?.ephemeral_5m_input_tokens;
  if (typeof w5 === 'number' && w5 > 0) usage.cacheWrite5mTokens = w5;
  const th = u?.output_tokens_details?.thinking_tokens;
  if (typeof th === 'number') usage.thinkingTokens = th;
  return usage;
}

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  readonly model: string;
  readonly recommendedMaxOutputTokens: number;
  private readonly client: AnthropicMessagesClient;
  private readonly profile: AnthropicModelProfile;
  private readonly timeoutMs: number;
  private readonly maxRetries: 0 | 1;
  private readonly priceOverride: PriceOverride | undefined;

  constructor(opts: AnthropicProviderOptions) {
    this.model = opts.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.profile = { ...anthropicProfileFor(this.model), ...opts.profile };
    this.recommendedMaxOutputTokens = this.profile.maxOutputTokens;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? 1;
    this.priceOverride = opts.priceOverride;
    if (opts.client) {
      this.client = opts.client;
    } else {
      if (!opts.apiKey) throw new LlmProviderError('Anthropic provider needs an API key (ANTHROPIC_API_KEY)', { kind: 'config' });
      const clientOpts: ClientOptions = {
        apiKey: opts.apiKey,
        maxRetries: 0,
        timeout: this.timeoutMs,
      };
      if (opts.baseURL) clientOpts.baseURL = opts.baseURL;
      if (opts.fetch) clientOpts.fetch = opts.fetch;
      this.client = new Anthropic(clientOpts);
    }
  }

  estimateWorstCaseUsd(req: LlmRequest): number {
    return worstCaseCostUsd(this.model, estimateTokens(req.system) + estimateTokens(req.user), req.maxOutputTokens, this.priceOverride);
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const body = buildAnthropicRequest(this.model, req, this.profile);
    const timeout = req.timeoutMs ?? this.timeoutMs;
    const started = Date.now();
    let attempts = 0;
    let msg: Anthropic.Message | undefined;
    for (;;) {
      attempts += 1;
      try {
        msg = await this.client.messages.create(body, { timeout, maxRetries: 0 });
        break;
      } catch (e) {
        const err = classifyAnthropicError(e, attempts);
        if (err.retryable && attempts <= this.maxRetries) continue;
        throw err;
      }
    }
    const latencyMs = Date.now() - started;
    if (!msg || !Array.isArray(msg.content)) {
      throw new LlmProviderError('Anthropic response has no content array', { kind: 'bad_response', attempts });
    }
    const text = msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const stopReason = msg.stop_reason ?? 'unknown';
    const refusal = stopReason === 'refusal';
    const usage = usageFromAnthropic(msg.usage);
    const model = msg.model || this.model;
    const cost = computeCost(model, usage, this.priceOverride);
    const result: LlmResult = {
      text,
      parsed: refusal ? null : parseJsonLoose(text),
      usage,
      stopReason,
      model,
      latencyMs,
      costUsd: cost.usd,
      priced: cost.priced,
      refusal,
      attempts,
    };
    if (refusal && msg.stop_details) {
      result.refusalDetail = [msg.stop_details.category, msg.stop_details.explanation].filter((x) => x).join(': ').slice(0, 200);
    }
    const rid = (msg as { _request_id?: string | null })._request_id;
    if (typeof rid === 'string') result.requestId = rid;
    return result;
  }
}
