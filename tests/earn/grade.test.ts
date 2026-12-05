import { describe, expect, it } from 'vitest';
import type { EarnCandidate, EarnCandidateScore, EarnEvaluation, PortfolioState, RealizedPortfolioMarket } from '../../src/earn/contract.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION } from '../../src/earn/contract.ts';
import { earnCalibrationReport, forecastComponents, gradePortfolioDecision, type EarnDecisionGrade } from '../../src/earn/grade.ts';
import { initPortfolioLedger } from '../../src/earn/ledger.ts';
import { benchmarkHoldings, clonePortfolio, holdingsOf, mandateCheck } from '../../src/earn/portfolio.ts';
import { realizedPortfolioOutcome } from '../../src/earn/valuation.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { DEFAULT_PARAMS, QUANTILE_LEVELS } from '../../src/engine/evaluate.ts';
import { percentileInQuantiles } from '../../src/grading/grade.ts';
import type { SwapEvent } from '../../src/types.ts';
import { lariStream, p2Swap, p9Swap, realizedMarket, RR0, RS0, RT0 } from './realized-fixtures.ts';

const DAY = 86_400;
const pot0 = initPortfolioLedger(RS0, RR0, RT0).book;
const bench = benchmarkHoldings(pot0, RS0, RR0);

function reserveTarget(): PortfolioState {
  const h = holdingsOf(pot0, RS0, RR0);
  return { ...clonePortfolio(pot0), positions: [], idle: { USDC: h.USDC, HBAR: h.HBAR, SAUCE: 0 }, accrued: { USDC: 0, HBAR: 0, SAUCE: 0 } };
}

/** RESERVE + $1,000 in a ±2% pool-2 band (cost 1 USD). */
function p2Target(): PortfolioState {
  const t = reserveTarget();
  const Pa = RR0 * 0.98;
  const Pb = RR0 * 1.02;
  const usd = 1000;
  const pos = liquidityForCapital(RR0, Pa, Pb, usd / RS0);
  t.positions = [{ pool: 'v2:2', kind: 'V2', Pa, Pb, L: pos.L }];
  t.idle.HBAR -= (usd + 1) / RS0;
  t.costsUsd = 1;
  return t;
}

function cand(id: string): EarnCandidate {
  const [hu, sh] = id.split('+') as [string, string];
  return {
    id,
    kind: 'PORTFOLIO',
    hu: { id: hu, kind: hu === 'HOLD' ? 'HOLD' : 'RESERVE', deployFraction: 0, description: hu },
    sh: { id: sh, kind: sh === 'SH_HOLD' ? 'SH_HOLD' : 'P2_RANGE', deployFraction: sh === 'SH_HOLD' ? 0 : 0.5, description: sh },
    deployFraction: 0,
    description: id,
  };
}

function score(id: string, target: PortfolioState | undefined, over: Partial<EarnCandidateScore> = {}): EarnCandidateScore {
  const s: EarnCandidateScore = {
    candidateId: id,
    feasible: target !== undefined,
    meanRelPnlUsd: 0,
    cvar5RelPnlUsd: -1,
    p05: -10,
    p50: 0,
    p95: 10,
    pExit: 0,
    expectedFeesUsd: 0,
    switchCostUsd: 0,
    score: 0,
    notes: [],
    quantiles: QUANTILE_LEVELS.map((_, i) => -10 + i), // Q(i/20) = −10 + i
    ...over,
  };
  if (target) s.targetState = target;
  return s;
}

