/**
 * Float closed-form CLMM / CPMM math (research/04 §2.1). Human units, S = USD per HBAR,
 * x = HBAR, y = USDC. Pure functions; no I/O.
 */
import type { BookState, V1Pos, V2Pos } from './contract.ts';

/** L_raw = L_human × 10^((6+8)/2) for USDC(6)/WHBAR(8) pools. */
export const RAW_L_SCALE = 1e7;

export interface Amounts {
  x: number; // HBAR
  y: number; // USDC
}

function assertPrice(S: number, what = 'S'): void {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`${what} must be a positive finite price, got ${S}`);
}

function assertRange(Sa: number, Sb: number): void {
  assertPrice(Sa, 'Sa');
  assertPrice(Sb, 'Sb');
  if (!(Sa < Sb)) throw new Error(`invalid V2 range: Sa=${Sa} must be < Sb=${Sb}`);
}

/** Token amounts of a V2 position at price S (whitepaper §6.2, clamped √S). */
export function amountsV2(pos: V2Pos, S: number): Amounts {
  assertPrice(S);
  assertRange(pos.Sa, pos.Sb);
  if (pos.L === 0) return { x: 0, y: 0 };
  const sa = Math.sqrt(pos.Sa);
  const sb = Math.sqrt(pos.Sb);
  if (S <= pos.Sa) return { x: pos.L * (1 / sa - 1 / sb), y: 0 };
  if (S >= pos.Sb) return { x: 0, y: pos.L * (sb - sa) };
  const s = Math.sqrt(S);
  return { x: pos.L * (1 / s - 1 / sb), y: pos.L * (s - sa) };
}

/** USD value x·S + y of a V2 position at price S. */
export function valueV2(pos: V2Pos, S: number): number {
  const a = amountsV2(pos, S);
  return a.x * S + a.y;
}

/** Token amounts of a V1 (full-range constant-product) position at price S. */
export function amountsV1(pos: V1Pos, S: number): Amounts {
  assertPrice(S);
  if (pos.L === 0) return { x: 0, y: 0 };
  const s = Math.sqrt(S);
  return { x: pos.L / s, y: pos.L * s };
}

/** USD value 2L√S of a V1 position at price S. */
export function valueV1(pos: V1Pos, S: number): number {
  const a = amountsV1(pos, S);
  return a.x * S + a.y;
}

/** USD value per unit of human L for a V2 range at price S. */
export function v2ValuePerL(S: number, Sa: number, Sb: number): number {
  assertPrice(S);
  assertRange(Sa, Sb);
  const sa = Math.sqrt(Sa);
  const sb = Math.sqrt(Sb);
  if (S <= Sa) return (1 / sa - 1 / sb) * S; // all HBAR
  if (S >= Sb) return sb - sa; // all USDC
  const s = Math.sqrt(S);
  return 2 * s - sa - S / sb;
}

/**
 * Liquidity of a V2 range position worth `capitalUsd` at price S, and its token amounts.
 * Outside the range the position is single-sided (all HBAR below Sa, all USDC above Sb).
 */
export function liquidityForCapital(S: number, Sa: number, Sb: number, capitalUsd: number): { L: number } & Amounts {
  if (!(capitalUsd >= 0) || !Number.isFinite(capitalUsd)) throw new Error(`capitalUsd must be >= 0, got ${capitalUsd}`);
  const perL = v2ValuePerL(S, Sa, Sb);
  const L = capitalUsd === 0 ? 0 : capitalUsd / perL;
  const a = amountsV2({ Sa, Sb, L }, S);
  return { L, x: a.x, y: a.y };
}

/** Liquidity of a V1 position worth `capitalUsd` at price S (value = 2L√S). */
export function liquidityV1ForCapital(S: number, capitalUsd: number): { L: number } & Amounts {
  assertPrice(S);
  if (!(capitalUsd >= 0) || !Number.isFinite(capitalUsd)) throw new Error(`capitalUsd must be >= 0, got ${capitalUsd}`);
  const L = capitalUsd / (2 * Math.sqrt(S));
  const a = amountsV1({ L }, S);
  return { L, x: a.x, y: a.y };
}

export function toRawL(L: number, scale = RAW_L_SCALE): number {
  return L * scale;
}

export function fromRawL(Lraw: number | bigint, scale = RAW_L_SCALE): number {
  return Number(Lraw) / scale;
}

/**
 * Raw liquidity √(R0·R1) of a V1 pool from its raw reserves (USDC 6 dp, WHBAR 8 dp).
 * Computed as √R0·√R1 to avoid overflow; divide by RAW_L_SCALE for human L.
 */
export function v1PoolLraw(reserveUsdcRaw: number | bigint, reserveHbarRaw: number | bigint): number {
  const r0 = Number(reserveUsdcRaw);
  const r1 = Number(reserveHbarRaw);
  if (!(r0 >= 0) || !(r1 >= 0)) throw new Error('reserves must be >= 0');
  return Math.sqrt(r0) * Math.sqrt(r1);
}

/** Total token holdings of a book at price S: idle + positions + uncollected fees. */
export function holdingsOf(book: BookState, S: number): Amounts {
  let x = book.hbar + book.feesHbar;
  let y = book.usdc + book.feesUsdc;
  if (book.v2) {
    const a = amountsV2(book.v2, S);
    x += a.x;
    y += a.y;
  }
  if (book.v1) {
    const a = amountsV1(book.v1, S);
    x += a.x;
    y += a.y;
  }
  return { x, y };
}

/** Net asset value in USD at price S (positions marked at S, fees included). */
export function navUsd(book: BookState, S: number): number {
  const h = holdingsOf(book, S);
  return h.x * S + h.y;
}
