import { describe, expect, it } from 'vitest';
import type { PoolKey } from '../../src/earn/contract.ts';
import { computeEarnMetrics, earnAttribution, mandateCompliance, marksOf, pointInRange, poolTimeInRange, toNavPoint, type EarnNavPoint } from '../../src/replay/metrics-earn.ts';

const D0 = 1_790_035_200; // UTC midnight (synthetic)
const H = 3600;
const DAY = 86_400;

function pt(ts: number, nav: number, over: Partial<EarnNavPoint> = {}): EarnNavPoint {
  return {
    ts,
    S: 0.05,
    R: 0.18,
    navUsd: nav,
    holdNavUsd: 2000,
    unmanagedNavUsd: 2000,
    feesUsd: {},
    incentivesUsd: {},
    stakingUsd: 0,
    costsUsd: 0,
    inRange: {},
    usdShare: 0.5,
    sauceShare: 0,
    switches: 0,
    turnoverUsd: 0,
    ...over,
  };
}

describe('earning metrics: drawdown, daily CVaR, base keys', () => {
  // NAV path over 3 days, hold flat at 2000: peak 2050 → trough 1980 (DD 70), later 2100 → 2060 (DD 40)
  const navs = [2000, 2050, 1980, 2100, 2060];
  const ts = [D0, D0 + 12 * H, D0 + DAY + 6 * H, D0 + 2 * DAY + 6 * H, D0 + 3 * DAY];
  const pts = navs.map((n, i) => pt(ts[i] as number, n, { unmanagedNavUsd: 2010 }));
  const m = computeEarnMetrics(pts);

  it('max drawdown of NAV and of the excess', () => {
    expect(m.maxDrawdownUsd).toBeCloseTo(70, 12);
    expect(m.maxDrawdownPct).toBeCloseTo(70 / 2050, 12);
    expect(m.maxExcessDrawdownUsd).toBeCloseTo(70, 12);
  });

  it('daily excess, CVaR5 (worst day for n < 20) and the positive-day share', () => {
    // days: [D0, D0+1d) → 2050−2000 = +50; [1d, 2d) → 1980−2050 = −70; [2d, 3d) → 2060−1980 = +80
    expect(m.days).toBe(3);
    expect(m.dailyExcessMeanUsd).toBeCloseTo(20, 12);
    expect(m.dailyExcessCvar5Usd).toBeCloseTo(-70, 12);
    expect(m.worstDayUsd).toBeCloseTo(-70, 12);
    expect(m.dailyPositiveShare).toBeCloseTo(2 / 3, 12);
    expect(m.excessVsHoldUsd).toBeCloseTo(60, 12);
    expect(m.excessVsHoldBps).toBeCloseTo(300, 9);
    expect(m.excessVsUnmanagedUsd).toBeCloseTo(50, 12);
    expect(m.objectiveUsdPerDay).toBeCloseTo(20 - 0.5 * 70, 12);
  });
});

