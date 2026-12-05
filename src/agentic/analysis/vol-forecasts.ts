/**
 * vol_forecasts (research/16 §3): σ forecasts of the pair returns S (TOKEN_A in TOKEN_B) and R (TOKEN_C in TOKEN_A)
 * from the frozen snapshot's hourly returns. Pure: no clock, no I/O.
 *
 *   EWMA     σ²_{t+1} = λσ²_t + (1 − λ)r_t² on hourly r², half-life 3 days (λ = 0.5^{1/72}); flat horizon variance.
 *   rv7d     mean hourly r² over the last 168 h; flat.
 *   GARCH    (S only) GARCH(1,1) Gaussian QMLE on demeaned hourly returns, variance targeting ω = v̂(1 − α − β),
 *            θ = (logit(p/0.9995), logit(α/p)), p = α + β (so α, β ≥ 0 and p ≤ 0.9995 by construction), Nelder–Mead
 *            multi-start; horizon variance Σ_{k=1..H} E[h_{t+k}] = H·v + (h_{t+1} − v)(1 − p^H)/(1 − p).
 *            Falls back to EWMA when the fit fails (too little data, non-finite likelihood, degenerate variance).
 *   blend    (S only) mean of the EWMA, rv7d and GARCH variance forecasts (research-recommended for S, 24 h and 7 d).
 *   VR(q)    variance ratio of overlapping q-hour sums of demeaned hourly returns (raw, unclipped); the VR-adjusted
 *            endpoint σ uses VR clipped to [1, 3]: σ_H = σ_rec·√(VR̂(H)).
 *   QLIKE    of the last 7 daily (24 h) forecasts vs the realized Σ hourly r², each forecast made only from the hourly
 *            returns before its origin (GARCH refitted per origin, warm-started).
 * Recommended: S → blend; R → EWMA 3 d (research/16 §3.4; GARCH on R is jumpy, not clustered).
 */
import type { SessionSnapshot } from '../contract.ts';
import { AnalysisArgError, fmt, fmtN } from './format.ts';

export { AnalysisArgError } from './format.ts';

export const EWMA_HALF_LIFE_H = 72;
export const RV_WINDOW_H = 168;
export const VR_CLIP: readonly [number, number] = [1, 3];
export const DISAGREEMENT_RATIO = 1.3;
export const GARCH_MIN_OBS = 240;
const PMAX = 0.9995;

// ───────────────────────────────────────── estimators (exported for reuse and tests) ─────────────────────────────────────────

/** EWMA variance of r[0..end) (newest weight 1, normalized weights), per observation. NaN when end = 0. */
export function ewmaVar(r: ArrayLike<number>, halfLife: number, end = r.length): number {
  const lam = 0.5 ** (1 / halfLife);
  let num = 0;
  let den = 0;
  let w = 1;
  for (let i = end - 1; i >= 0 && w > 1e-9; i--) {
    const x = r[i] as number;
    num += w * x * x;
    den += w;
    w *= lam;
  }
  return den > 0 ? num / den : NaN;
}

/** Mean r² over the last k observations before `end` (fewer when not available). NaN when none. */
export function meanSq(r: ArrayLike<number>, k: number, end = r.length): number {
  const a = Math.max(0, end - k);
  let s = 0;
  for (let i = a; i < end; i++) s += (r[i] as number) ** 2;
  return end > a ? s / (end - a) : NaN;
}

/** Raw (unclipped) variance ratio Var(overlapping q-sums)/(q·Var(1)) of demeaned returns; null when n < 2q or zero variance. */
export function varianceRatioRaw(r: ArrayLike<number>, q: number): number | null {
  const n = r.length;
  if (!Number.isInteger(q) || q < 1) throw new Error(`varianceRatioRaw: q must be a positive integer, got ${q}`);
  if (n < 2 * q) return null;
  if (q === 1) return 1;
  let mu = 0;
  for (let i = 0; i < n; i++) mu += r[i] as number;
  mu /= n;
  let v1 = 0;
  for (let i = 0; i < n; i++) v1 += ((r[i] as number) - mu) ** 2;
  v1 /= n;
  if (!(v1 > 0)) return null;
  let s = 0;
  for (let i = 0; i < q; i++) s += (r[i] as number) - mu;
  let vq = s * s;
  let m = 1;
  for (let i = q; i < n; i++) {
    s += (r[i] as number) - (r[i - q] as number);
    vq += s * s;
    m++;
  }
  return vq / m / (q * v1);
}

