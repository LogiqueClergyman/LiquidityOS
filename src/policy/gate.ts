/**
 * Policy gate (PRD §6, layer 1): deterministic, off-chain, pure functions.
 *
 *   preDecisionChecks  — may the agent take ANY new action this cycle? (data freshness, oracle,
 *                        pause, cooldown, gas reserve). Failing it means HOLD; the receipt still
 *                        records the rejection.
 *   actionChecks       — may THIS concrete action be executed? (notional caps, contract
 *                        allowlist, minimum outputs, slippage) and does it need a co-signed
 *                        treasury top-up first?
 *   turnoverToday      — today's turnover from the DB (optional) or a caller-supplied number.
 *
 * Units: times are unix SECONDS, USD in book terms, HBAR whole units, slippage/divergence in bps.
 * Reasons are "CODE: detail"; `formatPolicy` turns results into the receipt's "PASS" /
 * "REJECT:<codes>" string (codes only, to keep the HCS receipt small).
 */
import { TESTNET } from '../config/constants.ts';
import type { DB } from '../store/db.ts';
import { FORBIDDEN_CONTRACTS, type PolicyConfig } from './config.ts';

export type GateFlag =
  | 'PAUSED'
  | 'STALE_DATA'
  | 'ORACLE_UNAVAILABLE'
  | 'ORACLE_STALE'
  | 'ORACLE_DIVERGENCE'
  | 'COOLDOWN'
  | 'LOW_GAS'
  | 'INVALID_INPUT';

export interface PreDecisionInput {
  /** Current time, unix seconds. */
  now: number;
  /** Market snapshot time, unix seconds. */
  snapshotTs: number;
  /** now − mirror latest block end, seconds. */
  mirrorLagSec: number;
  /** Chainlink HBAR/USD (updatedAt in unix seconds); undefined when unavailable. */
  oracle: { priceUsd: number; updatedAt: number } | undefined;
  /** Signal pool price S (USD per HBAR). */
  poolS: number;
  paused: boolean;
  /** Time of the last executed action, unix seconds; undefined/null if none. */
  lastActionTs?: number | null | undefined;
  /** Current HBAR balance of the hot account. */
  hotHbar: number;
}

export interface PreDecisionResult {
  pass: boolean;
  reasons: string[];
  flags: GateFlag[];
  /** Measured values (for the UI / receipt context). */
  metrics: { snapshotAgeSec: number; mirrorLagSec: number; oracleAgeSec?: number; oracleDivergenceBps?: number; cooldownRemainingSec: number };
}

export interface ActionCheckInput {
  /** Notional moved by this action (book USD). */
  notionalUsd: number;
  /** Turnover already done today (book USD), e.g. from `turnoverToday`. */
  turnoverTodayUsd: number;
  /** Every contract the action calls or approves as a spender ("0.0.x" or an EVM address). */
  contractIds: readonly string[];
  /** True when every swap / liquidity decrease in the action has a minimum output > 0. */
  minOutsPositive: boolean;
  /** Slippage tolerance used to derive the minimum outputs, bps. */
  slippageBps: number;
  /** HBAR the action needs available in the hot account (amounts deployed + fees). */
  needsHbar: number;
  /** Current hot HBAR balance. When given, the top-up check uses the actual shortfall. */
  hotHbar?: number | undefined;
}

export interface ActionCheckResult {
  pass: boolean;
  reasons: string[];
  /** The action needs a co-signed scheduled treasury → hot transfer before it can run. */
  requiresTopUp: boolean;
  /** Suggested top-up amount in HBAR (0 when not required or not computable). */
  topUpHbar: number;
}

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const r2 = (x: number): string => (Math.round(x * 100) / 100).toString();

/** Tolerated clock skew for timestamps "from the future". */
const FUTURE_SKEW_SEC = 30;

// ---------------------------------------------------------------------------------------------
// Pre-decision checks
// ---------------------------------------------------------------------------------------------

