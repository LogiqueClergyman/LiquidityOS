/**
 * SYNTHETIC multi-pool mainnet history for the EARNING loop tests (pool 9, V1 160, pool 2, V1 156): deterministic
 * price paths (smooth oscillations + an optional pool-9 drift), 5-minute candles for all four pools, pool-9 and
 * pool-2 Swap events (real amounts, sqrtPriceX96, tick, active liquidity), the 4-hourly pool-2 state, daily V1
 * reserves / LP supply / farm stake, LARI epochs on pools 2 and 9 and the V1 farms — written into the SQLite schema
 * the HistoricalPortfolioSource reads. All numbers are made up (same generators as tests/earn/source.test.ts).
 */
import Database from 'better-sqlite3';
import { epochAt, epochStart } from '../../src/data/incentives.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../../src/earn/source.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { migrate, type DB } from '../../src/store/db.ts';

export const STEP = 300;
export const HOUR = 3600;
export const DAY = 86_400;
const SAUCE = '0.0.731861';
const Q96 = 2 ** 96;

export interface EarnSynthOptions {
  /** First candle start (multiple of 3600). */
  startTs: number;
  days: number;
  /** Extra pool-9 log drift per day after `from` (e.g. −0.08 → the ±5% book leaves its range). */
  sDrift?: { from: number; perDay: number };
  /** LARI SAUCE rate on pool 2 (SAUCE per second for the whole pool). Default 0.12. */
  p2LariSaucePerSec?: number;
}

export interface EarnSynth {
  db: DB;
  startTs: number;
  endTs: number;
  /** USD per HBAR at a candle end time e. */
  S: (e: number) => number;
  /** HBAR per SAUCE at a candle end time e. */
  R: (e: number) => number;
}

/** Same-shape series options as the source tests: 1 day of 5-minute returns, 2 days of hourly ones (fast). */
export const EARN_SERIES = { returnSteps: 288, hourlySteps: 48 } as const;

export function earnSource(h: EarnSynth, now: number, over: Partial<HistoricalPortfolioOptions> = {}): HistoricalPortfolioSource {
  return new HistoricalPortfolioSource(h.db, { ...EARN_SERIES, staking: new HistoricalStakingApr(undefined), now, ...over });
}

