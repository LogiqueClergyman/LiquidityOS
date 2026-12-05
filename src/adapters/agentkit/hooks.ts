/**
 * LiquidityOS hooks and policies for the `liquidityos-saucerswap` Agent Kit plugin (./plugin.ts).
 *
 *   LiquidityOsPolicy (AbstractPolicy, PRE-submission)
 *     pre      — emergency pause (fetch_state 'paused') blocks every write tool.
 *     postCore — re-checks the BUILT transaction against src/policy, independently of what the tool claims:
 *                decodes the calldata (multicall inner calls included) and runs `actionChecks` on what the bytes
 *                prove — contract allowlist and never 0.0.15057, minOut > 0 on swaps / decreases (from the decoded
 *                amounts), the tool's declared slippage ≤ maxSlippageBps — plus recipients (hot account or the
 *                called contract itself), known selectors only, gas ≤ 15M, and for allowances: allowlisted spender,
 *                never WHBAR, bounded amount, no approve-for-all, no HBAR allowance. Anything else fails closed.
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
import { AccountAllowanceApproveTransaction, ContractExecuteTransaction } from '@hiero-ledger/sdk';
import { randomUUID } from 'node:crypto';
import { dataSlice, getAddress, hexlify, type Interface, type Result } from 'ethers';
import { FORBIDDEN_CONTRACTS, type PolicyConfig } from '../../policy/config.ts';
import { normalizeContractId } from '../../policy/gate.ts';
import type { DB } from '../../store/db.ts';
import { longZero, npmIface, routerV1Iface, routerV2Iface, TESTNET_SAUCER, type SaucerAddresses } from '../../venues/saucerswap-calls.ts';
import { isForbidden, PLUGIN_NAME, ruleReasons, WRITE_TOOL_METHODS, type NormalisedWrite } from './plugin.ts';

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
    default:
      return { recipients: [], tokens: [], minOutOk: null };
  }
}

export interface InspectConfig {
  policy: PolicyConfig;
  /** Hot account EVM address: the only external recipient allowed. */
  hotEvm: string;
  /** Hot account id: the only allowance owner allowed (optional). */
  hotId?: string;
  addresses?: SaucerAddresses;
  maxGas?: number;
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
      for (const c of d.calls) {
        const f = callFacts(c);
        if (f.minOutOk === false) minOutsPositive = false;
        for (const r of f.recipients) if (r !== hot && r !== self) reasons.push(`RECIPIENT: ${c.fn} pays ${r}, not the hot account`);
        for (const t of [...f.tokens, ...f.recipients]) if (forbiddenEvm.has(t)) reasons.push(`FORBIDDEN_CONTRACT: ${c.fn} references the WHBAR contract 0.0.15057`);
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

  // (class names are minified in the SDK build, so the type is not named here)
  return ['UNSUPPORTED_TRANSACTION: only SaucerSwap contract calls (ContractExecuteTransaction) and bounded HTS allowances (AccountAllowanceApproveTransaction) are allowed'];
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
