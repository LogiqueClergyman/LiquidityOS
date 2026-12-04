import { describe, expect, it } from 'vitest';
import {
  accrueLedger,
  advanceLedger,
  applyTarget,
  bookInRange,
  initialPosition,
  initLedger,
  markLedger,
  parseLedgerState,
  POOL_FEE_RATES,
  withV1PoolLraw,
} from '../../src/book/ledger.ts';
import { holdingsOf, navUsd } from '../../src/engine/clmm.ts';
import type { BookState } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS, evaluate } from '../../src/engine/evaluate.ts';
import { buildCandidates } from '../../src/engine/candidates.ts';
import { accrueSwapFees, accrueV1Fees } from '../../src/engine/valuation.ts';
import type { DataSource } from '../../src/data/source.ts';
import type { SwapEvent } from '../../src/types.ts';
import { FIX_S, FIX_TS, marketFixture, swapAt } from '../engine/fixtures.ts';

const S0 = FIX_S;
const T0 = FIX_TS;

describe('initialPosition', () => {
  it('puts $2,000 fully into a centred ±5% V2 range (NAV = 2000 at S0)', () => {
    const b = initialPosition(S0, T0);
    expect(navUsd(b, S0)).toBeCloseTo(2000, 8);
    expect(b.v2).toBeDefined();
    expect(b.v2!.Sa).toBeCloseTo(S0 * 0.95, 15);
    expect(b.v2!.Sb).toBeCloseTo(S0 * 1.05, 15);
    expect(b.hbar * S0 + b.usdc).toBeLessThan(1e-6); // no idle beyond float dust
    expect(b.v1).toBeUndefined();
    expect(b.costsUsd).toBe(0);
    expect(b.ts).toBe(T0);
  });

  it('has the shape of the engine V2_W5_F100 candidate (same range convention)', () => {
    const b = initialPosition(S0, T0);
    const ids = buildCandidates(b, S0, DEFAULT_PARAMS).map((c) => c.id);
    expect(ids).toContain('V2_W5_F100');
    // The engine's own V2_W5_F100 target from this book at the same S is this very position:
    // same Sa/Sb/L, so the engine sees no exit/mint and no swap (switch cost 0).
    const ev = evaluate(b, marketFixture({ S: S0, n: 300 }), { ...DEFAULT_PARAMS, paths: 50, horizonSteps: 12 });
    const sc = ev.scores.find((s) => s.candidateId === 'V2_W5_F100');
    const t = sc?.targetState;
    expect(t?.v2).toBeDefined();
    expect(t!.v2!.Sa).toBeCloseTo(b.v2!.Sa, 15);
    expect(t!.v2!.Sb).toBeCloseTo(b.v2!.Sb, 15);
    expect(t!.v2!.L / b.v2!.L).toBeCloseTo(1, 12);
    expect(sc!.switchCostUsd).toBe(0);
  });

  it('supports other sizes and widths', () => {
    const b = initialPosition(S0, T0, 500, 0.1);
    expect(navUsd(b, S0)).toBeCloseTo(500, 8);
    expect(b.v2!.Sa).toBeCloseTo(S0 * 0.9, 15);
    expect(() => initialPosition(-1, T0)).toThrow();
    expect(() => initialPosition(S0, T0, 0)).toThrow();
  });
});

