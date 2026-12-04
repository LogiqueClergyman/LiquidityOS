import { describe, expect, it } from 'vitest';
import { buildCandidates, targetStateFor } from '../../src/engine/candidates.ts';
import { amountsV2, holdingsOf, liquidityForCapital, navUsd, valueV2 } from '../../src/engine/clmm.ts';
import type { BookState, Candidate, EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_COSTS, swapFeeAndImpactUsd, transitionCost } from '../../src/engine/costs.ts';
import { gbmPaths } from '../../src/engine/paths.ts';
import { makeRng } from '../../src/engine/prng.ts';

const S = 0.05;
const PARAMS: EngineParams = {
  horizonSteps: 288,
  paths: 2000,
  blockLen: 12,
  widths: [0.02, 0.05, 0.1, 0.2],
  deployFractions: [0.5, 1],
  rangeOrderWidthPct: 0.05,
  lambda: 1,
  bufferUsdFloor: 0.5,
  bufferNoiseMult: 3,
  reserveFloorUsd: 5,
  ewmaHalfLifeSteps: 288,
};

function book(over: Partial<BookState> = {}): BookState {
  return { ts: 1_800_000_000, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, ...over };
}

function cand(id: string, list: Candidate[]): Candidate {
  const c = list.find((x) => x.id === id);
  if (!c) throw new Error(`candidate ${id} not found`);
  return c;
}

const labels = (items: Array<{ label: string }>) => items.map((i) => i.label);

describe('transitionCost', () => {
  it('is zero for identical states (HOLD)', () => {
    const b = book({ hbar: 1000, usdc: 50, v2: { Sa: 0.045, Sb: 0.055, L: 300 }, v1: { L: 20 }, feesHbar: 1 });
    const c = transitionCost(b, structuredClone(b), S);
    expect(c.usd).toBe(0);
    expect(c.items).toEqual([]);
    expect(c.swapUsd).toBe(0);
  });

  it('new two-sided V2 from all-HBAR: mint + mint fee + USDC approval + one swap', () => {
    const from = book({ hbar: 20_000 });
    const pos = liquidityForCapital(S, S * 0.95, S * 1.05, 1000);
    const to = book({ hbar: 20_000 - pos.x - pos.y / S, v2: { Sa: S * 0.95, Sb: S * 1.05, L: pos.L } });
    const c = transitionCost(from, to, S, DEFAULT_COSTS, 0.05);
    expect(labels(c.items).slice(0, 3)).toEqual(['V2 mint', 'V2 protocol mint fee', 'USDC approval (V2 mint)']);
    expect(c.items.filter((i) => i.label.startsWith('rebalancing swap'))).toHaveLength(1);
    expect(c.items).toHaveLength(4);
    expect(c.swapUsd).toBeCloseTo(pos.y, 9);
    const gasHbar = 1.36 + 1.07 + 1.07 + 0.4;
    expect(c.usd).toBeCloseTo(gasHbar * 0.05 + swapFeeAndImpactUsd(pos.y, DEFAULT_COSTS), 12);
    expect(c.items.find((i) => i.label === 'V2 mint')?.hbar).toBe(1.36);
  });

  it('re-centering V2: exit + mint + fee + approval, swap counted once', () => {
    const old = { Sa: 0.04, Sb: 0.048, L: 5000 }; // price above range: all USDC
    const from = book({ v2: old, feesUsdc: 0.3 });
    const oldVal = valueV2(old, S) + 0.3;
    const pos = liquidityForCapital(S, S * 0.9, S * 1.1, oldVal);
    const to = book({ v2: { Sa: S * 0.9, Sb: S * 1.1, L: pos.L } });
    const c = transitionCost(from, to, S);
    expect(labels(c.items)).toEqual([
      'V2 exit (decrease + collect + unwrap)',
      'V2 mint',
      'V2 protocol mint fee',
      'USDC approval (V2 mint)',
      expect.stringContaining('rebalancing swap'),
    ]);
    expect(c.swapUsd).toBeCloseTo(pos.x * S, 9);
  });

  it('swap cost = gas + notional·(fee + impact)', () => {
    const from = book({ usdc: 1000 });
    const to = book({ hbar: 10_000, usdc: 500 }); // $500 USDC→HBAR at S=0.05
    const c = transitionCost(from, to, S, DEFAULT_COSTS, 0.05);
    expect(c.swapUsd).toBeCloseTo(500, 9);
    expect(c.usd).toBeCloseTo(0.4 * 0.05 + 500 * (0.0015 + 0.0002 * 0.5), 12);
    expect(c.items).toHaveLength(1);
  });

  it('single-sided range order needs no approval and no swap', () => {
    const from = book({ hbar: 10_000 });
    const pos = liquidityForCapital(S, S * 1.001, S * 1.05, 400);
    const to = book({ hbar: 10_000 - pos.x, v2: { Sa: S * 1.001, Sb: S * 1.05, L: pos.L } });
    const c = transitionCost(from, to, S);
    expect(labels(c.items)).toEqual(['V2 mint', 'V2 protocol mint fee']);
    expect(c.swapUsd).toBe(0);
  });

  it('V1: add charges add + USDC approval; remove charges remove + LP approval', () => {
    const idle = book({ hbar: 10_000, usdc: 500 });
    const withV1 = book({ hbar: 0, usdc: 0, v1: { L: 500 / Math.sqrt(S) } }); // x = 10,000, y = 500
    const add = transitionCost(idle, withV1, S);
    expect(labels(add.items)).toEqual(['V1 add liquidity', 'USDC approval (V1 add)']);
    const rem = transitionCost(withV1, idle, S);
    expect(labels(rem.items)).toEqual(['V1 remove liquidity', 'LP-token approval (V1 remove)']);
    expect(rem.usd).toBeCloseTo((4.29 + 1.07) * S, 12);
  });
});

