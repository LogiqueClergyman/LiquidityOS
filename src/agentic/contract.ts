/**
 * AGENT MODE contract (types + constants only). Binding for src/agentic/**, src/earn/policy/** and the loop
 * integration. Design: research/17-agent-spec.md (local), built on research 13 (session), 14 (own thin loop +
 * Hedera Agent Kit plugin), 15 (memory), 16 (quant tools, weekly risk budget).
 *
 * The LLM is the decision-maker: each session it receives a compact anonymized briefing, calls deterministic
 * tools (pure functions of a snapshot frozen at session start), and ends with `submit_decision`
 * (HOLD | PROPOSE target [+ one standing rule] + memory ops). Deterministic validation (the whole engine:
 * target construction and costs, the 7-day policy simulator, the weekly risk budget, the mandate, the policy
 * gate) accepts or rejects; one retry; otherwise HOLD. The engine's own preferred action (engine policy) is
 * advice in the briefing, the engine-only decider, and the comparison baseline.
 *
 * Units: as src/earn/contract.ts (S = USD per HBAR, R = HBAR per SAUCE, assets USDC/HBAR/SAUCE).
 * Model-facing content is always anonymized (live and replay alike): pools POOL_1..4, tokens TOKEN_A..C,
 * prices only as relative changes, no dates. Code-facing types below use REAL keys; the anonymizer maps them.
 */
import type { MandateCheck, PoolKey, PortfolioMarket, PortfolioState, V2PoolKey } from '../earn/contract.ts';
import type { LlmProviderName, LlmUsage } from '../agent/llm/types.ts';

export const AGENT_ENGINE_VERSION = 'earn-1.1.0';
export const AGENT_PROTOCOL_VERSION = 'agent-1';

// ───────────────────────────────────────── risk appetite ─────────────────────────────────────────

export type RiskAppetite = 'conservative' | 'balanced' | 'aggressive';

/**
 * Weekly risk budget (research 16 §6). worstWeek = −CVaR5 of the simulated 7-day excess of the WHOLE pot vs the
 * mandate benchmark (SAUCE counted as HBAR at R0, held, unstaked), in % of NAV, with the action's standing rule.
 * Pass iff (worstWeek + seMult·se ≤ worstWeekPctNav OR worstWeek·NAV/100 ≤ floorUsd) AND every stress loss ≤ stressPctNav.
 */
export interface RiskBudget {
  appetite: RiskAppetite;
  worstWeekPctNav: number;
  stressPctNav: number;
  floorUsd: number;
  seMult: number;
}

export const RISK_BUDGETS: Readonly<Record<RiskAppetite, RiskBudget>> = Object.freeze({
  conservative: { appetite: 'conservative', worstWeekPctNav: 1, stressPctNav: 2, floorUsd: 5, seMult: 2 },
  balanced: { appetite: 'balanced', worstWeekPctNav: 3, stressPctNav: 6, floorUsd: 5, seMult: 2 },
  aggressive: { appetite: 'aggressive', worstWeekPctNav: 6, stressPctNav: 12, floorUsd: 5, seMult: 2 },
});

export const DEFAULT_APPETITE: RiskAppetite = 'balanced';

// ───────────────────────────────────────── action space ─────────────────────────────────────────

/** Tick-realizable band half-widths in % (pool-2 spacing 60 ≈ 0.6%, pool-9 spacing 30 ≈ 0.3%). */
export const WIDTHS_PCT = [0.6, 1.2, 1.8, 2.4, 3.0, 4.8, 6.0, 9.6, 19.2] as const;
export type WidthPct = (typeof WIDTHS_PCT)[number];

/** Max share of NAV in one leg (the mandate and risk budget usually bind earlier). */
export const MAX_LEG_FRAC_NAV = 0.5;

/** One position of a target. V2 legs need widthPct (band centred on the current price); V1 legs use null (full range; staked in the farm when the pool has one). */
export interface TargetLeg {
  pool: PoolKey;
  widthPct: WidthPct | null;
  fracNav: number; // value of the position / pot NAV at decision prices, (0, MAX_LEG_FRAC_NAV]
}