function evaluation(): EarnEvaluation {
  const ids = ['HOLD+SH_HOLD', 'RESERVE+SH_HOLD', 'RESERVE+P2_W2_F50', 'RESERVE+P2_W5_F50'];
  return {
    engineVersion: EARN_ENGINE_VERSION,
    seed: 'test',
    ts: RT0,
    sigma24h: 0.036,
    sigmaSources: {},
    confidence: 'high',
    noiseUsd: 0.5,
    bufferUsd: 1,
    candidates: ids.map(cand),
    scores: [
      score(ids[0]!, pot0, { expectedFeesUsd: 4, components: { feesUsd: 4, incentivesUsd: 0.1, stakingUsd: 0, priceEffectUsd: -3 }, pExit: 0.2, pools: { 'v2:9': { pExit: 0.2 } } }),
      score(ids[1]!, reserveTarget(), { components: { feesUsd: 0, incentivesUsd: 0, stakingUsd: 0.05, priceEffectUsd: 0 } }),
      score(ids[2]!, p2Target(), { expectedFeesUsd: 3, components: { feesUsd: 3, incentivesUsd: 6, stakingUsd: 0.02, priceEffectUsd: -2 }, pExit: 0.3, pools: { 'v2:2': { pExit: 0.3 } } }),
      score(ids[3]!, undefined, { feasible: false, infeasibleReason: 'mandate' }),
    ],
    holdId: 'HOLD+SH_HOLD',
    bestId: 'RESERVE+P2_W2_F50',
    recommendation: 'SWITCH',
    S: RS0,
    sigma24hR: 0.05,
    R: RR0,
    params: { base: DEFAULT_PARAMS, p2Widths: [0.02, 0.05], shDeployFractions: [0.5], includeV156: false, incentiveHaircut: 0, stakeIdleHbar: true, mandate: { ...DEFAULT_MANDATE } },
    adjustments: {},
    currentMandate: mandateCheck(pot0, RS0, RR0, DEFAULT_MANDATE),
  };
}

/** A day where pool 9 trades OUTSIDE the ±5% band (no pool-9 fees) and pool 2 has heavy two-way flow + LARI. */
function p2Day(Rend = RR0): RealizedPortfolioMarket {
  const s9: SwapEvent[] = [];
  const s2: SwapEvent[] = [];
  for (let i = 0; i < 100; i++) {
    s9.push(p9Swap(RS0 * 1.08, { inAsset: 'HBAR', amountIn: 50_000, ts: RT0 + i * 800 }));
    s2.push(p2Swap(RR0 * (1 + 0.005 * Math.sin(i)), { inAsset: i % 2 ? 'SAUCE' : 'HBAR', amountIn: i % 2 ? 50_000 : 9_000, ts: RT0 + 10 + i * 800 }));
  }
  if (Rend !== RR0) s2.push(p2Swap(Rend, { inAsset: 'HBAR', amountIn: 100_000, ts: RT0 + DAY - 100 }));
  return realizedMarket({
    t0: RT0,
    t1: RT0 + DAY,
    swaps: { 'v2:9': s9, 'v2:2': s2 },
    incentives: { 'v2:2': [lariStream('SAUCE', 1, RT0 - DAY, RT0 + 7 * DAY), lariStream('HBAR', 0.3, RT0 - DAY, RT0 + 7 * DAY)] },
    stakingAprHbar: 0.0181,
    S_end: RS0,
    R_end: Rend,
  });
}

