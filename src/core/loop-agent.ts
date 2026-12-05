/**
 * AGENT MODE in the shared loop (research/17 §2–§3; types in src/agentic/contract.ts). `LoopOptions.earning.decider`
 * = 'engine' | 'agent' runs the earn-1.1.0 path for the whole run; the AgentLoop (src/core/loop.ts) delegates
 * `stepTo` / `gradeUntil` / report / resume to the `AgentModeRunner` below. No decider = the earn-1.0.0 earning path,
 * unchanged; no `earning` = the base agent, unchanged.
 *
 * Cadence (`stepTo(t)` on the 5-minute grid):
 *   HOURLY CYCLE (every cycleSec, grid anchored at the first cycle): pot ledger to t → market + policy inputs (30-day
 *     history, incentives) → pre-decision gate → standing rules (as at a check) → engine policy choice (chooseEnginePolicy
 *     on the pot after the fires) → triggers = the cheap ones + SWITCH (engine choice ≠ HOLD and not already held: the
 *     pot's legs and, for a rule choice, an ACTIVE rule of the same kind/width already cover it — `heldInShape`) +
 *     NEAR_TIE (another passing, not-held menu variant beats HOLD by more than the $0.5 buffer floor and is within
 *     `nearTieUsd` of the choice) → session when triggered → one `cycles` row (triggered or not) + mark + receipt v2.
 *   5-MINUTE CHECK (between cycles): pot ledger to t (prices only) → standing rules → cheap triggers: OUT_OF_RANGE
 *     (a held V2 band out of range with no ACTIVE rule on its pool; once per band), LARGE_MOVE (|ΔS| or |ΔR| ≥ largeMovePct
 *     since the last session), MANDATE_DRIFT (onset, with the call-policy hysteresis), EPOCH_CHANGE (LARI epoch ≠ the
 *     last session's), RULE_EXPIRING (an ACTIVE rule crosses < 6 h to expiry; once per rule version), RULE_EXPIRED,
 *     RULE_SUSPENDED (auto-suspend at a fire), ANOMALY (onset of a hook anomaly), HEARTBEAT (no session for 6 h) →
 *     a triggered check is an 'early' cycle: market + inputs + engine choice at t → session → cycles row.
 *   STANDING RULES (each ACTIVE rule on its own check grid, RuleFactsTracker + the pure `ruleStep`): 'recentre' → the
 *     ruled leg rebuilt centred at the same fracNav with every other leg kept (`buildTarget` opts.keep) → pre-decision
 *     gate + policy dry run (the per-action cap routes to co-sign) → applied (replay) / hooks.execute (live) →
 *     recordRuleFire (RULE_FIRE; auto-suspend) + a RULE episode (EpisodeKind 'RULE': the memory reader's rule stats
 *     read those) + its own `cycles` row ('rule-fire') + receipt v2; a blocked fire (gate) writes nothing and retries;
 *     'exit' (INCENTIVE_LOW / STOP_LOSS) → the leg exited the same way, the rule retired; EXPIRED → the rule stops
 *     re-centring (the leg stays static) and RULE_EXPIRED triggers a session.
 *   SESSION: prepareSession (memory maintenance, frozen head, digest, reader) → assembleSessionSnapshot → decider:
 *     'engine' = the engine choice (no LLM; HOLD when already held, renewing the held rule), 'agent' = runSession with
 *     createToolImpls, tools run 'direct' by default (budget: LlmBudget per request — construct it with the loop clock
 *     in replay — + `maxSessionsPerDay` per UTC day of t → HOLD_BUDGET without a call; a forced HOLD stays HOLD) → an accepted
 *     PROPOSE is executed (pre-decision gate; validation's policy dry run; requiresCosign: replay = co-sign assumed
 *     granted at once and counted, live = hooks.execute decides) → rules on exited pools retired → applyMemoryOps →
 *     registerRule → EPISODE (agent: SESSION, engine: AUTO) → llm_sessions + session_steps (agent).
 *   GRADING: every session / rule-fire cycle at day 1 and day 7 (gradeSession: what was executed — a HOLD keeps the
 *     ACTIVE rule running — vs the engine choice vs a static HOLD, on the realized path, rules executed by ruleStep; a
 *     fire's spec is rebuilt with its kept legs) → grades rows `<cycleId>:d1|:d7` + OUTCOME memory events (+ pooled
 *     component sums). Needs a synchronous realize source (replay: the earning source; live: `earning.gradeSource`).
 *   RECEIPTS v2: built for every row (decision_json.receipt); published through `hooks.publishReceiptV2` when present.
 *
 * Persisted shapes (same tables as the earning path):
 *   runs.params_json      earning-path keys + engineVersion 'earn-1.1.0' + earning.decider + agent { … }
 *   cycles.snapshot_json  CompactSessionSnapshot (replay) / SessionSnapshot (live) of the session or cycle (cycle
 *                         snapshots use sessionId '<run>:C<seq>'); rule fires: AgentFireSnapshot; snapshot_hash = the
 *                         full snapshot's hash.
 *   cycles.evaluation_json  EnginePolicyChoice (incl. menu) | AgentFireEvaluation
 *   cycles.decision_json  AgentDecisionJson (mode 'agent', kind 'cycle'|'session'|'rule-fire', trigger, outcome =
 *                         SessionOutcome with a validation summary, execution, memory, grade inputs, agentState, receipt)
 *   cycles.policy_json    CyclePolicyJson-like { policy, pass, inputs, pre, action?, blockedExecute, blockedBy?, anomalies }
 *   book_marks.state_json the PortfolioLedgerState + `mark` extras (as the earning path; one row per ts, last wins)
 *   llm_sessions / session_steps  one row per transcript record (see `sessionStepRows`; chainHead of the rows =
 *                         transcript_hash); latencies are zeroed outside live
 *   hooks.execute         `AgentExecuteRequest` (mode 'agent', decider, kind 'session' | 'rule-fire', …, requiresCosign)
 *   grades.json           AgentGradeJson
 */
import { utcDay } from '../agent/budget.ts';
import { cosignPolicy, isCosignPolicy, type OwnerSigningMode } from '../config/owner-signing.ts';
import { DEFAULT_DRIFT_TOLERANCE, mandateDrifted, potInRange } from '../agent/callpolicy.ts';
import { emptyUsage } from '../agent/llm/types.ts';
import {
  AGENT_ENGINE_VERSION,
  DEFAULT_APPETITE,
  DEFAULT_SESSION_LIMITS,
  RISK_BUDGETS,
  type ActiveRule,
  type AgentDecision,
  type EnginePolicyChoice,
  type PolicySimRow,
  type RiskAppetite,
  type RiskBudget,
  type RuleAction,
  type RuleFacts,
  type SessionLimits,
  type SessionOutcome,
  type SessionSnapshot,
  type StandingRule,
  type TargetLeg,
  type TargetSpec,
  type ToolLoopProvider,
  type ValidationResult,
} from '../agentic/contract.ts';
import { currentLegs, createToolImpls } from '../agentic/impls.ts';
import {
  activeRules as memActiveRules,
  applyMemoryOps,
  computeFingerprint,
  familyOf,
  maintainRules,
  MemoryStore,
  prepareSession,
  recordRuleFire,
  registerRule,
  retireRule as memRetireRule,
  type Forecast,
  type MemoryMode,
  type OutcomeInput,
} from '../agentic/memory/index.ts';
import { runSession, type RunSessionOptions, type SessionBudget, type SessionRunResult } from '../agentic/session/loop.ts';
import type { TranscriptRecord } from '../agentic/session/transcript.ts';
import { jcs } from '../agentic/session/canonical.ts';
import {
  assembleSessionSnapshot,
  compactSessionSnapshot,
  enginePolicySnapshot,
  loadPolicyInputs,
  loadPolicyInputsAsync,
  marketBrief,
  snapshotHash as fullSnapshotHash,
  type AsyncSnapshotSource,
  type PolicyInputs,
  type SnapshotSource,
} from '../agentic/snapshot.ts';
import { epochAt } from '../data/incentives.ts';
import { getPool } from '../data/pools.ts';
import { LookaheadError } from '../data/source.ts';
import type { AssetAmounts, PoolKey, PortfolioMarket, PortfolioState, V2PoolKey } from '../earn/contract.ts';
import { advancePortfolioLedger, applyPortfolioTarget, clonePortfolioLedger, initPortfolioLedger, markPortfolioLedger, parsePortfolioLedgerState, seedV2StateFromRealized, withPortfolioMarket, type PortfolioLedgerMark, type PortfolioLedgerState } from '../earn/ledger.ts';
import { createEarnPolicyEngine, policyGateDryRun, type EarnPolicyEngine } from '../earn/policy/index.ts';
import { gradeSession as gradeSessionWith, type RealizeSource, type SessionGrade } from '../earn/policy/realize.ts';
import { beyondPctOf, RuleFactsTracker, type RuleTrackerState } from '../earn/policy/rules.ts';
import { realizableBand } from '../earn/policy/targets.ts';
import { ENGINE_BUFFER_FLOOR_USD, engineMenu } from '../earn/policy/engine-policy.ts';
import { huBookOf, mandateCheck, navUsd, positionAmounts, priceOf, valueUsd } from '../earn/portfolio.ts';
import { buildReceiptV2, type ReceiptV2, type ReceiptV2Fields } from '../ledger/receipts-v2.ts';
import { hashObject, sha256Hex } from '../lib/hash.ts';
import type { PolicyConfig } from '../policy/config.ts';
import { formatPolicy, type PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';
import { anomaliesFrom, dataFailurePreDecision, replayPreDecision } from './context.ts';
import { earnMarkStateJson, markInRange, type ResolvedEarning } from './loop-earn.ts';
import type { BookStart, CycleSummary, CyclePolicyJson, CycleRailJson, ExecuteResult, LoopHooks, LoopMode, RunReport } from './loop.ts';

export type AgentDecider = 'engine' | 'agent';

// ───────────────────────────────────────── options ─────────────────────────────────────────

/** Trigger thresholds of agent-mode runs (research/17 §2). */
export interface AgentTriggerConfig {
  /** No session for this long → HEARTBEAT (0 disables). Default 6 h. */
  heartbeatSec: number;
  heartbeatSlackSec: number;
  /** |ΔS| or |ΔR| since the last session, % → LARGE_MOVE. Default 3. */
  largeMovePct: number;
  /** An ACTIVE rule expiring within this many seconds → RULE_EXPIRING (once per rule version). Default 6 h. */
  ruleExpiringSec: number;
  /** NEAR_TIE: a passing menu variant within this many USD (7-day mean) of the engine choice. Default 0.5. */
  nearTieUsd: number;
  /** Mandate-drift hysteresis (share points). Default 0.05 (as the call policy). */
  driftTolerance: number;
  onSwitch: boolean;
  onNearTie: boolean;
  onOutOfRange: boolean;
  onLargeMove: boolean;
  onMandateDrift: boolean;
  onEpochChange: boolean;
  onRuleEvents: boolean;
  onAnomaly: boolean;
}

export const DEFAULT_AGENT_TRIGGERS: Readonly<AgentTriggerConfig> = Object.freeze({
  heartbeatSec: 21_600,
  heartbeatSlackSec: 60,
  largeMovePct: 3,
  ruleExpiringSec: 6 * 3600,
  nearTieUsd: 0.5,
  driftTolerance: DEFAULT_DRIFT_TOLERANCE,
  onSwitch: true,
  onNearTie: true,
  onOutOfRange: true,
  onLargeMove: true,
  onMandateDrift: true,
  onEpochChange: true,
  onRuleEvents: true,
  onAnomaly: true,
});

/** LoopOptions.earning fields of an agent-mode run (absent `decider` = the earn-1.0.0 path, unchanged). */
export interface AgentEarningOptions {
  /** 'engine' = the earn-1.1.0 engine policy decides (no LLM); 'agent' = an LLM session validated by earn-1.1.0. */
  decider?: AgentDecider;
  /** Weekly risk appetite → RISK_BUDGETS (default 'balanced'). */
  risk?: RiskAppetite;
  /** decider 'agent': the tool-loop provider (scripted in tests / verify). */
  provider?: ToolLoopProvider | null;
  /** decider 'agent': USD budget per request (LlmBudget: daily cap, reserve → settle). */
  budget?: SessionBudget | null;
  /** decider 'agent': sessions per UTC day of the loop time (beyond → HOLD_BUDGET without a call). Default 24. */
  maxSessionsPerDay?: number;
  limits?: Partial<SessionLimits>;
  maxMemoryCalls?: number;
  /** Static-prefix cache TTL (default '1h' replay, '5m' live). */
  staticCacheTtl?: '5m' | '1h';
  /** Tool runner (default 'direct'; 'agent-kit' runs the tools through the Hedera Agent Kit plugin). */
  invoker?: RunSessionOptions['invoker'];
  /** Memory mode of the sessions (default 'full'). */
  memoryMode?: MemoryMode;
  /** Autonomy cap (USD notional) above which execution needs the owner co-sign (default policy.perActionMaxUsd). */
  autonomyCapUsd?: number;
  /** Owner-signing mode of the run (src/config/owner-signing.ts): executed co-signed actions get policy COSIGN (manual) or COSIGN:AUTO. Default manual. */
  ownerSigning?: OwnerSigningMode;
  triggers?: Partial<AgentTriggerConfig>;
  /** The earn-1.1.0 engine (default createEarnPolicyEngine(); tests pass a cheaper simulator). */
  policyEngine?: EarnPolicyEngine;
  /** Synchronous source for the session snapshot (default: the earning source when it has the sync methods). */
  snapshotSource?: SnapshotSource;
  /** Synchronous source for realized grading (default: the earning source when it has the sync methods). */
  gradeSource?: RealizeSource;
  codeVersion?: string | null;
}

// ───────────────────────────────────────── pure helpers ─────────────────────────────────────────

const POOL_ORDER: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];

