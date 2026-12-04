import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  HistoricalDataSource,
  LookaheadError,
  StaleDataError,
  buildSeries,
  candleGrid,
  profileFromSwapObservations,
  sFromSqrtPriceX96,
  v1PoolLrawFromCandle,
  v1PoolLrawFromReserves,
} from '../../src/data/source.ts';
import { liquidityAt, tickToS } from '../../src/data/tickProfile.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import type { Candle } from '../../src/types.ts';

const STEP = 300;
const HOUR = 3600;
const DAY = 86_400;
const T0 = 1_790_006_400; // multiple of 3600
const P9 = 'v2:9';
const P160 = 'v1:160';

function newDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

/** Pool-9 candle close (HBAR per USDC) for the candle ending at e. */
const close9 = (e: number) => 21 * Math.exp(0.03 * Math.sin(e / 7_000) + 0.004 * Math.sin(e / 333) + 0.001 * Math.cos(e / 41));
const close160 = (e: number) => close9(e) * 1.001;
const vol9 = (e: number) => 100 + ((e / STEP) % 17) * 10;
const vol160 = (e: number) => ((e / STEP) % 5) * 3;
const liq160 = (e: number) => 375_000 + ((e / STEP) % 7) * 100;

function sqrtX96FromS(S: number): string {
  return BigInt(Math.round(Math.sqrt(100 / S) * 2 ** 96)).toString();
}
const tickFromS = (S: number) => Math.floor(Math.log(100 / S) / Math.log(1.0001));

