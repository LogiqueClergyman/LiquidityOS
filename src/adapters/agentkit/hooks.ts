/**
 * LiquidityOS hooks and policies for the `liquidityos-saucerswap` Agent Kit plugin (./plugin.ts).
 *
 *   LiquidityOsPolicy (AbstractPolicy, PRE-submission)
 *     pre      — emergency pause (fetch_state 'paused') blocks every write tool.
 *     postCore — re-checks the BUILT transaction against src/policy, independently of what the tool claims:
 *                decodes the calldata (multicall inner calls included) and runs `actionChecks` on what the bytes
 *                prove — contract allowlist and never 0.0.15057, minOut > 0 on swaps / decreases (from the decoded
 *                amounts), the tool's declared slippage ≤ maxSlippageBps — plus recipients (hot account or the
 *                called contract itself), known selectors only, gas ≤ 15M, tokens on the LiquidityOS token list
 *                (USDC, the WHBAR token, SAUCE), V2 mints / swap hops only on registered pools (token pair + fee),
 *                MasterChef calls only for registered farm pids (bounded deposit fee, no value on withdraw), and for
 *                allowances: allowlisted spender, never WHBAR, bounded amount, no approve-for-all, no HBAR allowance;
 *                token associations and staking updates only for the hot account (allowlisted tokens; a valid node
 *                id and nothing else changed on the account). Anything else fails closed.
 *     A block throws inside the hook; `BaseTool.execute` turns it into `raw.status: 'ERROR'` and nothing is
 *     submitted (secondaryAction never runs). Structured reasons are kept in `blocks` / `blockFor(rawParams)`
 *     because the kit's error is a plain string (upstream #936).
 *
 *   ActionRecorderHook (AbstractHook, POST-submission)
 *     Records the tool's tx id / result into the `actions` table (annotates the Executor's row with the Agent Kit
 *     tool and status; inserts a row if some other strategy submitted). It NEVER throws: a stage-7 throw would turn a
 *     submitted transaction into an ERROR result and lose its id (upstream #1139).
 */
import {
  AbstractHook,
  AbstractPolicy,
  type PostCoreActionParams,
  type PostSecondaryActionParams,
  type PreToolExecutionParams,
} from '@hashgraph/hedera-agent-kit';
import { AccountAllowanceApproveTransaction, AccountUpdateTransaction, ContractExecuteTransaction, TokenAssociateTransaction } from '@hiero-ledger/sdk';
import { randomUUID } from 'node:crypto';
import { dataSlice, getAddress, getBytes, hexlify, type Interface, type Result } from 'ethers';
import { FORBIDDEN_CONTRACTS, type PolicyConfig } from '../../policy/config.ts';
import { normalizeContractId } from '../../policy/gate.ts';
import type { DB } from '../../store/db.ts';
import { longZero, masterChefIface, npmIface, routerV1Iface, routerV2Iface, TESTNET_SAUCER, v2PoolSpec, type SaucerAddresses } from '../../venues/saucerswap-calls.ts';
import { TESTNET_REGISTRY } from '../../venues/testnet-pools.ts';
import { associableTokens, isForbidden, MAX_FARM_FEE_TINYBAR, PLUGIN_NAME, ruleReasons, WRITE_TOOL_METHODS, type NormalisedWrite } from './plugin.ts';

/** Hedera's per-transaction gas cap. */
export const MAX_CONTRACT_GAS = 15_000_000;
const MAX_INT64 = (1n << 63n) - 1n;

// ---------------------------------------------------------------------------------------------
// Calldata inspection
// ---------------------------------------------------------------------------------------------

export interface DecodedCall {
  fn: string;
  args: Result;
}

interface ContractAbi {
  iface: Interface;
  fns: ReadonlySet<string>;
}

