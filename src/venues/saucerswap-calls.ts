/**
 * SaucerSwap V1/V2 call encoders shared by the two submission paths (generalized for earning mode to every
 * registered testnet twin: the USDC/WHBAR pool-9 twin — the default everywhere — and the WHBAR/SAUCE pool-2 twin,
 * the V1 USDC and SAUCE pairs, and the MasterChef farms; config/pools.testnet.json):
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
import type { V1PoolKey, V2PoolKey } from '../earn/contract.ts';
import { TESTNET_REGISTRY, v1Twin, v2Twin } from './testnet-pools.ts';

export const MAX_U128 = (1n << 128n) - 1n;

export const npmIface = new Interface(NPM_ABI);
export const routerV2Iface = new Interface(ROUTER_V2_ABI);
export const routerV1Iface = new Interface(ROUTER_V1_ABI);
export const quoterIface = new Interface(QUOTER_V2_ABI);
export const poolV2Iface = new Interface(POOL_V2_ABI);

/**
 * SaucerSwap MasterChef (V1 farms). Selectors verified against the testnet MasterChef 0.0.1187175 bytecode and its
 * transaction history: deposit 0xe2bbb158 (payable: msg.value ≥ tinycentsToTinybars(depositFee()), not refunded),
 * withdraw 0x441a3e70, userInfo 0x93f1a40b (3 words; the first is the staked LP amount), depositFee 0x67a52793,
 * tinycentsToTinybars 0x2e3cff6a, poolInfo 0x1526fe27.
 */
export const MASTERCHEF_ABI = [
  'function deposit(uint256 pid, uint256 amount) payable',
  'function withdraw(uint256 pid, uint256 amount)',
  'function userInfo(uint256 pid, address user) view returns (uint256 amount, uint256 rewardDebt, uint256 rewardDebtHbar)',
  'function depositFee() view returns (uint256)',
  'function tinycentsToTinybars(uint256 tinycents) returns (uint256)',
  'function poolInfo(uint256 pid) view returns (address lpToken, uint256 allocPoint, uint256 lastRewardTime, uint256 accSaucePerShare, uint256 accHBARPerShare)',
  'function poolLength() view returns (uint256)',
] as const;
export const masterChefIface = new Interface(MASTERCHEF_ABI);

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
  /** MasterChef deposit / withdraw (other accounts' testnet calls used 110k–846k; unused gas is refunded). */
  farmDeposit: 1_500_000,
  farmWithdraw: 1_500_000,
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
  /** SAUCE token (earning mode). */
  sauceId: string;
  sauceEvm: string;
  /** SAUCE/WHBAR V2 pool (the pool-2 twin) and its fee tier. */
  poolV2SauceId: string;
  v2SauceFee: number;
  /** SAUCE/WHBAR V1 pair LP token (the pair-156 twin). */
  v1SauceLpToken: string;
  /** MasterChef of the V1 farms. */
  masterChefId: string;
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
  sauceId: TESTNET_REGISTRY.tokens.SAUCE!.id,
  sauceEvm: TESTNET_REGISTRY.tokens.SAUCE!.evm,
  poolV2SauceId: v2Twin('v2:2').contractId,
  v2SauceFee: v2Twin('v2:2').feeTier,
  v1SauceLpToken: v1Twin('v1:156').lpToken,
  masterChefId: TESTNET_REGISTRY.masterChef.id,
});

/** Swap deadline / liquidity deadline window (seconds). */
export const DEADLINE_SEC = 600;

/** Unix-seconds deadline `sec` after `nowMs`. */
export function deadlineAt(nowMs: number = Date.now(), sec: number = DEADLINE_SEC): bigint {
  return BigInt(Math.floor(nowMs / 1000) + sec);
}

/** Exact-input swap directions. Every swap has HBAR on one side (single hop through a USDC/WHBAR or SAUCE/WHBAR pool). */
export type SwapDir = 'hbar->usdc' | 'usdc->hbar' | 'hbar->sauce' | 'sauce->hbar';
export const SWAP_DIRECTIONS: readonly SwapDir[] = ['hbar->usdc', 'usdc->hbar', 'hbar->sauce', 'sauce->hbar'];