function insertCandle(db: DB, pool: string, start: number, close: number, vol: number, liqUsd: number): void {
  db.prepare(
    `INSERT OR REPLACE INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd)
     VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(pool, start, start + STEP, close, close, close, close, vol, liqUsd);
}

let swapSeq = 0;
function insertSwap(db: DB, ts: number, S: number, liquidity: number, tick = tickFromS(S)): void {
  swapSeq += 1;
  db.prepare(
    `INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick)
     VALUES (?, ?, ?, ?, 0, '1', '-1', ?, ?, ?)`,
  ).run(P9, ts, swapSeq, `0x${swapSeq.toString(16)}`, sqrtX96FromS(S), BigInt(Math.round(liquidity)).toString(), tick);
}

/** L as a function of the tick bucket (a deterministic "profile"). */
const liqForTick = (tick: number) => 1e13 * (1 + (((Math.floor(tick / 30) % 5) + 5) % 5));

interface SeedOpts {
  days: number;
  /** Rows at/after this time get absurd values (future that must never leak). */
  crazyFrom?: number;
  /** Keep only rows strictly before this time (candles: end_ts <= cutoff; swaps: ts < cutoff). */
  cutoff?: number;
}

function seed(db: DB, o: SeedOpts): void {
  db.transaction(() => {
    for (let s = T0; s < T0 + o.days * DAY; s += STEP) {
      const e = s + STEP;
      if (o.cutoff !== undefined && e > o.cutoff) continue;
      const crazy = o.crazyFrom !== undefined && e > o.crazyFrom;
      insertCandle(db, P9, s, crazy ? close9(e) * 10 : close9(e), crazy ? 1e12 : vol9(e), 2.75e6);
      insertCandle(db, P160, s, crazy ? close160(e) * 10 : close160(e), crazy ? 1e12 : vol160(e), crazy ? 1e15 : liq160(e));
    }
    for (let ts = T0 + 0.123; ts < T0 + o.days * DAY; ts += 97) {
      if (o.cutoff !== undefined && ts >= o.cutoff) continue;
      const crazy = o.crazyFrom !== undefined && ts >= o.crazyFrom;
      const S = 1 / close9(Math.ceil(ts / STEP) * STEP);
      const tick = tickFromS(S);
      insertSwap(db, ts, crazy ? S * 10 : S, crazy ? 1e20 : liqForTick(tick), tick);
    }
    if (o.crazyFrom !== undefined) insertSwap(db, o.crazyFrom, 123, 1e21); // exactly at t: excluded (ts < t)
  })();
}

const t = T0 + 35 * DAY + 1234; // not aligned to 5 min or 1 h
const E = Math.floor(t / STEP) * STEP;
const H = Math.floor(t / HOUR) * HOUR;

describe('HistoricalDataSource.market(t) — lookahead guard', () => {
  const dbA = newDb();
  seed(dbA, { days: 40, crazyFrom: t });
  const dbB = newDb();
  seed(dbB, { days: 40, cutoff: t });

  it('is identical whether or not rows at/after t exist (even absurd ones)', async () => {
    const a = await new HistoricalDataSource(dbA, { now: t }).market(t);
    const b = await new HistoricalDataSource(dbB, { now: t }).market(t);
    expect(a).toEqual(b);
    expect(a.returns5m).toHaveLength(2016);
    expect(a.volumes5mUsd).toHaveLength(2016);
    expect(a.v1.volumes5mUsd).toHaveLength(2016);
    expect(a.hourlyReturns).toHaveLength(720);
    expect(Math.max(...a.volumes5mUsd)).toBeLessThan(1e6);
    expect(Math.max(...a.v1.volumes5mUsd)).toBeLessThan(1e6);
    expect(a.S).toBeLessThan(0.1);
    expect(a.S).toBeGreaterThan(0.01);
    expect([...a.returns5m, ...(a.hourlyReturns ?? [])].every(Number.isFinite)).toBe(true);
    expect(a.oracleS).toBeUndefined();
    expect(a.feeRate).toBe(0.0015);
    expect(a.lpShare).toBe(0.75);
    expect(a.v1.feeRate).toBe(0.003);
    expect(a.v1.lpShare).toBeCloseTo(5 / 6, 15);
  });

  it('S at t is the last swap strictly before t', async () => {
    const m = await new HistoricalDataSource(dbA, { now: t }).market(t);
    const last = dbB.prepare('SELECT sqrt_price_x96 FROM swaps WHERE ts < ? ORDER BY ts DESC LIMIT 1').get(t) as { sqrt_price_x96: string };
    expect(m.S).toBe(sFromSqrtPriceX96(last.sqrt_price_x96));
  });

  it('throws LookaheadError past the replay clock and honours setNow', async () => {
    const src = new HistoricalDataSource(dbA, { now: t });
    await expect(src.market(t + 1)).rejects.toBeInstanceOf(LookaheadError);
    await expect(src.swapsBetween(t - 600, t + 1)).rejects.toBeInstanceOf(LookaheadError);
    await expect(src.priceAt(t + 1)).rejects.toBeInstanceOf(LookaheadError);
    await expect(src.v1VolumesBetween(t - 600, t + 1)).rejects.toBeInstanceOf(LookaheadError);
    src.setNow(t + 300);
    expect(src.now()).toBe(t + 300);
    await expect(src.market(t + 300)).resolves.toBeDefined();
  });

  it('defaults the clock to the newest pool-9 candle end', () => {
    expect(new HistoricalDataSource(dbB).now()).toBe(E);
  });
});

describe('HistoricalDataSource.market(t) — series', () => {
  const db = newDb();
  seed(db, { days: 40 });
  const src = new HistoricalDataSource(db, { now: t });

  it('returns5m are log differences of S = 1/close, volumes aligned', async () => {
    const m = await src.market(t);
    for (const k of [1, 2, 500, 2015, 2016]) {
      const e = E - (2016 - k) * STEP;
      expect(m.returns5m[k - 1]).toBeCloseTo(Math.log(1 / close9(e) / (1 / close9(e - STEP))), 12);
      expect(m.volumes5mUsd[k - 1]).toBe(vol9(e));
      expect(m.v1.volumes5mUsd[k - 1]).toBe(vol160(e));
    }
    const sum = m.returns5m.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(Math.log(close9(E - 2016 * STEP) / close9(E)), 10);
  });

  it('hourly returns use the last 5-min close of each complete hour', async () => {
    const m = await src.market(t);
    const hr = m.hourlyReturns ?? [];
    expect(hr).toHaveLength(720);
    for (const j of [1, 100, 719, 720]) {
      const h = H - (720 - j) * HOUR;
      expect(hr[j - 1]).toBeCloseTo(Math.log(close9(h - HOUR) / close9(h)), 12);
    }
  });

  it('forward-fills gaps (missing last candle of the hour → earlier close, zero volume)', async () => {
    const g = newDb();
    seed(g, { days: 40 });
    g.prepare('DELETE FROM candles WHERE pool = ? AND end_ts = ?').run(P9, H);
    const m = await new HistoricalDataSource(g, { now: t }).market(t);
    const hr = m.hourlyReturns ?? [];
    expect(hr[719]).toBeCloseTo(Math.log(close9(H - HOUR) / close9(H - STEP)), 12);
    expect(hr[718]).toBeCloseTo(Math.log(close9(H - 2 * HOUR) / close9(H - HOUR)), 12);
    const k = 2016 - (E - H) / STEP; // 1-based index of the return ending at H
    expect(m.returns5m[k - 1]).toBe(0);
    expect(m.volumes5mUsd[k - 1]).toBe(0);
    expect(m.returns5m[k]).toBeCloseTo(Math.log(close9(H - STEP) / close9(H + STEP)), 12);
  });

  it('shortens the series near the start of history without NaNs', async () => {
    const t2 = T0 + 2 * DAY + 100;
    const m = await new HistoricalDataSource(db, { now: t2 }).market(t2);
    expect(m.returns5m).toHaveLength((Math.floor(t2 / STEP) * STEP - (T0 + STEP)) / STEP);
    expect(m.volumes5mUsd).toHaveLength(m.returns5m.length);
    expect(m.hourlyReturns).toHaveLength(47);
    expect([...m.returns5m, ...(m.hourlyReturns ?? [])].every(Number.isFinite)).toBe(true);
  });

  it('refuses stale data instead of silently forward-filling past the end of history', async () => {
    const late = T0 + 40 * DAY + 2 * HOUR; // newest candle ends at T0 + 40d
    await expect(new HistoricalDataSource(db, { now: late }).market(late)).rejects.toBeInstanceOf(StaleDataError);
    const m = await new HistoricalDataSource(db, { now: late, maxCandleAgeSec: 3 * HOUR }).market(late);
    expect(m.returns5m.slice(-20).every((r) => r === 0)).toBe(true); // forward-filled tail (allowed explicitly)
  });

  it('V1 pool L from TVL: L_raw = liquidityUsd / (2√S) × 1e7 of the last pool-160 candle', async () => {
    const m = await src.market(t);
    expect(m.v1.poolLraw).toBeCloseTo((liq160(E) / (2 * Math.sqrt(1 / close160(E)))) * 1e7, 0);
    // consistency with the exact reserves formula for a pool at the same state
    const S = 1 / close160(E);
    const L = liq160(E) / (2 * Math.sqrt(S)); // human
    const x = L / Math.sqrt(S); // HBAR
    const y = L * Math.sqrt(S); // USDC
    expect(v1PoolLrawFromReserves(BigInt(Math.round(y * 1e6)), BigInt(Math.round(x * 1e8)))).toBeCloseTo(m.v1.poolLraw, -3);
  });

  it('swapsBetween is [t0, t1) and priceAt matches the last swap', async () => {
    const t0 = T0 + 0.123 + 97 * 100; // exactly on a swap
    const t1 = t0 + 97 * 10; // exactly on a swap (excluded)
    const sw = await src.swapsBetween(t0, t1);
    expect(sw).toHaveLength(10);
    expect(sw[0]?.ts).toBeCloseTo(t0, 6);
    expect(sw.every((s) => s.ts >= t0 && s.ts < t1)).toBe(true);
    const p = await src.priceAt(t1);
    expect(p).toBe(sFromSqrtPriceX96(sw[9]?.sqrtPriceX96 ?? '0'));
  });

  it('v1VolumesBetween returns the 5-min slots inside [t0, t1]', async () => {
    const a = E - HOUR;
    const v = await src.v1VolumesBetween(a, E);
    expect(v).toHaveLength(12);
    v.forEach((x, i) => expect(x).toBe(vol160(a + (i + 1) * STEP)));
    const w = await src.v1VolumesBetween(a + 1, E - 1); // partial slots at both ends dropped
    expect(w).toEqual(v.slice(1, 11));
    expect(await src.v1VolumesBetween(E - 100, E)).toEqual([]);
  });
});

describe('liquidity profile from swaps', () => {
  const t1 = T0 + 10 * DAY + 77;

  function profileDb(): DB {
    const db = newDb();
    for (let s = T0; s < T0 + 11 * DAY; s += STEP) {
      insertCandle(db, P9, s, 21.4, 10, 2.75e6);
      insertCandle(db, P160, s, 21.4, 1, 375_000);
    }
    return db;
  }

  // bucket lower tick → observed liquidities (median in the comment)
  const buckets: Record<number, number[]> = {
    76_650: [3e14, 4e14, 5e14, 4.4e14, 3.9e14, 4.1e14], // median 4.05e14
    76_680: [2e14, 2.2e14, 1.8e14, 2.1e14, 2e14], // 2e14
    76_710: [5e13, 6e13, 5.5e13, 5e13, 7e13, 5e13], // 5.25e13
    76_740: [4e13, 4.2e13, 4.1e13, 4.3e13], // 4.15e13
  };
  const medians: Record<number, number> = { 76_650: 4.05e14, 76_680: 2e14, 76_710: 5.25e13, 76_740: 4.15e13 };

  it('builds an S-ascending step function of the median L per tick bucket over the last 24h', () => {
    const db = profileDb();
    let ts = t1 - DAY + 10;
    for (const [b, ls] of Object.entries(buckets)) {
      ls.forEach((l, i) => {
        const tick = Number(b) + ((i * 7) % 30);
        insertSwap(db, ts, tickToS(tick + 0.5), l, tick);
        ts += 600;
      });
    }
    insertSwap(db, t1 - DAY - 1, tickToS(76_771), 1e18, 76_770); // older than 24h: excluded
    insertSwap(db, t1, tickToS(76_801), 1e19, 76_800); // at t: excluded
    insertSwap(db, t1 + 5, tickToS(76_801), 1e19, 76_800); // after t: excluded
    const src = new HistoricalDataSource(db, { now: t1 + 10, minProfileObs: 10 });
    const p = src.profileAt(t1);
    if ('constantLraw' in p) throw new Error('expected a step profile');
    const order = [76_740, 76_710, 76_680, 76_650]; // tick descending = S ascending
    expect(p.S).toHaveLength(4);
    order.forEach((b, i) => {
      expect(p.S[i]).toBeCloseTo(tickToS(b + 30), 14);
      expect(p.Lraw[i]).toBeCloseTo(medians[b] as number, 0);
      expect(liquidityAt(p, tickToS(b + 15))).toBeCloseTo(medians[b] as number, 0);
    });
    for (let i = 1; i < p.S.length; i += 1) expect(p.S[i]).toBeGreaterThan(p.S[i - 1] as number);
  });

  it('falls back to a constant (median) when sparse, then to the latest swap / hourly state', () => {
    const db = profileDb();
    [1e14, 3e14, 2e14].forEach((l, i) => insertSwap(db, t1 - 3600 * (i + 1), 0.0466, l, 76_700 + i * 40));
    const src = new HistoricalDataSource(db, { now: t1 });
    expect(src.profileAt(t1)).toEqual({ constantLraw: 2e14 });
    // no swap in the last 24h, but one within 7 days → its L
    expect(src.profileAt(t1 + 2 * DAY)).toEqual({ constantLraw: 1e14 });
    // nothing within 7 days → hourly pool state (ts < t)
    db.prepare(
      `INSERT INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1) VALUES (?, ?, 1, '1', 1, ?, '0', '0')`,
    ).run(P9, T0 + 3600, '7000000000000');
    expect(new HistoricalDataSource(db, { now: t1 }).profileAt(T0 + 7200)).toEqual({ constantLraw: 7e12 });
  });

  it('profileFromSwapObservations: < 2 buckets → constant', () => {
    const obs = Array.from({ length: 30 }, (_, i) => ({ tick: 76_711 + (i % 20), liquidity: 1e13 + i })); // one bucket [76710, 76740)
    expect(profileFromSwapObservations(obs)).toEqual({ constantLraw: 1e13 + 14.5 });
    expect(profileFromSwapObservations([])).toBeUndefined();
  });
});

describe('pure series helpers', () => {
  it('candleGrid never reads candles ending after lastEnd and seeds the forward fill', () => {
    const cs: Candle[] = [0, 1, 2, 3, 4].map((k) => ({
      startTs: 1000 * STEP + k * STEP,
      endTs: 1001 * STEP + k * STEP,
      open: 1,
      high: 1,
      low: 1,
      close: 10 + k,
      volumeUsd: k,
      liquidityUsd: 0,
    }));
    const g = candleGrid(cs, 1003 * STEP, 1004 * STEP);
    expect(g.ends).toEqual([1003 * STEP, 1004 * STEP]);
    expect(g.S).toEqual([1 / 12, 1 / 13]);
    expect(g.volumeUsd).toEqual([2, 3]);
    const early = candleGrid(cs, 999 * STEP, 1001 * STEP);
    expect(early.S[0]).toBeNaN();
    expect(early.S[2]).toBe(1 / 10);
  });

  it('buildSeries drops a candle straddling t', () => {
    const tt = 1_000_000 * STEP + 120;
    const mk = (s: number, close: number): Candle => ({ startTs: s, endTs: s + STEP, open: 1, high: 1, low: 1, close, volumeUsd: 1, liquidityUsd: 1 });
    const cs = [mk(tt - 120 - 2 * STEP, 20), mk(tt - 120 - STEP, 21), mk(tt - 120, 999)];
    const s = buildSeries(tt, cs, cs, { returnSteps: 1, hourlySteps: 1 });
    expect(s.returns5m).toEqual([Math.log(20 / 21)]);
  });

  it('v1PoolLrawFromCandle matches the documented approximation', () => {
    const c: Candle = { startTs: 0, endTs: 300, open: 0, high: 0, low: 0, close: 21.47, volumeUsd: 0, liquidityUsd: 375_144 };
    expect(v1PoolLrawFromCandle(c)).toBeCloseTo((375_144 / (2 * Math.sqrt(1 / 21.47))) * 1e7, 0);
  });
});
