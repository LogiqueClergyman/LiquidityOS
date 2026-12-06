/**
 * Earning-mode testnet rail: the SaucerSwap operations of every registered testnet twin (config/pools.testnet.json)
 * plus the MasterChef farms, HTS token association and native staking, on top of the base `SaucerSwapRail`.
 *
 *   V2 (pool-9 twin USDC/WHBAR, pool-2 twin WHBAR/SAUCE): read pool, positions, simulated exit; mint, exit (two-collect
 *      pattern: the NPM is associated with WHBAR only), burn.
 *   Swaps HBAR↔USDC and HBAR↔SAUCE: V2 SwapRouter (QuoterV2 quote) or V1 RouterV3 (getAmountsOut).
 *   V1 (pair-160 twin USDC/WHBAR, pair-156 twin WHBAR/SAUCE): add / remove; MasterChef deposit / withdraw of the LP.
 *   Account: TokenAssociateTransaction (SAUCE, the SAUCE LP) and AccountUpdate stakedNodeId (native staking).
 *
 * Every write is a typed `RailOperation` submitted through the base rail's route (the liquidityos-saucerswap Agent
 * Kit plugin with the policy hooks) or directly through `Executor.run` (persisted intent either way). Reads go through
 * the executor's mirror client (fakeable). The WHBAR contract 0.0.15057 is never called or approved.
 */
import type { Transaction } from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import { PAIR_V1_ABI } from '../abi/index.ts';
import { TESTNET } from '../config/constants.ts';
import type { V1PoolKey, V2PoolKey } from '../earn/contract.ts';
import { makePool, positionAmounts, quoteMint, type MintQuote } from '../engine/uniswap.ts';
import type { TxOutcome } from '../exec/tx.ts';
import { stakeAccountTx, tokenAssociateTx } from './hedera-account.ts';
import {
  decodePositions,
  decodeV2ExitAmounts,
  decodeV2ExitPrincipal,
  decodeV2MintResult,
  deadlineAt,
  farmDepositCall,
  farmWithdrawCall,
  longZero,
  masterChefIface,
  positionsCallData,
  poolV2Iface,
  quoterIface,
  routerV1Iface,
  swapLeg,
  TESTNET_SAUCER,
  v1AddIntent,
  v1AddTokenCall,
  v1PairSpec,
  v1RemoveIntent,
  v1RemoveTokenCall,
  v2ExitCall,
  v2MintCall,
  v2PoolSpec,
  v2QuoteExactInData,
  type ContractCallSpec,
  type SaucerAddresses,
  type SwapDir,
  type V2ExitArgs,
  type V2MintArgs,
} from './saucerswap-calls.ts';
import type { RailOperation, RailRoute, SaucerSwapRail } from './saucerswap.ts';
import { pFromReserves, pFromSqrtPriceX96, TESTNET_REGISTRY, v1Twin, v2Twin, type TestnetRegistry, type V1Twin, type V2Twin } from './testnet-pools.ts';

export interface AccountView {
  hbarTinybar: bigint;
  /** Associated tokens and their balances (base units). */
  tokens: Map<string, bigint>;
  /** Native staking: node id the account is staked to (null = not staked to a node). */
  stakedNodeId: number | null;
  stakedAccountId: string | null;
  declineReward: boolean;
  pendingRewardTinybar: number;
}

export interface V2PoolView {
  key: V2PoolKey;
  twin: V2Twin;
  tick: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  fee: number;
  tickSpacing: number;
  /** Price in the mainnet P units of the twin's family (S for v2:9, R for v2:2). */
  P: number;
}

export interface V1PairView {
  key: V1PoolKey;
  twin: V1Twin;
  reserve0: bigint;
  reserve1: bigint;
  /** LP token total supply (HTS). */
  totalSupply: bigint;
  /** Pair price in the mainnet P units (reserves). */
  P: number;
}

export interface PortfolioV2PositionInfo {
  serial: number;
  /** The twin the position belongs to (undefined: a position on an unregistered pool, never touched). */
  pool?: V2PoolKey;
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}

