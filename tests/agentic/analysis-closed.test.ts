/**
 * quick_check closed forms (src/agentic/analysis/quick-check.ts) vs Monte Carlo on GBM, and the empirical τ-reset
 * re-centre count vs a hand count and a price-level reference implementation.
 */
import { describe, expect, it } from 'vitest';
import {
  bandLogs,
  expectedExitTime,
  expectedTimeInRange,
  lvrCentred,
  lvrPerValuePerVar,
  normCdf,
  pStay,
  pStayEigen,
  pStayImages,
  tauResetCount,
  vPerL,
} from '../../src/agentic/analysis/quick-check.ts';
import { makeRng } from '../../src/engine/prng.ts';

/** −∫₀ᵀ E[LVR_t·1{in}] dt for a static unit-value band at P0 = 1 (lognormal P_t, numerical quadrature). */
function lvrIntegral(w: number, sigma: number, T: number): number {
  const Pa = 1 - w;
  const Pb = 1 + w;
  const L = 1 / vPerL(1, Pa, Pb);
  let total = 0;
  const nt = 200;
  const nz = 800;
  for (let i = 0; i < nt; i++) {
    const t = ((i + 0.5) / nt) * T;
    const st = sigma * Math.sqrt(t);
    let e = 0;
    for (let j = 0; j < nz; j++) {
      const z = -7 + (14 * (j + 0.5)) / nz;
      const P = Math.exp(-0.5 * st * st + st * z);
      // LVR rate in value units: σ²·(LVR/V per σ²)·V(P)
      e += (Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)) * (14 / nz) * sigma * sigma * lvrPerValuePerVar(P, Pa, Pb) * L * vPerL(P, Pa, Pb);
    }
    total += e * (T / nt);
  }
  return -total;
}

/** E[V_T − HODL_T] of a static unit-value band by Monte Carlo (antithetic GBM draws). */
function lvrMonteCarlo(w: number, sigma: number, T: number, pairs: number, seed: string): { mean: number; se: number } {
  const Pa = 1 - w;
  const Pb = 1 + w;
  const L = 1 / vPerL(1, Pa, Pb);
  const x0 = L * (1 - 1 / Math.sqrt(Pb));
  const y0 = L * (1 - Math.sqrt(Pa));
  const rng = makeRng(seed);
  const st = sigma * Math.sqrt(T);
  let s = 0;
  let s2 = 0;
  for (let k = 0; k < pairs; k++) {
    const z = rng.normal();
    let d = 0;
    for (const zz of [z, -z]) {
      const P = Math.exp(-0.5 * st * st + st * zz);
      d += L * vPerL(P, Pa, Pb) - (x0 * P + y0);
    }
    d /= 2;
    s += d;
    s2 += d * d;
  }
  const mean = s / pairs;
  return { mean, se: Math.sqrt((s2 / pairs - mean * mean) / pairs) };
}