export function preDecisionChecks(input: PreDecisionInput, cfg: PolicyConfig): PreDecisionResult {
  const reasons: string[] = [];
  const flags = new Set<GateFlag>();
  const fail = (flag: GateFlag, reason: string): void => {
    flags.add(flag);
    reasons.push(reason);
  };

  const { now, snapshotTs, mirrorLagSec, oracle, poolS, paused, hotHbar } = input;
  const lastActionTs = input.lastActionTs ?? undefined;
  const snapshotAgeSec = fin(now) && fin(snapshotTs) ? now - snapshotTs : Number.NaN;
  const metrics: PreDecisionResult['metrics'] = { snapshotAgeSec, mirrorLagSec, cooldownRemainingSec: 0 };

  if (!fin(now)) fail('INVALID_INPUT', 'INVALID_INPUT: now is not a finite number');

  if (paused) fail('PAUSED', 'PAUSED: emergency pause is active');

  // Data freshness.
  if (!fin(snapshotTs) || !fin(snapshotAgeSec)) fail('STALE_DATA', 'SNAPSHOT_STALE: snapshot timestamp missing or invalid');
  else if (snapshotAgeSec > cfg.maxSnapshotAgeSec) fail('STALE_DATA', `SNAPSHOT_STALE: age ${Math.round(snapshotAgeSec)}s > ${cfg.maxSnapshotAgeSec}s`);
  else if (snapshotAgeSec < -FUTURE_SKEW_SEC) fail('STALE_DATA', `SNAPSHOT_FUTURE: snapshot is ${Math.round(-snapshotAgeSec)}s in the future`);

  if (!fin(mirrorLagSec)) fail('STALE_DATA', 'MIRROR_LAG: mirror lag unknown');
  else if (mirrorLagSec > cfg.maxMirrorLagSec) fail('STALE_DATA', `MIRROR_LAG: ${r2(mirrorLagSec)}s > ${cfg.maxMirrorLagSec}s`);

  // Price sanity and oracle.
  const priceOk = fin(poolS) && poolS > 0;
  if (!priceOk) fail('INVALID_INPUT', 'INVALID_PRICE: pool price is missing or not positive');
  if (!oracle) {
    fail('ORACLE_UNAVAILABLE', 'ORACLE_UNAVAILABLE: no oracle price');
  } else if (!fin(oracle.priceUsd) || oracle.priceUsd <= 0 || !fin(oracle.updatedAt)) {
    fail('ORACLE_UNAVAILABLE', 'ORACLE_UNAVAILABLE: oracle price or timestamp invalid');
  } else {
    const ageSec = fin(now) ? now - oracle.updatedAt : Number.NaN;
    metrics.oracleAgeSec = ageSec;
    if (!fin(ageSec) || ageSec > cfg.maxOracleAgeSec) fail('ORACLE_STALE', `ORACLE_STALE: age ${fin(ageSec) ? Math.round(ageSec) : '?'}s > ${cfg.maxOracleAgeSec}s`);
    else if (ageSec < -FUTURE_SKEW_SEC) fail('ORACLE_STALE', `ORACLE_FUTURE: oracle round is ${Math.round(-ageSec)}s in the future`);
    if (priceOk) {
      const divBps = (Math.abs(poolS - oracle.priceUsd) / oracle.priceUsd) * 10_000;
      metrics.oracleDivergenceBps = divBps;
      if (divBps > cfg.maxOracleDivergenceBps) {
        fail('ORACLE_DIVERGENCE', `ORACLE_DIVERGENCE: ${r2(divBps)} bps > ${cfg.maxOracleDivergenceBps} bps (pool ${poolS}, oracle ${oracle.priceUsd})`);
      }
    }
  }

  // Cooldown.
  if (lastActionTs !== undefined) {
    if (!fin(lastActionTs)) fail('INVALID_INPUT', 'INVALID_INPUT: lastActionTs is not a finite number');
    else if (fin(now)) {
      const remaining = cfg.cooldownSec - (now - lastActionTs);
      if (remaining > 0) {
        metrics.cooldownRemainingSec = remaining;
        fail('COOLDOWN', `COOLDOWN: ${Math.ceil(remaining)}s of ${cfg.cooldownSec}s remaining`);
      }
    }
  }

  // Gas reserve.
  if (!fin(hotHbar)) fail('LOW_GAS', 'LOW_GAS: hot HBAR balance unknown');
  else if (hotHbar < cfg.minHotHbarReserve) fail('LOW_GAS', `LOW_GAS: hot ${r2(hotHbar)} HBAR < reserve ${cfg.minHotHbarReserve} HBAR`);

  return { pass: reasons.length === 0, reasons, flags: [...flags], metrics };
}

