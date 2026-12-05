/**
 * The shared agent loop (PRD §3 "Flow"): ONE loop drives both the live worker and the 90-day replay —
 * "the replay is the agent's loop run on history, not a second system". Everything that differs between
 * the two is behind the `DataSource` (live mirror/REST vs SQLite history with a replay clock) and the
 * optional `LoopHooks` (real oracle/balance gate inputs, testnet mirror execution, HCS publishing).
 *
 * Cadence (`stepTo(t)`, called every `checkSec` by the worker or the replay driver):
 *   - scheduled cycle every `cycleSec` on a fixed grid anchored at the first cycle;
 *   - between cycles, a cheap check (price → in range?, hook anomalies) may start an EARLY cycle when the
 *     book just left its range or a new anomaly appeared, once the cooldown has passed;
 *   - every call grades the cycles whose horizon has matured (t ≥ cycle.ts + gradeHorizonSec).
 *
 * One cycle at t:
 *   advance the ledger to t (fees from real swaps in [lastTs, t)) → market(t) (data failure → anomaly
 *   cycle: HOLD, no engine run) → snapshot = {engineVersion, t, book, market, params, costs, hbarUsd},
 *   snapshotHash = hashObject(snapshot), seed = sha256(ENGINE_VERSION|snapshotHash) → evaluate → pre-decision
 *   policy gate (hook in live; synthetic in replay: only the cooldown can fail) → triggers → decide() with
 *   the configured provider (stub = engine-only) only when triggered, else the engine HOLD stands →
 *   EXECUTE + gate passes → hooks.execute (live testnet mirror; the book switches only on 'executed') or
 *   direct application (replay) → mark → persist cycles + book_marks → receipt (hook) → receipt_seq.
 *
 * Persisted JSON shapes (see `CyclePolicyJson`, `CycleRailJson`, `CompactSnapshot`, `GradeJson`):
 *   snapshot_json   full snapshot (hashObject(JSON.parse(snapshot_json)) === snapshot_hash) when
 *                   storeFullSnapshot, else a compact reference (book, params, costs, market summary and
 *                   marketHash; replay can rebuild the market from history). snapshot_hash is ALWAYS the
 *                   hash of the full snapshot.
 *   evaluation_json the engine Evaluation (incl. target states: grading re-values them).
 *   decision_json   LoopDecisionRecord (DecisionRecord + trigger) + `receipt` (the built receipt).
 *   policy_json     { policy, pass, inputs, pre, action?, blockedExecute, blockedBy?, anomalies }.
 *   rail_json       null unless hooks.execute ran: { status, mode: 'mirror', txs: [{txId}], reasons, policy, rail }.
 *   book_marks.state_json  the LedgerState after the cycle (book, unmanaged, holdTokens, …).
 *   grades.json     DecisionGrade (`perCandidate` realized relative PnL) + horizonSec + realized path summary.
 *
 * Replay determinism: no wall clock in persisted fields except runs.created_at; stub latencies are
 * zeroed; graded_at is the loop time t.
 *
 * EARNING MODE (`LoopOptions.earning`, research/12; helpers in ./loop-earn.ts): the run uses the earning path for
 * its whole life — a PortfolioLedger (D1 start identical to the base book) accrued via earning.source.realizedBetween,
 * snapshot { engineVersion: 'earn-1.0.0', t, pot, market: PortfolioMarket, params, costs, hbarUsd } (compact in
 * replay: the market replaced by { ref, marketHash, summary }), seed = earnSeed(snapshotHash), evaluatePortfolio,
 * the same pre-decision hook (on market.base), the LLM call policy (shouldCallLlm) → decideEarn with a `reevaluate`
 * closure (same pot / market / params / seed + the adjustments) or the engine's HOLD (untriggered, no call), the
 * decision applied to the pot (replay) or through hooks.execute with an EarnExecuteRequest (live), marks with the
 * full PortfolioLedgerState (+ `mark` extras) in book_marks.state_json, receipts with engineVersion 'earn-1.0.0'
 * and grades via gradePortfolioDecision. `LoopOptions.source` is not read by the earning path (pass
 * earning.source.base). `callPolicy` on a BASE run only changes WHEN the decider is called.
 */
