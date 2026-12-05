/**
 * SaucerSwap V1/V2 call encoders shared by the two submission paths:
 *   - the rail (src/venues/saucerswap.ts) → Executor.run directly (scripts, smoke tests), and
 *   - the Hedera Agent Kit plugin (src/adapters/agentkit/plugin.ts) → the same Executor, via plugin tools.
 * Both build their ContractExecuteTransaction from the SAME `ContractCallSpec` produced here, so the two
 * paths cannot drift apart (tests/adapters/agentkit.test.ts checks byte equality).
 *
 * Pure: no I/O and no clock (the deadline is an argument). Recipes follow research/03:
 *   - V2 mint: multicall[mint, refundETH], payable = mint fee (with margin) + HBAR amount, gas 2.0M
 *   - V2 exit: multicall[decrease?, collect(USDC → us), collect(WHBAR → NPM), unwrapWHBAR(min, us)], gas 1.5M
 *   - V2 swap: router multicall[exactInput, refundETH | unwrapWHBAR(minOut, us)]
 *   - V1: RouterV3 addLiquidityETH / removeLiquidityETH / swapExact{ETHForTokens,TokensForETH}
 * Never the WHBAR contract 0.0.15057: HBAR is wrapped/unwrapped by the SaucerSwap contracts themselves.
 */
import { Interface, solidityPacked } from 'ethers';
import { NPM_ABI, POOL_V2_ABI, QUOTER_V2_ABI, ROUTER_V1_ABI, ROUTER_V2_ABI } from '../abi/index.ts';
import { TESTNET } from '../config/constants.ts';

export const MAX_U128 = (1n << 128n) - 1n;

export const npmIface = new Interface(NPM_ABI);
export const routerV2Iface = new Interface(ROUTER_V2_ABI);
export const routerV1Iface = new Interface(ROUTER_V1_ABI);
export const quoterIface = new Interface(QUOTER_V2_ABI);
export const poolV2Iface = new Interface(POOL_V2_ABI);

/** Long-zero EVM address of a "0.0.num" entity id. */
export function longZero(id: string): string {
  const num = BigInt(id.split('.').pop() ?? '0');
  return `0x${num.toString(16).padStart(40, '0')}`;
}

/** One contract call: target, ABI-encoded calldata (0x hex), gas limit, HBAR attached (tinybar). */
export interface ContractCallSpec {
  contractId: string;
  data: string;
  gas: number;
  payableTinybar: bigint;
}

/** Gas limits (measured, INTEGRATION_STATUS.md; unused gas is refunded). */
export const SAUCER_GAS = {
  v2Mint: 2_000_000,
  v2Exit: 1_500_000,
  v2Burn: 800_000,
  v2SwapHbarIn: 1_000_000,
  v2SwapUsdcIn: 1_500_000,
  v1SwapHbarIn: 1_000_000,
  v1SwapUsdcIn: 1_200_000,
  v1Add: 1_200_000,
  v1Remove: 3_000_000,
} as const;

/** Every id / address the encoders use. Overridable (tests); defaults are the verified testnet values. */
export interface SaucerAddresses {
  npmId: string;
  routerV2Id: string;
  routerV1Id: string;
  quoterId: string;
  poolV2Id: string;
  poolV2Evm: string;
  v2Fee: number;
  usdcId: string;
  usdcEvm: string;
  whbarTokenId: string;
  whbarEvm: string;
  v1LpToken: string;
  v2LpNft: string;
}

export const TESTNET_SAUCER: Readonly<SaucerAddresses> = Object.freeze({
  npmId: TESTNET.saucer.v2.positionManager,
  routerV2Id: TESTNET.saucer.v2.swapRouter,
  routerV1Id: TESTNET.saucer.v1.router,
  quoterId: TESTNET.saucer.v2.quoterV2,
  poolV2Id: TESTNET.saucer.v2.pool.id,
  poolV2Evm: TESTNET.saucer.v2.pool.evm,
  v2Fee: TESTNET.saucer.v2.pool.fee,
  usdcId: TESTNET.tokens.USDC.id,
  usdcEvm: TESTNET.tokens.USDC.evm,
  whbarTokenId: TESTNET.tokens.WHBAR.id,
  whbarEvm: TESTNET.tokens.WHBAR.evm,
  v1LpToken: TESTNET.saucer.v1.lpToken,
  v2LpNft: TESTNET.saucer.v2.lpNft,
});

/** Swap deadline / liquidity deadline window (seconds). */
export const DEADLINE_SEC = 600;

/** Unix-seconds deadline `sec` after `nowMs`. */
export function deadlineAt(nowMs: number = Date.now(), sec: number = DEADLINE_SEC): bigint {
  return BigInt(Math.floor(nowMs / 1000) + sec);
}