function abiFor(contractId: string, a: SaucerAddresses): ContractAbi | null {
  if (contractId === a.npmId) return { iface: npmIface, fns: new Set(['mint', 'decreaseLiquidity', 'collect', 'burn', 'multicall', 'refundETH', 'unwrapWHBAR']) };
  if (contractId === a.routerV2Id) return { iface: routerV2Iface, fns: new Set(['exactInput', 'multicall', 'refundETH', 'unwrapWHBAR']) };
  if (contractId === a.routerV1Id) return { iface: routerV1Iface, fns: new Set(['addLiquidityETH', 'removeLiquidityETH', 'swapExactETHForTokens', 'swapExactTokensForETH']) };
  if (contractId === a.masterChefId) return { iface: masterChefIface, fns: new Set(['deposit', 'withdraw']) };
  return null;
}

/** Decode a SaucerSwap call (one level of multicall). Unknown contracts / selectors are reasons, never skipped. */
export function decodeSaucerCalls(contractId: string, data: string, a: SaucerAddresses = TESTNET_SAUCER): { calls: DecodedCall[]; reasons: string[] } {
  const abi = abiFor(contractId, a);
  if (!abi) return { calls: [], reasons: [`UNDECODED_CALL: no LiquidityOS decoder for contract ${contractId}`] };
  const reasons: string[] = [];
  const calls: DecodedCall[] = [];
  const parse = (d: string, inner: boolean): void => {
    let tx: ReturnType<Interface['parseTransaction']> = null;
    try {
      tx = abi.iface.parseTransaction({ data: d });
    } catch {
      tx = null;
    }
    if (!tx || !abi.fns.has(tx.name)) {
      reasons.push(`UNKNOWN_CALL: selector ${d.slice(0, 10)} on ${contractId}`);
      return;
    }
    if (tx.name === 'multicall') {
      if (inner) {
        reasons.push('UNKNOWN_CALL: nested multicall');
        return;
      }
      for (const c of tx.args[0] as string[]) parse(c, true);
      return;
    }
    calls.push({ fn: tx.name, args: tx.args });
  };
  parse(data, false);
  return { calls, reasons };
}

const lc = (x: unknown): string => String(x).toLowerCase();
const pos = (x: unknown): boolean => typeof x === 'bigint' && x > 0n;

/** Addresses inside a fee-encoded V2 path (token, uint24 fee, token, …). */
function pathTokens(path: string): string[] {
  const out: string[] = [];
  const bytes = (path.length - 2) / 2;
  for (let off = 0; off + 20 <= bytes; off += 23) out.push(lc(getAddress(dataSlice(path, off, off + 20))));
  return out;
}

/** Hops (tokenIn, fee, tokenOut) of a fee-encoded V2 path; null when the path is malformed. */
function pathHops(path: string): Array<{ a: string; fee: number; b: string }> | null {
  const b = getBytes(path);
  if (b.length < 43 || (b.length - 20) % 23 !== 0) return null;
  const hops: Array<{ a: string; fee: number; b: string }> = [];
  for (let off = 0; off + 43 <= b.length; off += 23) {
    hops.push({ a: lc(hexlify(b.slice(off, off + 20))), fee: (b[off + 20]! << 16) | (b[off + 21]! << 8) | b[off + 22]!, b: lc(hexlify(b.slice(off + 23, off + 43))) });
  }
  return hops;
}

