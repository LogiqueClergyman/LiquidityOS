import { describe, expect, it } from 'vitest';
import { holdingsOf } from '../../src/engine/clmm.ts';
import { DEFAULT_PARAMS, QUANTILE_LEVELS, evaluate } from '../../src/engine/evaluate.ts';
import type { RealizedMarket } from '../../src/engine/valuation.ts';
import { calibrationReport, gradeDecision, percentileInQuantiles, type DecisionGrade } from '../../src/grading/grade.ts';
import type { SwapEvent } from '../../src/types.ts';
import { FIX_S, emptyBook, marketFixture, swapAt, v2Book } from '../engine/fixtures.ts';

const PARAMS = { ...DEFAULT_PARAMS, paths: 1000 };
const book = v2Book();
const evaluation = evaluate(book, marketFixture(), PARAMS);
const holdTokens = holdingsOf(book, FIX_S);
const FIX_TS0 = evaluation.ts;

function realized(swaps: SwapEvent[], S_end: number): RealizedMarket {
  return { swaps, v1VolumesUsd: [21_700], v1PoolLraw: 8.7e12, S_end, feeRate: 0.0015, lpShare: 0.75, v1FeeRate: 0.003, v1LpShare: 5 / 6 };
}

/** ~$1.2M of two-way flow oscillating ±0.3% around S0, ending at S0 (fees dominate, no net move). */
function flatDay(): RealizedMarket {
  const swaps: SwapEvent[] = [];
  for (let i = 0; i < 300; i++) swaps.push(swapAt(FIX_S * (1 + 0.003 * Math.sin(i)), i % 2 === 0 ? 4000 : -4000, 4e14, FIX_TS0 + i * 288));
  return realized(swaps, FIX_S);
}

/** HBAR sells off 15% over the horizon. */
function crashDay(): RealizedMarket {
  const swaps: SwapEvent[] = [];
  for (let i = 0; i < 300; i++) swaps.push(swapAt(FIX_S * (1 - (0.15 * (i + 1)) / 300), -4000, 4e14, FIX_TS0 + i * 288));
  return realized(swaps, FIX_S * 0.85);
}


describe('percentileInQuantiles', () => {
  const q = QUANTILE_LEVELS.map((_, i) => i * 10); // Q(i/20) = 10·i
  it('interpolates linearly between the 21 forecast quantiles and clamps to [0, 1]', () => {
    expect(percentileInQuantiles(55, q)).toBeCloseTo(0.275, 12);
    expect(percentileInQuantiles(0, q)).toBe(0);
    expect(percentileInQuantiles(200, q)).toBe(1);
    expect(percentileInQuantiles(-1, q)).toBe(0);
    expect(percentileInQuantiles(1e9, q)).toBe(1);
    expect(percentileInQuantiles(100, q)).toBeCloseTo(0.5, 12);
  });

  it('uses the midpoint of tied levels and supports a coarse p05/p50/p95 grid', () => {
    expect(percentileInQuantiles(0, QUANTILE_LEVELS.map(() => 0))).toBe(0.5);
    expect(percentileInQuantiles(0, [0, 0, 0, 1, 2], [0, 0.25, 0.5, 0.75, 1])).toBeCloseTo(0.25, 12);
    expect(percentileInQuantiles(1, [-10, 0, 10], [0.05, 0.5, 0.95])).toBeCloseTo(0.545, 12);
    expect(percentileInQuantiles(Number.NaN, q)).toBeNaN();
  });
});

describe('gradeDecision', () => {
  it('regret 0 when the chosen candidate is the best in hindsight; > 0 otherwise', () => {
    const r = flatDay();
    const best = gradeDecision({ evaluation, chosenId: 'V2_W2_F100', holdTokens, unmanagedState: book, realized: r });
    expect(best.bestHindsightId).toBe('V2_W2_F100'); // most liquidity per dollar, never out of range
    expect(best.regret).toBe(0);
    expect(best.chosenRel).toBe(best.bestHindsightRel);
    expect(best.exitedRange).toBe(false);
    expect(best.hasRange).toBe(true);
    expect(best.chosenFeesUsd).toBeGreaterThan(0);

    const hold = gradeDecision({ evaluation, chosenId: 'HOLD', holdTokens, unmanagedState: book, realized: r });
    expect(hold.regret).toBeGreaterThan(0);
    expect(hold.regret).toBeCloseTo(best.chosenRel - hold.chosenRel, 12);
    expect(hold.unmanagedRel).toBe(hold.holdRel); // the unmanaged ±5% is the current book
    // every feasible candidate is re-valued on the same path
    const feasible = evaluation.scores.filter((s) => s.feasible).map((s) => s.candidateId);
    expect(Object.keys(hold.perCandidate).sort()).toEqual([...feasible].sort());
    expect(hold.perCandidate.HOLD).toBe(hold.holdRel);
    // realized fees of every feasible candidate (selection-free fee check): the chosen one's equals chosenFeesUsd
    expect(Object.keys(hold.perCandidateFees ?? {}).sort()).toEqual([...feasible].sort());
    expect(hold.perCandidateFees?.HOLD).toBe(hold.chosenFeesUsd);
    expect(best.perCandidateFees?.V2_W2_F100).toBe(best.chosenFeesUsd);
    expect(hold.perCandidateFees?.RESERVE ?? 0).toBe(0);
    const s = evaluation.scores.find((x) => x.candidateId === 'HOLD')!;
    expect(hold.forecastPExit).toBe(s.pExit);
    expect(hold.forecastPercentile).toBeCloseTo(percentileInQuantiles(hold.chosenRel, s.quantiles!), 12);
    // a flat, high-volume day is a good outcome for the ±5%: upper half of its forecast
    expect(hold.forecastPercentile).toBeGreaterThan(0.5);
  });

  it('a crash: the range is exited, outcome far in the forecast tail, RESERVE best in hindsight', () => {
    const g = gradeDecision({ evaluation, chosenId: 'HOLD', holdTokens, realized: crashDay() });
    expect(g.exitedRange).toBe(true);
    expect(g.chosenRel).toBeLessThan(-20);
    expect(g.bestHindsightId).toBe('RESERVE');
    expect(g.bestHindsightRel).toBeCloseTo(-evaluation.scores.find((x) => x.candidateId === 'RESERVE')!.switchCostUsd, 9);
    expect(g.regret).toBeGreaterThan(20);
    expect(g.forecastPercentile).toBeLessThan(0.05);
    expect(g.unmanagedRel).toBeUndefined();
  });

  it('rejects a chosen candidate that was infeasible or unknown', () => {
    const ev = evaluate(emptyBook({ usdc: 2000 }), marketFixture(), PARAMS);
    expect(ev.scores.find((s) => s.candidateId === 'V2_RO_SELL_F100')?.feasible).toBe(false);
    const ht = holdingsOf(emptyBook({ usdc: 2000 }), FIX_S);
    expect(() => gradeDecision({ evaluation: ev, chosenId: 'V2_RO_SELL_F100', holdTokens: ht, realized: flatDay() })).toThrow(/no feasible target/);
    expect(() => gradeDecision({ evaluation: ev, chosenId: 'NOPE', holdTokens: ht, realized: flatDay() })).toThrow();
    // HOLD of an idle book: rel ≡ 0, no range
    const g = gradeDecision({ evaluation: ev, chosenId: 'HOLD', holdTokens: ht, realized: flatDay() });
    expect(g.chosenRel).toBe(0);
    expect(g.hasRange).toBe(false);
    expect(g.forecastPercentile).toBe(0.5); // all forecast quantiles are 0
  });
});

