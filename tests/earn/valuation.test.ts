import { describe, expect, it } from 'vitest';
import { getPool, tickFromS } from '../../src/data/pools.ts';
import type { PortfolioState, V1Position, V2Position } from '../../src/earn/contract.ts';
import { benchmarkHoldings, emptyAssets, navUsd, portfolioFromBook, valueUsd } from '../../src/earn/portfolio.ts';
import {
  accrueRealized,
  exitedV2Band,
  preSwapState,
  realizedPortfolioOutcome,
  v2ActiveAt,
  v2FeesOnSwaps,
  v2TickBounds,
  YEAR_SEC,
} from '../../src/earn/valuation.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { accrueSwapFees, accrueV1Fees } from '../../src/engine/valuation.ts';
import { v2Book } from '../engine/fixtures.ts';
import { L2_RAW, lariStream, p2Swap, p9Swap, realizedMarket, RR0, RS0, RT0, swapFromPreState } from './realized-fixtures.ts';

const DAY = 86_400;
const P2_FEE = 0.003 * (5 / 6);

function pot(over: Partial<PortfolioState> = {}): PortfolioState {
  return { ts: RT0, idle: emptyAssets(), positions: [], accrued: emptyAssets(), costsUsd: 0, stakeIdleHbar: true, ...over };
}

/** $1,000 (USD at RS0) in a ±w pool-2 band centred on R. */
function p2Position(R = RR0, w = 0.05, usd = 1000): V2Position {
  const Pa = R * (1 - w);
  const Pb = R * (1 + w);
  const { L } = liquidityForCapital(R, Pa, Pb, usd / RS0); // capital in quote (HBAR) units
  return { pool: 'v2:2', kind: 'V2', Pa, Pb, L };
}

function v156Position(usd = 500, staked = true): V1Position {
  return { pool: 'v1:156', kind: 'V1', L: usd / RS0 / (2 * Math.sqrt(RR0)), staked };
}

