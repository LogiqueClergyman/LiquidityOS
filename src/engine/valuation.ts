/**
 * Realized-path valuation (paper book + decision grading): exact per-swap fee accrual on pool-9 Swap
 * events and V1 fees from realized pool-160 volume, then NAV vs holding the decision-time tokens.
 *
 * Orientation: token0 = USDC (6 dp), token1 = WHBAR (8 dp); p_raw = token1/token0 = (sqrtPriceX96/2^96)²,
 * S = 10^(8−6) / p_raw = 100 / p_raw. S DEcreases as the tick INcreases, so a V2 range [Sa, Sb] maps to
 * ticks [tickForS(Sb), tickForS(Sa)].
 */
import type { SwapEvent } from '../types.ts';
import { cloneBook } from './candidates.ts';
import { navUsd, toRawL } from './clmm.ts';
import type { BookState, V2Pos } from './contract.ts';

const LN_TICK_BASE = Math.log(1.0001);
/** 10^(dec1 − dec0) for USDC(6)/WHBAR(8). */
export const PRICE_SCALE = 100;
export const USDC_SCALE = 1e6;
export const WHBAR_SCALE = 1e8;
const Q96 = 2 ** 96;

/** Fractional tick of price S: ln(100/S) / ln(1.0001). */
export function tickForS(S: number): number {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S must be a positive finite price, got ${S}`);
  return Math.log(PRICE_SCALE / S) / LN_TICK_BASE;
}

/** S at a (possibly fractional) tick: 100 / 1.0001^tick. */
export function sForTick(tick: number): number {
  return PRICE_SCALE / Math.exp(tick * LN_TICK_BASE);
}

/** Tick bounds of a V2 range: lower = tickForS(Sb), upper = tickForS(Sa). */
export function v2TickRange(v2: Pick<V2Pos, 'Sa' | 'Sb'>): { tickLower: number; tickUpper: number } {
  return { tickLower: tickForS(v2.Sb), tickUpper: tickForS(v2.Sa) };
}

/** Uniswap activity rule on (fractional) bounds: tickLower ≤ tick < tickUpper. */
export function tickInRange(tick: number, range: { tickLower: number; tickUpper: number }): boolean {
  return tick >= range.tickLower && tick < range.tickUpper;
}

/** S (USD per HBAR) after a swap, from its sqrtPriceX96. */
export function priceFromSwap(swap: Pick<SwapEvent, 'sqrtPriceX96'>): number {
  const sp = Number(BigInt(swap.sqrtPriceX96)) / Q96;
  const pRaw = sp * sp;
  if (!(pRaw > 0) || !Number.isFinite(pRaw)) throw new Error(`invalid sqrtPriceX96 ${swap.sqrtPriceX96}`);
  return PRICE_SCALE / pRaw;
}

/**
 * USD value of a swap's input leg (the fee base): USDC in → amount0/1e6; WHBAR in → amount1/1e8 · S after
 * the swap. 0 if neither amount is positive.
 */
export function swapInputUsd(swap: Pick<SwapEvent, 'amount0' | 'amount1' | 'sqrtPriceX96'>): number {
  const a0 = Number(swap.amount0);
  if (a0 > 0) return a0 / USDC_SCALE;
  const a1 = Number(swap.amount1);
  if (a1 > 0) return (a1 / WHBAR_SCALE) * priceFromSwap(swap);
  return 0;
}

function num(v: string, what: string): number {
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`swap ${what} is not a number: ${v}`);
  return x;
}

/**
 * Book with V2 fees accrued from `swaps`: for each swap whose tick is inside the range,
 * share = ℓraw / (liquidity + ℓraw); the fee is charged on the input token (positive amount):
 * USDC in → feesUsdc += amount0/1e6 · feeRate · lpShare · share; WHBAR in → feesHbar += amount1/1e8 · … .
 * Returns a new book; the input is not modified.
 */
export function accrueSwapFees(book: BookState, swaps: readonly SwapEvent[], feeRate: number, lpShare: number): BookState {
  const out = cloneBook(book);
  const v2 = book.v2;
  if (!v2 || !(v2.L > 0)) return out;
  const range = v2TickRange(v2);
  const lraw = toRawL(v2.L);
  const k = feeRate * lpShare;
  let fUsdc = 0;
  let fHbar = 0;
  for (const sw of swaps) {
    if (!tickInRange(sw.tick, range)) continue;
    const L = num(sw.liquidity, 'liquidity');
    const share = lraw / (Math.max(0, L) + lraw);
    const a0 = num(sw.amount0, 'amount0');
    const a1 = num(sw.amount1, 'amount1');
    if (a0 > 0) fUsdc += (a0 / USDC_SCALE) * k * share;
    if (a1 > 0) fHbar += (a1 / WHBAR_SCALE) * k * share;
  }
  out.feesUsdc += fUsdc;
  out.feesHbar += fHbar;
  return out;
}

/** Book with V1 fees accrued: feesUsdc += Σ vol · feeRate · lpShare · ℓraw / (poolLraw + ℓraw). */
export function accrueV1Fees(book: BookState, v1VolumesUsd: readonly number[], poolLraw: number, feeRate: number, lpShare: number): BookState {
  const out = cloneBook(book);
  const v1 = book.v1;
  if (!v1 || !(v1.L > 0)) return out;
  const lraw = toRawL(v1.L);
  const share = lraw / (Math.max(0, poolLraw) + lraw);
  let vol = 0;
  for (const v of v1VolumesUsd) if (Number.isFinite(v) && v > 0) vol += v;
  out.feesUsdc += vol * feeRate * lpShare * share;
  return out;
}

/** Realized market data over a decision's horizon. */
export interface RealizedMarket {
  /** Pool-9 Swap events in (t, t + horizon], in order. */
  swaps: readonly SwapEvent[];
  /** Pool-160 USD volume over the horizon (any granularity; summed). */
  v1VolumesUsd: readonly number[];
  v1PoolLraw: number;
  /** S at the end of the horizon. */
  S_end: number;
  feeRate: number; // pool 9 (0.0015)
  lpShare: number; // pool 9 (0.75)
  v1FeeRate: number; // pool 160 (0.003)
  v1LpShare: number; // pool 160 (5/6)
  /**
   * Optional: judge range exits like the forecast does (on step closes) — only the last swap of each
   * [startTs + k·stepSec, startTs + (k+1)·stepSec) bucket counts. Default: every swap counts (stricter).
   */
  exitCheck?: { startTs: number; stepSec: number };
}

export interface RealizedOutcome {
  navEnd: number;
  holdEnd: number;
  /** navEnd − holdEnd. */
  rel: number;
  /** The V2 range was left at least once (some swap tick outside it, or S_end outside [Sa, Sb]); false without V2. */
  exitedRange: boolean;
  /** Fees accrued over the horizon, valued at S_end. */
  feesUsd: number;
  /** The book at the end of the horizon (positions unchanged, fees accrued). */
  endState: BookState;
}

/**
 * True if the price left [Sa, Sb] at some swap (or, with `exitCheck`, at the last swap of some step) or at
 * the end of the horizon. Swaps must be in time order when `exitCheck` is used.
 */
export function exitedV2Range(v2: V2Pos | undefined, swaps: readonly SwapEvent[], S_end: number, exitCheck?: RealizedMarket['exitCheck']): boolean {
  if (!v2 || !(v2.L > 0)) return false;
  if (S_end < v2.Sa || S_end > v2.Sb) return true;
  const range = v2TickRange(v2);
  if (!exitCheck) {
    for (const sw of swaps) if (!tickInRange(sw.tick, range)) return true;
    return false;
  }
  const { startTs, stepSec } = exitCheck;
  if (!(stepSec > 0)) throw new Error(`exitCheck.stepSec must be > 0, got ${stepSec}`);
  const bucket = (sw: SwapEvent) => Math.floor((sw.ts - startTs) / stepSec);
  for (let i = 0; i < swaps.length; i++) {
    const sw = swaps[i] as SwapEvent;
    const next = swaps[i + 1];
    if (next !== undefined && bucket(next) === bucket(sw)) continue; // not the step's closing swap
    if (!tickInRange(sw.tick, range)) return true;
  }
  return false;
}

/**
 * Value `target` (a book right after a decision, costs already deducted) on the realized path and
 * compare with holding the decision-time tokens `hold` = holdingsOf(book, S0).
 */
export function realizedOutcome(target: BookState, hold: { x: number; y: number }, realized: RealizedMarket): RealizedOutcome {
  const S = realized.S_end;
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S_end must be a positive price, got ${S}`);
  const a = accrueSwapFees(target, realized.swaps, realized.feeRate, realized.lpShare);
  const end = accrueV1Fees(a, realized.v1VolumesUsd, realized.v1PoolLraw, realized.v1FeeRate, realized.v1LpShare);
  const navEnd = navUsd(end, S);
  const holdEnd = hold.x * S + hold.y;
  const feesUsd = (end.feesHbar - target.feesHbar) * S + (end.feesUsdc - target.feesUsdc);
  return { navEnd, holdEnd, rel: navEnd - holdEnd, exitedRange: exitedV2Range(target.v2, realized.swaps, S, realized.exitCheck), feesUsd, endState: end };
}
