/**
 * Single entry point for the Uniswap v3 SDK (SaucerSwap V2 is a Uniswap v3 fork).
 * - Loaded through createRequire: the SDK's ESM build fails under plain Node ESM (research/04 §1.3).
 * - Registers tick spacing 30 for SaucerSwap's 0.15% fee tier, which the SDK lacks.
 * The SDK is used only for exact on-chain amounts (mint/burn); simulations use float math.
 */
import { createRequire } from 'node:module';
import type * as CoreTypes from '@uniswap/sdk-core';
import type * as V3Types from '@uniswap/v3-sdk';

const require = createRequire(import.meta.url);
export const v3 = require('@uniswap/v3-sdk') as typeof V3Types;
export const core = require('@uniswap/sdk-core') as typeof CoreTypes;

const spacings = v3.TICK_SPACINGS as unknown as Record<number, number>;
if (spacings[1500] === undefined) spacings[1500] = 30;

/** Register/verify a fee tier's tick spacing against the on-chain value. */
export function assertTickSpacing(fee: number, onChainSpacing: number): void {
  const known = spacings[fee];
  if (known === undefined) spacings[fee] = onChainSpacing;
  else if (known !== onChainSpacing) throw new Error(`tick spacing mismatch for fee ${fee}: sdk=${known} chain=${onChainSpacing}`);
}

export interface SdkPoolInput {
  chainId: number;
  token0: { evm: string; decimals: number };
  token1: { evm: string; decimals: number };
  fee: number;
  tickSpacing: number;
  sqrtPriceX96: string;
  liquidity: string;
  tick: number;
}

export function makePool(p: SdkPoolInput): V3Types.Pool {
  assertTickSpacing(p.fee, p.tickSpacing);
  const t0 = new core.Token(p.chainId, p.token0.evm, p.token0.decimals);
  const t1 = new core.Token(p.chainId, p.token1.evm, p.token1.decimals);
  return new v3.Pool(t0, t1, p.fee as V3Types.FeeAmount, p.sqrtPriceX96, p.liquidity, p.tick);
}

/** Nearest usable tick to a target USD-per-HBAR price for a USDC(token0)/WHBAR(token1) pool. */
export function tickForUsdPerHbar(usdPerHbar: number, dec0: number, dec1: number, tickSpacing: number): number {
  // p_raw = token1_raw / token0_raw = 10^(dec1-dec0) / S ; tick = log_{1.0001}(p_raw)
  const pRaw = 10 ** (dec1 - dec0) / usdPerHbar;
  const t = Math.log(pRaw) / Math.log(1.0001);
  const aligned = Math.round(t / tickSpacing) * tickSpacing;
  return Math.max(v3.nearestUsableTick(v3.TickMath.MIN_TICK, tickSpacing), Math.min(v3.nearestUsableTick(v3.TickMath.MAX_TICK, tickSpacing), aligned));
}

export function usdPerHbarAtTick(tick: number, dec0: number, dec1: number): number {
  return 10 ** (dec1 - dec0) / 1.0001 ** tick;
}

export interface MintQuote {
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  amount0Desired: bigint;
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
}

/** Exact mint amounts (and 1% slippage mins by default) for given max amounts of each token. */
export function quoteMint(pool: V3Types.Pool, tickLower: number, tickUpper: number, amount0Max: bigint, amount1Max: bigint, slippageBps = 100): MintQuote {
  const pos = v3.Position.fromAmounts({
    pool,
    tickLower,
    tickUpper,
    amount0: amount0Max.toString(),
    amount1: amount1Max.toString(),
    useFullPrecision: true,
  });
  const desired = pos.mintAmounts;
  const mins = pos.mintAmountsWithSlippage(new core.Percent(slippageBps, 10_000));
  return {
    tickLower,
    tickUpper,
    liquidity: pos.liquidity.toString(),
    amount0Desired: BigInt(desired.amount0.toString()),
    amount1Desired: BigInt(desired.amount1.toString()),
    amount0Min: BigInt(mins.amount0.toString()),
    amount1Min: BigInt(mins.amount1.toString()),
  };
}

/** Token amounts held by a position of `liquidity` at the pool's current price. */
export function positionAmounts(pool: V3Types.Pool, tickLower: number, tickUpper: number, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  const pos = new v3.Position({ pool, tickLower, tickUpper, liquidity: liquidity.toString() });
  return { amount0: BigInt(pos.amount0.quotient.toString()), amount1: BigInt(pos.amount1.quotient.toString()) };
}
