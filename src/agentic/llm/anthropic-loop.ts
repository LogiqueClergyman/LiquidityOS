/**
 * Anthropic Messages tool-loop provider (`ToolLoopProvider`) on the installed @anthropic-ai/sdk 1.16.0.
 *
 * Request (keys in this order so the body of request n, minus its closing `]}`, is a byte prefix of request n+1):
 *   { model, max_tokens, thinking?, output_config?: {effort}, tool_choice: {type:'auto', disable_parallel_tool_use:true},
 *     cache_control: {type:'ephemeral', ttl:'5m'},            // automatic latest-message breakpoint (bp2)
 *     system: [{type:'text', text, cache_control:{type:'ephemeral', ttl: staticCacheTtl}}],   // bp1: tools + system
 *     tools: [{name, description, input_schema, strict:true}],
 *     messages: [...] }                                        // assistant turns resent VERBATIM (raw content incl. thinking signatures)
 *   - No temperature/top_p/top_k (400 on API 2026-10-21); never a forced tool_choice (400 on Sonnet 5.5).
 *   - Thinking per model, fixed for the session (research/05 §2.4, research/14 §3): Sonnet 5.5 `between_tools` (default)
 *     or `adaptive`; Haiku 5.5 `disabled` (default); Opus 5.5 adaptive (omitted); unknown models: omitted.
 *   - The top-level `cache_control` is the SDK-typed automatic breakpoint ("applies a cache_control marker to the last
 *     cacheable block"), so earlier message blocks never change (prefix check + byte stability). 1h before 5m holds.
 * Exact request/response bytes are captured with a per-request SDK middleware (`request.body` is the encoded JSON;
 *   `response.clone().text()` the raw body) → `requestBodyHash` / `rawHash`.
 * Retries: SDK retries off; at most `maxRetries` (default 1) on 5xx / timeout / connection errors. Never on 429 (incl.
 *   the spend cap `enforced_spend_limit_reached`, mapped to kind 'spend_limit') or other 4xx.
 */
import Anthropic, { type ClientOptions, type Middleware } from '@anthropic-ai/sdk';
import { classifyAnthropicError, usageFromAnthropic } from '../../agent/llm/anthropic.ts';
import { computeCost, normalizeModelId, PRICES_VERIFIED_AT, worstCaseCostUsd, type PriceOverride } from '../../agent/llm/pricing.ts';
import { LlmProviderError } from '../../agent/llm/types.ts';
import { sha256Hex } from '../../lib/hash.ts';
import type { LoopBlock, LoopMessage, LoopRequest, LoopResponse, LoopStopReason, ToolLoopProvider } from '../contract.ts';

export type LoopThinking = 'between_tools' | 'adaptive' | 'disabled';
export type LoopEffort = 'low' | 'medium' | 'high';

export interface AnthropicLoopProfile {
  thinking: Anthropic.ThinkingConfigParam | null;
  effort: LoopEffort | null;
}

/** Per-model thinking/effort profile; throws on combinations the API rejects (fail fast, before any spend). */
export function anthropicLoopProfile(model: string, opts: { thinking?: LoopThinking; effort?: LoopEffort } = {}): AnthropicLoopProfile {
  const m = normalizeModelId(model);
  const effort = opts.effort ?? null;
  let thinking: Anthropic.ThinkingConfigParam | null;
  switch (m) {
    case 'claude-sonnet-5-5': {
      const t = opts.thinking ?? 'between_tools';
      if (t === 'disabled') throw new LlmProviderError('claude-sonnet-5-5 cannot disable thinking (lowest is between_tools)', { kind: 'config' });
      thinking = { type: t };
      break;
    }
    case 'claude-haiku-5-5': {
      const t = opts.thinking ?? 'disabled';
      if (t === 'between_tools') throw new LlmProviderError('between_tools is Sonnet 5.5 only', { kind: 'config' });
      thinking = { type: t };
      break;
    }
    case 'claude-opus-5-5': {
      const t = opts.thinking ?? 'adaptive';
      if (t !== 'adaptive') throw new LlmProviderError('claude-opus-5-5 thinking cannot be disabled', { kind: 'config' });
      thinking = null; // adaptive is the default: omit
      break;
    }
    default:
      thinking = opts.thinking === undefined ? null : { type: opts.thinking };
  }
  return { thinking, effort };
}