describe('pool-2 orientation (token0 = SAUCE, token1 = WHBAR, P = R)', () => {
  it('encodes R increasing with the tick and maps bands to [tick(Pa), tick(Pb))', () => {
    const lo = p2Swap(RR0 * 0.9, { inAsset: 'SAUCE', amountIn: 100 });
    const hi = p2Swap(RR0 * 1.1, { inAsset: 'HBAR', amountIn: 100 });
    expect(hi.tick).toBeGreaterThan(lo.tick);
    const meta = getPool('v2:2');
    const b = v2TickBounds('v2:2', RR0 * 0.95, RR0 * 1.05);
    expect(b.tickLower).toBeCloseTo(tickFromS(meta, RR0 * 0.95), 9);
    expect(b.tickUpper).toBeCloseTo(tickFromS(meta, RR0 * 1.05), 9);
    // pool 9 is the other way round: tickLower = tick(Sb)
    const b9 = v2TickBounds('v2:9', RS0 * 0.95, RS0 * 1.05);
    expect(b9.tickLower).toBeCloseTo(tickFromS(getPool('v2:9'), RS0 * 1.05), 9);
    expect(v2ActiveAt({ pool: 'v2:2', Pa: RR0 * 0.95, Pb: RR0 * 1.05 }, RR0)).toBe(true);
    expect(v2ActiveAt({ pool: 'v2:2', Pa: RR0 * 0.95, Pb: RR0 * 1.05 }, RR0 * 1.06)).toBe(false);
  });

  it('a SAUCE-in swap pays the fee in SAUCE, an HBAR-in swap in HBAR, with share ℓ/(L_swap + ℓ)', () => {
    const pos = p2Position();
    const lraw = pos.L * 1e7;
    const share = lraw / (L2_RAW + lraw);
    const sauceIn = p2Swap(RR0, { inAsset: 'SAUCE', amountIn: 10_000 });
    expect(Number(sauceIn.amount0)).toBeGreaterThan(0);
    expect(Number(sauceIn.amount1)).toBeLessThan(0);
    const f1 = v2FeesOnSwaps(pos, [sauceIn]);
    expect(f1.SAUCE).toBeCloseTo(10_000 * P2_FEE * share, 10);
    expect(f1.HBAR).toBe(0);
    const hbarIn = p2Swap(RR0, { inAsset: 'HBAR', amountIn: 2_000 });
    const f2 = v2FeesOnSwaps(pos, [hbarIn]);
    expect(f2.HBAR).toBeCloseTo(2_000 * P2_FEE * share, 10);
    expect(f2.SAUCE).toBe(0);
  });

  it('earns only when the swap tick is inside the band (out of range above and below)', () => {
    const pos = p2Position();
    const above = p2Swap(RR0 * 1.08, { inAsset: 'HBAR', amountIn: 2_000 });
    const below = p2Swap(RR0 * 0.92, { inAsset: 'SAUCE', amountIn: 10_000 });
    const inside = p2Swap(RR0 * 1.02, { inAsset: 'SAUCE', amountIn: 10_000 });
    const f = v2FeesOnSwaps(pos, [above, below]);
    expect(f.SAUCE + f.HBAR).toBe(0);
    expect(v2FeesOnSwaps(pos, [inside]).SAUCE).toBeGreaterThan(0);
  });

  it('pool 9 fees equal the base accrueSwapFees on the same book and swaps', () => {
    const book = v2Book();
    const p = portfolioFromBook(book);
    const swaps = [0.99, 1.01, 1.03, 1.07, 0.96].map((k, i) => p9Swap(RS0 * k, { inAsset: i % 2 ? 'USDC' : 'HBAR', amountIn: i % 2 ? 4000 : 80_000, ts: RT0 + i * 60 }));
    const base = accrueSwapFees(book, swaps, 0.0015, 0.75);
    const r = accrueRealized(p, realizedMarket({ t0: RT0, t1: RT0 + 3600, swaps: { 'v2:9': swaps } }));
    expect(base.feesHbar).toBeGreaterThan(0);
    expect(r.earned.fees.HBAR).toBeCloseTo(base.feesHbar, 12);
    expect(r.earned.fees.USDC).toBeCloseTo(base.feesUsdc, 12);
    expect(r.pot.accrued.HBAR).toBeCloseTo(base.feesHbar, 12);
    expect(r.pot.ts).toBe(RT0 + 3600);
  });

  it('ignores swaps outside [t0, t1)', () => {
    const pos = p2Position();
    const sw = [p2Swap(RR0, { inAsset: 'SAUCE', amountIn: 1000, ts: RT0 - 1 }), p2Swap(RR0, { inAsset: 'SAUCE', amountIn: 1000, ts: RT0 + 100 })];
    const r = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1: RT0 + 100, swaps: { 'v2:2': sw } }));
    expect(r.earned.fees.SAUCE).toBe(0);
  });
});

