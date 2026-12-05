/**
 * vol_forecasts estimators and tool output (src/agentic/analysis/vol-forecasts.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  AnalysisArgError,
  VOL_NOTES,
  ewmaVar,
  fitGarch,
  garchFilter,
  garchHorizonVar,
  hourlyFrom5m,
  meanSq,
  qlike,
  sigmaRvDay,
  varianceRatioRaw,
  volForecasts,
} from '../../src/agentic/analysis/vol-forecasts.ts';
import { makeRng } from '../../src/engine/prng.ts';
import { syntheticSnapshot } from './analysis-fixture.ts';

function iid(n: number, sigma: number, seed: string): number[] {
  const rng = makeRng(seed);
  return Array.from({ length: n }, () => sigma * rng.normal());
}

function simGarch(n: number, alpha: number, beta: number, v: number, seed: string): number[] {
  const rng = makeRng(seed);
  const omega = v * (1 - alpha - beta);
  let h = v;
  const out: number[] = [];
  for (let i = 0; i < n + 500; i++) {
    const x = Math.sqrt(h) * rng.normal();
    if (i >= 500) out.push(x);
    h = omega + alpha * x * x + beta * h;
  }
  return out;
}

const SEEDS = ['00112233445566778899aabbccddeeff', 'ffeeddccbbaa99887766554433221100', '0f1e2d3c4b5a69788796a5b4c3d2e1f0', '13579bdf02468ace13579bdf02468ace', 'deadbeefdeadbeefdeadbeefdeadbeef', 'c0ffeec0ffeec0ffeec0ffeec0ffee00'];

describe('EWMA / rv7d', () => {
  it('EWMA (half-life 3 d) of hourly r² recovers a constant σ', () => {
    const sigma = 0.008;
    const ratios = SEEDS.map((s) => Math.sqrt(ewmaVar(iid(720, sigma, s), 72)) / sigma);
    for (const r of ratios) expect(Math.abs(r - 1)).toBeLessThan(0.15);
    expect(Math.abs(ratios.reduce((a, b) => a + b, 0) / ratios.length - 1)).toBeLessThan(0.05);
  });

  it('EWMA weights the newest observations most; meanSq uses the trailing window', () => {
    const r = [...new Array<number>(500).fill(0.001), ...new Array<number>(24).fill(0.01)];
    expect(ewmaVar(r, 72)).toBeGreaterThan(meanSq(r, 520));
    expect(meanSq(r, 24)).toBeCloseTo(1e-4, 12);
    expect(meanSq([0.002, 0.002], 168)).toBeCloseTo(4e-6, 12);
    expect(Number.isNaN(ewmaVar([], 72))).toBe(true);
  });

  it('hourlyFrom5m sums 12-row blocks aligned at the newest row', () => {
    const r5 = Array.from({ length: 30 }, (_, i) => i);
    const h = hourlyFrom5m(r5);
    expect(h).toHaveLength(2);
    // rows 6..17 and 18..29
    expect(h[0]).toBe([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].reduce((a, b) => a + b, 0));
    expect(h[1]).toBe([18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29].reduce((a, b) => a + b, 0));
  });
});

describe('GARCH(1,1) QMLE', () => {
  it('recovers known parameters on simulated GARCH data', () => {
    for (const seed of SEEDS.slice(0, 3)) {
      const r = simGarch(6000, 0.1, 0.85, 1e-4, seed);
      const f = fitGarch(r);
      expect(f).not.toBeNull();
      expect(Math.abs(f!.alpha - 0.1)).toBeLessThan(0.03);
      expect(Math.abs(f!.beta - 0.85)).toBeLessThan(0.05);
      expect(f!.alpha + f!.beta).toBeLessThan(1);
      expect(f!.omega).toBeGreaterThan(0);
    }
  });

  it('is deterministic and fast on 720 hourly returns', () => {
    const r = simGarch(720, 0.12, 0.8, 2e-5, SEEDS[3]!);
    const a = fitGarch(r);
    const b = fitGarch(r);
    expect(a).toEqual(b);
    for (let i = 0; i < 3; i++) fitGarch(r); // warm-up
    const t0 = performance.now();
    const K = 20;
    for (let i = 0; i < K; i++) fitGarch(r);
    const ms = (performance.now() - t0) / K;
    expect(ms).toBeLessThan(20); // ≈ 1.7 ms on Apple Silicon (research/16 §3.2: 1.8 ms)
  });

  it('fails cleanly on too little data or zero variance', () => {
    expect(fitGarch(iid(200, 0.01, SEEDS[0]!))).toBeNull();
    expect(fitGarch(new Array<number>(500).fill(0))).toBeNull();
  });

  it('horizon variance: flat at the target, mean-reverting otherwise', () => {
    const fit = { alpha: 0.1, beta: 0.85, v: 1e-4 };
    expect(garchHorizonVar(fit, 1e-4, 24)).toBeCloseTo(24e-4, 12);
    expect(garchHorizonVar(fit, 4e-4, 24)).toBeGreaterThan(24e-4);
    expect(garchHorizonVar(fit, 4e-4, 24)).toBeLessThan(24 * 4e-4);
    const r = simGarch(1000, 0.1, 0.85, 1e-4, SEEDS[4]!);
    const f = fitGarch(r)!;
    expect(garchFilter(f, r)).toBeGreaterThan(0);
  });
});

describe('variance ratio and QLIKE', () => {
  it('VR ≈ 1 for iid returns', () => {
    const r = iid(7200, 0.005, SEEDS[5]!);
    expect(Math.abs(varianceRatioRaw(r, 24)! - 1)).toBeLessThan(0.25);
    expect(Math.abs(varianceRatioRaw(r, 168)! - 1)).toBeLessThan(0.5);
    expect(varianceRatioRaw(r.slice(0, 40), 24)).toBeNull();
  });

  it('VR > 1 for trending (block-drift) returns', () => {
    const rng = makeRng(SEEDS[1]!);
    const r: number[] = [];
    for (let b = 0; b < 300; b++) {
      const mu = (rng.uniform() < 0.5 ? -1 : 1) * 0.002;
      for (let h = 0; h < 24; h++) r.push(mu + 0.004 * rng.normal());
    }
    expect(varianceRatioRaw(r, 24)!).toBeGreaterThan(1.5);
  });

  it('QLIKE is 0 at a perfect forecast and floored for stale windows', () => {
    expect(qlike(2, 2)).toBeCloseTo(0, 12);
    expect(qlike(4, 2)).toBeGreaterThan(0);
    expect(Number.isFinite(qlike(0, 1))).toBe(true);
  });
});

describe('volForecasts tool', () => {
  const snap = syntheticSnapshot({ sigmaSDay: 0.035, sigmaRDay: 0.014 });

  it('returns both series with the documented shape; S recommends the blend, R the EWMA', () => {
    const out = volForecasts(snap, { series: 'both' });
    const S = out.ser.S!;
    const R = out.ser.R!;
    expect(S.sig24.rec).toBe(S.sig24.blend);
    expect(S.sig7d.rec).toBe(S.sig7d.blend);
    expect(R.sig24.rec).toBe(R.sig24.ewma);
    expect(R.garch).toBeUndefined();
    expect(R.sig24.garch).toBeUndefined();
    expect(S.garch!.ok).toBe(true);
    expect(S.ql7!.n).toBe(7);
    expect(R.ql7!.n).toBe(7);
    expect(S.dis.x!).toBeGreaterThanOrEqual(1);
    // constant-variance GBM: the EWMA σ ≈ the true σ (in %)
    expect(Math.abs(R.sig24.ewma! / 1.4 - 1)).toBeLessThan(0.15);
    expect(Math.abs(S.sig24.ewma! / 3.5 - 1)).toBeLessThan(0.15);
    expect(Math.abs(sigmaRvDay(snap.history, 'R') * 100 - R.sig24.ewma!)).toBeLessThan(0.01);
    // 7-day flat RV level = √7 × 24 h
    expect(R.sig7d.ewma! / R.sig24.ewma!).toBeCloseTo(Math.sqrt(7), 1);
    expect(out.notes).toContain(VOL_NOTES.rec);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
  });

  it('series S or R only; invalid series rejected', () => {
    expect(Object.keys(volForecasts(snap, { series: 'R' }).ser)).toEqual(['R']);
    expect(Object.keys(volForecasts(snap, { series: 'S' }).ser)).toEqual(['S']);
    expect(() => volForecasts(snap, { series: 'X' as 'S' })).toThrow(AnalysisArgError);
  });

  it('falls back to EWMA when GARCH cannot be fitted (short history) and flags it', () => {
    const short = syntheticSnapshot({ days: 5 });
    const out = volForecasts(short, { series: 'S' });
    const S = out.ser.S!;
    expect(S.garch!.ok).toBe(false);
    expect(S.sig24.garch).toBe(S.sig24.ewma);
    expect(out.notes).toContain(VOL_NOTES.garchFallback);
    expect(out.notes).toContain(VOL_NOTES.shortHistory);
    expect(S.vr.h168).toBeNull();
  });

  it('is deterministic and does not mutate the snapshot', () => {
    const before = JSON.stringify(snap.history.hourlyS);
    const a = JSON.stringify(volForecasts(snap, { series: 'both' }));
    const b = JSON.stringify(volForecasts(snap, { series: 'both' }));
    expect(a).toBe(b);
    expect(JSON.stringify(snap.history.hourlyS)).toBe(before);
  });
});
