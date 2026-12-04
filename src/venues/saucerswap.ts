/**
 * SaucerSwap V1/V2 execution on Hedera testnet (the "rail"). Recipes follow research/03:
 * - V2 mint: multicall[mint, refundETH], payable = mintFee×1.03 + HBAR, gas 2.0M, USDC allowance → NPM
 * - V2 exit: multicall[decrease, collect(USDC→us), collect(WHBAR→NPM), unwrapWHBAR(min, us)], gas 1.5M
 * - never hold WHBAR, never touch the WHBAR contract 0.0.15057
 */
import { Interface, solidityPacked } from 'ethers';
import { NPM_ABI, QUOTER_V2_ABI, ROUTER_V1_ABI, ROUTER_V2_ABI } from '../abi/index.ts';
import { TESTNET } from '../config/constants.ts';
import { readClPool, readCpPool, readMintFeeTinybar } from '../data/readers.ts';
import { makePool, quoteMint, positionAmounts, type MintQuote } from '../engine/uniswap.ts';
import type { Executor, TxOutcome } from '../exec/tx.ts';
import type { ClPoolState } from '../types.ts';

export const MAX_U128 = (1n << 128n) - 1n;
const npmIface = new Interface(NPM_ABI);
const routerV2Iface = new Interface(ROUTER_V2_ABI);
const routerV1Iface = new Interface(ROUTER_V1_ABI);
const quoterIface = new Interface(QUOTER_V2_ABI);

export function longZero(id: string): string {
  const num = BigInt(id.split('.').pop() ?? '0');
  return `0x${num.toString(16).padStart(40, '0')}`;
}

const T = TESTNET;
const USDC = T.tokens.USDC;
const WHBAR = T.tokens.WHBAR;
const NPM_ID = T.saucer.v2.positionManager;
const NPM_EVM = longZero(NPM_ID);
const ROUTER_V2_ID = T.saucer.v2.swapRouter;
const ROUTER_V2_EVM = longZero(ROUTER_V2_ID);
const ROUTER_V1_ID = T.saucer.v1.router;
const ROUTER_V1_EVM = longZero(ROUTER_V1_ID);
const QUOTER_EVM = longZero(T.saucer.v2.quoterV2);

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);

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

export class SaucerSwapRail {
  constructor(
    readonly exec: Executor,
    readonly hotId: string,
    readonly hotEvm: string,
  ) {}

  private get mirror() {
    return this.exec.mirror;
  }

  async v2Pool(): Promise<{ state: ClPoolState; pool: ReturnType<typeof makePool> }> {
    const state = await readClPool('testnet');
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
    const nfts = await this.mirror.paginate<{ serial_number: number }>(`/accounts/${this.hotId}/nfts?token.id=${T.saucer.v2.lpNft}&limit=100`, 'nfts');
    return { hbarTinybar: BigInt(acct.balance.balance), usdc: tok(USDC.id), v1Lp: tok(T.saucer.v1.lpToken), v2Serials: nfts.map((n) => n.serial_number) };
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
    const out = await this.exec.run('approve', 'hts', { tokenId, spenderId, amount }, this.exec.approveToken(tokenId, spenderId, amount), decisionId);
    if (out.status !== 'SUCCESS') throw new Error(`allowance approval failed: ${out.status} ${out.hashscan}`);
    return out;
  }

  // ---------------- V2 ----------------

  quote(pool: ReturnType<typeof makePool>, tickLower: number, tickUpper: number, usdcMax: bigint, hbarMaxTinybar: bigint, slippageBps = 100): MintQuote {
    return quoteMint(pool, tickLower, tickUpper, usdcMax, hbarMaxTinybar, slippageBps);
  }