/** Recipient / token addresses, and whether the call's minimum output is > 0 (null = not a swap / decrease). */
function callFacts(c: DecodedCall): { recipients: string[]; tokens: string[]; minOutOk: boolean | null } {
  // ethers' Result throws on out-of-range indexes (refundETH has no arguments): read args[0] only where it exists.
  const first = (): Record<string, unknown> => (c.args.length > 0 ? (c.args[0] as Record<string, unknown>) : {});
  const p = c.fn === 'mint' || c.fn === 'decreaseLiquidity' || c.fn === 'collect' || c.fn === 'exactInput' ? first() : {};
  switch (c.fn) {
    case 'mint':
      return { recipients: [lc(p.recipient)], tokens: [lc(p.token0), lc(p.token1)], minOutOk: null };
    case 'decreaseLiquidity':
      return { recipients: [], tokens: [], minOutOk: pos(p.amount0Min) || pos(p.amount1Min) };
    case 'collect':
      return { recipients: [lc(p.recipient)], tokens: [], minOutOk: null };
    case 'unwrapWHBAR':
      return { recipients: [lc(c.args[1])], tokens: [], minOutOk: null };
    case 'exactInput':
      return { recipients: [lc(p.recipient)], tokens: pathTokens(String(p.path)), minOutOk: pos(p.amountOutMinimum) };
    case 'swapExactETHForTokens':
      return { recipients: [lc(c.args[2])], tokens: (c.args[1] as string[]).map(lc), minOutOk: pos(c.args[0]) };
    case 'swapExactTokensForETH':
      return { recipients: [lc(c.args[3])], tokens: (c.args[2] as string[]).map(lc), minOutOk: pos(c.args[1]) };
    case 'addLiquidityETH':
      return { recipients: [lc(c.args[4])], tokens: [lc(c.args[0])], minOutOk: null };
    case 'removeLiquidityETH':
      return { recipients: [lc(c.args[4])], tokens: [lc(c.args[0])], minOutOk: pos(c.args[2]) && pos(c.args[3]) };
    case 'deposit':
    case 'withdraw':
      return { recipients: [], tokens: [], minOutOk: null }; // MasterChef: LP and rewards move to/from msg.sender only
    default:
      return { recipients: [], tokens: [], minOutOk: null };
  }
}

export interface InspectConfig {
  policy: PolicyConfig;
  /** Hot account EVM address: the only external recipient allowed. */
  hotEvm: string;
  /** Hot account id: the only allowance owner allowed (optional); required for associations and staking updates. */
  hotId?: string;
  addresses?: SaucerAddresses;
  maxGas?: number;
  /** Node ids the hot account may stake to (default: the testnet registry's nodes). */
  stakingNodeIds?: readonly number[];
  /** Largest MasterChef deposit fee attached (tinybar; default MAX_FARM_FEE_TINYBAR). */
  maxFarmFeeTinybar?: bigint;
}

/** Tokens a SaucerSwap call may reference (pool tokens, path tokens, V1 tokens): USDC, the WHBAR token, SAUCE. */
export function allowedTokenEvms(a: SaucerAddresses = TESTNET_SAUCER): Set<string> {
  return new Set([a.usdcEvm, a.whbarEvm, a.sauceEvm].map(lc));
}

/** Registered V2 pools as `${token0}|${token1}|${fee}` (and the reverse order, for swap hops). */
function allowedV2Pools(a: SaucerAddresses): Set<string> {
  const out = new Set<string>();
  for (const k of ['v2:9', 'v2:2'] as const) {
    const sp = v2PoolSpec(k, a);
    out.add(`${lc(sp.token0Evm)}|${lc(sp.token1Evm)}|${sp.fee}`);
    out.add(`${lc(sp.token1Evm)}|${lc(sp.token0Evm)}|${sp.fee}`);
  }
  return out;
}

/** Registered MasterChef farm pids (testnet registry). */
function allowedFarmPids(): Set<number> {
  const out = new Set<number>();
  for (const t of TESTNET_REGISTRY.twins) if (t.kind === 'V1' && t.farm) out.add(t.farm.pid);
  return out;
}

/**
 * Reasons to block a built transaction ([] = allowed). Re-runs src/policy `actionChecks` on what the transaction
 * itself proves (contract, decoded minimum outputs, declared slippage) plus the calldata checks above.
 */