import { decide, type DecisionTolerance } from '../agent/decide.ts';
import { decideEarn } from '../agent/decide-earn.ts';
import type { LlmBudget } from '../agent/budget.ts';
import { DEFAULT_CALL_POLICY, mandateDriftOf, potInRange, shouldCallLlm, type CallPolicyConfig } from '../agent/callpolicy.ts';
import type { LlmProvider } from '../agent/llm/types.ts';
import type { RecentDecision } from '../agent/prompt.ts';
import { HOLD_ID as EARN_HOLD_ID } from '../earn/candidates.ts';
import {
  EARN_ENGINE_VERSION,
  type EarnAdjustments,
  type EarnCandidateScore,
  type EarnEvaluation,
  type MandateCheck,
  type PortfolioMarket,
  type PortfolioState,
} from '../earn/contract.ts';
import { earnSeed, evaluatePortfolio } from '../earn/evaluate.ts';
import { earnCalibrationReport, gradePortfolioDecision, type EarnCalibrationReport, type EarnDecisionGrade } from '../earn/grade.ts';
import {
  advancePortfolioLedger,
  applyPortfolioTarget,
  clonePortfolioLedger,
  initPortfolioLedger,
  markPortfolioLedger,
  parsePortfolioLedgerState,
  seedV2StateFromRealized,
  withPortfolioMarket,
  type PortfolioLedgerMark,
  type PortfolioLedgerState,
} from '../earn/ledger.ts';
import { benchmarkHoldings, huBookOf, portfolioFromBook } from '../earn/portfolio.ts';
import { realizedPortfolioOutcome } from '../earn/valuation.ts';
import {
  accrueOptionsFromLedger,
  buildEarnDecisionContext,
  earnMarketSummary,
  earnMarkStateJson,
  markInRange,
  noEvaluationEarnDecision,
  resolveEarning,
  untriggeredEarnDecision,
  type EarnCompactSnapshot,
  type EarnFullSnapshot,
  type EarnGradeJson,
  type EarningOptions,
  type EarnLoopDecisionRecord,
  type ResolvedEarning,
} from './loop-earn.ts';
import {
  advanceLedger,
  applyTarget,
  bookInRange,
  DEFAULT_BOOK_NAV_USD,
  DEFAULT_BOOK_WIDTH_PCT,
  initLedger,
  markLedger,
  parseLedgerState,
  withV1PoolLraw,
  type LedgerMark,
  type LedgerState,
} from '../book/ledger.ts';
import { LookaheadError, STEP_5M, type DataSource } from '../data/source.ts';
import type { BookState, CandidateScore, CostModel, EngineParams, Evaluation, MarketInputs } from '../engine/contract.ts';
import { DEFAULT_COSTS } from '../engine/costs.ts';
import { ENGINE_VERSION, evaluate } from '../engine/evaluate.ts';
import { calibrationReport, gradeDecision, type DecisionGrade } from '../grading/grade.ts';
import { buildReceipt, type Receipt, type ReceiptFields } from '../ledger/receipts.ts';
import type { ReceiptV2Fields } from '../ledger/receipts-v2.ts';
import { AGENT_ENGINE_VERSION } from '../agentic/contract.ts';
import { AgentModeRunner, type AgentCycleExtras, type AgentExecuteRequest, type AgentReportExtras } from './loop-agent.ts';
import { hashObject, sha256Hex } from '../lib/hash.ts';
import type { PolicyConfig } from '../policy/config.ts';
import { formatPolicy, type PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';
import {
  anomaliesFrom,
  buildDecisionContext,
  dataFailurePreDecision,
  DEFAULT_TRIGGERS,
  earlyCycleReason,
  evaluateTriggers,
  holdTokensAt,
  noEvaluationDecision,
  pickRecentDecisions,
  replayPreDecision,
  untriggeredDecision,
  volume24hUsd,
  type LoopDecisionRecord,
  type TriggerConfig,
  type TriggerReason,
  type TriggerResult,
} from './context.ts';

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

export type LoopMode = 'live' | 'replay-tune' | 'replay-test' | 'replay-baseline' | 'replay-prompt';

export interface PreDecisionArgs {
  t: number;
  market: MarketInputs;
  /** Time of the last executed switch (cooldown), null if none. */
  lastActionTs: number | null;
  policy: PolicyConfig;
}

export interface CheckResult {
  /** Pool-9 price (USD per HBAR) at the check. */
  S: number;
  /** Anomaly flags seen by the check (e.g. ORACLE_DIVERGENCE from a live oracle read). */
  anomalies?: string[];
}

export interface ExecuteRequest {
  cycleId: string;
  seq: number;
  t: number;
  S: number;
  evaluation: Evaluation;
  chosen: CandidateScore;
  /** The book before the action and the engine target after it (costs deducted). */
  book: BookState;
  target: BookState;
}

/**
 * hooks.execute payload of an EARNING cycle (the base payload `ExecuteRequest` is unchanged). The pot switches
 * to `target` only on 'executed'. S = USD per HBAR, R = HBAR per SAUCE (mainnet, decision time).
 */
export interface EarnExecuteRequest {
  mode: 'earning';
  cycleId: string;
  seq: number;
  t: number;
  /** The evaluation the decision was validated on (the adjusted one when the decision step adjusted). */
  evaluation: EarnEvaluation;
  chosen: EarnCandidateScore;
  /** The pot before the action and the engine target after it (costs deducted). */
  pot: PortfolioState;
  target: PortfolioState;
  S: number;
  R: number;
}

export const isEarnExecuteRequest = (x: ExecuteRequest | EarnExecuteRequest): x is EarnExecuteRequest => (x as { mode?: unknown }).mode === 'earning';

export interface ExecuteResult {
  status: 'executed' | 'rejected' | 'needs-cosign' | 'failed';
  txIds: string[];
  /** Executor-side gate verdict (formatPolicy string), e.g. "REJECT:PER_ACTION_CAP". */
  policy?: string;
  /** Executor-side reasons ("CODE: detail"). */
  reasons?: string[];
  /** Free-form testnet execution summary (stored in rail_json.rail). */
  rail?: unknown;
}

export interface LoopHooks {
  /** Live: real snapshot age / mirror lag / oracle / pause / gas inputs. Default (replay): synthetic. */
  preDecision?(a: PreDecisionArgs): Promise<PreDecisionResult>;
  /** Cheap intra-cycle check. Default: source.priceAt(t), no anomalies. */
  check?(t: number, a: { book: BookState }): Promise<CheckResult>;
  /**
   * Live: mirror the decision on the testnet rail. The book switches ONLY on 'executed'. Default: paper only.
   * Earning runs pass an `EarnExecuteRequest` (mode 'earning'); base runs the unchanged `ExecuteRequest`; agent-mode
   * runs (earning.decider) an `AgentExecuteRequest` (mode 'agent'; `requiresCosign` → the owner co-sign path).
   */
  execute?(x: ExecuteRequest | EarnExecuteRequest | AgentExecuteRequest): Promise<ExecuteResult>;
  /** Live: publish the HCS receipt. Returns its sequence number when known. */
  publishReceipt?(fields: ReceiptFields, cycleId: string): Promise<{ sequence?: number; txId?: string } | null>;
  /**
   * Live, agent-mode runs (earning.decider): publish a v2 receipt (src/ledger/receipts-v2.ts; one per cycles row —
   * hourly cycles, sessions and rule fires). Absent: the built receipt is only stored in decision_json.receipt.
   */
  publishReceiptV2?(fields: ReceiptV2Fields, cycleId: string): Promise<{ sequence?: number; txId?: string } | null>;
  /** Live: publish a compact grade referencing the decision's receipt. */
  publishGrade?(grade: DecisionGrade, cycle: { id: string; seq: number; ts: number; receiptSeq?: number }): Promise<void>;
  log?(msg: string): void;
}

export interface DeciderOptions {
  provider: LlmProvider;
  budget?: LlmBudget | null;
  fallbackProvider?: LlmProvider | null;
  /** Strip dates, price level and asset names from the prompt (historical replay). */
  anonymize: boolean;
  tolerance?: DecisionTolerance;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface BookStart {
  navUsd: number;
  widthPct: number;
}

export interface LoopOptions {
  db: DB;
  source: DataSource;
  runId: string;
  mode: LoopMode;
  label?: string;
  params: EngineParams;
  costs?: CostModel;
  policy: PolicyConfig;
  decider: DeciderOptions;
  /** Scheduled cycle period (default 3600 = hourly). */
  cycleSec?: number;
  /** Cheap check period between cycles (default 300). */
  checkSec?: number;
  llmTriggers?: Partial<TriggerConfig>;
  /** Store the full snapshot (market series) in snapshot_json. Default: true live, false replay. */
  storeFullSnapshot?: boolean;
  /** Grading horizon (default params.horizonSteps × 300 s). */
  gradeHorizonSec?: number;
  bookStart?: BookStart;
  hooks?: LoopHooks;
  /**
   * Replay clock advanced to t on every stepTo (default: the earning source when earning and it has setNow, else
   * the source itself when it has setNow; null = never).
   */
  clock?: { setNow(t: number): void } | null;
  /**
   * EARNING MODE (research/12): run the earning path for the whole run (one pot across the four pools, the earning
   * engine, decideEarn with adjustments, the LLM call policy). Unset = the base agent, unchanged.
   */
  earning?: EarningOptions;
  /**
   * LLM call policy (src/agent/callpolicy.ts). Earning runs always use it (DEFAULT_CALL_POLICY merged with this).
   * Base runs: set → the decision step is called per `shouldCallLlm` (decisions unchanged, only WHEN the decider
   * is called); unset/null → the legacy `evaluateTriggers` with `llmTriggers`.
   */
  callPolicy?: Partial<CallPolicyConfig> | null;
}

export type { EarningOptions } from './loop-earn.ts';

export interface CycleSummary {
  id: string;
  seq: number;
  ts: number;
  kind: 'scheduled' | 'early';
  earlyReason?: string;
  S: number;
  triggered: boolean;
  triggers: TriggerReason[];
  recommendation: Evaluation['recommendation'] | null;
  engineBestId: string | null;
  decisionSource: LoopDecisionRecord['source'];
  decisionAction: 'HOLD' | 'EXECUTE';
  decisionCandidateId: string;
  chosen: string;
  action: 'HOLD' | 'EXECUTE';
  policy: string;
  blockedBy?: CyclePolicyJson['blockedBy'];
  executionStatus?: ExecuteResult['status'];
  navUsd: number;
  holdNavUsd: number;
  unmanagedNavUsd: number;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number;
  feesUsd: number;
  costsUsd: number;
  inRange: boolean | null;
  anomalies: string[];
  dataError?: string;
  snapshotHash: string;
  receiptSeq?: number;
  /** Grades written by this stepTo call (before the cycle). */
  graded: number;
  /** Wall time of the cycle (not persisted). */
  durationMs: number;
  /** Earning runs only. */
  earning?: EarnCycleExtras;
  /** Agent-mode runs only (earning.decider). */
  agent?: AgentCycleExtras;
}

export interface EarnCycleExtras {
  /** HBAR per SAUCE at the cycle. */
  R: number;
  incentivesUsd: number;
  stakingUsd: number;
  unmanagedFeesUsd: number;
  mandate: MandateCheck;
  positions: PortfolioLedgerMark['positions'];
  /** Normalized adjustments requested by the decision step ({} when none). */
  adjustments: EarnAdjustments;
  /** The evaluation the decision was validated on. */
  decisionBasis: 'original' | 'adjusted';
  incentiveEpoch: number | null;
}

/** policy_json. */
export interface CyclePolicyJson {
  /** Receipt policy string: formatPolicy(pre, action). */
  policy: string;
  pass: boolean;
  /** Where the pre-decision inputs came from. */
  inputs: 'hook' | 'synthetic-replay' | 'data-failure';
  pre: PreDecisionResult;
  /** Executor-side action gate (only when an EXECUTE reached hooks.execute). */
  action?: { pass: boolean; reasons: string[] };
  /** The decision was EXECUTE but the book did not switch. */
  blockedExecute: boolean;
  blockedBy?: 'policy' | 'executor-rejected' | 'needs-cosign' | 'failed' | 'invalid-candidate';
  anomalies: string[];
}

/** rail_json (only when hooks.execute ran). */
export interface CycleRailJson {
  status: ExecuteResult['status'];
  mode: 'mirror';
  txs: Array<{ txId: string }>;
  reasons: string[];
  policy?: string;
  rail?: unknown;
}

/** Full snapshot (what snapshot_hash commits to). */
export interface FullSnapshot {
  engineVersion: string;
  t: number;
  book: BookState;
  market: MarketInputs;
  params: EngineParams;
  costs: CostModel;
  hbarUsd: number;
}

export interface MarketSummary {
  S: number;
  oracleS?: number;
  nReturns5m: number;
  nHourlyReturns: number;
  volume24hUsd: number;
  feeRate: number;
  lpShare: number;
  feeCalibration?: number;
  v1: { poolLraw: number; feeRate: number; lpShare: number; nVolumes: number };
  profile: { kind: 'step'; n: number } | { kind: 'constant'; constantLraw: number };
}

/** snapshot_json when storeFullSnapshot is off. */
export interface CompactSnapshot {
  ref: 'historical' | 'live-summary';
  engineVersion: string;
  t: number;
  book: BookState;
  params: EngineParams;
  costs: CostModel;
  hbarUsd: number;
  /** hashObject(market): rebuild market(t) from history and check it. */
  marketHash: string;
  marketSummary: MarketSummary;
}

/** grades.json. */
export interface GradeJson extends DecisionGrade {
  horizonSec: number;
  path: { S0: number; S_end: number; swaps: number; v1VolumeUsd: number };
}

export interface RunReport {
  runId: string;
  mode: LoopMode;
  cycles: number;
  executed: number;
  triggered: number;
  decisionSteps: { llm: number; stub: number; fallbackHold: number; untriggered: number; noEvaluation: number };
  blockedExecutes: number;
  windowStart: number | null;
  windowEnd: number | null;
  final: Omit<LedgerMark, 'inRange'> | null;
  timeInRange: number | null;
  maxDrawdownUsd: number | null;
  graded: number;
  calibration: ReturnType<typeof calibrationReport> | null;
  /** Earning runs only: the pot's final mark and the component calibration. */
  earning?: {
    engineVersion: typeof EARN_ENGINE_VERSION;
    final: PortfolioLedgerMark | null;
    switches: number;
    calibration: EarnCalibrationReport | null;
  };
  /** Agent-mode runs only (earning.decider): sessions, fires, grades and the pot's final mark. */
  agent?: AgentReportExtras & { final: PortfolioLedgerMark | null; switches: number };
}

/** True when the run was created with earning mode on (runs.params_json.earning.enabled). */
export function isEarningRun(db: DB, runId: string): boolean {
  const r = db.prepare('SELECT params_json FROM runs WHERE id = ?').get(runId) as { params_json: string | null } | undefined;
  if (!r?.params_json) return false;
  try {
    return (JSON.parse(r.params_json) as { earning?: { enabled?: unknown } }).earning?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * Write (or replace) an earning book mark at (S, R, t) — e.g. the final mark of a replay window after
 * advancing the ledger. Same columns as the loop's own marks.
 */
export function writeEarnMark(db: DB, runId: string, ledger: PortfolioLedgerState, S: number, R: number, t: number): PortfolioLedgerMark {
  const m = markPortfolioLedger(ledger, S, R, t);
  const ir = markInRange(m, ledger.book);
  db.prepare(
    `INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, t, S, m.navUsd, m.holdNavUsd, m.unmanagedNavUsd, m.feesUsd, m.costsUsd, ir === null ? null : ir ? 1 : 0, earnMarkStateJson(ledger, m));
  return m;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const DEFAULT_CYCLE_SEC = 3600;
const DEFAULT_CHECK_SEC = 300;
const RECENT_KEEP = 10;

function hasSetNow(x: unknown): x is { setNow(t: number): void } {
  return !!x && typeof (x as { setNow?: unknown }).setNow === 'function';
}

function marketSummary(m: MarketInputs): MarketSummary {
  const p = m.liquidityProfile;
  const out: MarketSummary = {
    S: m.S,
    nReturns5m: m.returns5m.length,
    nHourlyReturns: m.hourlyReturns?.length ?? 0,
    volume24hUsd: volume24hUsd(m),
    feeRate: m.feeRate,
    lpShare: m.lpShare,
    v1: { poolLraw: m.v1.poolLraw, feeRate: m.v1.feeRate, lpShare: m.v1.lpShare, nVolumes: m.v1.volumes5mUsd.length },
    profile: 'constantLraw' in p ? { kind: 'constant', constantLraw: p.constantLraw } : { kind: 'step', n: p.S.length },
  };
  if (m.oracleS !== undefined) out.oracleS = m.oracleS;
  if (m.feeCalibration !== undefined) out.feeCalibration = m.feeCalibration;
  return out;
}

/** Pool fee parameters of a stored snapshot (full or compact). */
function snapshotPoolParams(snap: unknown): { feeRate: number; lpShare: number; v1PoolLraw: number; v1FeeRate: number; v1LpShare: number } | null {
  const s = snap as Partial<FullSnapshot & CompactSnapshot> | null;
  if (!s) return null;
  if (s.market) return { feeRate: s.market.feeRate, lpShare: s.market.lpShare, v1PoolLraw: s.market.v1.poolLraw, v1FeeRate: s.market.v1.feeRate, v1LpShare: s.market.v1.lpShare };
  if (s.marketSummary) {
    const m = s.marketSummary;
    return { feeRate: m.feeRate, lpShare: m.lpShare, v1PoolLraw: m.v1.poolLraw, v1FeeRate: m.v1.feeRate, v1LpShare: m.v1.lpShare };
  }
  return null;
}

const finiteOrNull = (x: number | undefined | null): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** "REJECT:A,B" → ["A: executor", "B: executor"]. */
function reasonsFromPolicyString(p: string | undefined): string[] {
  if (!p || !p.startsWith('REJECT')) return [];
  const codes = p.slice('REJECT:'.length).split(',').map((c) => c.trim()).filter(Boolean);
  return (codes.length ? codes : ['EXECUTOR_REJECTED']).map((c) => `${c}: executor`);
}

interface HookExecution {
  executed: boolean;
  txIds: string[];
  rail: CycleRailJson;
  actionGate: NonNullable<CyclePolicyJson['action']>;
  blockedBy?: CyclePolicyJson['blockedBy'];
  status: ExecuteResult['status'];
}

interface RecentRow {
  ts: number;
  action: string;
  chosen: string;
  decision_action: string | null;
  decision_candidate: string | null;
  policy_label: string | null;
}

/** RecentDecision from persisted columns only (so a resumed loop sees exactly the same history). */
function recentFromRow(r: RecentRow): RecentDecision {
  const action = r.action === 'EXECUTE' ? 'EXECUTE' : 'HOLD';
  const blocked = r.decision_action === 'EXECUTE' && action === 'HOLD';
  const out: RecentDecision = { ts: r.ts, action, candidateId: r.chosen };
  if (blocked) out.note = `EXECUTE ${r.decision_candidate ?? '?'} not applied (${r.policy_label ?? 'blocked'})`;
  return out;
}

// ---------------------------------------------------------------------------------------------
// AgentLoop
// ---------------------------------------------------------------------------------------------

export class AgentLoop {
  readonly runId: string;
  readonly mode: LoopMode;
  readonly cycleSec: number;
  readonly checkSec: number;
  readonly gradeHorizonSec: number;
  readonly triggers: TriggerConfig;
  readonly storeFullSnapshot: boolean;
  readonly bookStart: BookStart;

  private readonly db: DB;
  private readonly source: DataSource;
  private readonly params: EngineParams;
  private readonly costs: CostModel;
  private readonly policy: PolicyConfig;
  private readonly decider: DeciderOptions;
  private readonly hooks: LoopHooks;
  private readonly clock: { setNow(t: number): void } | null;
  /** Earning mode (null = base agent). */
  private readonly earning: ResolvedEarning | null;
  /** LLM call policy (always set for earning runs; null = legacy triggers for base runs). */
  private readonly callPolicy: CallPolicyConfig | null;

  private ledger: LedgerState | null = null;
  /** Earning mode: the pot ledger. */
  private pLedger: PortfolioLedgerState | null = null;
  /** Earning mode: incentive epoch seen at the last decision-step call. */
  private lastCallEpoch: number | null = null;
  /** Earning mode: the pot was drifted (call-policy hysteresis) at the previous cycle (MANDATE_DRIFT fires on onset). */
  private lastCycleDrift: boolean | null = null;
  private lastR: number | null = null;
  private seq = 0;
  private anchorTs: number | null = null;
  private nextCycleTs: number | null = null;
  private lastCycleTs: number | null = null;
  private lastCheckTs: number | null = null;
  private lastStepTs: number | null = null;
  private lastActionTs: number | null = null;
  private lastDecisionStepTs: number | null = null;
  private lastCycleInRange: boolean | null = null;
  private lastCycleAnomalies: string[] = [];
  private lastS: number | null = null;
  private recent: RecentDecision[] = [];
  private lastExecuted: RecentDecision | null = null;
  private readonly gradeFailures = new Set<string>();
  /** Agent mode (earning.decider set): the runner owns the whole cycle path. */
  private readonly agentRunner: AgentModeRunner | null;

  private constructor(opts: LoopOptions) {
    if (opts.mode === 'live' && !opts.hooks?.preDecision) {
      throw new Error('AgentLoop: live mode needs hooks.preDecision (real oracle / mirror lag / pause / gas inputs); refusing to run the gate on synthetic inputs');
    }
    this.db = opts.db;
    this.source = opts.source;
    this.runId = opts.runId;
    this.mode = opts.mode;
    this.params = opts.params;
    this.costs = opts.costs ?? DEFAULT_COSTS;
    this.policy = opts.policy;
    this.decider = opts.decider;
    this.hooks = opts.hooks ?? {};
    this.cycleSec = opts.cycleSec ?? DEFAULT_CYCLE_SEC;
    this.checkSec = opts.checkSec ?? DEFAULT_CHECK_SEC;
    if (!(this.cycleSec > 0) || !(this.checkSec > 0)) throw new Error('AgentLoop: cycleSec and checkSec must be > 0');
    this.gradeHorizonSec = opts.gradeHorizonSec ?? (opts.earning ? opts.earning.params.base.horizonSteps : opts.params.horizonSteps) * STEP_5M;
    this.triggers = { ...DEFAULT_TRIGGERS, ...(opts.llmTriggers ?? {}) };
    this.storeFullSnapshot = opts.storeFullSnapshot ?? opts.mode === 'live';
    this.bookStart = opts.bookStart ?? { navUsd: DEFAULT_BOOK_NAV_USD, widthPct: DEFAULT_BOOK_WIDTH_PCT };
    this.earning = opts.earning ? resolveEarning(opts.earning) : null;
    this.callPolicy = this.earning || opts.callPolicy ? { ...DEFAULT_CALL_POLICY, ...(opts.callPolicy ?? {}) } : null;
    const defaultClock = this.earning && hasSetNow(this.earning.source) ? this.earning.source : hasSetNow(opts.source) ? opts.source : null;
    this.clock = opts.clock === null ? null : (opts.clock ?? defaultClock);
    this.agentRunner =
      this.earning && opts.earning?.decider
        ? new AgentModeRunner({
            db: this.db,
            runId: this.runId,
            mode: this.mode,
            policy: this.policy,
            hooks: this.hooks,
            cycleSec: this.cycleSec,
            checkSec: this.checkSec,
            storeFullSnapshot: this.storeFullSnapshot,
            bookStart: this.bookStart,
            earning: this.earning,
            agent: opts.earning,
          })
        : null;
  }

  /** The run is an agent-mode run (earning.decider set). */
  get agentDecider(): 'engine' | 'agent' | null {
    return this.agentRunner?.decider ?? null;
  }

  /** The run uses the earning path. */
  get isEarning(): boolean {
    return this.earning !== null;
  }

  /** Start a new run (inserts the runs row). */
  static create(opts: LoopOptions): AgentLoop {
    const loop = new AgentLoop(opts);
    const exists = opts.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(opts.runId);
    if (exists) throw new Error(`AgentLoop.create: run ${opts.runId} already exists (use AgentLoop.resume)`);
    opts.db
      .prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, ?, ?, ?, NULL, NULL, ?, 'running', NULL)`)
      .run(opts.runId, opts.mode, opts.label ?? null, Date.now(), JSON.stringify(loop.runParams()));
    return loop;
  }

  /** Continue an existing run: ledger from the last book mark, sequence and loop state from the DB. */
  static resume(db: DB, runId: string, opts: Omit<LoopOptions, 'db' | 'runId' | 'mode'> & { mode?: LoopMode }): AgentLoop {
    const run = db.prepare('SELECT mode, params_json FROM runs WHERE id = ?').get(runId) as { mode: LoopMode; params_json: string } | undefined;
    if (!run) throw new Error(`AgentLoop.resume: run ${runId} not found`);
    if (opts.mode !== undefined && opts.mode !== run.mode) throw new Error(`AgentLoop.resume: run ${runId} is ${run.mode}, not ${opts.mode}`);
    const earningRun = isEarningRun(db, runId);
    if (earningRun && !opts.earning) throw new Error(`AgentLoop.resume: run ${runId} is an EARNING run; pass the earning options (a run is base or earning for its whole life)`);
    if (!earningRun && opts.earning) throw new Error(`AgentLoop.resume: run ${runId} is a BASE run; it cannot be resumed in earning mode`);
    const stored = JSON.parse(run.params_json) as { engine?: unknown; engineVersion?: string; earning?: { params?: unknown; decider?: string } };
    if (earningRun && (stored.earning?.decider ?? null) !== (opts.earning?.decider ?? null)) {
      throw new Error(`AgentLoop.resume: run ${runId} has decider ${stored.earning?.decider ?? 'none'}, not ${opts.earning?.decider ?? 'none'} (fixed for the run's life)`);
    }
    const loop = new AgentLoop({ ...opts, db, runId, mode: run.mode });
    if (loop.earning) {
      if (hashObject(stored.earning?.params) !== hashObject(loop.earning.params) || stored.engineVersion !== (loop.agentRunner ? AGENT_ENGINE_VERSION : EARN_ENGINE_VERSION)) {
        loop.log(`resume ${runId}: earning params or engine version differ from the stored run params`);
      }
    } else if (hashObject(stored.engine) !== hashObject(opts.params) || stored.engineVersion !== ENGINE_VERSION) {
      loop.log(`resume ${runId}: engine params or version differ from the stored run params`);
    }
    db.prepare(`UPDATE runs SET status = 'running' WHERE id = ?`).run(runId);
    if (loop.agentRunner) loop.agentRunner.restore();
    else loop.restore();
    return loop;
  }

  /** What runs.params_json records. */
  private runParams(): Record<string, unknown> {
    const out = this.baseRunParams();
    if (this.earning) {
      out.engineVersion = EARN_ENGINE_VERSION;
      out.earning = { enabled: true, params: this.earning.params, mandate: this.earning.mandate, costs: this.earning.costs };
    }
    if (this.earning && this.agentRunner) {
      out.engineVersion = AGENT_ENGINE_VERSION;
      out.earning = { enabled: true, decider: this.agentRunner.decider, params: this.earning.params, mandate: this.earning.mandate, costs: this.earning.costs };
      out.agent = this.agentRunner.params();
    }
    if (this.callPolicy) out.callPolicy = this.callPolicy;
    return out;
  }

  private baseRunParams(): Record<string, unknown> {
    return {
      mode: this.mode,
      engineVersion: ENGINE_VERSION,
      engine: this.params,
      costs: this.costs,
      policy: this.policy,
      provider: this.decider.provider.name,
      model: this.decider.provider.model,
      fallbackModel: this.decider.fallbackProvider?.model ?? null,
      anonymize: this.decider.anonymize,
      cycleSec: this.cycleSec,
      checkSec: this.checkSec,
      llmTriggers: this.triggers,
      gradeHorizonSec: this.gradeHorizonSec,
      storeFullSnapshot: this.storeFullSnapshot,
      bookStart: this.bookStart,
      bookStartUsd: this.bookStart.navUsd,
    };
  }

  private log(msg: string): void {
    this.hooks.log?.(`[loop ${this.runId}] ${msg}`);
  }

  private restore(): void {
    const db = this.db;
    const agg = db.prepare('SELECT MAX(seq) AS seq, MIN(ts) AS first, MAX(ts) AS last FROM cycles WHERE run_id = ?').get(this.runId) as {
      seq: number | null;
      first: number | null;
      last: number | null;
    };
    if (agg.seq === null || agg.first === null || agg.last === null) return; // nothing ran yet: behaves like a fresh run
    const mark = db.prepare('SELECT ts, in_range, state_json FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(this.runId) as
      | { ts: number; in_range: number | null; state_json: string }
      | undefined;
    if (!mark) throw new Error(`AgentLoop.resume: run ${this.runId} has cycles but no book marks`);
    if (this.earning) {
      const raw = JSON.parse(mark.state_json) as { mark?: { R?: unknown } };
      this.pLedger = parsePortfolioLedgerState(raw);
      this.lastR = typeof raw.mark?.R === 'number' ? raw.mark.R : null;
      const ep = db
        .prepare(`SELECT CASE WHEN json_valid(decision_json) THEN json_extract(decision_json, '$.trigger.incentiveEpoch') END AS e FROM cycles WHERE run_id = ? AND triggered = 1 ORDER BY seq DESC LIMIT 1`)
        .get(this.runId) as { e: number | null } | undefined;
      this.lastCallEpoch = typeof ep?.e === 'number' ? ep.e : null;
      const dr = db
        .prepare(`SELECT CASE WHEN json_valid(decision_json) THEN json_extract(decision_json, '$.trigger.mandateDrift') END AS d FROM cycles WHERE run_id = ? AND d IS NOT NULL ORDER BY seq DESC LIMIT 1`)
        .get(this.runId) as { d: number | null } | undefined;
      this.lastCycleDrift = dr?.d === null || dr?.d === undefined ? null : dr.d === 1;
    } else this.ledger = parseLedgerState(JSON.parse(mark.state_json));
    this.seq = agg.seq;
    this.anchorTs = agg.first;
    this.lastCycleTs = agg.last;
    this.lastCheckTs = agg.last;
    this.lastStepTs = agg.last;
    this.nextCycleTs = this.nextGridAfter(agg.last);
    this.lastCycleInRange = mark.in_range === null ? null : mark.in_range === 1;
    const one = (sql: string): number | null => (db.prepare(sql).get(this.runId) as { v: number | null }).v;
    this.lastActionTs = one(`SELECT MAX(ts) AS v FROM cycles WHERE run_id = ? AND action = 'EXECUTE'`);
    this.lastDecisionStepTs = one('SELECT MAX(ts) AS v FROM cycles WHERE run_id = ? AND triggered = 1');
    const last = db.prepare('SELECT s, policy_json FROM cycles WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(this.runId) as { s: number; policy_json: string | null };
    this.lastS = last.s;
    try {
      const p = JSON.parse(last.policy_json ?? '{}') as { anomalies?: unknown };
      this.lastCycleAnomalies = Array.isArray(p.anomalies) ? p.anomalies.map(String) : [];
    } catch {
      this.lastCycleAnomalies = [];
    }
    const recentSql = `SELECT ts, action, chosen,
        CASE WHEN json_valid(decision_json) THEN json_extract(decision_json, '$.output.action') END AS decision_action,
        CASE WHEN json_valid(decision_json) THEN json_extract(decision_json, '$.output.candidateId') END AS decision_candidate,
        CASE WHEN json_valid(policy_json) THEN json_extract(policy_json, '$.policy') END AS policy_label
      FROM cycles WHERE run_id = ?`;
    const rows = db.prepare(`${recentSql} ORDER BY seq DESC LIMIT ${RECENT_KEEP}`).all(this.runId) as RecentRow[];
    this.recent = rows.reverse().map(recentFromRow);
    const exec = db.prepare(`${recentSql} AND action = 'EXECUTE' ORDER BY seq DESC LIMIT 1`).get(this.runId) as RecentRow | undefined;
    this.lastExecuted = exec ? recentFromRow(exec) : null;
  }

  private nextGridAfter(t: number): number {
    const anchor = this.anchorTs ?? t;
    return anchor + (Math.floor((t - anchor) / this.cycleSec) + 1) * this.cycleSec;
  }

  /** Current ledger (copy), or null before the first cycle. Earning runs: always null (see portfolioLedgerState). */
  ledgerState(): LedgerState | null {
    return this.ledger ? parseLedgerState(JSON.parse(JSON.stringify(this.ledger))) : null;
  }

  /** Earning runs: the current pot ledger (copy), or null before the first cycle / for base runs. */
  portfolioLedgerState(): PortfolioLedgerState | null {
    if (this.agentRunner) return this.agentRunner.ledgerState();
    return this.pLedger ? clonePortfolioLedger(this.pLedger) : null;
  }

  get cycleCount(): number {
    return this.agentRunner ? this.agentRunner.cycleCount : this.seq;
  }

  /** Agent-mode runs: the runner (runtime state, memory store, engine) — tests / diagnostics. */
  get agentMode(): AgentModeRunner | null {
    return this.agentRunner;
  }

  /**
   * Advance the loop to time t (unix seconds; floored). Runs at most one cycle (scheduled, or early after a
   * cheap check) and grades matured cycles. Returns the cycle summary, or null when no cycle ran.
   */
  async stepTo(tIn: number): Promise<CycleSummary | null> {
    const t = Math.floor(tIn);
    if (!Number.isFinite(t)) throw new Error(`stepTo: invalid time ${tIn}`);
    if (this.lastStepTs !== null && t < this.lastStepTs) throw new Error(`stepTo: time went backwards (${t} < ${this.lastStepTs})`);
    this.lastStepTs = t;
    this.clock?.setNow(t);
    if (this.agentRunner) return this.agentRunner.stepTo(t);

    const graded = await this.gradeMatured(t);

    if (this.nextCycleTs === null || t >= this.nextCycleTs) return this.runCycle(t, 'scheduled', graded);

    if (this.lastCheckTs === null || t - this.lastCheckTs >= this.checkSec) {
      this.lastCheckTs = t;
      if (this.earning) return this.earnCheck(this.earning, t, graded);
      const ledger = this.ledger;
      if (!ledger) return null;
      let chk: CheckResult;
      try {
        chk = this.hooks.check ? await this.hooks.check(t, { book: ledger.book }) : { S: await this.source.priceAt(t), anomalies: [] };
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        this.log(`check at ${t} failed: ${e instanceof Error ? e.message : String(e)}`);
        return null; // the next scheduled cycle still runs
      }
      const anomalies = chk.anomalies ?? [];
      const reason = earlyCycleReason({
        inRangeNow: bookInRange(ledger.book, chk.S),
        inRangeAtLastCycle: this.lastCycleInRange,
        anomaliesNow: anomalies,
        anomaliesAtLastCycle: this.lastCycleAnomalies,
        cooldownRemainingSec: this.lastActionTs === null ? 0 : this.policy.cooldownSec - (t - this.lastActionTs),
      });
      if (reason) return this.runCycle(t, 'early', graded, reason, anomalies);
    }
    return null;
  }

  /**
   * Grade every cycle whose horizon has matured by t WITHOUT running a cycle (replay: grade the last
   * horizon of a window from the realized data after the window end). Moves the replay clock to t;
   * later stepTo calls must not go back before t.
   */
  async gradeUntil(tIn: number): Promise<number> {
    const t = Math.floor(tIn);
    if (!Number.isFinite(t)) throw new Error(`gradeUntil: invalid time ${tIn}`);
    if (this.lastStepTs !== null && t < this.lastStepTs) throw new Error(`gradeUntil: time went backwards (${t} < ${this.lastStepTs})`);
    this.lastStepTs = t;
    this.clock?.setNow(t);
    if (this.agentRunner) return this.agentRunner.gradeUntil(t);
    return this.gradeMatured(t);
  }

  /** Step from `fromTs` to `toTs` every `stepSec` (default checkSec). Returns the cycles that ran. */
  async runWindow(fromTs: number, toTs: number, stepSec = this.checkSec, onCycle?: (c: CycleSummary) => void): Promise<CycleSummary[]> {
    const out: CycleSummary[] = [];
    for (let t = fromTs; t <= toTs; t += stepSec) {
      const c = await this.stepTo(t);
      if (c) {
        out.push(c);
        onCycle?.(c);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // One cycle
  // ---------------------------------------------------------------------------------------------

  private async runCycle(t: number, kind: 'scheduled' | 'early', graded: number, earlyReason?: string, checkAnomalies: string[] = []): Promise<CycleSummary> {
    if (this.earning) return this.runEarnCycle(this.earning, t, kind, graded, earlyReason, checkAnomalies);
    const started = performance.now();
    const { source, params, costs, policy } = this;

    // 1. Ledger to t (fees from real swaps in [lastTs, t)). Loop state changes only after the cycle is
    //    persisted, so a cycle that throws (e.g. a mirror-node outage in live) can simply be retried.
    const first = this.ledger === null;
    const startLedger = this.ledger ?? initLedger(await source.priceAt(t), t, { navUsd: this.bookStart.navUsd, widthPct: this.bookStart.widthPct });
    let ledger = await advanceLedger(startLedger, source, t);

    // 2. Market inputs (a data failure is an anomaly cycle: HOLD without an engine run).
    let market: MarketInputs | null = null;
    let dataError: string | undefined;
    try {
      market = await source.market(t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      dataError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      this.log(`cycle at ${t}: market inputs unavailable (${dataError})`);
    }
    if (market) ledger = withV1PoolLraw(ledger, market.v1.poolLraw);
    const book = ledger.book;
    const seq = this.seq + 1;
    const cycleId = `${this.runId}:${seq}`;

    let S: number;
    let snapshotHash: string;
    let seedHex: string;
    let snapshotJson: string;
    let evaluation: Evaluation | null = null;
    let pre: PreDecisionResult;
    let inputs: CyclePolicyJson['inputs'];
    let anomalies: string[];
    let trigger: TriggerResult;
    let decision: LoopDecisionRecord;

    if (market) {
      S = market.S;
      const hbarUsd = market.oracleS ?? market.S;
      const snapshot: FullSnapshot = { engineVersion: ENGINE_VERSION, t, book, market, params, costs, hbarUsd };
      snapshotHash = hashObject(snapshot);
      seedHex = sha256Hex(`${ENGINE_VERSION}|${snapshotHash}`);
      if (this.storeFullSnapshot) snapshotJson = JSON.stringify(snapshot);
      else {
        const compact: CompactSnapshot = {
          ref: this.mode === 'live' ? 'live-summary' : 'historical',
          engineVersion: ENGINE_VERSION,
          t,
          book,
          params,
          costs,
          hbarUsd,
          marketHash: hashObject(market),
          marketSummary: marketSummary(market),
        };
        snapshotJson = JSON.stringify(compact);
      }

      // 3. Engine.
      evaluation = evaluate(book, market, params, { seedHex, costs, hbarUsd });

      // 4. Pre-decision gate (a throwing hook fails closed: no new action this cycle).
      if (this.hooks.preDecision) {
        try {
          pre = await this.hooks.preDecision({ t, market, lastActionTs: this.lastActionTs, policy });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          this.log(`cycle at ${t}: pre-decision hook failed (${msg}); failing closed`);
          pre = { pass: false, reasons: [`INVALID_INPUT: pre-decision inputs unavailable (${msg.slice(0, 160)})`], flags: ['INVALID_INPUT'], metrics: { snapshotAgeSec: Number.NaN, mirrorLagSec: Number.NaN, cooldownRemainingSec: 0 } };
        }
        inputs = 'hook';
      } else {
        pre = replayPreDecision(t, market, this.lastActionTs, policy);
        inputs = 'synthetic-replay';
      }
      anomalies = anomaliesFrom(pre, checkAnomalies);

      // 5. Triggers → decision step.
      const inRange = bookInRange(book, S);
      if (this.callPolicy) {
        const call = shouldCallLlm({ mode: 'base', t, evaluation, inRange, anomalies, lastCall: this.lastDecisionStepTs === null ? null : { ts: this.lastDecisionStepTs } }, this.callPolicy);
        trigger = { triggered: call.call, reasons: call.reasons };
      } else trigger = evaluateTriggers({ t, recommendation: evaluation.recommendation, inRange, anomalies, lastDecisionStepTs: this.lastDecisionStepTs }, this.triggers);
      if (trigger.triggered) {
        const context = buildDecisionContext({
          seq,
          triggers: trigger.reasons,
          market,
          book,
          pre,
          policy,
          evaluation,
          anomalies,
          // by timestamp, not object identity: after resume() lastExecuted and its copy in `recent` are different objects
          recent: pickRecentDecisions(this.lastExecuted && !this.recent.some((r) => r.ts === this.lastExecuted?.ts) ? [this.lastExecuted, ...this.recent] : this.recent),
          anonymize: this.decider.anonymize,
        });
        const rec = await decide({
          evaluation,
          context,
          provider: this.decider.provider,
          budget: this.decider.budget ?? null,
          fallbackProvider: this.decider.fallbackProvider ?? null,
          ...(this.decider.tolerance ? { tolerance: this.decider.tolerance } : {}),
          ...(this.decider.maxOutputTokens !== undefined ? { maxOutputTokens: this.decider.maxOutputTokens } : {}),
          ...(this.decider.timeoutMs !== undefined ? { timeoutMs: this.decider.timeoutMs } : {}),
        });
        decision = { ...rec, trigger };
        if (this.mode !== 'live' && rec.provider === 'stub') {
          decision.latencyMs = 0;
          decision.calls = rec.calls.map((c) => ({ ...c, latencyMs: 0 }));
        }
      } else {
        decision = untriggeredDecision(evaluation, trigger);
      }
    } else {
      // Data failure: price for the mark from the last swap, else the last known price.
      let Sd: number | null = null;
      try {
        Sd = await source.priceAt(t);
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        Sd = this.lastS;
      }
      if (Sd === null || !(Sd > 0)) throw new Error(`cycle at ${t}: no market inputs and no price (${dataError ?? 'unknown'})`);
      S = Sd;
      const snapshot = { engineVersion: ENGINE_VERSION, t, book, params, costs, error: dataError ?? 'unknown' };
      snapshotHash = hashObject(snapshot);
      seedHex = sha256Hex(`${ENGINE_VERSION}|${snapshotHash}`);
      snapshotJson = JSON.stringify(snapshot);
      pre = dataFailurePreDecision(t, dataError ?? 'unknown', this.lastActionTs, policy);
      inputs = 'data-failure';
      anomalies = anomaliesFrom(pre, checkAnomalies);
      // The anomaly trigger fires, but without an evaluation there is nothing to decide on: HOLD
      // (cycles.triggered = 0 because the decision step did not run).
      const onAnomaly = this.callPolicy ? this.callPolicy.onAnomaly : this.triggers.onAnomaly;
      trigger = { triggered: onAnomaly, reasons: onAnomaly ? ['ANOMALY'] : [] };
      decision = noEvaluationDecision(dataError ?? 'unknown', trigger);
    }

    // 6. Policy gate + execution.
    const holdId = evaluation?.holdId ?? 'HOLD';
    let chosen = holdId;
    let action: 'HOLD' | 'EXECUTE' = 'HOLD';
    let txIds: string[] = [];
    let actionGate: CyclePolicyJson['action'];
    let blockedBy: CyclePolicyJson['blockedBy'];
    let rail: CycleRailJson | null = null;
    let executionStatus: ExecuteResult['status'] | undefined;
    if (evaluation && decision.output.action === 'EXECUTE') {
      const sc = evaluation.scores.find((s) => s.candidateId === decision.output.candidateId);
      if (!pre.pass) blockedBy = 'policy';
      else if (!sc || !sc.feasible || !sc.targetState) blockedBy = 'invalid-candidate';
      else {
        let executed = true;
        if (this.hooks.execute) {
          let res: ExecuteResult;
          try {
            res = await this.hooks.execute({ cycleId, seq, t, S, evaluation, chosen: sc, book, target: sc.targetState });
          } catch (e) {
            // The executor must not throw after submission (PRD §3); if it does, the book does NOT switch
            // and the cycle is recorded as failed (the executor's own action log holds any tx ids).
            const msg = e instanceof Error ? e.message : String(e);
            this.log(`cycle ${cycleId}: execute hook threw (${msg})`);
            res = { status: 'failed', txIds: [], rail: { error: msg.slice(0, 300) } };
          }
          executionStatus = res.status;
          txIds = [...res.txIds];
          const reasons = res.reasons?.length ? [...res.reasons] : reasonsFromPolicyString(res.policy);
          rail = { status: res.status, mode: 'mirror', txs: txIds.map((txId) => ({ txId })), reasons };
          if (res.policy !== undefined) rail.policy = res.policy;
          if (res.rail !== undefined) rail.rail = res.rail;
          if (res.status === 'rejected') {
            actionGate = { pass: false, reasons: reasons.length ? reasons : ['EXECUTOR_REJECTED: executor'] };
            blockedBy = 'executor-rejected';
          } else {
            actionGate = { pass: true, reasons: [] };
            if (res.status === 'needs-cosign') blockedBy = 'needs-cosign';
            if (res.status === 'failed') blockedBy = 'failed';
          }
          executed = res.status === 'executed';
        }
        if (executed) {
          ledger = applyTarget(ledger, sc.targetState, t);
          chosen = sc.candidateId;
          action = 'EXECUTE';
        }
      }
    }
    const policyString = formatPolicy(pre, actionGate);
    const policyJson: CyclePolicyJson = {
      policy: policyString,
      pass: policyString === 'PASS',
      inputs,
      pre,
      blockedExecute: decision.output.action === 'EXECUTE' && action !== 'EXECUTE',
      anomalies,
    };
    if (actionGate) policyJson.action = actionGate;
    if (blockedBy) policyJson.blockedBy = blockedBy;

    // 7. Mark.
    const mark = markLedger(ledger, S, t);

    // 8. Receipt fields (built now: validates size/shape; stored with the decision).
    const scoreOf = (id: string): number | null => finiteOrNull(evaluation?.scores.find((s) => s.candidateId === id)?.score);
    const fields: ReceiptFields = {
      ts: t,
      cycle: seq,
      snapshotHash,
      engineVersion: ENGINE_VERSION,
      seed: seedHex,
      candidateSetHash: hashObject(evaluation?.candidates ?? []),
      chosen,
      scoreChosen: scoreOf(chosen),
      scoreHold: scoreOf(holdId),
      policy: policyString,
      txIds,
      model: decision.model,
      promptHash: decision.promptHash,
      outputHash: decision.outputHash,
      bookNavUsd: mark.navUsd,
    };
    const receipt: Receipt = buildReceipt(fields).receipt;

    // 9. Persist cycle + mark atomically.
    const evaluationJson = evaluation ? JSON.stringify(evaluation) : JSON.stringify({ engineVersion: ENGINE_VERSION, ts: t, error: dataError ?? 'unknown' });
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO cycles (id, run_id, seq, ts, s, oracle_s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action,
             nav_usd, hold_nav_usd, unmanaged_nav_usd, rail_json, receipt_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          cycleId,
          this.runId,
          seq,
          t,
          S,
          market?.oracleS ?? null,
          snapshotHash,
          snapshotJson,
          evaluationJson,
          JSON.stringify({ ...decision, receipt }),
          JSON.stringify(policyJson),
          trigger.triggered && decision.source !== 'untriggered' && decision.source !== 'no-evaluation' ? 1 : 0,
          chosen,
          action,
          mark.navUsd,
          mark.holdNavUsd,
          mark.unmanagedNavUsd,
          rail ? JSON.stringify(rail) : null,
        );
      this.db
        .prepare(
          `INSERT INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(this.runId, t, S, mark.navUsd, mark.holdNavUsd, mark.unmanagedNavUsd, mark.feesUsd, mark.costsUsd, mark.inRange === null ? null : mark.inRange ? 1 : 0, JSON.stringify(ledger));
      if (first) this.db.prepare('UPDATE runs SET window_start = COALESCE(window_start, ?) WHERE id = ?').run(t, this.runId);
    })();

    // 10. Loop state (only now that the cycle is persisted).
    if (first) this.anchorTs = t;
    if (action === 'EXECUTE') this.lastActionTs = t;
    if (decision.source === 'llm' || decision.source === 'stub' || decision.source === 'fallback-hold') this.lastDecisionStepTs = t;
    this.seq = seq;
    this.ledger = ledger;
    this.lastCycleTs = t;
    this.lastCheckTs = t;
    this.nextCycleTs = this.nextGridAfter(t);
    this.lastCycleInRange = mark.inRange;
    this.lastCycleAnomalies = anomalies;
    this.lastS = S;
    const recentEntry = recentFromRow({ ts: t, action, chosen, decision_action: decision.output.action, decision_candidate: decision.output.candidateId, policy_label: policyString });
    this.recent = [...this.recent, recentEntry].slice(-RECENT_KEEP);
    if (action === 'EXECUTE') this.lastExecuted = recentEntry;

    // 11. Receipt publication (live). A failure never undoes the cycle.
    let receiptSeq: number | undefined;
    if (this.hooks.publishReceipt) {
      try {
        const r = await this.hooks.publishReceipt(fields, cycleId);
        if (r?.sequence !== undefined) {
          receiptSeq = r.sequence;
          this.db.prepare('UPDATE cycles SET receipt_seq = ? WHERE id = ?').run(r.sequence, cycleId);
        }
      } catch (e) {
        this.log(`receipt for ${cycleId} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const summary: CycleSummary = {
      id: cycleId,
      seq,
      ts: t,
      kind,
      S,
      triggered: trigger.triggered && decision.source !== 'untriggered' && decision.source !== 'no-evaluation',
      triggers: trigger.reasons,
      recommendation: evaluation?.recommendation ?? null,
      engineBestId: evaluation?.bestId ?? null,
      decisionSource: decision.source,
      decisionAction: decision.output.action,
      decisionCandidateId: decision.output.candidateId,
      chosen,
      action,
      policy: policyString,
      navUsd: mark.navUsd,
      holdNavUsd: mark.holdNavUsd,
      unmanagedNavUsd: mark.unmanagedNavUsd,
      excessVsHoldUsd: mark.excessVsHoldUsd,
      excessVsUnmanagedUsd: mark.excessVsUnmanagedUsd,
      feesUsd: mark.feesUsd,
      costsUsd: mark.costsUsd,
      inRange: mark.inRange,
      anomalies,
      snapshotHash,
      graded,
      durationMs: performance.now() - started,
    };
    if (earlyReason) summary.earlyReason = earlyReason;
    if (blockedBy) summary.blockedBy = blockedBy;
    if (executionStatus) summary.executionStatus = executionStatus;
    if (dataError) summary.dataError = dataError;
    if (receiptSeq !== undefined) summary.receiptSeq = receiptSeq;
    return summary;
  }

  // ---------------------------------------------------------------------------------------------
  // Earning mode (research/12): one pot across the four pools
  // ---------------------------------------------------------------------------------------------

  /** Earning cheap check: pot in range at (S, R) now + hook anomalies → early cycle on a state change. */
  private async earnCheck(E: ResolvedEarning, t: number, graded: number): Promise<CycleSummary | null> {
    const ledger = this.pLedger;
    if (!ledger) return null;
    let S: number;
    let R: number;
    let anomalies: string[] = [];
    try {
      ({ S, R } = await E.source.pricesAt(t));
      if (this.hooks.check) anomalies = (await this.hooks.check(t, { book: huBookOf(ledger.book) })).anomalies ?? [];
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      this.log(`check at ${t} failed: ${e instanceof Error ? e.message : String(e)}`);
      return null; // the next scheduled cycle still runs
    }
    const reason = earlyCycleReason({
      inRangeNow: potInRange(ledger.book, S, R),
      inRangeAtLastCycle: this.lastCycleInRange,
      anomaliesNow: anomalies,
      anomaliesAtLastCycle: this.lastCycleAnomalies,
      cooldownRemainingSec: this.lastActionTs === null ? 0 : this.policy.cooldownSec - (t - this.lastActionTs),
    });
    return reason ? this.runCycle(t, 'early', graded, reason, anomalies) : null;
  }

  /** hooks.execute → rail record, executor gate and blockedBy (shared shape with the base path). */
  private async executeViaHook(req: EarnExecuteRequest): Promise<HookExecution> {
    let res: ExecuteResult;
    try {
      res = await this.hooks.execute!(req);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`cycle ${req.cycleId}: execute hook threw (${msg})`);
      res = { status: 'failed', txIds: [], rail: { error: msg.slice(0, 300) } };
    }
    const txIds = [...res.txIds];
    const reasons = res.reasons?.length ? [...res.reasons] : reasonsFromPolicyString(res.policy);
    const rail: CycleRailJson = { status: res.status, mode: 'mirror', txs: txIds.map((txId) => ({ txId })), reasons };
    if (res.policy !== undefined) rail.policy = res.policy;
    if (res.rail !== undefined) rail.rail = res.rail;
    if (res.status === 'rejected') return { executed: false, txIds, rail, actionGate: { pass: false, reasons: reasons.length ? reasons : ['EXECUTOR_REJECTED: executor'] }, blockedBy: 'executor-rejected', status: res.status };
    const out: HookExecution = { executed: res.status === 'executed', txIds, rail, actionGate: { pass: true, reasons: [] }, status: res.status };
    if (res.status === 'needs-cosign') out.blockedBy = 'needs-cosign';
    if (res.status === 'failed') out.blockedBy = 'failed';
    return out;
  }

  private async runEarnCycle(E: ResolvedEarning, t: number, kind: 'scheduled' | 'early', graded: number, earlyReason?: string, checkAnomalies: string[] = []): Promise<CycleSummary> {
    const started = performance.now();
    const { policy } = this;
    const { params, costs, source } = E;
    const cp = this.callPolicy ?? DEFAULT_CALL_POLICY;

    // 1. Pot ledger to t (fees / incentives / staking from the realized data of [lastTs, t)). First cycle: the
    //    base agent's D1 start at the source prices, so base and earning runs start identical.
    const first = this.pLedger === null;
    let startLedger = this.pLedger;
    if (!startLedger) {
      const p0 = await source.pricesAt(t);
      startLedger = initPortfolioLedger(p0.S, p0.R, t, { navUsd: this.bookStart.navUsd, widthPct: this.bookStart.widthPct, mandate: E.mandate, stakeIdleHbar: params.stakeIdleHbar });
      // V2 pool states in force at t (LARI from the first interval on), seeded as the replay baselines do.
      if (E.seedV2StateSec > 0) {
        try {
          startLedger = seedV2StateFromRealized(startLedger, await source.realizedBetween(t - E.seedV2StateSec, t), t);
        } catch (e) {
          if (e instanceof LookaheadError) throw e;
          this.log(`cycle at ${t}: V2 pool states not seeded (${e instanceof Error ? e.message : String(e)}); LARI starts at each pool's first swap`);
        }
      }
    }
    let ledger = await advancePortfolioLedger(startLedger, source, t);

    // 2. Market inputs (a data failure is an anomaly cycle: HOLD without an engine run).
    let market: PortfolioMarket | null = null;
    let dataError: string | undefined;
    try {
      market = await source.portfolioMarket(t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      dataError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      this.log(`cycle at ${t}: earning market inputs unavailable (${dataError})`);
    }
    if (market) ledger = withPortfolioMarket(ledger, market);
    const pot = ledger.book;
    const seq = this.seq + 1;
    const cycleId = `${this.runId}:${seq}`;

    let S: number;
    let R: number;
    let snapshotHash: string;
    let seedHex: string;
    let snapshotJson: string;
    let evaluation: EarnEvaluation | null = null;
    let pre: PreDecisionResult;
    let inputs: CyclePolicyJson['inputs'];
    let anomalies: string[];
    let trigger: TriggerResult;
    let decision: EarnLoopDecisionRecord;

    if (market) {
      S = market.base.S;
      R = market.R;
      const hbarUsd = market.base.oracleS ?? S;
      const snapshot: EarnFullSnapshot = { engineVersion: EARN_ENGINE_VERSION, t, pot, market, params, costs, hbarUsd };
      snapshotHash = hashObject(snapshot);
      seedHex = earnSeed(snapshotHash);
      if (this.storeFullSnapshot) snapshotJson = JSON.stringify(snapshot);
      else {
        const compact: EarnCompactSnapshot = {
          ref: this.mode === 'live' ? 'live-summary' : 'historical',
          engineVersion: EARN_ENGINE_VERSION,
          t,
          pot,
          params,
          costs,
          hbarUsd,
          marketHash: hashObject(market),
          summary: earnMarketSummary(market),
        };
        snapshotJson = JSON.stringify(compact);
      }

      // 3. Earning engine.
      const evalOpts = { seedHex, costs, hbarUsd };
      evaluation = evaluatePortfolio(pot, market, params, evalOpts);

      // 4. Pre-decision gate (the base hook on the HBAR/USDC market; a throwing hook fails closed).
      if (this.hooks.preDecision) {
        try {
          pre = await this.hooks.preDecision({ t, market: market.base, lastActionTs: this.lastActionTs, policy });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          this.log(`cycle at ${t}: pre-decision hook failed (${msg}); failing closed`);
          pre = { pass: false, reasons: [`INVALID_INPUT: pre-decision inputs unavailable (${msg.slice(0, 160)})`], flags: ['INVALID_INPUT'], metrics: { snapshotAgeSec: Number.NaN, mirrorLagSec: Number.NaN, cooldownRemainingSec: 0 } };
        }
        inputs = 'hook';
      } else {
        pre = replayPreDecision(t, market.base, this.lastActionTs, policy);
        inputs = 'synthetic-replay';
      }
      anomalies = anomaliesFrom(pre, checkAnomalies);

      // 5. Call policy → decision step (decideEarn) or the engine's HOLD stands.
      const inRange = potInRange(pot, S, R);
      const incentiveEpoch = market.context?.lariEpoch ?? null;
      const mandateDrift = mandateDriftOf(evaluation, E.mandate, cp.driftTolerance);
      const call = shouldCallLlm(
        {
          mode: 'earning',
          t,
          evaluation,
          inRange,
          anomalies,
          incentiveEpoch,
          mandateDrift,
          mandateDriftPrev: this.lastCycleDrift,
          lastCall: this.lastDecisionStepTs === null ? null : { ts: this.lastDecisionStepTs, incentiveEpoch: this.lastCallEpoch },
        },
        cp,
      );
      trigger = { triggered: call.call, reasons: call.reasons, incentiveEpoch, mandateDrift };
      if (call.call) {
        const context = buildEarnDecisionContext({
          seq,
          triggers: call.reasons,
          market,
          pot,
          pre,
          policy,
          evaluation,
          anomalies,
          mandateDrift,
          inRange,
          recent: pickRecentDecisions(this.lastExecuted && !this.recent.some((r) => r.ts === this.lastExecuted?.ts) ? [this.lastExecuted, ...this.recent] : this.recent),
          anonymize: this.decider.anonymize,
        });
        const mkt = market;
        const rec = await decideEarn({
          evaluation,
          context,
          provider: this.decider.provider,
          budget: this.decider.budget ?? null,
          fallbackProvider: this.decider.fallbackProvider ?? null,
          // same engine, same inputs, same seed: only the adjustments differ
          reevaluate: (adjustments: EarnAdjustments) => evaluatePortfolio(pot, mkt, params, { ...evalOpts, adjustments }),
          cacheSystem: this.mode !== 'live',
          ...(this.decider.tolerance ? { tolerance: this.decider.tolerance } : {}),
          ...(this.decider.maxOutputTokens !== undefined ? { maxOutputTokens: this.decider.maxOutputTokens } : {}),
          ...(this.decider.timeoutMs !== undefined ? { timeoutMs: this.decider.timeoutMs } : {}),
        });
        decision = { ...rec, trigger };
        if (this.mode !== 'live' && rec.provider === 'stub') {
          decision.latencyMs = 0;
          decision.calls = rec.calls.map((c) => ({ ...c, latencyMs: 0 }));
        }
      } else decision = untriggeredEarnDecision(evaluation, trigger);
    } else {
      // Data failure: prices for the mark from the source, else the last known prices.
      let p: { S: number; R: number } | null = null;
      try {
        p = await source.pricesAt(t);
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        p = this.lastS !== null && this.lastR !== null ? { S: this.lastS, R: this.lastR } : null;
      }
      if (!p || !(p.S > 0) || !(p.R > 0)) throw new Error(`cycle at ${t}: no earning market inputs and no prices (${dataError ?? 'unknown'})`);
      S = p.S;
      R = p.R;
      const snapshot = { engineVersion: EARN_ENGINE_VERSION, t, pot, params, costs, error: dataError ?? 'unknown' };
      snapshotHash = hashObject(snapshot);
      seedHex = earnSeed(snapshotHash);
      snapshotJson = JSON.stringify(snapshot);
      pre = dataFailurePreDecision(t, dataError ?? 'unknown', this.lastActionTs, policy);
      inputs = 'data-failure';
      anomalies = anomaliesFrom(pre, checkAnomalies);
      trigger = { triggered: cp.onAnomaly, reasons: cp.onAnomaly ? ['ANOMALY'] : [], incentiveEpoch: null };
      decision = noEvaluationEarnDecision(dataError ?? 'unknown', trigger);
    }

    // 6. Policy gate + execution, against the evaluation the decision was validated on.
    const basis: EarnEvaluation | null = evaluation ? (decision.adjustedEvaluation ?? evaluation) : null;
    const holdId = evaluation?.holdId ?? EARN_HOLD_ID;
    let chosen = holdId;
    let action: 'HOLD' | 'EXECUTE' = 'HOLD';
    let txIds: string[] = [];
    let actionGate: CyclePolicyJson['action'];
    let blockedBy: CyclePolicyJson['blockedBy'];
    let rail: CycleRailJson | null = null;
    let executionStatus: ExecuteResult['status'] | undefined;
    if (evaluation && basis && decision.output.action === 'EXECUTE') {
      const sc = basis.scores.find((s) => s.candidateId === decision.output.candidateId);
      if (!pre.pass) blockedBy = 'policy';
      else if (!decision.validation.ok || !sc || !sc.feasible || !sc.targetState) blockedBy = 'invalid-candidate';
      else {
        let executed = true;
        if (this.hooks.execute) {
          const x = await this.executeViaHook({ mode: 'earning', cycleId, seq, t, evaluation: basis, chosen: sc, pot, target: sc.targetState, S, R });
          executed = x.executed;
          txIds = x.txIds;
          rail = x.rail;
          actionGate = x.actionGate;
          executionStatus = x.status;
          if (x.blockedBy) blockedBy = x.blockedBy;
        }
        if (executed) {
          ledger = applyPortfolioTarget(ledger, sc.targetState, t);
          chosen = sc.candidateId;
          action = 'EXECUTE';
        }
      }
    }
    const policyString = formatPolicy(pre, actionGate);
    const policyJson: CyclePolicyJson = {
      policy: policyString,
      pass: policyString === 'PASS',
      inputs,
      pre,
      blockedExecute: decision.output.action === 'EXECUTE' && action !== 'EXECUTE',
      anomalies,
    };
    if (actionGate) policyJson.action = actionGate;
    if (blockedBy) policyJson.blockedBy = blockedBy;

    // 7. Mark (pot + both benchmarks).
    const mark = markPortfolioLedger(ledger, S, R, t);
    const markIr = markInRange(mark, ledger.book);

    // 8. Receipt fields (scores from the evaluation the decision was validated on).
    const scoreOf = (id: string): number | null => finiteOrNull(basis?.scores.find((s) => s.candidateId === id)?.score);
    const fields: ReceiptFields = {
      ts: t,
      cycle: seq,
      snapshotHash,
      engineVersion: EARN_ENGINE_VERSION,
      seed: seedHex,
      candidateSetHash: hashObject(evaluation?.candidates ?? []),
      chosen,
      scoreChosen: scoreOf(chosen),
      scoreHold: scoreOf(holdId),
      policy: policyString,
      txIds,
      model: decision.model,
      promptHash: decision.promptHash,
      outputHash: decision.outputHash,
      bookNavUsd: mark.navUsd,
    };
    const receipt: Receipt = buildReceipt(fields).receipt;

    // 9. Persist cycle + mark atomically (same tables and columns as the base path).
    const evaluationJson = evaluation ? JSON.stringify(evaluation) : JSON.stringify({ engineVersion: EARN_ENGINE_VERSION, ts: t, error: dataError ?? 'unknown' });
    const triggered = trigger.triggered && decision.source !== 'untriggered' && decision.source !== 'no-evaluation';
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO cycles (id, run_id, seq, ts, s, oracle_s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action,
             nav_usd, hold_nav_usd, unmanaged_nav_usd, rail_json, receipt_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          cycleId,
          this.runId,
          seq,
          t,
          S,
          market?.base.oracleS ?? null,
          snapshotHash,
          snapshotJson,
          evaluationJson,
          JSON.stringify({ ...decision, receipt }),
          JSON.stringify(policyJson),
          triggered ? 1 : 0,
          chosen,
          action,
          mark.navUsd,
          mark.holdNavUsd,
          mark.unmanagedNavUsd,
          rail ? JSON.stringify(rail) : null,
        );
      this.db
        .prepare(
          `INSERT INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(this.runId, t, S, mark.navUsd, mark.holdNavUsd, mark.unmanagedNavUsd, mark.feesUsd, mark.costsUsd, markIr === null ? null : markIr ? 1 : 0, earnMarkStateJson(ledger, mark));
      if (first) this.db.prepare('UPDATE runs SET window_start = COALESCE(window_start, ?) WHERE id = ?').run(t, this.runId);
    })();

    // 10. Loop state (only now that the cycle is persisted).
    if (first) this.anchorTs = t;
    if (action === 'EXECUTE') this.lastActionTs = t;
    if (decision.source === 'llm' || decision.source === 'stub' || decision.source === 'fallback-hold') {
      this.lastDecisionStepTs = t;
      this.lastCallEpoch = trigger.incentiveEpoch ?? null;
    }
    if (trigger.mandateDrift !== undefined) this.lastCycleDrift = trigger.mandateDrift; // a data-failure cycle keeps the previous flag
    this.seq = seq;
    this.pLedger = ledger;
    this.lastCycleTs = t;
    this.lastCheckTs = t;
    this.nextCycleTs = this.nextGridAfter(t);
    this.lastCycleInRange = potInRange(ledger.book, S, R);
    this.lastCycleAnomalies = anomalies;
    this.lastS = S;
    this.lastR = R;
    const recentEntry = recentFromRow({ ts: t, action, chosen, decision_action: decision.output.action, decision_candidate: decision.output.candidateId, policy_label: policyString });
    this.recent = [...this.recent, recentEntry].slice(-RECENT_KEEP);
    if (action === 'EXECUTE') this.lastExecuted = recentEntry;

    // 11. Receipt publication (live). A failure never undoes the cycle.
    let receiptSeq: number | undefined;
    if (this.hooks.publishReceipt) {
      try {
        const r = await this.hooks.publishReceipt(fields, cycleId);
        if (r?.sequence !== undefined) {
          receiptSeq = r.sequence;
          this.db.prepare('UPDATE cycles SET receipt_seq = ? WHERE id = ?').run(r.sequence, cycleId);
        }
      } catch (e) {
        this.log(`receipt for ${cycleId} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const summary: CycleSummary = {
      id: cycleId,
      seq,
      ts: t,
      kind,
      S,
      triggered,
      triggers: trigger.reasons,
      recommendation: evaluation?.recommendation ?? null,
      engineBestId: evaluation?.bestId ?? null,
      decisionSource: decision.source,
      decisionAction: decision.output.action,
      decisionCandidateId: decision.output.candidateId,
      chosen,
      action,
      policy: policyString,
      navUsd: mark.navUsd,
      holdNavUsd: mark.holdNavUsd,
      unmanagedNavUsd: mark.unmanagedNavUsd,
      excessVsHoldUsd: mark.excessVsHoldUsd,
      excessVsUnmanagedUsd: mark.excessVsUnmanagedUsd,
      feesUsd: mark.feesUsd,
      costsUsd: mark.costsUsd,
      inRange: markIr,
      anomalies,
      snapshotHash,
      graded,
      durationMs: performance.now() - started,
      earning: {
        R,
        incentivesUsd: mark.incentivesUsd,
        stakingUsd: mark.stakingUsd,
        unmanagedFeesUsd: mark.unmanagedFeesUsd,
        mandate: mark.mandate,
        positions: mark.positions,
        adjustments: decision.adjustments,
        decisionBasis: decision.adjustedEvaluation ? 'adjusted' : 'original',
        incentiveEpoch: trigger.incentiveEpoch ?? null,
      },
    };
    if (earlyReason) summary.earlyReason = earlyReason;
    if (blockedBy) summary.blockedBy = blockedBy;
    if (executionStatus) summary.executionStatus = executionStatus;
    if (dataError) summary.dataError = dataError;
    if (receiptSeq !== undefined) summary.receiptSeq = receiptSeq;
    return summary;
  }

  /** Earning grading: every candidate's target re-valued on the realized path (gradePortfolioDecision). */
  private async gradeMaturedEarn(E: ResolvedEarning, t: number): Promise<number> {
    const H = this.gradeHorizonSec;
    // Ungraded matured cycles first (index-only), THEN their JSON: an earning evaluation is ≈ 330 KB, and testing
    // json_valid on every cycle of the run at every step made a long replay quadratic. Same rows, same order as the
    // former single query (json_valid + holdId filter applied below).
    const ids = this.db
      .prepare(`SELECT c.id FROM cycles c WHERE c.run_id = ? AND c.ts + ? <= ? AND NOT EXISTS (SELECT 1 FROM grades g WHERE g.cycle_id = c.id) ORDER BY c.seq`)
      .all(this.runId, H, t) as Array<{ id: string }>;
    if (ids.length === 0) return 0;
    const one = this.db.prepare(
      `SELECT c.id, c.seq, c.ts, c.s, c.chosen, c.snapshot_json, c.evaluation_json, c.receipt_seq, m.state_json AS mark_state
       FROM cycles c LEFT JOIN book_marks m ON m.run_id = c.run_id AND m.ts = c.ts
       WHERE c.id = ? AND json_valid(c.evaluation_json) AND json_extract(c.evaluation_json, '$.holdId') IS NOT NULL`,
    );
    const rows = ids
      .filter((x) => !this.gradeFailures.has(x.id))
      .map((x) => one.get(x.id) as { id: string; seq: number; ts: number; s: number; chosen: string; snapshot_json: string; evaluation_json: string; receipt_seq: number | null; mark_state: string | null } | undefined)
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
    let n = 0;
    for (const r of rows) {
      if (this.gradeFailures.has(r.id)) continue;
      try {
        const evaluation = JSON.parse(r.evaluation_json) as EarnEvaluation;
        const snap = JSON.parse(r.snapshot_json) as { pot?: PortfolioState };
        if (!snap.pot) throw new Error('snapshot lacks the pot');
        const markLedger = r.mark_state ? parsePortfolioLedgerState(JSON.parse(r.mark_state)) : null;
        const t0 = r.ts;
        const t1 = t0 + H;
        const realized = await E.source.realizedBetween(t0, t1);
        const S0 = evaluation.S ?? r.s;
        const benchmark = benchmarkHoldings(snap.pot, S0, evaluation.R);
        const options = { ...(markLedger ? accrueOptionsFromLedger(markLedger) : {}), exitCheck: { startTs: t0, stepSec: STEP_5M } };
        const unmanagedRel = markLedger ? realizedPortfolioOutcome(portfolioFromBook(markLedger.base.unmanaged, false), benchmark, realized, options).rel : undefined;
        const grade: EarnDecisionGrade = gradePortfolioDecision({ evaluation, chosenId: r.chosen, benchmark, realized, options, ...(unmanagedRel !== undefined ? { unmanagedRel } : {}) });
        const sum = (xs: readonly number[] | undefined) => (xs ?? []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
        const json: EarnGradeJson = {
          ...grade,
          horizonSec: H,
          path: {
            S0,
            S_end: realized.S_end,
            R0: evaluation.R,
            R_end: realized.R_end,
            swaps: realized.swaps['v2:9']?.length ?? 0,
            p2Swaps: realized.swaps['v2:2']?.length ?? 0,
            v1VolumeUsd: sum(realized.v1VolumesUsd['v1:160']),
            v156VolumeUsd: sum(realized.v1VolumesUsd['v1:156']),
          },
        };
        this.db
          .prepare(
            `INSERT INTO grades (cycle_id, run_id, graded_at, horizon_end, chosen, chosen_realized_usd, hold_realized_usd, unmanaged_realized_usd,
               best_hindsight_id, best_hindsight_usd, regret_usd, forecast_percentile, exited_range, forecast_p_exit, json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            r.id,
            this.runId,
            t,
            t1,
            grade.chosenId,
            grade.chosenRel,
            grade.holdRel,
            finiteOrNull(grade.unmanagedRel),
            grade.bestHindsightId,
            grade.bestHindsightRel,
            grade.regret,
            finiteOrNull(grade.forecastPercentile),
            grade.hasRange ? (grade.exitedRange ? 1 : 0) : null,
            grade.hasRange ? finiteOrNull(grade.forecastPExit) : null,
            JSON.stringify(json),
          );
        n += 1;
        if (this.hooks.publishGrade) {
          try {
            await this.hooks.publishGrade(grade, { id: r.id, seq: r.seq, ts: r.ts, ...(r.receipt_seq !== null ? { receiptSeq: r.receipt_seq } : {}) });
          } catch (e) {
            this.log(`grade publication for ${r.id} failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        this.gradeFailures.add(r.id);
        this.log(`grading ${r.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return n;
  }

  // ---------------------------------------------------------------------------------------------
  // Grading
  // ---------------------------------------------------------------------------------------------

  /** Grade every ungraded cycle whose horizon ended at or before t, on the realized path. */
  private async gradeMatured(t: number): Promise<number> {
    if (this.earning) return this.gradeMaturedEarn(this.earning, t);
    const H = this.gradeHorizonSec;
    const rows = this.db
      .prepare(
        `SELECT c.id, c.seq, c.ts, c.s, c.chosen, c.snapshot_json, c.evaluation_json, c.receipt_seq, m.state_json AS mark_state
         FROM cycles c
         LEFT JOIN grades g ON g.cycle_id = c.id
         LEFT JOIN book_marks m ON m.run_id = c.run_id AND m.ts = c.ts
         WHERE c.run_id = ? AND g.cycle_id IS NULL AND c.ts + ? <= ?
           AND json_valid(c.evaluation_json) AND json_extract(c.evaluation_json, '$.holdId') IS NOT NULL
         ORDER BY c.seq`,
      )
      .all(this.runId, H, t) as Array<{ id: string; seq: number; ts: number; s: number; chosen: string; snapshot_json: string; evaluation_json: string; receipt_seq: number | null; mark_state: string | null }>;
    let n = 0;
    for (const r of rows) {
      if (this.gradeFailures.has(r.id)) continue;
      try {
        const evaluation = JSON.parse(r.evaluation_json) as Evaluation;
        const snap = JSON.parse(r.snapshot_json) as { book?: BookState };
        const pool = snapshotPoolParams(snap);
        if (!snap.book || !pool) throw new Error('snapshot lacks the book or the pool parameters');
        const t0 = r.ts;
        const t1 = t0 + H;
        const [swaps, v1VolumesUsd, S_end] = await Promise.all([this.source.swapsBetween(t0, t1), this.source.v1VolumesBetween(t0, t1), this.source.priceAt(t1)]);
        const unmanagedState = r.mark_state ? parseLedgerState(JSON.parse(r.mark_state)).unmanaged : undefined;
        const grade = gradeDecision({
          evaluation,
          chosenId: r.chosen,
          holdTokens: holdTokensAt(snap.book, r.s),
          ...(unmanagedState ? { unmanagedState } : {}),
          realized: {
            swaps,
            v1VolumesUsd,
            v1PoolLraw: pool.v1PoolLraw,
            S_end,
            feeRate: pool.feeRate,
            lpShare: pool.lpShare,
            v1FeeRate: pool.v1FeeRate,
            v1LpShare: pool.v1LpShare,
            exitCheck: { startTs: t0, stepSec: STEP_5M },
          },
        });
        const json: GradeJson = {
          ...grade,
          horizonSec: H,
          path: { S0: r.s, S_end, swaps: swaps.length, v1VolumeUsd: v1VolumesUsd.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0) },
        };
        this.db
          .prepare(
            `INSERT INTO grades (cycle_id, run_id, graded_at, horizon_end, chosen, chosen_realized_usd, hold_realized_usd, unmanaged_realized_usd,
               best_hindsight_id, best_hindsight_usd, regret_usd, forecast_percentile, exited_range, forecast_p_exit, json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            r.id,
            this.runId,
            t,
            t1,
            grade.chosenId,
            grade.chosenRel,
            grade.holdRel,
            finiteOrNull(grade.unmanagedRel),
            grade.bestHindsightId,
            grade.bestHindsightRel,
            grade.regret,
            finiteOrNull(grade.forecastPercentile),
            grade.hasRange ? (grade.exitedRange ? 1 : 0) : null,
            grade.hasRange ? finiteOrNull(grade.forecastPExit) : null,
            JSON.stringify(json),
          );
        n += 1;
        if (this.hooks.publishGrade) {
          try {
            await this.hooks.publishGrade(grade, { id: r.id, seq: r.seq, ts: r.ts, ...(r.receipt_seq !== null ? { receiptSeq: r.receipt_seq } : {}) });
          } catch (e) {
            this.log(`grade publication for ${r.id} failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        this.gradeFailures.add(r.id);
        this.log(`grading ${r.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return n;
  }

  // ---------------------------------------------------------------------------------------------
  // Finish
  // ---------------------------------------------------------------------------------------------

  /** Aggregate report of the run from the DB. */
  report(): RunReport {
    if (this.agentRunner) return this.agentRunner.report();
    const db = this.db;
    const id = this.runId;
    const c = db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(action = 'EXECUTE'), 0) AS executed, COALESCE(SUM(triggered), 0) AS triggered, MIN(ts) AS first, MAX(ts) AS last,
           COALESCE(SUM(CASE WHEN json_valid(policy_json) AND json_extract(policy_json, '$.blockedExecute') = 1 THEN 1 ELSE 0 END), 0) AS blocked
         FROM cycles WHERE run_id = ?`,
      )
      .get(id) as { n: number; executed: number; triggered: number; first: number | null; last: number | null; blocked: number };
    const src = db
      .prepare(`SELECT json_extract(decision_json, '$.source') AS source, COUNT(*) AS n FROM cycles WHERE run_id = ? AND json_valid(decision_json) GROUP BY source`)
      .all(id) as Array<{ source: string | null; n: number }>;
    const count = (s: string) => src.find((x) => x.source === s)?.n ?? 0;
    const marks = db.prepare('SELECT ts, nav_usd, in_range FROM book_marks WHERE run_id = ? ORDER BY ts').all(id) as Array<{ ts: number; nav_usd: number; in_range: number | null }>;
    let peak = -Infinity;
    let maxDd = 0;
    for (const m of marks) {
      peak = Math.max(peak, m.nav_usd);
      maxDd = Math.max(maxDd, peak - m.nav_usd);
    }
    const ir = marks.filter((m) => m.in_range !== null);
    if (this.earning) return this.earnReport(c, count, marks, maxDd, ir);
    const lastMark = db.prepare('SELECT ts, s FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(id) as { ts: number; s: number } | undefined;
    let final: RunReport['final'] = null;
    if (lastMark && this.ledger) {
      const { inRange: _ir, ...rest } = markLedger(this.ledger, lastMark.s, lastMark.ts);
      final = rest;
    }
    const grades = (db.prepare('SELECT json FROM grades WHERE run_id = ?').all(id) as Array<{ json: string }>).flatMap((g) => {
      try {
        const j = JSON.parse(g.json) as DecisionGrade;
        return [{ ...j, forecastPercentile: j.forecastPercentile ?? Number.NaN }];
      } catch {
        return [];
      }
    });
    return {
      runId: id,
      mode: this.mode,
      cycles: c.n,
      executed: c.executed,
      triggered: c.triggered,
      decisionSteps: { llm: count('llm'), stub: count('stub'), fallbackHold: count('fallback-hold'), untriggered: count('untriggered'), noEvaluation: count('no-evaluation') },
      blockedExecutes: c.blocked,
      windowStart: c.first,
      windowEnd: c.last,
      final,
      timeInRange: ir.length ? ir.filter((m) => m.in_range === 1).length / ir.length : null,
      maxDrawdownUsd: marks.length ? maxDd : null,
      graded: grades.length,
      calibration: grades.length ? calibrationReport(grades) : null,
    };
  }

  private earnReport(
    c: { n: number; executed: number; triggered: number; first: number | null; last: number | null; blocked: number },
    count: (s: string) => number,
    marks: Array<{ ts: number; nav_usd: number; in_range: number | null }>,
    maxDd: number,
    ir: Array<{ in_range: number | null }>,
  ): RunReport {
    const db = this.db;
    const id = this.runId;
    const last = db.prepare('SELECT ts, s, state_json FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(id) as { ts: number; s: number; state_json: string } | undefined;
    let pm: PortfolioLedgerMark | null = null;
    let switches = 0;
    if (last) {
      try {
        const raw = JSON.parse(last.state_json) as { mark?: { R?: unknown } };
        const led = parsePortfolioLedgerState(raw);
        switches = led.switches;
        const R = typeof raw.mark?.R === 'number' ? raw.mark.R : this.lastR;
        if (R !== null && R > 0) pm = markPortfolioLedger(led, last.s, R, last.ts);
      } catch (e) {
        this.log(`report: last earning mark unreadable (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    const grades = (db.prepare('SELECT json FROM grades WHERE run_id = ?').all(id) as Array<{ json: string }>).flatMap((g) => {
      try {
        const j = JSON.parse(g.json) as EarnDecisionGrade;
        return [{ ...j, forecastPercentile: j.forecastPercentile ?? Number.NaN, forecastPExit: j.forecastPExit ?? Number.NaN }];
      } catch {
        return [];
      }
    });
    const calibration = grades.length ? earnCalibrationReport(grades) : null;
    return {
      runId: id,
      mode: this.mode,
      cycles: c.n,
      executed: c.executed,
      triggered: c.triggered,
      decisionSteps: { llm: count('llm'), stub: count('stub'), fallbackHold: count('fallback-hold'), untriggered: count('untriggered'), noEvaluation: count('no-evaluation') },
      blockedExecutes: c.blocked,
      windowStart: c.first,
      windowEnd: c.last,
      final: pm
        ? {
            ts: pm.ts,
            S: pm.S,
            navUsd: pm.navUsd,
            holdNavUsd: pm.holdNavUsd,
            unmanagedNavUsd: pm.unmanagedNavUsd,
            feesUsd: pm.feesUsd,
            unmanagedFeesUsd: pm.unmanagedFeesUsd,
            costsUsd: pm.costsUsd,
            excessVsHoldUsd: pm.excessVsHoldUsd,
            excessVsUnmanagedUsd: pm.excessVsUnmanagedUsd,
          }
        : null,
      timeInRange: ir.length ? ir.filter((m) => m.in_range === 1).length / ir.length : null,
      maxDrawdownUsd: marks.length ? maxDd : null,
      graded: grades.length,
      calibration,
      earning: { engineVersion: EARN_ENGINE_VERSION, final: pm, switches, calibration },
    };
  }

  /** Mark the run done (window_end, report_json). Returns the stored report. */
  finish(report?: unknown): unknown {
    const rep = report ?? this.report();
    const lastTs = this.agentRunner ? this.agentRunner.lastCycleTs : this.lastCycleTs;
    this.db.prepare(`UPDATE runs SET status = 'done', window_end = ?, report_json = ? WHERE id = ?`).run(lastTs, JSON.stringify(rep), this.runId);
    return rep;
  }

  /** Mark the run failed. */
  fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    const lastTs = this.agentRunner ? this.agentRunner.lastCycleTs : this.lastCycleTs;
    this.db.prepare(`UPDATE runs SET status = 'failed', window_end = ?, report_json = ? WHERE id = ?`).run(lastTs, JSON.stringify({ error: msg.slice(0, 500) }), this.runId);
  }
}
