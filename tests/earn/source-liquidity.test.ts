import { describe, expect, it } from 'vitest';
import { getPool } from '../../src/data/pools.ts';
import { liquidityAt } from '../../src/data/tickProfile.ts';
import { V2LiquidityIndex, priceFromSqrtX96, swapInputQuote, type V2SwapColumns } from '../../src/earn/liquidity.ts';

const HOUR = 3600;
const DAY = 86_400;
const t = 1_790_035_200 + 10 * DAY + 77;
const p2 = getPool('v2:2');

/** Synthetic pool-2 swaps: every `every` s in [from, to), price R(ts), liquidity L(ts), input value 100 HBAR. */
function cols(from: number, to: number, every: number, R: (ts: number) => number, L: (ts: number) => number, vin = 100): V2SwapColumns {
  const c: V2SwapColumns = { ts: [], S: [], vin: [], liq: [], tick: [] };
  for (let ts = from; ts < to; ts += every) {
    c.ts.push(ts);
    c.S.push(R(ts));
    c.vin.push(vin);
    c.liq.push(L(ts));
    c.tick.push(0);
  }
  return c;
}

describe('pool-2 orientation helpers', () => {
  it('R from sqrtPriceX96 (token0 SAUCE 6 dp, token1 WHBAR 8 dp) and the HBAR input value', () => {
    const R = 0.4;
    const sqrt = BigInt(Math.round(Math.sqrt(R * 100) * 2 ** 96));
    expect(priceFromSqrtX96(p2, sqrt)).toBeCloseTo(0.4, 12);
    // HBAR in (amount1 > 0): 250 HBAR
    expect(swapInputQuote(p2, { amount0: '-625000000', amount1: '25000000000', sqrtPriceX96: sqrt.toString() })).toBe(250);
    // SAUCE in (amount0 > 0): 1000 SAUCE × 0.4 = 400 HBAR
    expect(swapInputQuote(p2, { amount0: '1000000000', amount1: '-40000000000', sqrtPriceX96: sqrt.toString() })).toBeCloseTo(400, 9);
    expect(swapInputQuote(p2, { amount0: '0', amount1: '0', sqrtPriceX96: sqrt.toString() })).toBe(0);
  });
});

describe('V2LiquidityIndex fallbacks (sparse pool)', () => {
  const R = (ts: number) => 0.4 * Math.exp(0.03 * Math.sin(ts / 20_000));

  it('moneyness around P_t when enough reference hours had swaps; liquidity thinner far from the price', () => {
    // L depends on the distance from a slowly moving centre: concentrated near the current price
    const sw = cols(t - 8 * DAY, t, 600, R, (ts) => 4e14 * (1 + 0.2 * Math.cos(ts / 5000)));
    const idx = new V2LiquidityIndex(p2, sw, undefined, { minRefTimes: 24 });
    const r = idx.profileAt(t, 0.41);
    expect(r.source).toBe('moneyness');
    expect(r.refTimesWithData).toBe(r.refTimes);
    expect(r.refTimes).toBe(144); // hourly τ in [t − 7 d, t − 24 h]
    expect(r.binL).toHaveLength(8);
    expect(liquidityAt(r.profile, 0.41)).toBe(r.binL?.[0]);
    expect(liquidityAt(r.profile, 0.41 * Math.exp(0.015))).toBe(r.binL?.[2]);
    expect(liquidityAt(r.profile, 0.41 * Math.exp(-0.04))).toBe(r.binL?.[4]);
  });

  it('effective L when fewer than minRefTimes reference hours have data', () => {
    const sw = cols(t - 30 * HOUR, t, 600, R, () => 3e14);
    const idx = new V2LiquidityIndex(p2, sw, undefined, { minRefTimes: 24 });
    const r = idx.profileAt(t, 0.4);
    expect(r.source).toBe('effective');
    expect('constantLraw' in r.profile && r.profile.constantLraw && r.profile.constantLraw / 3e14).toBeCloseTo(1, 12);
    expect(r.refTimes).toBeUndefined();
    // with the base default (any reference hour) the same data gives moneyness
    expect(new V2LiquidityIndex(p2, sw).profileAt(t, 0.4).source).toBe('moneyness');
  });

  it('effective L = volume-weighted harmonic mean of the active L', () => {
    const sw: V2SwapColumns = { ts: [t - 100, t - 50], S: [0.4, 0.4], vin: [100, 300], liq: [1e14, 3e14], tick: [0, 0] };
    const r = new V2LiquidityIndex(p2, sw, undefined, { model: 'effective' }).profileAt(t, 0.4);
    expect(r.profile).toEqual({ constantLraw: 400 / (100 / 1e14 + 300 / 3e14) });
  });

  it('latest pool state ≤ t when the window has no usable swap, then the last swap, else an error', () => {
    const old = cols(t - 20 * DAY, t - 10 * DAY, 3600, R, () => 2e14);
    const states = { ts: [t - 8 * HOUR, t - 4 * HOUR, t, t + 4 * HOUR], liq: [5e14, 6e14, 7e14, 9e99] };
    const r1 = new V2LiquidityIndex(p2, old, states).profileAt(t, 0.4);
    expect(r1).toMatchObject({ source: 'pool-state', profile: { constantLraw: 7e14 }, obsTs: t });
    const r2 = new V2LiquidityIndex(p2, old, { ts: [t + 1], liq: [1] }).profileAt(t, 0.4);
    expect(r2).toMatchObject({ source: 'last-swap', profile: { constantLraw: 2e14 }, obsTs: t - 10 * DAY - 3600 });
    // zero-volume swaps inside the window do not count for the effective estimate
    const zero = cols(t - DAY, t, 600, R, () => 2e14, 0);
    expect(new V2LiquidityIndex(p2, zero, states).profileAt(t, 0.4).source).toBe('pool-state');
    expect(() => new V2LiquidityIndex(p2, cols(t, t + DAY, 600, R, () => 1)).profileAt(t, 0.4)).toThrow(/no v2:2 liquidity/);
  });

  it('never reads swaps at or after t', () => {
    const past = cols(t - 8 * DAY, t, 600, R, () => 4e14);
    const fut = cols(t - 8 * DAY, t + 2 * DAY, 600, R, (ts) => (ts >= t ? 1e30 : 4e14));
    const a = new V2LiquidityIndex(p2, past).profileAt(t, 0.4);
    const b = new V2LiquidityIndex(p2, fut).profileAt(t, 0.4);
    expect(b.profile).toEqual(a.profile);
  });
});