/**
 * A target allocation: ≤ 3 legs, at most one per pool. Pools not listed are exited. A listed V2 leg whose existing
 * position already has the same band and size (±2%) is kept untouched. Tokens needed by the legs come from idle
 * balances and exited positions with the minimal swaps (HBAR↔USDC on pool 9, HBAR↔SAUCE on pool 2); SAUCE not
 * needed by a leg is converted to HBAR; the remaining USDC/HBAR stays idle (HBAR natively staked).
 * `legs: []` = exit everything (RESERVE). HOLD is not a target: it is decision 'HOLD'.
 */
export interface TargetSpec {
  legs: TargetLeg[];
  /**
   * Optional idle rebalance (absent / null = none, the default and the engine menu's form): after the legs, ONE pool-9
   * swap of idle HBAR ↔ USDC moves the pot's USD value share as close to this value (0..1) as idle balances allow.
   * The only way to restore the USD share when prices push the pot out of the mandate (legs alone leave idle tokens
   * as they are).
   */
  idleUsdShare?: number | null;
}

export type RuleKind = 'static' | 'recentre';

/**
 * A standing rule managing ONE V2 leg of the accepted target between sessions (executed deterministically on the
 * 5-minute grid; every fire is validated by the policy gate and recorded). τ-reset family (research 16 §1.4).
 */
export interface StandingRule {
  pool: V2PoolKey;
  kind: RuleKind; // 'static' = never re-centre (only the exit conditions apply)
  widthPct: WidthPct; // band used when re-centring
  checkSec: 300 | 3600;
  delaySec: 0 | 1800 | 3600; // re-centre only after being out of range this long
  thresholdPct: 0 | 0.5 | 1; // re-centre only when the price is beyond the band by this much (% of price)
  minIncentiveUsdPerDay: number | null; // re-centre only while our modeled incentive rate ≥ X
  exitIfIncentiveBelowUsdPerDay: number | null; // exit the leg if our modeled incentive rate < X
  stopLossPctNav: number | null; // exit the leg if its running excess vs benchmark < −X % of NAV
  maxFiresPer24h: 1 | 2 | 3 | 4 | 6;
  expiresInH: number; // 6..72 (default 48)
}

/** Facts a rule sees at one 5-minute check (computed by code from data at or before the check time). */
export interface RuleFacts {
  t: number;
  /** Seconds the leg has been continuously out of range (0 in range). */
  outOfRangeSec: number;
  /** How far the price is beyond the band edge, in % of price (0 in range). */
  beyondPct: number;
  /** Our modeled incentive rate for the leg at t (USD/day), null if the pool has no incentive. */
  incentiveUsdPerDay: number | null;
  /** Running excess of the leg vs its benchmark since the rule's start, % of NAV (null when unknown). */
  runningExcessPctNav: number | null;
  /** Fires of this rule in the trailing 24 h. */
  fires24h: number;
  /** The rule's expiry has passed. */
  expired: boolean;
}

export type RuleAction = { kind: 'none' } | { kind: 'recentre' } | { kind: 'exit'; reason: 'INCENTIVE_LOW' | 'STOP_LOSS' | 'EXPIRED' };

/** One deterministic rule evaluation (shared by the simulator, realized grading/backtests and the live/replay executor). */
export type RuleStep = (rule: StandingRule, facts: RuleFacts) => RuleAction;

export const DEFAULT_RULE_EXPIRY_H = 48;
export const MAX_ACTIVE_RULES = 3;

// ───────────────────────────────────────── snapshot ─────────────────────────────────────────

/** Liquidity observations of a V2 pool for the share Φ(ℓ) (research 16 §1.2): weighted histogram of active L_raw. */
export interface LiquidityObs {
  /** Bin centres of active L_raw (ascending), ≤ 64 bins, from the trailing 7 days of swaps (post-swap L in force until the next swap). */
  lraw: number[];
  timeWeights: number[]; // seconds in force per bin (LARI share)
  notionalWeights: number[]; // swap notional USD per bin (fee share)
}