/** Human label of a decision (real keys; anonymized by the memory views): HOLD | RESERVE | `v2:2/W1.2/F25+v1:156/F25/R`. */
export function specLabel(decision: 'HOLD' | 'PROPOSE', target: TargetSpec | null, rule: StandingRule | null): string {
  if (decision === 'HOLD' || !target) return 'HOLD';
  const u = target.idleUsdShare;
  const idle = u !== undefined && u !== null ? `~U${Math.round(u * 1000) / 10}` : '';
  if (target.legs.length === 0) return `RESERVE${idle}`;
  const legs = [...target.legs].sort((a, b) => POOL_ORDER.indexOf(a.pool) - POOL_ORDER.indexOf(b.pool));
  const body = legs.map((l) => `${l.pool}${l.widthPct === null ? '' : `/W${l.widthPct}`}/F${Math.round(l.fracNav * 1000) / 10}`).join('+') + idle;
  return rule ? `${body}/${rule.kind === 'recentre' ? 'R' : 'S'}${rule.pool === legs[0]?.pool ? '' : `@${rule.pool}`}` : body;
}

/** Log-width tolerance of "the same band width" (≈ 1.5 tick spacings). */
function widthTolerance(pool: V2PoolKey): number {
  const spacing = getPool(pool).tickSpacing ?? 1;
  return 1.5 * spacing * Math.log(1.0001);
}

/** Relative size tolerance of "the same leg size" (leg values drift with prices between decisions). */
export const HELD_FRAC_TOL = 0.2;

/**
 * True when the pot already holds `target` (+ `rule`) in shape: the same pools, V2 legs of the same band width (the
 * realizable width of the spec at the leg's own centre, ±1.5 tick spacings in log terms), sizes within ±20%, no other
 * leg, and — for a rule — an ACTIVE rule on that pool of the same kind and width. Band centring is not compared: a
 * re-centre is the rule's job, not a SWITCH.
 */
export function heldInShape(target: TargetSpec, rule: StandingRule | null, pot: PortfolioState, market: PortfolioMarket, rules: readonly Pick<ActiveRule, 'rule' | 'status'>[]): boolean {
  const legs = currentLegs(pot, market);
  if (legs.length !== target.legs.length) return false;
  for (const l of target.legs) {
    const cur = legs.find((x) => x.pool === l.pool);
    if (!cur) return false;
    if (Math.abs(cur.fracNav - l.fracNav) > HELD_FRAC_TOL * l.fracNav) return false;
    if (l.widthPct === null) {
      if (cur.widthPct !== null) return false;
      continue;
    }
    const pos = pot.positions.find((p) => p.pool === l.pool && p.kind === 'V2' && p.L > 0);
    if (!pos || pos.kind !== 'V2') return false;
    const rb = realizableBand(pos.pool, Math.sqrt(pos.Pa * pos.Pb), l.widthPct);
    if (typeof rb === 'string') return false;
    if (Math.abs(Math.log(pos.Pb / pos.Pa) - Math.log(rb.Pb / rb.Pa)) > widthTolerance(pos.pool)) return false;
  }
  if (rule) {
    // a SUSPENDED rule with the same shape counts as held: re-registering the identical rule cannot revive it (its
    // fire history carries over), so asking for a switch would only churn sessions until the rule expires
    const r = rules.find((x) => (x.status === 'ACTIVE' || x.status === 'SUSPENDED') && x.rule.pool === rule.pool);
    if (!r || r.rule.kind !== rule.kind || r.rule.widthPct !== rule.widthPct) return false;
  }
  return true;
}

/** SWITCH: the engine wants a change the pot does not already hold. */
export function engineWantsSwitch(choice: EnginePolicyChoice, pot: PortfolioState, market: PortfolioMarket, rules: readonly Pick<ActiveRule, 'rule' | 'status'>[]): boolean {
  if (choice.decision !== 'PROPOSE' || !choice.target) return false;
  return !heldInShape(choice.target, choice.rule, pot, market, rules);
}

/**
 * NEAR_TIE (executable, as the call policy's): a passing menu variant other than HOLD and the engine's choice, not
 * already held, that beats HOLD by more than the buffer floor ($0.5) and is within `tieUsd` of the choice's 7-day mean
 * (USD at NAV). Returns the variant id or null.
 */
export function engineNearTie(choice: EnginePolicyChoice, nav: number, tieUsd: number, isHeld: (id: string) => boolean = () => false): string | null {
  const usd = (pct: number) => (pct * nav) / 100;
  const hold = choice.menu.find((m) => m.id === 'HOLD');
  const holdUsd = hold ? usd(hold.meanPctNav) : 0;
  const choiceUsd = usd(choice.meanPctNav);
  let best: { id: string; v: number } | null = null;
  for (const m of choice.menu) {
    if (m.id === 'HOLD' || m.id === choice.id || !m.pass) continue;
    const v = usd(m.meanPctNav);
    if (!(v - holdUsd > ENGINE_BUFFER_FLOOR_USD)) continue;
    if (v < choiceUsd - tieUsd) continue;
    if (isHeld(m.id)) continue;
    if (!best || v > best.v) best = { id: m.id, v };
  }
  return best ? best.id : null;
}

export function navOf(pot: PortfolioState, S: number, R: number): number {
  return navUsd(pot, S, R);
}

/** Spec of a standing-rule fire: every current leg listed (others kept untouched), the ruled leg re-centred or dropped. */
export function ruleFireSpec(pot: PortfolioState, market: PortfolioMarket, rule: StandingRule, action: RuleAction): { spec: TargetSpec; keep: PoolKey[] } | null {
  const legs = currentLegs(pot, market);
  const ruled = legs.find((l) => l.pool === rule.pool);
  if (!ruled) return null;
  const others: TargetLeg[] = legs.filter((l) => l.pool !== rule.pool);
  const keep = others.map((l) => l.pool);
  if (action.kind === 'recentre') return { spec: { legs: [...others, { pool: rule.pool, widthPct: rule.widthPct, fracNav: ruled.fracNav }] }, keep };
  if (action.kind === 'exit') return { spec: { legs: others }, keep };
  return null;
}

/** The decision form of an engine choice. */
export function engineDecisionOf(choice: EnginePolicyChoice): AgentDecision {
  return {
    decision: choice.decision,
    target: choice.target,
    rule: choice.rule,
    justification: choice.reason.slice(0, 300),
    cites: [],
    confidence: 'medium',
    memory: null,
  };
}

/** A validation summary for decision_json (no sim paths, no target state). */
export interface ValidationSummary {
  accepted: boolean;
  codes: string[];
  forModel: Record<string, unknown>;
  risk: ValidationResult['risk'] | null;
  mandate: ValidationResult['mandate'] | null;
  policy: ValidationResult['policy'] | null;
  costUsd: number | null;
  requiresCosign: boolean;
  simRows: Array<Pick<PolicySimRow, 'id' | 'excessUsd' | 'day1Usd' | 'vsHold' | 'componentsUsd'>> | null;
}

export function summarizeValidation(v: ValidationResult | null): ValidationSummary | null {
  if (!v) return null;
  return {
    accepted: v.accepted,
    codes: [...v.codes],
    forModel: v.forModel,
    risk: v.risk ?? null,
    mandate: v.mandate ?? null,
    policy: v.policy ?? null,
    costUsd: v.costUsd ?? null,
    requiresCosign: v.requiresCosign === true,
    simRows: v.sim ? v.sim.rows.map((r) => ({ id: r.id, excessUsd: r.excessUsd, day1Usd: r.day1Usd, componentsUsd: r.componentsUsd, ...(r.vsHold ? { vsHold: r.vsHold } : {}) })) : null,
  };
}

/** A SessionOutcome for an engine-decided session (no LLM). */
export function engineOutcome(sessionId: string, decision: AgentDecision, validation: ValidationResult | null): SessionOutcome {
  return {
    sessionId,
    end: decision.decision === 'HOLD' ? 'HOLD' : 'ACCEPTED',
    decision,
    validation,
    transcriptHash: '',
    toolRoot: '',
    promptVersion: '',
    provider: 'stub',
    model: `engine-${AGENT_ENGINE_VERSION}`,
    requests: 0,
    toolCalls: 0,
    usage: emptyUsage(),
    costUsd: 0,
  };
}

export const utcDayOf = (tSec: number): string => utcDay(tSec * 1000);

export function riskBudgetOf(appetite: RiskAppetite | undefined): RiskBudget {
  return RISK_BUDGETS[appetite ?? DEFAULT_APPETITE];
}

/** Receipt decision field: HOLD | PROPOSE:<hash(target, rule)> | RULE:<id>:<recentre|exit>:<hash>. */
export function receiptDecision(d: { kind: 'hold' } | { kind: 'propose'; target: TargetSpec; rule: StandingRule | null } | { kind: 'rule'; ruleId: string; action: 'recentre' | 'exit'; target: TargetSpec; rule: StandingRule }): string {
  if (d.kind === 'hold') return 'HOLD';
  const h = hashObject({ target: d.target, rule: d.rule });
  return d.kind === 'propose' ? `PROPOSE:${h}` : `RULE:${d.ruleId}:${d.action}:${h}`;
}

/**
 * session_steps rows of a transcript: one row per chained record (idx = record position, 0 = header) with
 * content_json = jcs(record) (verify: chainHead over the parsed rows = llm_sessions.transcript_hash) and content_hash =
 * sha256(content_json). kind: header → 'briefing' (args_json = jcs({ briefing })), request / response / control →
 * 'model' (response args_json = jcs(the private response: verbatim content, raw, rawBody, latencyMs) — what a replay
 * script needs), tool → 'tool_result' | 'terminal' (args_json = jcs(input)), validation → 'validation', outcome →
 * 'terminal'. deterministic = 1 for records verify recomputes (tool, validation, outcome, control).
 */
export interface SessionStepRow {
  idx: number;
  kind: 'briefing' | 'model' | 'tool_result' | 'terminal' | 'validation';
  tool: string | null;
  toolUseId: string | null;
  argsJson: string | null;
  contentJson: string;
  contentHash: string;
  deterministic: 0 | 1;
}

export function sessionStepRows(run: Pick<SessionRunResult, 'transcript' | 'briefing'>, opts: { keepLatency?: boolean } = {}): SessionStepRow[] {
  const responses = new Map(run.transcript.priv.responses.map((r) => [r.n, r]));
  return run.transcript.records.map((rec: TranscriptRecord, idx): SessionStepRow => {
    const contentJson = jcs(rec);
    const base = { idx, tool: null, toolUseId: null, argsJson: null, contentJson, contentHash: sha256Hex(contentJson) };
    switch (rec.type) {
      case 'header':
        return { ...base, kind: 'briefing', argsJson: jcs({ briefing: run.briefing }), deterministic: 0 };
      case 'request':
        return { ...base, kind: 'model', deterministic: 0 };
      case 'response': {
        const p = responses.get(rec.n);
        return { ...base, kind: 'model', argsJson: p ? jcs({ content: p.content, raw: p.raw, rawBody: p.rawBody, latencyMs: opts.keepLatency ? p.latencyMs : 0 }) : null, deterministic: 0 };
      }
      case 'control':
        return { ...base, kind: 'model', deterministic: 1 };
      case 'tool':
        return { ...base, kind: rec.terminal ? 'terminal' : 'tool_result', tool: rec.name, toolUseId: rec.toolUseId, argsJson: jcs(rec.input ?? null), deterministic: 1 };
      case 'validation':
        return { ...base, kind: 'validation', deterministic: 1 };
      case 'outcome':
        return { ...base, kind: 'terminal', deterministic: 1 };
    }
  });
}

// ───────────────────────────────────────── runtime state ─────────────────────────────────────────

/** A rule leg at its start (running excess vs the leg benchmark: the start tokens, SAUCE counted as HBAR at R0). */
export interface LegStart {
  amounts: AssetAmounts;
  S0: number;
  R0: number;
  nav0: number;
}

/** Loop state that is not in the ledger or the memory log (persisted in every cycles row: decision_json.agentState). */
export interface AgentRuntimeState {
  v: 1;
  sessions: number;
  sessionsDay: { day: string; n: number };
  lastSession: { ts: number; S: number; R: number; epoch: number | null } | null;
  drift: boolean | null;
  uncoveredOut: string[];
  anomalies: string[];
  expiringSeen: string[];
  trackers: Array<{ id: string; version: number; startTs: number; state: RuleTrackerState; leg0: LegStart | null }>;
  turnover: { day: string; usd: number };
  sigmaS: number[];
  sigmaR: number[];
  /** The latest engine choice (rule-fire counterfactual). */
  lastEngine: { t: number; label: string; decision: 'HOLD' | 'PROPOSE'; target: TargetSpec | null; rule: StandingRule | null; held: boolean } | null;
  /** Modeled incentive USD/day per $1k at ±1.2% by pool, from the latest policy inputs (rule incentive facts). */
  incentivePer1k: Partial<Record<PoolKey, number>>;
  lastRejected: Array<[string, string | null, string]>;
  counters: { cosignRequired: number; fires: number; firesBlocked: number; sessions: number; llmCostUsd: number };
}

export function initialAgentState(): AgentRuntimeState {
  return {
    v: 1,
    sessions: 0,
    sessionsDay: { day: '', n: 0 },
    lastSession: null,
    drift: null,
    uncoveredOut: [],
    anomalies: [],
    expiringSeen: [],
    trackers: [],
    turnover: { day: '', usd: 0 },
    sigmaS: [],
    sigmaR: [],
    lastEngine: null,
    incentivePer1k: {},
    lastRejected: [],
    counters: { cosignRequired: 0, fires: 0, firesBlocked: 0, sessions: 0, llmCostUsd: 0 },
  };
}

interface RuntimeRule {
  id: string;
  version: number;
  rule: StandingRule;
  createdTs: number;
  expiresTs: number;
  status: 'ACTIVE' | 'SUSPENDED' | 'EXPIRED';
  tracker: RuleFactsTracker;
  leg0: LegStart | null;
}

/** hooks.execute payload of an agent-mode action (session decision or standing-rule fire). */
export interface AgentExecuteRequest {
  mode: 'agent';
  decider: AgentDecider;
  kind: 'session' | 'rule-fire';
  cycleId: string;
  seq: number;
  t: number;
  decision: AgentDecision | { ruleId: string; version: number; action: 'recentre' | 'exit'; reason: string | null; spec: TargetSpec; keep: PoolKey[] };
  validation: ValidationSummary | null;
  pot: PortfolioState;
  target: PortfolioState;
  costUsd: number;
  notionalUsd: number;
  S: number;
  R: number;
  /** Above the autonomy cap / per-action cap: the executor must take the owner co-sign path. */
  requiresCosign: boolean;
}

