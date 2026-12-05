import { describe, expect, it } from 'vitest';
import type { PolicyHistory } from '../../src/agentic/contract.ts';
import { makePaths7d } from '../../src/earn/policy/paths7d.ts';
import { devSnapshot, syntheticSnapshot } from '../agentic/analysis-fixture.ts';

function truncate(h: PolicyHistory, rows: number): PolicyHistory {
  const cut = <T>(a: T[]) => a.slice(-rows);
  return { ...h, sRet: cut(h.sRet), rRet: cut(h.rRet), vol: { 'v2:9': cut(h.vol['v2:9']), 'v1:160': cut(h.vol['v1:160']), 'v2:2': cut(h.vol['v2:2']), 'v1:156': cut(h.vol['v1:156']) } };
}

function meanSe(x: number[]): { m: number; se: number } {
  const m = x.reduce((a, b) => a + b, 0) / x.length;
  const v = x.reduce((a, b) => a + (b - m) * (b - m), 0) / (x.length - 1);
  return { m, se: Math.sqrt(v / x.length) };
}

describe('makePaths7d (research 16 model F)', () => {
  const dev = devSnapshot();
  const S0 = dev.market.base.S;
  const R0 = dev.market.R;

  it('is deterministic for a seed and changes with the seed', () => {
    const o = { S0, R0, horizonSteps: 288, paths: 50, seedHex: '0123456789abcdef0123456789abcdef' };
    const a = makePaths7d(dev.history, o);
    const b = makePaths7d(dev.history, o);
    const c = makePaths7d(dev.history, { ...o, seedHex: 'fedcba9876543210fedcba9876543210' });
    expect(Buffer.from(a.S.buffer).equals(Buffer.from(b.S.buffer))).toBe(true);
    expect(Buffer.from(a.R.buffer).equals(Buffer.from(b.R.buffer))).toBe(true);
    expect(Array.from(a.idx)).toEqual(Array.from(b.idx));
    expect(Buffer.from(a.R.buffer).equals(Buffer.from(c.R.buffer))).toBe(false);
    expect(a.meta.historyDays).toBeCloseTo(8639 / 288, 9); // the fixture holds 30 d minus one row
    expect(a.meta.meanBlockH).toBe(24);
  });

  it('S and R are martingales over 7 days (jump overlay compensated)', () => {
    const N = 4000;
    const T = 2016;
    const ps = makePaths7d(dev.history, { S0, R0, horizonSteps: T, paths: N, seedHex: '9e3779b97f4a7c15f39cc0605cedc834' });
    const sT: number[] = [];
    const rT: number[] = [];
    for (let p = 0; p < N; p++) {
      sT.push((ps.S[p * (T + 1) + T] as number) / S0);
      rT.push((ps.R[p * (T + 1) + T] as number) / R0);
    }
    const s = meanSe(sT);
    const r = meanSe(rT);
    expect(Math.abs(s.m - 1)).toBeLessThan(3.5 * s.se + 1e-3);
    expect(Math.abs(r.m - 1)).toBeLessThan(3.5 * r.se + 1e-3);
    expect(ps.meta.jumpPerWeek).toBeCloseTo(7 / 90, 12);
  });

  it('history length: < 1 day throws, < 14 days notes the fallback', () => {
    const o = { S0, R0, horizonSteps: 288, paths: 10, seedHex: '01' };
    expect(() => makePaths7d(truncate(dev.history, 200), o)).toThrow(/1 day/);
    const short = makePaths7d(truncate(dev.history, 7 * 288), o);
    expect(short.notes.join(' ')).toMatch(/fallback/);
    expect(short.meta.historyDays).toBeCloseTo(7, 6);
    expect(makePaths7d(truncate(dev.history, 14 * 288), o).notes).toEqual([]);
  });

  it('targets the EWMA hourly σ; volumes carry their price series k; scenario multipliers scale σ only', () => {
    const syn = syntheticSnapshot({ days: 30, sigmaSDay: 0.035, sigmaRDay: 0.014 });
    const o = { S0: syn.market.base.S, R0: syn.market.R, horizonSteps: 288, paths: 2000, seedHex: 'abcdef' };
    const a = makePaths7d(syn.history, o);
    expect(a.meta.sigmaR24h).toBeGreaterThan(1.4 * 0.75);
    expect(a.meta.sigmaR24h).toBeLessThan(1.4 * 1.25);
    expect(a.meta.sigmaS24h).toBeGreaterThan(3.5 * 0.75);
    expect(a.meta.sigmaS24h).toBeLessThan(3.5 * 1.25);
    // filtered volumes: constant 300 USD history × k_R
    expect(a.volRows['v2:2'][5]).toBeCloseTo(300 * a.meta.kR, 9);
    expect(a.volRows['v2:9'][5]).toBeCloseTo(2000 * a.meta.kS, 9);
    const b = makePaths7d(syn.history, { ...o, scenario: { rVolMult: 2 } });
    expect(b.meta.kR).toBeCloseTo(2 * a.meta.kR, 12);
    expect(b.meta.sigmaR24h).toBeCloseTo(2 * a.meta.sigmaR24h, 9);
    expect(b.volRows['v2:2'][5]).toBeCloseTo(a.volRows['v2:2'][5]!, 12);
    // horizon variance of log R scales ≈ ×4 (jumps excluded from the comparison by using medians of |log R_T|)
    const med = (ps: typeof a) => {
      const x: number[] = [];
      for (let p = 0; p < ps.N; p++) x.push(Math.abs(Math.log((ps.R[p * (ps.T + 1) + ps.T] as number) / o.R0)));
      return x.sort((u, v) => u - v)[Math.floor(x.length / 2)]!;
    };
    expect(med(b) / med(a)).toBeGreaterThan(1.7);
    expect(med(b) / med(a)).toBeLessThan(2.3);
  });
});