/** History available to the policy simulator and analysis tools at t (nothing at or after t). */
export interface PolicyHistory {
  stepSec: 300;
  /** Slot end of the newest row (⌊t/300⌋·300). Rows are oldest → newest, aligned, ≤ 30 days (≥ 14 days required, 7 as fallback). */
  endTs: number;
  sRet: number[]; // 5-min log returns of S
  rRet: number[]; // 5-min log returns of R
  vol: Record<PoolKey, number[]>; // 5-min USD volume per pool, aligned
  /** Hourly log returns (last ≤ 30 days), for the σ targets (EWMA half-life 3 d on hourly r²). */
  hourlyS: number[];
  hourlyR: number[];
  liquidity: Record<V2PoolKey, LiquidityObs>;
  /** True when a |daily R move| ≥ 10% is inside the history (reported by simulate_policy). */
  containsJump: boolean;
  floorTs?: number; // data floor applied (no data before it)
}

export interface IncentiveContext {
  epoch: number | null;
  /** Hours to the next incentive epoch start (null if unknown). */
  hoursToEpoch: number | null;
  /** Pool → our modeled incentive USD/day per $1,000 deployed at a ±1.2% band at t (for the briefing table). */
  usdPerDayPer1k: Partial<Record<PoolKey, number>>;
  /** Last ≤ 4 epochs' pool-level incentive index (current = 1) per pool, oldest → newest. */
  trend: Partial<Record<PoolKey, number[]>>;
}

/** The engine's own preferred action (deterministic; advice, fallback decider, baseline). */
export interface EnginePolicyChoice {
  id: string; // e.g. 'HOLD', 'RESERVE', 'P3_W1.2_F25_RECENTRE' (real keys; anonymized when rendered)
  decision: 'HOLD' | 'PROPOSE';
  target: TargetSpec | null;
  rule: StandingRule | null;
  meanPctNav: number; // simulated 7-day mean excess vs benchmark
  worstWeekPctNav: number;
  /** The evaluated menu (id, mean, worstWeek, pass) for the briefing's options table. */
  menu: Array<{ id: string; meanPctNav: number; p05PctNav: number; worstWeekPctNav: number; costUsd: number; pass: boolean }>;
  reason: string;
}

export interface ActiveRule {
  id: string; // R<n>
  version: number;
  rule: StandingRule;
  status: 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'RETIRED';
  createdTs: number;
  expiresTs: number;
  firesTotal: number;
  fires24h: number;
  netVsHoldUsd: number | null; // code-computed result of its fires so far
}

/** Frozen at session start; every tool output is a pure function of (snapshot, input, derived seed). */
export interface SessionSnapshot {
  v: 1;
  engineVersion: typeof AGENT_ENGINE_VERSION;
  sessionId: string; // `${runId}:S${seq}`
  runId: string;
  seq: number;
  t: number;
  mode: 'replay' | 'live';
  trigger: string[];
  pot: PortfolioState;
  market: PortfolioMarket;
  history: PolicyHistory;
  incentives: IncentiveContext;
  mandate: import('../earn/contract.ts').Mandate;
  risk: RiskBudget;
  engine: EnginePolicyChoice;
  activeRules: ActiveRule[];
  memory: { head: string; digestJson: string }; // canonical compact digest (≤ 2,400 chars), already anonymized
  /** Session counters for the briefing. */
  stats: { hoursSinceLastSession: number | null; sessionsSoFar: number };
}

// ───────────────────────────────────────── simulation / risk ─────────────────────────────────────────

export interface PolicySimVariant {
  id: string;
  /** The pot right after executing the target (costs deducted) — from buildTarget. HOLD variant: the current pot. */
  start: PortfolioState;
  /** Entry costs already paid (USD), reported in components. */
  entryCostUsd: number;
  rules: StandingRule[]; // ≤ 1 per V2 leg; legs without a rule are held static
}

export interface PolicyScenario {
  incentiveMultAfterEpoch?: number; // applied at the known next epoch start inside the horizon
  rVolMult?: number; // ≥ 1
  sVolMult?: number; // ≥ 1
  crowdingMult?: number; // ≥ 1 (multiplies competing active L)
}

