/**
 * Named LLM provider profiles (src/config/llm-profile.ts): discovery, the overlay (complete per profile: global
 * prices / knobs cleared), anthropic vs OpenAI-compatible key mapping, argv / env selection. Fake values only.
 */
import { describe, expect, it } from 'vitest';
import { LlmProfileError, profileArg, profileNames, profileOverlay } from '../../src/config/llm-profile.ts';

const ENV = {
  LLM_PROFILE_NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
  LLM_PROFILE_NVIDIA_API_KEY: 'nv-fake',
  LLM_PROFILE_NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  LLM_PROFILE_NVIDIA_RATE_LIMIT_RETRIES: '3',
  LLM_PROFILE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  LLM_PROFILE_GEMINI_API_KEY: 'g-fake',
  LLM_PROFILE_GEMINI_MODEL: 'gemini-x-pro',
  LLM_PROFILE_GEMINI_PRICE_INPUT_PER_MTOK: '1.25',
  LLM_PROFILE_GEMINI_PRICE_OUTPUT_PER_MTOK: '10',
  LLM_PROFILE_GEMINI_PARALLEL_TOOL_CALLS_PARAM: '0',
  LLM_PROFILE_CLAUDE_PROVIDER: 'anthropic',
  LLM_PROFILE_CLAUDE_API_KEY: 'a-fake',
  LLM_PROFILE_CLAUDE_MODEL: 'claude-sonnet-5-5',
  LLM_PROFILE_EMPTY_MODEL: '',
  LLM_PRICE_INPUT_PER_MTOK: '99',
  OPENAI_COMPAT_STRICT_TOOLS: '0',
};

describe('LLM provider profiles', () => {
  it('lists configured profiles (a profile needs a non-empty key)', () => {
    expect(profileNames(ENV)).toEqual(['claude', 'gemini', 'nvidia']);
  });

  it('OpenAI-compatible overlay: base URL, key, model, own prices and knobs; global prices / knobs cleared', () => {
    const g = profileOverlay('gemini', ENV);
    expect(g).toMatchObject({ LLM_PROVIDER: 'openai-compatible', LLM_MODEL: 'gemini-x-pro', OPENAI_COMPAT_BASE_URL: ENV.LLM_PROFILE_GEMINI_BASE_URL, OPENAI_COMPAT_API_KEY: 'g-fake', LLM_PRICE_INPUT_PER_MTOK: '1.25', LLM_PRICE_OUTPUT_PER_MTOK: '10', OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM: '0' });
    expect('OPENAI_COMPAT_STRICT_TOOLS' in g && g.OPENAI_COMPAT_STRICT_TOOLS).toBeUndefined();
    const n = profileOverlay('NVIDIA', ENV);
    expect(n.LLM_PRICE_INPUT_PER_MTOK).toBeUndefined(); // the global 99 never leaks into the nvidia run
    expect(n.OPENAI_COMPAT_RATE_LIMIT_RETRIES).toBe('3');
    expect(n.OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM).toBeUndefined();
  });

  it('anthropic overlay maps the key to ANTHROPIC_API_KEY', () => {
    const c = profileOverlay('claude', ENV);
    expect(c).toMatchObject({ LLM_PROVIDER: 'anthropic', LLM_MODEL: 'claude-sonnet-5-5', ANTHROPIC_API_KEY: 'a-fake' });
    expect(c.OPENAI_COMPAT_API_KEY).toBeUndefined();
  });

  it('refuses unknown profiles and lists the configured ones; argv beats LLM_PROFILE', () => {
    expect(() => profileOverlay('groq', ENV)).toThrow(/unknown LLM profile 'groq' \(configured: claude, gemini, nvidia\)/);
    expect(() => profileOverlay('x', {})).toThrow(LlmProfileError);
    expect(profileArg(['agent', '--llm-profile', 'gemini'], { LLM_PROFILE: 'nvidia' })).toBe('gemini');
    expect(profileArg(['agent'], { LLM_PROFILE: 'nvidia' })).toBe('nvidia');
    expect(profileArg(['agent'], {})).toBeNull();
    expect(() => profileArg(['--llm-profile'], {})).toThrow(/needs a profile name/);
  });
});