describe('gradePortfolioDecision', () => {
  const ev = evaluation();

  it('regret 0 when the chosen candidate is the best in hindsight; > 0 otherwise', () => {
    const rm = p2Day();
    const best = gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W2_F50', benchmark: bench, realized: rm, unmanagedRel: -2 });
    expect(best.bestHindsightId).toBe('RESERVE+P2_W2_F50');
    expect(best.regret).toBe(0);
    expect(best.chosenRel).toBe(best.bestHindsightRel);
    expect(Object.keys(best.perCandidate).sort()).toEqual(['HOLD+SH_HOLD', 'RESERVE+P2_W2_F50', 'RESERVE+SH_HOLD']); // infeasible skipped
    expect(best.unmanagedRel).toBe(-2);
    expect(best.engineVersion).toBe(EARN_ENGINE_VERSION);
    const worse = gradePortfolioDecision({ evaluation: ev, chosenId: 'HOLD+SH_HOLD', benchmark: bench, realized: rm });
    expect(worse.regret).toBeGreaterThan(0);
    expect(worse.regret).toBeCloseTo(worse.bestHindsightRel - worse.chosenRel, 12);
    expect(worse.holdRel).toBe(worse.chosenRel);
    // pool 9 traded outside the band all day: no pool-9 fees, exit flagged
    expect(worse.chosenFeesUsd).toBe(0);
    expect(worse.exitedRange).toBe(true);
    expect(worse.poolExits['v2:9']).toEqual({ exited: true, forecastPExit: 0.2 });
    expect(worse.hasRange).toBe(true);
    const reserve = gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+SH_HOLD', benchmark: bench, realized: rm });
    expect(reserve.hasRange).toBe(false);
    expect(reserve.exitedRange).toBe(false);
    expect(reserve.chosenComponents.realized.stakingUsd).toBeGreaterThan(0);
  });

  it('re-values every candidate with realizedPortfolioOutcome on the same data and benchmark', () => {
    const rm = p2Day();
    const g = gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W2_F50', benchmark: bench, realized: rm });
    const o = realizedPortfolioOutcome(p2Target(), bench, rm);
    expect(g.chosenRel).toBe(o.rel);
    expect(g.chosenNavEnd).toBe(o.navEnd);
    expect(g.benchEnd).toBe(o.benchEnd);
    expect(g.perCandidateIncentives['RESERVE+P2_W2_F50']).toBe(o.components.incentives);
    expect(g.perCandidateFees!['RESERVE+P2_W2_F50']).toBe(o.components.fees);
    expect(g.chosenComponents.realized).toEqual({ feesUsd: o.components.fees, incentivesUsd: o.components.incentives, stakingUsd: o.components.staking, priceEffectUsd: o.components.priceEffect });
    expect(g.chosenComponents.forecast).toEqual({ feesUsd: 3, incentivesUsd: 6, stakingUsd: 0.02, priceEffectUsd: -2 });
    expect(g.exitedRange).toBe(false);
    expect(g.poolExits).toEqual({ 'v2:2': { exited: false, forecastPExit: 0.3 } });
    expect(g.forecastPExit).toBe(0.3);
  });

  it('places the chosen outcome inside its forecast quantiles (linear interpolation)', () => {
    const rm = p2Day();
    const g = gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+SH_HOLD', benchmark: bench, realized: rm });
    // Q(i/20) = −10 + i → percentile = (rel + 10) / 20 inside [−10, 10]
    expect(g.chosenRel).toBeGreaterThan(-10);
    expect(g.chosenRel).toBeLessThan(10);
    expect(g.forecastPercentile).toBeCloseTo((g.chosenRel + 10) / 20, 12);
    expect(g.forecastPercentile).toBe(percentileInQuantiles(g.chosenRel, QUANTILE_LEVELS.map((_, i) => -10 + i)));
    // coarse p05/p50/p95 fallback when no quantiles
    const ev2 = evaluation();
    const s = ev2.scores[1]!;
    delete s.quantiles;
    const g2 = gradePortfolioDecision({ evaluation: ev2, chosenId: 'RESERVE+SH_HOLD', benchmark: bench, realized: rm });
    expect(g2.forecastPercentile).toBeCloseTo(percentileInQuantiles(g2.chosenRel, [-10, 0, 10], [0.05, 0.5, 0.95]), 12);
  });

  it('flags a pool-2 exit when R leaves the band', () => {
    const g = gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W2_F50', benchmark: bench, realized: p2Day(RR0 * 1.05) });
    expect(g.poolExits['v2:2']?.exited).toBe(true);
    expect(g.exitedRange).toBe(true);
  });

  it('throws for an unknown / infeasible chosen candidate or a missing HOLD', () => {
    const rm = p2Day();
    expect(() => gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W5_F50', benchmark: bench, realized: rm })).toThrow(/no feasible target/);
    expect(() => gradePortfolioDecision({ evaluation: { ...ev, holdId: 'NOPE' }, chosenId: 'RESERVE+SH_HOLD', benchmark: bench, realized: rm })).toThrow(/HOLD/);
  });
});

describe('forecastComponents', () => {
  it('uses the score components, falling back to expectedFeesUsd for fees', () => {
    expect(forecastComponents(score('X', undefined, { expectedFeesUsd: 2 }))).toEqual({ feesUsd: 2, incentivesUsd: NaN, stakingUsd: NaN, priceEffectUsd: NaN });
    expect(forecastComponents(score('X', undefined, { expectedFeesUsd: Number.NaN }))).toBeUndefined();
  });
});

describe('earnCalibrationReport', () => {
  it('extends the base report with realized/forecast ratios (pooled and chosen) and per-pool exit calibration', () => {
    const ev = evaluation();
    const grades: EarnDecisionGrade[] = [
      gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W2_F50', benchmark: bench, realized: p2Day(), unmanagedRel: 1 }),
      gradePortfolioDecision({ evaluation: ev, chosenId: 'RESERVE+P2_W2_F50', benchmark: bench, realized: p2Day(RR0 * 1.05), unmanagedRel: 3 }),
      gradePortfolioDecision({ evaluation: ev, chosenId: 'HOLD+SH_HOLD', benchmark: bench, realized: p2Day() }),
    ];
    const r = earnCalibrationReport(grades);
    expect(r.n).toBe(3);
    expect(r.meanRegret).toBeCloseTo(grades.reduce((a, g) => a + g.regret, 0) / 3, 12);
    // pooled fees: 3 candidates × 3 decisions, every one with a forecast
    const pooled = grades.flatMap((g) => Object.values(g.perCandidateComponents));
    const sumR = pooled.reduce((a, p) => a + p.realized.feesUsd, 0);
    const sumF = pooled.reduce((a, p) => a + p.forecast!.feesUsd, 0);
    expect(r.fees.pooled.n).toBe(9);
    expect(r.fees.pooled.forecastUsd).toBeCloseTo(3 * (4 + 0 + 3), 12);
    expect(r.fees.pooled.ratio).toBeCloseTo(sumR / sumF, 12);
    // chosen incentives: P2 twice (forecast 6) + HOLD once (forecast 0.1)
    expect(r.incentives.chosen.n).toBe(3);
    expect(r.incentives.chosen.forecastUsd).toBeCloseTo(12.1, 12);
    expect(r.incentives.chosen.realizedUsd).toBeCloseTo(grades.reduce((a, g) => a + g.chosenComponents.realized.incentivesUsd, 0), 12);
    expect(r.incentives.chosen.ratio).toBeCloseTo(r.incentives.chosen.realizedUsd / 12.1, 12);
    expect(r.staking.pooled.n).toBe(9);
    // per-pool exits: pool 2 (two decisions: not exited at 0.3, exited at 0.3), pool 9 (one: exited at 0.2)
    expect(r.poolExitCalibration['v2:2']?.n).toBe(2);
    expect(r.poolExitCalibration['v2:2']?.brierScore).toBeCloseTo((0.3 ** 2 + 0.7 ** 2) / 2, 12);
    expect(r.poolExitCalibration['v2:9']?.brierScore).toBeCloseTo(0.8 ** 2, 12);
    expect(r.poolExitCalibration['v2:2']?.bins.find((b) => b.lo === 0.2)?.count).toBe(2);
    expect(r.meanUnmanagedRel).toBe(2);
    // the base aggregate exit calibration still works on the DecisionGrade fields
    expect(r.nExit).toBe(3);
  });

  it('returns NaN ratios when nothing was forecast', () => {
    const r = earnCalibrationReport([]);
    expect(r.fees.pooled.ratio).toBeNaN();
    expect(r.incentives.chosen.n).toBe(0);
    expect(r.poolExitCalibration).toEqual({});
  });
});
