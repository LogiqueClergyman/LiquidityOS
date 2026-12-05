/**
 * REPLAY metrics (PRD §5 "Metrics", §7 "Decision grading"): pure functions over a NAV series (one point
 * per hour plus the window end) of a strategy and the hold benchmark on the SAME realized path.
 *
 * Definitions (all USD unless the key ends in Bps/Share):
 *   excessVsHold      = NAV_end − HoldNAV_end. Hold = the initial token amounts of the window's start
 *                       position held unchanged (ledger.holdTokens). bp are of the initial NAV.
 *   excessVsUnmanaged = NAV_end − UnmanagedNAV_end (the D1 ±5% start position, never touched).
 *   fees              = lifetime fees earned, valued at the final mark price (collected HBAR fees are
 *                       revalued at the mark price: an estimate, same convention as the ledger).
 *   costs             = cumulative transition costs paid (gas, mint fees, approvals, swap fee + impact).
 *   impermanentLoss   = excessVsHold − fees + costs. APPROXIMATE: the price-path (divergence / LVR)
 *                       component of the deployed inventory vs holding the initial tokens, after
 *                       removing fees and costs. ≤ 0 for a single never-touched range; for a managed
 *                       book it also absorbs the token-mix effect of each switch (and the fee
 *                       revaluation error above). Hold has 0 by construction.
 *   turnover          = Σ over switches of (USD value withdrawn from positions + USD value deployed into
 *                       the new position) at the switch price; the initial mint of a static baseline counts.
 *   switches          = number of applied switches / re-centres / mints.
 *   timeInRange       = share of marks with an ACTIVE V2 range (or a V1 position); marks without any
 *                       position count as not in range. inRangeWhenDeployed excludes those marks.
 *   maxDrawdown       = largest peak-to-trough fall of NAV (USD and % of the peak); the excess drawdown
 *                       is the same on the excess-vs-hold series (USD).
 *   daily excess      = Δ(NAV − HoldNAV) over each UTC day (day boundaries at 00:00 UTC; a partial first
 *                       or last day is kept as its own day). CVaR5 = mean of the worst ⌈5%·n⌉ days.
 *   tune objective    = mean(daily excess) − 0.5 · max(0, −CVaR5(daily excess)) — the engine's own
 *                       risk-adjusted score (mean − λ·max(0, −CVaR5)) at daily resolution, λ = 0.5.
 */
import { calibrationReport, type CalibrationReport, type DecisionGrade } from '../grading/grade.ts';

export const DAY_SEC = 86_400;
export const CVAR_ALPHA = 0.05;
export const TUNE_OBJECTIVE_LAMBDA = 0.5;

export interface NavPoint {
  ts: number;
  /** Pool-9 S (USD per HBAR) at the mark. */
  S: number;
  navUsd: number;
  holdNavUsd: number;
  /** Lifetime fees earned (USD at S). */
  feesUsd: number;
  /** Cumulative transition costs paid. */
  costsUsd: number;
  /** Range active at S (true for a V1-only book); null when no position is held. */
  inRange: boolean | null;
  /** Cumulative switches / re-centres / mints. */
  switches: number;
  /** Cumulative turnover (USD). */
  turnoverUsd: number;
}

export interface DailyExcess {
  /** Start of the day segment (00:00 UTC, or the series start). */
  dayStart: number;
  dayEnd: number;
  excessUsd: number;
}

export interface DistributionStats {
  n: number;
  mean: number;
  std: number;
  cvar5: number;
  min: number;
  max: number;
  positiveShare: number;
}

export interface StrategyMetrics {
  initialNavUsd: number;
  finalNavUsd: number;
  finalHoldNavUsd: number;
  excessVsHoldUsd: number;
  excessVsHoldBps: number;
  excessVsUnmanagedUsd: number | null;
  excessVsUnmanagedBps: number | null;
  feesUsd: number;
  costsUsd: number;
  impermanentLossUsd: number;
  turnoverUsd: number;
  switches: number;
  timeInRangeShare: number;
  inRangeWhenDeployedShare: number | null;
  deployedShare: number;
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  maxExcessDrawdownUsd: number;
  days: number;
  dailyExcessMeanUsd: number;
  dailyExcessStdUsd: number;
  dailyExcessCvar5Usd: number;
  dailyExcessMeanBps: number;
  dailyExcessCvar5Bps: number;
  dailyPositiveShare: number;
  worstDayUsd: number;
  bestDayUsd: number;
  objectiveUsdPerDay: number;
}

// ---------------------------------------------------------------------------------------------
// Primitive statistics
// ---------------------------------------------------------------------------------------------