describe('calibrationReport', () => {
  const mk = (o: Partial<DecisionGrade>): DecisionGrade => ({
    perCandidate: {},
    chosenId: 'X',
    chosenRel: 0,
    holdRel: 0,
    bestHindsightId: 'X',
    bestHindsightRel: 0,
    regret: 0,
    forecastPercentile: 0.5,
    exitedRange: false,
    forecastPExit: 0,
    hasRange: true,
    chosenFeesUsd: 0,
    ...o,
  });

  it('bins forecast P(exit) vs observed exits, Brier score, regret and band coverage', () => {
    const grades = [
      mk({ forecastPExit: 0.1, exitedRange: false, regret: 0, forecastPercentile: 0.5, chosenRel: 1, holdRel: 0 }),
      mk({ forecastPExit: 0.15, exitedRange: true, regret: 1, forecastPercentile: 0.02, chosenRel: -1, holdRel: 1 }),
      mk({ forecastPExit: 0.3, exitedRange: false, regret: 3, forecastPercentile: 0.97, chosenRel: 2, holdRel: 2 }),
      mk({ forecastPExit: 0.9, exitedRange: true, regret: 0.5, forecastPercentile: 0.3, chosenRel: 0, holdRel: -1 }),
      mk({ forecastPExit: 1, exitedRange: true, regret: 10, forecastPercentile: Number.NaN, chosenRel: 3, holdRel: 3 }),
      mk({ hasRange: false, forecastPExit: 0, exitedRange: false, regret: 0, forecastPercentile: 0.95 }), // HOLD of idle: not in exit calibration
    ];
    const r = calibrationReport(grades);
    expect(r.n).toBe(6);
    expect(r.meanRegret).toBeCloseTo(14.5 / 6, 12);
    expect(r.medianRegret).toBeCloseTo(0.75, 12);
    expect(r.nWithForecast).toBe(5);
    expect(r.pctWithinForecast90).toBeCloseTo(3 / 5, 12); // 0.5, 0.3, 0.95 inside [0.05, 0.95]
    expect(r.meanChosenRel).toBeCloseTo(5 / 6, 12);
    expect(r.meanHoldRel).toBeCloseTo(5 / 6, 12);

    expect(r.nExit).toBe(5);
    expect(r.exitCalibration.map((b) => [b.lo, b.hi, b.count])).toEqual([
      [0, 0.2, 2],
      [0.2, 0.4, 1],
      [0.4, 0.6, 0],
      [0.6, 0.8, 0],
      [0.8, 1, 2],
    ]);
    const [b0, b1, b2, , b4] = r.exitCalibration;
    expect(b0!.meanForecast).toBeCloseTo(0.125, 12);
    expect(b0!.observedFreq).toBe(0.5);
    expect(b1!.observedFreq).toBe(0);
    expect(b2!.meanForecast).toBeNaN();
    expect(b4!.meanForecast).toBeCloseTo(0.95, 12);
    expect(b4!.observedFreq).toBe(1);
    const brier = (0.1 ** 2 + 0.85 ** 2 + 0.3 ** 2 + 0.1 ** 2 + 0) / 5;
    expect(r.brierScore).toBeCloseTo(brier, 12);
  });

  it('handles an empty list', () => {
    const r = calibrationReport([]);
    expect(r.n).toBe(0);
    expect(r.meanRegret).toBeNaN();
    expect(r.brierScore).toBeNaN();
    expect(r.exitCalibration.every((b) => b.count === 0)).toBe(true);
  });
});
