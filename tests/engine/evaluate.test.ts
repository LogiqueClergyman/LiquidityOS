import { describe, expect, it } from 'vitest';
import { navUsd, holdingsOf, toRawL } from '../../src/engine/clmm.ts';
import type { BookState, CandidateScore, Evaluation, MarketInputs } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS, ENGINE_VERSION, QUANTILE_LEVELS, defaultSeed, distStats, evaluate, quantileSorted } from '../../src/engine/evaluate.ts';
import type { PathSet } from '../../src/engine/paths.ts';
import { liquidityLookup, simulateTargets } from '../../src/engine/simulate.ts';
import { hashObject } from '../../src/lib/hash.ts';
import { FIX_S, emptyBook, marketFixture, v2Book } from './fixtures.ts';

function score(ev: Evaluation, id: string): CandidateScore {
  const s = ev.scores.find((x) => x.candidateId === id);
  if (!s) throw new Error(`no score for ${id}`);
  return s;
}

function kindOf(ev: Evaluation, id: string): string {
  return ev.candidates.find((c) => c.id === id)?.kind ?? '?';
}

/** Calm, very liquid regime: low σ, high volume, thin active liquidity → LPing should pay. */
const calmMarket = (): MarketInputs => marketFixture({ sigma5m: 0.0006, volumeUsd: 20_000, profile: { constantLraw: 5e13 } });
/** $2,000 idle, half HBAR / half USDC. */
const idleBook = (): BookState => emptyBook({ hbar: 1000 / FIX_S, usdc: 1000 });

describe('liquidityLookup', () => {
  it('is a left-closed step function with flat extension', () => {
    const f = liquidityLookup({ S: [1, 2, 3], Lraw: [10, 20, 30] });
    expect([0.5, 1, 1.5, 2, 2.999, 3, 100].map(f)).toEqual([10, 10, 10, 20, 20, 30, 30]);
    expect(liquidityLookup({ constantLraw: 7 })(123)).toBe(7);
    expect(() => liquidityLookup({ S: [2, 1], Lraw: [1, 1] })).toThrow(/ascending/);
    expect(() => liquidityLookup({ S: [], Lraw: [] })).toThrow();
  });
});

describe('simulateTargets (hand-made paths)', () => {
  // 2 paths × 3 steps. Path 0 stays in [0.048, 0.0525]; path 1 leaves it at every close.
  const ps: PathSet = {
    S: Float64Array.from([0.05, 0.051, 0.052, 0.05, 0.05, 0.04, 0.045, 0.06]),
    vol: Float64Array.from([1000, 2000, 3000, 1000, 1000, 1000]),
    v1vol: Float64Array.from([10, 20, 30, 40, 50, 60]),
    steps: 3,
    paths: 2,
    method: 'gbm',
    driftPerStep: 0,
  };
  const market = marketFixture({ S: 0.05, profile: { S: [0.0505], Lraw: [2e13] } }); // L = 2e13 everywhere (flat)
  market.feeCalibration = 1.5;
  const book = emptyBook({ hbar: 10_000, usdc: 500 }); // hold tokens x0 = 10,000, y0 = 500
  const target: BookState = emptyBook({ hbar: 1_000, usdc: 50, v2: { Sa: 0.048, Sb: 0.0525, L: 50_000 }, v1: { L: 2_000 } });

  it('accrues V2 fees only for in-range closes, V1 fees always, and values vs hold tokens', () => {
    const [r] = simulateTargets(book, market, [target], ps);
    const l2 = toRawL(50_000);
    const l1 = toRawL(2_000);
    const v2share = l2 / (2e13 + l2);
    const v1share = l1 / (market.v1.poolLraw + l1);
    const k2 = 0.0015 * 0.75 * 1.5 * v2share;
    const k1 = market.v1.feeRate * market.v1.lpShare * v1share;
    const fees0 = (1000 + 2000 + 3000) * k2 + 60 * k1;
    const fees1 = 0 + 150 * k1;
    const rel0 = navUsd(target, 0.05) + fees0 - (10_000 * 0.05 + 500);
    const rel1 = navUsd(target, 0.06) + fees1 - (10_000 * 0.06 + 500);
    expect(r!.rel[0]).toBeCloseTo(rel0, 10);
    expect(r!.rel[1]).toBeCloseTo(rel1, 10);
    expect(r!.feesMeanUsd).toBeCloseTo((fees0 + fees1) / 2, 12);
    expect(r!.pExit).toBe(0.5);
    expect(r!.timeInRange).toBe(0.5);
    expect(r!.pFill).toBeUndefined();
  });

  it('feeCalibration override, range-order fill probability, and hold-equivalent target', () => {
    const [a, b] = simulateTargets(book, market, [target, target], ps, { feeCalibration: 0 });
    expect(a!.rel).toEqual(b!.rel);
    const ro: BookState = emptyBook({ v2: { Sa: 0.0502, Sb: 0.055, L: 10_000 } }); // above S0: sell-HBAR range order
    const [r] = simulateTargets(book, market, [ro], ps);
    expect(r!.pFill).toBe(0.5); // path 0 peaks at 0.052 < Sb; path 1 closes at 0.06 ≥ Sb
    expect(r!.pExit).toBe(1); // both paths have closes outside [Sa, Sb]
  });

  it('holding exactly the hold tokens gives rel ≡ 0', () => {
    const h = holdingsOf(book, 0.05);
    const [r] = simulateTargets(book, market, [emptyBook({ hbar: h.x, usdc: h.y })], ps);
    for (const v of r!.rel) expect(Math.abs(v)).toBeLessThan(1e-12);
    expect(r!.feesMeanUsd).toBe(0);
    expect(r!.pExit).toBe(0);
  });
});

