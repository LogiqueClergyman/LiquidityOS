/**
 * Provider factory: LLM_PROVIDER → adapter. Throws a clear error when a required setting is
 * missing (never echoes secret values); the caller decides whether to fall back to the stub.
 */
import type { Env } from '../../config/env.ts';
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from './anthropic.ts';
import { OpenAiCompatibleProvider } from './openai-compatible.ts';
import { parsePriceOverride, type PriceOverride } from './pricing.ts';
import { StubProvider } from './stub.ts';
import { LlmProviderError, type LlmProvider } from './types.ts';

export type ProviderEnv = Pick<
  Env,
  'LLM_PROVIDER' | 'ANTHROPIC_API_KEY' | 'ANTHROPIC_BASE_URL' | 'OPENAI_COMPAT_BASE_URL' | 'OPENAI_COMPAT_API_KEY' | 'LLM_MODEL' | 'LLM_FALLBACK_MODEL'
>;

export interface CreateProviderOptions {
  /** Override the model (e.g. to build the fallback provider). */
  model?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Prices for models missing from the table; default: LLM_PRICE_* process env vars, if set. */
  priceOverride?: PriceOverride;
}

export function createProvider(env: ProviderEnv, opts: CreateProviderOptions = {}): LlmProvider {
  const priceOverride = opts.priceOverride ?? parsePriceOverride(process.env);
  switch (env.LLM_PROVIDER) {
    case 'stub':
      return new StubProvider();
    case 'anthropic': {
      if (!env.ANTHROPIC_API_KEY) {
        throw new LlmProviderError('LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set (put it in .env, or use LLM_PROVIDER=stub)', {
          kind: 'config',
        });
      }
      return new AnthropicProvider({
        apiKey: env.ANTHROPIC_API_KEY,
        model: opts.model ?? env.LLM_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(priceOverride ? { priceOverride } : {}),
      });
    }
    case 'openai-compatible': {
      const model = opts.model ?? env.LLM_MODEL;
      if (!env.OPENAI_COMPAT_BASE_URL || !model) {
        const missing = [!env.OPENAI_COMPAT_BASE_URL ? 'OPENAI_COMPAT_BASE_URL' : '', !model ? 'LLM_MODEL' : ''].filter(Boolean).join(', ');
        throw new LlmProviderError(`LLM_PROVIDER=openai-compatible but ${missing} is not set (see .env.example)`, { kind: 'config' });
      }
      return new OpenAiCompatibleProvider({
        baseURL: env.OPENAI_COMPAT_BASE_URL,
        model,
        ...(env.OPENAI_COMPAT_API_KEY ? { apiKey: env.OPENAI_COMPAT_API_KEY } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(priceOverride ? { priceOverride } : {}),
      });
    }
    default: {
      const never: never = env.LLM_PROVIDER;
      throw new LlmProviderError(`Unknown LLM_PROVIDER: ${String(never)}`, { kind: 'config' });
    }
  }
}

/** Fallback provider on LLM_FALLBACK_MODEL (same provider kind), or null when not configured / stub. */
export function createFallbackProvider(env: ProviderEnv, opts: Omit<CreateProviderOptions, 'model'> = {}): LlmProvider | null {
  if (env.LLM_PROVIDER === 'stub' || !env.LLM_FALLBACK_MODEL) return null;
  return createProvider(env, { ...opts, model: env.LLM_FALLBACK_MODEL });
}

/** Convenience: the configured provider, or the stub (with the reason) if configuration is incomplete. */
export function createProviderOrStub(env: ProviderEnv, opts: CreateProviderOptions = {}): { provider: LlmProvider; fellBackToStub: boolean; reason?: string } {
  try {
    return { provider: createProvider(env, opts), fellBackToStub: false };
  } catch (e) {
    return { provider: new StubProvider(), fellBackToStub: true, reason: e instanceof Error ? e.message : String(e) };
  }
}