export function inspectTransaction(tx: unknown, normalised: Partial<NormalisedWrite> | undefined, cfg: InspectConfig): string[] {
  const a = cfg.addresses ?? TESTNET_SAUCER;
  const slippageBps = normalised?.checks?.slippageBps ?? 0;
  const reasons: string[] = [];
  const forbiddenEvm = new Set(FORBIDDEN_CONTRACTS.map((id) => lc(longZero(id))));

  if (tx instanceof ContractExecuteTransaction) {
    const contractId = tx.contractId ? normalizeContractId(tx.contractId.toString()) : '';
    if (!contractId) return ['INVALID_TX: contract call without a contract id'];
    const gas = tx.gas ? Number(tx.gas.toString()) : 0;
    if (!(gas > 0) || gas > (cfg.maxGas ?? MAX_CONTRACT_GAS)) reasons.push(`GAS: ${gas} outside (0, ${cfg.maxGas ?? MAX_CONTRACT_GAS}]`);
    const data = tx.functionParameters ? hexlify(tx.functionParameters) : '0x';
    let minOutsPositive = true;
    if (!isForbidden(contractId)) {
      const d = decodeSaucerCalls(contractId, data, a);
      reasons.push(...d.reasons);
      const self = lc(longZero(contractId));
      const hot = lc(cfg.hotEvm);
      const tokensOk = allowedTokenEvms(a);
      const pools = allowedV2Pools(a);
      const payable = tx.payableAmount ? BigInt(tx.payableAmount.toTinybars().toString()) : 0n;
      for (const c of d.calls) {
        const f = callFacts(c);
        if (f.minOutOk === false) minOutsPositive = false;
        for (const r of f.recipients) if (r !== hot && r !== self) reasons.push(`RECIPIENT: ${c.fn} pays ${r}, not the hot account`);
        for (const t of [...f.tokens, ...f.recipients]) if (forbiddenEvm.has(t)) reasons.push(`FORBIDDEN_CONTRACT: ${c.fn} references the WHBAR contract 0.0.15057`);
        for (const t of f.tokens) if (!forbiddenEvm.has(t) && !tokensOk.has(t)) reasons.push(`TOKEN_NOT_ALLOWED: ${c.fn} references token ${t}`);
        if (c.fn === 'mint') {
          const p = c.args[0] as Record<string, unknown>;
          if (!pools.has(`${lc(p.token0)}|${lc(p.token1)}|${Number(p.fee)}`)) reasons.push(`POOL_NOT_ALLOWED: mint on ${lc(p.token0)}/${lc(p.token1)} fee ${String(p.fee)}`);
        }
        if (c.fn === 'exactInput') {
          const hops = pathHops(String((c.args[0] as Record<string, unknown>).path));
          if (!hops) reasons.push('POOL_NOT_ALLOWED: malformed swap path');
          else for (const h of hops) if (!pools.has(`${h.a}|${h.b}|${h.fee}`)) reasons.push(`POOL_NOT_ALLOWED: swap hop ${h.a} → ${h.b} fee ${h.fee}`);
        }
        if (c.fn === 'deposit' || c.fn === 'withdraw') {
          const pid = Number(c.args[0]);
          if (!allowedFarmPids().has(pid)) reasons.push(`FARM_NOT_ALLOWED: MasterChef pid ${pid} is not a registered farm`);
          if (c.fn === 'withdraw' && payable > 0n) reasons.push('FARM_VALUE: a farm withdraw attaches no HBAR');
          if (c.fn === 'deposit' && payable > (cfg.maxFarmFeeTinybar ?? MAX_FARM_FEE_TINYBAR)) reasons.push(`FARM_FEE_CAP: ${payable} tinybar attached`);
        }
      }
    }
    reasons.push(...ruleReasons({ contractIds: [contractId], minOutsPositive, slippageBps }, cfg.policy));
    return [...new Set(reasons)];
  }

  if (tx instanceof AccountAllowanceApproveTransaction) {
    const spenders: string[] = [];
    if (tx.hbarApprovals.length) reasons.push('HBAR_ALLOWANCE: HBAR allowances are never granted');
    for (const t of tx.tokenApprovals) {
      const token = t.tokenId.toString();
      if (isForbidden(token) || token === a.whbarTokenId) reasons.push(`FORBIDDEN_TOKEN: ${token} (WHBAR) is never approved`);
      if (t.amount === null) reasons.push(`ALLOWANCE_UNBOUNDED: ${token}`);
      else {
        const amt = BigInt(t.amount.toString());
        if (amt <= 0n) reasons.push(`ALLOWANCE_ZERO: ${token}`);
        if (amt > MAX_INT64) reasons.push(`ALLOWANCE_UNBOUNDED: ${token} amount ${amt}`);
      }
      if (cfg.hotId && t.ownerAccountId && t.ownerAccountId.toString() !== cfg.hotId) reasons.push(`OWNER: ${t.ownerAccountId.toString()} is not the hot account`);
      spenders.push(t.spenderAccountId?.toString() ?? '');
    }
    for (const t of tx.tokenNftApprovals) {
      const token = t.tokenId.toString();
      if (isForbidden(token) || token === a.whbarTokenId) reasons.push(`FORBIDDEN_TOKEN: ${token} (WHBAR) is never approved`);
      if (t.allSerials) reasons.push(`ALLOWANCE_UNBOUNDED: approve-for-all on ${token}`);
      if (!t.serialNumbers || t.serialNumbers.length === 0) reasons.push(`INVALID_TX: NFT allowance on ${token} without serials`);
      if (cfg.hotId && t.ownerAccountId && t.ownerAccountId.toString() !== cfg.hotId) reasons.push(`OWNER: ${t.ownerAccountId.toString()} is not the hot account`);
      spenders.push(t.spenderAccountId?.toString() ?? '');
    }
    if (spenders.length === 0) reasons.push('INVALID_TX: allowance transaction without a token allowance');
    reasons.push(...ruleReasons({ contractIds: spenders, minOutsPositive: true, slippageBps }, cfg.policy));
    return [...new Set(reasons)];
  }

  if (tx instanceof TokenAssociateTransaction) {
    const account = tx.accountId?.toString() ?? '';
    if (!cfg.hotId) reasons.push('OWNER: hot account id unknown; associations are refused');
    else if (account !== cfg.hotId) reasons.push(`OWNER: association for ${account || '?'}, not the hot account`);
    const tokens = (tx.tokenIds ?? []).map((t) => t.toString());
    if (tokens.length === 0) reasons.push('INVALID_TX: association without tokens');
    const allowed = new Set(associableTokens(a));
    for (const t of tokens) {
      if (isForbidden(t) || t === a.whbarTokenId) reasons.push(`FORBIDDEN_TOKEN: ${t} (WHBAR) is never associated`);
      else if (!allowed.has(t)) reasons.push(`TOKEN_NOT_ALLOWED: ${t} is not a LiquidityOS token`);
    }
    return [...new Set(reasons)];
  }

  if (tx instanceof AccountUpdateTransaction) {
    const account = tx.accountId?.toString() ?? '';
    if (!cfg.hotId) reasons.push('OWNER: hot account id unknown; account updates are refused');
    else if (account !== cfg.hotId) reasons.push(`OWNER: account update for ${account || '?'}, not the hot account`);
    const node = tx.stakedNodeId;
    const nodes = cfg.stakingNodeIds ?? TESTNET_REGISTRY.stakingNodeIds;
    if (node === null || node === undefined) reasons.push('INVALID_TX: an account update must set stakedNodeId (staking only)');
    else if (!nodes.includes(Number(node.toString()))) reasons.push(`STAKE_NODE_NOT_ALLOWED: node ${node.toString()}`);
    const changed: string[] = [];
    if (tx.key !== null && tx.key !== undefined) changed.push('key');
    if (tx.stakedAccountId !== null && tx.stakedAccountId !== undefined) changed.push('stakedAccountId');
    if (tx.receiverSignatureRequired !== null && tx.receiverSignatureRequired !== undefined) changed.push('receiverSignatureRequired');
    if (tx.proxyAccountId !== null && tx.proxyAccountId !== undefined) changed.push('proxyAccountId');
    if (tx.autoRenewPeriod !== null && tx.autoRenewPeriod !== undefined) changed.push('autoRenewPeriod');
    if (tx.expirationTime !== null && tx.expirationTime !== undefined) changed.push('expirationTime');
    if (tx.accountMemo !== null && tx.accountMemo !== undefined) changed.push('accountMemo');
    if (tx.maxAutomaticTokenAssociations !== null && tx.maxAutomaticTokenAssociations !== undefined) changed.push('maxAutomaticTokenAssociations');
    if ((tx.hooksToCreate?.length ?? 0) > 0 || (tx.hooksToDelete?.length ?? 0) > 0) changed.push('hooks');
    if (changed.length) reasons.push(`ACCOUNT_UPDATE: only staking may change, not ${changed.join(', ')}`);
    return [...new Set(reasons)];
  }

  // (class names are minified in the SDK build, so the type is not named here)
  return [
    'UNSUPPORTED_TRANSACTION: only SaucerSwap / MasterChef contract calls (ContractExecuteTransaction), bounded HTS allowances (AccountAllowanceApproveTransaction), hot-account token associations (TokenAssociateTransaction) and staking updates (AccountUpdateTransaction) are allowed',
  ];
}