describe('LARI accrual between swaps', () => {
  const pos = p2Position();
  const lraw = pos.L * 1e7;
  const sh = (L: number) => lraw / (L + lraw);
  const t1 = RT0 + 3600;
  const swaps = [
    p2Swap(RR0, { inAsset: 'SAUCE', amountIn: 10, ts: RT0, liquidityRaw: L2_RAW }), // in range, L
    p2Swap(RR0 * 1.1, { inAsset: 'HBAR', amountIn: 10, ts: RT0 + 1000, liquidityRaw: L2_RAW }), // out of range
    p2Swap(RR0 * 1.01, { inAsset: 'SAUCE', amountIn: 10, ts: RT0 + 2000, liquidityRaw: 2 * L2_RAW }), // back in, 2L
  ];

  it('accrues per second in range with the share from the latest swap', () => {
    const rm = realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': swaps }, incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0 - DAY, RT0 + DAY), lariStream('HBAR', 0.5, RT0 - DAY, RT0 + DAY)] } });
    const r = accrueRealized(pot({ positions: [pos] }), rm);
    expect(r.earned.incentives.SAUCE).toBeCloseTo(1000 * sh(L2_RAW) + 1600 * sh(2 * L2_RAW), 9);
    expect(r.earned.incentives.HBAR).toBeCloseTo(0.5 * (1000 * sh(L2_RAW) + 1600 * sh(2 * L2_RAW)), 9);
    expect(r.byPool['v2:2']?.incentives.SAUCE).toBeCloseTo(r.earned.incentives.SAUCE, 12);
    expect(r.lastV2State['v2:2']?.liquidity).toBe(String(2 * L2_RAW));
    expect(r.warnings).toEqual([]);
  });

  it('clips each stream to [startTs, endTs) ∩ [t0, t1)', () => {
    const rm = realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': swaps }, incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0 + 500, RT0 + 2500)] } });
    const r = accrueRealized(pot({ positions: [pos] }), rm);
    expect(r.earned.incentives.SAUCE).toBeCloseTo(500 * sh(L2_RAW) + 500 * sh(2 * L2_RAW), 9);
    // a stream that ended before t0 or starts after t1 pays nothing
    const none = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': swaps }, incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0 - 100, RT0), lariStream('SAUCE', 1, t1, t1 + 10)] } }));
    expect(none.earned.incentives.SAUCE).toBe(0);
  });

  it('ignores farm streams on V2 and LARI streams on other pools', () => {
    const rm = realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': swaps }, incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0, t1, 'v1farm')], 'v2:9': [lariStream('SAUCE', 1, RT0, t1)] } });
    expect(accrueRealized(pot({ positions: [pos] }), rm).earned.incentives.SAUCE).toBe(0);
  });

  it('before the first swap uses the given state at t0, else the first swap’s implied pre-state', () => {
    const late = swaps.map((s) => ({ ...s, ts: s.ts + 600 })); // first swap at t0 + 600
    const streams = { 'v2:2': [lariStream('SAUCE', 1, RT0, t1)] };
    // explicit state at t0: out of range → nothing for [t0, t0+600)
    const outState = { tick: Math.floor(tickFromS(getPool('v2:2'), RR0 * 1.2)), liquidity: String(L2_RAW) };
    const a = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': late }, incentives: streams }), { v2StateAtT0: { 'v2:2': outState } });
    expect(a.earned.incentives.SAUCE).toBeCloseTo(1000 * sh(L2_RAW) + 1000 * sh(2 * L2_RAW), 9);
    // no state: the fixture swap amounts are tiny vs L, so the implied pre-state ≈ the first swap's (in range)
    const b = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': late }, incentives: streams }));
    expect(b.earned.incentives.SAUCE).toBeCloseTo(1600 * sh(L2_RAW) + 1000 * sh(2 * L2_RAW), 9);
    // the market's own state wins over the fallback option
    const rmWithState = { ...realizedMarket({ t0: RT0, t1, swaps: { 'v2:2': late }, incentives: streams }), v2StateAtT0: { 'v2:2': outState } };
    const c = accrueRealized(pot({ positions: [pos] }), rmWithState, { v2StateAtT0: { 'v2:2': { tick: swaps[0]!.tick, liquidity: String(L2_RAW) } } });
    expect(c.earned.incentives.SAUCE).toBeCloseTo(a.earned.incentives.SAUCE, 12);
  });

  it('preSwapState recovers the pre-swap tick from the amounts (no tick crossing)', () => {
    const Ppre = RR0 * 1.0003;
    const sw = swapFromPreState('v2:2', Ppre, 5e12, L2_RAW, RT0); // 50,000 HBAR in → R rises
    const pre = preSwapState(sw, 0.003);
    expect(pre?.tick).toBe(Math.floor(tickFromS(getPool('v2:2'), Ppre)));
    expect(sw.tick).toBeGreaterThan(pre!.tick);
    const out = swapFromPreState('v2:2', Ppre, -5e12, L2_RAW, RT0); // HBAR out → R falls
    expect(preSwapState(out, 0.003)?.tick).toBe(Math.floor(tickFromS(getPool('v2:2'), Ppre)));
    expect(preSwapState({ ...sw, liquidity: '0' }, 0.003)).toBeUndefined();
  });

  it('without swaps uses the known state for the whole interval, or warns and accrues nothing', () => {
    const streams = { 'v2:2': [lariStream('SAUCE', 2, RT0, t1)] };
    const st = { tick: swaps[0]!.tick, liquidity: String(L2_RAW) };
    const a = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1, incentives: streams }), { v2StateAtT0: { 'v2:2': st } });
    expect(a.earned.incentives.SAUCE).toBeCloseTo(2 * 3600 * sh(L2_RAW), 9);
    expect(a.lastV2State['v2:2']).toEqual(st);
    const b = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1, incentives: streams }));
    expect(b.earned.incentives.SAUCE).toBe(0);
    expect(b.warnings.join(' ')).toMatch(/LARI not accrued/);
  });
});

