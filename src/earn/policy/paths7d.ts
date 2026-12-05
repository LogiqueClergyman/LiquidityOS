/**
 * Multi-day joint paths of (S, R, pool volumes) for the 7-day policy simulator — research 16 §1.3, model F:
 *   1. history: the trailing ≤ 30 days of aligned 5-minute rows (≥ 14 days; 7-day fallback with a note; < 1 day throws);
 *   2. demean each return series; scale k_X = σ̂_X,hour / sd_hour(history), σ̂ = EWMA (half-life 3 d) of hourly r²,
 *      sd_hour from non-overlapping 12-row sums of the same history; volumes scaled by their price series' k
 *      (pools 9 / 160 by k_S, pools 2 / 156 by k_R) — "filtered volumes";
 *   3. stationary bootstrap (Politis–Romano), mean block 288 steps, the same row draws for S, R and every volume;
 *   4. martingale drift per series via the circular block-exp correction (no price bets);
 *   5. jump overlay on log R (λ = 1/90 per day, ±0.16, sign 50/50), compensated in the drift;
 *   6. scenario multipliers rVolMult / sVolMult on k_R / k_S (volumes keep the unmultiplied k).
 * Seeded xoshiro128** (src/engine/prng.ts), fixed loop order → deterministic for a seed.
 */
import type { PolicyHistory, PolicyScenario } from '../../agentic/contract.ts';
import { ewmaVar, hourlyFrom5m } from '../../agentic/analysis/vol-forecasts.ts';
import type { PoolKey } from '../contract.ts';
import { makeRng } from '../../engine/prng.ts';

export const STEP_SEC = 300;
export const STEPS_PER_DAY = 288;
export const POOL_KEYS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
export const DEFAULT_PATH_PARAMS = Object.freeze({
  maxHistoryDays: 30,
  minHistoryDays: 14,
  meanBlockSteps: 288,
  sigmaHalfLifeH: 72,
  jumpPerDay: 1 / 90,
  jumpLogSize: 0.16,
});

export interface Paths7dOptions {
  S0: number;
  R0: number;
  horizonSteps: number;
  paths: number;
  seedHex: string;
  scenario?: Pick<PolicyScenario, 'rVolMult' | 'sVolMult'>;
  meanBlockSteps?: number;
  jumpPerDay?: number;
  jumpLogSize?: number;
}

export interface PathModelMeta {
  historyDays: number;
  rows: number;
  meanBlockH: number;
  kS: number;
  kR: number;
  /** σ forecasts (24 h, %) after scenario multipliers, jumps excluded. */
  sigmaS24h: number;
  sigmaR24h: number;
  driftS: number;
  driftR: number;
  jumpPerWeek: number;
  jumpLogSize: number;
}

export interface Paths7d {
  N: number;
  T: number;
  /** N × (T+1) price paths (S = USD per HBAR, R = HBAR per SAUCE). */
  S: Float64Array;
  R: Float64Array;
  /** N × T bootstrap row of each step: the step's volume of pool k is volRows[k][idx]. */
  idx: Int32Array;
  /** Scaled ("filtered") 5-minute USD volumes per history row. */
  volRows: Record<PoolKey, Float64Array>;
  meta: PathModelMeta;
  notes: string[];
}

/** Trailing ≤ maxDays of the aligned history rows (finite values; NaN → 0). */
export function historyRows(h: PolicyHistory, maxDays: number = DEFAULT_PATH_PARAMS.maxHistoryDays): { rS: Float64Array; rR: Float64Array; vol: Record<PoolKey, Float64Array>; n: number } {
  const total = Math.min(h.sRet.length, h.rRet.length);
  const n = Math.min(total, Math.round(maxDays * STEPS_PER_DAY));
  const off = total - n;
  const fin = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? x : 0);
  const rS = new Float64Array(n);
  const rR = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rS[i] = fin(h.sRet[off + i]);
    rR[i] = fin(h.rRet[off + i]);
  }
  const vol = {} as Record<PoolKey, Float64Array>;
  for (const k of POOL_KEYS) {
    const src = h.vol[k] ?? [];
    const vOff = src.length - n;
    const a = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const x = fin(src[vOff + i]);
      a[i] = x > 0 ? x : 0;
    }
    vol[k] = a;
  }
  return { rS, rR, vol, n };
}

/** Martingale drift d with mean_i exp(B_i + b·d) = 1 over circular b-blocks B_i of r. */
export function martingaleDrift(r: Float64Array, b: number): number {
  const n = r.length;
  if (n === 0) return 0;
  let s = 0;
  for (let j = 0; j < b; j++) s += r[j % n] as number;
  let m = 0;
  for (let i = 0; i < n; i++) {
    m += Math.exp(s);
    s += (r[(i + b) % n] as number) - (r[i] as number);
  }
  return -Math.log(m / n) / b;
}

/** Population sd of non-overlapping 12-row sums (aligned at the newest row). */
function sdHour(r: Float64Array): number {
  const h = hourlyFrom5m(r);
  if (h.length < 2) return 0;
  let m = 0;
  for (const x of h) m += x;
  m /= h.length;
  let v = 0;
  for (const x of h) v += (x - m) * (x - m);
  return Math.sqrt(v / h.length);
}

