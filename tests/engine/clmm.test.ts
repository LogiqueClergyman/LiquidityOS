import { describe, expect, it } from 'vitest';
import {
  amountsV1,
  amountsV2,
  fromRawL,
  holdingsOf,
  liquidityForCapital,
  liquidityV1ForCapital,
  navUsd,
  toRawL,
  v1PoolLraw,
  valueV1,
  valueV2,
} from '../../src/engine/clmm.ts';
import type { BookState } from '../../src/engine/contract.ts';
import { makePool, positionAmounts, usdPerHbarAtTick, v3 } from '../../src/engine/uniswap.ts';

const USDC = { evm: '0x000000000000000000000000000000000006f89a', decimals: 6 };
const WHBAR = { evm: '0x0000000000000000000000000000000000163b5a', decimals: 8 };

function relErr(a: number, b: number): number {
  if (a === b) return 0;
  return Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b));
}

function sdkPool(tick: number) {
  return makePool({
    chainId: 295,
    token0: USDC,
    token1: WHBAR,
    fee: 1500,
    tickSpacing: 30,
    sqrtPriceX96: v3.TickMath.getSqrtRatioAtTick(tick).toString(),
    liquidity: '360000000000000',
    tick,
  });
}

describe('V2 amounts vs Uniswap SDK (USDC(6)/WHBAR(8))', () => {
  // S ≈ 0.0463 USD/HBAR ↔ tick ≈ 76,7xx (ticks run opposite to S)
  const tick0 = 76_770;
  const tickLower = 76_260; // higher S bound (Sb)
  const tickUpper = 77_280; // lower S bound (Sa)
  const Lraw = 10n ** 14n;
  const Sa = usdPerHbarAtTick(tickUpper, 6, 8);
  const Sb = usdPerHbarAtTick(tickLower, 6, 8);
  const L = fromRawL(Lraw);

  for (const [label, tick] of [
    ['in range', tick0],
    ['price below range (S < Sa) → all HBAR', 77_500],
    ['price above range (S > Sb) → all USDC', 76_000],
  ] as const) {
    it(label, () => {
      const pool = sdkPool(tick);
      const sdk = positionAmounts(pool, tickLower, tickUpper, Lraw);
      const S = usdPerHbarAtTick(tick, 6, 8);
      const f = amountsV2({ Sa, Sb, L }, S);
      const sdkY = Number(sdk.amount0) / 1e6; // USDC
      const sdkX = Number(sdk.amount1) / 1e8; // HBAR
      if (sdkX === 0) expect(f.x).toBe(0);
      else expect(relErr(f.x, sdkX)).toBeLessThan(1e-6);
      if (sdkY === 0) expect(f.y).toBe(0);
      else expect(relErr(f.y, sdkY)).toBeLessThan(1e-6);
      expect(Sa).toBeLessThan(Sb);
    });
  }

  it('Sa/Sb ordering matches the tick inversion', () => {
    expect(usdPerHbarAtTick(tick0, 6, 8)).toBeGreaterThan(Sa);
    expect(usdPerHbarAtTick(tick0, 6, 8)).toBeLessThan(Sb);
    expect(usdPerHbarAtTick(tick0, 6, 8)).toBeCloseTo(0.0463, 3);
  });
});

describe('V2 closed-form values', () => {
  it('value is continuous at the bounds and matches the in-range formula', () => {
    const pos = { Sa: 0.9, Sb: 1.1, L: 1000 };
    const eps = 1e-12;
    expect(relErr(valueV2(pos, 0.9), valueV2(pos, 0.9 + eps))).toBeLessThan(1e-9);
    expect(relErr(valueV2(pos, 1.1), valueV2(pos, 1.1 - eps))).toBeLessThan(1e-9);
    const S = 1.02;
    const expected = pos.L * (2 * Math.sqrt(S) - Math.sqrt(pos.Sa) - S / Math.sqrt(pos.Sb));
    expect(relErr(valueV2(pos, S), expected)).toBeLessThan(1e-12);
  });

  it('rejects an inverted range', () => {
    expect(() => amountsV2({ Sa: 2, Sb: 1, L: 1 }, 1.5)).toThrow();
  });
});

