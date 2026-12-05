import { describe, expect, it } from 'vitest';
import { circularBlockVR, gbmPaths, generatePaths, sigmaPerStepForTarget } from '../../src/engine/paths.ts';
import { makeRng } from '../../src/engine/prng.ts';

const SEED = '5f0e3c2a9b8d7e6f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081';
const S0 = 0.0463;

function std(xs: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < xs.length; i++) m += xs[i] as number;
  m /= xs.length;
  let v = 0;
  for (let i = 0; i < xs.length; i++) v += ((xs[i] as number) - m) ** 2;
  return Math.sqrt(v / xs.length);
}

/** Fat-tailed, drifting, autocorrelated synthetic 5-minute returns with |r|-coupled volume. */
function synthetic(n: number, seed = SEED) {
  const rng = makeRng(seed);
  const e: number[] = [];
  for (let i = 0; i <= n; i++) e.push(rng.normal() * (rng.uniform() < 0.1 ? 3 : 1));
  const returns = Array.from({ length: n }, (_, i) => 0.0002 + 0.0015 * ((e[i + 1] as number) + 0.3 * (e[i] as number)));
  const volumes = returns.map((r) => 500 + 1e6 * Math.abs(r));
  return { returns, volumes };
}

describe('generatePaths (filtered historical simulation)', () => {
  const { returns, volumes } = synthetic(2016);
  const sigmaPerStep = 0.036 / Math.sqrt(288);

  it('has the documented shape and starts at S0', () => {
    const ps = generatePaths({ S0, returns5m: returns, volumes5mUsd: volumes, v1Volumes5mUsd: volumes, sigmaPerStep, steps: 288, paths: 50, blockLen: 12, rng: makeRng(SEED) });
    expect(ps.method).toBe('fhs');
    expect(ps.S.length).toBe(50 * 289);
    expect(ps.vol.length).toBe(50 * 288);
    expect(ps.v1vol.length).toBe(50 * 288);
    for (let p = 0; p < 50; p++) expect(ps.S[p * 289]).toBe(S0);
    for (const s of ps.S) expect(s).toBeGreaterThan(0);
  });

  it('is deterministic for the same seed', () => {
    const args = { S0, returns5m: returns, volumes5mUsd: volumes, v1Volumes5mUsd: volumes, sigmaPerStep, steps: 100, paths: 20, blockLen: 12 };
    const a = generatePaths({ ...args, rng: makeRng(SEED) });
    const b = generatePaths({ ...args, rng: makeRng(SEED) });
    expect(Array.from(a.S)).toEqual(Array.from(b.S));
    expect(Array.from(a.vol)).toEqual(Array.from(b.vol));
  });

  it('rescaled bootstrap step std ≈ sigmaPerStep and S is ≈ martingale', () => {
    const steps = 288;
    const paths = 4000;
    const ps = generatePaths({ S0, returns5m: returns, volumes5mUsd: volumes, v1Volumes5mUsd: volumes, sigmaPerStep, steps, paths, blockLen: 12, rng: makeRng(SEED) });
    const W = steps + 1;
    const steps1 = new Float64Array(paths * steps);
    let meanEnd = 0;
    for (let p = 0; p < paths; p++) {
      for (let t = 0; t < steps; t++) steps1[p * steps + t] = Math.log((ps.S[p * W + t + 1] as number) / (ps.S[p * W + t] as number));
      meanEnd += (ps.S[p * W + steps] as number) / S0;
    }
    expect(Math.abs(std(steps1) / sigmaPerStep - 1)).toBeLessThan(0.03);
    expect(Math.abs(meanEnd / paths - 1)).toBeLessThan(0.003);
    expect(ps.driftPerStep).toBeLessThan(0);
  });

  it('keeps (return, volume) pairing and consecutive indices within blocks', () => {
    const rng = makeRng(SEED);
    const n = 300;
    const r = Array.from({ length: n }, () => 0.001 + 0.002 * rng.normal());
    const vols = Array.from({ length: n }, (_, i) => i + 1); // volume encodes the source index
    const v1 = [999, ...vols.map((v) => v * 10)]; // one element longer: aligned by the newest element
    const sigma = 0.0025;
    const ps = generatePaths({ S0: 1, returns5m: r, volumes5mUsd: vols, v1Volumes5mUsd: v1, sigmaPerStep: sigma, steps: 60, paths: 10, blockLen: 6, rng: makeRng(SEED) });
    const mu = r.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - mu) ** 2, 0) / n);
    const k = sigma / sd; // volumes are rescaled by the same factor as the returns
    expect(ps.volumeScale).toBeCloseTo(k, 12);
    const idx = (x: number) => Math.round(x / k) - 1;
    for (let p = 0; p < 10; p++) {
      for (let t = 0; t < 60; t++) {
        const i = idx(ps.vol[p * 60 + t] as number);
        const step = Math.log((ps.S[p * 61 + t + 1] as number) / (ps.S[p * 61 + t] as number));
        const expected = ((r[i] as number) - mu) * k + ps.driftPerStep;
        expect(step).toBeCloseTo(expected, 9);
        expect(ps.vol[p * 60 + t]).toBeCloseTo((i + 1) * k, 9);
        expect(ps.v1vol[p * 60 + t]).toBeCloseTo((i + 1) * 10 * k, 9);
        if (t % 6 !== 0) expect(i).toBe((idx(ps.vol[p * 60 + t - 1] as number) + 1) % n);
      }
    }
  });

  it('rescales the bootstrapped volumes by σ_target / σ_sample, like the returns (filtered volumes)', () => {
    // Regression for the TUNE fee-forecast bias: a sell-off still in the 7-day sample (high volume, big moves)
    // with a calmer σ target used to keep the sell-off volume while shrinking its moves → fees overstated vs risk.
    const meanVol = volumes.reduce((a, b) => a + b, 0) / volumes.length;
    const mu = returns.reduce((a, b) => a + b, 0) / returns.length;
    const sd = Math.sqrt(returns.reduce((a, b) => a + (b - mu) ** 2, 0) / returns.length);
    const mean = (xs: Float64Array) => xs.reduce((a, b) => a + b, 0) / xs.length;
    for (const target of [0.5 * sd, 2 * sd]) {
      const args = { S0, returns5m: returns, volumes5mUsd: volumes, v1Volumes5mUsd: volumes, sigmaPerStep: target, steps: 288, paths: 400, blockLen: 12 };
      const ps = generatePaths({ ...args, rng: makeRng(SEED) });
      expect(ps.volumeScale).toBeCloseTo(target / sd, 12);
      expect(mean(ps.vol) / (meanVol * (target / sd))).toBeCloseTo(1, 1);
      expect(mean(ps.v1vol) / mean(ps.vol)).toBeCloseTo(1, 12);
      const raw = generatePaths({ ...args, scaleVolumes: false, rng: makeRng(SEED) });
      expect(raw.volumeScale).toBe(1);
      expect(Array.from(raw.S)).toEqual(Array.from(ps.S)); // same draws, only the volumes differ
      expect(mean(raw.vol) / meanVol).toBeCloseTo(1, 1);
      for (let i = 0; i < 50; i++) expect(ps.vol[i]).toBeCloseTo((raw.vol[i] as number) * (target / sd), 6);
    }
  });

  it('sigmaPerStepForTarget hits the 24-h σ despite autocorrelation', () => {
    const vr = circularBlockVR(returns, 12);
    expect(vr).toBeGreaterThan(1.2); // MA(1) θ=0.3 → ≈ 1.49
    const sp = sigmaPerStepForTarget(0.036, returns, 12);
    const paths = 4000;
    const ps = generatePaths({ S0, returns5m: returns, volumes5mUsd: volumes, v1Volumes5mUsd: volumes, sigmaPerStep: sp, steps: 288, paths, blockLen: 12, rng: makeRng(SEED) });
    const logT = new Float64Array(paths);
    for (let p = 0; p < paths; p++) logT[p] = Math.log((ps.S[p * 289 + 288] as number) / S0);
    expect(Math.abs(std(logT) / 0.036 - 1)).toBeLessThan(0.05);
  });

  it('falls back to zero-drift GBM with mean volumes when data is short', () => {
    const ps = generatePaths({ S0, returns5m: returns.slice(0, 47), volumes5mUsd: [100, 300, Number.NaN], v1Volumes5mUsd: [], sigmaPerStep, steps: 10, paths: 4, blockLen: 12, rng: makeRng(SEED) });
    expect(ps.method).toBe('gbm');
    expect(ps.volumeScale).toBe(1);
    expect(Array.from(ps.vol)).toEqual(new Array(40).fill(200));
    expect(Array.from(ps.v1vol)).toEqual(new Array(40).fill(0));
    expect(sigmaPerStepForTarget(0.036, returns.slice(0, 47), 12)).toBeCloseTo(0.036 / Math.sqrt(288), 15);
  });
});

