/**
 * SaucerSwap V1/V2 execution on Hedera testnet (the "rail"). Recipes follow research/03:
 * - V2 mint: multicall[mint, refundETH], payable = mintFee×1.03 + HBAR, gas 2.0M, USDC allowance → NPM
 * - V2 exit: multicall[decrease, collect(USDC→us), collect(WHBAR→NPM), unwrapWHBAR(min, us)], gas 1.5M
 * - never hold WHBAR, never touch the WHBAR contract 0.0.15057
 *
 * Every write is a typed `RailOperation` (calldata from ./saucerswap-calls.ts). It is submitted either
 *   - directly: `Executor.run` (default; scripts and tests), or
 *   - through a `RailRoute` (`rail.via(route)`): the live worker routes operations through the
 *     LiquidityOS Hedera Agent Kit plugin (src/adapters/agentkit), which ends in the same Executor.
 * Reads (pool, reserves, mint fee) go through `RailReads` so they can be faked in tests.
 */
import type { Transaction } from '@hiero-ledger/sdk';
import { readClPool, readCpPool, readMintFeeTinybar } from '../data/readers.ts';
import { makePool, quoteMint, positionAmounts, type MintQuote } from '../engine/uniswap.ts';
import type { Executor, TxOutcome } from '../exec/tx.ts';
import type { ClPoolState, CpPoolState } from '../types.ts';
import {
  decodePositions,
  decodeV2ExitPrincipal,
  decodeV2ExitResult,
  decodeV2MintResult,
  deadlineAt,
  longZero,
  MAX_U128,
  positionsCallData,
  quoterIface,
  routerV1Iface,
  TESTNET_SAUCER,
  v1AddCall,
  v1RemoveCall,
  v1SwapExactInCall,
  v2BurnCall,
  v2ExitCall,
  v2MintCall,
  v2QuoteExactInData,
  v2SwapExactInCall,
  swapIntent,
  swapKind,
  type ContractCallSpec,
  type FarmDepositArgs,
  type FarmWithdrawArgs,
  type SwapDir,
  type SwapExactInArgs,
  type V1AddArgs,
  type V1AddTokenArgs,
  type V1PairRef,
  type V1RemoveArgs,
  type V1RemoveTokenArgs,
  type V2ExitArgs,
  type V2MintArgs,
  type V2PoolRef,
} from './saucerswap-calls.ts';
import { TESTNET } from '../config/constants.ts';

export { longZero, MAX_U128 };

const A = TESTNET_SAUCER;
const T = TESTNET;
const NPM_EVM = longZero(A.npmId);
const ROUTER_V1_EVM = longZero(A.routerV1Id);
const QUOTER_EVM = longZero(A.quoterId);

export interface V2PositionInfo {
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  amount0: bigint; // at current price
  amount1: bigint;
}

/** Network reads the rail needs besides the executor's mirror client (fakeable in tests). */
export interface RailReads {
  clPool(): Promise<ClPoolState>;
  cpPool(): Promise<CpPoolState>;
  mintFeeTinybar(): Promise<{ tinybar: bigint }>;
}

export const NETWORK_RAIL_READS: RailReads = {
  clPool: () => readClPool('testnet'),
  cpPool: () => readCpPool('testnet'),
  mintFeeTinybar: () => readMintFeeTinybar('testnet'),
};

/**
 * A typed venue operation (tool-agnostic). bigint amounts are exact base units.
 * `pool` / `pair` select a registered testnet twin (default: the USDC/WHBAR pool-9 twin / pair-160 twin).
 * Earning mode adds the SAUCE twins, the MasterChef farms, HTS token association and native staking.
 */