describe('earning metrics: attribution', () => {
  const first = pt(D0, 2000);
  const lastP = pt(D0 + DAY, 2010, {
    holdNavUsd: 2006,
    feesUsd: { 'v2:2': 3, 'v2:9': 1 },
    incentivesUsd: { 'v2:2': { SAUCE: 5, HBAR: 1 }, 'v1:156': { SAUCE: 2 } },
    stakingUsd: 0.5,
    costsUsd: 2,
  });
  const a = earnAttribution([lastP, first]); // order-independent

  it('totals by pool and asset; price effect = Δexcess − fees − incentives − staking + costs', () => {
    expect(a.feesByPoolUsd).toEqual({ 'v2:2': 3, 'v2:9': 1 });
    expect(a.feesUsd).toBe(4);
    expect(a.incentivesByPoolUsd['v2:2']).toEqual({ byAsset: { SAUCE: 5, HBAR: 1 }, totalUsd: 6 });
    expect(a.incentivesByAssetUsd).toEqual({ SAUCE: 7, HBAR: 1 });
    expect(a.incentivesUsd).toBe(8);
    expect(a.stakingUsd).toBe(0.5);
    expect(a.costsUsd).toBe(2);
    expect(a.priceEffectUsd).toBeCloseTo(4 - 4 - 8 - 0.5 + 2, 12);
    expect(a.holdChangeUsd).toBe(6);
    expect(a.navChangeUsd).toBe(10);
    expect(a.navChangeUsd).toBeCloseTo(a.holdChangeUsd + a.feesUsd + a.incentivesUsd + a.stakingUsd - a.costsUsd + a.priceEffectUsd, 12);
  });

  it('base keys: fees = swap fees only, impermanentLoss = price effect; incentive dependence', () => {
    const m = computeEarnMetrics([first, lastP]);
    expect(m.feesUsd).toBe(4);
    expect(m.earningsUsd).toBeCloseTo(12.5, 12);
    expect(m.impermanentLossUsd).toBeCloseTo(a.priceEffectUsd, 12);
    expect(m.costsUsd).toBe(2);
    expect(m.incentiveDependence.excessVsHoldUsd).toBe(4);
    expect(m.incentiveDependence.excessVsHoldExIncentivesUsd).toBe(-4);
    expect(m.incentiveDependence.excessVsHoldExIncentivesBps).toBeCloseTo(-20, 12);
    expect(m.incentiveDependence.excessVsUnmanagedExIncentivesUsd).toBe(2010 - 2000 - 8);
    expect(m.incentiveDependence.incentivesShareOfEarnings).toBeCloseTo(8 / 12.5, 12);
  });

  it('a series not starting at hold attributes the CHANGE of the excess', () => {
    const f = pt(D0, 2000, { holdNavUsd: 1990 });
    const l = pt(D0 + H, 2000, { holdNavUsd: 1990, feesUsd: { 'v2:2': 1 } });
    expect(earnAttribution([f, l]).priceEffectUsd).toBeCloseTo(-1, 12);
  });
});

describe('earning metrics: per-pool time in range and mandate compliance', () => {
  const ir = (o: Partial<Record<PoolKey, boolean>>) => o;
  const pts = [
    pt(D0, 2000, { inRange: ir({ 'v2:9': true }), usdShare: 0.5, sauceShare: 0 }), // pre-action point (dropped)
    pt(D0, 1999, { inRange: ir({ 'v2:2': true }), usdShare: 0.5, sauceShare: 0.1 }),
    pt(D0 + H, 1999, { inRange: ir({ 'v2:2': false, 'v1:156': true }), usdShare: 0.65, sauceShare: 0.3 }),
    pt(D0 + 2 * H, 1999, { inRange: ir({ 'v2:2': true }), usdShare: 0.45, sauceShare: 0.2 }),
    pt(D0 + 3 * H, 1999, { inRange: {}, usdShare: 0.39, sauceShare: 0.25 }),
  ];

  it('one mark per timestamp', () => {
    expect(marksOf(pts).map((p) => p.navUsd)).toEqual([1999, 1999, 1999, 1999]);
  });

  it('held share, in-range share and in range when held, per pool', () => {
    const t = poolTimeInRange(pts);
    expect(t['v2:2']).toEqual({ heldShare: 0.75, inRangeShare: 0.5, inRangeWhenHeldShare: 2 / 3 });
    expect(t['v1:156']).toEqual({ heldShare: 0.25, inRangeShare: 0.25, inRangeWhenHeldShare: 1 });
    expect(t['v2:9']).toBeUndefined();
    expect(pointInRange(pts[2] as EarnNavPoint)).toBe(false);
    expect(pointInRange(pts[4] as EarnNavPoint)).toBeNull();
    expect(toNavPoint(pts[3] as EarnNavPoint).inRange).toBe(true);
  });

  it('mandate: USD band, SAUCE cap, both', () => {
    const c = mandateCompliance(pts);
    expect(c.usdBandShare).toBe(0.5);
    expect(c.sauceCapShare).toBe(0.75);
    expect(c.compliantShare).toBe(0.5);
    expect(c.minUsdShare).toBe(0.39);
    expect(c.maxUsdShare).toBe(0.65);
    expect(c.maxSauceShare).toBe(0.3);
    expect(c.finalUsdShare).toBe(0.39);
    const loose = mandateCompliance(pts, { usdTarget: 0.5, usdBand: 0.2, sauceCap: 0.3 });
    expect(loose.compliantShare).toBe(1);
  });
});

describe('earning metrics: input checks', () => {
  it('rejects an empty series', () => {
    expect(() => computeEarnMetrics([])).toThrow(/empty/);
  });
});
