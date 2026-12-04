import { describe, expect, it } from 'vitest';
import { makeRng } from '../../src/engine/prng.ts';
import { estimateSigma24h, ewmaSigma, hourlySigma, sigmaSourcesRecord, varianceRatio } from '../../src/engine/vol.ts';

const SEED = 'a3f1c2d4e5b60718293a4b5c6d7e8f90a3f1c2d4e5b60718293a4b5c6d7e8f90';

function gbmReturns(n: number, sigmaStep: number, seed = SEED): number[] {
  const rng = makeRng(seed);
  return Array.from({ length: n }, () => -0.5 * sigmaStep * sigmaStep + sigmaStep * rng.normal());
}

/** Aggregate 5-minute returns into non-overlapping hourly returns. */
function toHourly(r5: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 12 <= r5.length; i += 12) out.push(r5.slice(i, i + 12).reduce((a, b) => a + b, 0));
  return out;
}

const sigma24 = 0.036;
const sigmaStep = sigma24 / Math.sqrt(288);

describe('volatility estimators on synthetic GBM', () => {
  it('ewmaSigma recovers the per-step σ within 10%', () => {
    const r = gbmReturns(2016, sigmaStep);
    const est = ewmaSigma(r, 288);
    expect(Math.abs(est / sigmaStep - 1)).toBeLessThan(0.1);
  });

  it('ewmaSigma weights recent data more', () => {
    const r = [...gbmReturns(1000, 0.001), ...gbmReturns(300, 0.004, 'ff'.repeat(16))];
    expect(ewmaSigma(r, 50)).toBeGreaterThan(0.003);
    expect(() => ewmaSigma([], 10)).toThrow();
    expect(() => ewmaSigma([0.1], 0)).toThrow();
  });

  it('varianceRatio ≈ 1 for iid returns (bounded below by 1)', () => {
    const vr = varianceRatio(gbmReturns(2016, sigmaStep), 12);
    expect(vr).toBeGreaterThanOrEqual(1);
    expect(vr).toBeLessThan(1.2);
  });

  it('varianceRatio detects positive autocorrelation (MA(1), θ=0.5 → ≈1.73)', () => {
    const rng = makeRng(SEED);
    const e = Array.from({ length: 20_001 }, () => rng.normal());
    const r = Array.from({ length: 20_000 }, (_, i) => (e[i + 1] as number) + 0.5 * (e[i] as number));
    const vr = varianceRatio(r, 12);
    expect(vr).toBeGreaterThan(1.6);
    expect(vr).toBeLessThan(1.87);
  });

  it('varianceRatio is clipped to 2.5 and returns 1 on short input', () => {
    const trending = Array.from({ length: 500 }, (_, i) => Math.sin(i / 40) * 0.01);
    expect(varianceRatio(trending, 12)).toBe(2.5);
    expect(varianceRatio([0.01, -0.02, 0.03], 12)).toBe(1);
  });

  it('hourlySigma recovers per-hour σ within 10%', () => {
    const sigmaHour = sigma24 / Math.sqrt(24);
    const rng = makeRng(SEED);
    const r = Array.from({ length: 720 }, () => 0.001 + sigmaHour * rng.normal()); // drift is demeaned
    expect(Math.abs(hourlySigma(r) / sigmaHour - 1)).toBeLessThan(0.1);
  });
});

describe('estimateSigma24h', () => {
  it('recovers σ₂₄ₕ within 10% with high confidence on consistent GBM data', () => {
    const r5 = gbmReturns(8640, sigmaStep); // 30 days
    const est = estimateSigma24h({ returns5m: r5.slice(-2016), hourlyReturns: toHourly(r5) }, { ewmaHalfLifeSteps: 288 });
    expect(Math.abs(est.sigma24h / sigma24 - 1)).toBeLessThan(0.1);
    expect(est.sources.ewma5m).toBeDefined();
    expect(est.sources.vrAdj).toBeDefined();
    expect(est.sources.hourly).toBeDefined();
    expect(est.sigma24h).toBeCloseTo(((est.sources.vrAdj as number) + (est.sources.hourly as number)) / 2, 12);
    expect(est.confidence).toBe('high');
    const rec: Record<string, number> = sigmaSourcesRecord(est.sources);
    expect(Object.keys(rec).sort()).toEqual(['ewma5m', 'hourly', 'vr', 'vrAdj']);
    expect(Object.keys(sigmaSourcesRecord({ vrAdj: 0.03 }))).toEqual(['vrAdj']);
  });

  it('is low confidence with < 1 day of 5-minute data', () => {
    const r5 = gbmReturns(200, sigmaStep);
    const est = estimateSigma24h({ returns5m: r5 }, { ewmaHalfLifeSteps: 288 });
    expect(est.confidence).toBe('low');
    expect(est.sources.hourly).toBeUndefined();
    expect(est.sigma24h).toBe(est.sources.vrAdj);
  });

  it('medium with one source; low/medium when the sources disagree', () => {
    const r5 = gbmReturns(2016, sigmaStep);
    expect(estimateSigma24h({ returns5m: r5 }, { ewmaHalfLifeSteps: 288 }).confidence).toBe('medium');
    const rng = makeRng(SEED);
    const hourlyHigh = Array.from({ length: 720 }, () => ((1.6 * sigma24) / Math.sqrt(24)) * rng.normal());
    const low = estimateSigma24h({ returns5m: r5, hourlyReturns: hourlyHigh }, { ewmaHalfLifeSteps: 288 });
    expect(low.disagreement).toBeGreaterThan(0.3);
    expect(low.confidence).toBe('low');
    const hourlyMid = Array.from({ length: 720 }, () => ((1.22 * sigma24) / Math.sqrt(24)) * rng.normal());
    const mid = estimateSigma24h({ returns5m: r5, hourlyReturns: hourlyMid }, { ewmaHalfLifeSteps: 288 });
    expect(mid.disagreement).toBeGreaterThanOrEqual(0.15);
    expect(mid.disagreement).toBeLessThanOrEqual(0.3);
    expect(mid.confidence).toBe('medium');
  });

  it('falls back to the hourly estimate and throws with no data', () => {
    const rng = makeRng(SEED);
    const h = Array.from({ length: 48 }, () => 0.007 * rng.normal());
    const est = estimateSigma24h({ returns5m: [], hourlyReturns: h }, { ewmaHalfLifeSteps: 288 });
    expect(est.sigma24h).toBe(est.sources.hourly);
    expect(est.confidence).toBe('low');
    expect(() => estimateSigma24h({ returns5m: [0.001] }, { ewmaHalfLifeSteps: 288 })).toThrow();
  });
});
