/**
 * Volatility estimators (research/04 §3.1–3.2, §9.3).
 * - EWMA of squared 5-minute log returns (zero-mean, RiskMetrics style), half-life in steps.
 * - Variance ratio VR(q) = Var(q-step sums) / (q·Var(1-step)), bounded to [1, 2.5]. The AMM price
 *   moves in stair-steps (positive lag-1 autocorrelation), so 5-minute variance understates horizon variance.
 * - Hourly σ (demeaned sample std) as a regime anchor.
 * σ₂₄ₕ = mean of the available corrected estimates: EWMA₅ₘ·√VR and hourly·√24.
 */
import type { EngineParams, MarketInputs } from './contract.ts';

export const STEPS_PER_DAY = 288; // 5-minute steps per 24 h
export const HOURS_PER_DAY = 24;
export const VR_MIN = 1;
export const VR_MAX = 2.5;
/** Minimum samples for each estimator to be used. */
export const MIN_5M_RETURNS = 12; // 1 hour
export const MIN_HOURLY_RETURNS = 24; // 1 day

/** Per-step σ from an exponentially weighted mean of squared returns (newest weight 1, normalized weights). */
export function ewmaSigma(returns: readonly number[], halfLifeSteps: number): number {
  if (!(halfLifeSteps > 0) || !Number.isFinite(halfLifeSteps)) throw new Error(`halfLifeSteps must be > 0, got ${halfLifeSteps}`);
  if (returns.length === 0) throw new Error('ewmaSigma: no returns');
  const lambda = 0.5 ** (1 / halfLifeSteps);
  let num = 0;
  let den = 0;
  let w = 1;
  for (let i = returns.length - 1; i >= 0; i--) {
    const r = returns[i] as number;
    num += w * r * r;
    den += w;
    w *= lambda;
  }
  return Math.sqrt(num / den);
}

/**
 * Variance ratio of overlapping q-step sums to q × 1-step variance (both demeaned), bounded to [1, 2.5].
 * Returns 1 when there is too little data (< 2q returns) or zero variance.
 */
export function varianceRatio(returns: readonly number[], q = 12): number {
  const n = returns.length;
  if (!Number.isInteger(q) || q < 1) throw new Error(`q must be a positive integer, got ${q}`);
  if (q === 1 || n < 2 * q) return 1;
  let mu = 0;
  for (const r of returns) mu += r;
  mu /= n;
  let var1 = 0;
  for (const r of returns) var1 += (r - mu) * (r - mu);
  var1 /= n;
  if (!(var1 > 0)) return 1;
  // rolling q-sums
  let sum = 0;
  for (let i = 0; i < q; i++) sum += returns[i] as number;
  const qmu = q * mu;
  let varq = (sum - qmu) * (sum - qmu);
  const m = n - q + 1;
  for (let i = q; i < n; i++) {
    sum += (returns[i] as number) - (returns[i - q] as number);
    varq += (sum - qmu) * (sum - qmu);
  }
  varq /= m;
  const vr = varq / (q * var1);
  return Math.min(VR_MAX, Math.max(VR_MIN, vr));
}

/** Per-hour σ: demeaned sample standard deviation of hourly log returns. */
export function hourlySigma(hourlyReturns: readonly number[]): number {
  const n = hourlyReturns.length;
  if (n < 2) throw new Error('hourlySigma: need at least 2 returns');
  let mu = 0;
  for (const r of hourlyReturns) mu += r;
  mu /= n;
  let v = 0;
  for (const r of hourlyReturns) v += (r - mu) * (r - mu);
  return Math.sqrt(v / (n - 1));
}

export type SigmaSources = {
  /** Raw EWMA of 5-minute returns scaled to 24 h (no VR correction). */
  ewma5m?: number;
  /** Variance ratio VR(12) used for the correction. */
  vr?: number;
  /** ewma5m × √VR (corrected 24-h σ). */
  vrAdj?: number;
  /** Hourly σ × √24 (corrected 24-h σ). */
  hourly?: number;
};

/** Defined sources only, as `Evaluation.sigmaSources` expects. */
export function sigmaSourcesRecord(sources: SigmaSources): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(sources)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

export interface SigmaEstimate {
  sigma24h: number;
  sources: SigmaSources;
  confidence: 'high' | 'medium' | 'low';
  /** Relative disagreement max/min − 1 between corrected estimates (0 if only one). */
  disagreement: number;
  notes: string[];
}

/**
 * Blend of the available corrected σ₂₄ₕ estimates (mean). Confidence:
 * 'low' if < 1 day of 5-minute data or the corrected estimates disagree by > 30%;
 * 'medium' if they disagree by 15–30% or only one corrected estimate is available; else 'high'.
 */
export function estimateSigma24h(market: Pick<MarketInputs, 'returns5m' | 'hourlyReturns'>, params: Pick<EngineParams, 'ewmaHalfLifeSteps'>): SigmaEstimate {
  const r5 = market.returns5m.filter((r) => Number.isFinite(r));
  const rh = (market.hourlyReturns ?? []).filter((r) => Number.isFinite(r));
  const sources: SigmaSources = {};
  const corrected: number[] = [];
  const notes: string[] = [];

  if (r5.length >= MIN_5M_RETURNS) {
    const ewma5m = ewmaSigma(r5, params.ewmaHalfLifeSteps) * Math.sqrt(STEPS_PER_DAY);
    const vr = varianceRatio(r5, 12);
    const vrAdj = ewma5m * Math.sqrt(vr);
    sources.ewma5m = ewma5m;
    sources.vr = vr;
    sources.vrAdj = vrAdj;
    if (vrAdj > 0) corrected.push(vrAdj);
    else notes.push('5-minute returns have zero variance; EWMA estimate ignored');
  } else {
    notes.push(`only ${r5.length} 5-minute returns; EWMA estimate unavailable`);
  }

  if (rh.length >= MIN_HOURLY_RETURNS) {
    const hourly = hourlySigma(rh) * Math.sqrt(HOURS_PER_DAY);
    sources.hourly = hourly;
    if (hourly > 0) corrected.push(hourly);
    else notes.push('hourly returns have zero variance; hourly estimate ignored');
  } else {
    notes.push(`only ${rh.length} hourly returns; hourly estimate unavailable`);
  }

  if (corrected.length === 0) throw new Error('estimateSigma24h: insufficient data to estimate volatility');

  const sigma24h = corrected.reduce((a, b) => a + b, 0) / corrected.length;
  const disagreement = corrected.length >= 2 ? Math.max(...corrected) / Math.min(...corrected) - 1 : 0;

  let confidence: SigmaEstimate['confidence'];
  if (r5.length < STEPS_PER_DAY) {
    confidence = 'low';
    notes.push('less than 1 day of 5-minute data');
  } else if (disagreement > 0.3) {
    confidence = 'low';
    notes.push(`σ estimates disagree by ${(disagreement * 100).toFixed(1)}%`);
  } else if (disagreement >= 0.15) {
    confidence = 'medium';
    notes.push(`σ estimates disagree by ${(disagreement * 100).toFixed(1)}%`);
  } else if (corrected.length < 2) {
    confidence = 'medium';
    notes.push('single σ estimate (no cross-check)');
  } else {
    confidence = 'high';
  }
  return { sigma24h, sources, confidence, disagreement, notes };
}