describe('LVR closed form', () => {
  it('centred-band multiplier ≈ 1/(4w) and equals the general formula at the centre', () => {
    for (const w of [0.006, 0.012, 0.024, 0.048, 0.096]) {
      expect(lvrCentred(w)).toBeCloseTo(lvrPerValuePerVar(1, 1 - w, 1 + w), 10);
      expect(Math.abs(lvrCentred(w) * 4 * w - 1)).toBeLessThan(0.25 * w); // relative error O(w)
    }
    expect(lvrPerValuePerVar(0.5, 0.9, 1.1)).toBe(0);
  });

  it.each([
    [0.012, 0.014, 1],
    [0.024, 0.014, 7],
    [0.05, 0.04, 1],
  ])('static ±%f band, σ %f/day, %i d: E[V_T − HODL_T] (MC) = −∫ LVR (closed) within 1%%', (w, sigma, T) => {
    const closed = lvrIntegral(w, sigma, T);
    const mc = lvrMonteCarlo(w, sigma, T, 400_000, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
    expect(closed).toBeLessThan(0);
    expect(Math.abs(mc.mean - closed) / Math.abs(closed)).toBeLessThan(0.01);
    expect(Math.abs(mc.mean - closed)).toBeLessThan(4 * mc.se + 1e-9);
  });
});

describe('P(stay), time in range, exit time', () => {
  it('normCdf is accurate', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.959963985)).toBeCloseTo(0.975, 7);
    expect(normCdf(-3)).toBeCloseTo(0.0013498980316301, 9);
  });

  it('images and eigen series agree (driftless)', () => {
    for (const [w, s, T] of [
      [0.006, 0.014, 0.25],
      [0.012, 0.014, 1],
      [0.024, 0.014, 1],
      [0.05, 0.04, 1],
      [0.012, 0.01, 7],
      [0.096, 0.02, 7],
    ] as const) {
      const { a, b } = bandLogs(w);
      expect(Math.abs(pStayImages(a, b, s, T, 12) - pStayEigen(a, b, s, T, 0, 2000))).toBeLessThan(1e-4);
    }
  });

  it.each([
    [0.012, 0.014, 1],
    [0.024, 0.014, 1],
    [0.012, 0.014, 0.25],
  ])('±%f, σ %f/day, %f d: closed forms vs 1-minute Monte Carlo (discrete-monitoring tolerance)', (w, sigma, T) => {
    const { a, b } = bandLogs(w);
    const mu = -0.5 * sigma * sigma;
    const steps = Math.round(T * 1440);
    const dt = T / steps;
    const sd = sigma * Math.sqrt(dt);
    const N = 6000;
    const rng = makeRng('0123456789abcdef0123456789abcdef');
    let stay = 0;
    let tir = 0;
    for (let p = 0; p < N; p++) {
      let x = 0;
      let alive = true;
      let inSteps = 0;
      for (let k = 0; k < steps; k++) {
        x += mu * dt + sd * rng.normal();
        const inR = x > -a && x < b;
        if (inR) inSteps++;
        else alive = false;
      }
      if (alive) stay++;
      tir += inSteps / steps;
    }
    const pMc = stay / N;
    const se = Math.sqrt((pMc * (1 - pMc)) / N);
    const pCont = pStay(a, b, sigma, T, mu);
    // continuous monitoring exits more often than 1-minute sampling
    expect(pCont).toBeLessThan(pMc + 2 * se);
    // Broadie–Glasserman–Kou: discrete monitoring ≈ continuous with barriers shifted out by 0.5826·σ·√Δt
    const shift = 0.5826 * sd;
    const pShift = pStay(a + shift, b + shift, sigma, T, mu);
    expect(Math.abs(pMc - pShift)).toBeLessThan(3 * se + 0.003);
    // expected time in range of the static band (sampled every minute ≈ continuous average)
    expect(Math.abs(tir / N - expectedTimeInRange(a, b, sigma, T, mu))).toBeLessThan(0.006);
  });

  it('expected exit time: driftless ab/σ², drift version continuous in μ', () => {
    const { a, b } = bandLogs(0.012);
    const s = 0.014;
    expect(expectedExitTime(a, b, s)).toBeCloseTo((a * b) / (s * s), 12);
    expect(expectedExitTime(a, b, s, -0.5 * s * s)).toBeCloseTo((a * b) / (s * s), 3);
    expect(expectedExitTime(a, b, s, 1e-3)).toBeLessThan((a * b) / (s * s));
  });
});

describe('empirical τ-reset count', () => {
  it('equals a hand count on a constructed path', () => {
    // w = 1%: edges ln(0.99) = −0.01005, ln(1.01) = +0.00995 around the current centre
    const r = [0.005, 0.006, -0.002, -0.009, 0.003, 0, 0.012, -0.0101, -0.0001];
    // x: .005 | .011 → #1 (c=.011) | .009 | .000 → #2 (c=0) | .003 | .003 | .015 → #3 (c=.015) | .0049 → #4 | .0048
    expect(tauResetCount(r, 0.01)).toBe(4);
    expect(tauResetCount([], 0.01)).toBe(0);
    expect(tauResetCount([0.0099, -0.0099], 0.01)).toBe(0); // the centre stays at the last re-centre close (0)
    expect(tauResetCount([0.0099, 0.0002], 0.01)).toBe(1); // 0.0101 > ln(1.01)
  });

  it('matches the price-level reference implementation on a random path', () => {
    const rng = makeRng('feedfacefeedfacefeedfacefeedface');
    const r = Array.from({ length: 8640 }, () => 0.0009 * rng.normal());
    for (const w of [0.006, 0.012, 0.024]) {
      let P = 1;
      let c = 1;
      let n = 0;
      for (const x of r) {
        P *= Math.exp(x);
        if (P < c * (1 - w) || P > c * (1 + w)) {
          c = P;
          n++;
        }
      }
      expect(tauResetCount(r, w)).toBe(n);
    }
  });
});
