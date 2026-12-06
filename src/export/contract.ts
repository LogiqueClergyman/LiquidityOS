/**
 * Data contract of the exported site data (scripts/export-data.ts → app/data/). The web app (app/) renders every chart
 * from these files at view time: nothing static is generated. All values are REPLAY / testnet values, never profit.
 *
 *   app/data/index.json           SiteIndex: every run's summary, windows, models, live evidence summary
 *   app/data/runs/<runId>.json    RunDetail: the full series, baselines, sessions, rule fires of one run
 *
 * Times are Unix seconds (UTC). Money is USD. Percentages are percent of NAV (1.5 = 1.5%).
 * Bump SITE_DATA_VERSION on a breaking change; the app shows a warning on an unknown major version.
 */
export const SITE_DATA_VERSION = 1;

export type RunKind = 'replay' | 'live';
export type Decider = 'agent' | 'engine' | 'baseline';

/** A replay window (development or held-out). */
export interface WindowInfo {
  /** Stable key: 'dev_week' | 'h2_week_a' | 'h2_week_b' | 'holdout2' | … */
  key: string;
  title: string;
  start: number;
  end: number;
  /** Held out: never used to tune prompts or parameters (out-of-sample). */
  heldOut: boolean;
  description: string;
}

/** An LLM (or the engine) as a decision-maker. */
export interface ModelInfo {
  /** Model id as reported by the run ('gemini-4-hydrogen', 'engine-earn-1.1.0', …). */
  id: string;
  /** Short display label ('Gemini 4 Hydrogen', 'Engine only (no LLM)'). */
  label: string;
  provider: string;
  decider: Decider;
  /** USD per million tokens, when known. */
  priceInPerMTok: number | null;
  priceOutPerMTok: number | null;
  /** Cost label: '$0.58' or '$0 (NVIDIA trial credits)'. */
  costNote: string | null;
}

/** LLM request reliability of a run (retries on dropped / overloaded / rate-limited requests). */
export interface RequestStats {
  requests: number;
  /** Requests that failed at least once (HTTP 429 / 5xx / network), before retries. */
  failedAttempts: number;
  /** Retries made. */
  retries: number;
  /** Requests that still failed after all retries (the session then fell back to HOLD). */
  unrecovered: number;
  /** Failed attempts by cause ('http_503', 'timeout', 'http_429', 'http_503_flex', …). */
  byCause?: Record<string, number>;
  /** Total back-off wait, ms. */
  waitMs?: number;
  /** Requests re-sent on the standard tier after a slow / refused Flex attempt. */
  tierFallbacks?: number;
}

/** Per-strategy result over the run's window (the agent or a baseline). */
export interface StrategyResult {
  key: string;
  label: string;
  description: string;
  /** NAV − value of the initial tokens held untouched, at the window end. */
  excessVsHoldUsd: number;
  /** Worst rolling 7-day Δ(NAV − hold), % of the NAV at the week start (positive = a loss). */
  worstWeekPct: number | null;
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  costsUsd: number;
}

export interface RunSummary {
  runId: string;
  kind: RunKind;
  decider: Decider;
  /** ModelInfo.id */
  model: string;
  provider: string;
  /** WindowInfo.key (live runs: 'live'). */
  window: string;
  start: number;
  end: number;
  days: number;
  /** Repeat index of the same frozen configuration on the same window (0 = first pass). */
  pass: number;
  status: 'done' | 'running' | 'failed';
  promptVersion: string | null;
  appetite: string;
  /** Worst-week risk budget, % of NAV. */
  riskBudgetPct: number;
  navStartUsd: number;
  navEndUsd: number;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number | null;
  /** Agent excess minus the naive farmer baseline's excess (same window), USD. */
  vsFarmerUsd: number | null;
  worstWeekPct: number | null;
  attribution: { feesUsd: number; incentivesUsd: number; stakingUsd: number; costsUsd: number };
  sessions: number;
  /** Sessions whose proposal was executed. */
  executed: number;
  ruleFires: number;
  /** Sessions where the final choice differed from the engine's own pick. */
  deviating: number;
  agreeing: number;
  /** Rejected submissions (validator / risk budget / mandate) that the model then corrected or turned into HOLD. */
  rejections: number;
  forcedHolds: number;
  llmCostUsd: number;
  tokens: { input: number; output: number; cacheRead: number };
  requestStats: RequestStats | null;
  runtimeSec: number | null;
  /** Relative path of the RunDetail file ('runs/<runId>.json'). */
  file: string;
}

/** One LLM (or engine) decision session. */
export interface SessionPoint {
  t: number;
  trigger: string[];
  decision: 'HOLD' | 'PROPOSE';
  executed: boolean;
  /** Session end: 'ACCEPTED' | 'HOLD_TRUNCATED' | 'HOLD_FALLBACK' | … */
  end: string;
  /** Human-readable target ('SAUCE/HBAR V2 ±0.6% 10% + re-centre rule', 'hold'). */
  chosen: string;
  /** The engine's own pick, same label format (null when unavailable). */
  engine: string | null;
  deviated: boolean;
  /** Justification, aliases translated to real names (one line). */
  why: string;
  /** Investigation tool calls (excluding submissions). */
  tools: number;
  requests: number;
  rejected: number;
  blockedBy: string | null;
  /** Realized value of the choice vs HOLD at day 1 / day 7, USD (null until graded). */
  gradeD1Usd: number | null;
  gradeD7Usd: number | null;
}

export interface RuleFirePoint {
  t: number;
  action: string;
  executed: boolean;
}

export interface RunDetail {
  version: number;
  summary: RunSummary;
  /** Hourly marks (columnar). excess = nav − hold. */
  series: { t: number[]; nav: number[]; hold: number[]; unmanaged: Array<number | null> };
  /** The agent and every baseline on the same window: final results. */
  strategies: StrategyResult[];
  /** Cumulative excess vs hold per strategy at each day boundary: t[i] = day end. */
  dailyCumulative: { t: number[]; byStrategy: Record<string, number[]> };
  sessions: SessionPoint[];
  fires: RuleFirePoint[];
  /** Executed position changes. */
  switches: Array<{ t: number; kind: string; chosen: string; notionalUsd: number | null }>;
  /** Pool share of the deployed value over the run (0..1). */
  poolShare: Record<string, number>;
  notes: string[];
}

/** Testnet / HCS evidence of the live agent (summary; the live app reads the API for detail). */
export interface LiveEvidence {
  network: 'testnet' | 'mainnet';
  hotAccount: string;
  treasuryAccount: string;
  hcsTopic: string;
  /** Latest verified receipt: sequence number, checks passed / total. */
  receipts: Array<{ seq: number; runId: string; ts: number; label: string; verified: string | null; txIds: string[] }>;
  explorerBase: string;
}

export interface SiteIndex {
  version: number;
  generatedAt: string;
  gitCommit: string | null;
  title: string;
  disclaimer: string;
  windows: WindowInfo[];
  models: ModelInfo[];
  runs: RunSummary[];
  live: LiveEvidence | null;
}