describe('gbmPaths', () => {
  it('antithetic pairs, martingale mean and per-step σ', () => {
    const sigma = 0.01;
    const steps = 50;
    const paths = 20_000;
    const S = gbmPaths(2, sigma, steps, paths, makeRng(SEED));
    const W = steps + 1;
    let mean = 0;
    const st = new Float64Array(paths * steps);
    for (let p = 0; p < paths; p++) {
      mean += (S[p * W + steps] as number) / 2;
      for (let t = 0; t < steps; t++) st[p * steps + t] = Math.log((S[p * W + t + 1] as number) / (S[p * W + t] as number));
    }
    expect(Math.abs(mean / paths - 1)).toBeLessThan(0.002);
    expect(Math.abs(std(st) / sigma - 1)).toBeLessThan(0.01);
    // antithetic: log(Sa/S0) + log(Sb/S0) = 2·(−σ²/2)·t
    const la = Math.log((S[steps] as number) / 2);
    const lb = Math.log((S[W + steps] as number) / 2);
    expect(la + lb).toBeCloseTo(-sigma * sigma * steps, 10);
  });

  it('handles an odd number of paths', () => {
    const S = gbmPaths(1, 0.01, 5, 3, makeRng(SEED));
    expect(S.length).toBe(18);
    expect(S[12]).toBe(1);
    expect(S[17]).toBeGreaterThan(0);
  });
});
