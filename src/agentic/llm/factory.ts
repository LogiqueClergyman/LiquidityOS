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
      });
    }
    case 'openai-compatible': {
      const model = opts.model ?? env.LLM_MODEL;
      if (!env.OPENAI_COMPAT_BASE_URL || !model) throw new LlmProviderError('LLM_PROVIDER=openai-compatible needs OPENAI_COMPAT_BASE_URL and LLM_MODEL', { kind: 'config' });
      const effort = opts.reasoningEffort === undefined ? 'low' : opts.reasoningEffort;
      return new OpenAiLoopProvider({
        baseURL: env.OPENAI_COMPAT_BASE_URL,
        model,
        ...(env.OPENAI_COMPAT_API_KEY ? { apiKey: env.OPENAI_COMPAT_API_KEY } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(effort !== null ? { reasoningEffort: effort } : {}),
        ...(opts.parallelToolCallsParam !== undefined ? { parallelToolCallsParam: opts.parallelToolCallsParam } : {}),
        ...(opts.extraBody ? { extraBody: opts.extraBody } : {}),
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
