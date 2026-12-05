/**
 * `liquidityos-saucerswap` — LiquidityOS SaucerSwap V2/V1 operations as a Hedera Agent Kit v4 plugin
 * (PRD §3 "Executor: own key. Calls typed venue adapter operations through a custom Hedera Agent Kit plugin").
 *
 * Write tools (BaseTransactionTool):  saucerswap_v2_mint, saucerswap_v2_exit, saucerswap_v2_burn,
 *   saucerswap_v2_swap_exact_in, saucerswap_v1_add_liquidity, saucerswap_v1_remove_liquidity,
 *   saucerswap_v1_swap_exact_in, hts_token_allowance (bounded),
 *   earning mode: saucerswap_farm_deposit, saucerswap_farm_withdraw (MasterChef), hts_associate_token,
 *   hedera_stake_account (native staking of the hot account).
 * Query tools (BaseQueryTool):        saucerswap_v2_positions, saucerswap_v2_pool_state.
 *
 * Earning-mode generalization (backward compatible: every existing input keeps its meaning and bytes):
 *   - V2 mint / exit take an optional `pool` ('v2:9' USDC/WHBAR twin = default, 'v2:2' WHBAR/SAUCE twin with token0 =
 *     WHBAR: the HBAR side is token0, the exit collects SAUCE → us and WHBAR → NPM + unwrapWHBAR);
 *   - swaps take the directions hbar->sauce / sauce->hbar as well;
 *   - V1 add / remove take an optional `pair` ('v1:160' = default, 'v1:156' SAUCE) with tokenAmount / minToken.
 *
 * Lifecycle (verified in the installed 4.2.0 dist, `BaseTool.execute`):
 *   [pre hooks] → normalizeParams → [postNorm hooks] → coreAction → [postCore hooks] → secondaryAction → [post hooks],
 *   any throw → handleError → `{ raw: { status: 'ERROR', error } }` (a policy block therefore RETURNS an error).
 *   - normalizeParams: zod-parses its own input (direct `execute()` calls skip schema validation), encodes the call with
 *     the SAME encoders as the direct rail (src/venues/saucerswap-calls.ts) and enforces the tool rules: contract on the
 *     policy allowlist and never 0.0.15057, minOut > 0 on swaps / decreases, slippage ≤ policy.maxSlippageBps.
 *   - coreAction: builds the transaction (`HederaBuilder.executeTransaction` with ethers-encoded bytes, or an exact
 *     base-unit `AccountAllowanceApproveTransaction`) — no I/O — and tags it with its action metadata.
 *   - secondaryAction: `handleTransaction(tx, client, context)`, i.e. the strategy selected by `context.mode`.
 *
 * Why submission goes through `ExecutorStrategy` (AgentMode.CUSTOM_EXECUTE_TX) and not the kit's AUTONOMOUS mode:
 * the kit's `ExecuteStrategy.handle` is `tx.execute(client)` + `getReceipt(client)` — the SDK freezes and signs inside
 * `execute`, so the signed bytes cannot be persisted before submission, and it returns receipt fields only (no gas used,
 * fee or call result for the TxOutcome). LiquidityOS requires intent + pre-generated tx id + signed bytes in the
 * `actions` table BEFORE anything is sent (never blindly retried; reconciled from the mirror). So the tools are
 * invoked as Agent Kit tools (hooks and policies fire) and their transaction is handed, through the kit's own
 * `TransactionStrategy` extension point, to our `Executor.run`. AUTONOMOUS mode is refused by every write tool;
 * RETURN_BYTES (dry run: frozen unsigned bytes) is allowed.
 */
import {
  AgentMode,
  BaseQueryTool,
  BaseTransactionTool,
  HederaBuilder,
  getMirrornodeService,
  handleTransaction,
  transactionToolOutputParser,
  untypedQueryOutputParser,
  type Context,
  type ExecuteStrategyResult,
  type IHederaMirrornodeService,
  type Plugin,
  type RawTransactionResponse,
  type Tool,
  type TransactionStrategy,
} from '@hashgraph/hedera-agent-kit';
import {
  AccountAllowanceApproveTransaction,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  NftId,
  TokenId,
  type Client,
  type LedgerId,
  type Transaction,
} from '@hiero-ledger/sdk';
import { getBytes } from 'ethers';
import { z } from 'zod';
import { rawPriceFromSqrtX96, usdPerHbarFromRaw } from '../../data/readers.ts';
import type { RunOptions, TxOutcome } from '../../exec/tx.ts';
import { DEFAULT_POLICY, FORBIDDEN_CONTRACTS, type PolicyConfig } from '../../policy/config.ts';
import { actionChecks, normalizeContractId } from '../../policy/gate.ts';
import {
  decodePositions,
  farmDepositCall,
  farmWithdrawCall,
  longZero,
  poolV2Iface,
  positionsCallData,
  swapIntent,
  swapKind,
  SWAP_DIRECTIONS,
  TESTNET_SAUCER,
  v1AddIntent,
  v1AddTokenCall,
  v1RemoveIntent,
  v1RemoveTokenCall,
  v1SwapExactInCall,
  v2BurnCall,
  v2ExitCall,
  v2MintCall,
  v2SwapExactInCall,
  type ContractCallSpec,
  type SaucerAddresses,
  type SwapDir,
} from '../../venues/saucerswap-calls.ts';
import { MAX_ASSOCIATE_TOKENS, stakeAccountTx, tokenAssociateTx } from '../../venues/hedera-account.ts';
import { TESTNET_REGISTRY, v1Twin } from '../../venues/testnet-pools.ts';

export const PLUGIN_NAME = 'liquidityos-saucerswap';
export const PLUGIN_VERSION = '0.1.0';

export const LIQUIDITYOS_TOOLS = {
  V2_MINT: 'saucerswap_v2_mint',
  V2_EXIT: 'saucerswap_v2_exit',
  V2_BURN: 'saucerswap_v2_burn',
  V2_SWAP_EXACT_IN: 'saucerswap_v2_swap_exact_in',
  V1_ADD_LIQUIDITY: 'saucerswap_v1_add_liquidity',
  V1_REMOVE_LIQUIDITY: 'saucerswap_v1_remove_liquidity',
  V1_SWAP_EXACT_IN: 'saucerswap_v1_swap_exact_in',
  HTS_TOKEN_ALLOWANCE: 'hts_token_allowance',
  V2_POSITIONS: 'saucerswap_v2_positions',
  V2_POOL_STATE: 'saucerswap_v2_pool_state',
  FARM_DEPOSIT: 'saucerswap_farm_deposit',
  FARM_WITHDRAW: 'saucerswap_farm_withdraw',
  HTS_ASSOCIATE_TOKEN: 'hts_associate_token',
  HEDERA_STAKE_ACCOUNT: 'hedera_stake_account',
} as const;

