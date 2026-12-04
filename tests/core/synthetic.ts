/**
 * SYNTHETIC mainnet history for loop tests: a seeded random-walk pool-9 price on a 5-minute grid with
 * optional drift shocks, pool-9 / pool-160 5-minute candles and ~4 pool-9 Swap events per slot (real
 * amounts, sqrtPriceX96, tick and active liquidity), written into the SQLite schema the
 * HistoricalDataSource reads. All numbers are made up.
 */
import Database from 'better-sqlite3';
import { makeRng } from '../../src/engine/prng.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import { swapAt } from '../engine/fixtures.ts';

export const STEP = 300;
export const HOUR = 3600;
export const DAY = 86_400;

export interface SynthOptions {
  /** First candle start (multiple of 3600). */
  startTs: number;
  days: number;
  S0?: number;
  sigma5m?: number;
  /** Mean pool-9 volume per 5 minutes in USD (default 4000). */
  volumeUsd?: number;
  /** Extra log-return per step during [from, to) (e.g. −0.004 for a sell-off). */
  shocks?: Array<{ from: number; to: number; drift: number }>;
  seed?: string;
  /** Leave out candles AND swaps in [from, to) (stale data). */
  gaps?: Array<{ from: number; to: number }>;
}

export interface SynthHistory {
  db: DB;
  startTs: number;
  endTs: number;
  /** S at each slot end (index k ↔ end startTs + (k+1)·300). */
  prices: number[];
}

const inGap = (gaps: SynthOptions['gaps'], ts: number) => (gaps ?? []).some((g) => ts >= g.from && ts < g.to);

export function synthHistory(o: SynthOptions, db: DB = memDb()): SynthHistory {
  const rng = makeRng(o.seed ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  const sigma = o.sigma5m ?? 0.0025;
  const n = Math.round((o.days * DAY) / STEP);
  const prices: number[] = [];
  const insCandle = db.prepare(
    `INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insSwap = db.prepare(
    `INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES ('v2:9', ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  );
  let S = o.S0 ?? 0.047;
  let block = 1;
  db.transaction(() => {
    for (let k = 0; k < n; k++) {
      const start = o.startTs + k * STEP;
      const end = start + STEP;
      const shock = (o.shocks ?? []).filter((s) => start >= s.from && start < s.to).reduce((a, s) => a + s.drift, 0);
      const z = rng.normal();
      const prev = S;
      S = prev * Math.exp(sigma * z + shock);
      prices.push(S);
      if (inGap(o.gaps, start)) continue;
      const vol = (o.volumeUsd ?? 4000) * (0.4 + 0.6 * Math.abs(z)) * (1 + 3 * Math.abs(shock) / sigma);
      const v1vol = 75 * (0.5 + rng.uniform());
      const hi = Math.max(prev, S);
      const lo = Math.min(prev, S);
      // Pool 9 / pool 160 candles: prices are HBAR per USDC.
      insCandle.run('v2:9', start, end, 1 / prev, 1 / lo, 1 / hi, 1 / S, vol, 2.75e6);
      insCandle.run('v1:160', start, end, 1 / (prev * 0.999), 1 / (lo * 0.999), 1 / (hi * 0.999), 1 / (S * 0.999), v1vol, 400_000);
      // Four swaps walking the price from prev to S; the last one closes the slot at S.
      const offs = [40 + 20 * rng.uniform(), 110 + 20 * rng.uniform(), 180 + 20 * rng.uniform(), 285 + 10 * rng.uniform()];
      offs.forEach((off, i) => {
        const Si = prev * Math.exp(((i + 1) / offs.length) * Math.log(S / prev));
        const dir = Si >= (i === 0 ? prev : prev * Math.exp((i / offs.length) * Math.log(S / prev))) ? 1 : -1; // price up ⇔ USDC in
        const notional = (vol / offs.length) * (0.5 + rng.uniform());
        const liq = 4e14 * (1 + 0.3 * Math.sin(Math.log(Si) * 40));
        const sw = swapAt(Si, dir * notional, liq, start + off);
        block += 1;
        insSwap.run(sw.ts, block, `0x${block.toString(16)}`, sw.amount0, sw.amount1, sw.sqrtPriceX96, sw.liquidity, sw.tick);
      });
    }
  })();
  return { db, startTs: o.startTs, endTs: o.startTs + n * STEP, prices };
}

export function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}