function toolResultBlock(p: Extract<LoopMessage, { role: 'user' }>['content'][number]): Anthropic.ContentBlockParam {
  if (p.type === 'text') return { type: 'text', text: p.text };
  return p.isError ? { type: 'tool_result', tool_use_id: p.toolUseId, content: p.content, is_error: true } : { type: 'tool_result', tool_use_id: p.toolUseId, content: p.content };
}

/** Assistant content to resend: the raw provider content verbatim when it is an Anthropic content array. */
function assistantContent(m: Extract<LoopMessage, { role: 'assistant' }>): Anthropic.ContentBlockParam[] {
  if (Array.isArray(m.raw)) return m.raw as Anthropic.ContentBlockParam[];
  // foreign raw (scripted runs): rebuild from the blocks deterministically
  return m.content.map((b): Anthropic.ContentBlockParam => {
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'thinking') return b.raw as Anthropic.ContentBlockParam;
    return { type: 'tool_use', id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> };
  });
}

export function toAnthropicMessages(messages: readonly LoopMessage[]): Anthropic.MessageParam[] {
  return messages.map((m) =>
    m.role === 'user' ? { role: 'user', content: m.content.map(toolResultBlock) } : { role: 'assistant', content: assistantContent(m) },
  );
}

export function toAnthropicTools(req: LoopRequest): Anthropic.Tool[] {
  return req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema, strict: t.strict }));
}

