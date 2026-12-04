import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { makeRng, seedWords } from '../../src/engine/prng.ts';

const seedA = createHash('sha256').update('engine-v1|snapshot-a').digest('hex');
const seedB = createHash('sha256').update('engine-v1|snapshot-b').digest('hex');

describe('xoshiro128** PRNG', () => {
  it('matches the reference vector for state {1,2,3,4}', () => {
    const r = makeRng('00000001000000020000000300000004');
    expect([r.nextUint32(), r.nextUint32(), r.nextUint32()]).toEqual([11520, 0, 5927040]);
  });

  it('is deterministic for the same seed and differs across seeds', () => {
    const a1 = makeRng(seedA);
    const a2 = makeRng(seedA);
    const b = makeRng(seedB);
    const s1 = Array.from({ length: 50 }, () => a1.normal());
    const s2 = Array.from({ length: 50 }, () => a2.normal());
    const s3 = Array.from({ length: 50 }, () => b.normal());
    expect(s1).toEqual(s2);
    expect(s1).not.toEqual(s3);
  });

  it('uses only the first 32 hex chars, accepts 0x and pads short seeds', () => {
    expect(seedWords(seedA)).toEqual(seedWords(seedA.slice(0, 32) + 'ffff'));
    expect(seedWords('0x' + seedA)).toEqual(seedWords(seedA));
    expect(seedWords('ab')).toEqual([0xab000000, 0, 0, 0]);
    expect(() => seedWords('xyz')).toThrow();
  });

  it('perturbs an all-zero seed into a valid non-zero state', () => {
    const w = seedWords('0'.repeat(64));
    expect(w.some((v) => v !== 0)).toBe(true);
    const r = makeRng('');
    const vals = Array.from({ length: 10 }, () => r.nextUint32());
    expect(vals.some((v) => v !== 0)).toBe(true);
    expect(makeRng('').uniform()).toBe(makeRng('00').uniform());
  });

  it('uniform() in [0,1) with mean ≈ 1/2 and var ≈ 1/12', () => {
    const r = makeRng(seedA);
    const n = 200_000;
    let s = 0;
    let s2 = 0;
    let min = 1;
    let max = 0;
    for (let i = 0; i < n; i++) {
      const u = r.uniform();
      s += u;
      s2 += u * u;
      if (u < min) min = u;
      if (u > max) max = u;
    }
    const mean = s / n;
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(1);
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.005);
    expect(Math.abs(s2 / n - mean * mean - 1 / 12)).toBeLessThan(0.002);
  });

  it('normal() has mean ≈ 0, variance ≈ 1 and plausible tails', () => {
    const r = makeRng(seedB);
    const n = 200_000;
    let s = 0;
    let s2 = 0;
    let s4 = 0;
    for (let i = 0; i < n; i++) {
      const z = r.normal();
      s += z;
      s2 += z * z;
      s4 += z ** 4;
    }
    const mean = s / n;
    const v = s2 / n - mean * mean;
    expect(Math.abs(mean)).toBeLessThan(0.01);
    expect(Math.abs(v - 1)).toBeLessThan(0.015);
    expect(Math.abs(s4 / n - 3)).toBeLessThan(0.1); // kurtosis of a normal
  });

  it('int(n) covers [0,n) roughly uniformly and validates n', () => {
    const r = makeRng(seedA);
    const counts = new Array<number>(7).fill(0);
    for (let i = 0; i < 70_000; i++) {
      const k = r.int(7);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(500);
    expect(() => r.int(0)).toThrow();
    expect(() => r.int(2.5)).toThrow();
  });
});
