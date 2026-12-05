/**
 * Price/volume path generation (research/04 §3.3–3.4).
 *
 * A. Filtered historical simulation (default): demean the 5-minute log returns, rescale them so their
 *    standard deviation equals `sigmaPerStep`, and draw circular blocks of `blockLen` consecutive
 *    (return, volume, v1 volume) triples, so the |r|–volume coupling and short-range autocorrelation survive.
 *    The volumes are rescaled by the SAME factor s = sigmaPerStep / σ_sample as the returns ("filtered"
 *    volumes, volume ∝ σ): rescaling only the returns would pair, e.g., the volumes of a sell-off still in
 *    the 7-day sample with the calmer moves of the current σ target (s < 1), and overstate fees relative to
 *    the price risk exactly when the engine is most tempted to deploy. On TUNE the realized next-24 h volume
 *    was 0.70× the 7-day mean in the lowest s quintile (s < 0.9) and 0.96× after the rescale
 *    (scripts/diag-vol-calib.ts). Set `scaleVolumes: false` for the old behaviour.
 *    A constant log drift is added so that S is a martingale under the bootstrap measure
 *    (E[exp(block sum)] = 1 per block), matching the zero-drift GBM baseline.
 * B. Zero-drift GBM in S (log step −σ²/2 + σZ, antithetic pairs): fallback when fewer than
 *    4·blockLen returns are available, and for tests / cross-checks.
 *
 * Layout: S[p*(steps+1) + t] for t = 0..steps (S[.,0] = S0); vol[p*steps + t] and v1vol[p*steps + t] are the
 * USD volumes traded during step t (between S[t] and S[t+1]).
 *
 * Note on σ: the bootstrap keeps within-block autocorrelation, so its horizon variance is
 * steps·sigmaPerStep²·VR_block. To hit a 24-h target, use sigmaPerStepForTarget().
 */
import type { Rng } from './prng.ts';

export interface PathInput {
  S0: number;
  returns5m: readonly number[];
  volumes5mUsd: readonly number[];
  v1Volumes5mUsd: readonly number[];
  sigmaPerStep: number;
  steps: number;
  paths: number;
  blockLen: number;
  rng: Rng;
  /** Add the drift that makes S a martingale (default true). */
  martingale?: boolean;
  /** FHS: rescale the bootstrapped volumes by sigmaPerStep / σ_sample like the returns (default true). */
  scaleVolumes?: boolean;
}

export interface PathSet {
  S: Float64Array; // paths × (steps+1)
  vol: Float64Array; // paths × steps (pool-9 USD volume per step)
  v1vol: Float64Array; // paths × steps (V1 pool USD volume per step)
  steps: number;
  paths: number;
  method: 'fhs' | 'gbm';
  /** Constant log drift added per step (FHS) or −σ²/2 (GBM). */
  driftPerStep: number;
  /** Factor applied to the bootstrapped volumes (FHS: sigmaPerStep / σ_sample, or 1; GBM: 1). */
  volumeScale?: number;
}

