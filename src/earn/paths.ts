/**
 * EARNING MODE joint path generation (research/12 §6): ONE path set with common random numbers for
 * S (USD per HBAR, pool 9) and R (HBAR per SAUCE, pool 2) plus the four pool volumes.
 *
 * Filtered historical simulation, extended to aligned rows (src/engine/paths.ts):
 *   rows = 5-minute indices where BOTH the S and R returns are finite; each row carries
 *     (S ret, R ret, vol pool 9, vol V1 160, vol pool 2, vol V1 156);
 *   S and R returns are demeaned and rescaled per series to their per-step σ target
 *     (sigmaPerStepForTarget logic: σ₂₄ₕ / √(288·VR_block) on the series' own block variance ratio);
 *   circular blocks of `blockLen` consecutive rows are drawn (joint shape: S–R co-movement, |r|–volume coupling);
 *   volumes are rescaled with their return series like the base ("filtered" volumes): pool 9 + V1 160 with
 *     S's factor, pool 2 + V1 156 with R's factor. The volume factor uses the UNADJUSTED σ target
 *     (`volSigmaPerStep*`): a decision-step volatility multiplier (≥ 1) must not raise modeled fees;
 *   a constant log drift per series makes S and R martingales under the bootstrap measure.
 * GBM fallback (fewer than 4 blocks of aligned rows, or a zero-variance series): independent zero-drift GBM
 * for S and R (antithetic pairs), mean volumes.
 *
 * Layout: S/R[p*(steps+1) + t] (t = 0..steps), volumes[p*steps + t] = USD traded during step t.
 */
import { circularBlockVR } from '../engine/paths.ts';
import type { Rng } from '../engine/prng.ts';

export interface JointPathInput {
  S0: number;
  R0: number;
  sReturns: readonly number[];
  /** Aligned element-by-element with sReturns. */
  rReturns: readonly number[];
  /** Volume series aligned with the returns by their newest element (oldest → newest). */
  vol9: readonly number[];
  vol160: readonly number[];
  volP2: readonly number[];
  vol156: readonly number[];
  sigmaPerStepS: number;
  sigmaPerStepR: number;
  /** σ targets used for the volume factor (default = the return targets). */
  volSigmaPerStepS?: number;
  volSigmaPerStepR?: number;
  steps: number;
  paths: number;
  blockLen: number;
  rng: Rng;
  martingale?: boolean;
}

export interface JointPathSet {
  S: Float64Array; // paths × (steps+1)
  R: Float64Array; // paths × (steps+1)
  vol9: Float64Array; // paths × steps
  vol160: Float64Array;
  volP2: Float64Array;
  vol156: Float64Array;
  steps: number;
  paths: number;
  method: 'fhs' | 'gbm';
  driftS: number;
  driftR: number;
  volumeScaleS: number;
  volumeScaleR: number;
  /** Aligned rows used by the bootstrap (0 for GBM). */
  rows: number;
}