export const WRITE_TOOL_METHODS: readonly string[] = [
  LIQUIDITYOS_TOOLS.V2_MINT,
  LIQUIDITYOS_TOOLS.V2_EXIT,
  LIQUIDITYOS_TOOLS.V2_BURN,
  LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN,
  LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY,
  LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY,
  LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN,
  LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE,
  LIQUIDITYOS_TOOLS.FARM_DEPOSIT,
  LIQUIDITYOS_TOOLS.FARM_WITHDRAW,
  LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN,
  LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT,
];
export const QUERY_TOOL_METHODS: readonly string[] = [LIQUIDITYOS_TOOLS.V2_POSITIONS, LIQUIDITYOS_TOOLS.V2_POOL_STATE];

/** Max transaction fee of a contract call (same as Executor.contractCall; the SDK default of 2 HBAR is too low). */
export const CONTRACT_MAX_FEE_HBAR = 15;
/** Latest accepted deadline (seconds ahead). */
export const MAX_DEADLINE_AHEAD_SEC = 3600;
/** Largest MasterChef deposit fee a tool attaches (the fee is not refunded; testnet ≈ 5.5 HBAR = $0.25). */
export const MAX_FARM_FEE_TINYBAR = 20n * 100_000_000n;

// ---------------------------------------------------------------------------------------------
// Action metadata: tool → transaction strategy (keyed by the built transaction object)
// ---------------------------------------------------------------------------------------------

export interface ActionMeta {
  method: string;
  kind: string;
  venue: string;
  /** JSON-safe intent persisted as actions.params_json. */
  intent: Record<string, unknown>;
  decisionId?: string;
}

const META = new WeakMap<Transaction, ActionMeta>();
export function setActionMeta(tx: Transaction, meta: ActionMeta): void {
  META.set(tx, meta);
}
export function actionMetaOf(tx: Transaction): ActionMeta | undefined {
  return META.get(tx);
}

// ---------------------------------------------------------------------------------------------
// Rules (shared with the policy hook): src/policy actionChecks on what a transaction can prove
// ---------------------------------------------------------------------------------------------

export interface WriteChecks {
  /** Contracts called or approved as a spender. */
  contractIds: string[];
  /** True when every swap / liquidity decrease has a minimum output > 0. */
  minOutsPositive: boolean;
  /** Slippage the minimum outputs were derived with (bps). */
  slippageBps: number;
}

/**
 * The transaction-verifiable part of `actionChecks` (src/policy/gate.ts): allowlist + forbidden WHBAR contract,
 * minimum outputs, slippage cap. Notional, daily turnover and top-ups are plan-level and are checked by `checkPlan`
 * before the executor calls any tool, so they are neutral (0) here.
 */
export function ruleReasons(c: WriteChecks, policy: PolicyConfig): string[] {
  return actionChecks(
    { notionalUsd: 0, turnoverTodayUsd: 0, contractIds: c.contractIds, minOutsPositive: c.minOutsPositive, slippageBps: c.slippageBps, needsHbar: 0 },
    policy,
  ).reasons;
}

export class PolicyViolation extends Error {
  constructor(
    readonly method: string,
    readonly reasons: string[],
  ) {
    super(`${method} rejected by LiquidityOS policy: ${reasons.join('; ')}`);
    this.name = 'PolicyViolation';
  }
}

const FORBIDDEN = new Set(FORBIDDEN_CONTRACTS.map(normalizeContractId));
export const isForbidden = (id: string): boolean => FORBIDDEN.has(normalizeContractId(id));

// ---------------------------------------------------------------------------------------------
// Parameter schemas (base units as decimal strings: JSON-safe for LLM toolkits and api.run)
// ---------------------------------------------------------------------------------------------

const uint = z.string().regex(/^\d+$/, 'base-unit integer as a decimal string');
const tick = z.number().int().min(-887_272).max(887_272);
const serial = z.number().int().positive();
const slippageBps = z.number().int().min(0).max(10_000).describe('Slippage the minimum outputs were derived with (bps); must be ≤ policy.maxSlippageBps');
const deadline = z.number().int().positive().optional().describe('Unix seconds; default now + 600 s, at most now + 3600 s');
const decisionId = z.string().min(1).max(200).optional().describe('LiquidityOS decision id (actions.decision_id)');
const entityId = z.string().regex(/^\d+\.\d+\.\d+$/, 'Hedera entity id "shard.realm.num"');
const direction = z.enum(SWAP_DIRECTIONS as unknown as [SwapDir, ...SwapDir[]]);
const v2Pool = z.enum(['v2:9', 'v2:2']).optional().describe("V2 pool (testnet twin of the mainnet pool key): 'v2:9' USDC/WHBAR (default), 'v2:2' WHBAR/SAUCE (token0 = WHBAR)");
const v1Pair = z.enum(['v1:160', 'v1:156']);