/** Measured / assumed testnet HBAR costs of the earning-mode operations (beyond src/exec/mirror.ts RAIL_GAS_HBAR). */
export const PORTFOLIO_GAS_HBAR = {
  /** HTS association, per token (≈ $0.05; research/README §5). */
  associatePerToken: 1.07,
  /** AccountUpdate (staking) ≈ $0.0002 — negligible. */
  stakeUpdate: 0.01,
  /** MasterChef deposit gas (other accounts' testnet deposits used 110k–190k gas) — ASSUMPTION until measured. */
  farmDepositGas: 0.6,
  /** MasterChef deposit fee: $0.25 (depositFee() tinycent) ≈ 5.5 testnet HBAR; read on-chain at execution. */
  farmDepositFee: 5.6,
  /** MasterChef withdraw gas (140k–846k gas observed) — ASSUMPTION until measured. */
  farmWithdraw: 1.2,
} as const;

const pairIface = new Interface(PAIR_V1_ABI);

/** The read/write surface the portfolio mirror needs (PortfolioRail implements it; tests fake it). */
export interface PortfolioRailApi {
  readonly hotId: string;
  readonly hotEvm: string;
  readonly routeName: string;
  via(route: RailRoute | undefined): PortfolioRailApi;
  account(): Promise<AccountView>;
  v2Pool(key: V2PoolKey): Promise<V2PoolView>;
  v1Pair(key: V1PoolKey): Promise<V1PairView>;
  v2Positions(): Promise<PortfolioV2PositionInfo[]>;
  simulateExit(pool: V2PoolKey, serial: number, liquidity: bigint): Promise<{ amount0: bigint; amount1: bigint }>;
  farmStaked(key: V1PoolKey): Promise<bigint>;
  farmDepositFeeTinybar(): Promise<bigint>;
  quote(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint): Promise<bigint>;
  quoteMint(view: V2PoolView, tickLower: number, tickUpper: number, amount0Max: bigint, amount1Max: bigint, slippageBps: number): MintQuote;
  associate(tokenIds: string[], decisionId?: string): Promise<TxOutcome>;
  stake(nodeId: number, decisionId?: string): Promise<TxOutcome>;
  v2Mint(pool: V2PoolKey, q: MintQuote, decisionId?: string, opts?: { slippageBps?: number }): Promise<{ outcome: TxOutcome; serial?: number; liquidity?: bigint; amount0?: bigint; amount1?: bigint }>;
  v2Exit(pool: V2PoolKey, serial: number, liquidity: bigint, decisionId?: string, slippageBps?: number): Promise<{ outcome: TxOutcome; expected: { amount0: bigint; amount1: bigint } }>;
  v2Burn(serial: number, decisionId?: string): Promise<TxOutcome>;
  swap(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint, minOut: bigint, decisionId?: string, slippageBps?: number): Promise<TxOutcome>;
  v1Add(pair: V1PoolKey, amountToken: bigint, slippageBps: number, decisionId?: string): Promise<TxOutcome>;
  v1Remove(pair: V1PoolKey, lp: bigint, slippageBps: number, decisionId?: string): Promise<TxOutcome>;
  farmDeposit(pair: V1PoolKey, lp: bigint, decisionId?: string): Promise<TxOutcome>;
  farmWithdraw(pair: V1PoolKey, lp: bigint, decisionId?: string): Promise<TxOutcome>;
  /** Wait until the mirror shows an allowance ≥ amount (after an approval). */
  waitAllowance?(tokenId: string, spender: string, amount: bigint, timeoutMs?: number): Promise<void>;
}

export class PortfolioRail implements PortfolioRailApi {
  constructor(
    readonly base: SaucerSwapRail,
    readonly a: SaucerAddresses = TESTNET_SAUCER,
    readonly reg: TestnetRegistry = TESTNET_REGISTRY,
    /** How long to wait for the mirror to show a fresh allowance after an approval (0 = do not wait; tests). */
    readonly allowanceWaitMs: number = 15_000,
  ) {}

  get hotId(): string {
    return this.base.hotId;
  }
  get hotEvm(): string {
    return this.base.hotEvm;
  }
  get routeName(): string {
    return this.base.routeName;
  }
  via(route: RailRoute | undefined): PortfolioRail {
    return new PortfolioRail(this.base.via(route), this.a, this.reg, this.allowanceWaitMs);
  }
  private get mirror() {
    return this.base.exec.mirror;
  }
  private submit(operation: RailOperation, decisionId?: string): Promise<TxOutcome> {
    return this.base.submitOperation(operation, decisionId);
  }
  private contractTx(spec: ContractCallSpec): Transaction {
    return this.base.buildContractTx(spec);
  }

  // ------------------------------------------------------------------ reads

