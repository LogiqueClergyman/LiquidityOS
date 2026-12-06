/**
 * Tool-loop provider factory from the validated Env (same variables as the single-call decision step: LLM_PROVIDER,
 * ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL, OPENAI_COMPAT_BASE_URL / OPENAI_COMPAT_API_KEY, LLM_MODEL; prices for models
 * not in the table from LLM_PRICE_* via parsePriceOverride). Per-run model settings (thinking, effort, reasoning effort,
 * parallel_tool_calls support, extra body) are options, fixed for the whole run. `stub` has no tool-loop provider: the
 * caller uses the engine decider (or a ScriptedProvider in tests). Never echoes secret values.
 */
import { parsePriceOverride, type PriceOverride } from '../../agent/llm/pricing.ts';
import { LlmProviderError } from '../../agent/llm/types.ts';
import type { ProviderEnv } from '../../agent/llm/factory.ts';
import type { ToolLoopProvider } from '../contract.ts';
import { AnthropicLoopProvider, DEFAULT_LOOP_MODEL, type LoopEffort, type LoopThinking } from './anthropic-loop.ts';
import { OpenAiLoopProvider, type ReasoningEffort } from './openai-loop.ts';

export interface CreateLoopProviderOptions {
  model?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  priceOverride?: PriceOverride;
  /** Anthropic: thinking mode (Sonnet 5.5 default between_tools; Haiku 5.5 default disabled) and effort. */
  thinking?: LoopThinking;
  effort?: LoopEffort;
  /** OpenAI-compatible: reasoning effort (default 'low' per research/17), parallel_tool_calls support, extra body. */
  reasoningEffort?: ReasoningEffort | null;
  parallelToolCallsParam?: boolean;
  extraBody?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** OpenAI-compatible wire knobs; default parseOpenAiCompatKnobs(process.env). */
  envKnobs?: OpenAiCompatEnvKnobs;
}

/** Wire knobs for OpenAI-compatible servers that reject optional parameters (vLLM/NIM, Groq, Ollama, …). Read from
 *  process env (not secrets, not in the validated Env schema), like LLM_PRICE_*:
 *    OPENAI_COMPAT_REASONING_EFFORT   none|minimal|low|medium|high|off   (off → not sent; non-reasoning models)
 *    OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM  0|false|omit             (→ `parallel_tool_calls` not sent)
 *    OPENAI_COMPAT_STRICT_TOOLS       0|false                           (→ tools sent with strict:false)
 *    OPENAI_COMPAT_TOKEN_PARAM        max_tokens|max_completion_tokens
 *    OPENAI_COMPAT_RATE_LIMIT_RETRIES 0..10                             (429 back-off retries; default 0)
 *    OPENAI_COMPAT_TRANSIENT_RETRIES  0..10                             (5xx / timeout / network retries with
 *                                                                        exponential back-off; default: 1 immediate)
 *    OPENAI_COMPAT_SERVICE_TIER       flex|priority|default|auto        (→ `service_tier`; Gemini Flex = 50% price,
 *                                                                        sheddable: pair with retries + long timeout)
 *    OPENAI_COMPAT_TIER_FALLBACK_MS   1000..600000                      (flex attempt slower than this, or refused
 *                                                                        503/429 → re-sent once on the standard tier)
 *    OPENAI_COMPAT_TIER_FALLBACK_PRICE_MULT  1..10 (default 2)          (standard price = flex price × this)
 *  Explicit caller options win over these; these win over the code defaults. Invalid values throw (config error). */
export interface OpenAiCompatEnvKnobs {
  reasoningEffort?: ReasoningEffort | null;
  parallelToolCallsParam?: boolean;
  strictTools?: boolean;
  tokenParam?: 'max_tokens' | 'max_completion_tokens';
  rateLimitRetries?: number;
  transientRetries?: number;
  serviceTier?: 'flex' | 'priority' | 'default' | 'auto';
  tierFallback?: { afterMs: number; priceMultiplier: number };
}