describe('V1 impermanent loss', () => {
  for (const r of [0.5, 0.8, 1.25, 2]) {
    it(`IL(r=${r}) = 2√r/(1+r) − 1`, () => {
      const S0 = 0.0463;
      const pos = liquidityV1ForCapital(S0, 1000);
      expect(relErr(valueV1({ L: pos.L }, S0), 1000)).toBeLessThan(1e-12);
      const S1 = S0 * r;
      const hodl = pos.x * S1 + pos.y;
      const il = valueV1({ L: pos.L }, S1) / hodl - 1;
      expect(il).toBeCloseTo((2 * Math.sqrt(r)) / (1 + r) - 1, 12);
    });
  }

  it('known table values (−5.72% at r=2 and r=0.5, −0.619% at r=1.25)', () => {
    const il = (r: number) => (2 * Math.sqrt(r)) / (1 + r) - 1;
    expect(il(2)).toBeCloseTo(-0.0572, 4);
    expect(il(0.5)).toBeCloseTo(-0.0572, 4);
    expect(il(1.25)).toBeCloseTo(-0.00619, 5);
  });

  it('amountsV1 x·y = L² and value = 2L√S', () => {
    const a = amountsV1({ L: 50 }, 0.04);
    expect(a.x * a.y).toBeCloseTo(2500, 9);
    expect(valueV1({ L: 50 }, 0.04)).toBeCloseTo(2 * 50 * 0.2, 12);
  });
});

describe('liquidityForCapital round trip', () => {
  const S = 0.0463;
  const cases: Array<[string, number, number]> = [
    ['in range ±5%', S * 0.95, S * 1.05],
    ['asymmetric', S * 0.9, S * 1.02],
    ['range above S (all HBAR)', S * 1.001, S * 1.05],
    ['range below S (all USDC)', S * 0.95, S * 0.999],
  ];
  for (const [label, Sa, Sb] of cases) {
    it(label, () => {
      const r = liquidityForCapital(S, Sa, Sb, 1234.56);
      expect(relErr(r.x * S + r.y, 1234.56)).toBeLessThan(1e-12);
      expect(relErr(valueV2({ Sa, Sb, L: r.L }, S), 1234.56)).toBeLessThan(1e-12);
      if (Sa > S) expect(r.y).toBe(0);
      if (Sb < S) expect(r.x).toBe(0);
    });
  }

  it('zero capital → zero liquidity', () => {
    expect(liquidityForCapital(S, S * 0.9, S * 1.1, 0)).toEqual({ L: 0, x: 0, y: 0 });
  });
});

describe('raw L conversions', () => {
  it('×1e7 round trip', () => {
    expect(toRawL(1.5)).toBe(1.5e7);
    expect(fromRawL(1.5e7)).toBe(1.5);
    expect(fromRawL(10n ** 14n)).toBe(1e7);
  });

  it('v1PoolLraw = √(R0·R1) and human L matches reserves', () => {
    // 100,000 USDC and 2,160,000 HBAR at S ≈ 0.0463
    const r0 = 100_000n * 10n ** 6n;
    const r1 = 2_160_000n * 10n ** 8n;
    const Lraw = v1PoolLraw(r0, r1);
    expect(relErr(Lraw, Math.sqrt(1e11 * 2.16e14))).toBeLessThan(1e-12);
    const L = fromRawL(Lraw);
    expect(relErr(L, Math.sqrt(100_000 * 2_160_000))).toBeLessThan(1e-12);
  });
});

describe('book holdings and NAV', () => {
  it('sums idle, positions and fees', () => {
    const S = 0.05;
    const book: BookState = {
      ts: 0,
      hbar: 100,
      usdc: 10,
      v2: { Sa: 0.045, Sb: 0.055, L: 200 },
      v1: { L: 30 },
      feesHbar: 1,
      feesUsdc: 0.5,
      costsUsd: 0,
    };
    const a2 = amountsV2(book.v2!, S);
    const a1 = amountsV1(book.v1!, S);
    const h = holdingsOf(book, S);
    expect(h.x).toBeCloseTo(101 + a2.x + a1.x, 12);
    expect(h.y).toBeCloseTo(10.5 + a2.y + a1.y, 12);
    expect(navUsd(book, S)).toBeCloseTo(h.x * S + h.y, 12);
  });
});