export const isAgentExecuteRequest = (x: unknown): x is AgentExecuteRequest => !!x && typeof x === 'object' && (x as { mode?: unknown }).mode === 'agent';

/** Grade inputs stored with a session / rule-fire cycle (decision_json.grade). */
export interface AgentGradeInput {
  kind: 'session' | 'rule-fire';
  t: number;
  pot: PortfolioState;
  episodeId: string | null;
  chosen: { label: string; decision: 'HOLD' | 'PROPOSE'; target: TargetSpec | null; rule: StandingRule | null; keep: PoolKey[] | null; forecast: Pick<PolicySimRow, 'excessUsd' | 'day1Usd' | 'componentsUsd'> | null };
  engine: { label: string; decision: 'HOLD' | 'PROPOSE'; target: TargetSpec | null; rule: StandingRule | null };
}

/** grades.json of an agent-mode grade. */
export interface AgentGradeJson {
  kind: 'session' | 'rule-fire';
  day: 1 | 7;
  horizonSec: number;
  chosen: string;
  engine: string;
  chosenRel: number;
  engineRel: number;
  holdRel: number;
  chosenPctNav: number;
  deviationValue: number;
  regret: number;
  forecastPct: number | null;
  best: string;
  components: { fees: number; incentives: number; staking: number; costs: number; priceEffect: number };
  forecastComponents: { fees: number; incentives: number } | null;
  recentres: number;
  exits: number;
  exitReason: string | null;
}

/** CycleSummary.agent extras. */
export interface AgentCycleExtras {
  decider: AgentDecider;
  kind: 'cycle' | 'session' | 'rule-fire';
  R: number;
  sessionId: string | null;
  trigger: string[];
  engineChoice: string | null;
  end: string | null;
  decision: string;
  executed: boolean;
  requiresCosign: boolean;
  fires: Array<{ ruleId: string; action: string; executed: boolean; cycleId: string }>;
  timings: { engineMs: number; sessionMs: number; inputsMs: number };
}

export interface AgentReportExtras {
  decider: AgentDecider;
  engineVersion: typeof AGENT_ENGINE_VERSION;
  sessions: number;
  sessionsByTrigger: Record<string, number>;
  decisions: Record<string, number>;
  ends: Record<string, number>;
  fires: number;
  firesBlocked: number;
  cosignRequired: number;
  llmCostUsd: number;
  grades: { day1: number; day7: number; meanDeviation1Usd: number | null; meanDeviation7Usd: number | null };
}

export type { SessionSnapshot, ToolLoopProvider, SessionBudget, SessionLimits };
export { mandateDrifted, potInRange };

// ───────────────────────────────────────── the runner ─────────────────────────────────────────

/** What the AgentLoop hands to the runner (its resolved options). */
export interface AgentRunnerContext {
  db: DB;
  runId: string;
  mode: LoopMode;
  policy: PolicyConfig;
  hooks: LoopHooks;
  cycleSec: number;
  checkSec: number;
  storeFullSnapshot: boolean;
  bookStart: BookStart;
  earning: ResolvedEarning;
  agent: AgentEarningOptions;
}

const DAY = 86_400;
const SIGMA_KEEP = 500;

const hasSnapshotSync = (x: unknown): x is SnapshotSource =>
  !!x && typeof (x as SnapshotSource).portfolioMarketSync === 'function' && typeof (x as SnapshotSource).realizedBetweenSync === 'function';
const hasRealizeSync = (x: unknown): x is RealizeSource =>
  !!x && typeof (x as RealizeSource).pricesAtSync === 'function' && typeof (x as RealizeSource).realizedBetweenSync === 'function';

const r6 = (x: number): number => (Number.isFinite(x) ? Number(x.toPrecision(6)) : x);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** σ over the last 24 hourly log returns (√Σr²). */
function sigma24h(hourly: readonly number[]): number {
  const xs = hourly.slice(-24);
  return Math.sqrt(xs.reduce((a, b) => a + (Number.isFinite(b) ? b * b : 0), 0));
}

interface FireRecord {
  ruleId: string;
  action: 'recentre' | 'exit';
  executed: boolean;
  cycleId: string;
}

interface DecisionInputs {
  t: number;
  kind: 'scheduled' | 'early';
  graded: number;
  inputs: PolicyInputs;
  pre: PreDecisionResult;
  preInputs: CyclePolicyJson['inputs'];
  anomalies: string[];
  trigger: string[];
  choice: EnginePolicyChoice;
  fires: FireRecord[];
  timings: AgentCycleExtras['timings'];
  started: number;
}

interface Executed {
  executed: boolean;
  txIds: string[];
  rail: CycleRailJson | null;
  actionGate: { pass: boolean; reasons: string[] } | undefined;
  blockedBy: CyclePolicyJson['blockedBy'] | undefined;
  status: ExecuteResult['status'] | undefined;
}

interface LlmSessionRow {
  id: string;
  n: number;
  cycleId: string;
  ts: number;
  model: string;
  promptVersion: string;
  memoryMode: MemoryMode;
  memHeadSeq: number;
  memHeadHash: string;
  digestHash: string;
  briefingHash: string;
  transcriptHash: string;
  memWriteHash: string | null;
  steps: number;
  memCalls: number;
  status: string;
  usageJson: string;
  costUsd: number;
}

interface RowArgs {
  t: number;
  seq: number;
  cycleId: string;
  cycleKind: 'scheduled' | 'early' | 'rule-fire';
  kind: 'scheduled' | 'early';
  S: number;
  R: number;
  oracleS: number | null;
  snapshotHash: string;
  snapshotJson: string;
  evaluationJson: string;
  decisionJson: Record<string, unknown>;
  policyJson: Record<string, unknown>;
  triggered: boolean;
  chosen: string;
  action: 'HOLD' | 'EXECUTE';
  ledger: PortfolioLedgerState;
  rail: CycleRailJson | null;
  receipt: Pick<ReceiptV2Fields, 'session' | 'promptVersion' | 'model' | 'transcriptHash' | 'toolRoot' | 'memWrite' | 'decision' | 'policy' | 'txIds'>;
  session: { row: LlmSessionRow; steps: SessionStepRow[] } | null;
  extras: AgentCycleExtras;
  anomalies: string[];
  graded: number;
  started: number;
  triggers: readonly string[];
}

/** Numbers the model saw in this session (briefing + tool outputs), for the memory-ops numbers rule. */
export function sessionNumbersOf(run: Pick<SessionRunResult, 'briefing' | 'transcript'>): number[] {
  const texts = [run.briefing, ...run.transcript.records.filter((r): r is Extract<TranscriptRecord, { type: 'tool' }> => r.type === 'tool').map((r) => r.output)];
  const out = new Set<number>();
  for (const tx of texts) for (const m of tx.matchAll(/-?\d+(?:\.\d+)?/g)) {
    const v = Number(m[0]);
    if (Number.isFinite(v)) out.add(v);
  }
  return [...out];
}

/**
 * Agent-mode cycle driver (one per AgentLoop of an agent-mode run). All persistent state lives in the DB (cycles,
 * book_marks, memory_events, llm_sessions/session_steps, grades) plus `AgentRuntimeState` in each cycles row.
 */
export class AgentModeRunner {
  readonly decider: AgentDecider;
  readonly risk: RiskBudget;
  readonly triggers: AgentTriggerConfig;
  readonly engine: EarnPolicyEngine;
  readonly store: MemoryStore;
  private readonly c: AgentRunnerContext;
  private readonly snapSource: SnapshotSource | null;
  private readonly gradeSource: RealizeSource | null;
  private readonly autonomyCapUsd: number;
  private readonly maxSessionsPerDay: number;
  private readonly memoryMode: MemoryMode;

  private ledger: PortfolioLedgerState | null = null;
  private st: AgentRuntimeState = initialAgentState();
  private rules = new Map<string, RuntimeRule>();
  private seq = 0;
  private anchorTs: number | null = null;
  private nextCycleTs: number | null = null;
  private lastRowTs: number | null = null;
  private lastCheckTs: number | null = null;
  private lastActionTs: number | null = null;
  private lastS: number | null = null;
  private lastR: number | null = null;
  /** Time of the previous standing-rule evaluation (live check scheduling). */
  private lastRuleEvalTs: number | null = null;
  /** Row ids written during the current step (the last one gets the final agentState). */
  private stepRows: string[] = [];
  private readonly gradeFailures = new Set<string>();

  constructor(c: AgentRunnerContext) {
    const d = c.agent.decider;
    if (d !== 'engine' && d !== 'agent') throw new Error(`AgentModeRunner: unknown decider ${String(d)}`);
    if (d === 'agent' && !c.agent.provider) throw new Error("AgentModeRunner: decider 'agent' needs earning.provider (a ToolLoopProvider)");
    this.c = c;
    this.decider = d;
    this.risk = riskBudgetOf(c.agent.risk);
    this.triggers = { ...DEFAULT_AGENT_TRIGGERS, ...(c.agent.triggers ?? {}) };
    this.engine = c.agent.policyEngine ?? createEarnPolicyEngine();
    this.store = new MemoryStore(c.db, c.runId);
    this.snapSource = c.agent.snapshotSource ?? (hasSnapshotSync(c.earning.source) ? c.earning.source : null);
    this.gradeSource = c.agent.gradeSource ?? (hasRealizeSync(c.earning.source) ? c.earning.source : null);
    this.autonomyCapUsd = c.agent.autonomyCapUsd ?? c.policy.perActionMaxUsd;
    this.maxSessionsPerDay = c.agent.maxSessionsPerDay ?? 24;
    this.memoryMode = c.agent.memoryMode ?? 'full';
  }

  /** runs.params_json.agent */
  params(): Record<string, unknown> {
    return {
      decider: this.decider,
      engineVersion: AGENT_ENGINE_VERSION,
      risk: this.risk,
      triggers: this.triggers,
      maxSessionsPerDay: this.maxSessionsPerDay,
      memoryMode: this.memoryMode,
      autonomyCapUsd: this.autonomyCapUsd,
      ownerSigning: this.c.agent.ownerSigning ?? 'manual',
      limits: { ...DEFAULT_SESSION_LIMITS, ...(this.c.agent.limits ?? {}) },
      staticCacheTtl: this.staticCacheTtl,
      provider: this.c.agent.provider ? { name: this.c.agent.provider.name, model: this.c.agent.provider.model } : null,
    };
  }

  private get staticCacheTtl(): '5m' | '1h' {
    return this.c.agent.staticCacheTtl ?? (this.c.mode === 'live' ? '5m' : '1h');
  }

  get cycleCount(): number {
    return this.seq;
  }

  get lastCycleTs(): number | null {
    return this.lastRowTs;
  }

  ledgerState(): PortfolioLedgerState | null {
    return this.ledger ? clonePortfolioLedger(this.ledger) : null;
  }

  /** A copy of the runtime state (tests / diagnostics). */
  runtimeState(): AgentRuntimeState {
    return JSON.parse(JSON.stringify(this.st)) as AgentRuntimeState;
  }

  private log(msg: string): void {
    this.c.hooks.log?.(`[agent ${this.c.runId}] ${msg}`);
  }

  // ─────────────────────────────── resume ───────────────────────────────