describe('V1 fees and farm', () => {
  it('v1:160 fees equal the base accrueV1Fees (USDC); v1:156 fees are booked in HBAR at S_end', () => {
    const book = { ts: RT0, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, v1: { L: 12_000 } };
    const p = portfolioFromBook(book);
    const vols = [100, 250, 0, 75];
    const base = accrueV1Fees(book, vols, 8.7e12, 0.003, 5 / 6);
    const r = accrueRealized(p, realizedMarket({ t0: RT0, t1: RT0 + 1200, v1VolumesUsd: { 'v1:160': vols }, v1PoolLraw: { 'v1:160': 8.7e12 } }));
    expect(r.earned.fees.USDC).toBeCloseTo(base.feesUsdc, 14);
    const pos = v156Position(500, false);
    const lraw = pos.L * 1e7;
    const r2 = accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1: RT0 + 1200, v1VolumesUsd: { 'v1:156': vols }, v1PoolLraw: { 'v1:156': 1.77e14 } }));
    expect(r2.earned.fees.HBAR).toBeCloseTo((425 * 0.003 * (5 / 6) * (lraw / (1.77e14 + lraw))) / RS0, 12);
    expect(() => accrueRealized(pot({ positions: [pos] }), realizedMarket({ t0: RT0, t1: RT0 + 1200, v1VolumesUsd: { 'v1:156': vols } }))).toThrow(/v1PoolLraw/);
  });

  it('farm share = ourLP/(stakedLP + ourLP) with ourLP = ℓraw·lpSupply/poolLraw, only when staked', () => {
    const pos = v156Position(500, true);
    const lraw = pos.L * 1e7;
    const poolLraw = 1.774e14;
    const supply = 1.667e14;
    const staked = 1.585e14;
    const our = (lraw * supply) / poolLraw;
    const rm = {
      ...realizedMarket({ t0: RT0, t1: RT0 + 3600, v1PoolLraw: { 'v1:156': poolLraw }, v1StakedLpRaw: { 'v1:156': staked }, incentives: { 'v1:156': [lariStream('SAUCE', 0.2, RT0 - DAY, RT0 + 1800, 'v1farm')] } }),
      v1LpSupplyRaw: { 'v1:156': supply },
    };
    const r = accrueRealized(pot({ positions: [pos] }), rm);
    expect(r.earned.incentives.SAUCE).toBeCloseTo(0.2 * 1800 * (our / (staked + our)), 12);
    expect(r.warnings).toEqual([]);
    expect(accrueRealized(pot({ positions: [{ ...pos, staked: false }] }), rm).earned.incentives.SAUCE).toBe(0);
    // LP supply from the fallback option; unknown supply → poolLraw with a warning
    const { v1LpSupplyRaw: _drop, ...noSupply } = rm;
    const viaOpt = accrueRealized(pot({ positions: [pos] }), noSupply, { v1LpSupplyRaw: { 'v1:156': supply } });
    expect(viaOpt.earned.incentives.SAUCE).toBeCloseTo(r.earned.incentives.SAUCE, 12);
    const naive = accrueRealized(pot({ positions: [pos] }), noSupply);
    expect(naive.earned.incentives.SAUCE).toBeCloseTo(0.2 * 1800 * (lraw / (staked + lraw)), 12);
    expect(naive.warnings.join(' ')).toMatch(/LP supply unknown/);
    // staked LP unknown → error
    expect(() => accrueRealized(pot({ positions: [pos] }), { ...rm, v1StakedLpRaw: {} })).toThrow(/staked LP/);
  });
});

