/**
 * EARNING MODE decision grading: the base grading (src/grading/grade.ts) applied to portfolio decisions, plus
 * component calibration (fees and incentives realized vs forecast).
 *
 * - Counterfactual regret: every feasible candidate's target pot is re-valued with `realizedPortfolioOutcome`
 *   on the SAME realized horizon (same fee / LARI / farm / staking rules; costs already inside each target) against
 *   the SAME benchmark (the decision-time holdings with SAUCE counted as HBAR at R0, held, never staked).
 * - Forecast check: position of the chosen candidate's realized rel inside its forecast quantiles
 *   (percentileInQuantiles; 21 levels, or p05/p50/p95).
 * - Range exits: per V2 pool of the chosen target (realized exit vs the score's per-pool pExit when present).
 *   The DecisionGrade fields use exitedRange = ANY V2 band of the chosen target was left, against the score's
 *   aggregate pExit (consistent when the engine's pExit is P(any V2 band of the target is left)).
 * - Calibration: the base calibrationReport + realized/forecast ratios (ratio of sums) of fees, incentives and
 *   staking, pooled over all evaluated candidates (no selection effect) and for the chosen ones (winner's curse).
 */
import { QUANTILE_LEVELS } from '../engine/evaluate.ts';
import { calibrationReport, EXIT_BIN_EDGES, percentileInQuantiles, type CalibrationReport, type DecisionGrade, type ExitCalibrationBin } from '../grading/grade.ts';
import { EARN_ENGINE_VERSION, type AssetAmounts, type EarnCandidateScore, type EarnEvaluation, type RealizedPortfolioMarket, type V2PoolKey } from './contract.ts';
import { realizedPortfolioOutcome, type OutcomeOptions, type RealizedPortfolioOutcome } from './valuation.ts';

/** USD components over a horizon (same field names as EarnCandidateScore.components). */
export interface ComponentsUsd {
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  priceEffectUsd: number;
}

export interface EarnGradeInput {
  evaluation: EarnEvaluation;
  chosenId: string;
  /** Decision-time benchmark tokens: benchmarkHoldings(pot, S0, R0). */
  benchmark: AssetAmounts;
  /** Realized data over the horizon after the decision. */
  realized: RealizedPortfolioMarket;
  /** Realized rel of the unmanaged benchmark over the same horizon (optional, reported as is). */
  unmanagedRel?: number;
  /** Valuation options: V2 state at t0 / V1 fallbacks (e.g. from the ledger) and the step-close exit rule. */
  options?: OutcomeOptions;
}

export interface EarnDecisionGrade extends DecisionGrade {
  engineVersion: typeof EARN_ENGINE_VERSION;
  /** Incentives (USD at the end prices) every feasible candidate earned on the realized path. */
  perCandidateIncentives: Record<string, number>;
  /** Realized and forecast components (USD) of every feasible candidate. */
  perCandidateComponents: Record<string, { realized: ComponentsUsd; forecast?: ComponentsUsd }>;
  /** The chosen candidate's realized vs forecast components. */
  chosenComponents: { realized: ComponentsUsd; forecast?: ComponentsUsd };
  /** Per V2 pool of the chosen target: realized exit and the forecast P(exit) of that pool when the score has it. */
  poolExits: Partial<Record<V2PoolKey, { exited: boolean; forecastPExit?: number }>>;
  chosenNavEnd: number;
  benchEnd: number;
  /** Valuation warnings on the chosen candidate (missing LARI state, LP-supply fallback). */
  warnings: string[];
}

function forecastQuantiles(s: EarnCandidateScore): { values: number[]; levels: readonly number[] } | null {
  if (s.quantiles && s.quantiles.length === QUANTILE_LEVELS.length) return { values: s.quantiles, levels: QUANTILE_LEVELS };
  if ([s.p05, s.p50, s.p95].every(Number.isFinite)) return { values: [s.p05, s.p50, s.p95], levels: [0.05, 0.5, 0.95] };
  return null;
}