export interface GarchFit {
  omega: number;
  alpha: number;
  beta: number;
  /** Sample variance of the demeaned fit sample (variance target). */
  v: number;
  mean: number;
  nll: number;
  /** Reparametrized optimum (warm start for refits). */
  theta: [number, number];
}

const logistic = (x: number): number => 1 / (1 + Math.exp(-x));
const logit = (p: number): number => Math.log(p / (1 - p));
const clampTheta = (x: number): number => Math.max(-30, Math.min(30, x));

function garchNll(r: Float64Array, alpha: number, beta: number, v: number): number {
  const omega = v * (1 - alpha - beta);
  let h = v;
  let nll = 0;
  for (let t = 0; t < r.length; t++) {
    const x = r[t] as number;
    nll += Math.log(h) + (x * x) / h;
    h = omega + alpha * x * x + beta * h;
    if (!(h > 0)) return Infinity;
  }
  return 0.5 * nll;
}

/** Deterministic 2-D Nelder–Mead (reflection, expansion, inside/outside contraction, shrink). */
export function nelderMead2(f: (x: [number, number]) => number, x0: [number, number], step = 0.5, tol = 1e-9, maxIter = 600): { x: [number, number]; fx: number; iters: number } {
  let s: Array<{ x: [number, number]; f: number }> = [
    { x: [x0[0], x0[1]], f: f(x0) },
    { x: [x0[0] + step, x0[1]], f: f([x0[0] + step, x0[1]]) },
    { x: [x0[0], x0[1] + step], f: f([x0[0], x0[1] + step]) },
  ];
  let it = 0;
  for (; it < maxIter; it++) {
    s.sort((a, b) => a.f - b.f);
    const best = s[0]!;
    const mid = s[1]!;
    const worst = s[2]!;
    if (Math.abs(worst.f - best.f) <= tol * (Math.abs(best.f) + 1e-12)) break;
    const c0 = (best.x[0] + mid.x[0]) / 2;
    const c1 = (best.x[1] + mid.x[1]) / 2;
    const at = (t: number): [number, number] => [clampTheta(c0 + t * (worst.x[0] - c0)), clampTheta(c1 + t * (worst.x[1] - c1))];
    const xr = at(-1);
    const fr = f(xr);
    if (fr < best.f) {
      const xe = at(-2);
      const fe = f(xe);
      s[2] = fe < fr ? { x: xe, f: fe } : { x: xr, f: fr };
    } else if (fr < mid.f) {
      s[2] = { x: xr, f: fr };
    } else {
      const xc = fr < worst.f ? at(-0.5) : at(0.5);
      const fc = f(xc);
      if (fc < Math.min(fr, worst.f)) s[2] = { x: xc, f: fc };
      else {
        s = s.map((p, i) => {
          if (i === 0) return p;
          const x: [number, number] = [best.x[0] + 0.5 * (p.x[0] - best.x[0]), best.x[1] + 0.5 * (p.x[1] - best.x[1])];
          return { x, f: f(x) };
        });
      }
    }
  }
  s.sort((a, b) => a.f - b.f);
  return { x: s[0]!.x, fx: s[0]!.f, iters: it };
}

const DEFAULT_STARTS: ReadonlyArray<[number, number]> = [
  [0.8, 0.05],
  [0.8, 0.2],
  [0.95, 0.05],
  [0.95, 0.2],
  [0.99, 0.05],
  [0.99, 0.2],
];

/**
 * GARCH(1,1) QMLE with variance targeting on returns r[0..end). Multi-start over p ∈ {0.80, 0.95, 0.99} × α/p ∈
 * {0.05, 0.2} unless `warm` (one start from a previous θ). Returns null on failure (n < GARCH_MIN_OBS, zero
 * variance, non-finite likelihood or parameters).
 */
export function fitGarch(raw: ArrayLike<number>, opts: { end?: number; warm?: [number, number]; maxIter?: number } = {}): GarchFit | null {
  const n = opts.end ?? raw.length;
  if (n < GARCH_MIN_OBS) return null;
  let m = 0;
  for (let i = 0; i < n; i++) m += raw[i] as number;
  m /= n;
  const r = new Float64Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const x = (raw[i] as number) - m;
    r[i] = x;
    v += x * x;
  }
  v /= n;
  if (!(v > 0) || !Number.isFinite(v)) return null;
  const obj = (th: [number, number]): number => {
    const p = PMAX * logistic(th[0]);
    const alpha = p * logistic(th[1]);
    return garchNll(r, alpha, p - alpha, v);
  };
  const starts: Array<[number, number]> = opts.warm ? [opts.warm] : DEFAULT_STARTS.map(([p, a]) => [logit(p / PMAX), logit(a)]);
  let best: { x: [number, number]; fx: number } | null = null;
  for (const x0 of starts) {
    const res = nelderMead2(obj, x0, opts.warm ? 0.25 : 0.5, 1e-9, opts.maxIter ?? 600);
    if (Number.isFinite(res.fx) && (!best || res.fx < best.fx)) best = res;
  }
  if (!best) return null;
  const p = PMAX * logistic(best.x[0]);
  const alpha = p * logistic(best.x[1]);
  const beta = p - alpha;
  if (!(alpha >= 0) || !(beta >= 0) || !(p < 1) || !Number.isFinite(best.fx)) return null;
  return { omega: v * (1 - p), alpha, beta, v, mean: m, nll: best.fx, theta: [best.x[0], best.x[1]] };
}