export function mean(xs: readonly number[]): number {
  if (xs.length === 0) return Number.NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Sample standard deviation (n − 1); 0 for a single value, NaN for none. */
export function std(xs: readonly number[]): number {
  if (xs.length === 0) return Number.NaN;
  if (xs.length === 1) return 0;
  const m = mean(xs);
  let v = 0;
  for (const x of xs) v += (x - m) ** 2;
  return Math.sqrt(v / (xs.length - 1));
}

/** CVaR (expected shortfall) at `alpha`: mean of the worst ⌈alpha·n⌉ values (at least one). NaN if empty. */
export function cvar(xs: readonly number[], alpha = CVAR_ALPHA): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.max(1, Math.ceil(alpha * s.length));
  return mean(s.slice(0, k));
}

export function distribution(xs: readonly number[]): DistributionStats {
  return {
    n: xs.length,
    mean: mean(xs),
    std: std(xs),
    cvar5: cvar(xs),
    min: xs.length ? Math.min(...xs) : Number.NaN,
    max: xs.length ? Math.max(...xs) : Number.NaN,
    positiveShare: xs.length ? xs.filter((x) => x > 0).length / xs.length : Number.NaN,
  };
}

/** Largest peak-to-trough fall of a series: absolute (same units) and relative to the running peak. */
export function maxDrawdown(xs: readonly number[]): { abs: number; rel: number } {
  let peak = Number.NEGATIVE_INFINITY;
  let abs = 0;
  let rel = 0;
  for (const x of xs) {
    if (!Number.isFinite(x)) continue;
    if (x > peak) peak = x;
    const dd = peak - x;
    if (dd > abs) abs = dd;
    if (peak > 0 && dd / peak > rel) rel = dd / peak;
  }
  return { abs, rel };
}

/** The tuning objective: mean − λ·max(0, −CVaR5) of the daily excess (USD/day). */
export function tuneObjective(dailyExcessUsd: readonly number[], lambda = TUNE_OBJECTIVE_LAMBDA): number {
  if (dailyExcessUsd.length === 0) return Number.NaN;
  return mean(dailyExcessUsd) - lambda * Math.max(0, -cvar(dailyExcessUsd));
}

// ---------------------------------------------------------------------------------------------
// Series helpers
// ---------------------------------------------------------------------------------------------

function sortedPoints(points: readonly NavPoint[]): NavPoint[] {
  const out = [...points].sort((a, b) => a.ts - b.ts);
  if (out.length === 0) throw new Error('metrics: empty NAV series');
  return out;
}

