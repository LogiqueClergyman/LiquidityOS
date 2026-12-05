/**
 * Earning / HOLDOUT replay CLI guards (scripts/replay-earn.ts via scripts/replay.ts runCli): the HOLDOUT needs an
 * explicit acknowledgement and runs once per configuration; paid LLM commands print the call count and cost first
 * (llmCostLine), then refuse the stub / a missing key, then need --yes.
 */
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../scripts/replay.ts';
import { holdoutRunsOfConfig, runConfigKey } from '../../scripts/replay-earn.ts';
import { hashObject } from '../../src/lib/hash.ts';
import { HOLDOUT, TUNE } from '../../src/replay/windows.ts';
import { migrate, type DB } from '../../src/store/db.ts';

const STUB_ENV = { LLM_PROVIDER: 'stub' as const, ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined, OPENAI_COMPAT_BASE_URL: undefined, OPENAI_COMPAT_API_KEY: undefined, LLM_MODEL: undefined, LLM_FALLBACK_MODEL: undefined };
const NO_KEY_ENV = { ...STUB_ENV, LLM_PROVIDER: 'anthropic' as const };

function memDb(): DB {
  const db = new Database(':memory:') as unknown as DB;
  migrate(db);
  return db;
}
const noDb = () => {
  throw new Error('the guard must refuse before opening the database');
};

async function run(argv: string[], env: typeof STUB_ENV | typeof NO_KEY_ENV, db: () => DB = noDb) {
  const log: Array<['out' | 'err', string]> = [];
  const code = await runCli(argv, { env: () => env, db, out: (s) => log.push(['out', s]), err: (s) => log.push(['err', s]) });
  return { code, log, out: log.filter((x) => x[0] === 'out').map((x) => x[1]).join('\n'), err: log.filter((x) => x[0] === 'err').map((x) => x[1]).join('\n') };
}

describe('HOLDOUT commands', () => {
  it('refuse without the explicit --holdout acknowledgement, before touching the DB', async () => {
    for (const which of ['base', 'earn']) {
      const r = await run(['holdout', which], STUB_ENV);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/--holdout to acknowledge/);
    }
    const b = await run(['earn', 'baselines', '--window', 'holdout'], STUB_ENV);
    expect(b.code).toBe(2);
    expect(b.err).toMatch(/--holdout/);
  });

  it('--llm: the call count and cost come first (llmCostLine), then the stub / missing-key refusal', async () => {
    const r = await run(['holdout', 'earn', '--llm', '--yes', '--holdout'], STUB_ENV, memDb);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/\d+ calls ≈ \$[\d.]+ on claude-/);
    expect(r.err).toMatch(/stub/);
    expect(r.log[0]?.[0]).toBe('out'); // the estimate precedes the refusal
    const k = await run(['holdout', 'base', '--llm', '--yes', '--holdout'], NO_KEY_ENV, memDb);
    expect(k.code).toBe(2);
    expect(k.out).toMatch(/2016 calls ≈/); // no engine-only HOLDOUT run: one call per hour (base heartbeat)
    expect(k.err).toMatch(/ANTHROPIC_API_KEY is not set/);
  });

  it('a configuration runs once on the HOLDOUT: prior done/running runs with the same params + model are found', () => {
    const db = memDb();
    const params = { lambda: 0.1 };
    const pj = JSON.stringify({ mode: 'replay-test', provider: 'stub', model: 'stub-engine', earning: { enabled: true, params } });
    const ins = db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, ?, NULL, 0, ?, ?, ?, ?, NULL)`);
    ins.run('h1', 'replay-test', HOLDOUT.start, HOLDOUT.end, pj, 'done');
    ins.run('t1', 'replay-tune', TUNE.start, TUNE.end, pj, 'done'); // not on the holdout
    ins.run('f1', 'replay-test', HOLDOUT.start, HOLDOUT.start + 3600, pj, 'failed'); // failed runs do not count
    const key = hashObject({ kind: 'earn', params, provider: 'stub', model: 'stub-engine' });
    expect(runConfigKey(pj)).toBe(key);
    expect(holdoutRunsOfConfig(db, key)).toEqual([{ id: 'h1', status: 'done' }]);
    expect(holdoutRunsOfConfig(db, hashObject({ kind: 'earn', params, provider: 'anthropic', model: 'claude-sonnet-5-5' }))).toEqual([]);
    expect(runConfigKey(JSON.stringify({ mode: 'replay-baseline', earning: { enabled: true, baseline: 'hold' } }))).toBeNull();
  });
});

describe('earn prompt-dev / ab (guarded, estimate first)', () => {
  it('prompt-dev prints 150 calls ≈ $X then refuses the stub', async () => {
    const r = await run(['earn', 'prompt-dev', '--n', '150', '--yes'], STUB_ENV, memDb);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/150 calls ≈ \$[\d.]+ on claude-sonnet-5-5/);
    expect(r.err).toMatch(/refusing earn prompt-dev/);
  });

  it('ab prints one line per model then refuses a missing key', async () => {
    const r = await run(['earn', 'ab', '--n', '50', '--models', 'claude-haiku-5-5,claude-sonnet-5-5', '--yes'], NO_KEY_ENV, memDb);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/50 calls ≈ \$[\d.]+ on claude-haiku-5-5; 50 calls ≈ \$[\d.]+ on claude-sonnet-5-5/);
    expect(r.err).toMatch(/ANTHROPIC_API_KEY/);
  });

  it('without --yes a configured provider still stops after the estimate', async () => {
    const r = await run(['earn', 'prompt-dev', '--n', '10'], { ...NO_KEY_ENV, ANTHROPIC_API_KEY: 'sk-test' } as unknown as typeof NO_KEY_ENV, memDb);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--yes/);
  });
});