/** Token facts of a swap direction: the non-HBAR token, whether HBAR is the input, and the V2 pool fee of the hop. */
export function swapLeg(direction: SwapDir, a: SaucerAddresses = TESTNET_SAUCER): { hbarIn: boolean; tokenId: string; tokenEvm: string; v2Fee: number; symbol: 'usdc' | 'sauce' } {
  const sauce = direction === 'hbar->sauce' || direction === 'sauce->hbar';
  return {
    hbarIn: direction === 'hbar->usdc' || direction === 'hbar->sauce',
    tokenId: sauce ? a.sauceId : a.usdcId,
    tokenEvm: sauce ? a.sauceEvm : a.usdcEvm,
    v2Fee: sauce ? a.v2SauceFee : a.v2Fee,
    symbol: sauce ? 'sauce' : 'usdc',
  };
}

/** V2 pools the encoders know (by mainnet key of the twin). */
export type V2PoolRef = V2PoolKey;
/** V1 pairs the encoders know (by mainnet key of the twin). */
export type V1PairRef = V1PoolKey;

export interface V2PoolSpec {
  pool: V2PoolRef;
  token0Evm: string;
  token1Evm: string;
  fee: number;
  /** Index of the WHBAR token (the HBAR side: sent as value on mints, collected to the NPM and unwrapped on exits). */
  hbarIndex: 0 | 1;
  /** The non-HBAR token. */
  tokenId: string;
  tokenEvm: string;
}

/** Action kind of a swap (actions.kind): `${venue}_swap_${in}_${out}`, e.g. v2_swap_hbar_usdc, v1_swap_hbar_sauce. */
export function swapKind(venue: 'v1' | 'v2', direction: SwapDir): string {
  return `${venue}_swap_${direction.replace('->', '_')}`;
}

/** Persisted intent of a swap (identical on the direct and the Agent Kit path). */
export function swapIntent<T>(direction: SwapDir, amountIn: T, minOut: T): Record<string, T> {
  if (direction === 'hbar->usdc' || direction === 'hbar->sauce') return { hbarTinybar: amountIn, minOut };
  return direction === 'usdc->hbar' ? { usdc: amountIn, minOutTinybar: minOut } : { sauce: amountIn, minOutTinybar: minOut };
}

/** Persisted intent of a V1 add (pair 160 keeps the base shape; pair 156 names the SAUCE side). */
export function v1AddIntent<T>(pair: V1PairRef, amountToken: T, hbarPay: T, minToken: T, minHbar: T): Record<string, unknown> {
  return pair === 'v1:160' ? { usdc: amountToken, hbarPay, minUsdc: minToken, minHbar } : { pair, sauce: amountToken, hbarPay, minSauce: minToken, minHbar };
}

/** Persisted intent of a V1 remove. */
export function v1RemoveIntent<T>(pair: V1PairRef, lpAmount: T, minToken: T, minHbar: T): Record<string, unknown> {
  return pair === 'v1:160' ? { lpAmount, minUsdc: minToken, minHbar } : { pair, lpAmount, minSauce: minToken, minHbar };
}

/** Token order and fee of a V2 pool ('v2:9' twin USDC/WHBAR — the default — or 'v2:2' twin WHBAR/SAUCE). */
export function v2PoolSpec(pool: V2PoolRef = 'v2:9', a: SaucerAddresses = TESTNET_SAUCER): V2PoolSpec {
  const [tokenId, tokenEvm, fee] = pool === 'v2:9' ? [a.usdcId, a.usdcEvm, a.v2Fee] : [a.sauceId, a.sauceEvm, a.v2SauceFee];
  const hbarFirst = BigInt(a.whbarEvm) < BigInt(tokenEvm);
  return { pool, token0Evm: hbarFirst ? a.whbarEvm : tokenEvm, token1Evm: hbarFirst ? tokenEvm : a.whbarEvm, fee, hbarIndex: hbarFirst ? 0 : 1, tokenId, tokenEvm };
}