/** Forecast components of a score: its `components`, with expectedFeesUsd as the fee fallback (NaN = not forecast). */
export function forecastComponents(s: EarnCandidateScore): ComponentsUsd | undefined {
  const c = s.components;
  const f: ComponentsUsd = {
    feesUsd: c?.feesUsd ?? s.expectedFeesUsd ?? NaN,
    incentivesUsd: c?.incentivesUsd ?? NaN,
    stakingUsd: c?.stakingUsd ?? NaN,
    priceEffectUsd: c?.priceEffectUsd ?? NaN,
  };
  return Object.values(f).some(Number.isFinite) ? f : undefined;
}

function realizedComponents(o: RealizedPortfolioOutcome): ComponentsUsd {
  return { feesUsd: o.components.fees, incentivesUsd: o.components.incentives, stakingUsd: o.components.staking, priceEffectUsd: o.components.priceEffect };
}

export function gradePortfolioDecision(input: EarnGradeInput): EarnDecisionGrade {
  const { evaluation, chosenId, benchmark, realized } = input;
  const perCandidate: Record<string, number> = {};
  const perCandidateFees: Record<string, number> = {};
  const perCandidateIncentives: Record<string, number> = {};
  const perCandidateComponents: EarnDecisionGrade['perCandidateComponents'] = {};
  const outcomes = new Map<string, RealizedPortfolioOutcome>();
  let bestId: string | null = null;
  let bestRel = -Infinity;
  for (const c of evaluation.candidates) {
    const s = evaluation.scores.find((x) => x.candidateId === c.id);
    if (!s || !s.feasible || !s.targetState) continue;
    const o = realizedPortfolioOutcome(s.targetState, benchmark, realized, input.options);
    outcomes.set(c.id, o);
    perCandidate[c.id] = o.rel;
    perCandidateFees[c.id] = o.components.fees;
    perCandidateIncentives[c.id] = o.components.incentives;
    const fc = forecastComponents(s);
    perCandidateComponents[c.id] = fc ? { realized: realizedComponents(o), forecast: fc } : { realized: realizedComponents(o) };
    if (o.rel > bestRel) {
      bestRel = o.rel;
      bestId = c.id;
    }
  }
  const chosen = outcomes.get(chosenId);
  const chosenScore = evaluation.scores.find((x) => x.candidateId === chosenId);
  if (!chosen || !chosenScore || !chosenScore.targetState) throw new Error(`gradePortfolioDecision: chosen candidate ${chosenId} has no feasible target state in the evaluation`);
  const hold = outcomes.get(evaluation.holdId);
  if (!hold) throw new Error(`gradePortfolioDecision: HOLD candidate ${evaluation.holdId} missing from the evaluation`);
  if (bestId === null) throw new Error('gradePortfolioDecision: no feasible candidates');

  const poolExits: EarnDecisionGrade['poolExits'] = {};
  for (const [pool, exited] of Object.entries(chosen.exited) as Array<[V2PoolKey, boolean | undefined]>) {
    if (exited === undefined) continue;
    const pe = chosenScore.pools?.[pool]?.pExit;
    poolExits[pool] = pe !== undefined && Number.isFinite(pe) ? { exited, forecastPExit: pe } : { exited };
  }
  const hasRange = chosenScore.targetState.positions.some((p) => p.kind === 'V2' && p.L > 0);
  const fq = forecastQuantiles(chosenScore);
  const chosenComponents = perCandidateComponents[chosenId] ?? { realized: realizedComponents(chosen) };
  const grade: EarnDecisionGrade = {
    engineVersion: EARN_ENGINE_VERSION,
    perCandidate,
    perCandidateFees,
    perCandidateIncentives,
    perCandidateComponents,
    chosenId,
    chosenRel: chosen.rel,
    holdRel: hold.rel,
    bestHindsightId: bestId,
    bestHindsightRel: bestRel,
    regret: Math.max(0, bestRel - chosen.rel),
    forecastPercentile: fq ? percentileInQuantiles(chosen.rel, fq.values, fq.levels) : NaN,
    exitedRange: Object.values(poolExits).some((x) => x?.exited === true),
    forecastPExit: chosenScore.pExit,
    hasRange,
    chosenFeesUsd: chosen.components.fees,
    chosenComponents,
    poolExits,
    chosenNavEnd: chosen.navEnd,
    benchEnd: chosen.benchEnd,
    warnings: chosen.warnings,
  };
  if (input.unmanagedRel !== undefined) grade.unmanagedRel = input.unmanagedRel;
  return grade;
}

