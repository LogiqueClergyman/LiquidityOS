/**
 * Earning baselines on a SYNTHETIC four-pool history (in-memory SQLite, made-up numbers): pool 9 / V1 160 with a
 * gentle S oscillation inside the D1 ±5% range, pool 2 / V1 156 with a piecewise-constant R that jumps at known
 * times, LARI on pools 2 and 9, farms on 156 / 160, daily V1 snapshots and a constant staking APR.
 *
 *   R = R0 until J1, R0·1.015 (leaves ±1%, stays inside ±2%) until J2, ×1.004 (inside the re-centred ±1% band)
 *   until J3, then R0·0.97 (leaves every band) — every jump lands between two pool-2 swaps of a 5-minute slot.
 */
import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { epochAt } from '../../src/data/incentives.ts';
import { DEFAULT_EARN_COSTS } from '../../src/earn/costs.ts';
import { HistoricalPortfolioSource } from '../../src/earn/source.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { YEAR_SEC } from '../../src/earn/valuation.ts';
import { computeEarnBaselines, positionTurnoverUsd, type EarnBaselineResult, type EarnBaselinesRun } from '../../src/replay/baselines-earn.ts';
import { HOLDOUT, HoldoutError } from '../../src/replay/windows.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import type { SwapEvent } from '../../src/types.ts';
import { L2_RAW, L9_RAW, p2Swap, p9Swap } from '../earn/realized-fixtures.ts';

const STEP = 300;
const HOUR = 3600;
const DAY = 86_400;
const T0 = 1_790_035_200; // a UTC midnight after the HOLDOUT (synthetic data)
const H_START = T0 - 2 * DAY; // first data (the V2 pool states at START are seeded from the day before)
const H_END = T0 + DAY;
const START = T0;
const END = T0 + 12 * HOUR;
const SAUCE = '0.0.731861';

const S_0 = 0.047;
const R_0 = 0.18;
const J1 = START + 2 * HOUR + 100;
const J2 = START + 5 * HOUR + 100;
const J3 = START + 8 * HOUR + 100;
const R1 = R_0 * 1.015;
const R2 = R1 * 1.004;
const R3 = R_0 * 0.97;
const Sat = (t: number) => S_0 * (1 + 0.01 * Math.sin((2 * Math.PI * (t - H_START)) / (6 * HOUR)));
const Rat = (t: number) => (t < J1 ? R_0 : t < J2 ? R1 : t < J3 ? R2 : R3);
const slotEnd = (t: number) => Math.ceil(t / STEP) * STEP;

const staking = new HistoricalStakingApr(undefined);

let seq = 0;
function insertSwap(db: DB, pool: string, sw: SwapEvent): void {
  seq += 1;
  db.prepare('INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)').run(
    pool,
    sw.ts,
    seq,
    `0x${seq.toString(16)}`,
    sw.amount0,
    sw.amount1,
    sw.sqrtPriceX96,
    sw.liquidity,
    sw.tick,
  );
}