describe('native staking', () => {
  it('accrues idle HBAR × apr × dt / year exactly (1 day) into accrued HBAR', () => {
    const p = pot({ idle: { USDC: 100, HBAR: 10_000, SAUCE: 50 }, accrued: { USDC: 0, HBAR: 1, SAUCE: 0 } });
    const r = accrueRealized(p, realizedMarket({ t0: RT0, t1: RT0 + DAY, stakingAprHbar: 0.0181 }));
    expect(r.earned.stakingHbar).toBeCloseTo((10_000 * 0.0181) / 365, 14);
    expect(r.earned.stakingHbar).toBe((10_000 * 0.0181 * DAY) / YEAR_SEC);
    expect(r.pot.accrued.HBAR).toBeCloseTo(1 + (10_000 * 0.0181) / 365, 14);
    expect(r.pot.idle).toEqual(p.idle); // idle never changes inside an interval
    expect(accrueRealized({ ...p, stakeIdleHbar: false }, realizedMarket({ t0: RT0, t1: RT0 + DAY, stakingAprHbar: 0.0181 })).earned.stakingHbar).toBe(0);
  });
});

describe('realizedPortfolioOutcome', () => {
  it('rel = navEnd − benchEnd and the components add up to rel', () => {
    const pos = p2Position();
    const p = pot({ idle: { USDC: 1000, HBAR: 5000, SAUCE: 0 }, positions: [pos] });
    const bench = benchmarkHoldings(p, RS0, RR0);
    const swaps = [p2Swap(RR0 * 1.02, { inAsset: 'HBAR', amountIn: 5000, ts: RT0 + 10 }), p2Swap(RR0 * 0.99, { inAsset: 'SAUCE', amountIn: 30_000, ts: RT0 + 2000 })];
    const rm = realizedMarket({ t0: RT0, t1: RT0 + DAY, swaps: { 'v2:2': swaps }, incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0, RT0 + DAY)] }, stakingAprHbar: 0.02, S_end: RS0 * 1.03, R_end: RR0 * 0.99 });
    const o = realizedPortfolioOutcome(p, bench, rm);
    expect(o.navEnd).toBeCloseTo(navUsd(o.endState, RS0 * 1.03, RR0 * 0.99), 9);
    expect(o.benchEnd).toBeCloseTo(valueUsd(bench, RS0 * 1.03, RR0 * 0.99), 9);
    expect(o.rel).toBeCloseTo(o.navEnd - o.benchEnd, 9);
    const c = o.components;
    expect(c.fees + c.incentives + c.staking + c.priceEffect).toBeCloseTo(o.rel, 9);
    expect(c.fees).toBeGreaterThan(0);
    expect(c.incentives).toBeGreaterThan(0);
    expect(c.staking).toBeCloseTo(((5000 * 0.02) / 365) * RS0 * 1.03, 9);
    expect(o.exited['v2:2']).toBe(false);
    expect(o.exited['v2:9']).toBeUndefined();
  });

  it('flags exits per V2 pool (swap outside, end price outside, 5-min close rule)', () => {
    const pos = p2Position();
    const spike = [p2Swap(RR0 * 1.1, { inAsset: 'HBAR', amountIn: 1, ts: RT0 + 10 }), p2Swap(RR0, { inAsset: 'SAUCE', amountIn: 1, ts: RT0 + 20 })];
    expect(exitedV2Band(pos, spike, RR0)).toBe(true);
    expect(exitedV2Band(pos, spike, RR0, { startTs: RT0, stepSec: 300 })).toBe(false); // the step closed back in range
    expect(exitedV2Band(pos, [], RR0 * 1.2)).toBe(true);
    const o = realizedPortfolioOutcome(pot({ positions: [pos] }), emptyAssets(), realizedMarket({ t0: RT0, t1: RT0 + 600, swaps: { 'v2:2': spike } }), { exitCheck: { startTs: RT0, stepSec: 300 } });
    expect(o.exited['v2:2']).toBe(false);
  });
});