export type SwapDir = 'hbar->usdc' | 'usdc->hbar';

// ---------------------------------------------------------------------------------------------
// V2 (NonfungiblePositionManager 0.0.1308184, SwapRouter 0.0.1414040)
// ---------------------------------------------------------------------------------------------

export interface V2MintArgs {
  tickLower: number;
  tickUpper: number;
  amount0Desired: bigint; // USDC
  amount1Desired: bigint; // HBAR (tinybar), sent as value
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: string;
  deadline: bigint;
  /** Mint fee attached (tinybar, margin included; the excess comes back through refundETH). */
  feePayTinybar: bigint;
}

export function v2MintCall(p: V2MintArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const mint = npmIface.encodeFunctionData('mint', [
    {
      token0: a.usdcEvm,
      token1: a.whbarEvm,
      fee: a.v2Fee,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      amount0Desired: p.amount0Desired,
      amount1Desired: p.amount1Desired,
      amount0Min: p.amount0Min,
      amount1Min: p.amount1Min,
      recipient: p.recipient,
      deadline: p.deadline,
    },
  ]);
  const data = npmIface.encodeFunctionData('multicall', [[mint, npmIface.encodeFunctionData('refundETH')]]);
  return { contractId: a.npmId, data, gas: SAUCER_GAS.v2Mint, payableTinybar: p.feePayTinybar + p.amount1Desired };
}

export interface V2ExitArgs {
  serial: number;
  /** Liquidity to remove; 0 = collect only (no decreaseLiquidity call). */
  liquidity: bigint;
  amount0Min: bigint;
  /** Also the unwrapWHBAR minimum. */
  amount1Min: bigint;
  recipient: string;
  deadline: bigint;
}

/** Inner calls of the exit multicall: [decrease?, collect USDC → recipient, collect WHBAR → NPM, unwrapWHBAR(min1, recipient)]. */
export function v2ExitCalls(p: V2ExitArgs, a: SaucerAddresses = TESTNET_SAUCER): string[] {
  const calls: string[] = [];
  if (p.liquidity > 0n) {
    calls.push(npmIface.encodeFunctionData('decreaseLiquidity', [{ tokenSN: p.serial, liquidity: p.liquidity, amount0Min: p.amount0Min, amount1Min: p.amount1Min, deadline: p.deadline }]));
  }
  calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: p.serial, recipient: p.recipient, amount0Max: MAX_U128, amount1Max: 0n }]));
  calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: p.serial, recipient: longZero(a.npmId), amount0Max: 0n, amount1Max: MAX_U128 }]));
  calls.push(npmIface.encodeFunctionData('unwrapWHBAR', [p.amount1Min, p.recipient]));
  return calls;
}

export function v2ExitCall(p: V2ExitArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const data = npmIface.encodeFunctionData('multicall', [v2ExitCalls(p, a)]);
  return { contractId: a.npmId, data, gas: SAUCER_GAS.v2Exit, payableTinybar: 0n };
}

/** Decode the exit multicall result: USDC and HBAR collected. */
export function decodeV2ExitResult(callResult: string, liquidity: bigint): { usdc: bigint; hbar: bigint } {
  const [results] = npmIface.decodeFunctionResult('multicall', callResult) as unknown as [string[]];
  const off = liquidity > 0n ? 1 : 0;
  const c0 = npmIface.decodeFunctionResult('collect', results[off]!);
  const c1 = npmIface.decodeFunctionResult('collect', results[off + 1]!);
  return { usdc: c0[0] as bigint, hbar: c1[1] as bigint };
}

/** Decode the mint multicall result. */
export function decodeV2MintResult(callResult: string): { serial: number; liquidity: bigint; amount0: bigint; amount1: bigint } {
  const [results] = npmIface.decodeFunctionResult('multicall', callResult) as unknown as [string[]];
  const r = npmIface.decodeFunctionResult('mint', results[0]!);
  return { serial: Number(r[0]), liquidity: r[1] as bigint, amount0: r[2] as bigint, amount1: r[3] as bigint };
}

export function v2BurnCall(serial: number, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  return { contractId: a.npmId, data: npmIface.encodeFunctionData('burn', [serial]), gas: SAUCER_GAS.v2Burn, payableTinybar: 0n };
}

export function positionsCallData(serial: number): string {
  return npmIface.encodeFunctionData('positions', [serial]);
}

export interface V2PositionRaw {
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}

export function decodePositions(raw: string): V2PositionRaw {
  const p = npmIface.decodeFunctionResult('positions', raw);
  return {
    token0: String(p[0]),
    token1: String(p[1]),
    fee: Number(p[2]),
    tickLower: Number(p[3]),
    tickUpper: Number(p[4]),
    liquidity: p[5] as bigint,
    tokensOwed0: p[8] as bigint,
    tokensOwed1: p[9] as bigint,
  };
}