/** σ̂_hour (EWMA half-life 72 h of hourly r²) and the history scale k = σ̂ / sd_hour (1 when undefined). */
export function sigmaScale(demeaned: Float64Array, hourly: number[]): { sigmaHour: number; k: number } {
  const hr = hourly.length >= 2 ? hourly : hourlyFrom5m(demeaned);
  const v = ewmaVar(hr, DEFAULT_PATH_PARAMS.sigmaHalfLifeH);
  const sigmaHour = Number.isFinite(v) && v > 0 ? Math.sqrt(v) : 0;
  const sd = sdHour(demeaned);
  const k = sd > 0 && sigmaHour > 0 ? sigmaHour / sd : 1;
  return { sigmaHour: sigmaHour > 0 ? sigmaHour : sd, k };
}

/** Joint FHS paths (research 16 model F). Throws with < 1 day of history. */
export function makePaths7d(h: PolicyHistory, o: Paths7dOptions): Paths7d {
  if (!(o.S0 > 0) || !(o.R0 > 0)) throw new Error(`makePaths7d: S0/R0 must be > 0 (got ${o.S0} / ${o.R0})`);
  const T = o.horizonSteps;
  const N = o.paths;
  if (!Number.isInteger(T) || T < 1) throw new Error(`makePaths7d: horizonSteps must be a positive integer (got ${T})`);
  if (!Number.isInteger(N) || N < 1) throw new Error(`makePaths7d: paths must be a positive integer (got ${N})`);
  const { rS: rawS, rR: rawR, vol, n } = historyRows(h);
  if (n < STEPS_PER_DAY) throw new Error(`makePaths7d: need ≥ 1 day of 5-minute history (got ${n} rows)`);
  const notes: string[] = [];
  const historyDays = n / STEPS_PER_DAY;
  if (historyDays < DEFAULT_PATH_PARAMS.minHistoryDays) {
    notes.push(`history ${historyDays.toFixed(1)} d < ${DEFAULT_PATH_PARAMS.minHistoryDays} d: 7-day fallback, the tail is understated`);
  }
  let mS = 0;
  let mR = 0;
  for (let i = 0; i < n; i++) {
    mS += rawS[i] as number;
    mR += rawR[i] as number;
  }
  mS /= n;
  mR /= n;
  const dmS = new Float64Array(n);
  const dmR = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    dmS[i] = (rawS[i] as number) - mS;
    dmR[i] = (rawR[i] as number) - mR;
  }
  const sS = sigmaScale(dmS, h.hourlyS ?? []);
  const sR = sigmaScale(dmR, h.hourlyR ?? []);
  const sMult = Math.max(1, o.scenario?.sVolMult ?? 1);
  const rMult = Math.max(1, o.scenario?.rVolMult ?? 1);
  const kS = sS.k * sMult;
  const kR = sR.k * rMult;
  const rs = new Float64Array(n);
  const rr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rs[i] = (dmS[i] as number) * kS;
    rr[i] = (dmR[i] as number) * kR;
  }
  const volRows = {} as Record<PoolKey, Float64Array>;
  for (const k of POOL_KEYS) {
    const kv = k === 'v2:9' || k === 'v1:160' ? sS.k : sR.k;
    const src = vol[k];
    const a = new Float64Array(n);
    for (let i = 0; i < n; i++) a[i] = (src[i] as number) * kv;
    volRows[k] = a;
  }

  const meanBlock = Math.max(1, o.meanBlockSteps ?? DEFAULT_PATH_PARAMS.meanBlockSteps);
  const bD = Math.max(1, Math.round(meanBlock));
  const driftS = martingaleDrift(rs, bD);
  let driftR = martingaleDrift(rr, bD);
  const jumpPerDay = o.jumpPerDay ?? DEFAULT_PATH_PARAMS.jumpPerDay;
  const J = o.jumpLogSize ?? DEFAULT_PATH_PARAMS.jumpLogSize;
  const pJump = (jumpPerDay * STEP_SEC) / 86_400;
  if (pJump > 0) driftR -= pJump * (0.5 * (Math.exp(J) + Math.exp(-J)) - 1);

  const rng = makeRng(o.seedHex);
  const W = T + 1;
  const S = new Float64Array(N * W);
  const R = new Float64Array(N * W);
  const idx = new Int32Array(N * T);
  const pNew = 1 / meanBlock;
  const S0 = o.S0;
  const R0 = o.R0;
  for (let p = 0; p < N; p++) {
    const b = p * W;
    const bi = p * T;
    S[b] = S0;
    R[b] = R0;
    let ls = 0;
    let lr = 0;
    let j = rng.int(n);
    for (let t = 0; t < T; t++) {
      if (t > 0 && rng.uniform() < pNew) j = rng.int(n);
      ls += (rs[j] as number) + driftS;
      lr += (rr[j] as number) + driftR;
      if (pJump > 0 && rng.uniform() < pJump) lr += rng.uniform() < 0.5 ? J : -J;
      S[b + t + 1] = S0 * Math.exp(ls);
      R[b + t + 1] = R0 * Math.exp(lr);
      idx[bi + t] = j;
      j = j + 1 === n ? 0 : j + 1;
    }
  }
  return {
    N,
    T,
    S,
    R,
    idx,
    volRows,
    meta: {
      historyDays,
      rows: n,
      meanBlockH: (meanBlock * STEP_SEC) / 3600,
      kS,
      kR,
      sigmaS24h: sS.sigmaHour * sMult * Math.sqrt(24) * 100,
      sigmaR24h: sR.sigmaHour * rMult * Math.sqrt(24) * 100,
      driftS,
      driftR,
      jumpPerWeek: jumpPerDay * 7,
      jumpLogSize: J,
    },
    notes,
  };
}