export type RailOp =
  | { op: 'approve'; tokenId: string; spenderId: string; amount: bigint }
  | { op: 'approve_nft'; tokenId: string; serial: number; spenderId: string }
  | { op: 'v2_mint'; args: V2MintArgs; slippageBps: number; liquidity?: string; pool?: V2PoolRef }
  | { op: 'v2_exit'; args: V2ExitArgs; slippageBps: number; pool?: V2PoolRef }
  | { op: 'v2_burn'; serial: number }
  | { op: 'v2_swap'; args: SwapExactInArgs; slippageBps: number }
  | { op: 'v1_swap'; args: SwapExactInArgs; slippageBps: number }
  | { op: 'v1_add'; args: V1AddArgs; slippageBps: number }
  | { op: 'v1_remove'; args: V1RemoveArgs; slippageBps: number }
  | { op: 'v1_add_token'; pair: V1PairRef; args: V1AddTokenArgs; slippageBps: number }
  | { op: 'v1_remove_token'; pair: V1PairRef; args: V1RemoveTokenArgs; slippageBps: number }
  | { op: 'farm_deposit'; pair: V1PairRef; args: FarmDepositArgs }
  | { op: 'farm_withdraw'; pair: V1PairRef; args: FarmWithdrawArgs }
  | { op: 'token_associate'; accountId: string; tokenIds: string[] }
  | { op: 'stake_account'; accountId: string; nodeId: number; declineReward: boolean };

/** One write: the action-table identity (kind/venue/intent), the typed op, and its direct-path transaction. */
export interface RailOperation {
  kind: string;
  venue: string;
  intent: Record<string, unknown>;
  op: RailOp;
  /** Direct path: the unfrozen transaction for Executor.run. */
  build(): Transaction;
}

/** Alternative submission path for rail operations (e.g. the Hedera Agent Kit plugin). */
export interface RailRoute {
  readonly name: string;
  submit(operation: RailOperation, decisionId?: string): Promise<TxOutcome>;
}

export class SaucerSwapRail {
  constructor(
    readonly exec: Executor,
    readonly hotId: string,
    readonly hotEvm: string,
    readonly reads: RailReads = NETWORK_RAIL_READS,
    readonly route?: RailRoute,
  ) {}

  /** The same rail submitting through `route` (undefined = directly through the executor). */
  via(route: RailRoute | undefined): SaucerSwapRail {
    return new SaucerSwapRail(this.exec, this.hotId, this.hotEvm, this.reads, route);
  }

  /** 'direct' or the route name (e.g. 'agentkit'). */
  get routeName(): string {
    return this.route?.name ?? 'direct';
  }

  private get mirror() {
    return this.exec.mirror;
  }

  private contractTx(spec: ContractCallSpec): Transaction {
    return this.exec.contractCall(spec.contractId, spec.data, spec.gas, spec.payableTinybar);
  }

  /** Submit one operation through the route, or directly through the executor (persisted intent either way). */
  private submit(operation: RailOperation, decisionId?: string): Promise<TxOutcome> {
    if (this.route) return this.route.submit(operation, decisionId);
    return this.exec.run(operation.kind, operation.venue, operation.intent, operation.build(), decisionId);
  }

  async v2Pool(): Promise<{ state: ClPoolState; pool: ReturnType<typeof makePool> }> {
    const state = await this.reads.clPool();
    const pool = makePool({
      chainId: T.chainId,
      token0: { evm: state.token0, decimals: state.decimals0 },
      token1: { evm: state.token1, decimals: state.decimals1 },
      fee: state.fee,
      tickSpacing: state.tickSpacing,
      sqrtPriceX96: state.sqrtPriceX96,
      liquidity: state.liquidity,
      tick: state.tick,
    });
    return { state, pool };
  }

  async balances(): Promise<{ hbarTinybar: bigint; usdc: bigint; v1Lp: bigint; v2Serials: number[] }> {
    const acct = await this.mirror.get<{ balance: { balance: number; tokens: Array<{ token_id: string; balance: number }> } }>(`/accounts/${this.hotId}`);
    const tok = (id: string) => BigInt(acct.balance.tokens.find((t) => t.token_id === id)?.balance ?? 0);
    const nfts = await this.mirror.paginate<{ serial_number: number }>(`/accounts/${this.hotId}/nfts?token.id=${A.v2LpNft}&limit=100`, 'nfts');
    return { hbarTinybar: BigInt(acct.balance.balance), usdc: tok(A.usdcId), v1Lp: tok(A.v1LpToken), v2Serials: nfts.map((n) => n.serial_number) };
  }

  async tokenAllowance(tokenId: string, spenderId: string): Promise<bigint> {
    const r = await this.mirror.get<{ allowances: Array<{ amount: number; spender: string; token_id: string }> }>(
      `/accounts/${this.hotId}/allowances/tokens?spender.id=${spenderId}&token.id=${tokenId}`,
    );
    return BigInt(r.allowances[0]?.amount ?? 0);
  }