describe('buildCandidates', () => {
  it('lists HOLD first, no RESERVE without a position, then V1, V2 widths × fractions, range orders', () => {
    const list = buildCandidates(book({ hbar: 10_000, usdc: 500 }), S, PARAMS);
    expect(list.map((c) => c.id)).toEqual([
      'HOLD',
      'V1_FULL_F50',
      'V1_FULL_F100',
      'V2_W2_F50',
      'V2_W2_F100',
      'V2_W5_F50',
      'V2_W5_F100',
      'V2_W10_F50',
      'V2_W10_F100',
      'V2_W20_F50',
      'V2_W20_F100',
      'V2_RO_SELL_F50',
      'V2_RO_SELL_F100',
      'V2_RO_BUY_F50',
      'V2_RO_BUY_F100',
    ]);
    expect(cand('V2_W5_F100', list)).toMatchObject({ kind: 'V2_RANGE', widthPct: 0.05, deployFraction: 1 });
    expect(cand('V2_RO_SELL_F50', list)).toMatchObject({ kind: 'V2_RANGE_ORDER', side: 'sell-hbar-above', deployFraction: 0.5 });
    expect(cand('V2_RO_BUY_F100', list)).toMatchObject({ kind: 'V2_RANGE_ORDER', side: 'buy-hbar-below' });
    expect(cand('HOLD', list).deployFraction).toBe(0);
  });

  it('adds RESERVE second when the book has a position and describes it in HOLD', () => {
    const b = book({ hbar: 100, usdc: 10, v2: { Sa: 0.045, Sb: 0.055, L: 300 } });
    const list = buildCandidates(b, S, PARAMS);
    expect(list[0]?.id).toBe('HOLD');
    expect(list[1]?.id).toBe('RESERVE');
    expect(list).toHaveLength(16);
    expect(list[0]?.description).toContain('in range');
    expect(list[0]?.deployFraction).toBeGreaterThan(0);
  });
});