const SERVICE_TIERS = ['flex', 'priority', 'default', 'auto'] as const;

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;

export function parseOpenAiCompatKnobs(src: Record<string, string | undefined>): OpenAiCompatEnvKnobs {
  const out: OpenAiCompatEnvKnobs = {};
  const val = (k: string): string | undefined => {
    const v = src[k]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };
  const bad = (k: string, v: string, want: string): never => {
    throw new LlmProviderError(`${k}=${v} is invalid (expected ${want})`, { kind: 'config' });
  };
  const re = val('OPENAI_COMPAT_REASONING_EFFORT');
  if (re !== undefined) {
    const v = re.toLowerCase();
    if (v === 'off') out.reasoningEffort = null;
    else if ((EFFORTS as readonly string[]).includes(v)) out.reasoningEffort = v as ReasoningEffort;
    else bad('OPENAI_COMPAT_REASONING_EFFORT', re, `${EFFORTS.join('|')}|off`);
  }
  const pp = val('OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM');
  if (pp !== undefined) {
    const v = pp.toLowerCase();
    if (['0', 'false', 'omit', 'off', 'no'].includes(v)) out.parallelToolCallsParam = false;
    else if (['1', 'true', 'send', 'on', 'yes'].includes(v)) out.parallelToolCallsParam = true;
    else bad('OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM', pp, '0|1');
  }
  const st = val('OPENAI_COMPAT_STRICT_TOOLS');
  if (st !== undefined) {
    const v = st.toLowerCase();
    if (['0', 'false', 'off', 'no'].includes(v)) out.strictTools = false;
    else if (['1', 'true', 'on', 'yes'].includes(v)) out.strictTools = true;
    else bad('OPENAI_COMPAT_STRICT_TOOLS', st, '0|1');
  }
  const tp = val('OPENAI_COMPAT_TOKEN_PARAM');
  if (tp !== undefined) {
    if (tp === 'max_tokens' || tp === 'max_completion_tokens') out.tokenParam = tp;
    else bad('OPENAI_COMPAT_TOKEN_PARAM', tp, 'max_tokens|max_completion_tokens');
  }
  const rl = val('OPENAI_COMPAT_RATE_LIMIT_RETRIES');
  if (rl !== undefined) {
    const n = Number(rl);
    if (!Number.isInteger(n) || n < 0 || n > 10) bad('OPENAI_COMPAT_RATE_LIMIT_RETRIES', rl, 'an integer 0..10');
    out.rateLimitRetries = n;
  }
  const tr = val('OPENAI_COMPAT_TRANSIENT_RETRIES');
  if (tr !== undefined) {
    const n = Number(tr);
    if (!Number.isInteger(n) || n < 0 || n > 10) bad('OPENAI_COMPAT_TRANSIENT_RETRIES', tr, 'an integer 0..10');
    out.transientRetries = n;
  }
  const tfm = val('OPENAI_COMPAT_TIER_FALLBACK_MS');
  if (tfm !== undefined) {
    const ms = Number(tfm);
    if (!Number.isInteger(ms) || ms < 1000 || ms > 600_000) bad('OPENAI_COMPAT_TIER_FALLBACK_MS', tfm, 'an integer 1000..600000');
    const pm = val('OPENAI_COMPAT_TIER_FALLBACK_PRICE_MULT');
    const k = pm === undefined ? 2 : Number(pm);
    if (!Number.isFinite(k) || k < 1 || k > 10) bad('OPENAI_COMPAT_TIER_FALLBACK_PRICE_MULT', pm ?? '', 'a number 1..10');
    out.tierFallback = { afterMs: ms, priceMultiplier: k };
  }
  const sv = val('OPENAI_COMPAT_SERVICE_TIER');
  if (sv !== undefined) {
    const v = sv.toLowerCase();
    if ((SERVICE_TIERS as readonly string[]).includes(v)) out.serviceTier = v as (typeof SERVICE_TIERS)[number];
    else bad('OPENAI_COMPAT_SERVICE_TIER', sv, SERVICE_TIERS.join('|'));
  }
  return out;
}