  async v2Mint(q: MintQuote, decisionId?: string): Promise<{ outcome: TxOutcome; serial?: number; liquidity?: bigint; amount0?: bigint; amount1?: bigint }> {
    await this.ensureAllowance(USDC.id, NPM_ID, q.amount0Desired, decisionId);
    const fee = await readMintFeeTinybar('testnet');
    const feePay = (fee.tinybar * 103n) / 100n + 1n;
    const mint = npmIface.encodeFunctionData('mint', [
      {
        token0: USDC.evm,
        token1: WHBAR.evm,
        fee: T.saucer.v2.pool.fee,
        tickLower: q.tickLower,
        tickUpper: q.tickUpper,
        amount0Desired: q.amount0Desired,
        amount1Desired: q.amount1Desired,
        amount0Min: q.amount0Min,
        amount1Min: q.amount1Min,
        recipient: this.hotEvm,
        deadline: deadline(),
      },
    ]);
    const data = npmIface.encodeFunctionData('multicall', [[mint, npmIface.encodeFunctionData('refundETH')]]);
    const tx = this.exec.contractCall(NPM_ID, data, 2_000_000, feePay + q.amount1Desired);
    const outcome = await this.exec.run('v2_mint', 'saucerswap-v2', { quote: q, feePayTinybar: feePay }, tx, decisionId);
    if (outcome.status !== 'SUCCESS' || !outcome.callResult) return { outcome };
    const [results] = npmIface.decodeFunctionResult('multicall', outcome.callResult) as unknown as [string[]];
    const r = npmIface.decodeFunctionResult('mint', results[0]!);
    return { outcome, serial: Number(r[0]), liquidity: r[1] as bigint, amount0: r[2] as bigint, amount1: r[3] as bigint };
  }

  async v2Positions(): Promise<V2PositionInfo[]> {
    const { v2Serials } = await this.balances();
    const { pool } = await this.v2Pool();
    const out: V2PositionInfo[] = [];
    for (const serial of v2Serials) {
      const raw = await this.mirror.ethCall(NPM_EVM, npmIface.encodeFunctionData('positions', [serial]));
      const p = npmIface.decodeFunctionResult('positions', raw);
      const liquidity = p[5] as bigint;
      const tickLower = Number(p[3]);
      const tickUpper = Number(p[4]);
      const amts = liquidity > 0n ? positionAmounts(pool, tickLower, tickUpper, liquidity) : { amount0: 0n, amount1: 0n };
      out.push({ serial, tickLower, tickUpper, liquidity, tokensOwed0: p[8] as bigint, tokensOwed1: p[9] as bigint, ...amts });
    }
    return out;
  }