  async account(): Promise<AccountView> {
    const r = await this.mirror.get<{
      balance: { balance: number; tokens: Array<{ token_id: string; balance: number }> };
      staked_node_id?: number | null;
      staked_account_id?: string | null;
      decline_reward?: boolean;
      pending_reward?: number;
    }>(`/accounts/${this.hotId}`);
    const tokens = new Map<string, bigint>();
    for (const t of r.balance.tokens ?? []) tokens.set(t.token_id, BigInt(t.balance));
    return {
      hbarTinybar: BigInt(r.balance.balance),
      tokens,
      stakedNodeId: r.staked_node_id === undefined || r.staked_node_id === null || r.staked_node_id < 0 ? null : r.staked_node_id,
      stakedAccountId: r.staked_account_id ?? null,
      declineReward: r.decline_reward === true,
      pendingRewardTinybar: r.pending_reward ?? 0,
    };
  }

  async v2Pool(key: V2PoolKey): Promise<V2PoolView> {
    const twin = v2Twin(key, this.reg);
    const call = async (fn: string) => poolV2Iface.decodeFunctionResult(fn, await this.mirror.ethCall(twin.evm, poolV2Iface.encodeFunctionData(fn)));
    const [slot0, liq, fee, spacing, t0, t1] = await Promise.all([call('slot0'), call('liquidity'), call('fee'), call('tickSpacing'), call('token0'), call('token1')]);
    if (String(t0[0]).toLowerCase() !== twin.token0.evm || String(t1[0]).toLowerCase() !== twin.token1.evm) throw new Error(`${key} twin ${twin.contractId}: on-chain token order differs from the registry`);
    if (Number(fee[0]) !== twin.feeTier || Number(spacing[0]) !== twin.tickSpacing) throw new Error(`${key} twin ${twin.contractId}: fee/spacing differ from the registry`);
    const sqrt = slot0[0] as bigint;
    return { key, twin, tick: Number(slot0[1]), sqrtPriceX96: sqrt, liquidity: liq[0] as bigint, fee: Number(fee[0]), tickSpacing: Number(spacing[0]), P: pFromSqrtPriceX96(twin, sqrt) };
  }

  async v1Pair(key: V1PoolKey): Promise<V1PairView> {
    const twin = v1Twin(key, this.reg);
    const res = pairIface.decodeFunctionResult('getReserves', await this.mirror.ethCall(twin.evm, pairIface.encodeFunctionData('getReserves')));
    const lp = await this.mirror.get<{ total_supply: string }>(`/tokens/${twin.lpToken}`);
    const r0 = res[0] as bigint;
    const r1 = res[1] as bigint;
    return { key, twin, reserve0: r0, reserve1: r1, totalSupply: BigInt(lp.total_supply), P: pFromReserves(twin, r0, r1) };
  }

  async v2Positions(): Promise<PortfolioV2PositionInfo[]> {
    const nfts = await this.mirror.paginate<{ serial_number: number }>(`/accounts/${this.hotId}/nfts?token.id=${this.a.v2LpNft}&limit=100`, 'nfts');
    const out: PortfolioV2PositionInfo[] = [];
    for (const n of nfts) {
      const p = decodePositions(await this.mirror.ethCall(longZero(this.a.npmId), positionsCallData(n.serial_number)));
      const info: PortfolioV2PositionInfo = { serial: n.serial_number, token0: p.token0.toLowerCase(), token1: p.token1.toLowerCase(), fee: p.fee, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, tokensOwed0: p.tokensOwed0, tokensOwed1: p.tokensOwed1 };
      for (const k of ['v2:9', 'v2:2'] as const) {
        const s = v2PoolSpec(k, this.a);
        if (s.token0Evm.toLowerCase() === info.token0 && s.token1Evm.toLowerCase() === info.token1 && s.fee === info.fee) info.pool = k;
      }
      out.push(info);
    }
    return out;
  }

  /** Free dry run of the exit multicall (fees included): token0 / token1 amounts it would collect. */
  async simulateExit(pool: V2PoolKey, serial: number, liquidity: bigint): Promise<{ amount0: bigint; amount1: bigint }> {
    const data = v2ExitCall(this.exitArgs(serial, liquidity, 0n, 0n), this.a, pool).data;
    const raw = await this.mirror.ethCall(longZero(this.a.npmId), data, { from: this.hotEvm });
    return decodeV2ExitAmounts(raw, liquidity);
  }