/** Filtered one-step-ahead variance h_{end} after observing r[0..end) (h_0 = v, demeaned with the fit mean). */
export function garchFilter(fit: GarchFit, r: ArrayLike<number>, end = r.length): number {
  let h = fit.v;
  for (let i = 0; i < end; i++) {
    const x = (r[i] as number) - fit.mean;
    h = fit.omega + fit.alpha * x * x + fit.beta * h;
  }
  return h;
}

/** Σ_{k=1..H} E[h_{t+k}] given h1 = h_{t+1}. */
export function garchHorizonVar(fit: Pick<GarchFit, 'alpha' | 'beta' | 'v'>, h1: number, H: number): number {
  const p = fit.alpha + fit.beta;
  if (p >= 1) return H * h1;
  return H * fit.v + (h1 - fit.v) * ((1 - p ** H) / (1 - p));
}

/** QLIKE loss RV/f − ln(RV/f) − 1, with RV/f floored at 1e-3 (stale-price windows with ~0 realized variance). */
export function qlike(rv: number, f: number): number {
  const x = Math.max(rv / f, 1e-3);
  return x - Math.log(x) - 1;
}

/** Hourly log returns from 5-minute log returns: sums of 12-row blocks aligned at the newest row (a partial oldest block is dropped). */
export function hourlyFrom5m(ret5m: ArrayLike<number>): number[] {
  const n = Math.floor(ret5m.length / 12);
  const off = ret5m.length - n * 12;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < 12; j++) s += ret5m[off + i * 12 + j] as number;
    out[i] = s;
  }
  return out;
}

export type SeriesId = 'S' | 'R';

/** Hourly returns of a series from the snapshot (PolicyHistory.hourlyS/hourlyR; derived from the 5-minute rows when absent). */
export function hourlyReturnsOf(history: SessionSnapshot['history'], id: SeriesId): number[] {
  const h = id === 'S' ? history.hourlyS : history.hourlyR;
  if (h && h.length > 0) return finiteOrZero(h);
  return hourlyFrom5m(finiteOrZero(id === 'S' ? history.sRet : history.rRet));
}

/** Copy with non-finite entries replaced by 0 (defensive: a snapshot gap must not poison every estimator). */
export function finiteOrZero(a: readonly number[]): number[] {
  return a.map((x) => (Number.isFinite(x) ? x : 0));
}

/**
 * The RV-level σ used by quick_check / capacity / simulate_policy targets: EWMA (half-life 3 d) of hourly r²,
 * returned per DAY (σ_h·√24). NaN without data.
 */
export function sigmaRvDay(history: SessionSnapshot['history'], id: SeriesId): number {
  const r = hourlyReturnsOf(history, id);
  return Math.sqrt(ewmaVar(r, EWMA_HALF_LIFE_H) * 24);
}

// ───────────────────────────────────────── the tool ─────────────────────────────────────────

export interface VolForecastsInput {
  series: 'S' | 'R' | 'both';
}

export interface VolMethods {
  ewma: number | null;
  rv7d: number | null;
  garch?: number | null;
  blend?: number | null;
  rec: number | null;
}

export interface VolSeriesOut {
  /** Hourly returns used. */
  n1h: number;
  /** Share of zero returns at 5-minute and 1-hour sampling (stale-price diagnostic). */
  zero: { m5: number | null; h1: number | null };
  /** σ forecasts in % for the next 24 h and the next 7 days (flat RV level). */
  sig24: VolMethods;
  sig7d: VolMethods;
  /** VR-adjusted endpoint σ in % (recommended σ × √clip(VR̂, 1, 3)). */
  end: { h24: number | null; d7: number | null };
  vr: { h24: number | null; h168: number | null };
  garch?: { a: number | null; b: number | null; hlH: number | null; ok: boolean };
  /** max/min of the 24 h σ forecasts; flag when > 1.3. */
  dis: { x: number | null; flag: boolean };
  /** Mean QLIKE of the last 7 daily 24 h forecasts vs realized (lower = better), and the best method. */
  ql7: { ewma: number | null; rv7d: number | null; garch?: number | null; blend?: number | null; best: string | null; n: number } | null;
}

