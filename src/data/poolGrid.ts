/**
 * Generic (any registered pool) version of source.ts `candleGrid`: sample a pool's FIVEMIN candles onto a regular
 * grid of slot ends with the pool's own price orientation (pools.ts `sFromCandleClose`: quote per base). For a
 * quote-token0 pool (pool 9 / 160) the prices are exactly source.ts candleGrid's S (1/close); for pool 2 / 156 they
 * are the close itself (HBAR per SAUCE). Same lookahead rule: candles ending after lastEnd are never read.
 */
import type { Candle } from '../types.ts';
import { sFromCandleClose, type PoolMeta } from './pools.ts';

export const GRID_STEP_5M = 300;

export interface PoolCandleGrid {
  ends: number[]; // slot end timestamps (regular, step apart)
  P: number[]; // price at each slot end (quote per base; forward-filled; NaN before the first valid candle)
  volumeUsd: number[]; // sum of volumes of candles ending in (end − step, end]; 0 if none
}

const validClose = (c: Candle) => Number.isFinite(c.close) && c.close > 0;

/**
 * Pure: candles sorted by startTs (fixed duration, so endTs non-decreasing) → grid firstEnd, firstEnd+step, …, lastEnd.
 * P at a slot end = price of the last valid candle ending at or before it (seeded from any earlier candle).
 */
export function candleGridFor(p: Pick<PoolMeta, 'quoteIndex'>, candles: readonly Candle[], firstEnd: number, lastEnd: number, step = GRID_STEP_5M): PoolCandleGrid {
  const ends: number[] = [];
  const P: number[] = [];
  const volumeUsd: number[] = [];
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((candles[mid] as Candle).endTs <= firstEnd - step) lo = mid + 1;
    else hi = mid;
  }
  let j = lo;
  let last = Number.NaN;
  for (let k = j - 1; k >= 0; k -= 1) {
    const c = candles[k] as Candle;
    if (validClose(c)) {
      last = sFromCandleClose(p as PoolMeta, c.close);
      break;
    }
  }
  for (let e = firstEnd; e <= lastEnd; e += step) {
    let vol = 0;
    while (j < candles.length && (candles[j] as Candle).endTs <= e) {
      const c = candles[j] as Candle;
      if (validClose(c)) last = sFromCandleClose(p as PoolMeta, c.close);
      if (Number.isFinite(c.volumeUsd)) vol += c.volumeUsd;
      j += 1;
    }
    ends.push(e);
    P.push(last);
    volumeUsd.push(vol);
  }
  return { ends, P, volumeUsd };
}