/** Index of the last point with ts ≤ t (−1 if none). Points ascending. */
function lastAtOrBefore(points: readonly NavPoint[], t: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((points[mid] as NavPoint).ts <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Daily Δ(NAV − HoldNAV): segment boundaries are the series start, every 00:00 UTC strictly inside the
 * series, and the series end; each segment's excess is taken from the last mark at or before its ends.
 */
export function dailyExcess(points: readonly NavPoint[]): DailyExcess[] {
  const p = sortedPoints(points);
  const first = (p[0] as NavPoint).ts;
  const last = (p[p.length - 1] as NavPoint).ts;
  const bounds = [first];
  for (let d = Math.floor(first / DAY_SEC) * DAY_SEC + DAY_SEC; d < last; d += DAY_SEC) bounds.push(d);
  if (last > first) bounds.push(last);
  const ex = (t: number): number => {
    const i = Math.max(0, lastAtOrBefore(p, t));
    const q = p[i] as NavPoint;
    return q.navUsd - q.holdNavUsd;
  };
  // The very first point (not the last one sharing its timestamp) opens the first day, so costs paid by
  // an action at the series start (a pre-action point followed by the post-action mark) are counted.
  const ex0 = (p[0] as NavPoint).navUsd - (p[0] as NavPoint).holdNavUsd;
  const out: DailyExcess[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i] as number;
    const b = bounds[i + 1] as number;
    out.push({ dayStart: a, dayEnd: b, excessUsd: ex(b) - (i === 0 ? ex0 : ex(a)) });
  }
  return out;
}

export interface MetricsOptions {
  /** Unmanaged-benchmark NAV by timestamp (aligned with the points) for excessVsUnmanaged. */
  unmanagedNavAt?: (ts: number) => number | undefined;
  /** Initial NAV for bp conversion (default: the first point's NAV). */
  initialNavUsd?: number;
}

export function computeMetrics(points: readonly NavPoint[], opts: MetricsOptions = {}): StrategyMetrics {
  const p = sortedPoints(points);
  const first = p[0] as NavPoint;
  const last = p[p.length - 1] as NavPoint;
  const init = opts.initialNavUsd ?? first.navUsd;
  const bps = (usd: number) => (init > 0 ? (usd / init) * 1e4 : Number.NaN);
  const excess = last.navUsd - last.holdNavUsd;
  const unmEnd = opts.unmanagedNavAt?.(last.ts);
  const vsUnm = unmEnd === undefined ? null : last.navUsd - unmEnd;
  const days = dailyExcess(p).map((d) => d.excessUsd);
  const dist = distribution(days);
  const deployed = p.filter((x) => x.inRange !== null);
  const dd = maxDrawdown(p.map((x) => x.navUsd));
  const ddEx = maxDrawdown(p.map((x) => x.navUsd - x.holdNavUsd));
  return {
    initialNavUsd: init,
    finalNavUsd: last.navUsd,
    finalHoldNavUsd: last.holdNavUsd,
    excessVsHoldUsd: excess,
    excessVsHoldBps: bps(excess),
    excessVsUnmanagedUsd: vsUnm,
    excessVsUnmanagedBps: vsUnm === null ? null : bps(vsUnm),
    feesUsd: last.feesUsd,
    costsUsd: last.costsUsd,
    impermanentLossUsd: excess - last.feesUsd + last.costsUsd,
    turnoverUsd: last.turnoverUsd,
    switches: last.switches,
    timeInRangeShare: p.filter((x) => x.inRange === true).length / p.length,
    inRangeWhenDeployedShare: deployed.length ? deployed.filter((x) => x.inRange === true).length / deployed.length : null,
    deployedShare: deployed.length / p.length,
    maxDrawdownUsd: dd.abs,
    maxDrawdownPct: dd.rel,
    maxExcessDrawdownUsd: ddEx.abs,
    days: dist.n,
    dailyExcessMeanUsd: dist.mean,
    dailyExcessStdUsd: dist.std,
    dailyExcessCvar5Usd: dist.cvar5,
    dailyExcessMeanBps: bps(dist.mean),
    dailyExcessCvar5Bps: bps(dist.cvar5),
    dailyPositiveShare: dist.positiveShare,
    worstDayUsd: dist.min,
    bestDayUsd: dist.max,
    objectiveUsdPerDay: tuneObjective(days),
  };
}

// ---------------------------------------------------------------------------------------------
// Calibration (decision grades)
// ---------------------------------------------------------------------------------------------

/** One graded decision's fee forecast vs realization (chosen candidate). */
export interface FeePair {
  forecastUsd: number;
  realizedUsd: number;
}

export interface ReplayCalibration extends CalibrationReport {
  /** Σ realized / Σ forecast fees of the chosen candidate over decisions with a positive fee forecast. */
  feesRealizedOverForecast: number;
  nFeePairs: number;
  forecastFeesUsd: number;
  realizedFeesUsd: number;
  /**
   * The same report restricted to decisions whose chosen candidate had a non-degenerate forecast
   * (p95 − p05 > $0.01): an all-idle book's HOLD forecasts exactly 0 vs its own tokens and is trivially
   * "inside the band", which would flatter the band coverage.
   */
  nonTrivial: Pick<CalibrationReport, 'n' | 'meanRegret' | 'medianRegret' | 'pctWithinForecast90' | 'nWithForecast' | 'meanChosenRel' | 'meanHoldRel'> | null;
}

export function feeRatio(pairs: readonly FeePair[]): { ratio: number; n: number; forecastUsd: number; realizedUsd: number } {
  const ok = pairs.filter((x) => Number.isFinite(x.forecastUsd) && Number.isFinite(x.realizedUsd) && x.forecastUsd > 0);
  const f = ok.reduce((a, x) => a + x.forecastUsd, 0);
  const r = ok.reduce((a, x) => a + x.realizedUsd, 0);
  return { ratio: f > 0 ? r / f : Number.NaN, n: ok.length, forecastUsd: f, realizedUsd: r };
}

export function replayCalibration(grades: readonly DecisionGrade[], fees: readonly FeePair[], nonTrivial?: readonly DecisionGrade[]): ReplayCalibration {
  const norm = (gs: readonly DecisionGrade[]) => gs.map((g) => ({ ...g, forecastPercentile: Number.isFinite(g.forecastPercentile) ? g.forecastPercentile : Number.NaN }));
  const base = calibrationReport(norm(grades));
  const fr = feeRatio(fees);
  let nt: ReplayCalibration['nonTrivial'] = null;
  if (nonTrivial && nonTrivial.length) {
    const c = calibrationReport(norm(nonTrivial));
    nt = { n: c.n, meanRegret: c.meanRegret, medianRegret: c.medianRegret, pctWithinForecast90: c.pctWithinForecast90, nWithForecast: c.nWithForecast, meanChosenRel: c.meanChosenRel, meanHoldRel: c.meanHoldRel };
  }
  return { ...base, feesRealizedOverForecast: fr.ratio, nFeePairs: fr.n, forecastFeesUsd: fr.forecastUsd, realizedFeesUsd: fr.realizedUsd, nonTrivial: nt };
}

/** JSON-safe copy: non-finite numbers → null (JSON.stringify would write null anyway; this keeps types honest). */
export function finiteOrNull<T>(x: T): T {
  return JSON.parse(JSON.stringify(x, (_k, v: unknown) => (typeof v === 'number' && !Number.isFinite(v) ? null : v))) as T;
}