export interface VolForecastsOutput {
  ser: Partial<Record<SeriesId, VolSeriesOut>>;
  notes: string[];
}

export const VOL_NOTES = {
  units: 'sigma in % over the horizon (flat RV level); vr = raw variance ratio of hourly returns; ql7 = mean QLIKE of the last 7 daily forecasts (lower = better).',
  rec: 'rec: S = blend of EWMA-3d, rv7d, GARCH; R = EWMA-3d of hourly r^2.',
  endpoint: 'end = rec x sqrt(VR clipped to [1,3]): horizon move incl. momentum.',
  garchFallback: 'GARCH fit failed or too little data: EWMA used in its place.',
  disagree: 'Forecasts disagree by > 30%: sigma is uncertain.',
  shortHistory: 'Under 14 days of hourly returns: forecasts and VR are noisy.',
  timing: 'Levels only: no method forecasts the timing of variance well.',
} as const;

interface MethodVars {
  ewma: number;
  rv7d: number;
  garch: number | null; // null when not computed (R) — fallback handled by the caller
}

function methodVars(r: ArrayLike<number>, end: number, H: number, withGarch: boolean, warm: [number, number] | undefined): { v: MethodVars; fit: GarchFit | null } {
  const ewma = ewmaVar(r, EWMA_HALF_LIFE_H, end) * H;
  const rv7d = meanSq(r, RV_WINDOW_H, end) * H;
  let garch: number | null = null;
  let fit: GarchFit | null = null;
  if (withGarch) {
    fit = fitGarch(r, warm ? { end, warm, maxIter: 200 } : { end });
    if (fit) {
      const g = garchHorizonVar(fit, garchFilter(fit, r, end), H);
      garch = Number.isFinite(g) && g > 0 ? g : null;
    }
  }
  return { v: { ewma, rv7d, garch }, fit };
}

const pctSigma = (variance: number | null): number | null => (variance !== null && variance > 0 && Number.isFinite(variance) ? fmt(Math.sqrt(variance) * 100, 'sigma') : null);