  /** Restore the loop state from the DB (ledger from the last mark, runtime state from the last cycles row, rules from memory). */
  restore(): void {
    const db = this.c.db;
    const agg = db.prepare('SELECT MAX(seq) AS seq, MIN(ts) AS first, MAX(ts) AS last FROM cycles WHERE run_id = ?').get(this.c.runId) as { seq: number | null; first: number | null; last: number | null };
    if (agg.seq === null || agg.first === null || agg.last === null) return;
    const mark = db.prepare('SELECT ts, state_json FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(this.c.runId) as { ts: number; state_json: string } | undefined;
    if (!mark) throw new Error(`AgentModeRunner.restore: run ${this.c.runId} has cycles but no book marks`);
    const raw = JSON.parse(mark.state_json) as { mark?: { R?: unknown } };
    this.ledger = parsePortfolioLedgerState(raw);
    const last = db.prepare('SELECT ts, s, decision_json FROM cycles WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(this.c.runId) as { ts: number; s: number; decision_json: string };
    const dj = JSON.parse(last.decision_json) as { agentState?: AgentRuntimeState };
    if (!dj.agentState || dj.agentState.v !== 1) throw new Error(`AgentModeRunner.restore: the last cycle of ${this.c.runId} has no agent state`);
    this.st = dj.agentState;
    this.seq = agg.seq;
    this.anchorTs = agg.first;
    this.lastRowTs = agg.last;
    this.lastCheckTs = agg.last;
    const lastHourly = (db.prepare(`SELECT MAX(ts) AS v FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.cycleKind') = 'scheduled'`).get(this.c.runId) as { v: number | null }).v ?? agg.first;
    this.nextCycleTs = this.nextGridAfter(lastHourly);
    this.lastActionTs = (db.prepare(`SELECT MAX(ts) AS v FROM cycles WHERE run_id = ? AND action = 'EXECUTE'`).get(this.c.runId) as { v: number | null }).v;
    this.lastS = last.s;
    this.lastR = typeof raw.mark?.R === 'number' ? raw.mark.R : null;
    this.syncRules(agg.last, this.ledger.book, { fromState: true });
  }

  private nextGridAfter(t: number): number {
    const anchor = this.anchorTs ?? t;
    return anchor + (Math.floor((t - anchor) / this.c.cycleSec) + 1) * this.c.cycleSec;
  }

  // ─────────────────────────────── stepping ───────────────────────────────

  async stepTo(t: number): Promise<CycleSummary | null> {
    this.stepRows = [];
    const graded = await this.gradeMatured(t);
    let out: CycleSummary | null = null;
    if (this.nextCycleTs === null || t >= this.nextCycleTs) out = await this.hourly(t, graded);
    else if (this.lastCheckTs === null || t - this.lastCheckTs >= this.c.checkSec) {
      this.lastCheckTs = t;
      out = await this.check(t, graded);
    }
    this.finishStep();
    return out;
  }

  async gradeUntil(t: number): Promise<number> {
    return this.gradeMatured(t);
  }

  /** The last row of a step carries the final runtime state (rule-fire rows are written before the step ends). */
  private finishStep(): void {
    const id = this.stepRows[this.stepRows.length - 1];
    if (!id) return;
    this.c.db.prepare(`UPDATE cycles SET decision_json = json_set(decision_json, '$.agentState', json(?)) WHERE id = ?`).run(JSON.stringify(this.st), id);
  }

  private rollDay(t: number): void {
    const day = utcDayOf(t);
    if (this.st.turnover.day !== day) this.st.turnover = { day, usd: 0 };
    if (this.st.sessionsDay.day !== day) this.st.sessionsDay = { day, n: 0 };
  }

  private async preGate(t: number, market: PortfolioMarket): Promise<{ pre: PreDecisionResult; inputs: CyclePolicyJson['inputs'] }> {
    if (this.c.hooks.preDecision) {
      try {
        return { pre: await this.c.hooks.preDecision({ t, market: market.base, lastActionTs: this.lastActionTs, policy: this.c.policy }), inputs: 'hook' };
      } catch (e) {
        const msg = errMsg(e);
        this.log(`pre-decision hook failed at ${t} (${msg}); failing closed`);
        return {
          pre: { pass: false, reasons: [`INVALID_INPUT: pre-decision inputs unavailable (${msg.slice(0, 160)})`], flags: ['INVALID_INPUT'], metrics: { snapshotAgeSec: Number.NaN, mirrorLagSec: Number.NaN, cooldownRemainingSec: 0 } },
          inputs: 'hook',
        };
      }
    }
    return { pre: replayPreDecision(t, market.base, this.lastActionTs, this.c.policy), inputs: 'synthetic-replay' };
  }

  private async loadInputs(t: number): Promise<PolicyInputs> {
    if (this.snapSource) return loadPolicyInputs(this.snapSource, t);
    return loadPolicyInputsAsync(this.c.earning.source as unknown as AsyncSnapshotSource, t);
  }

  private async initLedger(t: number): Promise<PortfolioLedgerState> {
    const E = this.c.earning;
    const p0 = await E.source.pricesAt(t);
    let led = initPortfolioLedger(p0.S, p0.R, t, { navUsd: this.c.bookStart.navUsd, widthPct: this.c.bookStart.widthPct, mandate: E.mandate, stakeIdleHbar: E.params.stakeIdleHbar });
    if (E.seedV2StateSec > 0) {
      try {
        led = seedV2StateFromRealized(led, await E.source.realizedBetween(t - E.seedV2StateSec, t), t);
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        this.log(`V2 pool states not seeded at ${t} (${errMsg(e)})`);
      }
    }
    return led;
  }

  private async check(t: number, graded: number): Promise<CycleSummary | null> {
    if (!this.ledger) return null;
    const started = performance.now();
    const src = this.c.earning.source;
    let S: number;
    let R: number;
    let hookAnomalies: string[] = [];
    try {
      ({ S, R } = await src.pricesAt(t));
      if (this.c.hooks.check) hookAnomalies = (await this.c.hooks.check(t, { book: huBookOf(this.ledger.book) })).anomalies ?? [];
      this.ledger = await advancePortfolioLedger(this.ledger, src, t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      this.log(`check at ${t} failed: ${errMsg(e)}`);
      return null;
    }
    this.rollDay(t);
    const fires = await this.runRules(t, S, R, null);
    const trig = this.cheapTriggers(t, S, R, hookAnomalies, fires.ruleTriggers);
    if (trig.length === 0) {
      this.lastS = S;
      this.lastR = R;
      return fires.summaries.length > 0 ? (fires.summaries[fires.summaries.length - 1] as CycleSummary) : null;
    }
    // a triggered check: an early decision cycle at t
    const t0 = performance.now();
    let inputs: PolicyInputs;
    try {
      inputs = await this.loadInputs(t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      this.log(`check at ${t}: session inputs unavailable (${errMsg(e)}); the trigger waits for the next cycle`);
      return null;
    }
    const inputsMs = performance.now() - t0;
    this.ledger = withPortfolioMarket(this.ledger, inputs.market);
    const { pre, inputs: preInputs } = await this.preGate(t, inputs.market);
    const anomalies = anomaliesFrom(pre, hookAnomalies);
    const t1 = performance.now();
    const choice = this.engine.enginePolicy(enginePolicySnapshot(inputs, this.ledger.book, this.c.earning.mandate, this.risk, this.activeRuleList(t)));
    const engineMs = performance.now() - t1;
    this.noteEngine(t, choice, inputs);
    return this.decisionCycle({ t, kind: 'early', graded, inputs, pre, preInputs, anomalies, trigger: trig, choice, fires: fires.records, timings: { engineMs, sessionMs: 0, inputsMs }, started });
  }

  private async hourly(t: number, graded: number): Promise<CycleSummary> {
    const started = performance.now();
    const src = this.c.earning.source;
    const first = this.ledger === null;
    let ledger = this.ledger ?? (await this.initLedger(t));
    ledger = await advancePortfolioLedger(ledger, src, t);
    const t0 = performance.now();
    let inputs: PolicyInputs | null = null;
    let dataError: string | null = null;
    try {
      inputs = await this.loadInputs(t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      dataError = errMsg(e);
      this.log(`cycle at ${t}: market inputs unavailable (${dataError})`);
    }
    const inputsMs = performance.now() - t0;
    if (inputs) ledger = withPortfolioMarket(ledger, inputs.market);
    this.ledger = ledger;
    if (first) this.anchorTs = t;
    this.nextCycleTs = this.nextGridAfter(t);
    this.lastCheckTs = t;
    this.rollDay(t);
    if (!inputs) return this.dataFailureCycle(t, graded, dataError ?? 'unknown', started);

    const market = inputs.market;
    const S = market.base.S;
    const R = market.R;
    const { pre, inputs: preInputs } = await this.preGate(t, market);
    const anomalies = anomaliesFrom(pre);
    const fires = await this.runRules(t, S, R, market);
    const t1 = performance.now();
    const choice = this.engine.enginePolicy(enginePolicySnapshot(inputs, this.ledger.book, this.c.earning.mandate, this.risk, this.activeRuleList(t)));
    const engineMs = performance.now() - t1;
    this.noteEngine(t, choice, inputs);
    const trig = this.cheapTriggers(t, S, R, anomalies, fires.ruleTriggers);
    const T = this.triggers;
    const rulesNow = this.activeRuleList(t);
    if (T.onSwitch && engineWantsSwitch(choice, this.ledger.book, market, rulesNow)) trig.unshift('SWITCH');
    if (T.onNearTie) {
      const menu = new Map(engineMenu().map((v) => [v.id, v]));
      const pot = this.ledger.book;
      const isHeld = (id: string) => {
        const v = menu.get(id);
        return !!v && heldInShape(v.target, v.rule, pot, market, rulesNow);
      };
      const tie = engineNearTie(choice, navUsd(pot, S, R), T.nearTieUsd, isHeld);
      if (tie && !trig.includes('NEAR_TIE')) trig.push('NEAR_TIE');
    }
    return this.decisionCycle({ t, kind: 'scheduled', graded, inputs, pre, preInputs, anomalies, trigger: trig, choice, fires: fires.records, timings: { engineMs, sessionMs: 0, inputsMs }, started });
  }

  /** The engine choice at t: kept for the rule-fire counterfactual, σ observations and the incentive facts. */
  private noteEngine(t: number, choice: EnginePolicyChoice, inputs: PolicyInputs): void {
    const pot = (this.ledger as PortfolioLedgerState).book;
    const held = choice.decision === 'PROPOSE' && choice.target ? heldInShape(choice.target, choice.rule, pot, inputs.market, this.activeRuleList(t)) : false;
    this.st.lastEngine = { t, label: specLabel(choice.decision, choice.target, choice.rule), decision: choice.decision, target: choice.target, rule: choice.rule, held };
    this.st.incentivePer1k = { ...inputs.incentives.usdPerDayPer1k };
  }

  // ─────────────────────────────── triggers ───────────────────────────────

  /** Cheap triggers at t (state onsets updated in place). */
  private cheapTriggers(t: number, S: number, R: number, anomalies: readonly string[], ruleTriggers: readonly string[]): string[] {
    const T = this.triggers;
    const pot = (this.ledger as PortfolioLedgerState).book;
    const out: string[] = [];
    // a held V2 band out of range without an ACTIVE rule on its pool: once per band (re-exits of the same band after
    // a session are left to the heartbeat; a new band — re-centred or new position — can trigger again)
    const held: string[] = [];
    let newlyOut = false;
    for (const p of pot.positions) {
      if (p.kind !== 'V2' || !(p.L > 0)) continue;
      const key = `${p.pool}:${r6(p.Pa)}:${r6(p.Pb)}`;
      held.push(key);
      const P = priceOf(p.pool, S, R);
      const inR = P >= p.Pa && P < p.Pb;
      const covered = [...this.rules.values()].some((r) => r.status === 'ACTIVE' && r.rule.pool === p.pool && t < r.expiresTs);
      if (!inR && !covered && !this.st.uncoveredOut.includes(key)) {
        newlyOut = true;
        this.st.uncoveredOut.push(key);
      }
    }
    if (T.onOutOfRange && newlyOut) out.push('OUT_OF_RANGE');
    this.st.uncoveredOut = this.st.uncoveredOut.filter((k) => held.includes(k));
    // large move since the last session
    const ls = this.st.lastSession;
    if (T.onLargeMove && ls && (Math.abs(S / ls.S - 1) * 100 >= T.largeMovePct || Math.abs(R / ls.R - 1) * 100 >= T.largeMovePct)) out.push('LARGE_MOVE');
    // mandate drift (onset)
    const m = mandateCheck(pot, S, R, this.c.earning.mandate);
    const drift = mandateDrifted({ usdShare: m.usdShare, sauceShare: m.sauceShare }, this.c.earning.mandate, T.driftTolerance);
    if (T.onMandateDrift && drift && this.st.drift !== true) out.push('MANDATE_DRIFT');
    this.st.drift = drift;
    // incentive epoch
    const ep = epochAt(t);
    if (T.onEpochChange && ls && ls.epoch !== null && ep !== ls.epoch) out.push('EPOCH_CHANGE');
    // rule events
    if (T.onRuleEvents) for (const r of ruleTriggers) if (!out.includes(r)) out.push(r);
    // anomaly (onset)
    if (T.onAnomaly && anomalies.some((a) => !this.st.anomalies.includes(a))) out.push('ANOMALY');
    this.st.anomalies = [...anomalies];
    // heartbeat
    if (T.heartbeatSec > 0 && (!ls || t - ls.ts >= T.heartbeatSec - Math.max(0, T.heartbeatSlackSec))) out.push('HEARTBEAT');
    return out;
  }

  // ─────────────────────────────── standing rules ───────────────────────────────

  /** ACTIVE / SUSPENDED rules at t in the contract's ActiveRule shape (runtime view). */
  private activeRuleList(t: number): ActiveRule[] {
    return [...this.rules.values()]
      .filter((r) => r.status === 'ACTIVE' || r.status === 'SUSPENDED')
      .map((r) => ({
        id: r.id,
        version: r.version,
        rule: r.rule,
        status: t >= r.expiresTs ? 'EXPIRED' : r.status,
        createdTs: r.createdTs,
        expiresTs: r.expiresTs,
        firesTotal: r.tracker.totalFires(),
        fires24h: r.tracker.state().fires.filter((f) => f > t - DAY).length,
        netVsHoldUsd: null,
      }));
  }

  /**
   * Rebuild the runtime rule map from memory (ACTIVE / SUSPENDED at t). Trackers of unchanged (id, version) survive;
   * new versions start a tracker at their creation time with the leg as held now. `fromState` (resume) restores the
   * trackers persisted in the runtime state.
   */
  private syncRules(t: number, pot: PortfolioState, opts: { fromState?: boolean; rebuilt?: ReadonlySet<PoolKey> } = {}): void {
    const view = this.store.viewAt(t);
    const live = memActiveRules(view, t);
    const next = new Map<string, RuntimeRule>();
    for (const a of live) {
      const prev = this.rules.get(a.id);
      if (prev && prev.version === a.version) {
        next.set(a.id, { ...prev, status: a.status === 'SUSPENDED' ? 'SUSPENDED' : prev.status === 'EXPIRED' ? 'EXPIRED' : 'ACTIVE' });
        continue;
      }
      const saved = opts.fromState ? this.st.trackers.find((x) => x.id === a.id && x.version === a.version) : undefined;
      let tracker: RuleFactsTracker;
      let leg0: LegStart | null;
      if (saved) {
        tracker = RuleFactsTracker.fromState(a.rule, saved.startTs, saved.state);
        leg0 = saved.leg0;
      } else if (prev && !opts.rebuilt?.has(a.rule.pool)) {
        // a renewed version on the same, untouched leg: keep the out-of-range timer, the fire history and the leg start
        tracker = RuleFactsTracker.fromState(a.rule, a.createdTs, prev.tracker.state());
        leg0 = prev.leg0;
      } else {
        tracker = new RuleFactsTracker(a.rule, a.createdTs);
        leg0 = this.legStart(pot, a.rule.pool);
      }
      next.set(a.id, { id: a.id, version: a.version, rule: a.rule, createdTs: a.createdTs, expiresTs: a.expiresTs, status: a.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE', tracker, leg0 });
    }
    // expired rules leave the executor (the leg stays static)
    this.rules = next;
    this.persistTrackers();
  }

  private persistTrackers(): void {
    this.st.trackers = [...this.rules.values()].map((r) => ({ id: r.id, version: r.version, startTs: r.tracker.startTs, state: r.tracker.state(), leg0: r.leg0 }));
  }

  private legStart(pot: PortfolioState, pool: V2PoolKey): LegStart | null {
    const pos = pot.positions.find((p) => p.pool === pool && p.kind === 'V2' && p.L > 0);
    const S = this.lastS;
    const R = this.lastR;
    if (!pos || S === null || R === null) return null;
    return { amounts: positionAmounts(pos, S, R), S0: S, R0: R, nav0: navUsd(pot, S, R) };
  }

  /** Modeled incentive USD/day of a held leg (briefing reference rate × size × 1.2 / half-width; 0 out of range). */
  private legIncentiveUsdPerDay(pool: V2PoolKey, legUsd: number, halfWidthPct: number, inRange: boolean): number | null {
    const per1k = this.st.incentivePer1k[pool];
    if (per1k === undefined || !Number.isFinite(per1k)) return null;
    if (!inRange) return 0;
    return (per1k * legUsd * (1.2 / Math.max(0.1, halfWidthPct))) / 1000;
  }

  /**
   * Evaluate every ACTIVE rule due at t and execute its action. Returns the fire summaries / records and the rule
   * triggers (RULE_EXPIRING, RULE_EXPIRED, RULE_SUSPENDED) of this step.
   */
  private async runRules(t: number, S: number, R: number, marketIn: PortfolioMarket | null): Promise<{ summaries: CycleSummary[]; records: FireRecord[]; ruleTriggers: string[] }> {
    const ruleTriggers: string[] = [...this.pendingRuleTriggers];
    this.pendingRuleTriggers.clear();
    const summaries: CycleSummary[] = [];
    const records: FireRecord[] = [];
    let market = marketIn;
    for (const rr of [...this.rules.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))) {
      if (rr.status !== 'ACTIVE') continue;
      if (t >= rr.expiresTs) {
        rr.status = 'EXPIRED';
        if (!ruleTriggers.includes('RULE_EXPIRED')) ruleTriggers.push('RULE_EXPIRED');
        continue;
      }
      const key = `${rr.id}:${rr.version}`;
      if (rr.expiresTs - rr.createdTs > this.triggers.ruleExpiringSec && rr.expiresTs - t < this.triggers.ruleExpiringSec && !this.st.expiringSeen.includes(key)) {
        this.st.expiringSeen.push(key);
        if (!ruleTriggers.includes('RULE_EXPIRING')) ruleTriggers.push('RULE_EXPIRING');
      }
      if (!this.ruleDue(rr, t)) continue;
      const pot = (this.ledger as PortfolioLedgerState).book;
      const pos = pot.positions.find((p) => p.pool === rr.rule.pool && p.kind === 'V2' && p.L > 0);
      if (!pos || pos.kind !== 'V2') continue;
      const P = priceOf(pos.pool, S, R);
      const inRange = P >= pos.Pa && P < pos.Pb;
      const legUsd = valueUsd(positionAmounts(pos, S, R), S, R);
      const halfW = (100 * (pos.Pb - pos.Pa)) / (pos.Pb + pos.Pa);
      const inc = this.legIncentiveUsdPerDay(pos.pool, legUsd, halfW, inRange);
      let running: number | null = null;
      if (rr.leg0 && rr.leg0.nav0 > 0) {
        const a = rr.leg0.amounts;
        const bench = a.USDC + (a.HBAR + a.SAUCE * rr.leg0.R0) * S;
        running = ((legUsd - bench) / rr.leg0.nav0) * 100;
      }
      const facts: RuleFacts = rr.tracker.facts(t, inRange, beyondPctOf(P, pos.Pa, pos.Pb), inc, running);
      const action = this.engine.ruleStep(rr.rule, facts);
      if (action.kind === 'none') continue;
      if (action.kind === 'exit' && action.reason === 'EXPIRED') {
        rr.status = 'EXPIRED';
        if (!ruleTriggers.includes('RULE_EXPIRED')) ruleTriggers.push('RULE_EXPIRED');
        continue;
      }
      if (!market) {
        try {
          market = await this.c.earning.source.portfolioMarket(t);
        } catch (e) {
          if (e instanceof LookaheadError) throw e;
          this.log(`rule ${rr.id} at ${t}: market unavailable (${errMsg(e)}); fire skipped`);
          continue;
        }
        this.ledger = withPortfolioMarket(this.ledger as PortfolioLedgerState, market);
      }
      const res = await this.fire(t, rr, action, facts, market);
      if (!res) continue;
      records.push(res.record);
      summaries.push(res.summary);
      if (res.suspended && !ruleTriggers.includes('RULE_SUSPENDED')) ruleTriggers.push('RULE_SUSPENDED');
    }
    this.st.expiringSeen = this.st.expiringSeen.filter((k) => [...this.rules.values()].some((r) => `${r.id}:${r.version}` === k));
    this.lastRuleEvalTs = t;
    this.persistTrackers();
    return { summaries, records, ruleTriggers };
  }

  /**
   * A rule check is due at t: replay = t on the rule's grid (startTs + k·checkSec); live clocks do not land on the
   * grid, so a check is due when a grid point passed since the previous rule evaluation.
   */
  private ruleDue(rr: RuntimeRule, t: number): boolean {
    const k = (x: number) => Math.floor((x - rr.tracker.startTs) / rr.rule.checkSec);
    if ((t - rr.tracker.startTs) % rr.rule.checkSec === 0) return true;
    if (this.c.mode !== 'live') return false;
    const prev = this.lastRuleEvalTs;
    return prev === null || prev < rr.tracker.startTs || k(t) > k(prev);
  }

  /** One standing-rule fire: build → gate → execute → memory → its own cycles row. Null when blocked / not buildable. */
  private async fire(t: number, rr: RuntimeRule, action: RuleAction, facts: RuleFacts, market: PortfolioMarket): Promise<{ record: FireRecord; summary: CycleSummary; suspended: string | null } | null> {
    const started = performance.now();
    const ledger0 = this.ledger as PortfolioLedgerState;
    const pot = ledger0.book;
    const S = market.base.S;
    const R = market.R;
    const fs = ruleFireSpec(pot, market, rr.rule, action);
    if (!fs || action.kind === 'none') return null;
    const kind: 'recentre' | 'exit' = action.kind;
    const reason = action.kind === 'exit' ? action.reason : null;
    const b = this.engine.buildTarget(pot, fs.spec, market, { hbarUsd: S, keep: fs.keep });
    if (!b.ok) {
      this.st.counters.firesBlocked += 1;
      this.log(`rule ${rr.id} ${kind} at ${t}: not buildable (${b.code}: ${b.reason})`);
      return null;
    }
    const { pre, inputs: preInputs } = await this.preGate(t, market);
    const gateCtx: Parameters<typeof policyGateDryRun>[4] = { turnoverTodayUsd: this.st.turnover.usd, policy: this.c.policy };
    const gate = policyGateDryRun(pot, b.state, b.costUsd, market, gateCtx);
    if (!pre.pass || !gate.pass) {
      this.st.counters.firesBlocked += 1;
      this.log(`rule ${rr.id} ${kind} at ${t}: blocked (${formatPolicy(pre, { pass: gate.pass, reasons: gate.reasons.filter((r) => !r.startsWith('PER_ACTION_CAP')) })})`);
      return null;
    }
    const requiresCosign = gate.requiresCosign || gate.notionalUsd > this.autonomyCapUsd;
    const seq = this.seq + 1;
    const cycleId = `${this.c.runId}:${seq}`;
    const decision = { ruleId: rr.id, version: rr.version, action: kind, reason, spec: fs.spec, keep: fs.keep };
    const ex = await this.execute({ mode: 'agent', decider: this.decider, kind: 'rule-fire', cycleId, seq, t, decision, validation: null, pot, target: b.state, costUsd: b.costUsd, notionalUsd: gate.notionalUsd, S, R, requiresCosign });
    let ledger = ledger0;
    let suspended: string | null = null;
    let episodeId: string | null = null;
    if (ex.executed) {
      ledger = applyPortfolioTarget(ledger0, b.state, t);
      this.ledger = ledger;
      this.lastActionTs = t;
      this.st.turnover.usd += gate.notionalUsd;
      this.st.counters.fires += 1;
      if (requiresCosign) this.st.counters.cosignRequired += 1;
      rr.tracker.recordFire(t);
      // result (net vs HOLD, regret) arrives with the fire's day-1 OUTCOME; the buffer is the engine's switching floor
      const rf = recordRuleFire(this.store, { ruleId: rr.id, t, netVsHoldUsd: null, regretUsd: null, bufferUsd: ENGINE_BUFFER_FLOOR_USD });
      if (rf.ok && rf.suspended) {
        suspended = rf.suspended;
        rr.status = 'SUSPENDED';
      }
      if (kind === 'exit') {
        memRetireRule(this.store, rr.id, { t, sessionId: null, sessionN: this.st.sessions }, `EXIT_${reason ?? 'RULE'}`, 'system');
        this.rules.delete(rr.id);
      }
      const fp = this.fingerprint(t, ['RULE_FIRE'], S, R, null);
      const ep = this.store.appendEpisode({
        kind: 'RULE',
        ts: t,
        cycleId,
        sessionId: null,
        sessionN: null,
        ruleId: rr.id,
        trigger: ['RULE_FIRE'],
        fp: fp as unknown as Record<string, string>,
        engineChoice: this.st.lastEngine?.label ?? 'HOLD',
        action: kind === 'recentre' ? 'RECENTRE' : 'EXIT',
        chosen: `${rr.id}:${kind}`,
        family: familyOf('PROPOSE', { legs: [{ pool: rr.rule.pool, widthPct: rr.rule.widthPct, fracNav: 0.1 }] }),
        accepted: true,
        end: null,
        confidence: null,
        fcst1: null,
        fcst7: null,
        pExit: null,
        fcstInc7: null,
        fcstFee7: null,
        engine7Mean: null,
        justification: null,
      });
      episodeId = ep.ref;
    }
    this.persistTrackers();
    const policyString = ex.executed && requiresCosign ? cosignPolicy(this.c.agent.ownerSigning) : formatPolicy(pre, ex.actionGate);
    const fireSnap = { v: 1, kind: 'rule-fire', engineVersion: AGENT_ENGINE_VERSION, runId: this.c.runId, t, ruleId: rr.id, version: rr.version, rule: rr.rule, facts, action: kind, pot, market, spec: fs.spec, keep: fs.keep };
    const snapHash = hashObject(fireSnap);
    const { market: _m, ...fireRest } = fireSnap;
    const snapshotJson = JSON.stringify(this.c.storeFullSnapshot ? fireSnap : { ...fireRest, ref: this.c.mode === 'live' ? 'live-summary' : 'historical', marketHash: hashObject(market), market: marketBrief(market) });
    const lastEngine = this.st.lastEngine;
    const activeForHold = this.activeRuleFor(pot);
    const grade: AgentGradeInput = {
      kind: 'rule-fire',
      t,
      pot,
      episodeId,
      chosen: { label: `${rr.id}:${kind}`, decision: 'PROPOSE', target: fs.spec, rule: kind === 'recentre' ? rr.rule : null, keep: fs.keep, forecast: null },
      engine: lastEngine
        ? lastEngine.decision === 'PROPOSE' && !lastEngine.held
          ? { label: lastEngine.label, decision: 'PROPOSE', target: lastEngine.target, rule: lastEngine.rule }
          : { label: lastEngine.label, decision: 'HOLD', target: null, rule: lastEngine.held ? lastEngine.rule : activeForHold }
        : { label: 'HOLD', decision: 'HOLD', target: null, rule: null },
    };
    const summary = this.writeRow({
      t,
      seq,
      cycleId,
      cycleKind: 'rule-fire',
      kind: 'early',
      S,
      R,
      oracleS: market.base.oracleS ?? null,
      snapshotHash: snapHash,
      snapshotJson,
      evaluationJson: JSON.stringify({ kind: 'rule-fire', engineVersion: AGENT_ENGINE_VERSION, facts, action, costUsd: b.costUsd, items: b.items, kept: b.kept, notionalUsd: gate.notionalUsd }),
      decisionJson: { mode: 'agent', decider: this.decider, kind: 'rule-fire', cycleKind: 'rule-fire', trigger: ['RULE_FIRE'], rule: { id: rr.id, version: rr.version, rule: rr.rule }, facts, action: kind, reason, spec: fs.spec, keep: fs.keep, requiresCosign, executed: ex.executed, suspended, episodeId, grade: ex.executed ? grade : null },
      policyJson: { policy: policyString, pass: policyString === 'PASS' || isCosignPolicy(policyString), inputs: preInputs, pre, blockedExecute: !ex.executed, anomalies: [], ...(ex.actionGate ? { action: ex.actionGate } : {}), ...(ex.blockedBy ? { blockedBy: ex.blockedBy } : {}) },
      triggered: true,
      chosen: `${rr.id}:${kind}`,
      action: ex.executed ? 'EXECUTE' : 'HOLD',
      ledger,
      rail: ex.rail,
      receipt: { session: null, promptVersion: null, model: `rule-${AGENT_ENGINE_VERSION}`, transcriptHash: null, toolRoot: null, memWrite: null, decision: receiptDecision({ kind: 'rule', ruleId: rr.id, action: kind, target: fs.spec, rule: rr.rule }), policy: policyString, txIds: ex.txIds },
      session: null,
      extras: { decider: this.decider, kind: 'rule-fire', R, sessionId: null, trigger: ['RULE_FIRE'], engineChoice: lastEngine?.label ?? null, end: null, decision: `${rr.id}:${kind}`, executed: ex.executed, requiresCosign, fires: [], timings: { engineMs: 0, sessionMs: 0, inputsMs: 0 } },
      anomalies: [],
      graded: 0,
      started,
      triggers: ['RULE_FIRE'],
    });
    return { record: { ruleId: rr.id, action: kind, executed: ex.executed, cycleId }, summary: await summary, suspended };
  }

  /** The ACTIVE rule managing a held V2 leg (HOLD realizations keep it running), the first by id. */
  private activeRuleFor(pot: PortfolioState): StandingRule | null {
    for (const r of [...this.rules.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))) {
      if (r.status !== 'ACTIVE') continue;
      if (pot.positions.some((p) => p.pool === r.rule.pool && p.kind === 'V2' && p.L > 0)) return r.rule;
    }
    return null;
  }
  // ─────────────────────────────── execution ───────────────────────────────

  /** hooks.execute (live) or paper application (replay: always executed; co-sign assumed granted). */
  private async execute(req: AgentExecuteRequest): Promise<Executed> {
    if (!this.c.hooks.execute) return { executed: true, txIds: [], rail: null, actionGate: undefined, blockedBy: undefined, status: undefined };
    let res: ExecuteResult;
    try {
      res = await this.c.hooks.execute(req);
    } catch (e) {
      const msg = errMsg(e);
      this.log(`cycle ${req.cycleId}: execute hook threw (${msg})`);
      res = { status: 'failed', txIds: [], rail: { error: msg.slice(0, 300) } };
    }
    const txIds = [...res.txIds];
    const reasons = res.reasons?.length ? [...res.reasons] : res.policy && res.policy.startsWith('REJECT:') ? res.policy.slice(7).split(',').map((c) => `${c}: executor`) : [];
    const rail: CycleRailJson = { status: res.status, mode: 'mirror', txs: txIds.map((txId) => ({ txId })), reasons };
    if (res.policy !== undefined) rail.policy = res.policy;
    if (res.rail !== undefined) rail.rail = res.rail;
    if (res.status === 'rejected') return { executed: false, txIds, rail, actionGate: { pass: false, reasons: reasons.length ? reasons : ['EXECUTOR_REJECTED: executor'] }, blockedBy: 'executor-rejected', status: res.status };
    const out: Executed = { executed: res.status === 'executed', txIds, rail, actionGate: { pass: true, reasons: [] }, blockedBy: undefined, status: res.status };
    if (res.status === 'needs-cosign') out.blockedBy = 'needs-cosign';
    if (res.status === 'failed') out.blockedBy = 'failed';
    return out;
  }

  // ─────────────────────────────── fingerprint ───────────────────────────────

  private fingerprint(t: number, trigger: readonly string[], S: number, R: number, inputs: PolicyInputs | null, choice: EnginePolicyChoice | null = null) {
    const pot = (this.ledger as PortfolioLedgerState).book;
    const inRange: Partial<Record<V2PoolKey, boolean>> = {};
    let dist: number | null = null;
    for (const p of pot.positions) {
      if (p.kind !== 'V2' || !(p.L > 0)) continue;
      const P = priceOf(p.pool, S, R);
      inRange[p.pool] = P >= p.Pa && P < p.Pb;
      const d = (Math.min(Math.abs(P - p.Pa), Math.abs(p.Pb - P)) / P) * 100;
      dist = dist === null ? d : Math.min(dist, d);
    }
    const sS = inputs ? sigma24h(inputs.history.hourlyS) : (this.st.sigmaS[this.st.sigmaS.length - 1] ?? Number.NaN);
    const sR = inputs ? sigma24h(inputs.history.hourlyR) : (this.st.sigmaR[this.st.sigmaR.length - 1] ?? Number.NaN);
    const trend = inputs?.incentives.trend['v2:2'];
    const prev = trend && trend.length >= 2 ? trend[trend.length - 2] : undefined;
    const incChange = prev !== undefined && prev > 0 ? (1 / prev - 1) * 100 : null;
    const nav = navUsd(pot, S, R);
    let edge: number | null = null;
    if (choice) {
      const hold = choice.menu.find((m) => m.id === 'HOLD');
      const best = Math.max(...choice.menu.filter((m) => m.pass && m.id !== 'HOLD').map((m) => m.meanPctNav), Number.NEGATIVE_INFINITY);
      if (hold && Number.isFinite(best)) edge = (((best - hold.meanPctNav) * nav) / 100 / Math.max(0.5, this.triggers.nearTieUsd));
    }
    const le = this.st.lastEngine;
    return computeFingerprint({
      inRange,
      distToEdgePct: dist,
      sigma24hS: sS,
      sigma24hR: sR,
      priorSigmaS: this.st.sigmaS,
      priorSigmaR: this.st.sigmaR,
      hoursToEpoch: inputs?.incentives.hoursToEpoch ?? null,
      incentiveChangePct: incChange,
      mandateOk: mandateCheck(pot, S, R, this.c.earning.mandate).ok,
      engineFamily: le ? familyOf(le.decision, le.target) : 'HOLD',
      engineEdgeRatio: edge,
      trigger,
    });
  }

  private noteSigma(inputs: PolicyInputs): void {
    this.st.sigmaS = [...this.st.sigmaS, r6(sigma24h(inputs.history.hourlyS))].slice(-SIGMA_KEEP);
    this.st.sigmaR = [...this.st.sigmaR, r6(sigma24h(inputs.history.hourlyR))].slice(-SIGMA_KEEP);
  }

  // ─────────────────────────────── decision cycles ───────────────────────────────

  /** A cycles row for an hourly cycle (session when triggered) or a triggered check (session). */
  private async decisionCycle(d: DecisionInputs): Promise<CycleSummary> {
    const { t, inputs, choice, pre } = d;
    const market = inputs.market;
    const S = market.base.S;
    const R = market.R;
    const seq = this.seq + 1;
    const cycleId = `${this.c.runId}:${seq}`;
    const ledger0 = this.ledger as PortfolioLedgerState;
    const pot = ledger0.book;
    const engineLabel = specLabel(choice.decision, choice.target, choice.rule);
    const live = this.c.mode === 'live';

    if (d.trigger.length === 0) {
      // untriggered: the HOLD stands; a cycle snapshot (sessionId '<run>:C<seq>') for the record
      const base = assembleSessionSnapshot(inputs, { runId: this.c.runId, seq: 0, mode: live ? 'live' : 'replay', pot, mandate: this.c.earning.mandate, risk: this.risk, memory: { head: this.store.head().hash, digestJson: '' }, activeRules: this.activeRuleList(t), trigger: [], engine: choice });
      const snap: SessionSnapshot = { ...base, sessionId: `${this.c.runId}:C${seq}` };
      const hash = fullSnapshotHash(snap);
      this.noteSigma(inputs);
      const policyString = formatPolicy(pre);
      return this.writeRow({
        t,
        seq,
        cycleId,
        cycleKind: d.kind,
        kind: d.kind,
        S,
        R,
        oracleS: market.base.oracleS ?? null,
        snapshotHash: hash,
        snapshotJson: JSON.stringify(this.c.storeFullSnapshot ? snap : compactSessionSnapshot(snap, live ? 'live-summary' : 'historical', hash)),
        evaluationJson: JSON.stringify(choice),
        decisionJson: { mode: 'agent', decider: this.decider, kind: 'cycle', cycleKind: d.kind, triggered: false, trigger: [], engineChoice: engineLabel, fires: d.fires },
        policyJson: { policy: policyString, pass: pre.pass, inputs: d.preInputs, pre, blockedExecute: false, anomalies: d.anomalies },
        triggered: false,
        chosen: 'HOLD',
        action: 'HOLD',
        ledger: ledger0,
        rail: null,
        receipt: { session: null, promptVersion: null, model: this.decider === 'agent' ? (this.c.agent.provider?.model ?? 'agent') : `engine-${AGENT_ENGINE_VERSION}`, transcriptHash: null, toolRoot: null, memWrite: null, decision: 'HOLD', policy: policyString, txIds: [] },
        session: null,
        extras: { decider: this.decider, kind: 'cycle', R, sessionId: null, trigger: [], engineChoice: engineLabel, end: null, decision: 'HOLD', executed: false, requiresCosign: false, fires: d.fires, timings: d.timings },
        anomalies: d.anomalies,
        graded: d.graded,
        started: d.started,
        triggers: [],
      });
    }

    // ── session ──
    const n = this.st.sessions + 1;
    const sessionId = `${this.c.runId}:S${n}`;
    const ls = this.st.lastSession;
    const hoursSince = ls ? (t - ls.ts) / 3600 : null;
    const fp = this.fingerprint(t, d.trigger, S, R, inputs, choice);
    this.noteSigma(inputs);
    const prepared = prepareSession(this.store, { t, sessionN: n, hoursSinceLastSession: hoursSince, fp: fp as unknown as Record<string, string>, lastRejected: this.st.lastRejected, mode: this.memoryMode });
    // maintenance may have expired / suspended rules: the executor follows memory
    this.syncRules(t, pot);
    const snap = assembleSessionSnapshot(inputs, {
      runId: this.c.runId,
      seq: n,
      mode: live ? 'live' : 'replay',
      pot,
      mandate: this.c.earning.mandate,
      risk: this.risk,
      memory: { head: prepared.head.hash, digestJson: prepared.digestJson },
      activeRules: prepared.activeRules,
      trigger: d.trigger,
      engine: choice,
      stats: { hoursSinceLastSession: hoursSince === null ? null : Math.round(hoursSince * 100) / 100, sessionsSoFar: n - 1 },
    });
    const snapHash = fullSnapshotHash(snap);
    const ts0 = performance.now();

    let decision: AgentDecision;
    let outcome: SessionOutcome;
    let run: SessionRunResult | null = null;
    let renew: StandingRule | null = null;
    let build: { state: PortfolioState; costUsd: number; notionalUsd: number; requiresCosign: boolean } | null = null;
    let blockedBy: CyclePolicyJson['blockedBy'] | undefined;
    const rulesNow = prepared.activeRules;

    if (this.decider === 'engine') {
      if (choice.decision === 'PROPOSE' && choice.target && !heldInShape(choice.target, choice.rule, pot, market, rulesNow)) {
        decision = engineDecisionOf(choice);
        const ev = this.engine.evaluateTarget(snap, choice.target, choice.rule, sha256Hex(`${AGENT_ENGINE_VERSION}|engine-forecast|${snapHash}`));
        let validation: ValidationResult;
        if (!ev.build.ok) validation = { accepted: false, codes: [ev.build.code], forModel: { reason: ev.build.reason } };
        else {
          const gate = policyGateDryRun(pot, ev.build.state, ev.build.costUsd, market, { turnoverTodayUsd: this.st.turnover.usd, policy: this.c.policy });
          const requiresCosign = gate.requiresCosign || gate.notionalUsd > this.autonomyCapUsd;
          validation = { accepted: gate.pass, codes: gate.pass ? [] : ['POLICY'], forModel: { notionalUsd: gate.notionalUsd }, policy: { pass: gate.pass, reasons: gate.reasons }, targetState: ev.build.state, costUsd: ev.build.costUsd, requiresCosign };
          if (ev.risk) validation.risk = ev.risk;
          if (ev.sim) validation.sim = ev.sim;
          if (ev.mandate) validation.mandate = ev.mandate;
          if (gate.pass) build = { state: ev.build.state, costUsd: ev.build.costUsd, notionalUsd: gate.notionalUsd, requiresCosign };
        }
        if (!build) blockedBy = 'invalid-candidate';
        outcome = engineOutcome(sessionId, decision, validation);
      } else {
        const held = choice.decision === 'PROPOSE';
        renew = held && choice.rule ? choice.rule : null;
        decision = { ...engineDecisionOf(choice), decision: 'HOLD', target: null, rule: null, justification: held ? `engine choice ${engineLabel} already held${renew ? '; its rule renewed' : ''}`.slice(0, 300) : choice.reason.slice(0, 300) };
        outcome = engineOutcome(sessionId, decision, null);
      }
    } else if (this.st.sessionsDay.n >= this.maxSessionsPerDay) {
      decision = { decision: 'HOLD', target: null, rule: null, justification: 'forced HOLD: HOLD_BUDGET (sessions per day)', cites: [], confidence: 'low', memory: null };
      outcome = { ...engineOutcome(sessionId, decision, null), end: 'HOLD_BUDGET', provider: this.c.agent.provider?.name ?? 'stub', model: this.c.agent.provider?.model ?? 'agent' };
    } else {
      const impls = createToolImpls({ engine: this.engine, memory: prepared.reader, turnoverTodayUsd: this.st.turnover.usd, autonomyCapUsd: this.autonomyCapUsd, policy: this.c.policy });
      const opts: RunSessionOptions = {
        snap,
        provider: this.c.agent.provider as ToolLoopProvider,
        impls,
        budget: this.c.agent.budget ?? null,
        staticCacheTtl: this.staticCacheTtl,
        invoker: this.c.agent.invoker ?? 'direct',
        codeVersion: this.c.agent.codeVersion ?? null,
      };
      if (this.c.agent.limits) opts.limits = this.c.agent.limits;
      if (this.c.agent.maxMemoryCalls !== undefined) opts.maxMemoryCalls = this.c.agent.maxMemoryCalls;
      run = await runSession(opts);
      outcome = run.outcome;
      decision = outcome.decision;
      this.st.sessionsDay.n += 1;
      this.st.counters.llmCostUsd += outcome.costUsd;
      const v = outcome.validation;
      if (outcome.end === 'ACCEPTED' && decision.decision === 'PROPOSE' && v?.accepted && v.targetState) {
        const gate = policyGateDryRun(pot, v.targetState, v.costUsd ?? 0, market, { turnoverTodayUsd: this.st.turnover.usd, policy: this.c.policy });
        build = { state: v.targetState, costUsd: v.costUsd ?? 0, notionalUsd: gate.notionalUsd, requiresCosign: v.requiresCosign === true };
      } else if (decision.decision === 'PROPOSE') blockedBy = 'invalid-candidate';
    }
    const sessionMs = performance.now() - ts0;

    // ── execution ──
    let ex: Executed = { executed: false, txIds: [], rail: null, actionGate: undefined, blockedBy: undefined, status: undefined };
    let ledger = ledger0;
    if (build) {
      if (!pre.pass) blockedBy = 'policy';
      else {
        ex = await this.execute({
          mode: 'agent',
          decider: this.decider,
          kind: 'session',
          cycleId,
          seq,
          t,
          decision,
          validation: summarizeValidation(outcome.validation),
          pot,
          target: build.state,
          costUsd: build.costUsd,
          notionalUsd: build.notionalUsd,
          S,
          R,
          requiresCosign: build.requiresCosign,
        });
        if (ex.blockedBy) blockedBy = ex.blockedBy;
        if (ex.executed) {
          ledger = applyPortfolioTarget(ledger0, build.state, t);
          this.ledger = ledger;
          this.lastActionTs = t;
          this.st.turnover.usd += build.notionalUsd;
          if (build.requiresCosign) this.st.counters.cosignRequired += 1;
        }
      }
    }
    const executed = ex.executed;
    const newPot = ledger.book;
    const ctx = { t, sessionId, sessionN: n };

    // ── memory: retire rules on exited legs, agent ops, register the rule, episode ──
    const rebuilt = new Set<PoolKey>();
    if (executed && decision.target) for (const l of decision.target.legs) rebuilt.add(l.pool);
    for (const r of [...this.rules.values()]) {
      if (!newPot.positions.some((p) => p.pool === r.rule.pool && p.kind === 'V2' && p.L > 0)) memRetireRule(this.store, r.id, ctx, 'LEG_EXITED', 'system');
    }
    const headBefore = this.store.head().seq;
    let opsResult: ReturnType<typeof applyMemoryOps> | null = null;
    if (run && decision.memory && this.memoryMode === 'full') {
      opsResult = applyMemoryOps(this.store, prepared.view, decision.memory, { sessionSeq: n, sessionId, t, visibleIds: null, sessionNumbers: sessionNumbersOf(run), anonymized: true });
    }
    let ruleReg: ReturnType<typeof registerRule> | null = null;
    if (executed && decision.rule) ruleReg = registerRule(this.store, decision.rule, ctx);
    else if (renew && rulesNow.some((r) => r.status === 'ACTIVE' && r.rule.pool === renew.pool)) ruleReg = registerRule(this.store, renew, ctx);
    if (ruleReg && !ruleReg.ok) this.log(`session ${sessionId}: rule not registered (${ruleReg.reason})`);
    // the session's memory write: its own ops + the rule it registered (not the system's episode / retirements)
    const memWrite = this.store.head().seq > headBefore ? sha256Hex(jcs(this.store.events({ minSeq: headBefore + 1 }).map((e) => e.hash))) : null;
    this.lastS = S;
    this.lastR = R;
    this.syncRules(t, newPot, { rebuilt });

    const v = outcome.validation;
    const holdRow = v?.sim?.rows.find((r) => r.id === 'HOLD') ?? null;
    const tgtRow = v?.sim?.rows.find((r) => r.id === 'TARGET') ?? null;
    const nav = navUsd(pot, S, R);
    const vsHold = (q: { mean: number; p05: number; p95: number }, h: number): Forecast => ({ mean: r6(q.mean - h), p05: r6(q.p05 - h), p95: r6(q.p95 - h) });
    const fc7 = executed && tgtRow && holdRow ? vsHold(tgtRow.excessUsd, holdRow.excessUsd.mean) : null;
    const fc1 = executed && tgtRow && holdRow ? vsHold(tgtRow.day1Usd, holdRow.day1Usd.mean) : null;
    const menuHold = choice.menu.find((m) => m.id === 'HOLD');
    const chosenLabel = specLabel(decision.decision, decision.target, decision.rule);
    const ep = this.store.appendEpisode({
      kind: this.decider === 'agent' ? 'SESSION' : 'AUTO',
      ts: t,
      cycleId,
      sessionId,
      sessionN: n,
      ruleId: ruleReg?.ok ? ruleReg.id : null,
      trigger: [...d.trigger],
      fp: fp as unknown as Record<string, string>,
      engineChoice: engineLabel,
      action: decision.decision,
      chosen: chosenLabel,
      family: familyOf(decision.decision, decision.target),
      accepted: decision.decision === 'HOLD' || executed,
      end: outcome.end,
      confidence: this.decider === 'agent' ? decision.confidence : null,
      fcst1: fc1,
      fcst7: fc7,
      pExit: null,
      fcstInc7: executed && tgtRow ? r6(tgtRow.componentsUsd.incentives) : null,
      fcstFee7: executed && tgtRow ? r6(tgtRow.componentsUsd.fees) : null,
      engine7Mean: menuHold ? r6(((choice.meanPctNav - menuHold.meanPctNav) * nav) / 100) : null,
      justification: decision.justification.slice(0, 300),
    });

    // ── state ──
    this.st.sessions = n;
    this.st.counters.sessions += 1;
    this.st.lastSession = { ts: t, S, R, epoch: epochAt(t) };
    this.st.lastRejected = (opsResult?.rejected ?? []).slice(0, 4).map((x) => [x.op, x.ref, x.reason] as [string, string | null, string]);

    // ── grade inputs: what actually happened vs the engine choice vs HOLD ──
    const holdRule = this.activeRuleFor(pot);
    const engineHeld = choice.decision === 'PROPOSE' && choice.target ? heldInShape(choice.target, choice.rule, pot, market, rulesNow) : false;
    const grade: AgentGradeInput = {
      kind: 'session',
      t,
      pot,
      episodeId: ep.ref,
      chosen: executed
        ? { label: chosenLabel, decision: 'PROPOSE', target: decision.target, rule: decision.rule, keep: null, forecast: tgtRow ? { excessUsd: tgtRow.excessUsd, day1Usd: tgtRow.day1Usd, componentsUsd: tgtRow.componentsUsd } : null }
        : { label: 'HOLD', decision: 'HOLD', target: null, rule: renew ?? holdRule, keep: null, forecast: null },
      engine:
        choice.decision === 'PROPOSE' && !engineHeld
          ? { label: engineLabel, decision: 'PROPOSE', target: choice.target, rule: choice.rule }
          : { label: engineLabel, decision: 'HOLD', target: null, rule: engineHeld ? choice.rule : holdRule },
    };

    // ── persistence ──
    const policyString = executed && build?.requiresCosign ? cosignPolicy(this.c.agent.ownerSigning) : formatPolicy(pre, ex.actionGate);
    const transcriptHash = outcome.transcriptHash !== '' ? outcome.transcriptHash : null;
    const sessionRows = run
      ? {
          row: {
            id: sessionId,
            n,
            cycleId,
            ts: t,
            model: outcome.model,
            promptVersion: outcome.promptVersion,
            memoryMode: this.memoryMode,
            memHeadSeq: prepared.head.seq,
            memHeadHash: prepared.head.hash,
            digestHash: sha256Hex(prepared.digestJson),
            briefingHash: sha256Hex(run.briefing),
            transcriptHash: outcome.transcriptHash,
            memWriteHash: memWrite,
            steps: run.transcript.records.length,
            memCalls: run.transcript.records.filter((r) => r.type === 'tool' && r.name.startsWith('mem_')).length,
            status: outcome.end,
            usageJson: JSON.stringify(outcome.usage),
            costUsd: outcome.costUsd,
          },
          steps: sessionStepRows(run, { keepLatency: live }),
        }
      : null;
    const triggers = d.trigger;
    const summary = await this.writeRow({
      t,
      seq,
      cycleId,
      cycleKind: d.kind,
      kind: d.kind,
      S,
      R,
      oracleS: market.base.oracleS ?? null,
      snapshotHash: snapHash,
      snapshotJson: JSON.stringify(this.c.storeFullSnapshot ? snap : compactSessionSnapshot(snap, live ? 'live-summary' : 'historical', snapHash)),
      evaluationJson: JSON.stringify(choice),
      decisionJson: {
        mode: 'agent',
        decider: this.decider,
        kind: 'session',
        cycleKind: d.kind,
        triggered: true,
        trigger: triggers,
        sessionId,
        engineChoice: engineLabel,
        outcome: { ...outcome, validation: summarizeValidation(outcome.validation) },
        execution: { executed, requiresCosign: build?.requiresCosign ?? false, costUsd: build?.costUsd ?? null, notionalUsd: build?.notionalUsd ?? null, target: build ? build.state : null, blockedBy: blockedBy ?? null, status: ex.status ?? null },
        memory: { head: prepared.head, write: memWrite, ops: opsResult, rule: ruleReg, renewed: renew !== null && ruleReg?.ok === true, episodeId: ep.ref, maintenanceEvents: prepared.maintenanceEvents },
        fires: d.fires,
        grade,
      },
      policyJson: { policy: policyString, pass: policyString === 'PASS' || isCosignPolicy(policyString), inputs: d.preInputs, pre, blockedExecute: decision.decision === 'PROPOSE' && !executed, anomalies: d.anomalies, ...(ex.actionGate ? { action: ex.actionGate } : {}), ...(blockedBy ? { blockedBy } : {}) },
      triggered: true,
      chosen: executed ? chosenLabel : 'HOLD',
      action: executed ? 'EXECUTE' : 'HOLD',
      ledger,
      rail: ex.rail,
      receipt: {
        session: sessionId,
        promptVersion: outcome.promptVersion !== '' ? outcome.promptVersion : null,
        model: outcome.model,
        transcriptHash,
        toolRoot: outcome.toolRoot !== '' ? outcome.toolRoot : null,
        memWrite,
        decision: decision.decision === 'PROPOSE' && decision.target ? receiptDecision({ kind: 'propose', target: decision.target, rule: decision.rule }) : 'HOLD',
        policy: policyString,
        txIds: ex.txIds,
      },
      session: sessionRows,
      extras: {
        decider: this.decider,
        kind: 'session',
        R,
        sessionId,
        trigger: [...triggers],
        engineChoice: engineLabel,
        end: outcome.end,
        decision: chosenLabel,
        executed,
        requiresCosign: build?.requiresCosign ?? false,
        fires: d.fires,
        timings: { ...d.timings, sessionMs },
      },
      anomalies: d.anomalies,
      graded: d.graded,
      started: d.started,
      triggers,
    });
    return summary;
  }

  private async dataFailureCycle(t: number, graded: number, error: string, started: number): Promise<CycleSummary> {
    let p: { S: number; R: number } | null = null;
    try {
      p = await this.c.earning.source.pricesAt(t);
    } catch (e) {
      if (e instanceof LookaheadError) throw e;
      p = this.lastS !== null && this.lastR !== null ? { S: this.lastS, R: this.lastR } : null;
    }
    if (!p || !(p.S > 0) || !(p.R > 0)) throw new Error(`cycle at ${t}: no market inputs and no prices (${error})`);
    const seq = this.seq + 1;
    const cycleId = `${this.c.runId}:${seq}`;
    const ledger = this.ledger as PortfolioLedgerState;
    const snapshot = { kind: 'data-failure', engineVersion: AGENT_ENGINE_VERSION, t, pot: ledger.book, error };
    const pre = dataFailurePreDecision(t, error, this.lastActionTs, this.c.policy);
    const anomalies = anomaliesFrom(pre);
    const policyString = formatPolicy(pre);
    return this.writeRow({
      t,
      seq,
      cycleId,
      cycleKind: 'scheduled',
      kind: 'scheduled',
      S: p.S,
      R: p.R,
      oracleS: null,
      snapshotHash: hashObject(snapshot),
      snapshotJson: JSON.stringify(snapshot),
      evaluationJson: JSON.stringify({ engineVersion: AGENT_ENGINE_VERSION, ts: t, error }),
      decisionJson: { mode: 'agent', decider: this.decider, kind: 'cycle', cycleKind: 'scheduled', triggered: false, trigger: [], error },
      policyJson: { policy: policyString, pass: false, inputs: 'data-failure', pre, blockedExecute: false, anomalies },
      triggered: false,
      chosen: 'HOLD',
      action: 'HOLD',
      ledger,
      rail: null,
      receipt: { session: null, promptVersion: null, model: `engine-${AGENT_ENGINE_VERSION}`, transcriptHash: null, toolRoot: null, memWrite: null, decision: 'HOLD', policy: policyString, txIds: [] },
      session: null,
      extras: { decider: this.decider, kind: 'cycle', R: p.R, sessionId: null, trigger: [], engineChoice: null, end: null, decision: 'HOLD', executed: false, requiresCosign: false, fires: [], timings: { engineMs: 0, sessionMs: 0, inputsMs: 0 } },
      anomalies,
      graded,
      started,
      triggers: [],
    });
  }

  // ─────────────────────────────── persistence ───────────────────────────────

  private async writeRow(a: RowArgs): Promise<CycleSummary> {
    const db = this.c.db;
    const mark = markPortfolioLedger(a.ledger, a.S, a.R, a.t);
    const markIr = markInRange(mark, a.ledger.book);
    const fields: ReceiptV2Fields = { ts: a.t, cycle: a.seq, snapshotHash: a.snapshotHash, engineVersion: AGENT_ENGINE_VERSION, memHead: this.store.head().hash, bookNavUsd: mark.navUsd, ...a.receipt };
    let receipt: ReceiptV2 | null = null;
    let receiptError: string | null = null;
    try {
      receipt = buildReceiptV2(fields).receipt;
    } catch (e) {
      receiptError = errMsg(e).slice(0, 300);
      this.log(`receipt v2 for ${a.cycleId} not built: ${receiptError}`);
    }
    const first = this.seq === 0;
    this.persistTrackers();
    const decisionJson = JSON.stringify({ ...a.decisionJson, agentState: this.st, receipt, ...(receiptError ? { receiptError } : {}) });
    db.transaction(() => {
      db.prepare(
        `INSERT INTO cycles (id, run_id, seq, ts, s, oracle_s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action,
           nav_usd, hold_nav_usd, unmanaged_nav_usd, rail_json, receipt_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        a.cycleId,
        this.c.runId,
        a.seq,
        a.t,
        a.S,
        a.oracleS,
        a.snapshotHash,
        a.snapshotJson,
        a.evaluationJson,
        decisionJson,
        JSON.stringify(a.policyJson),
        a.triggered ? 1 : 0,
        a.chosen,
        a.action,
        mark.navUsd,
        mark.holdNavUsd,
        mark.unmanagedNavUsd,
        a.rail ? JSON.stringify(a.rail) : null,
      );
      db.prepare(
        `INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(this.c.runId, a.t, a.S, mark.navUsd, mark.holdNavUsd, mark.unmanagedNavUsd, mark.feesUsd, mark.costsUsd, markIr === null ? null : markIr ? 1 : 0, earnMarkStateJson(a.ledger, mark));
      if (a.session) {
        const s = a.session.row;
        db.prepare(
          `INSERT INTO llm_sessions (id, run_id, n, cycle_id, ts, model, prompt_version, memory_mode, mem_head_seq, mem_head_hash, digest_hash, briefing_hash, transcript_hash, mem_write_hash, steps, mem_calls, status, usage_json, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(s.id, this.c.runId, s.n, s.cycleId, s.ts, s.model, s.promptVersion, s.memoryMode, s.memHeadSeq, s.memHeadHash, s.digestHash, s.briefingHash, s.transcriptHash, s.memWriteHash, s.steps, s.memCalls, s.status, s.usageJson, s.costUsd);
        const ins = db.prepare(`INSERT INTO session_steps (session_id, idx, kind, tool, tool_use_id, args_json, content_json, content_hash, deterministic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const st of a.session.steps) ins.run(s.id, st.idx, st.kind, st.tool, st.toolUseId, st.argsJson, st.contentJson, st.contentHash, st.deterministic);
      }
      if (first) db.prepare('UPDATE runs SET window_start = COALESCE(window_start, ?) WHERE id = ?').run(a.t, this.c.runId);
    })();
    this.seq = a.seq;
    this.lastRowTs = a.t;
    this.stepRows.push(a.cycleId);

    let receiptSeq: number | undefined;
    if (this.c.hooks.publishReceiptV2 && receipt) {
      try {
        const r = await this.c.hooks.publishReceiptV2(fields, a.cycleId);
        if (r?.sequence !== undefined) {
          receiptSeq = r.sequence;
          db.prepare('UPDATE cycles SET receipt_seq = ? WHERE id = ?').run(r.sequence, a.cycleId);
        }
      } catch (e) {
        this.log(`receipt for ${a.cycleId} failed: ${errMsg(e)}`);
      }
    }
    const decisionSource = a.extras.kind === 'cycle' ? 'untriggered' : this.decider === 'agent' && a.extras.kind === 'session' ? 'llm' : 'stub';
    const known = new Set(['SWITCH', 'OUT_OF_RANGE', 'ANOMALY', 'HEARTBEAT', 'NEAR_TIE', 'MANDATE_DRIFT', 'EPOCH_CHANGE']);
    const summary: CycleSummary = {
      id: a.cycleId,
      seq: a.seq,
      ts: a.t,
      kind: a.kind,
      S: a.S,
      triggered: a.triggered,
      triggers: a.triggers.filter((x) => known.has(x)) as CycleSummary['triggers'],
      recommendation: null,
      engineBestId: a.extras.engineChoice,
      decisionSource,
      decisionAction: a.action,
      decisionCandidateId: a.extras.decision,
      chosen: a.chosen,
      action: a.action,
      policy: (a.policyJson as { policy: string }).policy,
      navUsd: mark.navUsd,
      holdNavUsd: mark.holdNavUsd,
      unmanagedNavUsd: mark.unmanagedNavUsd,
      excessVsHoldUsd: mark.excessVsHoldUsd,
      excessVsUnmanagedUsd: mark.excessVsUnmanagedUsd,
      feesUsd: mark.feesUsd,
      costsUsd: mark.costsUsd,
      inRange: markIr,
      anomalies: a.anomalies,
      snapshotHash: a.snapshotHash,
      graded: a.graded,
      durationMs: performance.now() - a.started,
      agent: a.extras,
    };
    const pj = a.policyJson as { blockedBy?: CyclePolicyJson['blockedBy'] };
    if (pj.blockedBy) summary.blockedBy = pj.blockedBy;
    if (receiptSeq !== undefined) summary.receiptSeq = receiptSeq;
    return summary;
  }

  // ─────────────────────────────── grading ───────────────────────────────

  /** Day-1 and day-7 grades of every session / rule-fire cycle matured by t (needs a synchronous realize source). */
  /** Rule triggers raised outside the rule executor (auto-suspend after grading), consumed by the next runRules. */
  private readonly pendingRuleTriggers = new Set<string>();

  private async gradeMatured(t: number): Promise<number> {
    const src = this.gradeSource;
    if (!src) return 0;
    const db = this.c.db;
    const due = db
      .prepare(
        `SELECT c.id, c.ts FROM cycles c WHERE c.run_id = ? AND c.triggered = 1 AND (
           (c.ts + ? <= ? AND NOT EXISTS (SELECT 1 FROM grades g WHERE g.cycle_id = c.id || ':d1')) OR
           (c.ts + ? <= ? AND NOT EXISTS (SELECT 1 FROM grades g WHERE g.cycle_id = c.id || ':d7'))) ORDER BY c.seq`,
      )
      .all(this.c.runId, DAY, t, 7 * DAY, t) as Array<{ id: string; ts: number }>;
    let n = 0;
    for (const r of due) {
      if (this.gradeFailures.has(r.id)) continue;
      try {
        const row = db.prepare('SELECT decision_json FROM cycles WHERE id = ?').get(r.id) as { decision_json: string };
        const gi = (JSON.parse(row.decision_json) as { grade?: AgentGradeInput | null }).grade;
        if (!gi) {
          this.gradeFailures.add(r.id);
          continue;
        }
        n += this.gradeOne(r.id, gi, src, t);
      } catch (e) {
        if (e instanceof LookaheadError) throw e;
        this.gradeFailures.add(r.id);
        this.log(`grading ${r.id} failed: ${errMsg(e)}`);
      }
    }
    // Rule-fire outcomes feed auto-suspend: make a suspension effective now (the executor skips SUSPENDED rules and the
    // next check raises RULE_SUSPENDED), not only at the next session start.
    if (n > 0 && this.ledger) {
      const before = new Map([...this.rules.values()].map((r) => [r.id, r.status]));
      if (maintainRules(this.store, t) > 0) {
        this.syncRules(t, this.ledger.book);
        for (const r of this.rules.values()) if (r.status === 'SUSPENDED' && before.get(r.id) === 'ACTIVE') this.pendingRuleTriggers.add('RULE_SUSPENDED');
      }
    }
    return n;
  }

  private gradeOne(cycleId: string, gi: AgentGradeInput, src: RealizeSource, t: number): number {
    const db = this.c.db;
    const keep = gi.chosen.keep;
    const chosenTarget = gi.chosen.target;
    const buildTarget = this.engine.buildTarget;
    const deps = {
      ruleStep: this.engine.ruleStep,
      // the rule fire's spec is rebuilt with its kept legs; every other target as is
      buildTarget: ((pot, spec, market, opts) => buildTarget(pot, spec, market, keep && spec === chosenTarget ? { ...(opts ?? {}), keep } : opts)) as typeof buildTarget,
    };
    const agent: Parameters<typeof gradeSessionWith>[0]['agent'] = { decision: { decision: gi.chosen.decision, target: gi.chosen.target }, rule: gi.chosen.rule };
    if (gi.chosen.forecast) agent.forecast = { excessUsd: gi.chosen.forecast.excessUsd, day1Usd: gi.chosen.forecast.day1Usd };
    const g: SessionGrade = gradeSessionWith({ t: gi.t, pot: gi.pot, agent, engine: { decision: { decision: gi.engine.decision, target: gi.engine.target }, rule: gi.engine.rule }, source: src, deps, costs: this.c.earning.costs });
    const has = (day: 1 | 7) => !!db.prepare('SELECT 1 FROM grades WHERE cycle_id = ?').get(`${cycleId}:d${day}`);
    let n = 0;
    for (const day of [1, 7] as const) {
      const hg = day === 1 ? g.day1 : g.day7;
      const rp = day === 1 ? g.agent.day1 : g.agent.day7;
      if (!hg || !rp || has(day)) continue;
      const cands: Array<[string, number]> = [
        [gi.chosen.label, hg.agentRel],
        [gi.engine.label, hg.engineRel],
        ['HOLD', hg.holdRel],
      ];
      const best = cands.reduce((a, b) => (b[1] > a[1] ? b : a));
      const fcst = gi.chosen.forecast?.componentsUsd ?? null;
      const json: AgentGradeJson = {
        kind: gi.kind,
        day,
        horizonSec: day * DAY,
        chosen: gi.chosen.label,
        engine: gi.engine.label,
        chosenRel: hg.agentRel,
        engineRel: hg.engineRel,
        holdRel: hg.holdRel,
        chosenPctNav: hg.agentPctNav,
        deviationValue: hg.deviationValue,
        regret: hg.regret,
        forecastPct: hg.forecastPct,
        best: best[0],
        components: rp.components,
        forecastComponents: fcst ? { fees: fcst.fees, incentives: fcst.incentives } : null,
        recentres: rp.recentres,
        exits: rp.exits,
        exitReason: rp.exitReason,
      };
      db.prepare(
        `INSERT INTO grades (cycle_id, run_id, graded_at, horizon_end, chosen, chosen_realized_usd, hold_realized_usd, unmanaged_realized_usd,
           best_hindsight_id, best_hindsight_usd, regret_usd, forecast_percentile, exited_range, forecast_p_exit, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        `${cycleId}:d${day}`,
        this.c.runId,
        t,
        gi.t + day * DAY,
        gi.chosen.label,
        hg.agentRel,
        hg.holdRel,
        best[0],
        best[1],
        hg.regret,
        hg.forecastPct === null ? null : hg.forecastPct / 100,
        gi.chosen.rule ? (rp.exits > 0 || rp.recentres > 0 ? 1 : 0) : null,
        JSON.stringify(json),
      );
      n += 1;
      if (gi.episodeId) {
        const out: OutcomeInput & { components: Record<string, number | null> } = {
          id: gi.episodeId,
          day,
          realUsd: r6(hg.agentRel - hg.holdRel),
          regretUsd: r6(hg.regret),
          pct: hg.forecastPct === null ? null : r6(hg.forecastPct / 100),
          devVsEngineUsd: r6(hg.deviationValue),
          best: best[0],
          exited: gi.chosen.rule ? rp.exits > 0 : null,
          incRatio: day === 7 && fcst && fcst.incentives > 0 ? r6(rp.components.incentives / fcst.incentives) : null,
          feeRatio: day === 7 && fcst && fcst.fees > 0 ? r6(rp.components.fees / fcst.fees) : null,
          // pooled sums (Σ realized / Σ forecast across episodes), not per-episode ratios
          components: { realFeesUsd: r6(rp.components.fees), realIncUsd: r6(rp.components.incentives), fcstFeesUsd: day === 7 && fcst ? r6(fcst.fees) : null, fcstIncUsd: day === 7 && fcst ? r6(fcst.incentives) : null },
        };
        this.store.appendOutcome(out);
      }
    }
    return n;
  }

  // ─────────────────────────────── report ───────────────────────────────

  report(): RunReport {
    const db = this.c.db;
    const id = this.c.runId;
    const c = db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(action = 'EXECUTE'), 0) AS executed, COALESCE(SUM(triggered), 0) AS triggered, MIN(ts) AS first, MAX(ts) AS last,
           COALESCE(SUM(CASE WHEN json_valid(policy_json) AND json_extract(policy_json, '$.blockedExecute') = 1 THEN 1 ELSE 0 END), 0) AS blocked
         FROM cycles WHERE run_id = ?`,
      )
      .get(id) as { n: number; executed: number; triggered: number; first: number | null; last: number | null; blocked: number };
    const marks = db.prepare('SELECT ts, nav_usd, in_range FROM book_marks WHERE run_id = ? ORDER BY ts').all(id) as Array<{ ts: number; nav_usd: number; in_range: number | null }>;
    let peak = -Infinity;
    let maxDd = 0;
    for (const m of marks) {
      peak = Math.max(peak, m.nav_usd);
      maxDd = Math.max(maxDd, peak - m.nav_usd);
    }
    const ir = marks.filter((m) => m.in_range !== null);
    const last = db.prepare('SELECT ts, s, state_json FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(id) as { ts: number; s: number; state_json: string } | undefined;
    let pm: PortfolioLedgerMark | null = null;
    let switches = 0;
    if (last) {
      const raw = JSON.parse(last.state_json) as { mark?: { R?: unknown } };
      const led = parsePortfolioLedgerState(raw);
      switches = led.switches;
      const R = typeof raw.mark?.R === 'number' ? raw.mark.R : this.lastR;
      if (R !== null && R > 0) pm = markPortfolioLedger(led, last.s, R, last.ts);
    }
    const sessions = db
      .prepare(`SELECT decision_json AS d FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') = 'session'`)
      .all(id) as Array<{ d: string }>;
    const byTrigger: Record<string, number> = {};
    const decisions: Record<string, number> = {};
    const ends: Record<string, number> = {};
    for (const s of sessions) {
      const j = JSON.parse(s.d) as { trigger: string[]; outcome: { end: string; decision: { decision: string } }; execution: { executed: boolean } };
      for (const tr of j.trigger) byTrigger[tr] = (byTrigger[tr] ?? 0) + 1;
      const k = `${j.outcome.decision.decision}${j.outcome.decision.decision === 'PROPOSE' ? (j.execution.executed ? ':executed' : ':blocked') : ''}`;
      decisions[k] = (decisions[k] ?? 0) + 1;
      ends[j.outcome.end] = (ends[j.outcome.end] ?? 0) + 1;
    }
    const grades = db.prepare('SELECT json FROM grades WHERE run_id = ?').all(id) as Array<{ json: string }>;
    const gj = grades.map((g) => JSON.parse(g.json) as AgentGradeJson);
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    const d1 = gj.filter((g) => g.day === 1);
    const d7 = gj.filter((g) => g.day === 7);
    const fires = (db.prepare(`SELECT COUNT(*) AS n FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') = 'rule-fire'`).get(id) as { n: number }).n;
    return {
      runId: id,
      mode: this.c.mode,
      cycles: c.n,
      executed: c.executed,
      triggered: c.triggered,
      decisionSteps: { llm: this.decider === 'agent' ? sessions.length : 0, stub: this.decider === 'engine' ? sessions.length : 0, fallbackHold: 0, untriggered: c.n - c.triggered, noEvaluation: 0 },
      blockedExecutes: c.blocked,
      windowStart: c.first,
      windowEnd: c.last,
      final: pm
        ? { ts: pm.ts, S: pm.S, navUsd: pm.navUsd, holdNavUsd: pm.holdNavUsd, unmanagedNavUsd: pm.unmanagedNavUsd, feesUsd: pm.feesUsd, unmanagedFeesUsd: pm.unmanagedFeesUsd, costsUsd: pm.costsUsd, excessVsHoldUsd: pm.excessVsHoldUsd, excessVsUnmanagedUsd: pm.excessVsUnmanagedUsd }
        : null,
      timeInRange: ir.length ? ir.filter((m) => m.in_range === 1).length / ir.length : null,
      maxDrawdownUsd: marks.length ? maxDd : null,
      graded: grades.length,
      calibration: null,
      agent: {
        decider: this.decider,
        engineVersion: AGENT_ENGINE_VERSION,
        sessions: sessions.length,
        sessionsByTrigger: byTrigger,
        decisions,
        ends,
        fires,
        firesBlocked: this.st.counters.firesBlocked,
        cosignRequired: this.st.counters.cosignRequired,
        llmCostUsd: this.st.counters.llmCostUsd,
        grades: { day1: d1.length, day7: d7.length, meanDeviation1Usd: mean(d1.map((g) => g.deviationValue)), meanDeviation7Usd: mean(d7.map((g) => g.deviationValue)) },
        final: pm,
        switches,
      },
    };
  }

}