describe('targetStateFor', () => {
  const idleBook = book({ hbar: 20_000, usdc: 200 }); // NAV $1,200

  it('HOLD returns the book unchanged at zero cost', () => {
    const b = book({ hbar: 1, usdc: 2, v2: { Sa: 0.04, Sb: 0.06, L: 10 }, feesHbar: 0.5 });
    const r = targetStateFor(cand('HOLD', buildCandidates(b, S, PARAMS)), b, S, PARAMS);
    expect(r).toMatchObject({ feasible: true, costUsd: 0, costItems: [] });
    expect(r.state).toEqual(b);
    expect(r.state).not.toBe(b);
  });

  it('V2_W5_F100 deploys NAV − reserve, preserves NAV net of costs, pays from USDC first', () => {
    const list = buildCandidates(idleBook, S, PARAMS);
    const r = targetStateFor(cand('V2_W5_F100', list), idleBook, S, PARAMS);
    expect(r.feasible).toBe(true);
    const nav0 = navUsd(idleBook, S);
    expect(r.deployedUsd).toBeCloseTo(nav0 - PARAMS.reserveFloorUsd, 9);
    expect(valueV2(r.state.v2!, S)).toBeCloseTo(nav0 - PARAMS.reserveFloorUsd, 9);
    expect(r.state.v2!.Sa).toBeCloseTo(S * 0.95, 15);
    expect(r.state.v2!.Sb).toBeCloseTo(S * 1.05, 15);
    expect(navUsd(r.state, S)).toBeCloseTo(nav0 - r.costUsd, 9);
    expect(r.state.costsUsd).toBeCloseTo(r.costUsd, 12);
    expect(r.state.hbar).toBeGreaterThanOrEqual(0);
    expect(r.state.usdc).toBeGreaterThanOrEqual(0);
    expect(labels(r.costItems)).toContain('USDC approval (V2 mint)');
    expect(r.costItems.filter((i) => i.label.startsWith('rebalancing swap'))).toHaveLength(1);
    // 20,000 HBAR + $200 → position needs ≈ half in USDC: swap ≈ $395 HBAR→USDC; idle USDC left ≈ reserve − costs
    expect(r.swapUsd).toBeGreaterThan(350);
  });

  it('half deployment keeps the rest idle', () => {
    const r = targetStateFor(cand('V1_FULL_F50', buildCandidates(idleBook, S, PARAMS)), idleBook, S, PARAMS);
    expect(r.feasible).toBe(true);
    expect(r.deployedUsd).toBeCloseTo((1200 - 5) * 0.5, 9);
    expect(r.state.v1!.L).toBeGreaterThan(0);
    expect(navUsd(r.state, S)).toBeCloseTo(1200 - r.costUsd, 9);
    // the position needs $298.75 of USDC; only the $98.75 shortfall is swapped (rest stays idle HBAR)
    expect(r.swapUsd).toBeCloseTo(98.75, 9);
    expect(r.state.usdc).toBeCloseTo(0, 9);
  });

  it('range orders are infeasible without the needed token', () => {
    const allUsdc = book({ usdc: 500 });
    const allHbar = book({ hbar: 10_000 });
    const sellNoHbar = targetStateFor(cand('V2_RO_SELL_F100', buildCandidates(allUsdc, S, PARAMS)), allUsdc, S, PARAMS);
    expect(sellNoHbar.feasible).toBe(false);
    expect(sellNoHbar.reason).toContain('no HBAR');
    expect(sellNoHbar.state).toEqual(allUsdc);
    const buyNoUsdc = targetStateFor(cand('V2_RO_BUY_F100', buildCandidates(allHbar, S, PARAMS)), allHbar, S, PARAMS);
    expect(buyNoUsdc.feasible).toBe(false);
    expect(buyNoUsdc.reason).toContain('no USDC');
    // a few cents of the needed token is still < $1
    const dust = book({ usdc: 500, hbar: 10 }); // $0.50 of HBAR
    expect(targetStateFor(cand('V2_RO_SELL_F100', buildCandidates(dust, S, PARAMS)), dust, S, PARAMS).feasible).toBe(false);
  });

  it('range orders use only the needed token (no swap) and sit beyond S', () => {
    const b = book({ hbar: 4_000, usdc: 300 }); // $200 HBAR, $300 USDC
    const list = buildCandidates(b, S, PARAMS);
    const sell = targetStateFor(cand('V2_RO_SELL_F100', list), b, S, PARAMS);
    expect(sell.feasible).toBe(true);
    expect(sell.state.v2!.Sa).toBeGreaterThan(S);
    expect(sell.state.v2!.Sb).toBeCloseTo(S * 1.05, 15);
    expect(amountsV2(sell.state.v2!, S).y).toBe(0);
    expect(sell.deployedUsd).toBeCloseTo(200, 9); // capped by HBAR value
    expect(sell.swapUsd).toBe(0);
    expect(sell.state.hbar).toBeCloseTo(0, 9);
    expect(sell.state.usdc).toBeCloseTo(300 - sell.costUsd, 9); // costs paid from USDC
    expect(labels(sell.costItems)).toEqual(['V2 mint', 'V2 protocol mint fee']);

    const buy = targetStateFor(cand('V2_RO_BUY_F50', list), b, S, PARAMS);
    expect(buy.feasible).toBe(true);
    expect(buy.state.v2!.Sb).toBeLessThan(S);
    expect(amountsV2(buy.state.v2!, S).x).toBe(0);
    expect(buy.deployedUsd).toBeCloseTo((500 - 5) * 0.5, 9);
    expect(buy.state.hbar).toBe(4_000);
    expect(labels(buy.costItems)).toEqual(['V2 mint', 'V2 protocol mint fee', 'USDC approval (V2 mint)']);
  });

  it('exiting collects fees into idle tokens (RESERVE)', () => {
    const pos = { Sa: 0.045, Sb: 0.055, L: 3000 };
    const b = book({ hbar: 10, usdc: 5, v2: pos, feesHbar: 2, feesUsdc: 0.25 });
    const r = targetStateFor(cand('RESERVE', buildCandidates(b, S, PARAMS)), b, S, PARAMS);
    expect(r.feasible).toBe(true);
    const h = holdingsOf(b, S);
    expect(r.state.v2).toBeUndefined();
    expect(r.state.feesHbar).toBe(0);
    expect(r.state.feesUsdc).toBe(0);
    expect(r.state.hbar).toBeCloseTo(h.x, 9); // costs paid from USDC
    expect(r.state.usdc).toBeCloseTo(h.y - r.costUsd, 9);
    expect(labels(r.costItems)).toEqual(['V2 exit (decrease + collect + unwrap)']);
  });

  it('pays from HBAR when USDC is short, and caps deployment so costs fit', () => {
    const p0 = { ...PARAMS, reserveFloorUsd: 0 };
    const b = book({ hbar: 20_000 }); // $1,000, all HBAR
    const r = targetStateFor(cand('V2_RO_SELL_F100', buildCandidates(b, S, p0)), b, S, p0);
    expect(r.feasible).toBe(true);
    expect(r.deployedUsd).toBeLessThan(1000);
    expect(r.state.usdc).toBe(0);
    expect(r.state.hbar).toBeGreaterThan(0);
    expect(navUsd(r.state, S)).toBeCloseTo(1000 - r.costUsd, 9);
  });

  it('is infeasible when NAV cannot cover the costs', () => {
    const tiny = book({ usdc: 0.05 });
    const p0 = { ...PARAMS, reserveFloorUsd: 0 };
    const r = targetStateFor(cand('V2_W5_F100', buildCandidates(tiny, S, p0)), tiny, S, p0);
    expect(r.feasible).toBe(false);
    expect(r.state).toEqual(tiny);
  });
});