function seed(db: DB): void {
  const candle = db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (let s = H_START; s < H_END; s += STEP) {
      const e = s + STEP;
      const k = (s - H_START) / STEP;
      candle.run('v2:9', s, e, 1 / Sat(e), 1 / Sat(e), 1 / Sat(e), 1 / Sat(e), 3000 + (k % 7) * 100, 2.75e6);
      candle.run('v1:160', s, e, 1.001 / Sat(e), 1.001 / Sat(e), 1.001 / Sat(e), 1.001 / Sat(e), 20 + (k % 5), 375_000);
      candle.run('v2:2', s, e, Rat(e - 1), Rat(e - 1), Rat(e - 1), Rat(e - 1), 400 + (k % 3) * 50, 900_000);
      candle.run('v1:156', s, e, Rat(e - 1) * 1.002, Rat(e - 1) * 1.002, Rat(e - 1) * 1.002, Rat(e - 1) * 1.002, 15 + (k % 4), 120_000);
      // pool 2: five swaps per slot (offsets 20, 80, …, 260): the jumps at offset 100 are seen from the 3rd swap on
      for (let j = 0; j < 5; j++) {
        const ts = s + 20 + 60 * j;
        insertSwap(db, 'v2:2', p2Swap(Rat(ts), { inAsset: (k + j) % 2 === 0 ? 'SAUCE' : 'HBAR', amountIn: (k + j) % 2 === 0 ? 400 : 75, liquidityRaw: L2_RAW, ts }));
      }
      // pool 9: one swap per minute
      for (let j = 0; j < 5; j++) {
        const ts = s + 10 + 60 * j;
        insertSwap(db, 'v2:9', p9Swap(Sat(ts), { inAsset: (k + j) % 2 === 0 ? 'USDC' : 'HBAR', amountIn: (k + j) % 2 === 0 ? 120 : 2500, liquidityRaw: L9_RAW, ts }));
      }
    }
    for (let ts = H_START; ts < H_END; ts += 4 * HOUR) {
      db.prepare('INSERT INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1) VALUES (?, ?, 1, ?, 0, ?, 0, 0)').run('v2:2', ts, p2Swap(Rat(ts), { inAsset: 'HBAR', amountIn: 1 }).sqrtPriceX96, String(L2_RAW));
    }
    const v1 = db.prepare('INSERT INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, 1, ?, ?, ?, ?)');
    const r160 = [187_000e6, Math.round((187_000 / S_0) * 1e8)] as const;
    const r156 = [150_000e6, Math.round(150_000 * R_0 * 1e8)] as const;
    const lp160 = Math.round(0.665 * Math.sqrt(r160[0] * r160[1])); // LP supply / √(r0·r1) as measured (research/12)
    const lp156 = Math.round(0.94 * Math.sqrt(r156[0] * r156[1]));
    for (let d = H_START; d <= H_END; d += DAY) {
      v1.run('v1:160', d, String(r160[0]), String(r160[1]), String(lp160), String(Math.round(lp160 / 2)));
      v1.run('v1:156', d, String(r156[0]), String(r156[1]), String(lp156), String(Math.round(lp156 / 2)));
    }
    const inc = db.prepare(`INSERT INTO incentives (pool, program, epoch, start_ts, end_ts, token, amount_raw, decimals, rate_per_sec, source, quality, notes) VALUES (?, ?, ?, ?, ?, ?, '0', ?, ?, 'test', 'exact', NULL)`);
    const ep = epochAt(T0);
    inc.run('v2:2', 'lari', ep, H_START - DAY, H_END + DAY, SAUCE, 6, 0.1);
    inc.run('v2:2', 'lari', ep, H_START - DAY, H_END + DAY, 'HBAR', 8, 0.02);
    inc.run('v2:9', 'lari', ep, H_START - DAY, H_END + DAY, SAUCE, 6, 0.01);
    inc.run('v1:156', 'v1farm', null, H_START - DAY, H_END + DAY, SAUCE, 6, 0.113);
    inc.run('v1:160', 'v1farm', null, H_START - DAY, H_END + DAY, SAUCE, 6, 0.04);
  })();
}

let db: DB;
let run: EarnBaselinesRun;
const by = (n: string) => run.results.find((r) => r.name === n) as EarnBaselineResult;
const last = <T>(xs: readonly T[]): T => xs[xs.length - 1] as T;

beforeAll(() => {
  db = new Database(':memory:');
  migrate(db);
  seed(db);
  const source = new HistoricalPortfolioSource(db, { returnSteps: 288, hourlySteps: 24, staking, now: START });
  run = computeEarnBaselines({ source, start: START, end: END });
});