/** The non-HBAR token of a V1 pair and its LP token. */
export function v1PairSpec(pair: V1PairRef = 'v1:160', a: SaucerAddresses = TESTNET_SAUCER): { pair: V1PairRef; tokenId: string; tokenEvm: string; lpToken: string } {
  return pair === 'v1:160' ? { pair, tokenId: a.usdcId, tokenEvm: a.usdcEvm, lpToken: a.v1LpToken } : { pair, tokenId: a.sauceId, tokenEvm: a.sauceEvm, lpToken: a.v1SauceLpToken };
}

// ---------------------------------------------------------------------------------------------
// V2 (NonfungiblePositionManager 0.0.1308184, SwapRouter 0.0.1414040)
// ---------------------------------------------------------------------------------------------

export interface V2MintArgs {
  tickLower: number;
  tickUpper: number;
  /** token0 base units (pool 9 twin: USDC; pool-2 twin: HBAR tinybar, sent as value). */
  amount0Desired: bigint;
  /** token1 base units (pool 9 twin: HBAR tinybar, sent as value; pool-2 twin: SAUCE). */
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: string;
  deadline: bigint;
  /** Mint fee attached (tinybar, margin included; the excess comes back through refundETH). */
  feePayTinybar: bigint;
}

/** `pool`: the V2 pool (default the USDC/WHBAR pool-9 twin); the HBAR side is attached as value. */
export function v2MintCall(p: V2MintArgs, a: SaucerAddresses = TESTNET_SAUCER, pool: V2PoolRef = 'v2:9'): ContractCallSpec {
  const s = v2PoolSpec(pool, a);
  const mint = npmIface.encodeFunctionData('mint', [
    {
      token0: s.token0Evm,
      token1: s.token1Evm,
      fee: s.fee,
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
  return { contractId: a.npmId, data, gas: SAUCER_GAS.v2Mint, payableTinybar: p.feePayTinybar + (s.hbarIndex === 1 ? p.amount1Desired : p.amount0Desired) };
}

export interface V2ExitArgs {
  serial: number;
  /** Liquidity to remove; 0 = collect only (no decreaseLiquidity call). */
  liquidity: bigint;
  /** token0 minimum of the decrease (the HBAR-side minimum is also the unwrapWHBAR minimum). */
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: string;
  deadline: bigint;
}

/**
 * Inner calls of the exit multicall (the two-collect pattern; the NPM is associated with WHBAR only, not with USDC or SAUCE):
 *   [decrease?, collect(other token → recipient), collect(WHBAR → NPM), unwrapWHBAR(HBAR-side min, recipient)].
 * Pool-9 twin (USDC token0): collect token0 → us, token1 → NPM, unwrap(amount1Min). Pool-2 twin (WHBAR token0):
 * collect token1 (SAUCE) → us, token0 → NPM, unwrap(amount0Min).
 */
export function v2ExitCalls(p: V2ExitArgs, a: SaucerAddresses = TESTNET_SAUCER, pool: V2PoolRef = 'v2:9'): string[] {
  const s = v2PoolSpec(pool, a);
  const calls: string[] = [];
  if (p.liquidity > 0n) {
    calls.push(npmIface.encodeFunctionData('decreaseLiquidity', [{ tokenSN: p.serial, liquidity: p.liquidity, amount0Min: p.amount0Min, amount1Min: p.amount1Min, deadline: p.deadline }]));
  }
  const tokenToUs = s.hbarIndex === 1 ? { amount0Max: MAX_U128, amount1Max: 0n } : { amount0Max: 0n, amount1Max: MAX_U128 };
  const whbarToNpm = s.hbarIndex === 1 ? { amount0Max: 0n, amount1Max: MAX_U128 } : { amount0Max: MAX_U128, amount1Max: 0n };
  calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: p.serial, recipient: p.recipient, ...tokenToUs }]));
  calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: p.serial, recipient: longZero(a.npmId), ...whbarToNpm }]));
  calls.push(npmIface.encodeFunctionData('unwrapWHBAR', [s.hbarIndex === 1 ? p.amount1Min : p.amount0Min, p.recipient]));
  return calls;
}