function analyseSeries(id: SeriesId, snap: SessionSnapshot, notes: Set<string>): VolSeriesOut {
  const r = hourlyReturnsOf(snap.history, id);
  const r5 = id === 'S' ? snap.history.sRet : snap.history.rRet;
  const n = r.length;
  const withGarch = id === 'S';
  const zeroShare = (a: ArrayLike<number>): number | null => {
    if (a.length === 0) return null;
    let z = 0;
    for (let i = 0; i < a.length; i++) if ((a[i] as number) === 0) z++;
    return fmt(z / a.length, 'share');
  };
  if (n < 14 * 24) notes.add(VOL_NOTES.shortHistory);

  const v24 = methodVars(r, n, 24, withGarch, undefined);
  const fit = v24.fit;
  const v168 = { ewma: ewmaVar(r, EWMA_HALF_LIFE_H, n) * 168, rv7d: meanSq(r, RV_WINDOW_H, n) * 168, garch: fit ? garchHorizonVar(fit, garchFilter(fit, r, n), 168) : null };
  const garchOk = withGarch && v24.v.garch !== null;
  if (withGarch && !garchOk) notes.add(VOL_NOTES.garchFallback);
  const g24 = withGarch ? (v24.v.garch ?? v24.v.ewma) : null;
  const g168 = withGarch ? (garchOk && v168.garch !== null && v168.garch > 0 ? v168.garch : v168.ewma) : null;
  const blend24 = withGarch ? (v24.v.ewma + v24.v.rv7d + (g24 as number)) / 3 : null;
  const blend168 = withGarch ? (v168.ewma + v168.rv7d + (g168 as number)) / 3 : null;
  const rec24 = withGarch ? (blend24 as number) : v24.v.ewma;
  const rec168 = withGarch ? (blend168 as number) : v168.ewma;

  const vr24 = varianceRatioRaw(r, 24);
  const vr168 = varianceRatioRaw(r, 168);
  const clip = (x: number | null): number => Math.min(VR_CLIP[1], Math.max(VR_CLIP[0], x ?? 1));

  const sig24: VolMethods = { ewma: pctSigma(v24.v.ewma), rv7d: pctSigma(v24.v.rv7d), rec: pctSigma(rec24) };
  const sig7d: VolMethods = { ewma: pctSigma(v168.ewma), rv7d: pctSigma(v168.rv7d), rec: pctSigma(rec168) };
  if (withGarch) {
    sig24.garch = pctSigma(g24);
    sig24.blend = pctSigma(blend24);
    sig7d.garch = pctSigma(g168);
    sig7d.blend = pctSigma(blend168);
  }

  const cands = [v24.v.ewma, v24.v.rv7d, ...(withGarch ? [g24 as number] : [])].filter((x) => Number.isFinite(x) && x > 0).map(Math.sqrt);
  const disX = cands.length >= 2 ? Math.max(...cands) / Math.min(...cands) : null;
  const flag = disX !== null && disX > DISAGREEMENT_RATIO;
  if (flag) notes.add(VOL_NOTES.disagree);

  // recent forecast error: the last 7 daily origins, each forecast from data before its origin only
  let ql7: VolSeriesOut['ql7'] = null;
  const origins: number[] = [];
  for (let d = 7; d >= 1; d--) {
    const o = n - 24 * d;
    if (o >= 48) origins.push(o);
  }
  if (origins.length > 0) {
    const acc = { ewma: 0, rv7d: 0, garch: 0, blend: 0 };
    for (const o of origins) {
      const mv = methodVars(r, o, 24, withGarch, fit?.theta);
      let rv = 0;
      for (let i = o; i < o + 24; i++) rv += (r[i] as number) ** 2;
      acc.ewma += qlike(rv, mv.v.ewma);
      acc.rv7d += qlike(rv, mv.v.rv7d);
      if (withGarch) {
        const g = mv.v.garch ?? mv.v.ewma;
        acc.garch += qlike(rv, g);
        acc.blend += qlike(rv, (mv.v.ewma + mv.v.rv7d + g) / 3);
      }
    }
    const k = origins.length;
    const entries: Array<[string, number]> = [
      ['ewma', acc.ewma / k],
      ['rv7d', acc.rv7d / k],
      ...(withGarch ? ([['garch', acc.garch / k], ['blend', acc.blend / k]] as Array<[string, number]>) : []),
    ];
    const finite = entries.filter(([, x]) => Number.isFinite(x));
    const best = finite.length ? finite.reduce((a, b) => (b[1] < a[1] ? b : a))[0] : null;
    ql7 = { ewma: fmt(acc.ewma / k, 'ratio'), rv7d: fmt(acc.rv7d / k, 'ratio'), best, n: k };
    if (withGarch) {
      ql7.garch = fmt(acc.garch / k, 'ratio');
      ql7.blend = fmt(acc.blend / k, 'ratio');
    }
  }

  const out: VolSeriesOut = {
    n1h: n,
    zero: { m5: zeroShare(r5), h1: zeroShare(r) },
    sig24,
    sig7d,
    end: { h24: pctSigma(rec24 * clip(vr24)), d7: pctSigma(rec168 * clip(vr168)) },
    vr: { h24: fmtN(vr24, 'vr'), h168: fmtN(vr168, 'vr') },
    dis: { x: fmtN(disX, 'ratio'), flag },
    ql7,
  };
  if (withGarch) {
    const p = fit ? fit.alpha + fit.beta : NaN;
    out.garch = fit ? { a: fmt(fit.alpha, 'ratio'), b: fmt(fit.beta, 'ratio'), hlH: p > 0 && p < 1 ? fmt(Math.log(0.5) / Math.log(p), 'ratio') : null, ok: garchOk } : { a: null, b: null, hlH: null, ok: false };
  }
  return out;
}

/** vol_forecasts: σ24h / σ7d forecasts, VR(24 h / 168 h), disagreement flag and recent forecast error. Pure. */
export function volForecasts(snap: SessionSnapshot, input: VolForecastsInput): VolForecastsOutput {
  if (input.series !== 'S' && input.series !== 'R' && input.series !== 'both') throw new AnalysisArgError('series must be S, R or both');
  const notes = new Set<string>([VOL_NOTES.units, VOL_NOTES.rec, VOL_NOTES.endpoint]);
  const ser: Partial<Record<SeriesId, VolSeriesOut>> = {};
  for (const id of input.series === 'both' ? (['S', 'R'] as const) : [input.series]) ser[id] = analyseSeries(id, snap, notes);
  notes.add(VOL_NOTES.timing);
  return { ser, notes: [...notes] };
}