// ---------------------------------------------------------------------------------------------
// Policy (pre-submission)
// ---------------------------------------------------------------------------------------------

export interface PolicyBlock {
  method: string;
  stage: 'pre' | 'postCore';
  reasons: string[];
  at: number;
}

export interface LiquidityOsPolicyOptions extends InspectConfig {
  /** Emergency pause (e.g. fetch_state 'paused' = '1'); true blocks every write tool. */
  isPaused?: () => boolean;
  relevantTools?: string[];
  /** Called on every block (never allowed to break the block). */
  onBlock?: (b: PolicyBlock) => void;
}

export class LiquidityOsPolicy extends AbstractPolicy {
  name = 'LiquidityOsPolicy';
  description = 'LiquidityOS src/policy re-check of the built transaction (allowlist, never 0.0.15057, minOut > 0, slippage cap, recipients, bounded allowances, pause)';
  relevantTools: string[];
  /** Every block, in order (bounded to the last 200). */
  readonly blocks: PolicyBlock[] = [];
  private readonly byParams = new WeakMap<object, PolicyBlock>();

  constructor(private readonly opts: LiquidityOsPolicyOptions) {
    super();
    this.relevantTools = opts.relevantTools ?? [...WRITE_TOOL_METHODS];
  }

  /** The block recorded for a call, by the identity of the params object passed to `tool.execute`. */
  blockFor(rawParams: unknown): PolicyBlock | undefined {
    return rawParams && typeof rawParams === 'object' ? this.byParams.get(rawParams) : undefined;
  }