export function v2ExitCall(p: V2ExitArgs, a: SaucerAddresses = TESTNET_SAUCER, pool: V2PoolRef = 'v2:9'): ContractCallSpec {
  const data = npmIface.encodeFunctionData('multicall', [v2ExitCalls(p, a, pool)]);
  return { contractId: a.npmId, data, gas: SAUCER_GAS.v2Exit, payableTinybar: 0n };
}

/** Decode any exit multicall result: token0 / token1 amounts collected (both collects summed). */
export function decodeV2ExitAmounts(callResult: string, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  const [results] = npmIface.decodeFunctionResult('multicall', callResult) as unknown as [string[]];
  const off = liquidity > 0n ? 1 : 0;
  const c0 = npmIface.decodeFunctionResult('collect', results[off]!);
  const c1 = npmIface.decodeFunctionResult('collect', results[off + 1]!);
  return { amount0: (c0[0] as bigint) + (c1[0] as bigint), amount1: (c0[1] as bigint) + (c1[1] as bigint) };
}

/**
 * Principal removed by the exit multicall (the decreaseLiquidity result), excluding accrued fees. The slippage mins of
 * decreaseLiquidity apply to these amounts only: mins computed from the collected total (principal + fees) revert with
 * "Price slippage check" once fees exceed the slippage share (2026-12-06 live incident, position #538).
 */
