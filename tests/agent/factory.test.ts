import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../../src/agent/llm/anthropic.ts';
import { createFallbackProvider, createProvider, createProviderOrStub, type ProviderEnv } from '../../src/agent/llm/factory.ts';
import { OpenAiCompatibleProvider } from '../../src/agent/llm/openai-compatible.ts';
import { parsePriceOverride } from '../../src/agent/llm/pricing.ts';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { LlmProviderError } from '../../src/agent/llm/types.ts';

const base: ProviderEnv = {
  LLM_PROVIDER: 'stub',
  ANTHROPIC_API_KEY: undefined,
  ANTHROPIC_BASE_URL: undefined,
  OPENAI_COMPAT_BASE_URL: undefined,
  OPENAI_COMPAT_API_KEY: undefined,
  LLM_MODEL: undefined,
  LLM_FALLBACK_MODEL: undefined,
};

describe('createProvider', () => {
  it('stub by default', () => {
    const p = createProvider(base);
    expect(p).toBeInstanceOf(StubProvider);
    expect(p.model).toBe('stub-engine');
    expect(createFallbackProvider({ ...base, LLM_FALLBACK_MODEL: 'x' })).toBeNull();
  });

  it('anthropic without a key throws a clear config error (no secret echoed)', () => {
    let err: unknown;
    try {
      createProvider({ ...base, LLM_PROVIDER: 'anthropic' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LlmProviderError);
    expect((err as LlmProviderError).kind).toBe('config');
    expect((err as Error).message).toMatch(/ANTHROPIC_API_KEY/);
    const fb = createProviderOrStub({ ...base, LLM_PROVIDER: 'anthropic' });
    expect(fb.fellBackToStub).toBe(true);
    expect(fb.provider).toBeInstanceOf(StubProvider);
  });

  it('anthropic with a key: default model Sonnet 5.5, LLM_MODEL override, fallback model', () => {
    const env: ProviderEnv = { ...base, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real' };
    const p = createProvider(env);
    expect(p).toBeInstanceOf(AnthropicProvider);
    expect(p.model).toBe('claude-sonnet-5-5');
    expect(createProvider({ ...env, LLM_MODEL: 'claude-haiku-5-5' }).model).toBe('claude-haiku-5-5');
    expect(createFallbackProvider({ ...env, LLM_FALLBACK_MODEL: 'claude-haiku-5-5' })?.model).toBe('claude-haiku-5-5');
    expect(createFallbackProvider(env)).toBeNull();
  });

  it('openai-compatible needs base URL and model', () => {
    expect(() => createProvider({ ...base, LLM_PROVIDER: 'openai-compatible' })).toThrow(/OPENAI_COMPAT_BASE_URL, LLM_MODEL/);
    const p = createProvider({ ...base, LLM_PROVIDER: 'openai-compatible', OPENAI_COMPAT_BASE_URL: 'http://localhost:11434/v1', LLM_MODEL: 'qwen3:8b' });
    expect(p).toBeInstanceOf(OpenAiCompatibleProvider);
    expect(p.model).toBe('qwen3:8b');
  });

  it('parsePriceOverride reads optional LLM_PRICE_* vars', () => {
    expect(parsePriceOverride({})).toBeUndefined();
    expect(parsePriceOverride({ LLM_PRICE_INPUT_PER_MTOK: '0.5' })).toBeUndefined();
    expect(parsePriceOverride({ LLM_PRICE_INPUT_PER_MTOK: '0.5', LLM_PRICE_OUTPUT_PER_MTOK: '1.5', LLM_PRICE_CACHE_READ_PER_MTOK: 'x' })).toEqual({
      inputPerMTok: 0.5,
      outputPerMTok: 1.5,
    });
  });
});
