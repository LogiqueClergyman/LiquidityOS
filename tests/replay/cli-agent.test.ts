/**
 * Agent-mode replay CLI guards (scripts/replay-agent.ts): HOLDOUT-2 acknowledgement, no second run of a configuration
 * on HOLDOUT-2, frozen-configuration drift, LLM refusal without a configured key (after the cost estimate), --yes,
 * development windows only for `agent engine`, the cost table and the session cost model.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ProviderEnv } from '../../src/agent/llm/factory.ts';
import { agentCostTable, agentLlmProviderGuard, agentPromptVersion, estimateSessionCost, sessionUsage, staticPrefixTokens } from '../../src/replay/agent-llm-guard.ts';
import { HOLDOUT2 } from '../../src/replay/windows.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import { agentConfigKey, buildFrozenAgentParams, frozenMismatches, H2_BASE_RUN, H2_ENGINE_RUN, holdout2RunsOf, parseArgs, repeatStability, runAgentCli } from '../../scripts/replay-agent.ts';

let dir: string;
let frozenFile: string;

function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db as unknown as DB;
}

function cli(argv: string[], over: { env?: Partial<ProviderEnv>; db?: DB; frozen?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  let dbCalls = 0;
  const db = over.db ?? memDb();
  const env = { LLM_PROVIDER: 'stub', LLM_DAILY_BUDGET_USD: 3, ...(over.env ?? {}) } as ProviderEnv;
  const run = runAgentCli(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    db: () => {
      dbCalls += 1;
      return db;
    },
    env: () => env,
    frozenFile: over.frozen ?? frozenFile,
    noResults: true,
  });
  return run.then((code) => ({ code, out, err, dbCalls: () => dbCalls }));
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-cli-'));
  frozenFile = join(dir, 'frozen-agent-params.json');
  writeFileSync(frozenFile, JSON.stringify(buildFrozenAgentParams(null)));
});

describe('HOLDOUT-2 acknowledgement and no re-run', () => {
  it('every HOLDOUT-2 command needs --holdout2 (refused before the DB is opened)', async () => {
    for (const argv of [['holdout2', 'base'], ['holdout2', 'earn10'], ['holdout2', 'baselines'], ['agent', 'holdout2', 'engine'], ['agent', 'baselines', '--window', 'holdout2']]) {
      const r = await cli(argv);
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err.join('\n')).toMatch(/--holdout2 to acknowledge/);
      expect(r.dbCalls()).toBe(0);
    }
  });

  it('the LLM HOLDOUT-2 run needs --holdout2 too', async () => {
    const r = await cli(['agent', 'holdout2', 'agent', '--yes']);
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/--holdout2/);
  });

  it('refuses a configuration that already ran on HOLDOUT-2 (same run id or same configKey) unless --force-rerun', async () => {
    const db = memDb();
    db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-test', 'x', 0, ?, ?, '{}', 'done', '{}')`).run(H2_ENGINE_RUN('balanced'), HOLDOUT2.start, HOLDOUT2.end);
    const r = await cli(['agent', 'holdout2', 'engine', '--holdout2'], { db });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/already ran on HOLDOUT-2 .*holdout2-engine-1\.1-balanced/);

    const fz = buildFrozenAgentParams(null);
    const key = agentConfigKey(fz, 'engine', 'balanced', null);
    const db2 = memDb();
    db2.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES ('other-id', 'replay-test', 'x', 0, ?, ?, '{}', 'running', ?)`).run(HOLDOUT2.start + 86_400, HOLDOUT2.start + 2 * 86_400, JSON.stringify({ configKey: key }));
    expect(holdout2RunsOf(db2, key, null)).toEqual([{ id: 'other-id', status: 'running' }]);
    const r2 = await cli(['agent', 'holdout2', 'engine', '--holdout2'], { db: db2 });
    expect(r2.code).toBe(2);
    expect(r2.err.join('\n')).toMatch(/other-id \[running\]/);
    // a run with the same key outside HOLDOUT-2 does not count
    const db3 = memDb();
    db3.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES ('dev', 'replay-test', 'x', 0, ?, ?, '{}', 'done', ?)`).run(HOLDOUT2.end + 100 * 86_400, HOLDOUT2.end + 101 * 86_400, JSON.stringify({ configKey: key }));
    expect(holdout2RunsOf(db3, key, null)).toEqual([]);
  });

  it('holdout2 base: a prior run with the fixed id is refused', async () => {
    const db = memDb();
    db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-test', 'x', 0, ?, ?, '{}', 'done', '{}')`).run(H2_BASE_RUN, HOLDOUT2.start, HOLDOUT2.end);
    const r = await cli(['holdout2', 'base', '--holdout2'], { db });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/second look/);
  });

  it('refuses the frozen run when the code no longer matches the frozen configuration', async () => {
    const f = join(dir, 'frozen-drift.json');
    const fz = buildFrozenAgentParams(null);
    writeFileSync(f, JSON.stringify({ ...fz, kappaFee: { ...fz.kappaFee, 'v2:9': 1 } }));
    const r = await cli(['agent', 'holdout2', 'engine', '--holdout2'], { frozen: f });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/no longer matches the frozen configuration .*κ_fee/);
    expect(frozenMismatches(fz)).toEqual([]);
  });
});

describe('LLM guards (estimate first, refuse without a key, --yes)', () => {
  it('prints the session and cost estimate first, then refuses the stub provider', async () => {
    const r = await cli(['agent', 'dev', '--window', 'validate', '--sessions', '40', '--yes']);
    expect(r.code).toBe(2);
    const text = r.out.join('\n');
    expect(text).toMatch(/agent dev .*estimate/);
    expect(text).toMatch(/sessions ≈ \$[\d.]+ on openai\/gpt-6-luna/);
    expect(text).toMatch(/claude-sonnet-5-5/);
    expect(r.err.join('\n')).toMatch(/LLM_PROVIDER=stub has no tool-loop provider/);
  });

  it('refuses an OpenAI-compatible endpoint without a key and Anthropic without a key', async () => {
    const a = await cli(['agent', 'dev', '--window', 'validate', '--sessions', '10', '--yes'], { env: { LLM_PROVIDER: 'openai-compatible', OPENAI_COMPAT_BASE_URL: 'https://example.invalid/v1', LLM_MODEL: 'openai/gpt-6-luna' } });
    expect(a.code).toBe(2);
    expect(a.err.join('\n')).toMatch(/OPENAI_COMPAT_API_KEY/);
    const b = await cli(['agent', 'holdout2', 'agent', '--holdout2', '--yes'], { env: { LLM_PROVIDER: 'anthropic' } });
    expect(b.code).toBe(2);
    expect(b.err.join('\n')).toMatch(/ANTHROPIC_API_KEY is not set/);
    expect(b.out.join('\n')).toMatch(/estimate/);
  });

  it('needs --yes even with a configured key (and never runs without it)', async () => {
    const r = await cli(['agent', 'dev', '--window', 'validate', '--sessions', '10'], { env: { LLM_PROVIDER: 'openai-compatible', OPENAI_COMPAT_BASE_URL: 'https://example.invalid/v1', OPENAI_COMPAT_API_KEY: 'k', LLM_MODEL: 'openai/gpt-6-luna' } });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/re-run with --yes/);
  });

  it('agentLlmProviderGuard', () => {
    expect(agentLlmProviderGuard({ LLM_PROVIDER: 'stub' }, 'x')).toMatchObject({ ok: false, code: 'STUB_PROVIDER' });
    expect(agentLlmProviderGuard({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' }, 'x')).toEqual({ ok: true });
    expect(agentLlmProviderGuard({ LLM_PROVIDER: 'openai-compatible', OPENAI_COMPAT_BASE_URL: 'u', OPENAI_COMPAT_API_KEY: 'k', LLM_MODEL: 'm' }, 'x')).toEqual({ ok: true });
  });
});

describe('development windows and arguments', () => {
  it('agent engine refuses HOLDOUT-2 and unknown windows', async () => {
    const a = await cli(['agent', 'engine', '--window', 'holdout2']);
    expect(a.code).toBe(2);
    expect(a.err.join('\n')).toMatch(/not a development window/);
    const b = await cli(['agent', 'engine', '--window', 'nope']);
    expect(b.code).toBe(2);
  });

  it('parseArgs: boolean flags never take a value', () => {
    const p = parseArgs(['agent', 'dev', '--holdout2', 'x', '--sessions', '5', '--yes']);
    expect(p.pos).toEqual(['dev', 'x']);
    expect(p.flags.get('holdout2')).toBe(true);
    expect(p.flags.get('sessions')).toBe('5');
  });

  it('repeatStability pairs sessions by snapshot hash', () => {
    const db = memDb();
    const ins = db.prepare(`INSERT INTO cycles (id, run_id, seq, ts, s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action, nav_usd, hold_nav_usd, unmanaged_nav_usd) VALUES (?, ?, ?, 0, 1, ?, '{}', '{}', ?, '{}', 1, ?, ?, 1, 1, 1)`);
    const dj = JSON.stringify({ kind: 'session' });
    for (const [run, seq, h, chosen, action] of [
      ['r1', 1, 'a', 'X', 'EXECUTE'],
      ['r1', 2, 'b', 'HOLD', 'HOLD'],
      ['r2', 1, 'a', 'X', 'EXECUTE'],
      ['r2', 2, 'b', 'Y', 'EXECUTE'],
      ['r2', 3, 'c', 'HOLD', 'HOLD'],
    ] as const) ins.run(`${run}:${seq}`, run, seq, h, dj, chosen, action);
    const s = repeatStability(db, ['r1', 'r2']);
    expect(s).toMatchObject({ common: 2, flips: 1, flipRate: 0.5 });
  });
});

describe('session cost model (research/13 §6)', () => {
  it('reproduces the research cost table to within ±35% (Sonnet warm typical $0.035, Haiku ≈ $0.002)', () => {
    const s = estimateSessionCost({ model: 'claude-sonnet-5-5', sessions: 1, staticTokens: 6500 });
    expect(s.perSessionUsd).toBeGreaterThan(0.035 * 0.65);
    expect(s.perSessionUsd).toBeLessThan(0.035 * 1.35);
    const h = estimateSessionCost({ model: 'claude-haiku-5-5', sessions: 500, staticTokens: 6500 });
    expect(h.perSessionUsd).toBeGreaterThan(0.0012);
    expect(h.perSessionUsd).toBeLessThan(0.003);
    const cold = sessionUsage({ requests: 5, thinkingPerRequest: 0, staticTokens: 6500, cold: true });
    expect(cold.cacheWriteTokens - (cold.cacheWrite5mTokens ?? 0)).toBe(6500);
  });

  it('the cost table covers the dev model and both Claude models; the prompt version is stable', () => {
    const t = agentCostTable(100);
    expect(t.map((r) => r.model)).toEqual(['openai/gpt-6-luna', 'claude-haiku-5-5', 'claude-sonnet-5-5']);
    for (const r of t) expect(r.totalUsd).toBeGreaterThan(0);
    expect(t[2]!.totalUsd).toBeGreaterThan(t[0]!.totalUsd * 5);
    expect(agentPromptVersion()).toMatch(/^[0-9a-f]{64}$/);
    expect(agentPromptVersion()).toBe(agentPromptVersion());
    expect(staticPrefixTokens()).toBeGreaterThan(3000);
  });
});

describe('one-week windows (owner decision 2026-12-06)', () => {
  it('pre-registered HOLDOUT-2 weeks lie inside HOLDOUT-2 with ≥ 30 days of history; the dev week inside VALIDATE', async () => {
    const { H2_WEEKS, DEV_WEEK, VALIDATE, HOLDOUT2_MIN_DATA_TS } = await import('../../src/replay/windows.ts');
    for (const w of Object.values(H2_WEEKS)) {
      expect(w.start).toBeGreaterThanOrEqual(HOLDOUT2.start);
      expect(w.end).toBeLessThanOrEqual(HOLDOUT2.end);
      expect(w.end - w.start).toBe(7 * 86_400);
      expect(w.start - HOLDOUT2_MIN_DATA_TS).toBeGreaterThanOrEqual(30 * 86_400);
    }
    expect(DEV_WEEK.start).toBeGreaterThanOrEqual(VALIDATE.start);
    expect(DEV_WEEK.end).toBeLessThanOrEqual(VALIDATE.end);
  });

  it('a week run is refused when the same week already ran; an unknown week is refused', async () => {
    const db = memDb();
    db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-test', 'x', 0, ?, ?, '{}', 'done', '{}')`).run(`${H2_ENGINE_RUN('balanced')}-wA`, HOLDOUT2.start, HOLDOUT2.end);
    const r = await cli(['agent', 'holdout2', 'engine', '--holdout2', '--week', 'A'], { db });
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toMatch(/already ran on HOLDOUT-2/);
    const r2 = await cli(['agent', 'holdout2', 'engine', '--holdout2', '--week', 'C'], { db });
    expect(r2.code).toBe(2);
    expect(r2.err.join('\n')).toMatch(/unknown --week/);
  });
});