function assertInt(v: number, name: string, min: number): void {
  if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}, got ${v}`);
}

function clean(v: number | undefined): number | null {
  return v !== undefined && Number.isFinite(v) && v >= 0 ? v : null;
}

function meanVolume(arr: readonly number[]): number {
  let s = 0;
  let k = 0;
  for (const v of arr) {
    const c = clean(v);
    if (c !== null) {
      s += c;
      k++;
    }
  }
  return k > 0 ? s / k : 0;
}

function alignVolumes(vols: readonly number[], idx: readonly number[], nReturns: number): Float64Array {
  const out = new Float64Array(idx.length);
  const mean = meanVolume(vols);
  const offset = vols.length - nReturns;
  for (let k = 0; k < idx.length; k++) {
    const j = (idx[k] as number) + offset;
    const c = j >= 0 && j < vols.length ? clean(vols[j]) : null;
    out[k] = c ?? mean;
  }
  return out;
}

/** Indices where both series are finite. */
export function alignedRows(a: readonly number[], b: readonly number[]): number[] {
  const n = Math.min(a.length, b.length);
  const offA = a.length - n;
  const offB = b.length - n;
  const idx: number[] = [];
  for (let i = 0; i < n; i++) if (Number.isFinite(a[i + offA]) && Number.isFinite(b[i + offB])) idx.push(i);
  return idx;
}

function demean(src: readonly number[], idx: readonly number[], off: number): { r: Float64Array; sd: number } {
  const n = idx.length;
  const r = new Float64Array(n);
  let mu = 0;
  for (let k = 0; k < n; k++) mu += src[(idx[k] as number) + off] as number;
  mu = n > 0 ? mu / n : 0;
  let v = 0;
  for (let k = 0; k < n; k++) {
    const d = (src[(idx[k] as number) + off] as number) - mu;
    r[k] = d;
    v += d * d;
  }
  return { r, sd: n > 0 ? Math.sqrt(v / n) : 0 };
}

/** Martingale drift d with E[exp(B + blockLen·d)] = 1 over uniformly drawn circular blocks B of r. */
function martingaleDrift(r: Float64Array, blockLen: number): number {
  const n = r.length;
  let s = 0;
  for (let j = 0; j < blockLen; j++) s += r[j % n] as number;
  let m = 0;
  for (let i = 0; i < n; i++) {
    m += Math.exp(s);
    s += (r[(i + blockLen) % n] as number) - (r[i] as number);
  }
  return -Math.log(m / n) / blockLen;
}

/** Per-step σ so that the bootstrap's (or GBM's) σ over 288 steps equals sigma24h, on the aligned rows of `returns`. */
export function sigmaPerStepFor(sigma24h: number, returns: readonly number[], blockLen: number, stepsPerDay = 288): number {
  return sigma24h / Math.sqrt(stepsPerDay * circularBlockVR(returns, blockLen));
}

function gbmInto(out: Float64Array, X0: number, sig: number, steps: number, paths: number, rng: Rng): void {
  const W = steps + 1;
  const drift = -0.5 * sig * sig;
  for (let p = 0; p < paths; p += 2) {
    const twin = p + 1 < paths;
    const a = p * W;
    const b = (p + 1) * W;
    out[a] = X0;
    if (twin) out[b] = X0;
    let la = 0;
    let lb = 0;
    for (let t = 0; t < steps; t++) {
      const z = sig * rng.normal();
      la += drift + z;
      out[a + t + 1] = X0 * Math.exp(la);
      if (twin) {
        lb += drift - z;
        out[b + t + 1] = X0 * Math.exp(lb);
      }
    }
  }
}

export function generateJointPaths(input: JointPathInput): JointPathSet {
  const { S0, R0, steps, paths, blockLen, rng } = input;
  if (!(S0 > 0) || !(R0 > 0)) throw new Error(`S0 and R0 must be > 0, got ${S0}, ${R0}`);
  for (const [k, v] of [
    ['sigmaPerStepS', input.sigmaPerStepS],
    ['sigmaPerStepR', input.sigmaPerStepR],
  ] as const) {
    if (!(v >= 0) || !Number.isFinite(v)) throw new Error(`${k} must be >= 0, got ${v}`);
  }
  assertInt(steps, 'steps', 1);
  assertInt(paths, 'paths', 1);
  assertInt(blockLen, 'blockLen', 1);
  const martingale = input.martingale ?? true;
  const W = steps + 1;
  const nRet = Math.min(input.sReturns.length, input.rReturns.length);
  const idx = alignedRows(input.sReturns, input.rReturns);
  const n = idx.length;
  const sd = demean(input.sReturns, idx, input.sReturns.length - nRet);
  const rd = demean(input.rReturns, idx, input.rReturns.length - nRet);

  const S = new Float64Array(paths * W);
  const R = new Float64Array(paths * W);
  const vol9 = new Float64Array(paths * steps);
  const vol160 = new Float64Array(paths * steps);
  const volP2 = new Float64Array(paths * steps);
  const vol156 = new Float64Array(paths * steps);

  if (n < blockLen * 4 || !(sd.sd > 0) || !(rd.sd > 0)) {
    gbmInto(S, S0, input.sigmaPerStepS, steps, paths, rng);
    gbmInto(R, R0, input.sigmaPerStepR, steps, paths, rng);
    vol9.fill(meanVolume(input.vol9));
    vol160.fill(meanVolume(input.vol160));
    volP2.fill(meanVolume(input.volP2));
    vol156.fill(meanVolume(input.vol156));
    return {
      S,
      R,
      vol9,
      vol160,
      volP2,
      vol156,
      steps,
      paths,
      method: 'gbm',
      driftS: -0.5 * input.sigmaPerStepS ** 2,
      driftR: -0.5 * input.sigmaPerStepR ** 2,
      volumeScaleS: 1,
      volumeScaleR: 1,
      rows: 0,
    };
  }

  const kS = input.sigmaPerStepS / sd.sd;
  const kR = input.sigmaPerStepR / rd.sd;
  const vS = (input.volSigmaPerStepS ?? input.sigmaPerStepS) / sd.sd;
  const vR = (input.volSigmaPerStepR ?? input.sigmaPerStepR) / rd.sd;
  const volScaleS = vS > 0 ? vS : 1;
  const volScaleR = vR > 0 ? vR : 1;
  const rs = new Float64Array(n);
  const rr = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    rs[k] = (sd.r[k] as number) * kS;
    rr[k] = (rd.r[k] as number) * kR;
  }
  const driftS = martingale && kS > 0 ? martingaleDrift(rs, blockLen) : 0;
  const driftR = martingale && kR > 0 ? martingaleDrift(rr, blockLen) : 0;
  // Volume rows (aligned by the newest element with the returns), pre-multiplied by their factor.
  const a9 = alignVolumes(input.vol9, idx, nRet);
  const a160 = alignVolumes(input.vol160, idx, nRet);
  const aP2 = alignVolumes(input.volP2, idx, nRet);
  const a156 = alignVolumes(input.vol156, idx, nRet);
  for (let k = 0; k < n; k++) {
    a9[k] = (a9[k] as number) * volScaleS;
    a160[k] = (a160[k] as number) * volScaleS;
    aP2[k] = (aP2[k] as number) * volScaleR;
    a156[k] = (a156[k] as number) * volScaleR;
    rs[k] = (rs[k] as number) + driftS;
    rr[k] = (rr[k] as number) + driftR;
  }

  for (let p = 0; p < paths; p++) {
    const b = p * W;
    const vb = p * steps;
    S[b] = S0;
    R[b] = R0;
    let ls = 0;
    let lr = 0;
    let t = 0;
    while (t < steps) {
      let j = rng.int(n);
      for (let k = 0; k < blockLen && t < steps; k++, t++) {
        ls += rs[j] as number;
        lr += rr[j] as number;
        S[b + t + 1] = S0 * Math.exp(ls);
        R[b + t + 1] = R0 * Math.exp(lr);
        vol9[vb + t] = a9[j] as number;
        vol160[vb + t] = a160[j] as number;
        volP2[vb + t] = aP2[j] as number;
        vol156[vb + t] = a156[j] as number;
        j = j + 1 === n ? 0 : j + 1;
      }
    }
  }
  return { S, R, vol9, vol160, volP2, vol156, steps, paths, method: 'fhs', driftS, driftR, volumeScaleS: volScaleS, volumeScaleR: volScaleR, rows: n };
}