  /** Approve exactly `amount` if the current allowance is lower. Returns the approval outcome, if any. */
  async ensureAllowance(tokenId: string, spenderId: string, amount: bigint, decisionId?: string): Promise<TxOutcome | null> {
    if (amount <= 0n) return null;
    if ((await this.tokenAllowance(tokenId, spenderId)) >= amount) return null;
    const out = await this.submit(
      { kind: 'approve', venue: 'hts', intent: { tokenId, spenderId, amount }, op: { op: 'approve', tokenId, spenderId, amount }, build: () => this.exec.approveToken(tokenId, spenderId, amount) },
      decisionId,
    );
    if (out.status !== 'SUCCESS') throw new Error(`allowance approval failed: ${out.status} ${out.hashscan}`);
    return out;
  }

  // ---------------- V2 ----------------

  quote(pool: ReturnType<typeof makePool>, tickLower: number, tickUpper: number, usdcMax: bigint, hbarMaxTinybar: bigint, slippageBps = 100): MintQuote {
    return quoteMint(pool, tickLower, tickUpper, usdcMax, hbarMaxTinybar, slippageBps);
  }

  /** `opts.slippageBps`: the slippage the quote's mins were derived with (policy-checked on the Agent Kit route). */
  async v2Mint(q: MintQuote, decisionId?: string, opts: { slippageBps?: number } = {}): Promise<{ outcome: TxOutcome; serial?: number; liquidity?: bigint; amount0?: bigint; amount1?: bigint }> {
    await this.ensureAllowance(A.usdcId, A.npmId, q.amount0Desired, decisionId);
    const fee = await this.reads.mintFeeTinybar();
    const feePay = (fee.tinybar * 103n) / 100n + 1n;
    const args: V2MintArgs = {
      tickLower: q.tickLower,
      tickUpper: q.tickUpper,
      amount0Desired: q.amount0Desired,
      amount1Desired: q.amount1Desired,
      amount0Min: q.amount0Min,
      amount1Min: q.amount1Min,
      recipient: this.hotEvm,
      deadline: deadlineAt(),
      feePayTinybar: feePay,
    };
    const spec = v2MintCall(args);
    const outcome = await this.submit(
      { kind: 'v2_mint', venue: 'saucerswap-v2', intent: { quote: q, feePayTinybar: feePay }, op: { op: 'v2_mint', args, slippageBps: opts.slippageBps ?? 100, liquidity: q.liquidity }, build: () => this.contractTx(spec) },
      decisionId,
    );
    if (outcome.status !== 'SUCCESS' || !outcome.callResult) return { outcome };
    const r = decodeV2MintResult(outcome.callResult);
    return { outcome, ...r };
  }

  async v2Positions(): Promise<V2PositionInfo[]> {
    const { v2Serials } = await this.balances();
    const { pool } = await this.v2Pool();
    const out: V2PositionInfo[] = [];
    for (const serial of v2Serials) {
      const p = decodePositions(await this.mirror.ethCall(NPM_EVM, positionsCallData(serial)));
      const amts = p.liquidity > 0n ? positionAmounts(pool, p.tickLower, p.tickUpper, p.liquidity) : { amount0: 0n, amount1: 0n };
      out.push({ serial, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, tokensOwed0: p.tokensOwed0, tokensOwed1: p.tokensOwed1, ...amts });
    }
    return out;
  }

  private exitArgs(serial: number, liquidity: bigint, min0: bigint, min1: bigint): V2ExitArgs {
    return { serial, liquidity, amount0Min: min0, amount1Min: min1, recipient: this.hotEvm, deadline: deadlineAt() };
  }

  /** Free dry run of the exit multicall from the hot account: returns token amounts it would collect. */
  async v2SimulateExit(serial: number, liquidity: bigint): Promise<{ usdc: bigint; hbar: bigint }> {
    const data = v2ExitCall(this.exitArgs(serial, liquidity, 0n, 0n)).data;
    const raw = await this.mirror.ethCall(NPM_EVM, data, { from: this.hotEvm });
    return decodeV2ExitResult(raw, liquidity);
  }