export const v2MintParameters = z.object({
  pool: v2Pool,
  tickLower: tick,
  tickUpper: tick,
  amount0Desired: uint.describe('token0 base units: USDC (v2:9) or HBAR tinybar sent as value (v2:2)'),
  amount1Desired: uint.describe('token1 base units: HBAR tinybar sent as value (v2:9) or SAUCE (v2:2)'),
  amount0Min: uint,
  amount1Min: uint,
  feePayTinybar: uint.describe('SaucerSwap mint fee to attach (tinybar, margin included; the excess is refunded)'),
  liquidity: uint.optional().describe('Quoted liquidity (informational)'),
  slippageBps,
  deadline,
  decisionId,
});
export const v2ExitParameters = z.object({
  pool: v2Pool,
  serial,
  liquidity: uint.describe('Liquidity to remove; "0" collects only'),
  amount0Min: uint.describe('token0 minimum of the decrease (v2:9 USDC; v2:2 HBAR, also the unwrapWHBAR minimum)'),
  amount1Min: uint.describe('token1 minimum of the decrease (v2:9 HBAR, also the unwrapWHBAR minimum; v2:2 SAUCE)'),
  slippageBps,
  deadline,
  decisionId,
});
export const v2BurnParameters = z.object({ serial, decisionId });
export const swapExactInParameters = z.object({
  direction,
  amountIn: uint.describe('tinybar (hbar->x) or token base units (usdc->hbar, sauce->hbar)'),
  minOut: uint.describe('token base units (hbar->x) or tinybar (x->hbar); must be > 0'),
  slippageBps,
  deadline,
  decisionId,
});
export const v1AddParameters = z.object({
  pair: v1Pair.optional().describe("V1 pair (testnet twin): 'v1:160' USDC/WHBAR (default), 'v1:156' WHBAR/SAUCE"),
  usdcAmount: uint.optional().describe('USDC base units (pair v1:160; or use tokenAmount)'),
  minUsdc: uint.optional(),
  tokenAmount: uint.optional().describe('Non-HBAR token base units (USDC for v1:160, SAUCE for v1:156)'),
  minToken: uint.optional(),
  minHbar: uint,
  hbarPayTinybar: uint.describe('HBAR attached (tinybar); the unused part is refunded'),
  slippageBps,
  deadline,
  decisionId,
});
export const v1RemoveParameters = z.object({
  pair: v1Pair.optional().describe("V1 pair (testnet twin): 'v1:160' USDC/WHBAR (default), 'v1:156' WHBAR/SAUCE"),
  lpAmount: uint,
  minUsdc: uint.optional().describe('USDC minimum (pair v1:160; or use minToken)'),
  minToken: uint.optional().describe('Non-HBAR token minimum (USDC for v1:160, SAUCE for v1:156)'),
  minHbar: uint,
  slippageBps,
  deadline,
  decisionId,
});
export const farmDepositParameters = z.object({
  pair: v1Pair.describe('V1 pair whose LP token is staked in its MasterChef farm'),
  amount: uint.describe('LP base units (needs an LP allowance to the MasterChef)'),
  feePayTinybar: uint.describe('MasterChef deposit fee attached (tinybar ≥ tinycentsToTinybars(depositFee())); not refunded'),
  decisionId,
});
export const farmWithdrawParameters = z.object({
  pair: v1Pair.describe('V1 pair whose staked LP is withdrawn from its MasterChef farm (pending SAUCE rewards are paid out)'),
  amount: uint.describe('LP base units'),
  decisionId,
});
export const associateParameters = z.object({
  tokenIds: z.array(entityId).min(1).max(MAX_ASSOCIATE_TOKENS).describe('LiquidityOS tokens to associate with the hot account (never WHBAR)'),
  accountId: entityId.optional().describe('Must be the hot account (default)'),
  decisionId,
});
export const stakeParameters = z.object({
  nodeId: z.number().int().min(0).describe('Consensus node id to stake the hot account to (native staking; funds are never locked)'),
  declineReward: z.boolean().optional().describe('Decline staking rewards (default false)'),
  accountId: entityId.optional().describe('Must be the hot account (default)'),
  decisionId,
});
export const allowanceParameters = z.object({
  tokenId: entityId,
  spenderId: entityId,
  amount: uint.optional().describe('Fungible allowance in base units (exactly one of amount / serial)'),
  serial: serial.optional().describe('NFT serial (exactly one of amount / serial)'),
  decisionId,
});
export const positionsParameters = z.object({ accountId: entityId.optional() });
export const poolStateParameters = z.object({});

// ---------------------------------------------------------------------------------------------
// Options and environment
// ---------------------------------------------------------------------------------------------

export interface PoolStateView {
  poolId: string;
  poolEvm: string;
  token0: string;
  token1: string;
  fee: number;
  tickSpacing: number;
  tick: number;
  sqrtPriceX96: string;
  liquidity: string;
  /** USDC per HBAR (token0 = USDC 6 dp, token1 = WHBAR 8 dp). */
  priceUsdcPerHbar: number;
}

export interface PositionView {
  serial: number;
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  tokensOwed0: string;
  tokensOwed1: string;
}

/** Read side of the query tools. */
export interface SaucerSwapReader {
  poolState(): Promise<PoolStateView>;
  positions(accountId: string): Promise<PositionView[]>;
}

export interface LiquidityOsPluginOptions {
  /** Hot account: allowance owner and payer. Must equal `context.accountId` when that is set. */
  hotId: string;
  /** Recipient of every output (EVM address of the hot account). */
  hotEvm: string;
  policy?: PolicyConfig;
  addresses?: Partial<SaucerAddresses>;
  /** Clock in ms (default deadlines and deadline bounds). */
  now?: () => number;
  /** Query-tool reads (default: the kit's mirror-node service from `context.mirrornodeService` / client ledger). */
  reader?: SaucerSwapReader;
  /** Token balance (base units) for the V1 LP allowance cap (default: the kit's mirror-node service). */
  tokenBalance?: (accountId: string, tokenId: string) => Promise<bigint>;
  /** Per-token fungible allowance caps in base units, overriding the defaults. */
  allowanceCaps?: Record<string, bigint>;
  /** Node ids the hot account may stake to (default: the testnet registry's verified nodes). */
  stakingNodeIds?: readonly number[];
  /** Largest MasterChef deposit fee (tinybar) a farm deposit may attach (default MAX_FARM_FEE_TINYBAR). */
  maxFarmFeeTinybar?: bigint;
}

interface ToolEnv {
  hotId: string;
  hotEvm: string;
  policy: PolicyConfig;
  a: SaucerAddresses;
  now: () => number;
  reader?: SaucerSwapReader;
  tokenBalance?: (accountId: string, tokenId: string) => Promise<bigint>;
  allowanceCaps: Record<string, bigint>;
  stakingNodeIds: readonly number[];
  maxFarmFeeTinybar: bigint;
}

function mirrorService(context: Context, client: Client): IHederaMirrornodeService {
  if (context.mirrornodeService) return context.mirrornodeService;
  if (!client.ledgerId) throw new Error('no mirror-node service: set context.mirrornodeService or use a client with a ledger id');
  return getMirrornodeService(undefined, client.ledgerId as LedgerId);
}

// ---------------------------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------------------------

/** What the hooks see as `normalisedParams` (JSON-safe apart from the calldata bytes). */
export interface NormalisedWrite {
  method: string;
  kind: string;
  venue: string;
  /** Contract calls: exactly `HederaBuilder.executeTransaction`'s parameters. */
  contract?: { contractId: string; functionParameters: Uint8Array; gas: number; payableAmount?: number };
  /** Allowance approvals (exact base units). */
  approval?: { tokenId: string; spenderId: string; ownerId: string; amount?: string; serial?: number };
  /** HTS token association of the hot account. */
  associate?: { accountId: string; tokenIds: string[] };
  /** Native staking of the hot account (AccountUpdate stakedNodeId only). */
  stake?: { accountId: string; nodeId: number; declineReward: boolean };
  checks: WriteChecks;
  intent: Record<string, unknown>;
  decisionId?: string;
}

const big = (s: string): bigint => BigInt(s);
const jsonSafe = (x: Record<string, unknown>): Record<string, unknown> => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;

abstract class LiquidityOsWriteTool extends BaseTransactionTool {
  override outputParser = transactionToolOutputParser;
  constructor(protected readonly env: ToolEnv) {
    super();
  }

  /** Parse (already zod-validated) input into the call; may push extra rule reasons. */
  protected abstract prepare(p: unknown, context: Context, client: Client, reasons: string[]): Promise<Omit<NormalisedWrite, 'method' | 'decisionId'>> | Omit<NormalisedWrite, 'method' | 'decisionId'>;

