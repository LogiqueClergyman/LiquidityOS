/**
 * Decision grading (PRD §7 "Decision grading (P0)"): judge a decision by quality, not only by result.
 * - Counterfactual regret: re-value every feasible candidate's target state on the SAME realized path
 *   (same fee rules; costs are already inside each target state) and compare with the chosen one.
 * - Forecast check: where the realized outcome fell inside the chosen candidate's forecast distribution.
 * - Calibration across many decisions: regret summary, share of outcomes inside the 90% forecast band,
 *   and P(exit range) calibration (bins + Brier score).
 */
import type { BookState, CandidateScore, Evaluation } from '../engine/contract.ts';
import { QUANTILE_LEVELS } from '../engine/evaluate.ts';
import { realizedOutcome, type RealizedMarket } from '../engine/valuation.ts';

export interface GradeInput {
  evaluation: Evaluation;
  chosenId: string;
  /** holdingsOf(book, S0) at decision time (the "hold tokens" baseline). */
  holdTokens: { x: number; y: number };
  /** The never-rebalanced starting position, carried to this decision (optional baseline). */
  unmanagedState?: BookState;
  realized: RealizedMarket;
}

export interface DecisionGrade {
  /** Realized relative PnL (USD vs hold tokens) of every feasible candidate. */
  perCandidate: Record<string, number>;
  /**
   * Fees (USD at S_end) every feasible candidate earned on the realized path: with the forecast
   * `expectedFeesUsd` of the same candidates this gives a fee-forecast check WITHOUT selection (the chosen
   * candidate's ratio also carries the winner's curse of picking high forecasts). Absent in older grades.
   */
  perCandidateFees?: Record<string, number>;
  chosenId: string;
  chosenRel: number;
  holdRel: number;
  unmanagedRel?: number;
  bestHindsightId: string;
  bestHindsightRel: number;
  /** bestHindsightRel − chosenRel (≥ 0). */
  regret: number;
  /** Position of chosenRel inside the chosen candidate's forecast quantiles (0..1; NaN if no forecast). */
  forecastPercentile: number;
  /** The chosen book's V2 range was left during the horizon. */
  exitedRange: boolean;
  /** The chosen candidate's forecast P(exit range). */
  forecastPExit: number;
  /** The chosen book held a V2 position (only these enter the exit calibration). */
  hasRange: boolean;
  /** Fees the chosen book earned on the realized path (USD at S_end). */
  chosenFeesUsd: number;
}

/**
 * Percentile of x within a piecewise-linear quantile function Q given by `levels` (ascending, in [0,1])
 * and `values` (non-decreasing): the inverse of Q by linear interpolation. Below the lowest value → 0,
 * above the highest → 1. On flat segments (ties) the midpoint of the tied level interval is returned,
 * i.e. (inf{p : Q(p) ≥ x} + sup{p : Q(p) ≤ x}) / 2. Clamped to [0, 1]; NaN for invalid input.
 */
export function percentileInQuantiles(x: number, values: readonly number[], levels: readonly number[] = QUANTILE_LEVELS): number {
  const n = values.length;
  if (n === 0 || levels.length !== n || !Number.isFinite(x) || values.some((v) => !Number.isFinite(v))) return NaN;
  const v = (i: number) => values[i] as number;
  const l = (i: number) => levels[i] as number;
  const last = n - 1;
  if (x < v(0)) return 0;
  if (x > v(last)) return 1;
  /** Level at x on segment i (v(i) ≤ x ≤ v(i+1), v(i) < v(i+1)). */
  const interp = (i: number) => l(i) + ((x - v(i)) / (v(i + 1) - v(i))) * (l(i + 1) - l(i));

  let pA: number; // first level where Q reaches x
  if (x <= v(0)) pA = l(0);
  else {
    let i = 0; // largest i with v(i) < x (v(last) ≥ x, so i < last)
    while (v(i + 1) < x) i++;
    pA = interp(i);
  }
  let pB: number; // last level where Q is still ≤ x
  if (x >= v(last)) pB = l(last);
  else {
    let i = last - 1; // largest i with v(i) ≤ x (v(0) ≤ x)
    while (v(i) > x) i--;
    pB = interp(i);
  }
  return Math.min(1, Math.max(0, (pA + pB) / 2));
}

function forecastQuantiles(s: CandidateScore): { values: number[]; levels: readonly number[] } | null {
  if (s.quantiles && s.quantiles.length === QUANTILE_LEVELS.length) return { values: s.quantiles, levels: QUANTILE_LEVELS };
  if ([s.p05, s.p50, s.p95].every(Number.isFinite)) return { values: [s.p05, s.p50, s.p95], levels: [0.05, 0.5, 0.95] };
  return null;
}