/** Boolean view of a pre-decision result for the LLM payload (`policyFlags`). */
export function policyFlagsRecord(pre: PreDecisionResult): Record<string, boolean> {
  const has = (f: GateFlag): boolean => pre.flags.includes(f);
  return {
    paused: has('PAUSED'),
    staleData: has('STALE_DATA'),
    oracleUnavailable: has('ORACLE_UNAVAILABLE') || has('ORACLE_STALE'),
    oracleDivergence: has('ORACLE_DIVERGENCE'),
    cooldownActive: has('COOLDOWN'),
    lowGas: has('LOW_GAS'),
    newActionsAllowed: pre.pass,
  };
}

// ---------------------------------------------------------------------------------------------
// Action checks
// ---------------------------------------------------------------------------------------------

const EVM_ALIASES: ReadonlyMap<string, string> = new Map([
  [TESTNET.saucer.v2.pool.evm.toLowerCase(), TESTNET.saucer.v2.pool.id],
  [TESTNET.saucer.v1.pair.evm.toLowerCase(), TESTNET.saucer.v1.pair.id],
]);

/**
 * Normalize a contract reference to "shard.realm.num" when possible:
 * entity ids pass through; long-zero EVM addresses are decoded; known CREATE2 pool addresses are
 * mapped; anything else is returned lower-cased (and will not match the allowlist).
 */
export function normalizeContractId(ref: string): string {
  const s = ref.trim();
  if (/^\d+\.\d+\.\d+$/.test(s)) return s;
  const m = /^(?:0x)?([0-9a-fA-F]{40})$/.exec(s);
  if (m?.[1]) {
    const hex = m[1].toLowerCase();
    const alias = EVM_ALIASES.get(`0x${hex}`);
    if (alias) return alias;
    // Long-zero form: shard (4 bytes) | realm (8 bytes) | num (8 bytes).
    const shard = BigInt(`0x${hex.slice(0, 8)}`);
    const realm = BigInt(`0x${hex.slice(8, 24)}`);
    const num = BigInt(`0x${hex.slice(24)}`);
    if (shard === 0n && realm === 0n) return `0.0.${num}`;
    return `0x${hex}`;
  }
  return s.toLowerCase();
}

/**
 * Top-up rule: with the hot balance known, a top-up is required when the action would leave less
 * than the gas reserve (shortfall = needs + reserve − hot); without it, when the action needs more
 * than the hot cap. Either way it does NOT fail the gate: the executor must first obtain the
 * owner's co-signature on a scheduled treasury → hot transfer.
 */
export function actionChecks(input: ActionCheckInput, cfg: PolicyConfig): ActionCheckResult {
  const reasons: string[] = [];
  const { notionalUsd, turnoverTodayUsd, contractIds, minOutsPositive, slippageBps, needsHbar } = input;

  if (!fin(notionalUsd) || notionalUsd < 0) reasons.push('INVALID_INPUT: notionalUsd must be a finite number >= 0');
  else if (notionalUsd > cfg.perActionMaxUsd) reasons.push(`PER_ACTION_CAP: ${r2(notionalUsd)} USD > ${cfg.perActionMaxUsd} USD`);

  if (!fin(turnoverTodayUsd) || turnoverTodayUsd < 0) reasons.push('INVALID_INPUT: turnoverTodayUsd must be a finite number >= 0');
  else if (fin(notionalUsd) && turnoverTodayUsd + notionalUsd > cfg.dailyTurnoverMaxUsd) {
    reasons.push(`DAILY_TURNOVER_CAP: ${r2(turnoverTodayUsd)} + ${r2(notionalUsd)} USD > ${cfg.dailyTurnoverMaxUsd} USD`);
  }

  const allow = new Set(cfg.allowlistContracts.map(normalizeContractId));
  const forbidden = new Set(FORBIDDEN_CONTRACTS.map(normalizeContractId));
  for (const raw of contractIds) {
    const id = normalizeContractId(raw);
    if (forbidden.has(id)) reasons.push(`FORBIDDEN_CONTRACT: ${id} (WHBAR contract) may never be called or approved`);
    else if (!allow.has(id)) reasons.push(`NOT_ALLOWLISTED: ${id}`);
  }

  if (minOutsPositive !== true) reasons.push('MIN_OUT_ZERO: every swap and liquidity decrease needs a minimum output > 0');

  if (!fin(slippageBps) || slippageBps < 0) reasons.push('INVALID_INPUT: slippageBps must be a finite number >= 0');
  else if (slippageBps > cfg.maxSlippageBps) reasons.push(`SLIPPAGE: ${slippageBps} bps > ${cfg.maxSlippageBps} bps`);

  let requiresTopUp = false;
  let topUpHbar = 0;
  if (!fin(needsHbar) || needsHbar < 0) {
    reasons.push('INVALID_INPUT: needsHbar must be a finite number >= 0');
  } else if (input.hotHbar !== undefined && fin(input.hotHbar)) {
    const shortfall = needsHbar + cfg.minHotHbarReserve - input.hotHbar;
    if (shortfall > 0) {
      requiresTopUp = true;
      topUpHbar = Math.ceil(shortfall * 100) / 100;
    }
  } else if (needsHbar > cfg.hotCapHbar) {
    requiresTopUp = true;
    topUpHbar = Math.ceil((needsHbar - cfg.hotCapHbar + cfg.minHotHbarReserve) * 100) / 100;
  }

  return { pass: reasons.length === 0, reasons, requiresTopUp, topUpHbar };
}