  override async normalizeParams(params: unknown, context: Context, client: Client): Promise<NormalisedWrite> {
    const parsed = this.parameters.parse(params ?? {}) as { decisionId?: string };
    if (context.accountId && context.accountId !== this.env.hotId) throw new Error(`context.accountId ${context.accountId} is not the hot account ${this.env.hotId}`);
    const reasons: string[] = [];
    const n = await this.prepare(parsed, context, client, reasons);
    reasons.push(...ruleReasons(n.checks, this.env.policy));
    if (reasons.length) throw new PolicyViolation(this.method, reasons);
    const out: NormalisedWrite = { method: this.method, ...n, intent: jsonSafe({ ...n.intent, via: 'agentkit', tool: this.method }) };
    if (parsed.decisionId) out.decisionId = parsed.decisionId;
    return out;
  }

  override async coreAction(n: NormalisedWrite, _context: Context, _client: Client): Promise<Transaction> {
    let tx: Transaction;
    if (n.contract) {
      const built = HederaBuilder.executeTransaction(n.contract);
      if (!(built instanceof ContractExecuteTransaction)) throw new Error(`${this.method}: expected a ContractExecuteTransaction`);
      built.setMaxTransactionFee(new Hbar(CONTRACT_MAX_FEE_HBAR));
      tx = built;
    } else if (n.approval) {
      const ap = n.approval;
      const t = new AccountAllowanceApproveTransaction();
      tx =
        ap.serial !== undefined
          ? t.approveTokenNftAllowance(new NftId(TokenId.fromString(ap.tokenId), ap.serial), ap.ownerId, ContractId.fromString(ap.spenderId))
          : t.approveTokenAllowance(TokenId.fromString(ap.tokenId), ap.ownerId, ContractId.fromString(ap.spenderId), BigInt(ap.amount ?? '0'));
    } else if (n.associate) {
      tx = tokenAssociateTx(n.associate.accountId, n.associate.tokenIds);
    } else if (n.stake) {
      tx = stakeAccountTx(n.stake.accountId, n.stake.nodeId, n.stake.declineReward);
    } else throw new Error(`${this.method}: nothing to build`);
    const meta: ActionMeta = { method: this.method, kind: n.kind, venue: n.venue, intent: n.intent };
    if (n.decisionId) meta.decisionId = n.decisionId;
    setActionMeta(tx, meta);
    return tx;
  }

  override async secondaryAction(tx: Transaction, client: Client, context: Context): Promise<unknown> {
    if (context.mode === undefined || context.mode === AgentMode.AUTONOMOUS) {
      throw new Error(
        `${this.method}: AgentMode.AUTONOMOUS is disabled for LiquidityOS write tools (it signs inside tx.execute, so intent and signed bytes cannot be persisted first); use AgentMode.CUSTOM_EXECUTE_TX with ExecutorStrategy, or RETURN_BYTES for a dry run`,
      );
    }
    return handleTransaction(tx, client, context, (r: RawTransactionResponse) => `${this.method}: ${r.status} ${r.transactionId}`);
  }

  // helpers
  protected deadline(d: number | undefined, reasons: string[]): bigint {
    const nowSec = Math.floor(this.env.now() / 1000);
    if (d === undefined) return BigInt(nowSec + 600);
    if (!(d > nowSec) || d > nowSec + MAX_DEADLINE_AHEAD_SEC) reasons.push(`INVALID_DEADLINE: ${d} not in (${nowSec}, ${nowSec + MAX_DEADLINE_AHEAD_SEC}]`);
    return BigInt(d);
  }

  /** The hot account (the only account these tools act for). */
  protected hotAccount(accountId: string | undefined, reasons: string[]): string {
    const id = accountId ?? this.env.hotId;
    if (id !== this.env.hotId) reasons.push(`OWNER: ${id} is not the hot account ${this.env.hotId}`);
    return id;
  }