  private block(method: string, stage: PolicyBlock['stage'], reasons: string[], rawParams: unknown): true {
    const b: PolicyBlock = { method, stage, reasons, at: Date.now() };
    this.blocks.push(b);
    if (this.blocks.length > 200) this.blocks.splice(0, this.blocks.length - 200);
    if (rawParams && typeof rawParams === 'object') this.byParams.set(rawParams, b);
    try {
      this.opts.onBlock?.(b);
    } catch {
      /* observers never change the decision */
    }
    return true;
  }

  protected override shouldBlockPreToolExecution(p: PreToolExecutionParams, method: string): boolean {
    if (p.toolType === 'query') return false; // read-only tools are never blocked (relevantTools may be '*')
    let paused: boolean;
    try {
      paused = this.opts.isPaused?.() === true;
    } catch {
      paused = true; // cannot read the pause flag: fail closed
    }
    return paused ? this.block(method, 'pre', ['PAUSED: emergency pause is active'], p.rawParams) : false;
  }

  protected override shouldBlockPostCoreAction(p: PostCoreActionParams, method: string): boolean {
    if (p.toolType === 'query') return false; // a query tool builds no transaction; anything else is inspected (fail closed)
    let reasons: string[];
    try {
      reasons = inspectTransaction(p.coreActionResult, p.normalisedParams as Partial<NormalisedWrite> | undefined, this.opts);
    } catch (e) {
      reasons = [`INSPECTION_ERROR: ${e instanceof Error ? e.message : String(e)}`];
    }
    return reasons.length ? this.block(method, 'postCore', reasons, p.rawParams) : false;
  }
}

// ---------------------------------------------------------------------------------------------
// Recorder (post-submission; never throws)
// ---------------------------------------------------------------------------------------------

