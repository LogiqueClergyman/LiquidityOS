import { describe, expect, it } from 'vitest';
import { confirmGuard, estimateCost, formatEstimate, llmProviderGuard } from '../../src/replay/llm-dev.ts';
import { parseArgs, runCli } from '../../scripts/replay.ts';

const STUB_ENV = { LLM_PROVIDER: 'stub' as const, ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined, OPENAI_COMPAT_BASE_URL: undefined, OPENAI_COMPAT_API_KEY: undefined, LLM_MODEL: undefined, LLM_FALLBACK_MODEL: undefined };
const NO_KEY_ENV = { ...STUB_ENV, LLM_PROVIDER: 'anthropic' as const };

/** A DB factory that fails the test if the CLI touches the database before the guard. */
const noDb = () => {
  throw new Error('the guard must refuse before opening the database');
};

async function run(argv: string[], env: typeof STUB_ENV | typeof NO_KEY_ENV) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { env: () => env, db: noDb, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('replay CLI guard (paid LLM commands)', () => {
  it('refuses `test --llm` with the stub provider, before touching the DB', async () => {
    const r = await run(['test', '--llm', '--yes'], STUB_ENV);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/stub/);
    expect(r.err).toMatch(/refusing test --llm/);
  });

  it('refuses `test --llm` with LLM_PROVIDER=anthropic but no ANTHROPIC_API_KEY', async () => {
    const r = await run(['test', '--llm', '--yes'], NO_KEY_ENV);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/ANTHROPIC_API_KEY is not set/);
  });

  it('refuses prompt-dev and ab the same way', async () => {
    for (const argv of [['prompt-dev', '--n', '150', '--yes'], ['ab', '--n', '50', '--models', 'claude-haiku-5-5,claude-sonnet-5-5', '--yes']]) {
      const r = await run(argv, STUB_ENV);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/stub/);
      const k = await run(argv, NO_KEY_ENV);
      expect(k.code).toBe(2);
      expect(k.err).toMatch(/ANTHROPIC_API_KEY/);
    }
  });

  it('pure guards: provider check, then --yes after the estimate', () => {
    expect(llmProviderGuard(STUB_ENV, 'x')).toMatchObject({ ok: false, code: 'STUB_PROVIDER' });
    expect(llmProviderGuard(NO_KEY_ENV, 'x')).toMatchObject({ ok: false, code: 'MISSING_KEY' });
    expect(llmProviderGuard({ ...NO_KEY_ENV, ANTHROPIC_API_KEY: 'sk-test' }, 'x')).toEqual({ ok: true });
    expect(llmProviderGuard({ ...STUB_ENV, LLM_PROVIDER: 'openai-compatible' }, 'x')).toMatchObject({ ok: false, code: 'MISSING_KEY' });
    expect(confirmGuard(false, 'x')).toMatchObject({ ok: false, code: 'NEEDS_YES' });
    expect(confirmGuard(true, 'x')).toEqual({ ok: true });
  });

  it('cost estimate: typical ≤ worst case, scales with the call count', () => {
    const a = estimateCost('claude-haiku-5-5', 100, 9000, 6000);
    const b = estimateCost('claude-haiku-5-5', 200, 9000, 6000);
    expect(a.priced).toBe(true);
    expect(a.typicalUsd).toBeGreaterThan(0);
    expect(a.typicalUsd).toBeLessThanOrEqual(a.worstUsd);
    expect(b.worstUsd).toBeCloseTo(2 * a.worstUsd, 9);
    const s = estimateCost('claude-sonnet-5-5', 100, 9000, 6000);
    expect(s.worstUsd).toBeGreaterThan(a.worstUsd);
    expect(formatEstimate(a, 'test')).toMatch(/~100 decision-step calls on claude-haiku-5-5/);
    expect(estimateCost('some-unknown-model', 10, 100, 100).priced).toBe(false);
  });

  it('argument parsing and help', async () => {
    const p = parseArgs(['ab', '--n', '50', '--models', 'a,b', '--yes', 'pos']);
    expect(p.cmd).toBe('ab');
    expect(p.flags.get('n')).toBe('50');
    expect(p.flags.get('models')).toBe('a,b');
    expect(p.flags.get('yes')).toBe(true);
    expect(p.pos).toEqual(['pos']);
    const out: string[] = [];
    expect(await runCli(['help'], { out: (s) => out.push(s) })).toBe(0);
    expect(out.join('\n')).toMatch(/REPLAY CLI/);
    expect(await runCli(['nope'], { out: () => {} })).toBe(1);
  });
});