/** The exact request body (key order fixed; see the module doc). */
export function buildAnthropicLoopBody(model: string, req: LoopRequest, profile: AnthropicLoopProfile, autoCacheTtl: '5m' | '1h' = '5m'): Anthropic.MessageCreateParamsNonStreaming {
  const body: Record<string, unknown> = { model, max_tokens: req.maxTokens };
  if (profile.thinking) body.thinking = profile.thinking;
  if (profile.effort) body.output_config = { effort: profile.effort };
  body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
  // a 1h entry must come before any 5m entry: the automatic (later) breakpoint may be 1h only if the static one is 1h
  body.cache_control = { type: 'ephemeral', ttl: autoCacheTtl === '1h' && req.staticCacheTtl === '1h' ? '1h' : '5m' };
  body.system = [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral', ttl: req.staticCacheTtl } }];
  body.tools = toAnthropicTools(req);
  body.messages = toAnthropicMessages(req.messages);
  return body as unknown as Anthropic.MessageCreateParamsNonStreaming;
}

export function mapAnthropicStop(stop: string | null | undefined): LoopStopReason {
  switch (stop) {
    case 'tool_use':
      return 'tool_use';
    case 'end_turn':
      return 'end_turn';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

export function blocksFromAnthropic(content: readonly Anthropic.ContentBlock[]): LoopBlock[] {
  const out: LoopBlock[] = [];
  for (const b of content) {
    if (b.type === 'text') out.push({ type: 'text', text: b.text });
    else if (b.type === 'thinking' || b.type === 'redacted_thinking') out.push({ type: 'thinking', raw: b });
    else if (b.type === 'tool_use') out.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
  }
  return out;
}

export interface AnthropicLoopOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: 0 | 1;
  /** Custom fetch (tests, proxies). */
  fetch?: typeof fetch;
  thinking?: LoopThinking;
  effort?: LoopEffort;
  /** TTL of the automatic latest-message breakpoint (default 5m; requests inside a session are seconds apart). */
  autoCacheTtl?: '5m' | '1h';
  priceOverride?: PriceOverride;
}

export const DEFAULT_LOOP_MODEL = 'claude-sonnet-5-5';
export const PRICE_TABLE_VERSION = `anthropic-${PRICES_VERIFIED_AT}`;

export class AnthropicLoopProvider implements ToolLoopProvider {
  readonly name = 'anthropic' as const;
  readonly model: string;
  readonly profile: AnthropicLoopProfile;
  readonly autoCacheTtl: '5m' | '1h';
  private readonly client: Anthropic;
  private readonly timeoutMs: number;
  private readonly maxRetries: 0 | 1;
  private readonly priceOverride: PriceOverride | undefined;
  private last: { body: string; rawBody: string } | null = null;

  constructor(opts: AnthropicLoopOptions) {
    if (!opts.apiKey) throw new LlmProviderError('Anthropic loop provider needs an API key', { kind: 'config' });
    this.model = opts.model ?? DEFAULT_LOOP_MODEL;
    this.profile = anthropicLoopProfile(this.model, { ...(opts.thinking ? { thinking: opts.thinking } : {}), ...(opts.effort ? { effort: opts.effort } : {}) });
    this.autoCacheTtl = opts.autoCacheTtl ?? '5m';
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.maxRetries = opts.maxRetries ?? 1;
    this.priceOverride = opts.priceOverride;
    const co: ClientOptions = { apiKey: opts.apiKey, maxRetries: 0, timeout: this.timeoutMs };
    if (opts.baseURL) co.baseURL = opts.baseURL;
    if (opts.fetch) co.fetch = opts.fetch;
    this.client = new Anthropic(co);
  }

  /** Fixed per-session settings (transcript header). */
  settings(): Record<string, unknown> {
    return {
      thinking: this.profile.thinking?.type ?? 'default',
      effort: this.profile.effort ?? 'default',
      tool_choice: 'auto+disable_parallel_tool_use',
      strict: true,
      autoCacheTtl: this.autoCacheTtl,
      priceVersion: PRICE_TABLE_VERSION,
    };
  }

  buildBody(req: LoopRequest): Anthropic.MessageCreateParamsNonStreaming {
    return buildAnthropicLoopBody(this.model, req, this.profile, this.autoCacheTtl);
  }

  worstCaseUsd(req: LoopRequest): number {
    const chars = JSON.stringify(this.buildBody(req)).length;
    return worstCaseCostUsd(this.model, Math.ceil(chars / 3), req.maxTokens, this.priceOverride);
  }

  async send(req: LoopRequest): Promise<LoopResponse> {
    const body = this.buildBody(req);
    const timeout = req.timeoutMs ?? this.timeoutMs;
    const started = Date.now();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const captured: { body: string | null; response: string | null } = { body: null, response: null };
      const capture: Middleware = async (request, next) => {
        if (typeof request.body === 'string') captured.body = request.body;
        const res = await next(request);
        try {
          captured.response = await res.clone().text();
        } catch {
          captured.response = null;
        }
        return res;
      };
      try {
        const msg = await this.client.messages.create(body, { timeout, maxRetries: 0, middleware: [capture] });
        if (!msg || !Array.isArray(msg.content)) throw new LlmProviderError('Anthropic response has no content array', { kind: 'bad_response', attempts });
        const usage = usageFromAnthropic(msg.usage);
        const model = msg.model || this.model;
        const sentBody = captured.body ?? JSON.stringify(body);
        const rawBody = captured.response ?? JSON.stringify(msg);
        const out: LoopResponse = {
          content: blocksFromAnthropic(msg.content),
          raw: msg.content,
          stopReason: mapAnthropicStop(msg.stop_reason),
          usage,
          costUsd: computeCost(model, usage, this.priceOverride).usd,
          latencyMs: Date.now() - started,
          requestBodyHash: sha256Hex(sentBody),
          rawHash: sha256Hex(rawBody),
        };
        const rid = (msg as { _request_id?: string | null })._request_id;
        if (typeof rid === 'string') out.requestId = rid;
        this.last = { body: sentBody, rawBody };
        return out;
      } catch (e) {
        const err = classifyAnthropicError(e, attempts);
        if (err.retryable && attempts <= this.maxRetries) continue;
        throw err;
      }
    }
  }

  /** Exact bytes of the last successful exchange (private transcript sidecar). */
  lastExchange(): { body: string; rawBody: string } | null {
    return this.last;
  }
}
