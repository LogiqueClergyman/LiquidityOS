/**
 * Data floor (minDataTs, research/12 §10): a source with the floor must behave EXACTLY like a source on a cache that
 * begins at the floor — so a TUNE run's first evaluation is identical with and without the June backfill rows.
 */
import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import { HistoricalDataSource } from '../../src/data/source.ts';
import type { EarnParams } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { HistoricalPortfolioSource, flooredStakingHistory } from '../../src/earn/source.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { hashObject } from '../../src/lib/hash.ts';
import { DEFAULT_POLICY } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import { DAY, HOUR, earnHistory, type EarnSynth } from '../core/synthetic-earn.ts';

const H0 = 1_790_006_400; // multiple of 3600 (synthetic dates)
const FLOOR = H0 + 10 * DAY; // the "backfill" = the 10 days before the floor
const T = FLOOR + 3 * DAY + 5 * HOUR; // first TUNE-like decision: its 7-day lookbacks reach before the floor
// hourly lookback 7 days, 5-minute lookback 1 day (fast); the default moneyness window (7 days) also reaches back
const SERIES = { returnSteps: 288, hourlySteps: 168 } as const;
const PARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: { ...DEFAULT_PARAMS, paths: 120, horizonSteps: 48 } };

let hist: EarnSynth;
let copy: DB;

/** A copy of the DB without any row that lies entirely before the floor (what the cache held before the backfill). */
function withoutBackfill(db: DB, floor: number): DB {
  const c = new Database(db.serialize()) as unknown as DB;
  c.prepare(`DELETE FROM candles WHERE start_ts < ?`).run(floor);
  c.prepare(`DELETE FROM swaps WHERE ts < ?`).run(floor);
  c.prepare(`DELETE FROM pool_state_hourly WHERE ts < ?`).run(floor);
  c.prepare(`DELETE FROM v1_reserves WHERE ts < ?`).run(floor);
  c.prepare(`DELETE FROM incentives WHERE end_ts <= ?`).run(floor);
  return c;
}

const staking = () => new HistoricalStakingApr(undefined);

beforeAll(() => {
  hist = earnHistory({ startTs: H0, days: 15 });
  copy = withoutBackfill(hist.db, FLOOR);
  const n = (db: DB) => (db.prepare(`SELECT COUNT(*) AS n FROM swaps`).get() as { n: number }).n;
  expect(n(copy)).toBeLessThan(n(hist.db));
});

describe('minDataTs: identical to a cache that begins at the floor', () => {
  it('base market (pool 9 / V1 160): returns, hourly returns, volumes, liquidity profile', () => {
    const floored = new HistoricalDataSource(hist.db, { ...SERIES, now: T, minDataTs: FLOOR }).marketSync(T);
    const trimmed = new HistoricalDataSource(copy, { ...SERIES, now: T }).marketSync(T);
    const full = new HistoricalDataSource(hist.db, { ...SERIES, now: T }).marketSync(T);
    expect(hashObject(floored)).toBe(hashObject(trimmed));
    expect(hashObject(full)).not.toBe(hashObject(trimmed)); // the backfill does reach the decision without the floor
    expect(floored.hourlyReturns?.length).toBeLessThan(full.hourlyReturns?.length ?? 0);
  });

  it('portfolio market (all four pools, incentives, LARI history) and realized data', () => {
    const mk = (db: DB, floor?: number) => new HistoricalPortfolioSource(db, { ...SERIES, staking: staking(), now: T, ...(floor !== undefined ? { minDataTs: floor } : {}) });
    const a = mk(hist.db, FLOOR);
    const b = mk(copy);
    const c = mk(hist.db);
    expect(hashObject(a.portfolioMarketSync(T))).toBe(hashObject(b.portfolioMarketSync(T)));
    expect(hashObject(c.portfolioMarketSync(T))).not.toBe(hashObject(b.portfolioMarketSync(T)));
    expect(a.portfolioMarketSync(T).context?.p2LariHistory).toEqual(b.portfolioMarketSync(T).context?.p2LariHistory);
    expect(hashObject(a.realizedBetweenSync(T - DAY, T))).toBe(hashObject(b.realizedBetweenSync(T - DAY, T)));
    // nothing older than the floor exists for a floored source (as on the trimmed cache)
    expect(() => a.pricesAtSync(FLOOR - HOUR)).toThrow(/no pool-9 price/);
    expect(() => b.pricesAtSync(FLOOR - HOUR)).toThrow(/no pool-9 price/);
    expect(a.minDataTs).toBe(FLOOR);
  });

  it("a TUNE run's first evaluation (the earning loop's first cycle) is identical with and without the backfill rows", async () => {
    const firstCycle = async (db: DB, runId: string, floor?: number) => {
      const src = new HistoricalPortfolioSource(db, { ...SERIES, staking: staking(), now: T, ...(floor !== undefined ? { minDataTs: floor } : {}) });
      const loop = AgentLoop.create({
        db,
        source: src.base,
        runId,
        mode: 'replay-tune',
        params: PARAMS.base,
        policy: DEFAULT_POLICY,
        decider: { provider: new StubProvider(), anonymize: true },
        earning: { params: PARAMS, source: src },
      });
      await loop.stepTo(T);
      return db.prepare('SELECT snapshot_hash, evaluation_json, decision_json FROM cycles WHERE run_id = ? AND seq = 1').get(runId) as { snapshot_hash: string; evaluation_json: string; decision_json: string };
    };
    const floored = await firstCycle(hist.db, 'floor-a', FLOOR);
    const trimmed = await firstCycle(copy, 'floor-b');
    const full = await firstCycle(hist.db, 'floor-c');
    expect(floored.snapshot_hash).toBe(trimmed.snapshot_hash);
    expect(floored.evaluation_json).toBe(trimmed.evaluation_json);
    expect(floored.snapshot_hash).not.toBe(full.snapshot_hash);
  });

  it('staking periods before the floor are ignored; no floor = unchanged', () => {
    const h = { account: '0.0.1', fetchedAt: 0, fromTs: 0, toTs: 0, method: 'x', warnings: [], periods: [{ start: FLOOR - DAY, rate: 1 }, { start: FLOOR + DAY, rate: 2 }] } as unknown as Parameters<typeof flooredStakingHistory>[0];
    expect(flooredStakingHistory(h, FLOOR)?.periods.map((p) => p.start)).toEqual([FLOOR + DAY]);
    expect(flooredStakingHistory(h, undefined)).toBe(h);
  });
});