describe('cross-check: zero-drift GBM, no fees → E[V_LP − V_HODL] ≈ −E[∫LVR]', () => {
  it('±5% V2 over 24 h at σ₂₄ₕ = 3.6%', () => {
    const sigma = 0.036 / Math.sqrt(288);
    const steps = 288;
    const paths = 4000;
    const Sp = gbmPaths(S, sigma, steps, paths, makeRng('c0ffee'.repeat(6)));
    const pos = liquidityForCapital(S, S * 0.95, S * 1.05, 1000);
    const v2 = { Sa: S * 0.95, Sb: S * 1.05, L: pos.L };
    let rel = 0;
    let lvr = 0;
    for (let p = 0; p < paths; p++) {
      const b = p * (steps + 1);
      for (let t = 0; t < steps; t++) {
        const St = Sp[b + t] as number;
        if (St > v2.Sa && St < v2.Sb) lvr += ((sigma * sigma) / 4) * v2.L * Math.sqrt(St);
      }
      const ST = Sp[b + steps] as number;
      rel += valueV2(v2, ST) - (pos.x * ST + pos.y);
    }
    rel /= paths;
    lvr /= paths;
    expect(lvr).toBeGreaterThan(3); // ≈ 66 bp/day × time in range on $1,000
    expect(Math.abs(rel + lvr) / lvr).toBeLessThan(0.1);
  });
});
