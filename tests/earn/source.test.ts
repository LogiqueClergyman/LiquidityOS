import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { HistoricalDataSource, LookaheadError, StaleDataError, candleGrid, sFromSqrtPriceX96 } from '../../src/data/source.ts';
import { epochStart } from '../../src/data/incentives.ts';
import { candleGridFor } from '../../src/data/poolGrid.ts';
import { getPool, sFromSqrtPriceX96For } from '../../src/data/pools.ts';
import { swapInputUsd } from '../../src/engine/valuation.ts';
import { V2LiquidityIndex, priceFromSqrtX96, swapInputQuote } from '../../src/earn/liquidity.ts';
import { HistoricalPortfolioSource, LivePortfolioSource, PoolStaleDataError, type HistoricalPortfolioOptions } from '../../src/earn/source.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { loadSwapsForPool } from '../../src/data/history.ts';
import { migrate, type DB } from '../../src/store/db.ts';

const STEP = 300;
const HOUR = 3600;
const DAY = 86_400;
const T0 = 1_790_035_200; // UTC midnight
const DAYS = 16;
const SERIES = { returnSteps: 288, hourlySteps: 48 };
const SAUCE = '0.0.731861';
const Q96 = 2 ** 96;

// ─── synthetic market (prices are functions of the candle END time) ───
const close9 = (e: number) => 5 * Math.exp(0.03 * Math.sin(e / 7_000) + 0.004 * Math.sin(e / 333)); // HBAR per USDC
const close160 = (e: number) => close9(e) * 1.001;
const close2 = (e: number) => 0.4 * Math.exp(0.02 * Math.sin(e / 9_000) + 0.003 * Math.sin(e / 417)); // HBAR per SAUCE
const close156 = (e: number) => close2(e) * 1.002;
const vol9 = (e: number) => 100 + ((e / STEP) % 17) * 10;
const vol160 = (e: number) => ((e / STEP) % 5) * 3;
const vol2 = (e: number) => ((e / STEP) % 3 === 0 ? 0 : 50 + ((e / STEP) % 11) * 7);
const vol156 = (e: number) => ((e / STEP) % 7) * 2;
const slotEnd = (ts: number) => Math.ceil(ts / STEP) * STEP;
/** pool-2 gap (no candle, no swap): [GAP_A, GAP_B) */
const GAP_A = T0 + 12 * DAY + 3 * HOUR;
const GAP_B = GAP_A + 7 * HOUR;
const FARM_CHANGE = T0 + 9 * DAY + 7217;

function newDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