export function earnHistory(o: EarnSynthOptions): EarnSynth {
  const db = new Database(':memory:');
  migrate(db);
  const T0 = o.startTs;
  const end = T0 + Math.round(o.days * DAY);
  const drift = (e: number) => (o.sDrift && e > o.sDrift.from ? (o.sDrift.perDay * (e - o.sDrift.from)) / DAY : 0);
  // pool 9 / pool 160 candles are HBAR per USDC
  const close9 = (e: number) => 20 * Math.exp(0.02 * Math.sin(e / 7_000) + 0.004 * Math.sin(e / 333) - drift(e));
  const close160 = (e: number) => close9(e) * 1.001;
  const close2 = (e: number) => 0.4 * Math.exp(0.015 * Math.sin(e / 9_000) + 0.003 * Math.sin(e / 417)); // HBAR per SAUCE
  const close156 = (e: number) => close2(e) * 1.002;
  const vol9 = (e: number) => 3000 + ((e / STEP) % 17) * 300;
  const vol160 = (e: number) => 20 + ((e / STEP) % 5) * 6;
  const vol2 = (e: number) => ((e / STEP) % 3 === 0 ? 0 : 400 + ((e / STEP) % 11) * 50);
  const vol156 = (e: number) => ((e / STEP) % 7) * 8;
  const slotEnd = (ts: number) => Math.ceil(ts / STEP) * STEP;

  let seq = 0;
  const insCandle = db.prepare(
    `INSERT OR REPLACE INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insSwap = db.prepare(`INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`);
  const swap = (pool: string, ts: number, a0: string, a1: string, sqrt: string, liq: number, tick: number) => {
    seq += 1;
    insSwap.run(pool, ts, seq, `0x${seq.toString(16)}`, a0, a1, sqrt, BigInt(Math.round(liq)).toString(), tick);
  };
  /** pool 9: token0 USDC (6), token1 WHBAR (8); S = 100 / p_raw. */
  const swap9 = (ts: number, S: number) => {
    const pRaw = 100 / S;
    const tick = Math.floor(Math.log(pRaw) / Math.log(1.0001));
    const k = Math.floor(ts / 151);
    const usdcIn = k % 2 === 0 ? 400 + (k % 13) * 10 : -(300 + (k % 7) * 10);
    const a0 = usdcIn > 0 ? String(Math.round(usdcIn * 1e6)) : String(-Math.round(-usdcIn * 1e6));
    const a1 = usdcIn > 0 ? String(-Math.round((usdcIn / S) * 1e8)) : String(Math.round((-usdcIn / S) * 1e8));
    swap('v2:9', ts, a0, a1, BigInt(Math.round(Math.sqrt(pRaw) * Q96)).toString(), 4e14 * (1 + 0.2 * Math.sin(tick / 30)), tick);
  };
  /** pool 2: token0 SAUCE (6), token1 WHBAR (8); R = p_raw · 10^(6−8). */
  const sqrt2 = (R: number) => BigInt(Math.round(Math.sqrt(R * 100) * Q96)).toString();
  const swap2 = (ts: number, R: number) => {
    const tick = Math.floor(Math.log(R * 100) / Math.log(1.0001));
    const k = Math.floor(ts / 613);
    const sauceIn = k % 3 !== 0;
    const x = 2000 + (k % 17) * 300; // SAUCE
    const a0 = sauceIn ? String(Math.round(x * 1e6)) : String(-Math.round(x * 1e6));
    const a1 = sauceIn ? String(-Math.round(x * R * 1e8)) : String(Math.round(x * R * 1e8));
    swap('v2:2', ts, a0, a1, sqrt2(R), 5e14 * (1 + 0.3 * Math.sin(tick / 60)), tick);
  };

  db.transaction(() => {
    for (let s = T0; s < end; s += STEP) {
      const e = s + STEP;
      insCandle.run('v2:9', s, e, close9(e), close9(e), close9(e), close9(e), vol9(e), 2.75e6);
      insCandle.run('v1:160', s, e, close160(e), close160(e), close160(e), close160(e), vol160(e), 375_000);
      insCandle.run('v2:2', s, e, close2(e), close2(e), close2(e), close2(e), vol2(e), 900_000);
      insCandle.run('v1:156', s, e, close156(e), close156(e), close156(e), close156(e), vol156(e), 120_000);
    }
    for (let ts = T0 + 0.25; ts < end; ts += 151) swap9(ts, 1 / close9(slotEnd(ts)));
    for (let ts = T0 + 0.5; ts < end; ts += 613) swap2(ts, close2(slotEnd(ts)));
    for (let ts = T0; ts < end; ts += 4 * HOUR) {
      db.prepare('INSERT INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1) VALUES (?, ?, 1, ?, 0, ?, 0, 0)').run('v2:2', ts, sqrt2(close2(slotEnd(ts))), String(6e14));
    }
    for (let d = T0 - DAY; d < end; d += DAY) {
      const i = (d - T0) / DAY;
      db.prepare('INSERT INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, 1, ?, ?, ?, ?)').run(
        'v1:160',
        d,
        String(187_000e6),
        String(Math.round(935_000e8)),
        String(4e12 + i * 1e9),
        String(2e12 + i * 1e9),
      );
      db.prepare('INSERT INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, 1, ?, ?, ?, ?)').run(
        'v1:156',
        d,
        String(150_000e6 + i * 1e9),
        String(Math.round(60_000e8)),
        String(1.2e14),
        String(1.1e14 + i * 1e11),
      );
    }
    const inc = db.prepare(
      `INSERT INTO incentives (pool, program, epoch, start_ts, end_ts, token, amount_raw, decimals, rate_per_sec, source, quality, notes) VALUES (?, ?, ?, ?, ?, ?, '0', ?, ?, 'test', 'exact', NULL)`,
    );
    const lari = o.p2LariSaucePerSec ?? 0.12;
    for (let ep = epochAt(T0) - 2; ep <= epochAt(end) + 1; ep++) {
      const a = epochStart(ep);
      const k = 1 + 0.1 * (ep % 3);
      inc.run('v2:2', 'lari', ep, a, a + 14 * DAY, SAUCE, 6, lari * k);
      inc.run('v2:2', 'lari', ep, a, a + 14 * DAY, 'HBAR', 8, 0.02 * k);
      inc.run('v2:9', 'lari', ep, a, a + 14 * DAY, SAUCE, 6, (lari / 10) * k);
      inc.run('v2:9', 'lari', ep, a, a + 14 * DAY, 'HBAR', 8, 0);
    }
    inc.run('v1:156', 'v1farm', null, T0 - DAY, end + DAY, SAUCE, 6, 0.113);
    inc.run('v1:160', 'v1farm', null, T0 - DAY, end + DAY, SAUCE, 6, 0.04);
  })();
  return { db, startTs: T0, endTs: end, S: (e) => 1 / close9(e), R: close2 };
}
