import { describe, expect, it } from 'vitest';
import {
  bitmapPosition,
  buildProfileFromTicks,
  compressTick,
  liquidityAt,
  mapLimit,
  readTickProfileWith,
  setBits,
  tickToS,
  type TickReader,
} from '../../src/data/tickProfile.ts';

interface Pos {
  lower: number;
  upper: number;
  L: bigint;
}

function netsFrom(positions: Pos[]): Map<number, bigint> {
  const m = new Map<number, bigint>();
  for (const p of positions) {
    m.set(p.lower, (m.get(p.lower) ?? 0n) + p.L);
    m.set(p.upper, (m.get(p.upper) ?? 0n) - p.L);
  }
  return m;
}

/** Brute force: liquidity active at (possibly fractional) tick x. */
function activeL(positions: Pos[], x: number): bigint {
  let s = 0n;
  for (const p of positions) if (p.lower <= x && x < p.upper) s += p.L;
  return s;
}

describe('tick math helpers', () => {
  it('compresses ticks toward −∞ and maps them to bitmap words/bits', () => {
    expect(compressTick(95, 30)).toBe(3);
    expect(compressTick(-1, 30)).toBe(-1);
    expect(compressTick(-30, 30)).toBe(-1);
    expect(compressTick(-31, 30)).toBe(-2);
    expect(bitmapPosition(0)).toEqual({ word: 0, bit: 0 });
    expect(bitmapPosition(255)).toEqual({ word: 0, bit: 255 });
    expect(bitmapPosition(256)).toEqual({ word: 1, bit: 0 });
    expect(bitmapPosition(-1)).toEqual({ word: -1, bit: 255 });
    expect(bitmapPosition(-256)).toEqual({ word: -1, bit: 0 });
    expect(bitmapPosition(-257)).toEqual({ word: -2, bit: 255 });
  });

  it('finds set bits including bit 0 and bit 255', () => {
    expect(setBits(0n)).toEqual([]);
    expect(setBits((1n << 255n) | (1n << 7n) | 1n)).toEqual([0, 7, 255]);
  });

  it('S decreases as tick increases (USDC 6 / WHBAR 8)', () => {
    expect(tickToS(0)).toBeCloseTo(100, 12);
    expect(tickToS(76_750)).toBeCloseTo(100 / 1.0001 ** 76_750, 15);
    expect(tickToS(76_780)).toBeLessThan(tickToS(76_750));
  });
});

describe('buildProfileFromTicks (pure walk)', () => {
  const positions: Pos[] = [
    { lower: -20, upper: 200, L: 10n },
    { lower: 60, upper: 130, L: 50n },
    { lower: 80, upper: 100, L: 30n },
    { lower: -1000, upper: 1000, L: 7n }, // extends beyond the scanned window
  ];
  const minTick = -100;
  const maxTick = 300;
  const nets = new Map([...netsFrom(positions)].filter(([t]) => t >= minTick && t < maxTick));

  for (const currentTick of [95, 80, 100, -25, -100, 299, 60, 59]) {
    it(`rebuilds every interval from current tick ${currentTick}`, () => {
      const w = buildProfileFromTicks({ currentTick, currentLiquidity: activeL(positions, currentTick), liquidityNet: nets, minTick, maxTick });
      expect(w.warnings).toEqual([]);
      expect(w.bounds[0]).toBe(minTick);
      expect(w.bounds[w.bounds.length - 1]).toBe(maxTick);
      expect(w.L).toHaveLength(w.bounds.length - 1);
      w.L.forEach((l, j) => expect(l).toBe(activeL(positions, w.bounds[j] as number)));
      // S ascending, Lraw[i] applies for S in [S[i], S[i+1])
      for (let i = 1; i < w.S.length; i += 1) expect(w.S[i]).toBeGreaterThan(w.S[i - 1] as number);
      for (let x = minTick + 0.5; x < maxTick; x += 5) {
        expect(liquidityAt(w, tickToS(x))).toBe(Number(activeL(positions, x)));
      }
    });
  }

  it('uses left-closed S intervals with flat extension outside the scan', () => {
    const w = buildProfileFromTicks({ currentTick: 95, currentLiquidity: activeL(positions, 95), liquidityNet: nets, minTick, maxTick });
    // lowest S = S(maxTick); top interval in tick space is [200, 300)
    expect(w.S[0]).toBeCloseTo(tickToS(maxTick), 12);
    expect(liquidityAt(w, tickToS(maxTick) * 0.5)).toBe(Number(activeL(positions, 250)));
    expect(liquidityAt(w, tickToS(minTick) * 2)).toBe(Number(activeL(positions, -50)));
    // exactly at a boundary S(b) we are in the tick interval below b: [80,100) at S(100)
    expect(liquidityAt(w, tickToS(100))).toBe(Number(activeL(positions, 99)));
  });

  it('merges equal neighbouring intervals', () => {
    const pos: Pos[] = [
      { lower: 0, upper: 60, L: 5n },
      { lower: 60, upper: 120, L: 5n }, // tick 60: net 0 (one ends, one starts)
    ];
    const w = buildProfileFromTicks({ currentTick: 30, currentLiquidity: 5n, liquidityNet: netsFrom(pos), minTick: -60, maxTick: 180 });
    expect(w.L).toEqual([0n, 5n, 5n, 0n]);
    expect(w.Lraw).toEqual([0, 5, 0]);
    expect(w.S[1]).toBeCloseTo(tickToS(120), 12);
  });

  it('clamps negative liquidity and warns (inconsistent reads)', () => {
    const w = buildProfileFromTicks({ currentTick: 10, currentLiquidity: 5n, liquidityNet: new Map([[30, -9n]]), minTick: 0, maxTick: 60 });
    expect(w.L).toEqual([5n, 0n]);
    expect(w.warnings).toHaveLength(1);
  });

  it('rejects a current tick outside the scanned range', () => {
    expect(() => buildProfileFromTicks({ currentTick: 60, currentLiquidity: 1n, liquidityNet: new Map(), minTick: 0, maxTick: 60 })).toThrow(/outside/);
  });
});