function assertInt(v: number, name: string, min: number): void {
  if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}, got ${v}`);
}

function cleanVolume(v: number | undefined): number | null {
  return v !== undefined && Number.isFinite(v) && v >= 0 ? v : null;
}

function meanVolume(arr: readonly number[]): number {
  let s = 0;
  let k = 0;
  for (const v of arr) {
    const c = cleanVolume(v);
    if (c !== null) {
      s += c;
      k++;
    }
  }
  return k > 0 ? s / k : 0;
}

/**
 * Volume series aligned with the returns by their newest element (both are oldest → newest).
 * Missing / invalid entries are replaced by the series mean.
 */
function alignVolumes(vols: readonly number[], keepIdx: readonly number[], nReturns: number): Float64Array {
  const out = new Float64Array(keepIdx.length);
  const mean = meanVolume(vols);
  const offset = vols.length - nReturns;
  for (let k = 0; k < keepIdx.length; k++) {
    const j = (keepIdx[k] as number) + offset;
    const c = j >= 0 && j < vols.length ? cleanVolume(vols[j]) : null;
    out[k] = c ?? mean;
  }
  return out;
}

/** Zero-drift GBM in S: log step −σ²/2 + σZ, antithetic pairs (path 2k uses Z, 2k+1 uses −Z). */
export function gbmPaths(S0: number, sigmaPerStep: number, steps: number, paths: number, rng: Rng): Float64Array {
  if (!(S0 > 0)) throw new Error(`S0 must be > 0, got ${S0}`);
  if (!(sigmaPerStep >= 0) || !Number.isFinite(sigmaPerStep)) throw new Error(`sigmaPerStep must be >= 0, got ${sigmaPerStep}`);
  assertInt(steps, 'steps', 1);
  assertInt(paths, 'paths', 1);
  const W = steps + 1;
  const S = new Float64Array(paths * W);
  const drift = -0.5 * sigmaPerStep * sigmaPerStep;
  for (let p = 0; p < paths; p += 2) {
    const hasTwin = p + 1 < paths;
    const a = p * W;
    const b = (p + 1) * W;
    S[a] = S0;
    if (hasTwin) S[b] = S0;
    let la = 0;
    let lb = 0;
    for (let t = 0; t < steps; t++) {
      const z = sigmaPerStep * rng.normal();
      la += drift + z;
      S[a + t + 1] = S0 * Math.exp(la);
      if (hasTwin) {
        lb += drift - z;
        S[b + t + 1] = S0 * Math.exp(lb);
      }
    }
  }
  return S;
}

/** Finite returns (and their original indices), demeaned. */
function demeanedFinite(returns: readonly number[]): { r: Float64Array; idx: number[]; sd: number } {
  const idx: number[] = [];
  for (let i = 0; i < returns.length; i++) if (Number.isFinite(returns[i])) idx.push(i);
  const n = idx.length;
  const r = new Float64Array(n);
  let mu = 0;
  for (let k = 0; k < n; k++) mu += returns[idx[k] as number] as number;
  mu = n > 0 ? mu / n : 0;
  let v = 0;
  for (let k = 0; k < n; k++) {
    const d = (returns[idx[k] as number] as number) - mu;
    r[k] = d;
    v += d * d;
  }
  const sd = n > 0 ? Math.sqrt(v / n) : 0; // population std: rescaled sample has std exactly = target
  return { r, idx, sd };
}

/** Circular block sums of length blockLen starting at every index. */
function circularBlockSums(r: Float64Array, blockLen: number): Float64Array {
  const n = r.length;
  const out = new Float64Array(n);
  let s = 0;
  for (let j = 0; j < blockLen; j++) s += r[j % n] as number;
  for (let i = 0; i < n; i++) {
    out[i] = s;
    s += (r[(i + blockLen) % n] as number) - (r[i] as number);
  }
  return out;
}

/**
 * Variance ratio of circular block sums: Var(block sum) / (blockLen · Var(step)), computed on demeaned
 * returns. This is the factor by which the bootstrap's horizon variance exceeds steps·σ_step².
 * Returns 1 when the bootstrap would fall back to GBM.
 */
export function circularBlockVR(returns: readonly number[], blockLen: number): number {
  assertInt(blockLen, 'blockLen', 1);
  const { r, sd } = demeanedFinite(returns);
  if (r.length < blockLen * 4 || !(sd > 0)) return 1;
  const sums = circularBlockSums(r, blockLen);
  let v = 0;
  for (const s of sums) v += s * s; // circular block sums of demeaned data have mean exactly 0
  v /= sums.length;
  return v / (blockLen * sd * sd);
}

/** sigmaPerStep such that the bootstrap's (or GBM fallback's) σ over `stepsPerDay` steps equals sigma24h. */
export function sigmaPerStepForTarget(sigma24h: number, returns5m: readonly number[], blockLen: number, stepsPerDay = 288): number {
  const vr = circularBlockVR(returns5m, blockLen);
  return sigma24h / Math.sqrt(stepsPerDay * vr);
}

export function generatePaths(input: PathInput): PathSet {
  const { S0, sigmaPerStep, steps, paths, blockLen, rng } = input;
  const martingale = input.martingale ?? true;
  if (!(S0 > 0)) throw new Error(`S0 must be > 0, got ${S0}`);
  if (!(sigmaPerStep >= 0) || !Number.isFinite(sigmaPerStep)) throw new Error(`sigmaPerStep must be >= 0, got ${sigmaPerStep}`);
  assertInt(steps, 'steps', 1);
  assertInt(paths, 'paths', 1);
  assertInt(blockLen, 'blockLen', 1);

  const { r: dm, idx, sd } = demeanedFinite(input.returns5m);
  const n = dm.length;

  if (n < blockLen * 4 || !(sd > 0)) {
    const S = gbmPaths(S0, sigmaPerStep, steps, paths, rng);
    const vol = new Float64Array(paths * steps).fill(meanVolume(input.volumes5mUsd));
    const v1vol = new Float64Array(paths * steps).fill(meanVolume(input.v1Volumes5mUsd));
    return { S, vol, v1vol, steps, paths, method: 'gbm', driftPerStep: -0.5 * sigmaPerStep * sigmaPerStep, volumeScale: 1 };
  }

  const scale = sigmaPerStep / sd;
  // Filtered volumes (see the module doc). A zero σ target keeps the volumes unscaled.
  const volScale = (input.scaleVolumes ?? true) && scale > 0 ? scale : 1;
  const r = new Float64Array(n);
  for (let k = 0; k < n; k++) r[k] = (dm[k] as number) * scale;

  let drift = 0;
  if (martingale && sigmaPerStep > 0) {
    // Per-step drift d with E[exp(B + blockLen·d)] = 1 for a uniformly drawn circular block B.
    const sums = circularBlockSums(r, blockLen);
    let m = 0;
    for (const s of sums) m += Math.exp(s);
    m /= n;
    drift = -Math.log(m) / blockLen;
  }

  const volA = alignVolumes(input.volumes5mUsd, idx, input.returns5m.length);
  const v1A = alignVolumes(input.v1Volumes5mUsd, idx, input.returns5m.length);

  const W = steps + 1;
  const S = new Float64Array(paths * W);
  const vol = new Float64Array(paths * steps);
  const v1vol = new Float64Array(paths * steps);
  for (let p = 0; p < paths; p++) {
    const base = p * W;
    const vb = p * steps;
    S[base] = S0;
    let logS = 0;
    let t = 0;
    while (t < steps) {
      let j = rng.int(n);
      for (let k = 0; k < blockLen && t < steps; k++, t++) {
        logS += (r[j] as number) + drift;
        S[base + t + 1] = S0 * Math.exp(logS);
        vol[vb + t] = (volA[j] as number) * volScale;
        v1vol[vb + t] = (v1A[j] as number) * volScale;
        j = j + 1 === n ? 0 : j + 1;
      }
    }
  }
  return { S, vol, v1vol, steps, paths, method: 'fhs', driftPerStep: drift, volumeScale: volScale };
}