export interface PolicySimRequest {
  horizonDays: 1 | 3 | 7;
  variants: PolicySimVariant[]; // ≤ 5 (the HOLD variant is always added by the simulator)
  paths?: number; // default 2000 (4000 when a budget check is within 2 se)
  scenario?: PolicyScenario;
  seedHex: string;
  /** Rules treated as renewed for the whole horizon (no expiry exit). Default true (owner decision 2026-12-06). */
  renewRules?: boolean;
  /**
   * Standing rules that keep managing the CURRENT pot under HOLD (the pot's ACTIVE rules whose pool is held as a V2 leg).
   * Without them HOLD would be simulated as a static pot while the same pot under its own rule appears as a "variant",
   * making the engine flip between the two. Default none.
   */
  holdRules?: StandingRule[];
}

export interface PolicySimRow {
  id: string;
  excessUsd: { mean: number; p05: number; p50: number; p95: number; cvar5: number; cvar5Se: number };
  excessPctNav: { mean: number; p05: number; cvar5: number; cvar5Se: number };
  /** Day-1 slice (for 24 h grading/calibration). */
  day1Usd: { mean: number; p05: number; p50: number; p95: number };
  pLoss: number;
  recentres: number;
  exits: number;
  timeInRange: number;
  componentsUsd: { fees: number; incentives: number; staking: number; costs: number; priceEffect: number };
  vsHold?: { meanDiffUsd: number; meanDiffSe: number; pBetter: number }; // CRN paired vs the HOLD variant
}

export interface PolicySimResult {
  engineVersion: typeof AGENT_ENGINE_VERSION;
  horizonDays: number;
  paths: number;
  seed: string;
  pathModel: { historyDays: number; meanBlockH: number; sigmaS24h: number; sigmaR24h: number; jumpPerWeek: number; historyContainsJump: boolean; feeCalibration: Record<V2PoolKey, number> };
  rows: PolicySimRow[]; // HOLD first, then the variants in request order
  stress: Array<{ id: 'trend-day' | 'worst-dev-week'; byVariant: Record<string, { excessUsd: number; pctNav: number }> }>;
  notes: string[];
}

export interface RiskCheck {
  appetite: RiskAppetite;
  worstWeekPctNav: number;
  worstWeekSePctNav: number;
  stressPctNav: number; // worst stress loss (positive = loss)
  limitWorstWeek: number;
  limitStress: number;
  pass: boolean;
  codes: Array<'RISK_BUDGET' | 'STRESS' | 'MC_NOISE'>;
}

// ───────────────────────────────────────── decision ─────────────────────────────────────────

export type MemoryTag = 'incentives' | 'volatility' | 'range' | 'costs' | 'epoch' | 'crowding' | 'exits' | 'sizing' | 'risk' | 'timing';
export type ClaimMetric = 'incentiveRatioChosen' | 'feeRatioChosen' | 'in90Band' | 'executeMeanVsHoldUsd' | 'meanRegretUsd' | 'ruleNetVsHoldUsd' | 'exitRate';

export interface Claim {
  metric: ClaimMetric;
  filter: {
    trigger: string | null;
    family: string | null;
    incentiveTrend: 'down' | 'flat' | 'up' | null;
    volRegime: 'low' | 'mid' | 'high' | null;
    epochPhase: 'lt12h' | '12to48h' | 'gt48h' | null;
  };
  op: '>=' | '<=';
  threshold: number;
  minN: number; // ≥ 20
  window: number; // last graded, ≤ 500
}

/** Memory writes, only via submit_decision (research 15 §5.2). Rate limits are enforced in code. */
export interface MemoryOps {
  plan: { text: string; reviewAfterSessions: number } | null;
  hypotheses: Array<{ op: 'open' | 'close'; ref: string | null; claim: Claim | null; text: string | null }>;
  notes: Array<{
    kind: 'LESSON' | 'OBSERVATION' | 'PROCEDURAL_PROPOSAL';
    text: string;
    tags: MemoryTag[];
    evidence: string[]; // D…, N…, R… ids
    claim: Claim | null;
    supersedes: string | null;
    confidence: 'low' | 'medium' | 'high';
  }>;
  retireRule: string | null; // R<n> to retire (adding a rule = submit_decision.rule)
}

/** The terminal tool's input (REAL keys after de-anonymization). */
export interface AgentDecision {
  decision: 'HOLD' | 'PROPOSE';
  target: TargetSpec | null;
  rule: StandingRule | null;
  justification: string; // ≤ 300 chars; numbers must come from cited outputs or the briefing
  cites: string[]; // 't<n>' tool-call ordinals and/or 'B' (briefing)
  confidence: 'low' | 'medium' | 'high';
  memory: MemoryOps | null;
}