export function createLoopProvider(env: ProviderEnv, opts: CreateLoopProviderOptions = {}): ToolLoopProvider {
  const price = opts.priceOverride ?? parsePriceOverride(process.env);
  switch (env.LLM_PROVIDER) {
    case 'anthropic': {
      if (!env.ANTHROPIC_API_KEY) throw new LlmProviderError('LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set', { kind: 'config' });
      return new AnthropicLoopProvider({
        apiKey: env.ANTHROPIC_API_KEY,
        model: opts.model ?? env.LLM_MODEL ?? DEFAULT_LOOP_MODEL,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.thinking ? { thinking: opts.thinking } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(price ? { priceOverride: price } : {}),
        // retry knobs shared with the OpenAI-compatible adapter (LLM_PROFILE_<NAME>_RATE_LIMIT_RETRIES / _TRANSIENT_RETRIES)
        ...(() => {
          const k = opts.envKnobs ?? parseOpenAiCompatKnobs(process.env);
          return {
            ...(k.rateLimitRetries ? { rateLimitRetries: k.rateLimitRetries } : {}),
            ...(k.transientRetries !== undefined ? { transientRetries: k.transientRetries } : {}),
            ...(k.strictTools !== undefined ? { strictTools: k.strictTools } : {}),
          };
        })(),
      });
    }
    case 'openai-compatible': {
      const model = opts.model ?? env.LLM_MODEL;
      if (!env.OPENAI_COMPAT_BASE_URL || !model) throw new LlmProviderError('LLM_PROVIDER=openai-compatible needs OPENAI_COMPAT_BASE_URL and LLM_MODEL', { kind: 'config' });
      const knobs = opts.envKnobs ?? parseOpenAiCompatKnobs(process.env);
      const effort = opts.reasoningEffort !== undefined ? opts.reasoningEffort : knobs.reasoningEffort !== undefined ? knobs.reasoningEffort : 'low';
      const parallel = opts.parallelToolCallsParam ?? knobs.parallelToolCallsParam;
      return new OpenAiLoopProvider({
        baseURL: env.OPENAI_COMPAT_BASE_URL,
        model,
        ...(env.OPENAI_COMPAT_API_KEY ? { apiKey: env.OPENAI_COMPAT_API_KEY } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(effort !== null ? { reasoningEffort: effort } : {}),
        ...(parallel !== undefined ? { parallelToolCallsParam: parallel } : {}),
        ...(knobs.strictTools !== undefined ? { strictTools: knobs.strictTools } : {}),
        ...(knobs.tokenParam ? { tokenParam: knobs.tokenParam } : {}),
        ...(knobs.rateLimitRetries ? { rateLimitRetries: knobs.rateLimitRetries } : {}),
        ...(knobs.transientRetries !== undefined ? { transientRetries: knobs.transientRetries } : {}),
        ...(knobs.tierFallback ? { tierFallback: knobs.tierFallback } : {}),
        ...(opts.extraBody || knobs.serviceTier ? { extraBody: { ...(knobs.serviceTier ? { service_tier: knobs.serviceTier } : {}), ...(opts.extraBody ?? {}) } } : {}),
        ...(opts.headers ? { headers: opts.headers } : {}),
        ...(price ? { price } : {}),
      });
    }
    case 'stub':
      throw new LlmProviderError('LLM_PROVIDER=stub has no tool-loop provider (use the engine decider)', { kind: 'config' });
    default: {
      const never: never = env.LLM_PROVIDER;
      throw new LlmProviderError(`Unknown LLM_PROVIDER: ${String(never)}`, { kind: 'config' });
    }
  }
}