describe('initLedger / markLedger', () => {
  it('starts with book = unmanaged = initial position and hold = its tokens', () => {
    const l = initLedger(S0, T0);
    expect(l.book).toEqual(l.unmanaged);
    const h = holdingsOf(l.book, S0);
    expect(l.holdTokens.x).toBeCloseTo(h.x, 9);
    expect(l.holdTokens.y).toBeCloseTo(h.y, 9);
    expect(l.initialNavUsd).toBeCloseTo(2000, 8);
    const m = markLedger(l, S0, T0);
    expect(m.navUsd).toBeCloseTo(2000, 8);
    expect(m.holdNavUsd).toBeCloseTo(2000, 8);
    expect(m.unmanagedNavUsd).toBeCloseTo(2000, 8);
    expect(m.excessVsHoldUsd).toBeCloseTo(0, 8);
    expect(m.feesUsd).toBe(0);
    expect(m.costsUsd).toBe(0);
    expect(m.inRange).toBe(true);
  });

  it('excess math: nav − hold, nav − unmanaged; LVR makes the untouched range lag hold after a move', () => {
    const l = initLedger(S0, T0);
    const up = markLedger(l, S0 * 1.03, T0 + 60);
    expect(up.excessVsHoldUsd).toBeCloseTo(up.navUsd - up.holdNavUsd, 12);
    expect(up.excessVsUnmanagedUsd).toBeCloseTo(0, 12);
    expect(up.excessVsHoldUsd).toBeLessThan(0); // concentrated LP underperforms holding on a move (no fees)
    const down = markLedger(l, S0 * 0.9, T0 + 60);
    expect(down.inRange).toBe(false);
    expect(down.excessVsHoldUsd).toBeLessThan(0);
  });

  it('round-trips through JSON (book_marks.state_json)', () => {
    const l = withV1PoolLraw(initLedger(S0, T0), 8.7e12);
    const back = parseLedgerState(JSON.parse(JSON.stringify(l)));
    expect(back).toEqual(l);
    expect(() => parseLedgerState({ version: 1 })).toThrow();
    expect(() => parseLedgerState(null)).toThrow();
  });
});

describe('fee accrual', () => {
  const inRange: SwapEvent[] = [swapAt(S0, 1000, 4e14, T0 + 10), swapAt(S0 * 1.01, -800, 4e14, T0 + 20), swapAt(S0 * 0.99, 500, 4e14, T0 + 30)];
  const outOfRange: SwapEvent[] = [swapAt(S0 * 1.2, 1000, 4e14, T0 + 40), swapAt(S0 * 0.8, -1000, 4e14, T0 + 50)];

  it('accrues on book and unmanaged only for in-range swaps, using the valuation core', () => {
    const l = initLedger(S0, T0);
    const a = accrueLedger(l, T0 + 3600, { swaps: [...inRange, ...outOfRange], v1VolumesUsd: [] });
    const expected = accrueSwapFees(l.book, inRange, POOL_FEE_RATES.feeRate, POOL_FEE_RATES.lpShare);
    expect(a.book.feesUsdc).toBeCloseTo(expected.feesUsdc, 15);
    expect(a.book.feesHbar).toBeCloseTo(expected.feesHbar, 15);
    expect(a.book.feesUsdc).toBeGreaterThan(0);
    expect(a.book.feesHbar).toBeGreaterThan(0);
    expect(a.unmanaged.feesUsdc).toBeCloseTo(a.book.feesUsdc, 15);
    expect(a.lastTs).toBe(T0 + 3600);
    expect(a.book.ts).toBe(T0 + 3600);
    // Out-of-range swaps alone earn nothing.
    const b = accrueLedger(l, T0 + 3600, { swaps: outOfRange, v1VolumesUsd: [] });
    expect(b.book.feesUsdc).toBe(0);
    expect(b.book.feesHbar).toBe(0);
    // Hold earns nothing; lifetime fees reported at the mark price.
    const m = markLedger(a, S0, T0 + 3600);
    expect(m.feesUsd).toBeCloseTo(a.book.feesHbar * S0 + a.book.feesUsdc, 12);
    expect(m.navUsd - m.holdNavUsd).toBeCloseTo(m.feesUsd, 9); // at S0 the range is worth exactly the hold tokens
  });

  it('only uses swaps inside [lastTs, t1) and never goes back in time', () => {
    const l = initLedger(S0, T0 + 15);
    const a = accrueLedger(l, T0 + 25, { swaps: inRange, v1VolumesUsd: [] }); // only the swap at T0+20
    const expected = accrueSwapFees(l.book, [inRange[1] as SwapEvent], POOL_FEE_RATES.feeRate, POOL_FEE_RATES.lpShare);
    expect(a.book.feesHbar).toBeCloseTo(expected.feesHbar, 15);
    expect(a.book.feesUsdc).toBe(0);
    expect(() => accrueLedger(a, T0, { swaps: [], v1VolumesUsd: [] })).toThrow();
  });

  it('accrues V1 fees from realized volumes with the snapshot pool-160 liquidity', () => {
    const l = initLedger(S0, T0);
    const v1Book: BookState = { ...l.book, v1: { L: 1000 } };
    delete v1Book.v2;
    const l2 = { ...l, book: v1Book };
    expect(() => accrueLedger(l2, T0 + 600, { swaps: [], v1VolumesUsd: [100, 200] })).toThrow(/v1PoolLraw/);
    const a = accrueLedger(withV1PoolLraw(l2, 8.7e12), T0 + 600, { swaps: [], v1VolumesUsd: [100, 200] });
    const expected = accrueV1Fees(v1Book, [100, 200], 8.7e12, POOL_FEE_RATES.v1FeeRate, POOL_FEE_RATES.v1LpShare);
    expect(a.book.feesUsdc).toBeCloseTo(expected.feesUsdc, 15);
    expect(a.book.feesUsdc).toBeGreaterThan(0);
    expect(bookInRange(v1Book, S0 * 2)).toBe(true);
  });

  it('advanceLedger reads swaps from a DataSource for [lastTs, t1)', async () => {
    const calls: Array<[number, number]> = [];
    const src: DataSource = {
      now: () => T0 + 3600,
      market: async () => {
        throw new Error('not used');
      },
      swapsBetween: async (a, b) => {
        calls.push([a, b]);
        return inRange.filter((s) => s.ts >= a && s.ts < b);
      },
      priceAt: async () => S0,
      v1VolumesBetween: async () => {
        throw new Error('no V1 position: must not be read');
      },
    };
    const l = initLedger(S0, T0);
    const a = await advanceLedger(l, src, T0 + 3600);
    expect(calls).toEqual([[T0, T0 + 3600]]);
    expect(a.book.feesUsdc).toBeGreaterThan(0);
    const same = await advanceLedger(a, src, T0 + 3600);
    expect(same).toEqual(a);
    expect(calls).toHaveLength(1);
  });
});