describe('earning baselines on a synthetic four-pool history', () => {
  it('computes every baseline from the same D1 pot, hourly marks plus the end', () => {
    expect(run.results.map((r) => r.name)).toEqual(['hold', 'unmanaged_w5', 'pot_untouched', 'idle_staked', 'static_p2_w1', 'static_p2_w2', 'farmer_p2_w1', 'static_v156']);
    expect(run.S0).toBeCloseTo(Sat(START - 50), 12);
    expect(run.R0).toBeCloseTo(R_0, 12);
    expect(run.initialNavUsd).toBeCloseTo(2000, 9);
    for (const r of run.results) {
      const ts = [...new Set(r.points.map((p) => p.ts))];
      expect(ts[0]).toBe(START);
      expect(last(ts)).toBe(END);
      expect(ts.length).toBe(13);
      expect(r.points[0]?.navUsd).toBeCloseTo(2000, 9); // pre-action point or the D1 pot itself
      expect(r.points.every((p) => p.holdNavUsd > 0 && p.unmanagedNavUsd > 0)).toBe(true);
      expect(Object.keys(r.warnings)).toEqual([]);
    }
    for (const r of run.results.filter((x) => x.events.some((e) => e.kind === 'entry'))) {
      expect(r.points[0]?.ts).toBe(START);
      expect(r.points[1]?.ts).toBe(START); // pre-action point, then the post-entry mark
      expect(r.points[1]?.costsUsd).toBeCloseTo(r.entryCostUsd, 12);
      expect(r.entryCostUsd).toBeGreaterThan(0);
    }
  });

  it('hold keeps constant tokens (the ledger hold benchmark)', () => {
    const hold = by('hold');
    for (const p of hold.points) expect(p.navUsd).toBeCloseTo(run.holdTokens.HBAR * p.S + run.holdTokens.USDC, 9);
    expect(hold.finalState.idle).toEqual(run.holdTokens);
    expect(hold.metrics.excessVsHoldUsd).toBe(0);
    expect(hold.metrics.attribution.priceEffectUsd).toBeCloseTo(0, 12);
  });

  it('the untouched earning pot earns exactly the unmanaged pool-9 fees, plus pool-9 LARI', () => {
    const u = last(by('unmanaged_w5').points);
    const p = last(by('pot_untouched').points);
    expect(u.feesUsd['v2:9'] as number).toBeGreaterThan(0);
    expect(p.feesUsd['v2:9'] as number).toBeCloseTo(u.feesUsd['v2:9'] as number, 9);
    expect(p.incentivesUsd['v2:9']?.SAUCE as number).toBeGreaterThan(0);
    expect(p.navUsd - u.navUsd).toBeCloseTo((p.incentivesUsd['v2:9']?.SAUCE as number) + p.stakingUsd, 9);
    expect(by('unmanaged_w5').metrics.pools['v2:9']?.inRangeWhenHeldShare).toBe(1);
  });

  it('static pool-2 bands keep constant liquidity and only change in-range status', () => {
    for (const name of ['static_p2_w1', 'static_p2_w2']) {
      const r = by(name);
      expect(r.events.map((e) => e.kind)).toEqual(['entry']);
      expect(r.metrics.switches).toBe(1);
      const p2 = r.finalState.positions.find((x) => x.pool === 'v2:2');
      expect(p2?.kind).toBe('V2');
      if (p2?.kind !== 'V2') throw new Error('no pool-2 band');
      const w = name === 'static_p2_w1' ? 0.01 : 0.02;
      expect(p2.Pa).toBeCloseTo(R_0 * (1 - w), 12);
      expect(p2.Pb).toBeCloseTo(R_0 * (1 + w), 12);
      expect(r.finalState.positions.some((x) => x.pool === 'v2:9')).toBe(false); // the D1 position was exited
      expect(r.finalState.idle.SAUCE).toBe(0);
    }
    const rangeAt = (name: string, ts: number) => by(name).points.filter((p) => p.ts === ts).at(-1)?.inRange['v2:2'];
    expect(rangeAt('static_p2_w1', START + 2 * HOUR)).toBe(true);
    expect(rangeAt('static_p2_w1', START + 3 * HOUR)).toBe(false); // R0·1.015 > R0·1.01
    expect(rangeAt('static_p2_w2', START + 3 * HOUR)).toBe(true);
    expect(rangeAt('static_p2_w2', START + 9 * HOUR)).toBe(false); // R0·0.97 < R0·0.98
    expect(by('static_p2_w1').metrics.attribution.incentivesByPoolUsd['v2:2']?.totalUsd).toBeGreaterThan(0);
    expect(by('static_p2_w1').metrics.attribution.feesByPoolUsd['v2:2']).toBeGreaterThan(0);
  });

  it('the naive farmer re-centres exactly when R leaves the band and pays the engine costs each time', () => {
    const f = by('farmer_p2_w1');
    const rec = f.events.filter((e) => e.kind === 'recenter');
    expect(rec.map((e) => e.ts)).toEqual([slotEnd(J1), slotEnd(J3)]); // J2 stays inside the re-centred band
    expect(rec[0]?.R).toBeCloseTo(R1, 12);
    expect(rec[1]?.R).toBeCloseTo(R3, 12);
    expect(f.recenters).toBe(2);
    expect(f.recentersSkipped).toBe(0);
    for (const e of rec) expect(e.costUsd).toBeGreaterThan((DEFAULT_EARN_COSTS.base.hbar.v2Exit + DEFAULT_EARN_COSTS.base.hbar.v2Mint) * S_0 * 0.9);
    const allCosts = f.events.reduce((a, e) => a + e.costUsd, 0);
    expect(f.finalState.costsUsd).toBeCloseTo(allCosts, 9);
    expect(last(f.points).costsUsd).toBeCloseTo(allCosts, 9);
    expect(f.metrics.switches).toBe(3);
    const p2 = f.finalState.positions.find((x) => x.pool === 'v2:2');
    if (p2?.kind !== 'V2') throw new Error('no pool-2 band');
    expect(p2.Pa).toBeCloseTo(R3 * 0.99, 12);
    expect(p2.Pb).toBeCloseTo(R3 * 1.01, 12);
    // identical to the static ±1% band until the first re-centre
    const s = by('static_p2_w1');
    const at = (r: EarnBaselineResult, ts: number) => r.points.filter((p) => p.ts === ts).at(-1)?.navUsd;
    expect(at(f, START + 2 * HOUR)).toBeCloseTo(at(s, START + 2 * HOUR) as number, 9);
    expect(f.metrics.pools['v2:2']?.inRangeWhenHeldShare).toBe(1);
    expect(f.metrics.turnoverUsd).toBeGreaterThan(s.metrics.turnoverUsd);
  });

  it('attribution sums to the NAV change for every baseline', () => {
    for (const r of run.results) {
      const a = r.metrics.attribution;
      expect(a.navChangeUsd).toBeCloseTo(a.holdChangeUsd + a.feesUsd + a.incentivesUsd + a.stakingUsd - a.costsUsd + a.priceEffectUsd, 9);
      expect(a.navChangeUsd).toBeCloseTo(last(r.points).navUsd - (r.points[0] as { navUsd: number }).navUsd, 9);
      expect(r.metrics.impermanentLossUsd).toBeCloseTo(a.priceEffectUsd, 12);
      const byPool = Object.values(a.feesByPoolUsd).reduce((x, v) => x + (v ?? 0), 0);
      expect(byPool).toBeCloseTo(a.feesUsd, 9);
    }
  });

  it('idle + staked: no fees, no price effect, staking = idle HBAR × APR × time', () => {
    const r = by('idle_staked');
    const a = r.metrics.attribution;
    expect(r.finalState.positions).toEqual([]);
    expect(a.feesUsd).toBe(0);
    expect(a.incentivesUsd).toBe(0);
    expect(Math.abs(a.priceEffectUsd)).toBeLessThan(1e-9);
    const apr = staking.aprAt(START).apr;
    expect(r.finalState.accrued.HBAR).toBeCloseTo((r.finalState.idle.HBAR * apr * (END - START)) / YEAR_SEC, 9);
    expect(a.stakingUsd).toBeCloseTo(r.finalState.accrued.HBAR * last(r.points).S, 9);
    expect(r.metrics.excessVsHoldUsd).toBeCloseTo(a.stakingUsd - a.costsUsd, 9);
  });

  it('V1 156 full range is staked in the farm and earns it', () => {
    const r = by('static_v156');
    const v1 = r.finalState.positions.find((x) => x.pool === 'v1:156');
    expect(v1?.kind === 'V1' && v1.staked).toBe(true);
    expect(r.metrics.attribution.incentivesByPoolUsd['v1:156']?.byAsset.SAUCE).toBeGreaterThan(0);
    expect(r.metrics.pools['v1:156']?.inRangeWhenHeldShare).toBe(1);
  });

  it('turnover counts the withdrawn D1 position and the deployed band', () => {
    const r = by('static_p2_w1');
    const d1 = 2000;
    expect(r.metrics.turnoverUsd).toBeGreaterThan(d1 + 0.24 * 2000);
    expect(r.metrics.turnoverUsd).toBeLessThan(d1 + 0.26 * 2000);
    const same = by('pot_untouched').finalState;
    expect(positionTurnoverUsd(same, same, S_0, R_0)).toBe(0);
  });

  it('refuses a window overlapping the HOLDOUT before reading anything', () => {
    const boom = () => {
      throw new Error('source must not be read');
    };
    const source = { pricesAtSync: boom, realizedBetweenSync: boom, portfolioMarketSync: boom };
    expect(() => computeEarnBaselines({ source, start: HOLDOUT.end - DAY, end: HOLDOUT.end + DAY })).toThrow(HoldoutError);
  });
});
