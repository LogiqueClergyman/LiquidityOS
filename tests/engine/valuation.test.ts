import { describe, expect, it } from 'vitest';
import { navUsd, toRawL } from '../../src/engine/clmm.ts';
import type { BookState } from '../../src/engine/contract.ts';
import {
  accrueSwapFees,
  accrueV1Fees,
  exitedV2Range,
  priceFromSwap,
  realizedOutcome,
  sForTick,
  swapInputUsd,
  tickForS,
  v2TickRange,
  type RealizedMarket,
} from '../../src/engine/valuation.ts';
import type { SwapEvent } from '../../src/types.ts';
import { emptyBook, sqrtPriceX96ForS, swapAt } from './fixtures.ts';

const V2 = { Sa: 0.045, Sb: 0.049, L: 100_000 };
const book = (over: Partial<BookState> = {}): BookState => emptyBook({ v2: { ...V2 }, ...over });

describe('swapInputUsd', () => {
  it('values the input leg: USDC in at face value, WHBAR in at the post-swap price', () => {
    expect(swapInputUsd(swapAt(0.047, 1234.5))).toBeCloseTo(1234.5, 6);
    expect(swapInputUsd(swapAt(0.047, -800))).toBeCloseTo(800, 4);
    expect(swapInputUsd({ amount0: '0', amount1: '0', sqrtPriceX96: sqrtPriceX96ForS(0.047) })).toBe(0);
  });
});

describe('ticks and prices', () => {
  it('tickForS / sForTick invert each other; S falls as the tick rises', () => {
    for (const S of [0.01, 0.0465, 0.047, 0.3]) expect(sForTick(tickForS(S))).toBeCloseTo(S, 14);
    expect(tickForS(0.0465)).toBeGreaterThan(tickForS(0.047));
    // research/04 §6.3: tick 76750 ↔ ≈21.5 HBAR per USDC ↔ S ≈ 0.0464
    expect(sForTick(76750)).toBeCloseTo(0.0464, 4);
    const r = v2TickRange(V2);
    expect(r.tickLower).toBeCloseTo(tickForS(0.049), 12);
    expect(r.tickUpper).toBeCloseTo(tickForS(0.045), 12);
    expect(r.tickLower).toBeLessThan(r.tickUpper);
  });

  it('priceFromSwap reads S from sqrtPriceX96', () => {
    expect(priceFromSwap({ sqrtPriceX96: sqrtPriceX96ForS(0.04712) })).toBeCloseTo(0.04712, 12);
    // raw price 2150 (WHBAR raw per USDC raw) → S = 100 / 2150
    const sp = BigInt(Math.round(Math.sqrt(2150) * 2 ** 48)) << 48n;
    expect(priceFromSwap({ sqrtPriceX96: sp.toString() })).toBeCloseTo(100 / 2150, 10);
  });
});

describe('accrueSwapFees', () => {
  const lraw = toRawL(V2.L);
  const share = (L: number) => lraw / (L + lraw);

  it('charges the fee on the input token, only for in-range swaps', () => {
    const swaps = [
      swapAt(0.047, 1000, 4e14), // USDC in, in range
      swapAt(0.0466, -500, 1e14), // WHBAR in ($500), in range, thinner liquidity
      swapAt(0.05, 2000, 4e14), // above Sb: out of range
      swapAt(0.044, -2000, 4e14), // below Sa: out of range
    ];
    const b = book({ feesUsdc: 0.1, feesHbar: 2 });
    const out = accrueSwapFees(b, swaps, 0.0015, 0.75);
    const k = 0.0015 * 0.75;
    expect(out.feesUsdc).toBeCloseTo(0.1 + 1000 * k * share(4e14), 12);
    const hbarIn = Math.round((500 / 0.0466) * 1e8) / 1e8;
    expect(out.feesHbar).toBeCloseTo(2 + hbarIn * k * share(1e14), 12);
    // input untouched; positions unchanged
    expect(b.feesUsdc).toBe(0.1);
    expect(b.feesHbar).toBe(2);
    expect(out.v2).toEqual(b.v2);
    expect(out.v2).not.toBe(b.v2);
  });

  it('earns nothing without a V2 position or when every swap is outside the range', () => {
    const swaps = [swapAt(0.047, 1000)];
    const idle = emptyBook({ hbar: 100, usdc: 10 });
    expect(accrueSwapFees(idle, swaps, 0.0015, 0.75)).toEqual(idle);
    const out = accrueSwapFees(book(), [swapAt(0.0495, 5000), swapAt(0.0449, -5000)], 0.0015, 0.75);
    expect(out.feesUsdc).toBe(0);
    expect(out.feesHbar).toBe(0);
  });

  it('uses the Uniswap rule tickLower ≤ tick < tickUpper', () => {
    const r = v2TickRange(V2);
    const at = (tick: number): SwapEvent => ({ ...swapAt(0.047, 1000), tick });
    const f = (tick: number) => accrueSwapFees(book(), [at(tick)], 0.0015, 0.75).feesUsdc;
    expect(f(Math.ceil(r.tickLower))).toBeGreaterThan(0);
    expect(f(Math.floor(r.tickLower))).toBe(0);
    expect(f(Math.floor(r.tickUpper))).toBeGreaterThan(0);
    expect(f(Math.ceil(r.tickUpper))).toBe(0);
  });
});