export function gradeDecision(input: GradeInput): DecisionGrade {
  const { evaluation, chosenId, holdTokens, realized } = input;
  const perCandidate: Record<string, number> = {};
  const perCandidateFees: Record<string, number> = {};
  const outcomes = new Map<string, ReturnType<typeof realizedOutcome>>();
  let bestId: string | null = null;
  let bestRel = -Infinity;
  for (const c of evaluation.candidates) {
    const s = evaluation.scores.find((x) => x.candidateId === c.id);
    if (!s || !s.feasible || !s.targetState) continue;
    const o = realizedOutcome(s.targetState, holdTokens, realized);
    outcomes.set(c.id, o);
    perCandidate[c.id] = o.rel;
    perCandidateFees[c.id] = o.feesUsd;
    if (o.rel > bestRel) {
      bestRel = o.rel;
      bestId = c.id;
    }
  }
  const chosen = outcomes.get(chosenId);
  const chosenScore = evaluation.scores.find((x) => x.candidateId === chosenId);
  if (!chosen || !chosenScore) throw new Error(`gradeDecision: chosen candidate ${chosenId} has no feasible target state in the evaluation`);
  const hold = outcomes.get(evaluation.holdId);
  if (!hold) throw new Error(`gradeDecision: HOLD candidate ${evaluation.holdId} missing from the evaluation`);
  if (bestId === null) throw new Error('gradeDecision: no feasible candidates');

  const fq = forecastQuantiles(chosenScore);
  const grade: DecisionGrade = {
    perCandidate,
    perCandidateFees,
    chosenId,
    chosenRel: chosen.rel,
    holdRel: hold.rel,
    bestHindsightId: bestId,
    bestHindsightRel: bestRel,
    regret: Math.max(0, bestRel - chosen.rel),
    forecastPercentile: fq ? percentileInQuantiles(chosen.rel, fq.values, fq.levels) : NaN,
    exitedRange: chosen.exitedRange,
    forecastPExit: chosenScore.pExit,
    hasRange: chosenScore.targetState?.v2 !== undefined && chosenScore.targetState.v2.L > 0,
    chosenFeesUsd: chosen.feesUsd,
  };
  if (input.unmanagedState) grade.unmanagedRel = realizedOutcome(input.unmanagedState, holdTokens, realized).rel;
  return grade;
}

export interface ExitCalibrationBin {
  lo: number;
  hi: number;
  count: number;
  meanForecast: number; // NaN when empty
  observedFreq: number; // NaN when empty
}

export interface CalibrationReport {
  n: number;
  meanRegret: number;
  medianRegret: number;
  /** Share of decisions whose realized outcome fell inside the forecast 5–95% band. */
  pctWithinForecast90: number;
  /** Decisions with a forecast percentile (denominator of pctWithinForecast90). */
  nWithForecast: number;
  meanChosenRel: number;
  meanHoldRel: number;
  /** P(exit range) calibration over decisions whose chosen book held a V2 range. */
  exitCalibration: ExitCalibrationBin[];
  nExit: number;
  /** mean (forecastPExit − exited)² over those decisions (NaN if none). */
  brierScore: number;
}

export const EXIT_BIN_EDGES: readonly number[] = [0, 0.2, 0.4, 0.6, 0.8, 1];

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: readonly number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export function calibrationReport(grades: readonly DecisionGrade[]): CalibrationReport {
  const regrets = grades.map((g) => g.regret);
  const pcts = grades.map((g) => g.forecastPercentile).filter((p) => Number.isFinite(p));
  const within = pcts.filter((p) => p >= 0.05 && p <= 0.95).length;
  const ranged = grades.filter((g) => g.hasRange && Number.isFinite(g.forecastPExit));

  const nb = EXIT_BIN_EDGES.length - 1;
  const bins: ExitCalibrationBin[] = [];
  for (let b = 0; b < nb; b++) {
    const lo = EXIT_BIN_EDGES[b] as number;
    const hi = EXIT_BIN_EDGES[b + 1] as number;
    const inBin = ranged.filter((g) => {
      const p = Math.min(1, Math.max(0, g.forecastPExit));
      return p >= lo && (b === nb - 1 ? p <= hi : p < hi);
    });
    bins.push({
      lo,
      hi,
      count: inBin.length,
      meanForecast: mean(inBin.map((g) => g.forecastPExit)),
      observedFreq: mean(inBin.map((g) => (g.exitedRange ? 1 : 0))),
    });
  }
  return {
    n: grades.length,
    meanRegret: mean(regrets),
    medianRegret: median(regrets),
    pctWithinForecast90: pcts.length === 0 ? NaN : within / pcts.length,
    nWithForecast: pcts.length,
    meanChosenRel: mean(grades.map((g) => g.chosenRel)),
    meanHoldRel: mean(grades.map((g) => g.holdRel)),
    exitCalibration: bins,
    nExit: ranged.length,
    brierScore: mean(ranged.map((g) => (g.forecastPExit - (g.exitedRange ? 1 : 0)) ** 2)),
  };
}