  protected contract(spec: ContractCallSpec): NonNullable<NormalisedWrite['contract']> {
    if (spec.payableTinybar < 0n || spec.payableTinybar > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${this.method}: payable ${spec.payableTinybar} tinybar out of range`);
    const c: NonNullable<NormalisedWrite['contract']> = { contractId: spec.contractId, functionParameters: getBytes(spec.data), gas: spec.gas };
    if (spec.payableTinybar > 0n) c.payableAmount = Number(spec.payableTinybar);
    return c;
  }
}

class V2MintTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.V2_MINT;
  override name = 'SaucerSwap V2 mint';
  override description =
    "Mint a SaucerSwap V2 position on a registered pool (pool 'v2:9' USDC/HBAR by default, 'v2:2' HBAR/SAUCE): multicall[mint, refundETH] on the NonfungiblePositionManager; payable = mint fee + HBAR amount. Outputs go to the hot account.";
  override parameters = v2MintParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof v2MintParameters>;
    const pool = p.pool ?? 'v2:9';
    const [a0, a1, m0, m1, fee] = [big(p.amount0Desired), big(p.amount1Desired), big(p.amount0Min), big(p.amount1Min), big(p.feePayTinybar)];
    if (!(p.tickLower < p.tickUpper)) reasons.push(`INVALID_INPUT: tickLower ${p.tickLower} must be < tickUpper ${p.tickUpper}`);
    if (a0 + a1 <= 0n) reasons.push('INVALID_INPUT: nothing to mint');
    if (m0 > a0 || m1 > a1) reasons.push('INVALID_INPUT: a minimum exceeds its desired amount');
    if (fee <= 0n) reasons.push('INVALID_INPUT: feePayTinybar must be > 0 (SaucerSwap charges a mint fee)');
    const spec = v2MintCall(
      { tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: a0, amount1Desired: a1, amount0Min: m0, amount1Min: m1, recipient: this.env.hotEvm, deadline: this.deadline(p.deadline, reasons), feePayTinybar: fee },
      this.env.a,
      pool,
    );
    const quote: Record<string, unknown> = { tickLower: p.tickLower, tickUpper: p.tickUpper, amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: p.amount0Min, amount1Min: p.amount1Min };
    if (p.liquidity !== undefined) quote.liquidity = p.liquidity;
    return {
      kind: 'v2_mint',
      venue: 'saucerswap-v2',
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: true, slippageBps: p.slippageBps },
      intent: { quote, feePayTinybar: p.feePayTinybar, ...(p.pool !== undefined ? { pool: p.pool } : {}) },
    };
  }
}

class V2ExitTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.V2_EXIT;
  override name = 'SaucerSwap V2 exit';
  override description =
    'Exit a SaucerSwap V2 position (two-collect pattern): multicall[decreaseLiquidity, collect(USDC or SAUCE → us), collect(WHBAR → NPM), unwrapWHBAR(min, us)]. A decrease needs a minimum output > 0.';
  override parameters = v2ExitParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof v2ExitParameters>;
    const [liq, m0, m1] = [big(p.liquidity), big(p.amount0Min), big(p.amount1Min)];
    const spec = v2ExitCall({ serial: p.serial, liquidity: liq, amount0Min: m0, amount1Min: m1, recipient: this.env.hotEvm, deadline: this.deadline(p.deadline, reasons) }, this.env.a, p.pool ?? 'v2:9');
    return {
      kind: 'v2_exit',
      venue: 'saucerswap-v2',
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: liq === 0n || m0 > 0n || m1 > 0n, slippageBps: p.slippageBps },
      intent: { serial: p.serial, liquidity: p.liquidity, min0: p.amount0Min, min1: p.amount1Min, ...(p.pool !== undefined ? { pool: p.pool } : {}) },
    };
  }
}

class V2BurnTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.V2_BURN;
  override name = 'SaucerSwap V2 burn';
  override description = 'Burn an empty, fully collected SaucerSwap V2 position NFT (needs an NFT allowance to the position manager).';
  override parameters = v2BurnParameters;
  protected prepare(raw: unknown) {
    const p = raw as z.infer<typeof v2BurnParameters>;
    const spec = v2BurnCall(p.serial, this.env.a);
    return { kind: 'v2_burn', venue: 'saucerswap-v2', contract: this.contract(spec), checks: { contractIds: [spec.contractId], minOutsPositive: true, slippageBps: 0 }, intent: { serial: p.serial } };
  }
}

abstract class SwapExactInTool extends LiquidityOsWriteTool {
  override parameters = swapExactInParameters;
  protected abstract readonly v: 'v1' | 'v2';
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof swapExactInParameters>;
    const [amountIn, minOut] = [big(p.amountIn), big(p.minOut)];
    if (amountIn <= 0n) reasons.push('INVALID_INPUT: amountIn must be > 0');
    const dir = p.direction as SwapDir;
    const args = { direction: dir, amountIn, minOut, recipient: this.env.hotEvm, deadline: this.deadline(p.deadline, reasons) };
    const spec = this.v === 'v2' ? v2SwapExactInCall(args, this.env.a) : v1SwapExactInCall(args, this.env.a);
    return {
      kind: swapKind(this.v, dir),
      venue: `saucerswap-${this.v}`,
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: minOut > 0n, slippageBps: p.slippageBps },
      intent: swapIntent(dir, p.amountIn, p.minOut),
    };
  }
}

class V2SwapExactInTool extends SwapExactInTool {
  protected readonly v = 'v2' as const;
  override method = LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN;
  override name = 'SaucerSwap V2 swap (exact input)';
  override description = 'Swap HBAR↔USDC or HBAR↔SAUCE through the SaucerSwap V2 SwapRouter (single hop, exactInput + refundETH / unwrapWHBAR) with an explicit minOut > 0.';
}

class V1SwapExactInTool extends SwapExactInTool {
  protected readonly v = 'v1' as const;
  override method = LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN;
  override name = 'SaucerSwap V1 swap (exact input)';
  override description = 'Swap HBAR↔USDC or HBAR↔SAUCE through the SaucerSwap V1 RouterV3 (swapExactETHForTokens / swapExactTokensForETH) with an explicit minOut > 0.';
}

class V1AddLiquidityTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY;
  override name = 'SaucerSwap V1 add liquidity';
  override description =
    "Add liquidity to a SaucerSwap V1 pair (addLiquidityETH): pair 'v1:160' USDC/HBAR (default; usdcAmount/minUsdc) or 'v1:156' SAUCE/HBAR (tokenAmount/minToken). Both minimums must be > 0.";
  override parameters = v1AddParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof v1AddParameters>;
    const pair = p.pair ?? 'v1:160';
    const amountStr = p.tokenAmount ?? p.usdcAmount;
    const minStr = p.minToken ?? p.minUsdc;
    if (pair !== 'v1:160' && (p.usdcAmount !== undefined || p.minUsdc !== undefined)) reasons.push(`INVALID_INPUT: ${pair} takes tokenAmount / minToken, not usdcAmount / minUsdc`);
    if ((p.tokenAmount !== undefined && p.usdcAmount !== undefined) || (p.minToken !== undefined && p.minUsdc !== undefined)) reasons.push('INVALID_INPUT: give the amount as usdcAmount or tokenAmount, not both');
    if (amountStr === undefined || minStr === undefined) reasons.push('INVALID_INPUT: the token amount and its minimum are required');
    const [amt, minTok, minHbar, pay] = [big(amountStr ?? '0'), big(minStr ?? '0'), big(p.minHbar), big(p.hbarPayTinybar)];
    if (amt <= 0n || pay <= 0n) reasons.push('INVALID_INPUT: the token amount and hbarPayTinybar must be > 0');
    if (minTok > amt || minHbar > pay) reasons.push('INVALID_INPUT: a minimum exceeds the amount supplied');
    const spec = v1AddTokenCall(pair, { amountToken: amt, minToken: minTok, minHbar, hbarPayTinybar: pay, recipient: this.env.hotEvm, deadline: this.deadline(p.deadline, reasons) }, this.env.a);
    return {
      kind: 'v1_add',
      venue: 'saucerswap-v1',
      contract: this.contract(spec),
      // Stricter than the swap/decrease rule: a V1 add executes at the pair price, so both minimums guard it.
      checks: { contractIds: [spec.contractId], minOutsPositive: minTok > 0n && minHbar > 0n, slippageBps: p.slippageBps },
      intent: v1AddIntent(pair, amountStr ?? '0', p.hbarPayTinybar, minStr ?? '0', p.minHbar),
    };
  }
}

class V1RemoveLiquidityTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY;
  override name = 'SaucerSwap V1 remove liquidity';
  override description =
    "Remove liquidity from a SaucerSwap V1 pair (removeLiquidityETH; needs an LP-token allowance to the router): pair 'v1:160' USDC/HBAR (default) or 'v1:156' SAUCE/HBAR. Both minimums must be > 0.";
  override parameters = v1RemoveParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof v1RemoveParameters>;
    const pair = p.pair ?? 'v1:160';
    const minStr = p.minToken ?? p.minUsdc;
    if (pair !== 'v1:160' && p.minUsdc !== undefined) reasons.push(`INVALID_INPUT: ${pair} takes minToken, not minUsdc`);
    if (p.minToken !== undefined && p.minUsdc !== undefined) reasons.push('INVALID_INPUT: give minUsdc or minToken, not both');
    if (minStr === undefined) reasons.push('INVALID_INPUT: the token minimum is required');
    const [lp, minTok, minHbar] = [big(p.lpAmount), big(minStr ?? '0'), big(p.minHbar)];
    if (lp <= 0n) reasons.push('INVALID_INPUT: lpAmount must be > 0');
    const spec = v1RemoveTokenCall(pair, { lpAmount: lp, minToken: minTok, minHbar, recipient: this.env.hotEvm, deadline: this.deadline(p.deadline, reasons) }, this.env.a);
    return {
      kind: 'v1_remove',
      venue: 'saucerswap-v1',
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: minTok > 0n && minHbar > 0n, slippageBps: p.slippageBps },
      intent: v1RemoveIntent(pair, p.lpAmount, minStr ?? '0', p.minHbar),
    };
  }
}

/** Bounded HTS allowance: exact base units, allowlisted spender per token, capped, never WHBAR, never approve-for-all. */
class HtsTokenAllowanceTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE;
  override name = 'HTS token allowance (bounded)';
  override description =
    'Approve an exact, bounded HTS allowance from the hot account to an allowlisted SaucerSwap contract: USDC or SAUCE (NPM / routers), a V1 LP token (V1 router / MasterChef) or one V2 LP NFT serial (NPM). Never WHBAR, never unbounded.';
  override parameters = allowanceParameters;

  /** Spenders each approvable token may have. */
  private spendersFor(tokenId: string): { kind: 'fungible' | 'nft'; spenders: string[] } | null {
    const a = this.env.a;
    if (tokenId === a.usdcId) return { kind: 'fungible', spenders: [a.npmId, a.routerV2Id, a.routerV1Id] };
    if (tokenId === a.sauceId) return { kind: 'fungible', spenders: [a.npmId, a.routerV2Id, a.routerV1Id] };
    if (tokenId === a.v1LpToken || tokenId === a.v1SauceLpToken) return { kind: 'fungible', spenders: [a.routerV1Id, a.masterChefId] };
    if (tokenId === a.v2LpNft) return { kind: 'nft', spenders: [a.npmId] };
    return null;
  }

  private async cap(tokenId: string, context: Context, client: Client): Promise<bigint> {
    const override = this.env.allowanceCaps[tokenId];
    if (override !== undefined) return override;
    // USDC: bounded by the daily turnover cap (USD, USDC = $1, 6 dp) — PRD §6 "no unbounded approvals".
    if (tokenId === this.env.a.usdcId) return BigInt(Math.floor(this.env.policy.dailyTurnoverMaxUsd)) * 1_000_000n;
    // SAUCE and V1 LP: sized to the position — at most the balance the hot account holds.
    if (this.env.tokenBalance) return this.env.tokenBalance(this.env.hotId, tokenId);
    const r = await mirrorService(context, client).getAccountTokenBalances(this.env.hotId, tokenId);
    const b = r.tokens.find((t) => t.token_id === tokenId)?.balance ?? 0;
    return BigInt(Math.floor(b));
  }

  protected async prepare(raw: unknown, context: Context, client: Client, reasons: string[]) {
    const p = raw as z.infer<typeof allowanceParameters>;
    const isNft = p.serial !== undefined;
    if (isNft === (p.amount !== undefined)) reasons.push('INVALID_INPUT: exactly one of amount / serial');
    if (isForbidden(p.tokenId) || p.tokenId === this.env.a.whbarTokenId) reasons.push(`FORBIDDEN_TOKEN: ${p.tokenId} (WHBAR) is never approved`);
    const allowed = this.spendersFor(p.tokenId);
    if (!allowed) reasons.push(`TOKEN_NOT_ALLOWED: ${p.tokenId} is not an approvable LiquidityOS token`);
    else {
      if ((allowed.kind === 'nft') !== isNft) reasons.push(`INVALID_INPUT: ${p.tokenId} needs ${allowed.kind === 'nft' ? 'a serial' : 'an amount'}`);
      if (!isForbidden(p.spenderId) && !allowed.spenders.includes(p.spenderId)) reasons.push(`SPENDER_NOT_ALLOWED: ${p.spenderId} may not spend ${p.tokenId}`);
    }
    if (!isNft && p.amount !== undefined) {
      const amount = big(p.amount);
      if (amount <= 0n) reasons.push('ALLOWANCE_ZERO: amount must be > 0');
      else if (allowed?.kind === 'fungible' && !reasons.length) {
        const cap = await this.cap(p.tokenId, context, client);
        if (amount > cap) reasons.push(`ALLOWANCE_CAP: ${amount} > ${cap} base units of ${p.tokenId}`);
      }
    }
    const approval: NonNullable<NormalisedWrite['approval']> = { tokenId: p.tokenId, spenderId: p.spenderId, ownerId: this.env.hotId };
    if (isNft) approval.serial = p.serial;
    else approval.amount = p.amount ?? '0';
    return {
      kind: isNft ? 'approve_nft' : 'approve',
      venue: 'hts',
      approval,
      checks: { contractIds: [p.spenderId], minOutsPositive: true, slippageBps: 0 },
      intent: isNft ? { serial: p.serial, tokenId: p.tokenId, spenderId: p.spenderId } : { tokenId: p.tokenId, spenderId: p.spenderId, amount: p.amount },
    };
  }
}

/** The testnet MasterChef farm pid of a V1 pair (null when the pair has no farm). */
function farmPidOf(pair: 'v1:160' | 'v1:156'): number | null {
  return v1Twin(pair).farm?.pid ?? null;
}

class FarmDepositTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.FARM_DEPOSIT;
  override name = 'SaucerSwap farm deposit';
  override description = "Stake a V1 pair's LP tokens in its SaucerSwap MasterChef farm (deposit(pid, amount); payable = the MasterChef deposit fee, not refunded). Rewards accrue to the hot account.";
  override parameters = farmDepositParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof farmDepositParameters>;
    const pid = farmPidOf(p.pair);
    if (pid === null) reasons.push(`NO_FARM: ${p.pair} has no MasterChef farm on testnet`);
    const [amount, fee] = [big(p.amount), big(p.feePayTinybar)];
    if (amount <= 0n) reasons.push('INVALID_INPUT: amount must be > 0');
    if (fee <= 0n) reasons.push('INVALID_INPUT: feePayTinybar must be > 0 (the MasterChef charges a deposit fee)');
    if (fee > this.env.maxFarmFeeTinybar) reasons.push(`FARM_FEE_CAP: ${fee} tinybar > ${this.env.maxFarmFeeTinybar}`);
    const spec = farmDepositCall({ pid: pid ?? 0, amount, feeTinybar: fee }, this.env.a);
    return {
      kind: 'farm_deposit',
      venue: 'saucerswap-farm',
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: true, slippageBps: 0 },
      intent: { pair: p.pair, pid, amount: p.amount, feeTinybar: p.feePayTinybar },
    };
  }
}

class FarmWithdrawTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.FARM_WITHDRAW;
  override name = 'SaucerSwap farm withdraw';
  override description = "Withdraw a V1 pair's staked LP tokens from its SaucerSwap MasterChef farm (withdraw(pid, amount)); pending SAUCE rewards are paid to the hot account.";
  override parameters = farmWithdrawParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof farmWithdrawParameters>;
    const pid = farmPidOf(p.pair);
    if (pid === null) reasons.push(`NO_FARM: ${p.pair} has no MasterChef farm on testnet`);
    const amount = big(p.amount);
    if (amount <= 0n) reasons.push('INVALID_INPUT: amount must be > 0');
    const spec = farmWithdrawCall({ pid: pid ?? 0, amount }, this.env.a);
    return {
      kind: 'farm_withdraw',
      venue: 'saucerswap-farm',
      contract: this.contract(spec),
      checks: { contractIds: [spec.contractId], minOutsPositive: true, slippageBps: 0 },
      intent: { pair: p.pair, pid, amount: p.amount },
    };
  }
}

/** Tokens the hot account may associate (never WHBAR: HBAR is wrapped/unwrapped by the SaucerSwap contracts). */
export function associableTokens(a: SaucerAddresses = TESTNET_SAUCER): string[] {
  return [a.usdcId, a.sauceId, a.v2LpNft, a.v1LpToken, a.v1SauceLpToken];
}

class HtsAssociateTokenTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN;
  override name = 'HTS token association (hot account)';
  override description = 'Associate LiquidityOS tokens (USDC, SAUCE, the V1 LP tokens, the V2 LP NFT) with the hot account (TokenAssociateTransaction). Only the hot account, never WHBAR.';
  override parameters = associateParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof associateParameters>;
    const accountId = this.hotAccount(p.accountId, reasons);
    const allowed = new Set(associableTokens(this.env.a));
    if (new Set(p.tokenIds).size !== p.tokenIds.length) reasons.push('INVALID_INPUT: duplicate token id');
    for (const t of p.tokenIds) {
      if (isForbidden(t) || t === this.env.a.whbarTokenId) reasons.push(`FORBIDDEN_TOKEN: ${t} (WHBAR) is never associated`);
      else if (!allowed.has(t)) reasons.push(`TOKEN_NOT_ALLOWED: ${t} is not a LiquidityOS token`);
    }
    return {
      kind: 'token_associate',
      venue: 'hts',
      associate: { accountId, tokenIds: [...p.tokenIds] },
      checks: { contractIds: [], minOutsPositive: true, slippageBps: 0 },
      intent: { accountId, tokenIds: [...p.tokenIds] },
    };
  }
}

class HederaStakeAccountTool extends LiquidityOsWriteTool {
  override method = LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT;
  override name = 'Hedera native staking (hot account)';
  override description = 'Stake the hot account natively to a consensus node (AccountUpdateTransaction stakedNodeId only; HBAR is never locked). Only the hot account and a valid node id.';
  override parameters = stakeParameters;
  protected prepare(raw: unknown, _c: Context, _cl: Client, reasons: string[]) {
    const p = raw as z.infer<typeof stakeParameters>;
    const accountId = this.hotAccount(p.accountId, reasons);
    if (!this.env.stakingNodeIds.includes(p.nodeId)) reasons.push(`STAKE_NODE_NOT_ALLOWED: node ${p.nodeId} not in [${this.env.stakingNodeIds.join(', ')}]`);
    const declineReward = p.declineReward ?? false;
    return {
      kind: 'stake_account',
      venue: 'hedera',
      stake: { accountId, nodeId: p.nodeId, declineReward },
      checks: { contractIds: [], minOutsPositive: true, slippageBps: 0 },
      intent: { accountId, nodeId: p.nodeId, declineReward },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Query tools
// ---------------------------------------------------------------------------------------------

/** Reader over the kit's mirror-node service (eth_call via `callContract`, NFTs via `getAccountNfts`: first page only). */
export function mirrorServiceReader(svc: Pick<IHederaMirrornodeService, 'callContract' | 'getAccountNfts'>, a: SaucerAddresses = TESTNET_SAUCER): SaucerSwapReader {
  const call = async (fn: string): Promise<ReturnType<typeof poolV2Iface.decodeFunctionResult>> => poolV2Iface.decodeFunctionResult(fn, await svc.callContract(a.poolV2Evm, poolV2Iface.encodeFunctionData(fn)));
  return {
    async poolState() {
      const [slot0, liq, fee, spacing, t0, t1] = await Promise.all([call('slot0'), call('liquidity'), call('fee'), call('tickSpacing'), call('token0'), call('token1')]);
      const sqrt = slot0[0] as bigint;
      return {
        poolId: a.poolV2Id,
        poolEvm: a.poolV2Evm,
        token0: String(t0[0]),
        token1: String(t1[0]),
        fee: Number(fee[0]),
        tickSpacing: Number(spacing[0]),
        tick: Number(slot0[1]),
        sqrtPriceX96: sqrt.toString(),
        liquidity: (liq[0] as bigint).toString(),
        priceUsdcPerHbar: usdPerHbarFromRaw(rawPriceFromSqrtX96(sqrt), 6, 8),
      };
    },
    async positions(accountId: string) {
      const r = await svc.getAccountNfts(accountId);
      const serials = r.nfts.filter((n) => n.token_id === a.v2LpNft && !n.deleted).map((n) => n.serial_number);
      const out: PositionView[] = [];
      for (const s of serials) {
        const p = decodePositions(await svc.callContract(longZero(a.npmId), positionsCallData(s)));
        out.push({ serial: s, token0: p.token0, token1: p.token1, fee: p.fee, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString(), tokensOwed0: p.tokensOwed0.toString(), tokensOwed1: p.tokensOwed1.toString() });
      }
      return out;
    },
  };
}

abstract class LiquidityOsQueryTool extends BaseQueryTool {
  override outputParser = untypedQueryOutputParser;
  constructor(protected readonly env: ToolEnv) {
    super();
  }
  protected reader(context: Context, client: Client): SaucerSwapReader {
    return this.env.reader ?? mirrorServiceReader(mirrorService(context, client), this.env.a);
  }
  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }
}

class V2PoolStateTool extends LiquidityOsQueryTool {
  override method = LIQUIDITYOS_TOOLS.V2_POOL_STATE;
  override name = 'SaucerSwap V2 pool state';
  override description = 'Read the LiquidityOS SaucerSwap V2 USDC/HBAR pool: tick, sqrtPriceX96, liquidity, fee, tick spacing, USDC per HBAR.';
  override parameters = poolStateParameters;
  override async normalizeParams(params: unknown) {
    return poolStateParameters.parse(params ?? {});
  }
  override async coreAction(_n: unknown, context: Context, client: Client) {
    const s = await this.reader(context, client).poolState();
    return { raw: s, humanMessage: `pool ${s.poolId}: tick ${s.tick}, ${s.priceUsdcPerHbar.toFixed(6)} USDC/HBAR, liquidity ${s.liquidity}` };
  }
}

class V2PositionsTool extends LiquidityOsQueryTool {
  override method = LIQUIDITYOS_TOOLS.V2_POSITIONS;
  override name = 'SaucerSwap V2 positions';
  override description = 'List the SaucerSwap V2 LP NFT positions of an account (default: the hot account): ticks, liquidity, tokens owed.';
  override parameters = positionsParameters;
  override async normalizeParams(params: unknown) {
    return positionsParameters.parse(params ?? {});
  }
  override async coreAction(n: z.infer<typeof positionsParameters>, context: Context, client: Client) {
    const accountId = n.accountId ?? this.env.hotId;
    const positions = await this.reader(context, client).positions(accountId);
    return { raw: { accountId, positions }, humanMessage: `${positions.length} V2 position(s) for ${accountId}${positions.length ? `: ${positions.map((p) => `#${p.serial} [${p.tickLower},${p.tickUpper}] L=${p.liquidity}`).join(', ')}` : ''}` };
  }
}

// ---------------------------------------------------------------------------------------------
// Transaction strategy: hand the tool's transaction to the LiquidityOS Executor
// ---------------------------------------------------------------------------------------------

/** The part of `Executor` the strategy uses (fakeable). */
export interface TxRunner {
  run(kind: string, venue: string, params: unknown, tx: Transaction, decisionId?: string, opts?: RunOptions): Promise<TxOutcome>;
}

/** `raw` of a write tool submitted through `ExecutorStrategy` (strings and numbers only; no bigint). */
export interface LiquidityOsRawResult extends RawTransactionResponse {
  actionId?: string;
  mirrorTxId?: string;
  hashscan?: string;
  gasUsed?: number;
  feeTinybar?: number;
  callResult?: string;
  errorCode?: string;
  error?: string;
  /** The Executor's TxOutcome, unchanged. */
  outcome?: TxOutcome;
}

const receiptFields = (transactionId: string): RawTransactionResponse => ({ status: 'SUCCESS', accountId: null, tokenId: null, serials: [], transactionId, topicId: null, scheduleId: null });

/** TxOutcome → tool `raw`: SUCCESS, or ERROR with the network status as `errorCode` (classifyToolResult → failure). */
export function rawFromOutcome(o: TxOutcome): LiquidityOsRawResult {
  const raw: LiquidityOsRawResult = { ...receiptFields(o.txId), actionId: o.actionId, mirrorTxId: o.mirrorTxId, hashscan: o.hashscan, outcome: o };
  if (o.gasUsed !== undefined) raw.gasUsed = o.gasUsed;
  if (o.feeTinybar !== undefined) raw.feeTinybar = o.feeTinybar;
  if (o.callResult !== undefined) raw.callResult = o.callResult;
  if (o.status !== 'SUCCESS') {
    raw.status = 'ERROR';
    raw.errorCode = o.status;
    raw.error = o.errorMessage ?? o.status;
  }
  return raw;
}

/**
 * `AgentMode.CUSTOM_EXECUTE_TX` strategy: submits a LiquidityOS tool's transaction through `Executor.run`
 * (intent row → pre-generated tx id → signed bytes stored → submit → receipt → mirror result).
 * Never throws after submission (upstream #1139): an unknown outcome returns an ERROR result that still carries
 * the action id and the pre-generated tx id; the actions row is left 'unknown' for reconciliation.
 * Refuses transactions not built by a liquidityos-saucerswap tool (no action metadata).
 */
export class ExecutorStrategy implements TransactionStrategy<ExecuteStrategyResult> {
  constructor(readonly exec: TxRunner) {}

  async handle(tx: Transaction, _client: Client, _context: Context, postProcess?: (r: RawTransactionResponse) => string): Promise<ExecuteStrategyResult> {
    const meta = actionMetaOf(tx);
    if (!meta) throw new Error('ExecutorStrategy: transaction has no LiquidityOS action metadata (not built by a liquidityos-saucerswap tool); refusing to submit');
    let submitted: { actionId: string; txId: string } | undefined;
    const fmt = (r: RawTransactionResponse): string => (postProcess ? postProcess(r) : `${meta.method}: ${r.status} ${r.transactionId}`);
    try {
      const outcome = await this.exec.run(meta.kind, meta.venue, meta.intent, tx, meta.decisionId, {
        onSubmitting: (s) => {
          submitted = s;
        },
      });
      const raw = rawFromOutcome(outcome);
      return { raw, humanMessage: fmt(raw) };
    } catch (err) {
      if (!submitted) throw err; // nothing reached the network
      const raw: LiquidityOsRawResult = {
        ...receiptFields(submitted.txId),
        status: 'ERROR',
        errorCode: 'OUTCOME_UNKNOWN',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        actionId: submitted.actionId,
      };
      return { raw, humanMessage: `${meta.method}: outcome unknown for ${submitted.txId} (action ${submitted.actionId}); reconcile from the mirror node, never resubmit` };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------------------------

function toolEnv(o: LiquidityOsPluginOptions): ToolEnv {
  if (!/^\d+\.\d+\.\d+$/.test(o.hotId)) throw new Error(`liquidityOsPlugin: hotId must be an entity id, got ${o.hotId}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(o.hotEvm)) throw new Error('liquidityOsPlugin: hotEvm must be a 20-byte 0x address');
  const env: ToolEnv = {
    hotId: o.hotId,
    hotEvm: o.hotEvm,
    policy: o.policy ?? DEFAULT_POLICY,
    a: { ...TESTNET_SAUCER, ...(o.addresses ?? {}) },
    now: o.now ?? Date.now,
    allowanceCaps: { ...(o.allowanceCaps ?? {}) },
    stakingNodeIds: [...(o.stakingNodeIds ?? TESTNET_REGISTRY.stakingNodeIds)],
    maxFarmFeeTinybar: o.maxFarmFeeTinybar ?? MAX_FARM_FEE_TINYBAR,
  };
  if (o.reader) env.reader = o.reader;
  if (o.tokenBalance) env.tokenBalance = o.tokenBalance;
  return env;
}

/** The plugin's tool instances (write tools first). */
export function createLiquidityOsTools(o: LiquidityOsPluginOptions): Tool[] {
  const env = toolEnv(o);
  return [
    new V2MintTool(env),
    new V2ExitTool(env),
    new V2BurnTool(env),
    new V2SwapExactInTool(env),
    new V1AddLiquidityTool(env),
    new V1RemoveLiquidityTool(env),
    new V1SwapExactInTool(env),
    new HtsTokenAllowanceTool(env),
    new FarmDepositTool(env),
    new FarmWithdrawTool(env),
    new HtsAssociateTokenTool(env),
    new HederaStakeAccountTool(env),
    new V2PositionsTool(env),
    new V2PoolStateTool(env),
  ];
}

/** Hedera Agent Kit v4 plugin `liquidityos-saucerswap`. */
export function liquidityOsPlugin(o: LiquidityOsPluginOptions): Plugin {
  return {
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description: 'LiquidityOS SaucerSwap V2/V1 liquidity operations, MasterChef farms, HTS association and native staking (typed, policy-gated, persisted-intent execution)',
    tools: (_context: Context) => createLiquidityOsTools(o),
  };
}