let seq = 0;
function insertCandle(db: DB, pool: string, start: number, close: number, vol: number, liqUsd: number): void {
  db.prepare(
    `INSERT OR REPLACE INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(pool, start, start + STEP, close, close, close, close, vol, liqUsd);
}
function insertSwap(db: DB, pool: string, ts: number, a0: string, a1: string, sqrt: string, liq: number, tick: number): void {
  seq += 1;
  db.prepare(`INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`).run(
    pool,
    ts,
    seq,
    `0x${seq.toString(16)}`,
    a0,
    a1,
    sqrt,
    BigInt(Math.round(liq)).toString(),
    tick,
  );
}
/** pool 9: S = 100 / p_raw */
function swap9(db: DB, ts: number, S: number, liq?: number): void {
  const pRaw = 100 / S;
  const tick = Math.floor(Math.log(pRaw) / Math.log(1.0001));
  const k = Math.floor(ts / 151);
  const usdcIn = k % 2 === 0 ? 40 + (k % 13) : -(30 + (k % 7));
  const a0 = usdcIn > 0 ? String(Math.round(usdcIn * 1e6)) : String(-Math.round(-usdcIn * 1e6));
  const a1 = usdcIn > 0 ? String(-Math.round((usdcIn / S) * 1e8)) : String(Math.round((-usdcIn / S) * 1e8));
  insertSwap(db, 'v2:9', ts, a0, a1, BigInt(Math.round(Math.sqrt(pRaw) * Q96)).toString(), liq ?? 1e13 * (1 + (((Math.floor(tick / 30) % 5) + 5) % 5)), tick);
}
/** pool 2: token0 SAUCE (6), token1 WHBAR (8); R = HBAR per SAUCE = p_raw · 10^(6−8) */
function sqrt2(R: number): string {
  return BigInt(Math.round(Math.sqrt(R * 100) * Q96)).toString();
}
function swap2(db: DB, ts: number, R: number, liq?: number): void {
  const tick = Math.floor(Math.log(R * 100) / Math.log(1.0001));
  const k = Math.floor(ts / 613);
  const sauceIn = k % 3 !== 0;
  const x = 200 + (k % 17) * 30; // SAUCE
  const a0 = sauceIn ? String(Math.round(x * 1e6)) : String(-Math.round(x * 1e6));
  const a1 = sauceIn ? String(-Math.round(x * R * 1e8)) : String(Math.round(x * R * 1e8));
  insertSwap(db, 'v2:2', ts, a0, a1, sqrt2(R), liq ?? 5e14 * (1 + 0.5 * Math.sin(tick / 60)), tick);
}

interface SeedOpts {
  /** Rows after t get absurd values (a future that must never leak). */
  crazyFrom?: number;
  /** Keep only what was known at t (candles end ≤ t, swaps < t, states/snapshots ≤ t, incentive rows started ≤ t, farm rows end ≤ t + 1). */
  cutoff?: number;
  /** Pool-2 / pair-156 candles start here (default T0). */
  p2From?: number;
}

function seed(db: DB, o: SeedOpts = {}): void {
  const crazy = (ts: number) => o.crazyFrom !== undefined && ts > o.crazyFrom;
  const keep = (ts: number) => o.cutoff === undefined || ts <= o.cutoff;
  const inGap = (a: number, b: number) => b > GAP_A && a < GAP_B;
  db.transaction(() => {
    for (let s = T0 - DAY; s < T0 + DAYS * DAY; s += STEP) {
      const e = s + STEP;
      if (!keep(e)) continue;
      const k = crazy(e) ? 10 : 1;
      insertCandle(db, 'v2:9', s, close9(e) * k, crazy(e) ? 1e12 : vol9(e), 2.75e6);
      insertCandle(db, 'v1:160', s, close160(e) * k, crazy(e) ? 1e12 : vol160(e), 375_000);
      if (s >= (o.p2From ?? T0) && !inGap(s, e)) {
        insertCandle(db, 'v2:2', s, close2(e) * k, crazy(e) ? 1e12 : vol2(e), 900_000);
        insertCandle(db, 'v1:156', s, close156(e) * k, crazy(e) ? 1e12 : vol156(e), 120_000);
      }
    }
    for (let ts = T0 - DAY + 0.25; ts < T0 + DAYS * DAY; ts += 151) {
      if (o.cutoff !== undefined && ts >= o.cutoff) continue;
      swap9(db, ts, crazy(ts) ? 123 : 1 / close9(slotEnd(ts)), crazy(ts) ? 1e20 : undefined);
    }
    for (let ts = T0 + 0.5; ts < T0 + DAYS * DAY; ts += 613) {
      if ((o.cutoff !== undefined && ts >= o.cutoff) || (ts >= GAP_A && ts < GAP_B) || ts < (o.p2From ?? T0)) continue;
      swap2(db, ts, crazy(ts) ? 99 : close2(slotEnd(ts)), crazy(ts) ? 1e22 : undefined);
    }
    if (o.crazyFrom !== undefined) {
      swap9(db, o.crazyFrom, 77, 1e21); // exactly at t: excluded (ts < t)
      swap2(db, o.crazyFrom, 55, 1e23);
    }
    for (let ts = T0; ts < T0 + DAYS * DAY; ts += 4 * HOUR) {
      if (!keep(ts)) continue;
      db.prepare('INSERT INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1) VALUES (?, ?, 1, ?, 0, ?, 0, 0)').run(
        'v2:2',
        ts,
        sqrt2(close2(slotEnd(ts))),
        String(crazy(ts) ? 1e25 : 6e14),
      );
    }
    for (let d = T0 - DAY; d < T0 + DAYS * DAY; d += DAY) {
      if (!keep(d)) continue;
      const k = crazy(d) ? 1000 : 1;
      const i = (d - T0) / DAY;
      // pair 160: USDC(6)/WHBAR(8) reserves; pair 156: SAUCE(6)/WHBAR(8)
      db.prepare('INSERT INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, 1, ?, ?, ?, ?)').run(
        'v1:160',
        d,
        String(187_000e6 * k),
        String(Math.round(935_000e8 * k)),
        String((4e12 + i * 1e9) * k),
        String((2e12 + i * 1e9) * k),
      );
      db.prepare('INSERT INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, 1, ?, ?, ?, ?)').run(
        'v1:156',
        d,
        String((150_000e6 + i * 1e9) * k),
        String(Math.round(60_000e8 * k)),
        String(1.2e14 * k),
        String((1.1e14 + i * 1e11) * k),
      );
    }
    const inc = db.prepare(
      `INSERT INTO incentives (pool, program, epoch, start_ts, end_ts, token, amount_raw, decimals, rate_per_sec, source, quality, notes) VALUES (?, ?, ?, ?, ?, ?, '0', ?, ?, 'test', 'exact', NULL)`,
    );
    for (const [ep, sauce, hbar] of [
      [74, 0.09, 0.01],
      [75, 0.1, 0.02],
      [76, 0.12, 0.03],
    ] as const) {
      const a = epochStart(ep);
      if (o.cutoff !== undefined && a > o.cutoff) continue;
      inc.run('v2:2', 'lari', ep, a, a + 14 * DAY, SAUCE, 6, sauce);
      inc.run('v2:2', 'lari', ep, a, a + 14 * DAY, 'HBAR', 8, hbar);
      inc.run('v2:9', 'lari', ep, a, a + 14 * DAY, SAUCE, 6, sauce / 10);
      inc.run('v2:9', 'lari', ep, a, a + 14 * DAY, 'HBAR', 8, 0);
    }
    const farmEnd = (e: number) => (o.cutoff !== undefined ? Math.min(e, o.cutoff + 1) : e);
    inc.run('v1:156', 'v1farm', null, T0 - DAY, farmEnd(FARM_CHANGE), SAUCE, 6, 0.113);
    if (o.cutoff === undefined || FARM_CHANGE <= o.cutoff) inc.run('v1:156', 'v1farm', null, FARM_CHANGE, farmEnd(T0 + DAYS * DAY), SAUCE, 6, 0.12);
    inc.run('v1:160', 'v1farm', null, T0 - DAY, farmEnd(T0 + DAYS * DAY), SAUCE, 6, 0.04);
  })();
}

const constStaking = new HistoricalStakingApr(undefined);
const opts = (o: Partial<HistoricalPortfolioOptions> = {}): HistoricalPortfolioOptions => ({ ...SERIES, staking: constStaking, ...o });

const DB_FULL = newDb();
seed(DB_FULL);
const t = T0 + 9 * DAY + 1234; // not aligned to 5 min or 1 h
const E = Math.floor(t / STEP) * STEP;

describe('HistoricalPortfolioSource.portfolioMarket — alignment with the base grid', () => {
  const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));
  const m = src.portfolioMarketSync(t);
  const n = m.base.returns5m.length;

  it('rReturns5m and every SAUCE-family volume series have the base length', () => {
    expect(n).toBe(288);
    expect(m.rReturns5m).toHaveLength(n);
    expect(m.p2.volumes5mUsd).toHaveLength(n);
    expect(m.v156.volumes5mUsd).toHaveLength(n);
    expect(m.base.v1.volumes5mUsd).toHaveLength(n);
    expect(m.rHourlyReturns).toHaveLength(48);
  });

  it('element k covers slot (E − (n−k)·300, E − (n−k−1)·300] for S, R and all volumes', () => {
    for (const k of [0, 1, 57, 143, n - 2, n - 1]) {
      const e0 = E - (n - k) * STEP;
      const e1 = e0 + STEP;
      expect(m.rReturns5m[k]).toBe(Math.log(close2(e1) / close2(e0)));
      expect(m.base.returns5m[k]).toBeCloseTo(Math.log(close9(e0) / close9(e1)), 12);
      expect(m.p2.volumes5mUsd[k]).toBe(vol2(e1));
      expect(m.v156.volumes5mUsd[k]).toBe(vol156(e1));
      expect(m.base.volumes5mUsd[k]).toBe(vol9(e1));
      expect(m.base.v1.volumes5mUsd[k]).toBe(vol160(e1));
    }
    expect(m.p2.volumes5mUsd.filter((v) => v === 0).length).toBeGreaterThan(50); // empty slots kept as 0
  });

  it('hourly R returns end at the last complete hour', () => {
    const H = Math.floor(t / HOUR) * HOUR;
    const r = m.rHourlyReturns ?? [];
    expect(r[r.length - 1]).toBe(Math.log(close2(H) / close2(H - HOUR)));
  });

  it('pool metadata comes from the registry', () => {
    expect(m.p2.pool).toBe('v2:2');
    expect(m.p2.feeRate).toBe(0.003);
    expect(m.p2.lpShare).toBeCloseTo(5 / 6, 15);
    expect(m.p2.tickSpacing).toBe(60);
    expect(m.p2.lScale).toBe(1e7);
    expect(m.v156.lScale).toBe(1e7);
    expect(m.v156.feeRate).toBe(0.003);
    expect(m.stakingAprHbar).toBeCloseTo((4967 * 365) / 1e8, 12);
  });

  it('leading slots without a pool-2 price get zero returns, lengths stay aligned', () => {
    const db = newDb();
    const p2From = E - 100 * STEP;
    seed(db, { p2From });
    const mm = new HistoricalPortfolioSource(db, opts({ now: t })).portfolioMarketSync(t);
    expect(mm.rReturns5m).toHaveLength(mm.base.returns5m.length);
    expect(mm.p2.volumes5mUsd).toHaveLength(mm.base.returns5m.length);
    const lead = mm.base.returns5m.length - 100;
    expect(mm.rReturns5m.slice(0, lead).every((x) => x === 0)).toBe(true);
    expect(mm.rReturns5m[lead + 5]).toBe(Math.log(close2(E - 94 * STEP) / close2(E - 95 * STEP)));
    expect(mm.context?.notes?.some((x) => x.includes('leading slots'))).toBe(true);
  });

  it('follows the base when pool-9 history starts inside the window (shorter base series)', () => {
    const db = newDb();
    seed(db);
    db.prepare(`DELETE FROM candles WHERE pool IN ('v2:9','v1:160') AND end_ts <= ?`).run(E - 201 * STEP);
    const mm = new HistoricalPortfolioSource(db, opts({ now: t })).portfolioMarketSync(t);
    expect(mm.base.returns5m.length).toBe(200);
    expect(mm.rReturns5m).toHaveLength(200);
    expect(mm.rReturns5m[0]).toBe(Math.log(close2(E - 199 * STEP) / close2(E - 200 * STEP)));
  });
});

describe('R orientation (HBAR per SAUCE)', () => {
  const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));

  it('R at t is the last pool-2 swap before t, and agrees with the candle close of its slot', () => {
    const m = src.portfolioMarketSync(t);
    const last = DB_FULL.prepare(`SELECT ts, sqrt_price_x96 FROM swaps WHERE pool = 'v2:2' AND ts < ? ORDER BY ts DESC LIMIT 1`).get(t) as { ts: number; sqrt_price_x96: string };
    expect(m.R).toBe(sFromSqrtPriceX96For(getPool('v2:2'), last.sqrt_price_x96));
    expect(m.R / close2(slotEnd(last.ts)) - 1).toBeLessThan(1e-9);
    expect(m.R).toBeGreaterThan(0.3);
    expect(m.R).toBeLessThan(0.5);
    expect(m.p2.P).toBe(m.R);
    expect(src.lastDiagnostics?.R.source).toBe('swap');
    // pair 156: its own price from its candle (close = HBAR per SAUCE)
    expect(m.v156.P).toBe(close156(E));
  });

  it('every pool-2 swap price matches its slot candle (sqrtPriceX96 and candle orientations agree)', () => {
    const swaps = loadSwapsForPool(DB_FULL, 'v2:2', T0 + DAY, T0 + 2 * DAY);
    expect(swaps.length).toBeGreaterThan(100);
    for (const s of swaps) {
      const R = priceFromSqrtX96(getPool('v2:2'), s.sqrtPriceX96);
      expect(R).toBe(sFromSqrtPriceX96For(getPool('v2:2'), s.sqrtPriceX96));
      expect(Math.abs(R / close2(slotEnd(s.ts)) - 1)).toBeLessThan(1e-9);
    }
  });

  it('uses the candle close when a traded candle started after the last stored swap (swaps table behind)', () => {
    const db = newDb();
    seed(db);
    const cut = t - 3 * HOUR;
    db.prepare(`DELETE FROM swaps WHERE pool = 'v2:2' AND ts >= ?`).run(cut);
    const s = new HistoricalPortfolioSource(db, opts({ now: t }));
    const { R } = s.pricesAtSync(t);
    // the newest candle with volume > 0 ending ≤ t
    let e = E;
    while (vol2(e) === 0) e -= STEP;
    expect(R).toBe(close2(e));
  });
});

describe('lookahead', () => {
  const dbA = newDb();
  seed(dbA, { crazyFrom: t });
  const dbB = newDb();
  seed(dbB, { cutoff: t });

  it('portfolioMarket(t) is identical whether or not rows after t exist (even absurd ones)', () => {
    const a = new HistoricalPortfolioSource(dbA, opts({ now: t })).portfolioMarketSync(t);
    const b = new HistoricalPortfolioSource(dbB, opts({ now: t })).portfolioMarketSync(t);
    expect(a).toEqual(b);
    expect(a.R).toBeLessThan(1);
    expect(a.v156.incentives.every((s) => s.endTs === undefined)).toBe(true); // a farm segment end is a future change
  });

  it('throws LookaheadError past the clock; setNow moves this source and its base together', async () => {
    const src = new HistoricalPortfolioSource(dbA, opts({ now: t }));
    await expect(src.portfolioMarket(t + 1)).rejects.toBeInstanceOf(LookaheadError);
    await expect(src.realizedBetween(t - HOUR, t + 1)).rejects.toBeInstanceOf(LookaheadError);
    await expect(src.pricesAt(t + 1)).rejects.toBeInstanceOf(LookaheadError);
    expect(() => src.base.marketSync(t + 1)).toThrow(LookaheadError);
    src.setNow(t + 600);
    expect(src.now()).toBe(t + 600);
    expect(src.base.now()).toBe(t + 600);
    expect(() => src.pricesAtSync(t + 600)).not.toThrow();
  });
});

describe('incentive streams', () => {
  const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));
  const b = epochStart(76);

  it('LARI at an epoch boundary: the old epoch until end − 1, the new one from its start; epoch end reported', () => {
    const before = src.portfolioMarketSync(b - 1);
    const at = src.portfolioMarketSync(b);
    const rate = (m: typeof before, a: string) => m.p2.incentives.find((s) => s.asset === a)?.ratePerSec;
    expect(rate(before, 'SAUCE')).toBe(0.1);
    expect(rate(before, 'HBAR')).toBe(0.02);
    expect(rate(at, 'SAUCE')).toBe(0.12);
    expect(rate(at, 'HBAR')).toBe(0.03);
    expect(before.p2.incentives.every((s) => s.program === 'lari' && s.epoch === 75 && s.endTs === b && s.quality === 'exact')).toBe(true);
    expect(at.p2.incentives.every((s) => s.epoch === 76 && s.endTs === b + 14 * DAY)).toBe(true);
    expect(at.p9Incentives.find((s) => s.asset === 'SAUCE')?.ratePerSec).toBeCloseTo(0.012, 15);
    expect(at.p9Incentives.find((s) => s.asset === 'HBAR')?.ratePerSec).toBe(0);
    expect(at.context?.lariEpoch).toBe(76);
    expect(before.context?.lariEpoch).toBe(75);
    expect(before.context?.nextEpochStartTs).toBe(b);
    expect(at.context?.p2LariHistory?.map((x) => x.epoch)).toEqual([74, 75, 76]);
    expect(at.context?.p2LariHistory?.[2]?.saucePerDay).toBeCloseTo(0.12 * DAY, 9);
    expect(before.context?.p2LariHistory?.map((x) => x.epoch)).toEqual([74, 75]);
  });

  it('farm streams switch at the change and carry no end; LP supply / staked LP from the latest snapshot ≤ t', () => {
    const m1 = src.portfolioMarketSync(FARM_CHANGE - 1);
    const m2 = src.portfolioMarketSync(FARM_CHANGE);
    expect(m1.v156.incentives).toEqual([{ program: 'v1farm', asset: 'SAUCE', ratePerSec: 0.113, quality: 'exact' }]);
    expect(m2.v156.incentives[0]?.ratePerSec).toBe(0.12);
    expect(m2.v160.incentives[0]?.ratePerSec).toBe(0.04);
    expect(m2.v156.stakedLpRaw).toBe(1.1e14 + 9 * 1e11);
    expect(m2.v156.lpSupplyRaw).toBe(1.2e14);
    expect(m2.v160.stakedLpRaw).toBe(2e12 + 9e9);
    expect(m2.v156.poolLraw).toBeCloseTo(Math.sqrt((150_000e6 + 9e9) * 60_000e8), 0);
  });

  it('carries the last LARI epoch forward (quality assumed) when no stored row covers t', () => {
    const db = newDb();
    seed(db);
    db.prepare(`DELETE FROM incentives WHERE program = 'lari' AND epoch = 76`).run();
    const m = new HistoricalPortfolioSource(db, opts({ now: b + HOUR })).portfolioMarketSync(b + HOUR);
    expect(m.p2.incentives.find((s) => s.asset === 'SAUCE')).toEqual({ program: 'lari', asset: 'SAUCE', ratePerSec: 0.1, quality: 'assumed', epoch: 76, endTs: b + 14 * DAY });
    expect(m.context?.notes?.some((x) => x.includes('carried forward'))).toBe(true);
  });
});

describe('pool-2 liquidity profile', () => {
  it('moneyness profile around R from the trailing 7 days of pool-2 swaps', () => {
    const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));
    const m = src.portfolioMarketSync(t);
    expect('S' in m.p2.liquidityProfile).toBe(true);
    expect(src.lastDiagnostics?.p2Profile.source).toBe('moneyness');
    expect(src.lastDiagnostics?.p2Profile.lrawAtR).toBeGreaterThan(2e14);
    expect(src.lastDiagnostics?.p2Profile.lrawAtR).toBeLessThan(8e14);
  });

  it('falls back to effective L / pool state / last swap and says which', () => {
    const db = newDb();
    seed(db);
    // only 10 h of pool-2 swaps in the window → fewer than 24 reference hours → effective
    db.prepare(`DELETE FROM swaps WHERE pool = 'v2:2' AND ts < ?`).run(t - 10 * HOUR);
    const s1 = new HistoricalPortfolioSource(db, opts({ now: t }));
    const m1 = s1.portfolioMarketSync(t);
    expect(s1.lastDiagnostics?.p2Profile.source).toBe('effective');
    expect('constantLraw' in m1.p2.liquidityProfile).toBe(true);
    expect(m1.context?.notes?.some((x) => x.startsWith('pool-2 liquidity: effective'))).toBe(true);
    // no pool-2 swaps at all: the latest 4-hourly state ≤ t (R from candles)
    db.prepare(`DELETE FROM swaps WHERE pool = 'v2:2'`).run();
    const s2 = new HistoricalPortfolioSource(db, opts({ now: t }));
    const m2 = s2.portfolioMarketSync(t);
    expect(s2.lastDiagnostics?.p2Profile.source).toBe('pool-state');
    expect(m2.p2.liquidityProfile).toEqual({ constantLraw: 6e14 });
    expect(s2.lastDiagnostics?.R.source).toBe('candle');
    expect(m2.R).toBe(close2(E));
  });
});

describe('staleness', () => {
  const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));
  it('pool 2 (sparse) needs a candle or swap within 6 h before t; the threshold is an option', () => {
    const inGap = GAP_A + 6 * HOUR + 600;
    expect(() => src.portfolioMarketSync(inGap)).toThrow(StaleDataError);
    expect(() => src.portfolioMarketSync(inGap)).toThrow(PoolStaleDataError);
    expect(() => src.portfolioMarketSync(GAP_A + 5 * HOUR)).not.toThrow();
    const lenient = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY, maxP2AgeSec: 8 * HOUR }));
    expect(() => lenient.portfolioMarketSync(inGap)).not.toThrow();
  });
  it('pool 9 staleness is the base rule', () => {
    const db = newDb();
    seed(db);
    db.prepare(`DELETE FROM candles WHERE pool = 'v2:9' AND end_ts > ?`).run(t - 2 * HOUR);
    expect(() => new HistoricalPortfolioSource(db, opts({ now: t })).portfolioMarketSync(t)).toThrow(StaleDataError);
  });
});

describe('realizedBetween', () => {
  const src = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY }));
  const t0 = T0 + 9 * DAY + 100;
  const t1 = t0 + 6 * HOUR;
  const r = src.realizedBetweenSync(t0, t1);

  it('swaps per V2 pool with t0 ≤ ts < t1', () => {
    for (const pool of ['v2:9', 'v2:2'] as const) {
      const n = (DB_FULL.prepare('SELECT COUNT(*) n FROM swaps WHERE pool = ? AND ts >= ? AND ts < ?').get(pool, t0, t1) as { n: number }).n;
      expect(r.swaps[pool]).toHaveLength(n);
      expect(n).toBeGreaterThan(10);
      expect(r.swaps[pool]?.every((s) => s.ts >= t0 && s.ts < t1)).toBe(true);
    }
  });

  it('V1 5-min volumes of the slots inside [t0, t1]', () => {
    const slots = (Math.floor(t1 / STEP) * STEP - (Math.ceil(t0 / STEP) * STEP + STEP)) / STEP + 1;
    expect(r.v1VolumesUsd['v1:156']).toHaveLength(slots);
    expect(r.v1VolumesUsd['v1:160']).toHaveLength(slots);
    const firstEnd = Math.ceil(t0 / STEP) * STEP + STEP;
    expect(r.v1VolumesUsd['v1:156']?.[0]).toBe(vol156(firstEnd));
    expect(r.v1VolumesUsd['v1:160']?.[3]).toBe(vol160(firstEnd + 3 * STEP));
  });

  it('incentive streams clipped to [t0, t1), split at the farm change', () => {
    const f = r.incentives['v1:156'] ?? [];
    expect(f.map((s) => [s.startTs, s.endTs, s.ratePerSec])).toEqual([
      [t0, FARM_CHANGE, 0.113],
      [FARM_CHANGE, t1, 0.12],
    ]);
    const l = r.incentives['v2:2'] ?? [];
    expect(l).toHaveLength(2);
    expect(l.every((s) => s.startTs === t0 && s.endTs === t1 && s.epoch === 75)).toBe(true);
    expect(r.incentives['v1:160']?.[0]).toMatchObject({ startTs: t0, endTs: t1, ratePerSec: 0.04 });
    expect(r.incentives['v2:9']).toHaveLength(2);
  });

  it('end prices = prices just before t1; V1 L and staked LP time-weighted across the daily snapshot', () => {
    expect({ S: r.S_end, R: r.R_end }).toEqual(src.pricesAtSync(t1));
    const day9 = T0 + 9 * DAY;
    expect(r.v1StakedLpRaw['v1:156']).toBeCloseTo(1.1e14 + 9e11, -2); // all of [t0, t1) after the day-9 snapshot
    const ra = new HistoricalPortfolioSource(DB_FULL, opts({ now: T0 + 15 * DAY })).realizedBetweenSync(day9 - 2 * HOUR, day9 + 6 * HOUR);
    expect(ra.v1StakedLpRaw['v1:156']).toBeCloseTo(((1.1e14 + 8e11) * 2 + (1.1e14 + 9e11) * 6) / 8, -2);
    expect(ra.v1PoolLraw['v1:160']).toBeCloseTo(Math.sqrt(187_000e6 * 935_000e8), -2);
    expect(r.stakingAprHbar).toBeCloseTo(0.01813, 5);
  });
});

describe('generic liquidity model == base model on pool 9', () => {
  const base = new HistoricalDataSource(DB_FULL, { ...SERIES, now: T0 + 15 * DAY });
  const p9 = getPool('v2:9');

  it('prices, input values and candle grids are bit-identical for pool 9', () => {
    const swaps = loadSwapsForPool(DB_FULL, 'v2:9', t - DAY, t);
    expect(swaps.length).toBeGreaterThan(500);
    for (const s of swaps) {
      expect(priceFromSqrtX96(p9, s.sqrtPriceX96)).toBe(sFromSqrtPriceX96(s.sqrtPriceX96));
      expect(swapInputQuote(p9, s)).toBe(swapInputUsd(s));
    }
    const cs = DB_FULL.prepare(`SELECT start_ts startTs, end_ts endTs, open, high, low, close, volume_usd volumeUsd, liquidity_usd liquidityUsd FROM candles WHERE pool = 'v2:9' AND end_ts <= ? ORDER BY start_ts`).all(t) as Parameters<typeof candleGrid>[0];
    const a = candleGrid(cs, E - 600 * STEP, E);
    const b = candleGridFor(p9, cs, E - 600 * STEP, E);
    expect(b.P).toEqual(a.S);
    expect(b.volumeUsd).toEqual(a.volumeUsd);
  });

  it('moneyness profile equals HistoricalDataSource.profileAt at several times', () => {
    const idx = V2LiquidityIndex.fromDb(DB_FULL, 'v2:9');
    for (const tt of [t, t + 3 * HOUR + 17, T0 + 11 * DAY + 999]) {
      const g = idx.profileAt(tt, base.priceAtSync(tt));
      expect(g.source).toBe('moneyness');
      expect(g.profile).toEqual(base.profileAt(tt));
    }
  });

  it("'effective' model equals the base 'effective' model", () => {
    const b2 = new HistoricalDataSource(DB_FULL, { ...SERIES, now: T0 + 15 * DAY, liquidityModel: 'effective' });
    const idx = V2LiquidityIndex.fromDb(DB_FULL, 'v2:9', { model: 'effective' });
    expect(idx.profileAt(t, b2.priceAtSync(t)).profile).toEqual(b2.profileAt(t));
  });
});

describe('LivePortfolioSource (no network)', () => {
  it('refuses decision times in the past or future before touching the network', async () => {
    const live = new LivePortfolioSource(newDb(), { offline: true });
    const now = live.now();
    await expect(live.portfolioMarket(now - 3600)).rejects.toThrow(/t ≈ now/);
    await expect(live.portfolioMarket(now + 3600)).rejects.toBeInstanceOf(LookaheadError);
    await expect(live.realizedBetween(now - 60, now + 3600)).rejects.toBeInstanceOf(LookaheadError);
  });
  it('reports data ages from the DB', () => {
    const live = new LivePortfolioSource(DB_FULL, { offline: true });
    const a = live.dataAges(t);
    expect(a['candles v2:2']).toBe(t - E);
    expect(a['swaps v2:2']).toBeGreaterThan(0);
    expect(a['swaps v2:2']).toBeLessThan(613);
    expect(a['v1 snapshot v1:156']).toBe(t - (T0 + 9 * DAY));
    expect(a['lari v2:2 coverage']).toBeLessThan(0);
  });
});