  /** Principal of a position at the pool's current price (fallback when the exit simulation fails). */
  principal(view: V2PoolView, p: PortfolioV2PositionInfo): { amount0: bigint; amount1: bigint } {
    if (p.liquidity <= 0n) return { amount0: p.tokensOwed0, amount1: p.tokensOwed1 };
    const a = positionAmounts(this.sdkPool(view), p.tickLower, p.tickUpper, p.liquidity);
    return { amount0: a.amount0 + p.tokensOwed0, amount1: a.amount1 + p.tokensOwed1 };
  }

  async farmStaked(key: V1PoolKey): Promise<bigint> {
    const farm = v1Twin(key, this.reg).farm;
    if (!farm) return 0n;
    const raw = await this.mirror.ethCall(longZero(this.a.masterChefId), masterChefIface.encodeFunctionData('userInfo', [farm.pid, this.hotEvm]));
    return masterChefIface.decodeFunctionResult('userInfo', raw)[0] as bigint;
  }

  /** MasterChef deposit fee in tinybar now (tinycentsToTinybars(depositFee())). */
  async farmDepositFeeTinybar(): Promise<bigint> {
    const mc = longZero(this.a.masterChefId);
    const fee = masterChefIface.decodeFunctionResult('depositFee', await this.mirror.ethCall(mc, masterChefIface.encodeFunctionData('depositFee')))[0] as bigint;
    return masterChefIface.decodeFunctionResult('tinycentsToTinybars', await this.mirror.ethCall(mc, masterChefIface.encodeFunctionData('tinycentsToTinybars', [fee])))[0] as bigint;
  }

  /** Exact-input quote (free): V2 QuoterV2 single hop, or V1 getAmountsOut. */
  async quote(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint): Promise<bigint> {
    const leg = swapLeg(direction, this.a);
    const [tin, tout] = leg.hbarIn ? [this.a.whbarEvm, leg.tokenEvm] : [leg.tokenEvm, this.a.whbarEvm];
    if (venue === 'v2') {
      const raw = await this.mirror.ethCall(longZero(this.a.quoterId), v2QuoteExactInData(tin, tout, amountIn, leg.v2Fee));
      return quoterIface.decodeFunctionResult('quoteExactInput', raw)[0] as bigint;
    }
    const raw = await this.mirror.ethCall(longZero(this.a.routerV1Id), routerV1Iface.encodeFunctionData('getAmountsOut', [amountIn, [tin, tout]]));
    const amounts = routerV1Iface.decodeFunctionResult('getAmountsOut', raw)[0] as bigint[];
    return amounts[amounts.length - 1]!;
  }

  private sdkPool(view: V2PoolView) {
    return makePool({
      chainId: TESTNET.chainId,
      token0: { evm: view.twin.token0.evm, decimals: view.twin.token0.decimals },
      token1: { evm: view.twin.token1.evm, decimals: view.twin.token1.decimals },
      fee: view.fee,
      tickSpacing: view.tickSpacing,
      sqrtPriceX96: view.sqrtPriceX96.toString(),
      liquidity: view.liquidity.toString(),
      tick: view.tick,
    });
  }

  /** Exact mint amounts for max token0 / token1 amounts (and slippage mins) at the pool's current price. */
  quoteMint(view: V2PoolView, tickLower: number, tickUpper: number, amount0Max: bigint, amount1Max: bigint, slippageBps: number): MintQuote {
    return quoteMint(this.sdkPool(view), tickLower, tickUpper, amount0Max, amount1Max, slippageBps);
  }

  tokenAllowance(tokenId: string, spenderId: string): Promise<bigint> {
    return this.base.tokenAllowance(tokenId, spenderId);
  }