describe('applyTarget', () => {
  it('switches the book only; benchmarks unchanged; costs and lifetime fees stay consistent', () => {
    const l0 = initLedger(S0, T0);
    const l = accrueLedger(l0, T0 + 3600, { swaps: [swapAt(S0, 2000, 4e14, T0 + 5)], v1VolumesUsd: [] });
    const S = S0 * 1.02;
    const ev = evaluate(l.book, marketFixture({ S, n: 300 }), { ...DEFAULT_PARAMS, paths: 50, horizonSteps: 12 });
    const target = ev.scores.find((s) => s.candidateId === 'V2_W10_F100')?.targetState;
    expect(target).toBeDefined();
    const before = markLedger(l, S, T0 + 3600);
    const a = applyTarget(l, target!, T0 + 3600);
    const after = markLedger(a, S, T0 + 3600);
    expect(a.unmanaged).toEqual(l.unmanaged);
    expect(a.holdTokens).toEqual(l.holdTokens);
    expect(after.holdNavUsd).toBe(before.holdNavUsd);
    expect(after.unmanagedNavUsd).toBe(before.unmanagedNavUsd);
    expect(a.switches).toBe(1);
    expect(a.book.v2!.Sa).toBeCloseTo(S * 0.9, 12);
    // Costs: the NAV drop equals the transition cost, and cumulative costs grow by it.
    const cost = ev.scores.find((s) => s.candidateId === 'V2_W10_F100')!.switchCostUsd;
    expect(cost).toBeGreaterThan(0);
    expect(after.costsUsd).toBeCloseTo(before.costsUsd + cost, 9);
    expect(before.navUsd - after.navUsd).toBeCloseTo(cost, 6);
    // Uncollected fees moved to idle by the target, but lifetime fees are unchanged.
    expect(a.book.feesHbar + a.book.feesUsdc).toBe(0);
    expect(after.feesUsd).toBeCloseTo(before.feesUsd, 12);
    expect(() => applyTarget(a, { ...target!, costsUsd: 0 }, T0 + 3600)).toThrow(/costsUsd/);
  });
});