describe('accrueV1Fees', () => {
  it('feesUsdc += Σ vol · feeRate · lpShare · ℓ/(L_pool + ℓ)', () => {
    const b = emptyBook({ v1: { L: 5_000 }, feesUsdc: 1 });
    const l = toRawL(5_000);
    const out = accrueV1Fees(b, [100, 250, Number.NaN, -5, 650], 8.7e12, 0.003, 5 / 6);
    expect(out.feesUsdc).toBeCloseTo(1 + 1000 * 0.003 * (5 / 6) * (l / (8.7e12 + l)), 12);
    expect(out.feesHbar).toBe(0);
    expect(accrueV1Fees(emptyBook({ usdc: 5 }), [1000], 8.7e12, 0.003, 5 / 6)).toEqual(emptyBook({ usdc: 5 }));
  });
});

describe('realizedOutcome', () => {
  const realized = (swaps: SwapEvent[], S_end: number, v1 = [0]): RealizedMarket => ({
    swaps,
    v1VolumesUsd: v1,
    v1PoolLraw: 8.7e12,
    S_end,
    feeRate: 0.0015,
    lpShare: 0.75,
    v1FeeRate: 0.003,
    v1LpShare: 5 / 6,
  });

  it('holding the hold tokens gives rel 0 and no fees', () => {
    const o = realizedOutcome(emptyBook({ hbar: 1000, usdc: 40 }), { x: 1000, y: 40 }, realized([swapAt(0.047, 1e4)], 0.05));
    expect(o.rel).toBe(0);
    expect(o.feesUsd).toBe(0);
    expect(o.exitedRange).toBe(false);
    expect(o.holdEnd).toBeCloseTo(1000 * 0.05 + 40, 12);
  });

  it('values the target at S_end plus accrued fees, vs the hold tokens', () => {
    const target = book({ usdc: 3, v1: { L: 2_000 } });
    const hold = { x: 20_000, y: 50 };
    const swaps = [swapAt(0.047, 1000), swapAt(0.0468, -800), swapAt(0.0471, 300)];
    const o = realizedOutcome(target, hold, realized(swaps, 0.0471, [5000]));
    const end = accrueV1Fees(accrueSwapFees(target, swaps, 0.0015, 0.75), [5000], 8.7e12, 0.003, 5 / 6);
    expect(o.navEnd).toBeCloseTo(navUsd(end, 0.0471), 12);
    expect(o.holdEnd).toBeCloseTo(20_000 * 0.0471 + 50, 12);
    expect(o.rel).toBeCloseTo(o.navEnd - o.holdEnd, 12);
    expect(o.feesUsd).toBeCloseTo(end.feesHbar * 0.0471 + end.feesUsdc, 12);
    expect(o.feesUsd).toBeGreaterThan(0);
    expect(o.exitedRange).toBe(false);
    expect(o.endState.feesUsdc).toBe(end.feesUsdc);
  });

  it('flags a range exit from any swap or the end price', () => {
    expect(exitedV2Range(V2, [swapAt(0.047, 1), swapAt(0.0495, 1), swapAt(0.047, 1)], 0.047)).toBe(true);
    expect(exitedV2Range(V2, [swapAt(0.047, 1)], 0.0449)).toBe(true);
    expect(exitedV2Range(V2, [swapAt(0.047, 1)], 0.047)).toBe(false);
    expect(exitedV2Range(undefined, [swapAt(0.1, 1)], 0.1)).toBe(false);
  });

  it('with exitCheck only each step’s closing swap counts (matches the forecast’s close marking)', () => {
    // step 0 = [0, 300): an intra-step spike out of range, closing back inside; step 1 closes inside
    const swaps = [swapAt(0.047, 1, 4e14, 10), swapAt(0.0495, 1, 4e14, 100), swapAt(0.047, 1, 4e14, 250), swapAt(0.0472, 1, 4e14, 400)];
    expect(exitedV2Range(V2, swaps, 0.0472)).toBe(true);
    expect(exitedV2Range(V2, swaps, 0.0472, { startTs: 0, stepSec: 300 })).toBe(false);
    // the spike is the last swap of its step → counted
    const swaps2 = [swapAt(0.047, 1, 4e14, 10), swapAt(0.0495, 1, 4e14, 290), swapAt(0.047, 1, 4e14, 310)];
    expect(exitedV2Range(V2, swaps2, 0.047, { startTs: 0, stepSec: 300 })).toBe(true);
    const r: RealizedMarket = { swaps, v1VolumesUsd: [], v1PoolLraw: 1, S_end: 0.0472, feeRate: 0.0015, lpShare: 0.75, v1FeeRate: 0.003, v1LpShare: 5 / 6, exitCheck: { startTs: 0, stepSec: 300 } };
    expect(realizedOutcome(book(), { x: 0, y: 0 }, r).exitedRange).toBe(false);
  });
});