export type ValidationCode =
  | 'SCHEMA'
  | 'NOT_REALIZABLE'
  | 'INSUFFICIENT_FUNDS'
  | 'MANDATE'
  | 'RISK_BUDGET'
  | 'STRESS'
  | 'MC_NOISE'
  | 'POLICY'
  | 'NOT_EVALUATED' // PROPOSE without a cited evaluate_target on the identical target + rule
  | 'CITATION'
  | 'RULE_INVALID'
  | 'NO_CHANGE'; // PROPOSE equal to the current pot

export interface ValidationResult {
  accepted: boolean;
  codes: ValidationCode[];
  /** Compact numbers shown to the model on rejection (display precision). */
  forModel: Record<string, unknown>;
  risk?: RiskCheck;
  mandate?: MandateCheck;
  policy?: { pass: boolean; reasons: string[] };
  /** Built target (accepted PROPOSE). */
  targetState?: PortfolioState;
  costUsd?: number;
  sim?: PolicySimResult;
  /** The autonomy cap is exceeded: execution must go through the owner co-sign path (not a rejection). */
  requiresCosign?: boolean;
}

// ───────────────────────────────────────── function signatures (implemented in src/earn/policy) ─────────────────────────────────────────

export type BuildTargetResult =
  | { ok: true; state: PortfolioState; costUsd: number; items: Array<{ label: string; hbar?: number; usd: number }>; kept: PoolKey[] }
  | { ok: false; code: 'NOT_REALIZABLE' | 'INSUFFICIENT_FUNDS'; reason: string };

/** Spec → the pot right after execution (costs deducted), at decision prices. Pure. */
export type BuildTarget = (pot: PortfolioState, spec: TargetSpec, market: PortfolioMarket, opts?: BuildTargetOptions) => BuildTargetResult;

export interface BuildTargetOptions {
  hbarUsd?: number;
  /**
   * Pools whose CURRENT position is kept untouched when the spec lists them (whatever its band / size), e.g. the other
   * legs of a standing-rule fire. Additive (loop integration).
   */
  keep?: readonly PoolKey[];
}

/** Multi-day Monte Carlo of variants with their rules on one joint path set (common random numbers). Pure. */
export type SimulatePolicy = (snap: Pick<SessionSnapshot, 'pot' | 'market' | 'history' | 'incentives' | 't'>, req: PolicySimRequest) => PolicySimResult;

/** Weekly risk budget check for one simulated row (+ stress). Pure. */
export type CheckRisk = (row: PolicySimRow, stressLossesPctNav: number[], budget: RiskBudget, navUsd: number) => RiskCheck;

// ───────────────────────────────────────── tools and session ─────────────────────────────────────────

export type ToolErrorCode = 'ARG_RANGE' | 'ARGS_SCHEMA' | 'ARGS_INVALID_JSON' | 'UNKNOWN_ALIAS' | 'UNKNOWN_TOOL' | 'NOT_REALIZABLE' | 'DUPLICATE_CALL' | 'TOOL_BUDGET_EXHAUSTED' | 'INTERNAL';

export type ToolEnvelope =
  | { ok: true; id: string; left: number; data: unknown; truncated?: boolean }
  | { ok: false; id: string; left: number; err: ToolErrorCode; hint: string };

/** Execution context of one tool call (pure: no clock, no network, no DB writes). */
export interface ToolContext {
  snap: SessionSnapshot;
  ordinal: number; // 1-based call ordinal in the session ('t<n>')
  /** sha256(sessionId ‖ ordinal ‖ canonical(args)) — Monte Carlo tools seed from it. */
  seed: string;
  /** Read-only memory view frozen at the session head (implemented in src/agentic/memory). */
  memory: MemoryReader;
}

/** Read-only memory queries for the mem_* tools (outputs are JSON-able, already anonymized by the reader). */
export interface MemoryReader {
  decisions(q: Record<string, unknown>): unknown;
  decision(id: string, detail: 'concise' | 'full'): unknown;
  stats(q: Record<string, unknown>): unknown;
  notes(q: Record<string, unknown>): unknown;
}

