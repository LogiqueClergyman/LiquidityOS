import { describe, expect, it } from 'vitest';
import type { DecisionGrade } from '../../src/grading/grade.ts';
import { computeMetrics, cvar, dailyExcess, distribution, feeRatio, maxDrawdown, mean, replayCalibration, std, tuneObjective, type NavPoint } from '../../src/replay/metrics.ts';

const DAY = 86_400;
const T0 = 1_790_035_200; // 2026-09-22T00:00:00Z (multiple of 86400)

function pt(ts: number, nav: number, hold: number, over: Partial<NavPoint> = {}): NavPoint {
  return { ts, S: 0.05, navUsd: nav, holdNavUsd: hold, feesUsd: 0, costsUsd: 0, inRange: true, switches: 0, turnoverUsd: 0, ...over };
}

describe('primitive statistics', () => {
  it('mean / std / empty inputs', () => {
    expect(mean([1, 2, 3])).toBe(2);
    expect(std([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.13809, 4); // sample std
    expect(std([5])).toBe(0);
    expect(Number.isNaN(mean([]))).toBe(true);
    expect(Number.isNaN(cvar([]))).toBe(true);
  });

  it('CVaR5 = mean of the worst ⌈5%·n⌉ values (at least one)', () => {
    const xs = Array.from({ length: 20 }, (_, i) => i - 5); // −5 … 14
    expect(cvar(xs)).toBe(-5); // k = 1
    const ys = Array.from({ length: 40 }, (_, i) => i); // k = 2 → (0 + 1) / 2
    expect(cvar(ys)).toBe(0.5);
    const zs = Array.from({ length: 21 }, (_, i) => 10 - i); // k = ⌈1.05⌉ = 2 → (−10 + −9) / 2
    expect(cvar(zs)).toBe(-9.5);
    expect(cvar([3, -7, 2])).toBe(-7);
  });

  it('max drawdown: largest peak-to-trough fall, absolute and relative to the running peak', () => {
    const dd = maxDrawdown([100, 120, 90, 130, 100]);
    expect(dd.abs).toBe(30);
    expect(dd.rel).toBeCloseTo(30 / 120, 12);
    expect(maxDrawdown([1, 2, 3, 4])).toEqual({ abs: 0, rel: 0 });
    // drawdown of an excess series that starts negative (peak below zero): abs only
    expect(maxDrawdown([-1, -3, -2, -5]).abs).toBe(4);
  });

  it('distribution summary', () => {
    const d = distribution([1, -2, 3, 0]);
    expect(d.n).toBe(4);
    expect(d.min).toBe(-2);
    expect(d.max).toBe(3);
    expect(d.positiveShare).toBe(0.5);
    expect(d.cvar5).toBe(-2);
  });
});

describe('tune objective', () => {
  it('mean − 0.5 · max(0, −CVaR5) of the daily excess', () => {
    const days = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -19]; // mean 0, CVaR5 = −19
    expect(tuneObjective(days)).toBeCloseTo(0 - 0.5 * 19, 12);
    expect(tuneObjective([2, 3, 4])).toBeCloseTo(3, 12); // CVaR5 = 2 > 0 → no penalty
    expect(tuneObjective([0, 0, 0])).toBe(0);
    expect(tuneObjective([-1, -1], 0.25)).toBeCloseTo(-1.25, 12);
    expect(Number.isNaN(tuneObjective([]))).toBe(true);
  });

  it('prefers a steadier strategy with the same mean', () => {
    const steady = Array.from({ length: 30 }, () => 0.5);
    const spiky = Array.from({ length: 30 }, (_, i) => (i % 10 === 0 ? -10 : 0.5 + 10.5 / 9));
    expect(mean(spiky)).toBeCloseTo(mean(steady), 9);
    expect(tuneObjective(steady)).toBeGreaterThan(tuneObjective(spiky));
  });
});

describe('daily excess', () => {
  it('Δ(NAV − hold) per UTC day, partial days kept, pre-action point opens the first day', () => {
    const start = T0 + 6 * 3600; // starts at 06:00 → partial first day
    const pts: NavPoint[] = [
      pt(start, 2000, 2000), // pre-action point (no cost yet)
      pt(start, 1998, 2000), // post-action mark at the same ts: −$2 of costs
      pt(start + 3600, 2001, 2000),
      pt(T0 + DAY, 2003, 2000), // midnight: excess +3
      pt(T0 + DAY + 12 * 3600, 2010, 2004), // excess +6
      pt(T0 + 2 * DAY, 2000, 2001), // midnight: excess −1
      pt(T0 + 2 * DAY + 3 * 3600, 2002, 2001), // end (partial last day): +1
    ];
    const d = dailyExcess(pts);
    expect(d.map((x) => x.dayStart)).toEqual([start, T0 + DAY, T0 + 2 * DAY]);
    expect(d[0]?.excessUsd).toBeCloseTo(3 - 0, 12); // from the pre-action point (0) to +3: costs included
    expect(d[1]?.excessUsd).toBeCloseTo(-1 - 3, 12);
    expect(d[2]?.excessUsd).toBeCloseTo(1 - -1, 12);
    // the daily increments add up to the total change of the excess
    expect(d.reduce((a, x) => a + x.excessUsd, 0)).toBeCloseTo(1 - 0, 12);
  });

  it('uses the last mark at or before each midnight when the midnight mark is missing', () => {
    const pts = [pt(T0, 100, 100), pt(T0 + DAY - 3600, 105, 100), pt(T0 + DAY + 3600, 90, 100), pt(T0 + 2 * DAY, 95, 100)];
    const d = dailyExcess(pts);
    expect(d.map((x) => x.excessUsd)).toEqual([5, -10]);
  });
});

describe('computeMetrics', () => {
  it('excess, bp, fees, costs, IL, switches, time in range, drawdowns, objective', () => {
    const pts: NavPoint[] = [
      pt(T0, 2000, 2000, { inRange: true }),
      pt(T0 + 3600, 1990, 1995, { inRange: false, feesUsd: 1, costsUsd: 0 }),
      pt(T0 + 7200, 1980, 1990, { inRange: null, feesUsd: 2, costsUsd: 3, switches: 1, turnoverUsd: 3900 }),
      pt(T0 + DAY, 2030, 2010, { inRange: true, feesUsd: 6, costsUsd: 3, switches: 2, turnoverUsd: 7900 }),
      pt(T0 + DAY + 3600, 2020, 2005, { inRange: true, feesUsd: 7, costsUsd: 3, switches: 2, turnoverUsd: 7900 }),
    ];
    const unm = new Map([[T0 + DAY + 3600, 2012]]);
    const m = computeMetrics(pts, { unmanagedNavAt: (ts) => unm.get(ts), initialNavUsd: 2000 });
    expect(m.excessVsHoldUsd).toBe(15);
    expect(m.excessVsHoldBps).toBeCloseTo(75, 12);
    expect(m.excessVsUnmanagedUsd).toBe(8);
    expect(m.excessVsUnmanagedBps).toBeCloseTo(40, 12);
    expect(m.feesUsd).toBe(7);
    expect(m.costsUsd).toBe(3);
    expect(m.impermanentLossUsd).toBe(15 - 7 + 3);
    expect(m.switches).toBe(2);
    expect(m.turnoverUsd).toBe(7900);
    expect(m.timeInRangeShare).toBeCloseTo(3 / 5, 12);
    expect(m.inRangeWhenDeployedShare).toBeCloseTo(3 / 4, 12);
    expect(m.deployedShare).toBeCloseTo(4 / 5, 12);
    expect(m.maxDrawdownUsd).toBe(20); // 2000 → 1980
    expect(m.maxDrawdownPct).toBeCloseTo(0.01, 12);
    expect(m.maxExcessDrawdownUsd).toBe(10); // excess 0 → −5 → −10
    expect(m.days).toBe(2);
    // day 1: excess 0 → +20 (midnight), day 2: +20 → +15
    expect(m.dailyExcessMeanUsd).toBeCloseTo((20 - 5) / 2, 12);
    expect(m.worstDayUsd).toBe(-5);
    expect(m.objectiveUsdPerDay).toBeCloseTo(7.5 - 0.5 * 5, 12);
  });

  it('hold vs itself: zero excess, no IL', () => {
    const pts = [pt(T0, 2000, 2000, { inRange: null }), pt(T0 + 3600, 1900, 1900, { inRange: null }), pt(T0 + DAY, 2100, 2100, { inRange: null })];
    const m = computeMetrics(pts);
    expect(m.excessVsHoldUsd).toBe(0);
    expect(m.impermanentLossUsd).toBe(0);
    expect(m.timeInRangeShare).toBe(0);
    expect(m.inRangeWhenDeployedShare).toBeNull();
    expect(m.excessVsUnmanagedUsd).toBeNull();
    expect(m.maxDrawdownUsd).toBe(100);
    expect(m.maxExcessDrawdownUsd).toBe(0);
  });

  it('rejects an empty series', () => {
    expect(() => computeMetrics([])).toThrow(/empty/);
  });
});

describe('calibration', () => {
  const g = (over: Partial<DecisionGrade>): DecisionGrade => ({
    perCandidate: {},
    chosenId: 'HOLD',
    chosenRel: 0,
    holdRel: 0,
    bestHindsightId: 'HOLD',
    bestHindsightRel: 0,
    regret: 0,
    forecastPercentile: 0.5,
    exitedRange: false,
    forecastPExit: 0.1,
    hasRange: true,
    chosenFeesUsd: 0,
    ...over,
  });

  it('fee ratio = Σ realized / Σ forecast over positive forecasts', () => {
    const r = feeRatio([
      { forecastUsd: 2, realizedUsd: 1 },
      { forecastUsd: 2, realizedUsd: 2 },
      { forecastUsd: 0, realizedUsd: 5 }, // no forecast: ignored
      { forecastUsd: Number.NaN, realizedUsd: 1 },
    ]);
    expect(r.ratio).toBeCloseTo(0.75, 12);
    expect(r.n).toBe(2);
  });

  it('regret, band coverage, Brier and the fee ratio in one report', () => {
    const grades = [
      g({ regret: 1, forecastPercentile: 0.5, forecastPExit: 0.9, exitedRange: true }),
      g({ regret: 3, forecastPercentile: 0.99, forecastPExit: 0.1, exitedRange: false }),
      g({ regret: 0, forecastPercentile: Number.NaN, hasRange: false }),
    ];
    const c = replayCalibration(grades, [{ forecastUsd: 4, realizedUsd: 3 }]);
    expect(c.n).toBe(3);
    expect(c.meanRegret).toBeCloseTo(4 / 3, 12);
    expect(c.nWithForecast).toBe(2);
    expect(c.pctWithinForecast90).toBe(0.5);
    expect(c.nExit).toBe(2);
    expect(c.brierScore).toBeCloseTo((0.1 ** 2 + 0.1 ** 2) / 2, 12);
    expect(c.feesRealizedOverForecast).toBe(0.75);
  });
});