  private exitCalls(serial: number, liquidity: bigint, min0: bigint, min1: bigint): string[] {
    const calls: string[] = [];
    if (liquidity > 0n) {
      calls.push(npmIface.encodeFunctionData('decreaseLiquidity', [{ tokenSN: serial, liquidity, amount0Min: min0, amount1Min: min1, deadline: deadline() }]));
    }
    calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: serial, recipient: this.hotEvm, amount0Max: MAX_U128, amount1Max: 0n }]));
    calls.push(npmIface.encodeFunctionData('collect', [{ tokenSN: serial, recipient: NPM_EVM, amount0Max: 0n, amount1Max: MAX_U128 }]));
    calls.push(npmIface.encodeFunctionData('unwrapWHBAR', [0n, this.hotEvm]));
    return calls;
  }

  /** Free dry run of the exit multicall from the hot account: returns token amounts it would collect. */
  async v2SimulateExit(serial: number, liquidity: bigint): Promise<{ usdc: bigint; hbar: bigint }> {
    const data = npmIface.encodeFunctionData('multicall', [this.exitCalls(serial, liquidity, 0n, 0n)]);
    const raw = await this.mirror.ethCall(NPM_EVM, data, { from: this.hotEvm });
    const [results] = npmIface.decodeFunctionResult('multicall', raw) as unknown as [string[]];
    const off = liquidity > 0n ? 1 : 0;
    const c0 = npmIface.decodeFunctionResult('collect', results[off]!);
    const c1 = npmIface.decodeFunctionResult('collect', results[off + 1]!);
    return { usdc: c0[0] as bigint, hbar: c1[1] as bigint };
  }

  /** Exit a V2 position completely (or collect only when liquidity is 0). Mins = 99% of the simulation. */
  async v2Exit(serial: number, liquidity: bigint, decisionId?: string): Promise<{ outcome: TxOutcome; expected: { usdc: bigint; hbar: bigint } }> {
    const sim = await this.v2SimulateExit(serial, liquidity);
    const min0 = (sim.usdc * 99n) / 100n;
    const min1 = (sim.hbar * 99n) / 100n;
    const calls = this.exitCalls(serial, liquidity, 0n, 0n);
    if (liquidity > 0n) calls[0] = npmIface.encodeFunctionData('decreaseLiquidity', [{ tokenSN: serial, liquidity, amount0Min: min0, amount1Min: min1, deadline: deadline() }]);
    calls[calls.length - 1] = npmIface.encodeFunctionData('unwrapWHBAR', [min1, this.hotEvm]);
    const data = npmIface.encodeFunctionData('multicall', [calls]);
    const tx = this.exec.contractCall(NPM_ID, data, 1_500_000);
    const outcome = await this.exec.run('v2_exit', 'saucerswap-v2', { serial, liquidity, min0, min1 }, tx, decisionId);
    return { outcome, expected: sim };
  }

  /** Burn an empty, fully collected position NFT (needs an NFT allowance to the NPM). */
  async v2Burn(serial: number, decisionId?: string): Promise<TxOutcome> {
    const appr = await this.exec.run('approve_nft', 'hts', { serial }, this.exec.approveNft(T.saucer.v2.lpNft, serial, NPM_ID), decisionId);
    if (appr.status !== 'SUCCESS') throw new Error(`NFT approval failed: ${appr.status}`);
    const data = npmIface.encodeFunctionData('burn', [serial]);
    return this.exec.run('v2_burn', 'saucerswap-v2', { serial }, this.exec.contractCall(NPM_ID, data, 800_000), decisionId);
  }

  /** V2 quote (free): exact input along a single-hop path. */
  async v2QuoteExactIn(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<bigint> {
    const path = solidityPacked(['address', 'uint24', 'address'], [tokenIn, T.saucer.v2.pool.fee, tokenOut]);
    const raw = await this.mirror.ethCall(QUOTER_EVM, quoterIface.encodeFunctionData('quoteExactInput', [path, amountIn]));
    return quoterIface.decodeFunctionResult('quoteExactInput', raw)[0] as bigint;
  }

  async v2SwapHbarForUsdc(hbarTinybar: bigint, minOut: bigint, decisionId?: string): Promise<TxOutcome> {
    if (minOut <= 0n) throw new Error('minOut must be > 0');
    const path = solidityPacked(['address', 'uint24', 'address'], [WHBAR.evm, T.saucer.v2.pool.fee, USDC.evm]);
    const swap = routerV2Iface.encodeFunctionData('exactInput', [{ path, recipient: this.hotEvm, deadline: deadline(), amountIn: hbarTinybar, amountOutMinimum: minOut }]);
    const data = routerV2Iface.encodeFunctionData('multicall', [[swap, routerV2Iface.encodeFunctionData('refundETH')]]);
    return this.exec.run('v2_swap_hbar_usdc', 'saucerswap-v2', { hbarTinybar, minOut }, this.exec.contractCall(ROUTER_V2_ID, data, 1_000_000, hbarTinybar), decisionId);
  }

  async v2SwapUsdcForHbar(usdc: bigint, minOutTinybar: bigint, decisionId?: string): Promise<TxOutcome> {
    if (minOutTinybar <= 0n) throw new Error('minOut must be > 0');
    await this.ensureAllowance(USDC.id, ROUTER_V2_ID, usdc, decisionId);
    const path = solidityPacked(['address', 'uint24', 'address'], [USDC.evm, T.saucer.v2.pool.fee, WHBAR.evm]);
    const swap = routerV2Iface.encodeFunctionData('exactInput', [{ path, recipient: ROUTER_V2_EVM, deadline: deadline(), amountIn: usdc, amountOutMinimum: minOutTinybar }]);
    const data = routerV2Iface.encodeFunctionData('multicall', [[swap, routerV2Iface.encodeFunctionData('unwrapWHBAR', [minOutTinybar, this.hotEvm])]]);
    return this.exec.run('v2_swap_usdc_hbar', 'saucerswap-v2', { usdc, minOutTinybar }, this.exec.contractCall(ROUTER_V2_ID, data, 1_500_000), decisionId);
  }

  // ---------------- V1 ----------------

  async v1QuoteHbarToUsdc(hbarTinybar: bigint): Promise<bigint> {
    const raw = await this.mirror.ethCall(ROUTER_V1_EVM, routerV1Iface.encodeFunctionData('getAmountsOut', [hbarTinybar, [WHBAR.evm, USDC.evm]]));
    const amounts = routerV1Iface.decodeFunctionResult('getAmountsOut', raw)[0] as bigint[];
    return amounts[amounts.length - 1]!;
  }

  async v1QuoteUsdcToHbar(usdc: bigint): Promise<bigint> {
    const raw = await this.mirror.ethCall(ROUTER_V1_EVM, routerV1Iface.encodeFunctionData('getAmountsOut', [usdc, [USDC.evm, WHBAR.evm]]));
    const amounts = routerV1Iface.decodeFunctionResult('getAmountsOut', raw)[0] as bigint[];
    return amounts[amounts.length - 1]!;
  }

  async v1SwapHbarForUsdc(hbarTinybar: bigint, minOut: bigint, decisionId?: string): Promise<TxOutcome> {
    if (minOut <= 0n) throw new Error('minOut must be > 0');
    const data = routerV1Iface.encodeFunctionData('swapExactETHForTokens', [minOut, [WHBAR.evm, USDC.evm], this.hotEvm, deadline()]);
    return this.exec.run('v1_swap_hbar_usdc', 'saucerswap-v1', { hbarTinybar, minOut }, this.exec.contractCall(ROUTER_V1_ID, data, 1_000_000, hbarTinybar), decisionId);
  }

  async v1SwapUsdcForHbar(usdc: bigint, minOutTinybar: bigint, decisionId?: string): Promise<TxOutcome> {
    if (minOutTinybar <= 0n) throw new Error('minOut must be > 0');
    await this.ensureAllowance(USDC.id, ROUTER_V1_ID, usdc, decisionId);
    const data = routerV1Iface.encodeFunctionData('swapExactTokensForETH', [usdc, minOutTinybar, [USDC.evm, WHBAR.evm], this.hotEvm, deadline()]);
    return this.exec.run('v1_swap_usdc_hbar', 'saucerswap-v1', { usdc, minOutTinybar }, this.exec.contractCall(ROUTER_V1_ID, data, 1_200_000), decisionId);
  }

  /** Add V1 liquidity: USDC amount fixed, HBAR side computed from reserves (+slippage). */
  async v1Add(usdc: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const pair = await readCpPool('testnet');
    const r0 = BigInt(pair.reserve0); // USDC
    const r1 = BigInt(pair.reserve1); // WHBAR
    const hbar = (usdc * r1) / r0;
    const hbarPay = (hbar * BigInt(10_000 + slippageBps)) / 10_000n;
    await this.ensureAllowance(USDC.id, ROUTER_V1_ID, usdc, decisionId);
    const minUsdc = (usdc * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (hbar * BigInt(10_000 - slippageBps)) / 10_000n;
    const data = routerV1Iface.encodeFunctionData('addLiquidityETH', [USDC.evm, usdc, minUsdc, minHbar, this.hotEvm, deadline()]);
    return this.exec.run('v1_add', 'saucerswap-v1', { usdc, hbarPay, minUsdc, minHbar }, this.exec.contractCall(ROUTER_V1_ID, data, 1_200_000, hbarPay), decisionId);
  }

  async v1Remove(lpAmount: bigint, slippageBps = 100, decisionId?: string): Promise<TxOutcome> {
    const pair = await readCpPool('testnet');
    const share = (x: bigint) => (lpAmount * x) / BigInt(pair.totalSupply);
    const minUsdc = (share(BigInt(pair.reserve0)) * BigInt(10_000 - slippageBps)) / 10_000n;
    const minHbar = (share(BigInt(pair.reserve1)) * BigInt(10_000 - slippageBps)) / 10_000n;
    await this.ensureAllowance(T.saucer.v1.lpToken, ROUTER_V1_ID, lpAmount, decisionId);
    const data = routerV1Iface.encodeFunctionData('removeLiquidityETH', [USDC.evm, lpAmount, minUsdc, minHbar, this.hotEvm, deadline()]);
    return this.exec.run('v1_remove', 'saucerswap-v1', { lpAmount, minUsdc, minHbar }, this.exec.contractCall(ROUTER_V1_ID, data, 3_000_000), decisionId);
  }
}