  /** Exit a V2 position completely (or collect only when liquidity is 0). Mins = simulation × (1 − slippage), default 1%. */
  async v2Exit(serial: number, liquidity: bigint, decisionId?: string, slippageBps = 100): Promise<{ outcome: TxOutcome; expected: { usdc: bigint; hbar: bigint } }> {
    const sim = await this.v2SimulateExit(serial, liquidity);
    // mins on the principal (decreaseLiquidity's check), never on principal + fees (see decodeV2ExitPrincipal)
    const principal = decodeV2ExitPrincipal(await this.mirror.ethCall(NPM_EVM, v2ExitCall(this.exitArgs(serial, liquidity, 0n, 0n)).data, { from: this.hotEvm }), liquidity);
    const keep = BigInt(10_000 - Math.max(0, Math.min(9_999, Math.round(slippageBps))));
    const min0 = (principal.amount0 * keep) / 10_000n;
    const min1 = (principal.amount1 * keep) / 10_000n;
    const args = this.exitArgs(serial, liquidity, min0, min1);
    const spec = v2ExitCall(args);
    const outcome = await this.submit(
      { kind: 'v2_exit', venue: 'saucerswap-v2', intent: { serial, liquidity, min0, min1 }, op: { op: 'v2_exit', args, slippageBps }, build: () => this.contractTx(spec) },
      decisionId,
    );
    return { outcome, expected: sim };
  }

  /** Burn an empty, fully collected position NFT (needs an NFT allowance to the NPM). */
  async v2Burn(serial: number, decisionId?: string): Promise<TxOutcome> {
    const appr = await this.submit(
      {
        kind: 'approve_nft',
        venue: 'hts',
        intent: { serial },
        op: { op: 'approve_nft', tokenId: A.v2LpNft, serial, spenderId: A.npmId },
        build: () => this.exec.approveNft(A.v2LpNft, serial, A.npmId),
      },
      decisionId,
    );
    if (appr.status !== 'SUCCESS') throw new Error(`NFT approval failed: ${appr.status}`);
    const spec = v2BurnCall(serial);
    return this.submit({ kind: 'v2_burn', venue: 'saucerswap-v2', intent: { serial }, op: { op: 'v2_burn', serial }, build: () => this.contractTx(spec) }, decisionId);
  }

  /** V2 quote (free): exact input along a single-hop path. */
  async v2QuoteExactIn(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    const raw = await this.mirror.ethCall(QUOTER_EVM, v2QuoteExactInData(tokenIn, tokenOut, amountIn, A.v2Fee));
    return quoterIface.decodeFunctionResult('quoteExactInput', raw)[0] as bigint;
  }

  /** A swap operation in any direction (USDC or SAUCE against HBAR); the caller handles the input-token allowance. */
  swapOperation(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint, minOut: bigint, slippageBps: number): RailOperation {
    const args: SwapExactInArgs = { direction, amountIn, minOut, recipient: this.hotEvm, deadline: deadlineAt() };
    const spec = venue === 'v2' ? v2SwapExactInCall(args) : v1SwapExactInCall(args);
    return { kind: swapKind(venue, direction), venue: `saucerswap-${venue}`, intent: swapIntent(direction, amountIn, minOut), op: { op: venue === 'v2' ? 'v2_swap' : 'v1_swap', args, slippageBps }, build: () => this.contractTx(spec) };
  }

  /** Build the direct-path transaction of a contract call spec (used by the earning-mode rail). */
  buildContractTx(spec: ContractCallSpec): Transaction {
    return this.contractTx(spec);
  }

  /** Submit one operation (route or direct; persisted intent either way). Used by the earning-mode rail. */
  submitOperation(operation: RailOperation, decisionId?: string): Promise<TxOutcome> {
    return this.submit(operation, decisionId);
  }

  /** `slippageBps`: the slippage `minOut` was derived with (default 1%; policy-checked on the Agent Kit route). */
  async v2SwapHbarForUsdc(hbarTinybar: bigint, minOut: bigint, decisionId?: string, slippageBps = 100): Promise<TxOutcome> {
    if (minOut <= 0n) throw new Error('minOut must be > 0');
    return this.submit(this.swapOperation('v2', 'hbar->usdc', hbarTinybar, minOut, slippageBps), decisionId);
  }