// ---------------------------------------------------------------------------------------------
// Receipt policy string
// ---------------------------------------------------------------------------------------------

/** "PASS" when every result passes, otherwise "REJECT:<CODE,CODE,…>" (unique codes, in order). */
export function formatPolicy(...results: Array<{ pass: boolean; reasons: readonly string[] } | undefined>): string {
  const codes: string[] = [];
  let pass = true;
  for (const r of results) {
    if (!r) continue;
    if (!r.pass) pass = false;
    for (const reason of r.reasons) {
      const code = (reason.split(':')[0] ?? reason).trim();
      if (code && !codes.includes(code)) codes.push(code);
    }
  }
  if (pass) return 'PASS';
  return `REJECT:${codes.length ? codes.join(',') : 'UNSPECIFIED'}`;
}

// ---------------------------------------------------------------------------------------------
// Turnover
// ---------------------------------------------------------------------------------------------

/** Start of the UTC day containing `nowSec` (unix seconds). */
export function utcDayStart(nowSec: number): number {
  return Math.floor(nowSec / 86_400) * 86_400;
}

const EXCLUDED_STATUSES = ['failed', 'rejected', 'cancelled'];

function tableColumns(db: DB, table: string): string[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return [];
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

/** Time column → seconds; tolerate ms columns (values above 1e12 are treated as milliseconds). */
const secondsExpr = (col: string): string => `(CASE WHEN ${col} > 1000000000000 THEN ${col} / 1000.0 ELSE ${col} END)`;

/**
 * Turnover (book USD) since `dayStartTs` (unix seconds).
 *  - a number is returned as is (caller already knows the figure);
 *  - undefined → 0;
 *  - a DB: sums `book_actions.notional_usd` when that table exists, otherwise
 *    `json_extract(actions.params_json, '$.notionalUsd')`; rows whose status is failed / rejected /
 *    cancelled are excluded (everything else, including unknown outcomes, counts — conservative).
 */
export function turnoverToday(source: DB | number | undefined, dayStartTs: number): number {
  if (source === undefined) return 0;
  if (typeof source === 'number') return source;
  const db = source;
  const excluded = EXCLUDED_STATUSES.map((s) => `'${s}'`).join(', ');

  const bookCols = tableColumns(db, 'book_actions');
  const notionalCol = ['notional_usd', 'notionalUsd', 'notional'].find((c) => bookCols.includes(c));
  const bookTimeCol = ['ts', 'created_at', 'timestamp'].find((c) => bookCols.includes(c));
  if (notionalCol && bookTimeCol) {
    const statusClause = bookCols.includes('status') ? ` AND (status IS NULL OR status NOT IN (${excluded}))` : '';
    const row = db
      .prepare(`SELECT COALESCE(SUM(ABS(${notionalCol})), 0) AS total FROM book_actions WHERE ${secondsExpr(bookTimeCol)} >= ?${statusClause}`)
      .get(dayStartTs) as { total: number };
    return Number(row.total) || 0;
  }

  const actionCols = tableColumns(db, 'actions');
  if (actionCols.includes('params_json') && actionCols.includes('created_at')) {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(ABS(CAST(json_extract(params_json, '$.notionalUsd') AS REAL))), 0) AS total
         FROM actions
         WHERE ${secondsExpr('created_at')} >= ? AND status NOT IN (${excluded})
           AND json_valid(params_json) AND json_extract(params_json, '$.notionalUsd') IS NOT NULL`,
      )
      .get(dayStartTs) as { total: number };
    return Number(row.total) || 0;
  }
  return 0;
}