/** Single-hop V2 path for a swap direction (fee-encoded). */
export function v2Path(direction: SwapDir, a: SaucerAddresses = TESTNET_SAUCER): string {
  const [tin, tout] = direction === 'hbar->usdc' ? [a.whbarEvm, a.usdcEvm] : [a.usdcEvm, a.whbarEvm];
  return solidityPacked(['address', 'uint24', 'address'], [tin, a.v2Fee, tout]);
}

export function v2QuoteExactInData(tokenInEvm: string, tokenOutEvm: string, amountIn: bigint, fee: number = TESTNET_SAUCER.v2Fee): string {
  const path = solidityPacked(['address', 'uint24', 'address'], [tokenInEvm, fee, tokenOutEvm]);
  return quoterIface.encodeFunctionData('quoteExactInput', [path, amountIn]);
}

export interface SwapExactInArgs {
  direction: SwapDir;
  /** HBAR in tinybar (hbar->usdc) or USDC base units (usdc->hbar). */
  amountIn: bigint;
  /** USDC base units (hbar->usdc) or tinybar (usdc->hbar). Must be > 0 (checked by callers / policy). */
  minOut: bigint;
  recipient: string;
  deadline: bigint;
}

/**
 * V2 exact-input swap through the SwapRouter:
 *   hbar->usdc: multicall[exactInput(WHBAR→USDC, recipient = us), refundETH], value = amountIn
 *   usdc->hbar: multicall[exactInput(USDC→WHBAR, recipient = router), unwrapWHBAR(minOut, us)]
 */
export function v2SwapExactInCall(p: SwapExactInArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const path = v2Path(p.direction, a);
  if (p.direction === 'hbar->usdc') {
    const swap = routerV2Iface.encodeFunctionData('exactInput', [{ path, recipient: p.recipient, deadline: p.deadline, amountIn: p.amountIn, amountOutMinimum: p.minOut }]);
    const data = routerV2Iface.encodeFunctionData('multicall', [[swap, routerV2Iface.encodeFunctionData('refundETH')]]);
    return { contractId: a.routerV2Id, data, gas: SAUCER_GAS.v2SwapHbarIn, payableTinybar: p.amountIn };
  }
  const swap = routerV2Iface.encodeFunctionData('exactInput', [{ path, recipient: longZero(a.routerV2Id), deadline: p.deadline, amountIn: p.amountIn, amountOutMinimum: p.minOut }]);
  const data = routerV2Iface.encodeFunctionData('multicall', [[swap, routerV2Iface.encodeFunctionData('unwrapWHBAR', [p.minOut, p.recipient])]]);
  return { contractId: a.routerV2Id, data, gas: SAUCER_GAS.v2SwapUsdcIn, payableTinybar: 0n };
}

// ---------------------------------------------------------------------------------------------
// V1 (RouterV3 0.0.19264)
// ---------------------------------------------------------------------------------------------

export function v1SwapExactInCall(p: SwapExactInArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  if (p.direction === 'hbar->usdc') {
    const data = routerV1Iface.encodeFunctionData('swapExactETHForTokens', [p.minOut, [a.whbarEvm, a.usdcEvm], p.recipient, p.deadline]);
    return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1SwapHbarIn, payableTinybar: p.amountIn };
  }
  const data = routerV1Iface.encodeFunctionData('swapExactTokensForETH', [p.amountIn, p.minOut, [a.usdcEvm, a.whbarEvm], p.recipient, p.deadline]);
  return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1SwapUsdcIn, payableTinybar: 0n };
}

export interface V1AddArgs {
  usdc: bigint;
  minUsdc: bigint;
  minHbar: bigint;
  /** HBAR attached (tinybar; the router refunds the unused part). */
  hbarPayTinybar: bigint;
  recipient: string;
  deadline: bigint;
}

export function v1AddCall(p: V1AddArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const data = routerV1Iface.encodeFunctionData('addLiquidityETH', [a.usdcEvm, p.usdc, p.minUsdc, p.minHbar, p.recipient, p.deadline]);
  return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1Add, payableTinybar: p.hbarPayTinybar };
}

export interface V1RemoveArgs {
  lpAmount: bigint;
  minUsdc: bigint;
  minHbar: bigint;
  recipient: string;
  deadline: bigint;
}

export function v1RemoveCall(p: V1RemoveArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const data = routerV1Iface.encodeFunctionData('removeLiquidityETH', [a.usdcEvm, p.lpAmount, p.minUsdc, p.minHbar, p.recipient, p.deadline]);
  return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1Remove, payableTinybar: 0n };
}