  async v2SwapUsdcForHbar(usdc: bigint, minOutTinybar: bigint, decisionId?: string, slippageBps = 100): Promise<TxOutcome> {
    if (minOutTinybar <= 0n) throw new Error('minOut must be > 0');
    await this.ensureAllowance(A.usdcId, A.routerV2Id, usdc, decisionId);
    return this.submit(this.swapOperation('v2', 'usdc->hbar', usdc, minOutTinybar, slippageBps), decisionId);
  }

  // ---------------- V1 ----------------

  async v1QuoteHbarToUsdc(hbarTinybar: bigint): Promise<bigint> {
    const raw = await this.mirror.ethCall(ROUTER_V1_EVM, routerV1Iface.encodeFunctionData('getAmountsOut', [hbarTinybar, [A.whbarEvm, A.usdcEvm]]));
    const amounts = routerV1Iface.decodeFunctionResult('getAmountsOut', raw)[0] as bigint[];
    return amounts[amounts.length - 1]!;
  }

  async v1QuoteUsdcToHbar(usdc: bigint): Promise<bigint> {
    const raw = await this.mirror.ethCall(ROUTER_V1_EVM, routerV1Iface.encodeFunctionData('getAmountsOut', [usdc, [A.usdcEvm, A.whbarEvm]]));
    const amounts = routerV1Iface.decodeFunctionResult('getAmountsOut', raw)[0] as bigint[];
    return amounts[amounts.length - 1]!;
  }

  async v1SwapHbarForUsdc(hbarTinybar: bigint, minOut: bigint, decisionId?: string, slippageBps = 100): Promise<TxOutcome> {
    if (minOut <= 0n) throw new Error('minOut must be > 0');
    return this.submit(this.swapOperation('v1', 'hbar->usdc', hbarTinybar, minOut, slippageBps), decisionId);
  }

  async v1SwapUsdcForHbar(usdc: bigint, minOutTinybar: bigint, decisionId?: string, slippageBps = 100): Promise<TxOutcome> {
    if (minOutTinybar <= 0n) throw new Error('minOut must be > 0');
    await this.ensureAllowance(A.usdcId, A.routerV1Id, usdc, decisionId);
    return this.submit(this.swapOperation('v1', 'usdc->hbar', usdc, minOutTinybar, slippageBps), decisionId);
  }

  /** Add V1 liquidity: USDC amount fixed, HBAR side computed from reserves (+slippage). */
  async v1Add(usdc: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const pair = await this.reads.cpPool();
    const r0 = BigInt(pair.reserve0); // USDC
    const r1 = BigInt(pair.reserve1); // WHBAR
    const hbar = (usdc * r1) / r0;
    const hbarPay = (hbar * BigInt(10_000 + slippageBps)) / 10_000n;
    await this.ensureAllowance(A.usdcId, A.routerV1Id, usdc, decisionId);
    const minUsdc = (usdc * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (hbar * BigInt(10_000 - slippageBps)) / 10_000n;
    const args: V1AddArgs = { usdc, minUsdc, minHbar, hbarPayTinybar: hbarPay, recipient: this.hotEvm, deadline: deadlineAt() };
    const spec = v1AddCall(args);
    return this.submit(
      { kind: 'v1_add', venue: 'saucerswap-v1', intent: { usdc, hbarPay, minUsdc, minHbar }, op: { op: 'v1_add', args, slippageBps }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }

  async v1Remove(lpAmount: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const pair = await this.reads.cpPool();
    const share = (x: bigint) => (lpAmount * x) / BigInt(pair.totalSupply);
    const minUsdc = (share(BigInt(pair.reserve0)) * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (share(BigInt(pair.reserve1)) * BigInt(10_000 - slippageBps)) / 10_000n;
    await this.ensureAllowance(A.v1LpToken, A.routerV1Id, lpAmount, decisionId);
    const args: V1RemoveArgs = { lpAmount, minUsdc, minHbar, recipient: this.hotEvm, deadline: deadlineAt() };
    const spec = v1RemoveCall(args);
    return this.submit(
      { kind: 'v1_remove', venue: 'saucerswap-v1', intent: { lpAmount, minUsdc, minHbar }, op: { op: 'v1_remove', args, slippageBps }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }
}