  /** Poll (every 1.5 s, at most timeoutMs) until the mirror shows an allowance ≥ amount (avoids a duplicate approval). */
  async waitAllowance(tokenId: string, spender: string, amount: bigint, timeoutMs = this.allowanceWaitMs): Promise<void> {
    for (let i = 0; i < Math.ceil(timeoutMs / 1500); i++) {
      if ((await this.tokenAllowance(tokenId, spender)) >= amount) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  private async approve(tokenId: string, spender: string, amount: bigint, decisionId?: string): Promise<void> {
    const o = await this.base.ensureAllowance(tokenId, spender, amount, decisionId);
    if (o && this.allowanceWaitMs > 0) await this.waitAllowance(tokenId, spender, amount);
  }

  // ------------------------------------------------------------------ account operations

  associate(tokenIds: string[], decisionId?: string): Promise<TxOutcome> {
    const ids = [...tokenIds];
    return this.submit(
      { kind: 'token_associate', venue: 'hts', intent: { accountId: this.hotId, tokenIds: ids }, op: { op: 'token_associate', accountId: this.hotId, tokenIds: ids }, build: () => tokenAssociateTx(this.hotId, ids) },
      decisionId,
    );
  }

  stake(nodeId: number, decisionId?: string): Promise<TxOutcome> {
    return this.submit(
      {
        kind: 'stake_account',
        venue: 'hedera',
        intent: { accountId: this.hotId, nodeId, declineReward: false },
        op: { op: 'stake_account', accountId: this.hotId, nodeId, declineReward: false },
        build: () => stakeAccountTx(this.hotId, nodeId, false),
      },
      decisionId,
    );
  }

  // ------------------------------------------------------------------ V2

  async v2Mint(pool: V2PoolKey, q: MintQuote, decisionId?: string, opts: { slippageBps?: number } = {}): Promise<{ outcome: TxOutcome; serial?: number; liquidity?: bigint; amount0?: bigint; amount1?: bigint }> {
    const s = v2PoolSpec(pool, this.a);
    const tokenDesired = s.hbarIndex === 1 ? q.amount0Desired : q.amount1Desired;
    await this.approve(s.tokenId, this.a.npmId, tokenDesired, decisionId);
    const fee = await this.base.reads.mintFeeTinybar();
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
    const spec = v2MintCall(args, this.a, pool);
    const outcome = await this.submit(
      {
        kind: 'v2_mint',
        venue: 'saucerswap-v2',
        intent: { quote: q, feePayTinybar: feePay, ...(pool !== 'v2:9' ? { pool } : {}) },
        op: { op: 'v2_mint', args, slippageBps: opts.slippageBps ?? 100, liquidity: q.liquidity, ...(pool !== 'v2:9' ? { pool } : {}) },
        build: () => this.contractTx(spec),
      },
      decisionId,
    );
    if (outcome.status !== 'SUCCESS' || !outcome.callResult) return { outcome };
    return { outcome, ...decodeV2MintResult(outcome.callResult) };
  }

  private exitArgs(serial: number, liquidity: bigint, min0: bigint, min1: bigint): V2ExitArgs {
    return { serial, liquidity, amount0Min: min0, amount1Min: min1, recipient: this.hotEvm, deadline: deadlineAt() };
  }

  async v2Exit(pool: V2PoolKey, serial: number, liquidity: bigint, decisionId?: string, slippageBps = 100): Promise<{ outcome: TxOutcome; expected: { amount0: bigint; amount1: bigint } }> {
    const data = v2ExitCall(this.exitArgs(serial, liquidity, 0n, 0n), this.a, pool).data;
    const raw = await this.mirror.ethCall(longZero(this.a.npmId), data, { from: this.hotEvm });
    const sim = decodeV2ExitAmounts(raw, liquidity); // collected: principal + fees
    const principal = decodeV2ExitPrincipal(raw, liquidity); // what decreaseLiquidity's mins check
    const keep = BigInt(10_000 - Math.max(0, Math.min(9_999, Math.round(slippageBps))));
    const min0 = (principal.amount0 * keep) / 10_000n;
    const min1 = (principal.amount1 * keep) / 10_000n;
    const args = this.exitArgs(serial, liquidity, min0, min1);
    const spec = v2ExitCall(args, this.a, pool);
    const outcome = await this.submit(
      {
        kind: 'v2_exit',
        venue: 'saucerswap-v2',
        intent: { serial, liquidity, min0, min1, ...(pool !== 'v2:9' ? { pool } : {}) },
        op: { op: 'v2_exit', args, slippageBps, ...(pool !== 'v2:9' ? { pool } : {}) },
        build: () => this.contractTx(spec),
      },
      decisionId,
    );
    return { outcome, expected: sim };
  }

  v2Burn(serial: number, decisionId?: string): Promise<TxOutcome> {
    return this.base.v2Burn(serial, decisionId);
  }

  // ------------------------------------------------------------------ swaps

  /** Exact-input swap in any direction; a token input gets an exact allowance to the router first. */
  async swap(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint, minOut: bigint, decisionId?: string, slippageBps = 100): Promise<TxOutcome> {
    if (amountIn <= 0n) throw new Error('amountIn must be > 0');
    if (minOut <= 0n) throw new Error('minOut must be > 0');
    const leg = swapLeg(direction, this.a);
    if (!leg.hbarIn) await this.approve(leg.tokenId, venue === 'v2' ? this.a.routerV2Id : this.a.routerV1Id, amountIn, decisionId);
    return this.submit(this.base.swapOperation(venue, direction, amountIn, minOut, slippageBps), decisionId);
  }

  // ------------------------------------------------------------------ V1

  /** Add V1 liquidity: the token amount is fixed, the HBAR side follows the reserves (+ slippage; excess refunded). */
  async v1Add(pair: V1PoolKey, amountToken: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const view = await this.v1Pair(pair);
    const t = v1PairSpec(pair, this.a);
    const tokenIs0 = view.twin.token0.id === t.tokenId;
    const [rToken, rHbar] = tokenIs0 ? [view.reserve0, view.reserve1] : [view.reserve1, view.reserve0];
    const hbar = (amountToken * rHbar) / rToken;
    const hbarPay = (hbar * BigInt(10_000 + slippageBps)) / 10_000n;
    await this.approve(t.tokenId, this.a.routerV1Id, amountToken, decisionId);
    const minToken = (amountToken * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (hbar * BigInt(10_000 - slippageBps)) / 10_000n;
    const args = { amountToken, minToken, minHbar, hbarPayTinybar: hbarPay, recipient: this.hotEvm, deadline: deadlineAt() };
    const spec = v1AddTokenCall(pair, args, this.a);
    return this.submit(
      { kind: 'v1_add', venue: 'saucerswap-v1', intent: v1AddIntent(pair, amountToken, hbarPay, minToken, minHbar), op: { op: 'v1_add_token', pair, args, slippageBps }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }

  async v1Remove(pair: V1PoolKey, lp: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const view = await this.v1Pair(pair);
    const t = v1PairSpec(pair, this.a);
    const tokenIs0 = view.twin.token0.id === t.tokenId;
    const share = (x: bigint) => (lp * x) / view.totalSupply;
    const [rToken, rHbar] = tokenIs0 ? [view.reserve0, view.reserve1] : [view.reserve1, view.reserve0];
    const minToken = (share(rToken) * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (share(rHbar) * BigInt(10_000 - slippageBps)) / 10_000n;
    await this.approve(t.lpToken, this.a.routerV1Id, lp, decisionId);
    const args = { lpAmount: lp, minToken, minHbar, recipient: this.hotEvm, deadline: deadlineAt() };
    const spec = v1RemoveTokenCall(pair, args, this.a);
    return this.submit(
      { kind: 'v1_remove', venue: 'saucerswap-v1', intent: v1RemoveIntent(pair, lp, minToken, minHbar), op: { op: 'v1_remove_token', pair, args, slippageBps }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }

  // ------------------------------------------------------------------ farms

  /** Stake LP in the pair's MasterChef farm; attaches the current deposit fee + 2% (the fee is not refunded). */
  async farmDeposit(pair: V1PoolKey, lp: bigint, decisionId?: string): Promise<TxOutcome> {
    const farm = v1Twin(pair, this.reg).farm;
    if (!farm) throw new Error(`${pair} has no testnet farm`);
    const t = v1PairSpec(pair, this.a);
    await this.approve(t.lpToken, this.a.masterChefId, lp, decisionId);
    const fee = await this.farmDepositFeeTinybar();
    const feeTinybar = (fee * 102n) / 100n + 1n;
    const args = { pid: farm.pid, amount: lp, feeTinybar };
    const spec = farmDepositCall(args, this.a);
    return this.submit(
      { kind: 'farm_deposit', venue: 'saucerswap-farm', intent: { pair, pid: farm.pid, amount: lp, feeTinybar }, op: { op: 'farm_deposit', pair, args }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }

  async farmWithdraw(pair: V1PoolKey, lp: bigint, decisionId?: string): Promise<TxOutcome> {
    const farm = v1Twin(pair, this.reg).farm;
    if (!farm) throw new Error(`${pair} has no testnet farm`);
    const args = { pid: farm.pid, amount: lp };
    const spec = farmWithdrawCall(args, this.a);
    return this.submit(
      { kind: 'farm_withdraw', venue: 'saucerswap-farm', intent: { pair, pid: farm.pid, amount: lp }, op: { op: 'farm_withdraw', pair, args }, build: () => this.contractTx(spec) },
      decisionId,
    );
  }
}
