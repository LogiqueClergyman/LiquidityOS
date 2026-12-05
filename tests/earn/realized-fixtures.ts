/**
 * Synthetic realized data for the earning-mode valuation / ledger / grading tests (W2). Swaps are encoded
 * exactly like on-chain Swap events through the registry orientation helpers (src/data/pools.ts):
 *   pool v2:9: token0 = USDC (6), token1 = WHBAR (8), quote = token0 → P = S, tick DEcreases as S rises.
 *   pool v2:2: token0 = SAUCE (6), token1 = WHBAR (8), quote = token1 → P = R, tick INcreases with R.
 * Amounts are raw and signed (positive = into the pool); sqrtPriceX96/tick are the POST-swap state.
 */
import { getPool, pRawFromS, sqrtPriceX96FromPRaw, tickFromS } from '../../src/data/pools.ts';
import type { Asset, IncentiveStream, PoolKey, RealizedPortfolioMarket, V2PoolKey } from '../../src/earn/contract.ts';
import { assetOfToken } from '../../src/earn/valuation.ts';
import type { SwapEvent } from '../../src/types.ts';

/** Synthetic decision time (not real data). */
export const RT0 = 1_796_428_800;
/** USD per HBAR (same as tests/engine/fixtures.ts FIX_S). */
export const RS0 = 0.047;
/** HBAR per SAUCE. */
export const RR0 = 0.18;
export const L2_RAW = 1.8e15; // pool-2 active liquidity (raw), order of the real pool (Sept 2026: 1.83e15)
export const L9_RAW = 4e14;

const LN_TICK = Math.log(1.0001);

export interface SwapOpts {
  /** Asset paid INTO the pool. */
  inAsset: Asset;
  /** Human amount of the input asset. */
  amountIn: number;
  liquidityRaw?: number;
  ts?: number;
}

/** A swap on a registered V2 pool ending at price P (the pool's P units: S for v2:9, R for v2:2). */
export function swapForPool(pool: V2PoolKey, P: number, o: SwapOpts): SwapEvent {
  const meta = getPool(pool);
  const a0 = assetOfToken(meta.token0);
  const a1 = assetOfToken(meta.token1);
  if (o.inAsset !== a0 && o.inAsset !== a1) throw new Error(`${o.inAsset} is not in ${pool}`);
  const base = assetOfToken(meta.quoteIndex === 0 ? meta.token1 : meta.token0);
  const outAmount = o.inAsset === base ? o.amountIn * P : o.amountIn / P; // human units of the other token
  const inIs0 = o.inAsset === a0;
  const raw0 = Math.round((inIs0 ? o.amountIn : outAmount) * 10 ** meta.token0.decimals);
  const raw1 = Math.round((inIs0 ? outAmount : o.amountIn) * 10 ** meta.token1.decimals);
  const pRaw = pRawFromS(meta, P);
  return {
    ts: o.ts ?? RT0,
    amount0: String(inIs0 ? raw0 : -raw0),
    amount1: String(inIs0 ? -raw1 : raw1),
    sqrtPriceX96: sqrtPriceX96FromPRaw(pRaw).toString(),
    liquidity: BigInt(Math.round(o.liquidityRaw ?? (pool === 'v2:2' ? L2_RAW : L9_RAW))).toString(),
    tick: Math.floor(tickFromS(meta, P)),
  };
}

/** Pool-2 swap ending at R. */
export const p2Swap = (R: number, o: SwapOpts): SwapEvent => swapForPool('v2:2', R, o);
/** Pool-9 swap ending at S. */
export const p9Swap = (S: number, o: SwapOpts): SwapEvent => swapForPool('v2:9', S, o);

/**
 * A swap consistent with a known PRE-state (no tick crossing): token1 amount `amount1Raw` in (> 0, gross of the
 * fee) or out (< 0) at active liquidity `liquidityRaw` from pool price P_pre.
 */
export function swapFromPreState(pool: V2PoolKey, Ppre: number, amount1Raw: number, liquidityRaw: number, ts: number): SwapEvent {
  const meta = getPool(pool);
  const sqrtPre = Math.sqrt(pRawFromS(meta, Ppre));
  const dy = amount1Raw > 0 ? amount1Raw * (1 - meta.feeRate) : amount1Raw;
  const sqrtPost = sqrtPre + dy / liquidityRaw;
  const pPost = sqrtPost * sqrtPost;
  const dx = liquidityRaw * (1 / sqrtPost - 1 / sqrtPre); // token0 delta (negative when token1 in)
  return {
    ts,
    amount0: String(Math.round(dx > 0 ? dx / (1 - meta.feeRate) : dx)),
    amount1: String(Math.round(amount1Raw)),
    sqrtPriceX96: sqrtPriceX96FromPRaw(pPost).toString(),
    liquidity: String(liquidityRaw),
    tick: Math.floor(Math.log(pPost) / LN_TICK),
  };
}

export function lariStream(asset: Asset, ratePerSec: number, startTs: number, endTs: number, program: IncentiveStream['program'] = 'lari'): IncentiveStream & { startTs: number; endTs: number } {
  return { program, asset, ratePerSec, quality: 'exact', startTs, endTs };
}

export function realizedMarket(over: Partial<RealizedPortfolioMarket> & { t0: number; t1: number }): RealizedPortfolioMarket {
  return {
    swaps: {},
    v1VolumesUsd: {},
    v1PoolLraw: {},
    incentives: {},
    v1StakedLpRaw: {},
    S_end: RS0,
    R_end: RR0,
    stakingAprHbar: 0,
    ...over,
  };
}

export type IncentivesByPool = Partial<Record<PoolKey, Array<IncentiveStream & { startTs: number; endTs: number }>>>;