// ───────────────────────────── calibration ─────────────────────────────

export interface RatioStat {
  /** (decision, candidate) pairs with a finite forecast. */
  n: number;
  realizedUsd: number;
  forecastUsd: number;
  /** realizedUsd / forecastUsd (NaN when the forecast sum is 0 or n = 0). */
  ratio: number;
}

export interface ComponentCalibration {
  /** Over every evaluated feasible candidate of every decision (no selection effect). */
  pooled: RatioStat;
  /** Over the chosen candidates only. */
  chosen: RatioStat;
}

export interface PoolExitCalibration {
  n: number;
  brierScore: number;
  bins: ExitCalibrationBin[];
}

export interface EarnCalibrationReport extends CalibrationReport {
  fees: ComponentCalibration;
  incentives: ComponentCalibration;
  staking: ComponentCalibration;
  /** Per V2 pool: P(exit) calibration of the chosen targets that held that pool and had a per-pool forecast. */
  poolExitCalibration: Partial<Record<V2PoolKey, PoolExitCalibration>>;
  meanUnmanagedRel: number;
}

type Key = keyof Pick<ComponentsUsd, 'feesUsd' | 'incentivesUsd' | 'stakingUsd'>;

function ratioStat(pairs: ReadonlyArray<{ realized: ComponentsUsd; forecast?: ComponentsUsd }>, key: Key): RatioStat {
  let n = 0;
  let r = 0;
  let f = 0;
  for (const p of pairs) {
    const fv = p.forecast?.[key];
    const rv = p.realized[key];
    if (fv === undefined || !Number.isFinite(fv) || !Number.isFinite(rv)) continue;
    n++;
    r += rv;
    f += fv;
  }
  return { n, realizedUsd: r, forecastUsd: f, ratio: n > 0 && f !== 0 ? r / f : NaN };
}

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function exitBins(items: ReadonlyArray<{ p: number; exited: boolean }>): ExitCalibrationBin[] {
  const nb = EXIT_BIN_EDGES.length - 1;
  const bins: ExitCalibrationBin[] = [];
  for (let b = 0; b < nb; b++) {
    const lo = EXIT_BIN_EDGES[b] as number;
    const hi = EXIT_BIN_EDGES[b + 1] as number;
    const inBin = items.filter((x) => {
      const p = Math.min(1, Math.max(0, x.p));
      return p >= lo && (b === nb - 1 ? p <= hi : p < hi);
    });
    bins.push({ lo, hi, count: inBin.length, meanForecast: mean(inBin.map((x) => x.p)), observedFreq: mean(inBin.map((x) => (x.exited ? 1 : 0))) });
  }
  return bins;
}

export function earnCalibrationReport(grades: readonly EarnDecisionGrade[]): EarnCalibrationReport {
  const base = calibrationReport(grades);
  const pooled = grades.flatMap((g) => Object.values(g.perCandidateComponents));
  const chosen = grades.map((g) => g.chosenComponents);
  const comp = (key: Key): ComponentCalibration => ({ pooled: ratioStat(pooled, key), chosen: ratioStat(chosen, key) });
  const poolExitCalibration: EarnCalibrationReport['poolExitCalibration'] = {};
  for (const pool of ['v2:9', 'v2:2'] as const) {
    const items: Array<{ p: number; exited: boolean }> = [];
    for (const g of grades) {
      const e = g.poolExits[pool];
      if (e && e.forecastPExit !== undefined && Number.isFinite(e.forecastPExit)) items.push({ p: e.forecastPExit, exited: e.exited });
    }
    if (items.length === 0) continue;
    poolExitCalibration[pool] = { n: items.length, brierScore: mean(items.map((x) => (x.p - (x.exited ? 1 : 0)) ** 2)), bins: exitBins(items) };
  }
  const unm = grades.map((g) => g.unmanagedRel).filter((x): x is number => x !== undefined && Number.isFinite(x));
  return { ...base, fees: comp('feesUsd'), incentives: comp('incentivesUsd'), staking: comp('stakingUsd'), poolExitCalibration, meanUnmanagedRel: mean(unm) };
}