export function decodeV2ExitPrincipal(callResult: string, liquidity: bigint): { amount0: bigint; amount1: bigint } {
  if (liquidity <= 0n) return { amount0: 0n, amount1: 0n };
  const [results] = npmIface.decodeFunctionResult('multicall', callResult) as unknown as [string[]];
  const d = npmIface.decodeFunctionResult('decreaseLiquidity', results[0]!);
  return { amount0: d[0] as bigint, amount1: d[1] as bigint };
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

/** Single-hop V2 path for a swap direction (fee-encoded): WHBAR ↔ USDC (pool-9 twin fee) or WHBAR ↔ SAUCE (pool-2 twin fee). */
export function v2Path(direction: SwapDir, a: SaucerAddresses = TESTNET_SAUCER): string {
  const leg = swapLeg(direction, a);
  const [tin, tout] = leg.hbarIn ? [a.whbarEvm, leg.tokenEvm] : [leg.tokenEvm, a.whbarEvm];
  return solidityPacked(['address', 'uint24', 'address'], [tin, leg.v2Fee, tout]);
}

export function v2QuoteExactInData(tokenInEvm: string, tokenOutEvm: string, amountIn: bigint, fee: number = TESTNET_SAUCER.v2Fee): string {
  const path = solidityPacked(['address', 'uint24', 'address'], [tokenInEvm, fee, tokenOutEvm]);
  return quoterIface.encodeFunctionData('quoteExactInput', [path, amountIn]);
}

export interface SwapExactInArgs {
  direction: SwapDir;
  /** HBAR in tinybar (hbar->x) or token base units (x->hbar). */
  amountIn: bigint;
  /** Token base units (hbar->x) or tinybar (x->hbar). Must be > 0 (checked by callers / policy). */
  minOut: bigint;
  recipient: string;
  deadline: bigint;
}

/**
 * V2 exact-input swap through the SwapRouter (X = USDC or SAUCE):
 *   hbar->x: multicall[exactInput(WHBAR→X, recipient = us), refundETH], value = amountIn
 *   x->hbar: multicall[exactInput(X→WHBAR, recipient = router), unwrapWHBAR(minOut, us)]
 */
export function v2SwapExactInCall(p: SwapExactInArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const path = v2Path(p.direction, a);
  if (swapLeg(p.direction, a).hbarIn) {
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

/** V1 RouterV3 exact-input swap: hbar->x swapExactETHForTokens([WHBAR, X]); x->hbar swapExactTokensForETH([X, WHBAR]). */
export function v1SwapExactInCall(p: SwapExactInArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const leg = swapLeg(p.direction, a);
  if (leg.hbarIn) {
    const data = routerV1Iface.encodeFunctionData('swapExactETHForTokens', [p.minOut, [a.whbarEvm, leg.tokenEvm], p.recipient, p.deadline]);
    return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1SwapHbarIn, payableTinybar: p.amountIn };
  }
  const data = routerV1Iface.encodeFunctionData('swapExactTokensForETH', [p.amountIn, p.minOut, [leg.tokenEvm, a.whbarEvm], p.recipient, p.deadline]);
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
  return v1AddTokenCall('v1:160', { amountToken: p.usdc, minToken: p.minUsdc, minHbar: p.minHbar, hbarPayTinybar: p.hbarPayTinybar, recipient: p.recipient, deadline: p.deadline }, a);
}

/** addLiquidityETH on any V1 twin pair (token = USDC for 'v1:160', SAUCE for 'v1:156'). */
export interface V1AddTokenArgs {
  amountToken: bigint;
  minToken: bigint;
  minHbar: bigint;
  /** HBAR attached (tinybar; the router refunds the unused part). */
  hbarPayTinybar: bigint;
  recipient: string;
  deadline: bigint;
}

export function v1AddTokenCall(pair: V1PairRef, p: V1AddTokenArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const t = v1PairSpec(pair, a);
  const data = routerV1Iface.encodeFunctionData('addLiquidityETH', [t.tokenEvm, p.amountToken, p.minToken, p.minHbar, p.recipient, p.deadline]);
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
  return v1RemoveTokenCall('v1:160', { lpAmount: p.lpAmount, minToken: p.minUsdc, minHbar: p.minHbar, recipient: p.recipient, deadline: p.deadline }, a);
}

/** removeLiquidityETH on any V1 twin pair (the router associates the token with itself inside the call: 3.0M gas). */
export interface V1RemoveTokenArgs {
  lpAmount: bigint;
  minToken: bigint;
  minHbar: bigint;
  recipient: string;
  deadline: bigint;
}

export function v1RemoveTokenCall(pair: V1PairRef, p: V1RemoveTokenArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  const t = v1PairSpec(pair, a);
  const data = routerV1Iface.encodeFunctionData('removeLiquidityETH', [t.tokenEvm, p.lpAmount, p.minToken, p.minHbar, p.recipient, p.deadline]);
  return { contractId: a.routerV1Id, data, gas: SAUCER_GAS.v1Remove, payableTinybar: 0n };
}

// ---------------------------------------------------------------------------------------------
// MasterChef farms (V1 LP staking)
// ---------------------------------------------------------------------------------------------

export interface FarmDepositArgs {
  pid: number;
  /** LP base units (needs an LP allowance to the MasterChef). */
  amount: bigint;
  /** Deposit fee attached (tinybar ≥ tinycentsToTinybars(depositFee())); NOT refunded by the MasterChef. */
  feeTinybar: bigint;
}

export function farmDepositCall(p: FarmDepositArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  return { contractId: a.masterChefId, data: masterChefIface.encodeFunctionData('deposit', [p.pid, p.amount]), gas: SAUCER_GAS.farmDeposit, payableTinybar: p.feeTinybar };
}

export interface FarmWithdrawArgs {
  pid: number;
  /** LP base units; pending SAUCE rewards are paid to the caller (needs the SAUCE association). */
  amount: bigint;
}

export function farmWithdrawCall(p: FarmWithdrawArgs, a: SaucerAddresses = TESTNET_SAUCER): ContractCallSpec {
  return { contractId: a.masterChefId, data: masterChefIface.encodeFunctionData('withdraw', [p.pid, p.amount]), gas: SAUCER_GAS.farmWithdraw, payableTinybar: 0n };
}