describe('readTickProfileWith (mocked reader)', () => {
  const spacing = 30;
  const positions: Pos[] = [
    { lower: -15_360, upper: -15_330, L: 3n }, // compressed −512 → word −2, bit 0
    { lower: -15_000, upper: -120, L: 100n },
    { lower: -9_000, upper: 300, L: 40n },
    { lower: -300, upper: 7_650, L: 25n },
    { lower: 7_650, upper: 7_680, L: 11n }, // compressed 255 → word 0, bit 255
    { lower: 7_680, upper: 9_000, L: 999n }, // starts at maxTick: outside the scan
    { lower: -19_980, upper: 19_980, L: 17n }, // both ends outside the scan
  ];
  const nets = netsFrom(positions);
  const currentTick = -100; // compressed −4 → word −1 → scan words −2..0

  function fakeReader(): TickReader & { words: number[]; ticks: number[] } {
    const words: number[] = [];
    const ticks: number[] = [];
    return {
      words,
      ticks,
      async state() {
        return { tick: currentTick, liquidity: activeL(positions, currentTick), tickSpacing: spacing, decimals0: 6, decimals1: 8 };
      },
      async tickBitmap(word: number) {
        words.push(word);
        let bm = 0n;
        for (const t of nets.keys()) {
          const { word: w, bit } = bitmapPosition(compressTick(t, spacing));
          if (w === word) bm |= 1n << BigInt(bit);
        }
        return bm;
      },
      async liquidityNet(tick: number) {
        ticks.push(tick);
        return nets.get(tick) ?? 0n;
      },
    };
  }

  it('reads the right words and ticks and rebuilds L across negative/positive words', async () => {
    const r = fakeReader();
    const p = await readTickProfileWith(r, 1, 3);
    expect([...r.words].sort((a, b) => a - b)).toEqual([-2, -1, 0]);
    expect(p.minTick).toBe(-15_360);
    expect(p.maxTick).toBe(7_680);
    const inside = [...nets.keys()].filter((t) => t >= p.minTick && t < p.maxTick).sort((a, b) => a - b);
    expect([...r.ticks].sort((a, b) => a - b)).toEqual(inside);
    expect(p.initializedTicks).toBe(inside.length);
    expect(p.calls).toBe(3 + inside.length);
    expect(p.words).toEqual([-2, 0]);
    expect(p.SMin).toBeCloseTo(tickToS(7_680), 12);
    expect(p.SMax).toBeCloseTo(tickToS(-15_360), 12);
    expect(p.warnings).toEqual([]);
    for (let x = p.minTick + 15; x < p.maxTick; x += 30) {
      expect(liquidityAt(p, tickToS(x))).toBe(Number(activeL(positions, x)));
    }
    expect(liquidityAt(p, tickToS(currentTick))).toBe(p.liquidity);
  });
});

describe('mapLimit', () => {
  it('preserves order and bounds concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 0, 6], 3, async (x) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, x));
      inFlight -= 1;
      return x * 2;
    });
    expect(out).toEqual([10, 2, 8, 4, 6, 0, 12]);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