export interface ActionRecord {
  method: string;
  actionId?: string;
  txId?: string;
  status: string;
  errorCode?: string;
  /** 'annotated' (Executor row updated) | 'inserted' (no Executor row) | 'memory' (no DB). */
  how: 'annotated' | 'inserted' | 'memory';
  at: number;
}

const s = (x: unknown): string | undefined => (typeof x === 'string' && x ? x : undefined);

export class ActionRecorderHook extends AbstractHook {
  name = 'LiquidityOsActionRecorder';
  description = 'Records each submitted LiquidityOS tool call (tx id, result) into the actions table; never throws';
  relevantTools: string[];
  readonly records: ActionRecord[] = [];
  /** Errors swallowed by the hook (diagnostics only). */
  readonly errors: string[] = [];

  constructor(
    private readonly db?: DB,
    relevantTools: string[] = [...WRITE_TOOL_METHODS],
  ) {
    super();
    this.relevantTools = relevantTools;
  }

  override async postToolExecutionHook(p: PostSecondaryActionParams, method: string): Promise<void> {
    try {
      if (!this.appliesToMethod(method)) return;
      const result = p.toolResult as { raw?: Record<string, unknown> } | undefined;
      const raw = result && typeof result.raw === 'object' && result.raw !== null ? result.raw : undefined;
      if (!raw) return; // RETURN_BYTES (dry run) or a non-envelope result: nothing was submitted
      const actionId = s(raw.actionId);
      const txId = s(raw.transactionId);
      if (!actionId && !txId) return;
      const status = s(raw.status) ?? 'UNKNOWN';
      const errorCode = s(raw.errorCode);
      const rec: ActionRecord = { method, status, how: 'memory', at: Date.now() };
      if (actionId) rec.actionId = actionId;
      if (txId) rec.txId = txId;
      if (errorCode) rec.errorCode = errorCode;
      if (this.db) rec.how = this.write(method, rec, p.normalisedParams as Partial<NormalisedWrite> | undefined);
      this.records.push(rec);
      if (this.records.length > 500) this.records.splice(0, this.records.length - 500);
    } catch (e) {
      try {
        this.errors.push(e instanceof Error ? e.message : String(e));
      } catch {
        /* never throw */
      }
    }
  }

  private write(method: string, rec: ActionRecord, n: Partial<NormalisedWrite> | undefined): ActionRecord['how'] {
    const db = this.db!;
    const agentKit = { plugin: PLUGIN_NAME, tool: method, toolStatus: rec.status, ...(rec.errorCode ? { errorCode: rec.errorCode } : {}), ...(rec.txId ? { toolTransactionId: rec.txId } : {}), recordedAt: rec.at };
    if (rec.actionId) {
      const row = db.prepare('SELECT result_json FROM actions WHERE id = ?').get(rec.actionId) as { result_json: string | null } | undefined;
      if (row) {
        let base: Record<string, unknown> = {};
        try {
          const parsed: unknown = row.result_json ? JSON.parse(row.result_json) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
        } catch {
          /* keep {} */
        }
        db.prepare('UPDATE actions SET tx_id = COALESCE(tx_id, ?), result_json = ?, updated_at = ? WHERE id = ?').run(rec.txId ?? null, JSON.stringify({ ...base, agentKit }), Date.now(), rec.actionId);
        return 'annotated';
      }
    }
    // Submitted by a strategy that does not persist intent: record it so reconciliation sees it.
    const status = rec.status === 'SUCCESS' ? 'confirmed' : rec.errorCode && rec.errorCode !== 'OUTCOME_UNKNOWN' ? 'failed' : 'unknown';
    const now = Date.now();
    db.prepare(
      `INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, status, result_json, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rec.actionId ?? randomUUID(),
      now,
      now,
      n?.decisionId ?? null,
      n?.kind ?? method,
      n?.venue ?? 'agentkit',
      JSON.stringify(n?.intent ?? {}),
      rec.txId ?? null,
      status,
      JSON.stringify({ agentKit }),
      status === 'failed' ? rec.errorCode ?? null : null,
    );
    return 'inserted';
  }
}