describe('distStats', () => {
  it('mean, CVaR5 = mean of worst ⌈5%⌉, 21 linear quantiles', () => {
    const rel = Float64Array.from({ length: 100 }, (_, i) => 99 - i); // 0..99 shuffled order
    const s = distStats(rel);
    expect(s.mean).toBeCloseTo(49.5, 12);
    expect(s.cvar5).toBeCloseTo(2, 12); // mean of 0..4
    expect(s.quantiles).toHaveLength(QUANTILE_LEVELS.length);
    expect(s.quantiles[0]).toBe(0);
    expect(s.quantiles[20]).toBe(99);
    expect(s.quantiles[10]).toBeCloseTo(49.5, 12);
    expect(quantileSorted([0, 10], 0.25)).toBe(2.5);
  });
});

describe('evaluate', () => {
  const market = marketFixture();
  const book = v2Book();

  it('runs DEFAULT_PARAMS with ~16 candidates in < 1.5 s', () => {
    const t0 = performance.now();
    const ev = evaluate(book, market);
    const ms = performance.now() - t0;
    console.log(`evaluate(DEFAULT_PARAMS, ${ev.candidates.length} candidates, ${DEFAULT_PARAMS.paths} paths × ${DEFAULT_PARAMS.horizonSteps} steps): ${ms.toFixed(1)} ms`);
    expect(ev.candidates.length).toBeGreaterThanOrEqual(15);
    expect(ms).toBeLessThan(1500);
  });

  it('is fully deterministic (identical Evaluation hash) and seeded from engineVersion|snapshot', () => {
    const a = evaluate(book, market);
    const b = evaluate(structuredClone(book), structuredClone(market));
    expect(hashObject(a)).toBe(hashObject(b));
    expect(a.engineVersion).toBe(ENGINE_VERSION);
    expect(a.seed).toBe(defaultSeed(book, market));
    expect(a.seed).toMatch(/^[0-9a-f]{64}$/);
    const c = evaluate(book, market, DEFAULT_PARAMS, { seedHex: a.seed });
    expect(hashObject(c)).toBe(hashObject(a));
    const d = evaluate(book, market, DEFAULT_PARAMS, { seedHex: 'ff'.repeat(32) });
    expect(hashObject(d)).not.toBe(hashObject(a));
    expect(d.sigma24h).toBe(a.sigma24h);
  });

  it('produces consistent per-candidate statistics on one shared path set', () => {
    const ev = evaluate(book, market);
    expect(ev.scores.map((s) => s.candidateId)).toEqual(ev.candidates.map((c) => c.id));
    expect(ev.holdId).toBe('HOLD');
    expect(ev.pathMethod).toBe('fhs');
    expect(ev.sigma24h).toBeGreaterThan(0.03);
    expect(ev.sigma24h).toBeLessThan(0.045);
    for (const s of ev.scores.filter((x) => x.feasible)) {
      const q = s.quantiles!;
      expect(q).toHaveLength(21);
      for (let i = 1; i < q.length; i++) expect(q[i]!).toBeGreaterThanOrEqual(q[i - 1]!);
      expect([s.p05, s.p50, s.p95]).toEqual([q[1], q[10], q[19]]);
      expect(s.cvar5RelPnlUsd).toBeLessThanOrEqual(s.p05 + 1e-12);
      expect(s.score).toBeCloseTo(s.meanRelPnlUsd - DEFAULT_PARAMS.lambda * Math.max(0, -s.cvar5RelPnlUsd), 12);
      expect(s.switchCostUsd).toBeCloseTo((s.costItems ?? []).reduce((a, it) => a + it.usd, 0), 12);
      expect(s.targetState).toBeDefined();
    }
    // the book is a ±5% position centred on S → re-centering at ±5% / 100% is the same book (zero cost):
    // common random numbers make the two distributions identical.
    const hold = score(ev, 'HOLD');
    const same = score(ev, 'V2_W5_F100');
    expect(same.switchCostUsd).toBe(0);
    same.quantiles!.forEach((v, i) => expect(v).toBeCloseTo(hold.quantiles![i]!, 9)); // rebuilt L differs by float rounding only
    expect(same.score).toBeCloseTo(hold.score, 9);
    // exit probability falls with width; RESERVE has no range and loses exactly its exit cost
    expect(score(ev, 'V2_W2_F100').pExit).toBeGreaterThan(score(ev, 'V2_W5_F100').pExit);
    expect(score(ev, 'V2_W5_F100').pExit).toBeGreaterThan(score(ev, 'V2_W10_F100').pExit);
    expect(score(ev, 'V2_W20_F100').pExit).toBeLessThan(0.05);
    const res = score(ev, 'RESERVE');
    expect(res.pExit).toBe(0);
    expect(res.meanRelPnlUsd).toBeCloseTo(-res.switchCostUsd, 9);
    expect(res.cvar5RelPnlUsd).toBeCloseTo(-res.switchCostUsd, 9);
    // realistic regime (research/04 §7): ±5% earns ≈40 bp/day but loses ≈24 bp/day vs holding
    expect(hold.expectedFeesUsd / 2000).toBeGreaterThan(0.002);
    expect(hold.expectedFeesUsd / 2000).toBeLessThan(0.008);
    expect(hold.meanRelPnlUsd).toBeLessThan(0);
    expect(hold.cvar5RelPnlUsd / 2000).toBeLessThan(-0.015);
    // feeCalibration scales modeled V2 fees linearly (same paths)
    const ev2 = evaluate(book, { ...market, feeCalibration: 2 }, DEFAULT_PARAMS, { seedHex: ev.seed });
    expect(score(ev2, 'HOLD').expectedFeesUsd).toBeCloseTo(2 * hold.expectedFeesUsd, 9);
  });

  it('recommends HOLD when no candidate beats HOLD by more than the buffer', () => {
    // no volume → LPing only loses (LVR + costs); HOLD (idle book, rel ≡ 0) is best
    const dead = marketFixture({ volumeUsd: 0, v1VolumeUsd: 0 });
    const ev = evaluate(idleBook(), dead);
    expect(ev.bestId).toBe('HOLD');
    expect(ev.recommendation).toBe('HOLD');
    expect(ev.noiseUsd).toBe(0);
    expect(ev.bufferUsd).toBe(DEFAULT_PARAMS.bufferUsdFloor);
    expect(score(ev, 'HOLD').score).toBe(0);
    for (const s of ev.scores) if (s.candidateId !== 'HOLD' && s.feasible) expect(s.score).toBeLessThan(0);

    // a profitable best that does not clear a (huge) buffer is still HOLD
    const calm = evaluate(idleBook(), calmMarket(), { ...DEFAULT_PARAMS, bufferUsdFloor: 1e6 });
    expect(calm.bestId).not.toBe('HOLD');
    expect(score(calm, calm.bestId).score - score(calm, 'HOLD').score).toBeGreaterThan(0);
    expect(calm.recommendation).toBe('HOLD');
  });

  it('switches to a V2 range in a calm, high-volume, thin-liquidity market', () => {
    const ev = evaluate(idleBook(), calmMarket());
    expect(ev.recommendation).toBe('SWITCH');
    expect(kindOf(ev, ev.bestId)).toBe('V2_RANGE');
    const best = score(ev, ev.bestId);
    expect(best.meanRelPnlUsd).toBeGreaterThan(0);
    expect(best.expectedFeesUsd).toBeGreaterThan(best.switchCostUsd);
    expect(best.score - score(ev, 'HOLD').score).toBeGreaterThan(ev.bufferUsd);
    expect(ev.noiseUsd).toBeGreaterThan(0);
    expect(ev.bufferUsd).toBe(Math.max(DEFAULT_PARAMS.bufferUsdFloor, DEFAULT_PARAMS.bufferNoiseMult * ev.noiseUsd));
  });

  it('never picks an infeasible candidate', () => {
    // all-USDC book: selling HBAR via a range order is impossible
    const usdcOnly = emptyBook({ usdc: 2000 });
    const ev = evaluate(usdcOnly, calmMarket());
    for (const id of ['V2_RO_SELL_F50', 'V2_RO_SELL_F100']) {
      const s = score(ev, id);
      expect(s.feasible).toBe(false);
      expect(s.score).toBe(-Infinity);
      expect(s.infeasibleReason).toContain('no HBAR');
      expect(s.targetState).toBeUndefined();
    }
    expect(score(ev, ev.bestId).feasible).toBe(true);

    // dust book: every deployment is infeasible (costs exceed NAV) → HOLD
    const dust = emptyBook({ usdc: 0.05 });
    const ev2 = evaluate(dust, calmMarket());
    const feasible = ev2.scores.filter((s) => s.feasible).map((s) => s.candidateId);
    expect(feasible).toEqual(['HOLD']);
    expect(ev2.bestId).toBe('HOLD');
    expect(ev2.recommendation).toBe('HOLD');
    // infeasible stats serialize as null in canonical JSON (hashable)
    expect(() => hashObject(ev2)).not.toThrow();
  });
});