/** One tool, defined once (zod input + pure run); adapted to Anthropic/OpenAI tool specs and to a Hedera Agent Kit plugin. */
export interface AgentTool<I = unknown> {
  name: string;
  description: string; // ≤ 3 sentences: when to use, cost, units
  /** JSON Schema of the input (strict: all properties required, nullable instead of optional, additionalProperties false). */
  inputJsonSchema: Record<string, unknown>;
  parse(raw: unknown): { ok: true; value: I } | { ok: false; hint: string };
  run(ctx: ToolContext, input: I): { ok: true; data: unknown } | { ok: false; err: ToolErrorCode; hint: string };
  maxOutputChars: number; // ≤ 4,000
  investigation: boolean; // counts against the investigation budget (false only for submit_decision)
}

// ───────────────────────────────────────── provider tool loop ─────────────────────────────────────────

export type LoopBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; raw: unknown } // opaque provider block, resent verbatim
  | { type: 'tool_use'; id: string; name: string; input: unknown; rawArguments?: string };

export type LoopUserPart = { type: 'text'; text: string } | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean };

export type LoopMessage = { role: 'user'; content: LoopUserPart[] } | { role: 'assistant'; content: LoopBlock[]; raw: unknown };

export interface LoopToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  strict: boolean;
}

export interface LoopRequest {
  system: string;
  tools: LoopToolDef[];
  messages: LoopMessage[];
  maxTokens: number;
  /** TTL of the static prefix (tools + system) cache entry. */
  staticCacheTtl: '5m' | '1h';
  timeoutMs?: number;
}

export type LoopStopReason = 'tool_use' | 'end_turn' | 'max_tokens' | 'refusal' | 'other';

export interface LoopResponse {
  content: LoopBlock[];
  /** Exact provider content for verbatim resend (Anthropic content blocks incl. thinking signatures; OpenAI message). */
  raw: unknown;
  stopReason: LoopStopReason;
  usage: LlmUsage;
  costUsd: number;
  latencyMs: number;
  /** sha256 of the exact request body bytes sent and of the raw response body. */
  requestBodyHash: string;
  rawHash: string;
  requestId?: string;
}

export interface ToolLoopProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  /** Per-request worst-case cost estimate (for LlmBudget.reserve). */
  worstCaseUsd(req: LoopRequest): number;
  send(req: LoopRequest): Promise<LoopResponse>;
  /** Cumulative request reliability counters (requests, failed attempts, retries, unrecovered), when tracked. */
  requestStats?(): { requests: number; ok: number; failedAttempts: number; retries: number; unrecovered: number; byCause: Record<string, number>; waitMs: number };
}

/** How a session ended. */
export type SessionEnd = 'ACCEPTED' | 'HOLD' | 'HOLD_REJECTED' | 'HOLD_NO_TERMINAL' | 'HOLD_BUDGET' | 'HOLD_STEP_LIMIT' | 'HOLD_REFUSAL' | 'HOLD_TRUNCATED' | 'HOLD_LLM_ERROR';

export interface SessionLimits {
  maxInvestigationCalls: number; // 8
  maxRequests: number; // 12
  maxTokensPerRequest: number; // 4096
  maxOutputTokensPerSession: number; // 10,000
  maxInputTokensPerRequest: number; // 60,000
}

export const DEFAULT_SESSION_LIMITS: Readonly<SessionLimits> = Object.freeze({
  maxInvestigationCalls: 8,
  maxRequests: 12,
  // sized for reasoning models: Nemotron 3.5 Super (reasoning 'low') writes 2.5-4k reasoning tokens before its first call
  maxTokensPerRequest: 16_384,
  maxOutputTokensPerSession: 40_000,
  maxInputTokensPerRequest: 60_000,
});

export interface SessionOutcome {
  sessionId: string;
  end: SessionEnd;
  decision: AgentDecision; // HOLD when forced
  validation: ValidationResult | null;
  transcriptHash: string;
  toolRoot: string;
  promptVersion: string;
  provider: LlmProviderName;
  model: string;
  requests: number;
  toolCalls: number;
  usage: LlmUsage;
  costUsd: number;
}
