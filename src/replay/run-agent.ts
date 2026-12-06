/**
 * One AGENT-MODE REPLAY run (research/17 §7, research/13 §9): the shared AgentLoop with `earning.decider` ('engine' =
 * the earn-1.1.0 engine policy, no LLM; 'agent' = the LLM session validated by earn-1.1.0) on a HistoricalPortfolioSource
 * (AGENT_SOURCE_SERIES: 30 days of 5-minute and hourly rows, data floor `minDataTs`) over a window — hourly cycles,
 * 5-minute checks / standing rules, sessions on triggers, day-1 / day-7 grades on the realized path — then:
 *   - the earning metrics (src/replay/metrics-earn.ts) of the run's marks (hourly grid + end),
 *   - the earning baselines over the SAME window and data floor (hold, unmanaged, idle+staked, naive farmer, static
 *     pool 2, V1 156) on the same ledger,
 *   - the agent process metrics (research/13 §9): sessions, tool calls per session, tools by name, validation
 *     rejections by code, forced-HOLD reasons, deviations from the engine choice and their realized value (day 7,
 *     paired), regret, calibration of the day-1 / day-7 forecasts, cost / tokens, co-sign count,
 *   - the realized worst week vs the weekly risk budget,
 * all written to runs.report_json (kind 'agent-replay-report', label 'REPLAY').
 *
 * Window convention (as run-earn.ts): steps t = start, start+300, …, end−300; the pot is advanced to `end` and marked
 * without a decision; cycles whose day-7 horizon crosses `end` are graded from the data after it (never past the
 * cache end; HOLDOUT-2's day-7 grades end 2026-06-12, before HOLDOUT-1).
 *
 * Data discipline: `minDataTs` is the data floor of every series and lookback (DEV 2026-09-05, HOLDOUT-2 2026-03-01).
 * A window touching HOLDOUT-1 is refused; one touching HOLDOUT-2 needs `allowHoldout2` (the final frozen runs only).
 *
 * LLM budget (decider 'agent'): `AgentRunBudget` on the LOOP clock (replay time, not wall time): a per-replay-day cap,
 * a per-run cap, and the audit rows through `LlmBudget` (llm_calls, day = the replay day; never the live wall-clock
 * day). Memory per run (replays start empty), static-prefix cache TTL '1h'.
 */
import { LlmBudget, utcDay, type ReserveMeta, type SettleMeta } from '../agent/budget.ts';
import { StubProvider } from '../agent/llm/stub.ts';
import { AGENT_ENGINE_VERSION, DEFAULT_APPETITE, DEFAULT_SESSION_LIMITS, RISK_BUDGETS, type RiskAppetite, type SessionLimits, type ToolLoopProvider } from '../agentic/contract.ts';
import { diffRequestStats } from '../agentic/llm/openai-loop.ts';
import { AGENT_SOURCE_SERIES } from '../agentic/snapshot.ts';
import { AgentLoop, writeEarnMark, type CycleSummary, type LoopMode } from '../core/loop.ts';
import type { AgentGradeJson, AgentTriggerConfig } from '../core/loop-agent.ts';
import { DEFAULT_MANDATE, type EarnCostModel, type EarnParams, type Mandate, type PoolKey, type PortfolioState } from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../earn/evaluate.ts';
import { advancePortfolioLedger, parsePortfolioLedgerState, type PortfolioLedgerState } from '../earn/ledger.ts';
import type { EarnPolicyEngine } from '../earn/policy/index.ts';
import { KAPPA_FEE, KAPPA_FEE_V1 } from '../earn/policy/simulate.ts';
import { assetUsd, mandateCheck, navUsd, valueUsd } from '../earn/portfolio.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../earn/source.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import { DEFAULT_POLICY } from '../policy/config.ts';
import type { DB } from '../store/db.ts';
import { EARN_BASELINE_SOURCE_OPTIONS, computeEarnBaselines, type EarnBaselineResult, type EarnBaselinesRun } from './baselines-earn.ts';
import { dailyExcess, finiteOrNull } from './metrics.ts';
import { computeEarnMetrics, toNavPoint, type EarnNavPoint, type EarnStrategyMetrics } from './metrics-earn.ts';
import { HOLDOUT, HOLDOUT2, HoldoutError, assertNotHoldout, assertNotHoldout2, historyBounds, iso, windowsOverlap, type ReplayWindow } from './windows.ts';

export const AGENT_REPORT_VERSION = 1;
export const AGENT_REPLAY_CYCLE_SEC = 3600;
export const AGENT_REPLAY_CHECK_SEC = 300;
const DAY = 86_400;
const WEEK = 7 * DAY;

export type AgentReplayDecider = 'engine' | 'agent';

// ───────────────────────────── budget on the loop clock ─────────────────────────────

/** Mutable replay clock (seconds) shared by the loop and the budget. */
export interface ReplayClock {
  t: number;
}

export interface AgentRunBudgetOptions {
  /** USD per replay day (UTC day of the loop time). */
  dailyCapUsd: number;
  /** USD for the whole run. */
  runCapUsd: number;
}

/**
 * SessionBudget of a replay run: reserve → settle per request, binding caps per replay day and per run (in memory,
 * isolated per run), audit rows in llm_calls through LlmBudget with the loop clock (day = the replay day). The inner
 * LlmBudget cap is not binding (llm_calls is shared by all runs: repeats of the same days must not share a cap).
 */
export class AgentRunBudget {
  readonly dailyCapUsd: number;
  readonly runCapUsd: number;
  private readonly audit: LlmBudget | null;
  private readonly open = new Map<string, { usd: number; day: string; audit: string | null }>();
  private readonly byDay = new Map<string, number>();
  private spent = 0;
  private reserved = 0;
  private seq = 0;
  denied = 0;
  requests = 0;

  constructor(
    db: DB | null,
    private readonly clock: ReplayClock,
    o: AgentRunBudgetOptions,
  ) {
    if (!(o.dailyCapUsd >= 0) || !(o.runCapUsd >= 0)) throw new Error('AgentRunBudget: caps must be ≥ 0');
    this.dailyCapUsd = o.dailyCapUsd;
    this.runCapUsd = o.runCapUsd;
    this.audit = db ? new LlmBudget(db, { dailyCapUsd: Number.MAX_SAFE_INTEGER, now: () => this.clock.t * 1000 }) : null;
  }

  private day(): string {
    return utcDay(this.clock.t * 1000);
  }

  reserve(worstCaseUsd: number, meta?: ReserveMeta): string | null {
    if (!Number.isFinite(worstCaseUsd) || worstCaseUsd < 0) return null;
    const day = this.day();
    const dayUsed = this.byDay.get(day) ?? 0;
    if (dayUsed + worstCaseUsd > this.dailyCapUsd + 1e-12 || this.spent + this.reserved + worstCaseUsd > this.runCapUsd + 1e-12) {
      this.denied += 1;
      return null;
    }
    const auditToken = this.audit ? this.audit.reserve(worstCaseUsd, meta ?? {}) : null;
    const token = `run-budget-${++this.seq}`;
    this.open.set(token, { usd: worstCaseUsd, day, audit: auditToken });
    this.byDay.set(day, dayUsed + worstCaseUsd);
    this.reserved += worstCaseUsd;
    this.requests += 1;
    return token;
  }

  settle(token: string, actualUsd: number, meta: SettleMeta): void {
    const r = this.open.get(token);
    if (!r) throw new Error(`AgentRunBudget.settle: unknown or already settled token ${token}`);
    this.open.delete(token);
    const usd = Number.isFinite(actualUsd) && actualUsd > 0 ? actualUsd : 0;
    this.reserved -= r.usd;
    this.spent += usd;
    this.byDay.set(r.day, (this.byDay.get(r.day) ?? 0) - r.usd + usd);
    if (this.audit && r.audit) this.audit.settle(r.audit, usd, meta);
  }

  spentUsd(): number {
    return this.spent;
  }

  summary(): { dailyCapUsd: number; runCapUsd: number; spentUsd: number; requests: number; denied: number; maxDayUsd: number } {
    return { dailyCapUsd: this.dailyCapUsd, runCapUsd: this.runCapUsd, spentUsd: this.spent, requests: this.requests, denied: this.denied, maxDayUsd: Math.max(0, ...this.byDay.values()) };
  }
}

// ───────────────────────────── options / report ─────────────────────────────

export interface RunAgentReplayOptions {
  db: DB;
  window: ReplayWindow;
  decider: AgentReplayDecider;
  /** Weekly risk appetite (default 'balanced'). */
  appetite?: RiskAppetite;
  /** decider 'agent': the tool-loop provider (never the stub). */
  provider?: ToolLoopProvider | null;
  /** decider 'agent': caps of the run budget (on the loop clock). */
  budget?: AgentRunBudgetOptions | null;
  label?: string;
  runId?: string;
  mode?: LoopMode;
  /** Delete an existing run with the same id first (default false: refused). */
  replace?: boolean;
  /** Data floor of every series (DEV 2026-09-05, HOLDOUT-2 2026-03-01). */
  minDataTs: number;
  /** The window may touch HOLDOUT-2: the final frozen runs only. */
  allowHoldout2?: boolean;
  /** Repeat index (stability runs: the same configuration k times; 0 = the main run). */
  repeat?: number;
  /** Stop after this many sessions (LLM development samples); the window then ends at the next hour. */
  maxSessions?: number;
  params?: EarnParams;
  costs?: EarnCostModel;
  mandate?: Mandate;
  limits?: Partial<SessionLimits>;
  maxSessionsPerDay?: number;
  triggers?: Partial<AgentTriggerConfig>;
  /** Tests: a cheaper engine. */
  policyEngine?: EarnPolicyEngine;
  includeBaselines?: boolean;
  gradeAfterWindow?: boolean;
  sourceOptions?: Partial<HistoricalPortfolioOptions>;
  baselineSourceOptions?: Partial<HistoricalPortfolioOptions>;
  log?: (msg: string) => void;
  progressEvery?: number;
  /** Extra top-level keys merged into the report (frozen-config ids, configKey, holdout flags). */
  extra?: Record<string, unknown>;
  /** Circuit breaker (decider 'agent'): abort the run after this many consecutive sessions in which an LLM request
   *  failed after every retry (provider outage), instead of silently filling the run with forced HOLDs. Default 3;
   *  0 = off. The run is marked failed; scripts/run-llm-with-fallback.sh re-runs it or falls back to another model. */
  maxConsecutiveLlmFailures?: number;
}

export class LlmOutageError extends Error {}

export interface AgentProcessMetrics {
  sessions: number;
  sessionsByTrigger: Record<string, number>;
  ends: Record<string, number>;
  forcedHoldReasons: Record<string, number>;
  decisions: Record<string, number>;
  executedSessions: number;
  ruleFires: number;
  ruleFiresBlocked: number;
  recentres: number;
  exits: number;
  cosignRequired: number;
  requestsPerSession: { mean: number | null; p95: number | null };
  toolCallsPerSession: { mean: number | null; p95: number | null };
  toolsByName: Record<string, number>;
  validationAttempts: number;
  validationRejectionsByCode: Record<string, number>;
  firstAttemptRejectionRate: number | null;
  nudges: number;
  deviation: {
    agreeing: number;
    deviating: number;
    classes: Record<string, number>;
    /** Σ over deviating sessions of (chosen − engine choice) realized at day 7, USD (paired on the same path). */
    valueD7Usd: number | null;
    valueD7Ci90: [number, number] | null;
    valueD1Usd: number | null;
    nD7: number;
  };
  regret: { meanD1Usd: number | null; meanD7Usd: number | null };
  calibration: AgentCalibration;
  cost: { usd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; perSessionUsd: number | null; cacheHitShare: number | null };
}

export interface AgentCalibration {
  /** Graded executed decisions with a forecast. */
  nD1: number;
  nD7: number;
  meanPitD1: number | null;
  meanPitD7: number | null;
  cov90D1: number | null;
  cov90D7: number | null;
  belowP5D7: number | null;
  /** Pooled realized / forecast components at day 7 (Σ realized / Σ forecast). */
  feesRealizedOverForecastD7: number | null;
  incentivesRealizedOverForecastD7: number | null;
}

export interface WorstWeek {
  /** Worst rolling 7-day Δ(NAV − hold) over the hourly grid, USD and % of the NAV at the week start. */
  worstUsd: number | null;
  worstPctNav: number | null;
  worstStartIso: string | null;
  /** Non-overlapping weeks from the window start. */
  weeksUsd: number[];
  budgetPctNav: number;
  breaches: number;
}

export interface AgentReplayReport {
  kind: 'agent-replay-report';
  label: 'REPLAY';
  version: number;
  runId: string;
  runLabel: string | null;
  mode: LoopMode;
  decider: AgentReplayDecider;
  engineVersion: typeof AGENT_ENGINE_VERSION;
  appetite: RiskAppetite;
  riskBudget: { worstWeekPctNav: number; stressPctNav: number };
  window: string;
  windowStart: number;
  windowEnd: number;
  /** The configured end (differs from windowEnd when a session cap stopped the run early). */
  windowEndPlanned: number;
  windowDays: number;
  minDataTs: number;
  allowHoldout2: boolean;
  repeat: number;
  provider: string;
  model: string;
  promptVersion: string | null;
  kappaFee: Record<string, number>;
  params: EarnParams;
  costs: EarnCostModel;
  mandate: Mandate;
  limits: SessionLimits;
  runtimeSec: number;
  cycles: number;
  executed: number;
  graded: number;
  agentKey: string;
  strategies: Record<string, EarnStrategyMetrics>;
  strategyDescriptions: Record<string, string>;
  baselines: Record<string, { description: string; entryCostUsd: number; recenters: number; recentersSkipped: number; warnings: Record<string, number> }>;
  daily: { dayStarts: number[]; byStrategy: Record<string, number[]> };
  worstWeek: Record<string, WorstWeek>;
  process: AgentProcessMetrics;
  budget: ReturnType<AgentRunBudget['summary']> | null;
  switchLog: Array<{ ts: number; kind: string; chosen: string; notionalUsd: number | null }>;
  deployValueShare: number;
  poolValueShare: Partial<Record<PoolKey, number>>;
  holdConsistencyUsd: number | null;
  unmanagedConsistencyUsd: number | null;
  startPrices: { S: number; R: number };
  endPrices: { S: number; R: number };
  finalPot: PortfolioState;
  notes: string[];
  [k: string]: unknown;
}

// ───────────────────────────── helpers ─────────────────────────────

export function agentKeyFor(decider: AgentReplayDecider): string {
  return decider === 'engine' ? 'engine_policy_1_1' : 'agent_llm';
}

/** Refuse HOLDOUT-1 always; HOLDOUT-2 unless allowHoldout2; a lookback below the floor that reaches a holdout. */
export function assertAgentDataDiscipline(window: Pick<ReplayWindow, 'start' | 'end'>, minDataTs: number, allowHoldout2: boolean): void {
  if (!Number.isFinite(minDataTs)) throw new Error('runAgentReplay: minDataTs (data floor) is required');
  assertNotHoldout(window.start, window.end, false);
  assertNotHoldout2(window.start, window.end, allowHoldout2);
  if (minDataTs > window.start) throw new Error(`runAgentReplay: data floor ${iso(minDataTs)} is after the window start ${iso(window.start)}`);
  if (windowsOverlap(minDataTs, window.start, HOLDOUT.start, HOLDOUT.end)) throw new HoldoutError(minDataTs, window.start);
  assertNotHoldout2(minDataTs, window.start, allowHoldout2);
}

/** Delete an agent-mode run with every row it owns (memory, sessions, grades, marks, cycles, runs). */
export function deleteAgentRun(db: DB, runId: string): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM session_steps WHERE session_id IN (SELECT id FROM llm_sessions WHERE run_id = ?)`).run(runId);
    for (const t of ['llm_sessions', 'memory_events', 'mem_episodes', 'mem_notes', 'mem_rules', 'grades', 'book_marks', 'cycles']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
    db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
  })();
}

/**
 * The DB as the agent loop sees it in a replay: every `db.transaction(fn)` runs as BEGIN IMMEDIATE (waits for the write
 * lock with the busy timeout). The memory store's append is a read-then-write transaction; deferred, it fails at once
 * with SQLITE_BUSY when another process (parallel replays, the live worker) committed since its read snapshot.
 * Nested transactions stay savepoints. Nothing else changes.
 */
export function withImmediateTransactions(db: DB): DB {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'transaction') {
        return (fn: (...a: unknown[]) => unknown) => {
          const tx = target.transaction(fn);
          const run = (...a: unknown[]) => tx.immediate(...a);
          return Object.assign(run, { deferred: tx.deferred, immediate: tx.immediate, exclusive: tx.exclusive, default: tx.default });
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as DB;
}

/** Log filter of a replay: blocked standing-rule fires (one line per 5-minute check) are counted by reason, not printed. */
export function blockedFireCounter(log: (m: string) => void): { log: (m: string) => void; counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  return {
    counts,
    log: (m: string) => {
      const x = /rule R\d+ (?:recentre|exit) at \d+: (blocked|not buildable) \(([^)]*)\)/.exec(m);
      if (x) {
        const k = `${x[1]}: ${(x[2] ?? '').split(/[;:]/)[0]?.trim() ?? '?'}`;
        counts[k] = (counts[k] ?? 0) + 1;
        return;
      }
      log(m);
    },
  };
}

// ───────────────────────────── the run ─────────────────────────────

export async function runAgentReplay(o: RunAgentReplayOptions): Promise<AgentReplayReport> {
  const started = performance.now();
  const { db, window } = o;
  const allowHoldout2 = o.allowHoldout2 ?? false;
  assertAgentDataDiscipline(window, o.minDataTs, allowHoldout2);
  if (o.decider === 'agent' && !o.provider) throw new Error("runAgentReplay: decider 'agent' needs a tool-loop provider");
  const appetite = o.appetite ?? DEFAULT_APPETITE;
  const params = o.params ?? DEFAULT_EARN_PARAMS;
  const costs = o.costs ?? DEFAULT_EARN_COSTS;
  const mandate: Mandate = { ...(o.mandate ?? params.mandate ?? DEFAULT_MANDATE) };
  const fireLog = blockedFireCounter(o.log ?? (() => {}));
  const log = fireLog.log;
  const repeat = o.repeat ?? 0;
  const runId = o.runId ?? `agent-${o.decider}-${window.name}${repeat ? `-r${repeat}` : ''}-${Date.now().toString(36)}`;
  if (o.replace) deleteAgentRun(db, runId);
  const { dataEnd } = historyBounds(db);
  if (window.end > dataEnd) throw new Error(`runAgentReplay: window end ${iso(window.end)} is after the history's data end ${iso(dataEnd)}`);

  const source = new HistoricalPortfolioSource(db, { ...AGENT_SOURCE_SERIES, now: window.start, minDataTs: o.minDataTs, ...(o.sourceOptions ?? {}) });
  source.reload();
  const clock: ReplayClock = { t: window.start };
  const budget = o.decider === 'agent' && o.budget ? new AgentRunBudget(db, clock, o.budget) : null;
  const limits: SessionLimits = { ...DEFAULT_SESSION_LIMITS, ...(o.limits ?? {}) };
  const reqStats0 = o.decider === 'agent' ? (o.provider?.requestStats?.() ?? null) : null;
  const loop = AgentLoop.create({
    db: withImmediateTransactions(db),
    source: source.base,
    runId,
    mode: o.mode ?? 'replay-test',
    ...(o.label !== undefined ? { label: o.label } : {}),
    params: DEFAULT_PARAMS,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: true },
    cycleSec: AGENT_REPLAY_CYCLE_SEC,
    checkSec: AGENT_REPLAY_CHECK_SEC,
    storeFullSnapshot: false,
    clock: {
      setNow(t: number) {
        clock.t = t;
        source.setNow(t);
      },
    },
    hooks: { log },
    earning: {
      params: { ...params, mandate },
      costs,
      source,
      mandate,
      decider: o.decider,
      risk: appetite,
      provider: o.decider === 'agent' ? (o.provider ?? null) : null,
      budget,
      staticCacheTtl: '1h',
      memoryMode: 'full',
      limits,
      ...(o.maxSessionsPerDay !== undefined ? { maxSessionsPerDay: o.maxSessionsPerDay } : {}),
      ...(o.triggers ? { triggers: o.triggers } : {}),
      ...(o.policyEngine ? { policyEngine: o.policyEngine } : {}),
      invoker: 'direct',
    },
  });

  try {
    const every = o.progressEvery ?? 168;
    let n = 0;
    let sessions = 0;
    let end = window.end;
    const breaker = o.decider === 'agent' ? (o.maxConsecutiveLlmFailures ?? 3) : 0;
    let lastUnrecovered = reqStats0?.unrecovered ?? 0;
    let failStreak = 0;
    for (let t = window.start; t <= window.end - AGENT_REPLAY_CHECK_SEC; t += AGENT_REPLAY_CHECK_SEC) {
      const c: CycleSummary | null = await loop.stepTo(t);
      if (!c) continue;
      n += 1;
      if (c.agent?.kind === 'session') {
        sessions += 1;
        const u = o.provider?.requestStats?.().unrecovered;
        if (breaker > 0 && u !== undefined) {
          failStreak = u > lastUnrecovered ? failStreak + 1 : 0;
          lastUnrecovered = u;
          if (failStreak >= breaker) throw new LlmOutageError(`LLM provider unavailable: ${failStreak} consecutive sessions ended by requests that failed after every retry (at ${iso(c.ts)}); run aborted`);
        }
      }
      if (n % every === 0) log(`[${runId}] ${iso(c.ts)} cycle ${c.seq}: NAV ${c.navUsd.toFixed(2)} vs hold ${c.excessVsHoldUsd.toFixed(2)} sessions ${sessions} (${((performance.now() - started) / 1000).toFixed(0)} s)`);
      if (o.maxSessions !== undefined && sessions >= o.maxSessions) {
        end = Math.min(window.end, Math.floor(t / AGENT_REPLAY_CYCLE_SEC) * AGENT_REPLAY_CYCLE_SEC + AGENT_REPLAY_CYCLE_SEC);
        for (let u = t + AGENT_REPLAY_CHECK_SEC; u <= end - AGENT_REPLAY_CHECK_SEC; u += AGENT_REPLAY_CHECK_SEC) await loop.stepTo(u);
        log(`[${runId}] session cap ${o.maxSessions} reached at ${iso(t)}: the window ends ${iso(end)}`);
        break;
      }
    }
    const win: ReplayWindow = { name: window.name, start: window.start, end };

    // final mark at the window end (accrual of the last interval; no decision)
    const led = loop.portfolioLedgerState();
    if (!led) throw new Error('runAgentReplay: no cycle ran');
    clock.t = win.end;
    source.setNow(win.end);
    const adv = await advancePortfolioLedger(led, source, win.end);
    const pEnd = source.pricesAtSync(win.end);
    writeEarnMark(db, runId, adv, pEnd.S, pEnd.R, win.end);

    // day-1 / day-7 grades of the last week from the data after the window (never past the cache end)
    if (o.gradeAfterWindow ?? true) {
      const tG = Math.min(win.end + WEEK, dataEnd);
      if (tG > win.end) await loop.gradeUntil(tG);
    }

    const lr = loop.report();
    const parts = agentReportParts(db, runId, win, {
      decider: o.decider,
      appetite,
      mandate,
      costs,
      minDataTs: o.minDataTs,
      initialNavUsd: adv.initialNavUsd,
      includeBaselines: o.includeBaselines ?? true,
      ...(o.baselineSourceOptions ? { baselineSourceOptions: o.baselineSourceOptions } : {}),
      model: o.provider?.model ?? null,
      log,
    });
    const pv = (db.prepare(`SELECT prompt_version AS v FROM llm_sessions WHERE run_id = ? LIMIT 1`).get(runId) as { v: string } | undefined)?.v ?? null;
    const report: AgentReplayReport = {
      kind: 'agent-replay-report',
      label: 'REPLAY',
      version: AGENT_REPORT_VERSION,
      runId,
      runLabel: o.label ?? null,
      mode: o.mode ?? 'replay-test',
      decider: o.decider,
      engineVersion: AGENT_ENGINE_VERSION,
      appetite,
      riskBudget: { worstWeekPctNav: RISK_BUDGETS[appetite].worstWeekPctNav, stressPctNav: RISK_BUDGETS[appetite].stressPctNav },
      window: window.name,
      windowStart: win.start,
      windowEnd: win.end,
      windowEndPlanned: window.end,
      windowDays: (win.end - win.start) / DAY,
      minDataTs: o.minDataTs,
      allowHoldout2,
      repeat,
      provider: o.decider === 'engine' ? 'engine' : (o.provider?.name ?? '?'),
      model: o.decider === 'engine' ? `engine-${AGENT_ENGINE_VERSION}` : (o.provider?.model ?? '?'),
      promptVersion: pv,
      kappaFee: { ...KAPPA_FEE, ...KAPPA_FEE_V1 },
      params,
      costs,
      mandate,
      limits,
      runtimeSec: (performance.now() - started) / 1000,
      cycles: lr.cycles,
      executed: lr.executed,
      graded: lr.graded,
      ...parts,
      budget: budget ? budget.summary() : null,
      requestStats: o.decider === 'agent' && o.provider?.requestStats ? diffRequestStats(reqStats0, o.provider.requestStats()) : null,
      ruleFireBlocks: fireLog.counts,
      endPrices: { S: pEnd.S, R: pEnd.R },
      finalPot: adv.book,
      notes: [
        'REPLAY: simulated on historical mainnet data with the live agent loop in AGENT MODE (no lookahead); not profit.',
        `Decider ${o.decider}: ${o.decider === 'engine' ? `the ${AGENT_ENGINE_VERSION} engine policy (deterministic, no LLM)` : 'an LLM session per trigger, validated by the engine'}; forced fallback is HOLD.`,
        'Excess vs hold = NAV − value of the initial token amounts (never staked); daily excess = Δ(NAV − hold) per UTC day.',
        'Attribution: price effect = Δexcess − fees − incentives − staking + costs.',
        `Data floor (minDataTs): ${iso(o.minDataTs)}; series and lookbacks read nothing older.`,
        'Worst week: the worst rolling 7-day Δ(NAV − hold) on the hourly grid, as % of the NAV at the week start, vs the appetite budget.',
        'Grades: day 1 and day 7 after each session / rule fire on the realized path (chosen vs the engine choice vs HOLD, rules executed by ruleStep).',
      ],
      ...(o.extra ?? {}),
    };
    const safe = finiteOrNull(report);
    loop.finish(safe);
    db.prepare('UPDATE runs SET window_start = ?, window_end = ? WHERE id = ?').run(win.start, win.end, runId);
    return safe;
  } catch (e) {
    loop.fail(e);
    throw e;
  }
}

export interface AgentReportPartsOptions {
  decider: AgentReplayDecider;
  appetite: RiskAppetite;
  mandate: Mandate;
  costs: EarnCostModel;
  minDataTs: number;
  initialNavUsd: number;
  includeBaselines: boolean;
  baselineSourceOptions?: Partial<HistoricalPortfolioOptions>;
  model: string | null;
  log?: (msg: string) => void;
}

export type AgentReportParts = Pick<
  AgentReplayReport,
  'agentKey' | 'strategies' | 'strategyDescriptions' | 'baselines' | 'daily' | 'worstWeek' | 'process' | 'switchLog' | 'deployValueShare' | 'poolValueShare' | 'holdConsistencyUsd' | 'unmanagedConsistencyUsd' | 'startPrices'
>;

/**
 * The derived part of a report from the stored rows (marks, cycles, grades, sessions) — what runAgentReplay writes
 * after the loop, and what `rebuildAgentReport` recomputes (no decision is re-run).
 */
export function agentReportParts(db: DB, runId: string, win: Pick<ReplayWindow, 'start' | 'end'>, o: AgentReportPartsOptions): AgentReportParts {
  const series = agentModeSeries(db, runId, win.start, win.end, { mandate: o.mandate });
  const agentKey = agentKeyFor(o.decider);
  const agentMetrics = computeEarnMetrics(series.points, { initialNavUsd: o.initialNavUsd, mandate: o.mandate });
  let bl: EarnBaselinesRun | null = null;
  if (o.includeBaselines) {
    const bsrc = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, now: win.start, minDataTs: o.minDataTs, ...(o.baselineSourceOptions ?? {}) });
    bl = computeEarnBaselines({ source: bsrc, start: win.start, end: win.end, costs: o.costs, mandate: o.mandate, allowHoldout: false, ...(o.log ? { log: o.log } : {}) });
  }
  const dayRows = dailyExcess(series.points.map(toNavPoint));
  const byStrategy: Record<string, number[]> = { [agentKey]: dayRows.map((d) => d.excessUsd) };
  const strategies: Record<string, EarnStrategyMetrics> = { [agentKey]: agentMetrics };
  const strategyDescriptions: Record<string, string> = {
    [agentKey]: o.decider === 'engine' ? `Engine policy ${AGENT_ENGINE_VERSION} (deterministic, no LLM), appetite ${o.appetite}` : `LLM agent sessions (${o.model ?? '?'}) validated by ${AGENT_ENGINE_VERSION}, appetite ${o.appetite}`,
  };
  const baselines: AgentReplayReport['baselines'] = {};
  const budgetPct = RISK_BUDGETS[o.appetite].worstWeekPctNav;
  const worstWeek: Record<string, WorstWeek> = { [agentKey]: worstRealizedWeek(series.points, budgetPct) };
  for (const b of bl?.results ?? []) {
    strategies[b.name] = b.metrics;
    strategyDescriptions[b.name] = b.description;
    byStrategy[b.name] = dailyExcess(b.points.map(toNavPoint)).map((d) => d.excessUsd);
    baselines[b.name] = { description: b.description, entryCostUsd: b.entryCostUsd, recenters: b.recenters, recentersSkipped: b.recentersSkipped, warnings: b.warnings };
    worstWeek[b.name] = worstRealizedWeek(b.points, budgetPct);
  }
  const findB = (name: string): EarnBaselineResult | undefined => bl?.results.find((r) => r.name === name);
  const holdB = findB('hold');
  const unmB = findB('unmanaged_w5');
  const pLast = lastPoint(series.points);
  const p0 = series.points[0] as EarnNavPoint;
  return {
    agentKey,
    strategies,
    strategyDescriptions,
    baselines,
    daily: { dayStarts: dayRows.map((d) => d.dayStart), byStrategy },
    worstWeek,
    process: agentProcessMetrics(db, runId),
    switchLog: series.switchLog,
    deployValueShare: series.deployValueShare,
    poolValueShare: series.poolValueShare,
    holdConsistencyUsd: holdB ? Math.abs(pLast.holdNavUsd - lastPoint(holdB.points).navUsd) : null,
    unmanagedConsistencyUsd: unmB ? Math.abs(pLast.unmanagedNavUsd - lastPoint(unmB.points).navUsd) : null,
    startPrices: { S: p0.S, R: p0.R },
  };
}

/**
 * Recompute the derived part of an agent-mode report (series, metrics, baselines, worst week, process metrics) from
 * the run's rows. No decision is re-run (not a second look at a window). Without a stored report (a run that failed
 * at the report stage) the configuration comes from runs.params_json and `opts` (window, minDataTs required); the
 * window then ends at the last book mark. Returns the new report (also stored).
 */
export function rebuildAgentReport(
  db: DB,
  runId: string,
  opts: { includeBaselines?: boolean; baselineSourceOptions?: Partial<HistoricalPortfolioOptions>; log?: (m: string) => void; window?: ReplayWindow; minDataTs?: number } = {},
): AgentReplayReport {
  const old = readAgentReport(db, runId);
  const first = db.prepare('SELECT state_json FROM book_marks WHERE run_id = ? ORDER BY ts LIMIT 1').get(runId) as { state_json: string } | undefined;
  if (!first) throw new Error(`rebuildAgentReport: ${runId} has no marks`);
  const led = parsePortfolioLedgerState(JSON.parse(first.state_json));
  let base: AgentReplayReport;
  if (old) base = old;
  else {
    const run = db.prepare('SELECT mode, label, params_json FROM runs WHERE id = ?').get(runId) as { mode: LoopMode; label: string | null; params_json: string } | undefined;
    if (!run) throw new Error(`rebuildAgentReport: run ${runId} not found`);
    if (!opts.window || opts.minDataTs === undefined) throw new Error(`rebuildAgentReport: ${runId} has no stored report: pass window and minDataTs`);
    const p = JSON.parse(run.params_json) as { earning?: { decider?: AgentReplayDecider; params?: EarnParams; mandate?: Mandate; costs?: EarnCostModel }; agent?: { risk?: { appetite?: RiskAppetite }; limits?: SessionLimits; provider?: { name: string; model: string } | null } };
    const lastMark = (db.prepare('SELECT MAX(ts) AS t FROM book_marks WHERE run_id = ?').get(runId) as { t: number }).t;
    const appetite = p.agent?.risk?.appetite ?? DEFAULT_APPETITE;
    const decider = p.earning?.decider ?? 'engine';
    base = {
      kind: 'agent-replay-report',
      label: 'REPLAY',
      version: AGENT_REPORT_VERSION,
      runId,
      runLabel: run.label,
      mode: run.mode,
      decider,
      engineVersion: AGENT_ENGINE_VERSION,
      appetite,
      riskBudget: { worstWeekPctNav: RISK_BUDGETS[appetite].worstWeekPctNav, stressPctNav: RISK_BUDGETS[appetite].stressPctNav },
      window: opts.window.name,
      windowStart: opts.window.start,
      windowEnd: Math.min(opts.window.end, lastMark),
      windowEndPlanned: opts.window.end,
      windowDays: (Math.min(opts.window.end, lastMark) - opts.window.start) / DAY,
      minDataTs: opts.minDataTs,
      allowHoldout2: windowsOverlap(opts.window.start, opts.window.end, HOLDOUT2.start, HOLDOUT2.end),
      repeat: 0,
      provider: decider === 'engine' ? 'engine' : (p.agent?.provider?.name ?? '?'),
      model: decider === 'engine' ? `engine-${AGENT_ENGINE_VERSION}` : (p.agent?.provider?.model ?? '?'),
      promptVersion: null,
      kappaFee: { ...KAPPA_FEE, ...KAPPA_FEE_V1 },
      params: p.earning?.params ?? DEFAULT_EARN_PARAMS,
      costs: p.earning?.costs ?? DEFAULT_EARN_COSTS,
      mandate: p.earning?.mandate ?? DEFAULT_MANDATE,
      limits: p.agent?.limits ?? { ...DEFAULT_SESSION_LIMITS },
      runtimeSec: Number.NaN,
      cycles: (db.prepare('SELECT COUNT(*) AS n FROM cycles WHERE run_id = ?').get(runId) as { n: number }).n,
      executed: (db.prepare(`SELECT COUNT(*) AS n FROM cycles WHERE run_id = ? AND action = 'EXECUTE'`).get(runId) as { n: number }).n,
      graded: (db.prepare('SELECT COUNT(*) AS n FROM grades WHERE run_id = ?').get(runId) as { n: number }).n,
      budget: null,
      endPrices: { S: Number.NaN, R: Number.NaN },
      finalPot: led.book,
      notes: ['Rebuilt from the stored rows of a run without a report (no decision re-run).'],
    } as unknown as AgentReplayReport;
  }
  const parts = agentReportParts(db, runId, { start: base.windowStart, end: base.windowEnd }, {
    decider: base.decider,
    appetite: base.appetite,
    mandate: base.mandate,
    costs: base.costs,
    minDataTs: base.minDataTs,
    initialNavUsd: led.initialNavUsd,
    includeBaselines: opts.includeBaselines ?? (old ? Object.keys(old.baselines ?? {}).length > 0 : true),
    ...(opts.baselineSourceOptions ? { baselineSourceOptions: opts.baselineSourceOptions } : {}),
    model: base.model,
    ...(opts.log ? { log: opts.log } : {}),
  });
  const rep = finiteOrNull({ ...base, ...parts, rebuiltAt: new Date().toISOString() }) as AgentReplayReport;
  db.prepare('UPDATE runs SET report_json = ? WHERE id = ?').run(JSON.stringify(rep), runId);
  return rep;
}

function lastPoint(points: readonly EarnNavPoint[]): EarnNavPoint {
  return points.reduce((a, b) => (b.ts >= a.ts ? b : a), points[0] as EarnNavPoint);
}

/** Read a stored agent-mode report (null when absent or another kind). */
export function readAgentReport(db: DB, runId: string): AgentReplayReport | null {
  const r = db.prepare('SELECT report_json FROM runs WHERE id = ?').get(runId) as { report_json: string | null } | undefined;
  if (!r?.report_json) return null;
  const j = JSON.parse(r.report_json) as Partial<AgentReplayReport>;
  return j.kind === 'agent-replay-report' ? (j as AgentReplayReport) : null;
}

// ───────────────────────────── the agent's NAV series ─────────────────────────────

interface MarkRow {
  ts: number;
  s: number;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number;
  costs_usd: number;
  state_json: string;
}

interface MarkExtras {
  R: number;
  stakingUsd: number;
  mandate: { usdShare: number; sauceShare: number };
  positions: Partial<Record<PoolKey, { inRange: boolean; valueUsd: number }>>;
  switches: number;
}

function earnedByPoolUsd(l: PortfolioLedgerState, S: number, R: number): { fees: Partial<Record<PoolKey, number>>; incentives: EarnNavPoint['incentivesUsd'] } {
  const fees: Partial<Record<PoolKey, number>> = {};
  const incentives: EarnNavPoint['incentivesUsd'] = {};
  for (const [k, v] of Object.entries(l.earnedByPool ?? {}) as Array<[PoolKey, { fees: Record<'USDC' | 'HBAR' | 'SAUCE', number>; incentives: Record<'USDC' | 'HBAR' | 'SAUCE', number> } | undefined]>) {
    if (!v) continue;
    fees[k] = valueUsd(v.fees, S, R);
    const by: Partial<Record<'USDC' | 'HBAR' | 'SAUCE', number>> = {};
    for (const a of ['USDC', 'HBAR', 'SAUCE'] as const) if (v.incentives[a] !== 0) by[a] = v.incentives[a] * assetUsd(a, S, R);
    incentives[k] = by;
  }
  return { fees, incentives };
}

const upperBound = (xs: readonly number[], x: number): number => {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] as number) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * The agent-mode run's earning NAV series from its book marks (as `earnAgentSeries` of the earning harness): one point
 * per hour of the grid start, start+3600, … (< end) plus `end` (the last mark at or before each grid time). Switches
 * and turnover come from the EXECUTE cycles (sessions and rule fires; turnover = the policy gate's notional). An action
 * in the very first cycle is preceded by a pre-action point (the D1 pot from the session's grade inputs, NAV = hold).
 */
export function agentModeSeries(db: DB, runId: string, start: number, end: number, opts: { mandate?: Mandate; markSec?: number } = {}): { points: EarnNavPoint[]; deployValueShare: number; poolValueShare: Partial<Record<PoolKey, number>>; switchLog: AgentReplayReport['switchLog'] } {
  const markSec = opts.markSec ?? AGENT_REPLAY_CYCLE_SEC;
  const marks = db.prepare('SELECT ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, costs_usd, state_json FROM book_marks WHERE run_id = ? ORDER BY ts').all(runId) as MarkRow[];
  if (marks.length === 0) throw new Error(`agentModeSeries: run ${runId} has no book marks`);
  const execs = (db.prepare(`SELECT ts, s, chosen, evaluation_json, decision_json FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY ts, seq`).all(runId) as Array<{ ts: number; s: number; chosen: string; evaluation_json: string; decision_json: string }>).map((r) => {
    const dj = JSON.parse(r.decision_json) as { kind?: string; execution?: { notionalUsd?: number | null }; grade?: { pot?: PortfolioState } | null };
    const ev = JSON.parse(r.evaluation_json) as { notionalUsd?: number };
    const notional = dj.kind === 'rule-fire' ? (ev.notionalUsd ?? null) : (dj.execution?.notionalUsd ?? null);
    return { ts: r.ts, S: r.s, kind: dj.kind ?? '?', chosen: r.chosen, notional, pot: dj.grade?.pot ?? null };
  });
  const markTs = marks.map((m) => m.ts);
  const execTs = execs.map((e) => e.ts);
  const cumTurn: number[] = [];
  execs.reduce((a, e, i) => (cumTurn[i] = a + (e.notional ?? 0)), 0);
  const grid: number[] = [];
  for (let t = start; t < end; t += markSec) grid.push(t);
  grid.push(end);
  const points: EarnNavPoint[] = [];
  let deploySum = 0;
  let nDeploy = 0;
  const poolSum: Partial<Record<PoolKey, number>> = {};
  const parsed = new Map<number, { led: PortfolioLedgerState; x: MarkExtras }>();
  const parse = (i: number) => {
    let p = parsed.get(i);
    if (!p) {
      const raw = JSON.parse((marks[i] as MarkRow).state_json) as { mark?: MarkExtras };
      if (!raw.mark) throw new Error(`agentModeSeries: mark ${(marks[i] as MarkRow).ts} of ${runId} has no earning extras`);
      p = { led: parsePortfolioLedgerState(raw), x: raw.mark };
      parsed.set(i, p);
    }
    return p;
  };
  const m0 = marks[0] as MarkRow;
  const e0 = execs[0];
  if (m0.ts === start && e0 && e0.ts === start && e0.pot) {
    const R0 = parse(0).x.R;
    const pot = e0.pot;
    const nav = navUsd(pot, e0.S, R0);
    const mc = mandateCheck(pot, e0.S, R0, opts.mandate ?? DEFAULT_MANDATE);
    const inRange: EarnNavPoint['inRange'] = {};
    for (const p of pot.positions) if (p.L > 0) inRange[p.pool] = p.kind === 'V1' || (p.Pa <= (p.pool === 'v2:9' ? e0.S : R0) && (p.pool === 'v2:9' ? e0.S : R0) < p.Pb);
    points.push({ ts: start, S: e0.S, R: R0, navUsd: nav, holdNavUsd: nav, unmanagedNavUsd: nav, feesUsd: {}, incentivesUsd: {}, stakingUsd: 0, costsUsd: pot.costsUsd, inRange, usdShare: mc.usdShare, sauceShare: mc.sauceShare, switches: 0, turnoverUsd: 0 });
  }
  for (const t of grid) {
    const i = upperBound(markTs, t) - 1;
    if (i < 0) continue;
    const m = marks[i] as MarkRow;
    const { led, x } = parse(i);
    const k = upperBound(execTs, t);
    const split = earnedByPoolUsd(led, m.s, x.R);
    const inRange: EarnNavPoint['inRange'] = {};
    let posUsd = 0;
    for (const [pool, v] of Object.entries(x.positions) as Array<[PoolKey, { inRange: boolean; valueUsd: number } | undefined]>) {
      if (!v) continue;
      if (!led.book.positions.some((p) => p.pool === pool && p.L > 0)) continue;
      inRange[pool] = v.inRange;
      posUsd += v.valueUsd;
      if (t < end) poolSum[pool] = (poolSum[pool] ?? 0) + (m.nav_usd > 0 ? v.valueUsd / m.nav_usd : 0);
    }
    if (t < end) {
      deploySum += m.nav_usd > 0 ? posUsd / m.nav_usd : 0;
      nDeploy += 1;
    }
    points.push({
      ts: t,
      S: m.s,
      R: x.R,
      navUsd: m.nav_usd,
      holdNavUsd: m.hold_nav_usd,
      unmanagedNavUsd: m.unmanaged_nav_usd,
      feesUsd: split.fees,
      incentivesUsd: split.incentives,
      stakingUsd: x.stakingUsd,
      costsUsd: m.costs_usd,
      inRange,
      usdShare: x.mandate.usdShare,
      sauceShare: x.mandate.sauceShare,
      switches: k,
      turnoverUsd: k > 0 ? (cumTurn[k - 1] as number) : 0,
    });
  }
  const poolValueShare: Partial<Record<PoolKey, number>> = {};
  for (const [k, v] of Object.entries(poolSum) as Array<[PoolKey, number]>) poolValueShare[k] = nDeploy ? v / nDeploy : 0;
  return {
    points,
    deployValueShare: nDeploy ? deploySum / nDeploy : 0,
    poolValueShare,
    switchLog: execs.map((e) => ({ ts: e.ts, kind: e.kind, chosen: e.chosen, notionalUsd: e.notional })),
  };
}

// ───────────────────────────── realized worst week ─────────────────────────────

/**
 * Realized weekly loss vs the risk budget: Δ(NAV − hold) over every 7-day span of the hourly grid (rolling) and over
 * the non-overlapping weeks from the first point, as % of the NAV at the span start. A breach = a non-overlapping
 * week losing more than the budget.
 */
export function worstRealizedWeek(points: readonly EarnNavPoint[], budgetPctNav: number): WorstWeek {
  const p = [...points].sort((a, b) => a.ts - b.ts);
  const byTs = new Map<number, EarnNavPoint>();
  for (const x of p) byTs.set(x.ts, x);
  const ex = (x: EarnNavPoint) => x.navUsd - x.holdNavUsd;
  let worstUsd: number | null = null;
  let worstPct: number | null = null;
  let worstStart: number | null = null;
  for (const a of byTs.values()) {
    const b = byTs.get(a.ts + WEEK);
    if (!b) continue;
    const d = ex(b) - ex(a);
    const pct = a.navUsd > 0 ? (d / a.navUsd) * 100 : Number.NaN;
    if (worstPct === null || pct < worstPct) {
      worstPct = pct;
      worstUsd = d;
      worstStart = a.ts;
    }
  }
  const weeksUsd: number[] = [];
  let breaches = 0;
  const first = p[0];
  if (first) {
    for (let t = first.ts; ; t += WEEK) {
      const a = byTs.get(t);
      const b = byTs.get(t + WEEK);
      if (!a || !b) break;
      const d = ex(b) - ex(a);
      weeksUsd.push(d);
      if (a.navUsd > 0 && (-d / a.navUsd) * 100 > budgetPctNav) breaches += 1;
    }
  }
  return { worstUsd, worstPctNav: worstPct, worstStartIso: worstStart === null ? null : iso(worstStart), weeksUsd, budgetPctNav, breaches };
}

// ───────────────────────────── process metrics (research/13 §9) ─────────────────────────────

const meanOf = (xs: readonly number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
function p95Of(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] as number;
}

/** Deterministic PRNG (mulberry32) for the bootstrap. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 90% CI of Σ over blocks by a block bootstrap (blocks = weeks), deterministic. Null when < 2 blocks. */
export function blockBootstrapCi90(blocks: readonly number[], draws = 2000, seed = 17): [number, number] | null {
  if (blocks.length < 2) return null;
  const rnd = mulberry32(seed);
  const sums: number[] = [];
  for (let d = 0; d < draws; d++) {
    let s = 0;
    for (let i = 0; i < blocks.length; i++) s += blocks[Math.floor(rnd() * blocks.length)] as number;
    sums.push(s);
  }
  sums.sort((a, b) => a - b);
  return [sums[Math.floor(0.05 * draws)] as number, sums[Math.floor(0.95 * draws)] as number];
}

/** Deviation class of a session: the executed choice vs the engine's choice. */
export function deviationClass(chosen: string, engine: string, executed: boolean): 'agree' | 'agent-hold-engine-act' | 'agent-act-engine-hold' | 'different-target' {
  const c = executed ? chosen : 'HOLD';
  if (c === engine) return 'agree';
  if (c === 'HOLD') return 'agent-hold-engine-act';
  if (engine === 'HOLD') return 'agent-act-engine-hold';
  return 'different-target';
}

export function agentProcessMetrics(db: DB, runId: string): AgentProcessMetrics {
  const rows = db.prepare(`SELECT id, ts, action, chosen, decision_json FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') IN ('session', 'rule-fire') ORDER BY seq`).all(runId) as Array<{ id: string; ts: number; action: string; chosen: string; decision_json: string }>;
  const byTrigger: Record<string, number> = {};
  const ends: Record<string, number> = {};
  const forced: Record<string, number> = {};
  const decisions: Record<string, number> = {};
  const classes: Record<string, number> = {};
  let sessions = 0;
  let executedSessions = 0;
  let fires = 0;
  let firesBlocked = 0;
  let cosign = 0;
  let agreeing = 0;
  let deviating = 0;
  const deviatingIds = new Set<string>();
  for (const r of rows) {
    const j = JSON.parse(r.decision_json) as {
      kind: string;
      trigger?: string[];
      engineChoice?: string;
      outcome?: { end: string; decision: { decision: string } };
      execution?: { executed: boolean; requiresCosign: boolean };
      executed?: boolean;
      requiresCosign?: boolean;
      grade?: { chosen: { label: string; decision: string }; engine: { label: string; decision: string } } | null;
    };
    if (j.kind === 'rule-fire') {
      if (j.executed) fires += 1;
      else firesBlocked += 1;
      if (j.executed && j.requiresCosign) cosign += 1;
      continue;
    }
    sessions += 1;
    for (const tr of j.trigger ?? []) byTrigger[tr] = (byTrigger[tr] ?? 0) + 1;
    const end = j.outcome?.end ?? '?';
    ends[end] = (ends[end] ?? 0) + 1;
    if (end.startsWith('HOLD_')) forced[end.slice(5)] = (forced[end.slice(5)] ?? 0) + 1;
    const executed = j.execution?.executed === true;
    if (executed) executedSessions += 1;
    if (executed && j.execution?.requiresCosign) cosign += 1;
    const dk = `${j.outcome?.decision.decision ?? '?'}${j.outcome?.decision.decision === 'PROPOSE' ? (executed ? ':executed' : ':blocked') : ''}`;
    decisions[dk] = (decisions[dk] ?? 0) + 1;
    // effective choices (grade inputs): a held engine choice is a HOLD for the engine as well
    const engineEff = j.grade ? (j.grade.engine.decision === 'HOLD' ? 'HOLD' : j.grade.engine.label) : (j.engineChoice ?? 'HOLD');
    const cls = deviationClass(j.grade ? j.grade.chosen.label : r.chosen, engineEff, executed);
    classes[cls] = (classes[cls] ?? 0) + 1;
    if (cls === 'agree') agreeing += 1;
    else {
      deviating += 1;
      deviatingIds.add(r.id);
    }
  }

  // grades: deviation value (paired: chosen − engine on the same realized path), regret, calibration
  const grades = (db.prepare('SELECT cycle_id, json FROM grades WHERE run_id = ?').all(runId) as Array<{ cycle_id: string; json: string }>).map((g) => ({ cycle: g.cycle_id.replace(/:d[17]$/, ''), g: JSON.parse(g.json) as AgentGradeJson }));
  const sessGrades = grades.filter((x) => x.g.kind === 'session');
  const tsOf = new Map(rows.map((r) => [r.id, r.ts]));
  const dev7 = sessGrades.filter((x) => x.g.day === 7 && deviatingIds.has(x.cycle));
  const dev1 = sessGrades.filter((x) => x.g.day === 1 && deviatingIds.has(x.cycle));
  const weekly = new Map<number, number>();
  for (const x of dev7) {
    const wk = Math.floor((tsOf.get(x.cycle) ?? 0) / WEEK);
    weekly.set(wk, (weekly.get(wk) ?? 0) + x.g.deviationValue);
  }
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const d1 = grades.filter((x) => x.g.day === 1);
  const d7 = grades.filter((x) => x.g.day === 7);
  let recentres = 0;
  let exits = 0;
  for (const x of grades.filter((y) => y.g.day === 1 && y.g.kind === 'rule-fire')) {
    recentres += x.g.chosen.endsWith(':recentre') ? 1 : 0;
    exits += x.g.chosen.endsWith(':exit') ? 1 : 0;
  }
  const fc1 = d1.filter((x) => x.g.forecastPct !== null).map((x) => x.g.forecastPct as number);
  const fc7 = d7.filter((x) => x.g.forecastPct !== null).map((x) => x.g.forecastPct as number);
  const withComp = d7.filter((x) => x.g.forecastComponents);
  const fF = sum(withComp.map((x) => x.g.forecastComponents?.fees ?? 0));
  const fI = sum(withComp.map((x) => x.g.forecastComponents?.incentives ?? 0));
  const rF = sum(withComp.map((x) => x.g.components.fees));
  const rI = sum(withComp.map((x) => x.g.components.incentives));
  const calibration: AgentCalibration = {
    nD1: fc1.length,
    nD7: fc7.length,
    meanPitD1: fc1.length ? (meanOf(fc1) as number) / 100 : null,
    meanPitD7: fc7.length ? (meanOf(fc7) as number) / 100 : null,
    cov90D1: fc1.length ? fc1.filter((p) => p >= 5 && p <= 95).length / fc1.length : null,
    cov90D7: fc7.length ? fc7.filter((p) => p >= 5 && p <= 95).length / fc7.length : null,
    belowP5D7: fc7.length ? fc7.filter((p) => p < 5).length / fc7.length : null,
    feesRealizedOverForecastD7: fF > 0 ? rF / fF : null,
    incentivesRealizedOverForecastD7: fI > 0 ? rI / fI : null,
  };

  // transcripts: requests, tool calls by name, validation codes, nudges; usage and cost
  const steps = db
    .prepare(`SELECT s.session_id AS sid, s.kind, s.tool, s.content_json FROM session_steps s JOIN llm_sessions l ON l.id = s.session_id WHERE l.run_id = ? ORDER BY s.session_id, s.idx`)
    .all(runId) as Array<{ sid: string; kind: string; tool: string | null; content_json: string }>;
  const reqBy = new Map<string, number>();
  const toolBy = new Map<string, number>();
  const toolsByName: Record<string, number> = {};
  const rejections: Record<string, number> = {};
  let attempts = 0;
  let firstAttempts = 0;
  let firstRejected = 0;
  let nudges = 0;
  for (const s of steps) {
    if (s.kind === 'model') {
      const rec = JSON.parse(s.content_json) as { type: string; event?: string };
      if (rec.type === 'request') reqBy.set(s.sid, (reqBy.get(s.sid) ?? 0) + 1);
      if (rec.type === 'control' && /nudge/i.test(String(rec.event ?? ''))) nudges += 1;
    } else if ((s.kind === 'tool_result' || s.kind === 'terminal') && s.tool) {
      toolBy.set(s.sid, (toolBy.get(s.sid) ?? 0) + 1);
      toolsByName[s.tool] = (toolsByName[s.tool] ?? 0) + 1;
    } else if (s.kind === 'validation') {
      const rec = JSON.parse(s.content_json) as { attempt?: number; result?: string; codes?: string[] };
      attempts += 1;
      if (rec.attempt === 1 || rec.attempt === 0) {
        firstAttempts += 1;
        if (rec.result === 'REJECTED') firstRejected += 1;
      }
      if (rec.result === 'REJECTED') for (const c of rec.codes ?? []) rejections[c] = (rejections[c] ?? 0) + 1;
    }
  }
  const llm = db.prepare('SELECT id, usage_json, cost_usd FROM llm_sessions WHERE run_id = ?').all(runId) as Array<{ id: string; usage_json: string; cost_usd: number }>;
  const tok = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let costUsd = 0;
  for (const l of llm) {
    const u = JSON.parse(l.usage_json) as Partial<typeof tok>;
    tok.inputTokens += u.inputTokens ?? 0;
    tok.outputTokens += u.outputTokens ?? 0;
    tok.cacheReadTokens += u.cacheReadTokens ?? 0;
    tok.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    costUsd += l.cost_usd ?? 0;
  }
  const promptTok = tok.inputTokens + tok.cacheReadTokens + tok.cacheWriteTokens;
  const llmIds = llm.map((l) => l.id);
  return {
    sessions,
    sessionsByTrigger: byTrigger,
    ends,
    forcedHoldReasons: forced,
    decisions,
    executedSessions,
    ruleFires: fires,
    ruleFiresBlocked: firesBlocked,
    recentres,
    exits,
    cosignRequired: cosign,
    requestsPerSession: { mean: meanOf(llmIds.map((id) => reqBy.get(id) ?? 0)), p95: p95Of(llmIds.map((id) => reqBy.get(id) ?? 0)) },
    toolCallsPerSession: { mean: meanOf(llmIds.map((id) => toolBy.get(id) ?? 0)), p95: p95Of(llmIds.map((id) => toolBy.get(id) ?? 0)) },
    toolsByName,
    validationAttempts: attempts,
    validationRejectionsByCode: rejections,
    firstAttemptRejectionRate: firstAttempts ? firstRejected / firstAttempts : null,
    nudges,
    deviation: {
      agreeing,
      deviating,
      classes,
      valueD7Usd: dev7.length ? sum(dev7.map((x) => x.g.deviationValue)) : deviating === 0 ? 0 : null,
      valueD7Ci90: blockBootstrapCi90([...weekly.values()]),
      valueD1Usd: dev1.length ? sum(dev1.map((x) => x.g.deviationValue)) : deviating === 0 ? 0 : null,
      nD7: dev7.length,
    },
    regret: { meanD1Usd: meanOf(sessGrades.filter((x) => x.g.day === 1).map((x) => x.g.regret)), meanD7Usd: meanOf(sessGrades.filter((x) => x.g.day === 7).map((x) => x.g.regret)) },
    calibration,
    cost: { usd: costUsd, ...tok, perSessionUsd: llm.length ? costUsd / llm.length : null, cacheHitShare: promptTok > 0 ? tok.cacheReadTokens / promptTok : null },
  };
}

// ───────────────────────────── κ_fee calibration (research/16 §1.5 method) ─────────────────────────────

export interface KappaScanOptions {
  /** First week start (default TUNE start 2026-09-12; nothing earlier is ever a week start). */
  start: number;
  /** Last week END (default VALIDATE end 2026-12-04 21:00). */
  end: number;
  /** Data floor of the sources (DEV 2026-09-05). */
  minDataTs: number;
  /** Week starts every `stepSec` (default 1 day, 00:00 UTC grid of `start`). */
  stepSec?: number;
  /** Pool-9 band half-widths (%, default [2.4, 4.8]) and the V1 check (v1:160 full range). */
  widthsPct?: number[];
  fracNav?: number;
  navUsd?: number;
  /** TUNE / VALIDATE split for the per-part ratios (default the VALIDATE start). */
  splitTs?: number;
  includeV1?: boolean;
  sourceOptions?: Partial<HistoricalPortfolioOptions>;
  log?: (msg: string) => void;
}

export interface KappaWeek {
  start: number;
  variant: string;
  /** Simulator accounting on the realized path (backtestRules; κ = 1), USD. */
  simFeesUsd: number;
  /** Ledger fees: per-swap (V2, src/earn/valuation.ts v2FeesOnSwaps) / hourly accrual (V1, accrueRealized), USD at the week end. */
  ledgerFeesUsd: number;
  timeInRange: number | null;
}

export interface KappaScanResult {
  kind: 'kappa-fee-scan';
  label: 'REPLAY';
  method: string;
  start: number;
  end: number;
  minDataTs: number;
  weeks: number;
  byVariant: Record<string, { n: number; simUsd: number; ledgerUsd: number; ratio: number; ratioTune: number | null; ratioValidate: number | null; weeklyRatioMedian: number | null }>;
  pooledPool9: { simUsd: number; ledgerUsd: number; ratio: number };
  rows: KappaWeek[];
  runtimeSec: number;
}

const POOL9_KEY = 'v2:9' as const;

/**
 * κ_fee calibration of the 7-day simulator against the ledger on DEV weeks (research/16 §1.5 method): at every week
 * start t (daily, from `start`, week end ≤ `end`) a $nav 50/50 pot moves `fracNav` into a pool-9 band of half-width w
 * (buildTarget at t) and holds it statically for 7 days. SIM = the simulator's accounting on the realized path
 * (backtestRules: the 7 days of 5-minute rows after t replayed from the prices at t, with that week's liquidity
 * histogram; the fee term divided by the κ in force, i.e. κ = 1); LEDGER = the per-swap fee rule of src/earn/valuation.ts
 * on the realized swaps of [t, t + 7 d), valued at the week end. κ = Σ LEDGER / Σ SIM (pooled). The V1 check holds a
 * v1:160 leg (full range) and a v1:156 leg (≤ 25% of NAV) and compares the simulator's V1 fee term (pool L at t)
 * with hourly ledger accrual.
 */
export async function kappaFeeScan(db: DB, o: KappaScanOptions): Promise<KappaScanResult> {
  const t0 = performance.now();
  const { backtestRules } = await import('../earn/policy/backtest.ts');
  const { buildTarget } = await import('../earn/policy/targets.ts');
  const { loadPolicyInputs } = await import('../agentic/snapshot.ts');
  const { accrueRealized, swapsInInterval, v2FeesOnSwaps } = await import('../earn/valuation.ts');
  const { initPortfolioLedger } = await import('../earn/ledger.ts');
  const step = o.stepSec ?? DAY;
  const widths = o.widthsPct ?? [2.4, 4.8];
  const frac = o.fracNav ?? 0.5;
  const nav = o.navUsd ?? 2000;
  const split = o.splitTs ?? Date.parse('2026-11-04T00:00:00Z') / 1000;
  const log = o.log ?? (() => {});
  const kappa9 = KAPPA_FEE[POOL9_KEY];
  const rows: KappaWeek[] = [];
  const src = new HistoricalPortfolioSource(db, { ...AGENT_SOURCE_SERIES, now: o.start, minDataTs: o.minDataTs, ...(o.sourceOptions ?? {}) });
  src.reload();
  let weeks = 0;
  for (let t = o.start; t + WEEK <= o.end; t += step) {
    if (t < o.minDataTs) throw new Error('kappaFeeScan: a week start before the data floor');
    src.setNow(t + WEEK);
    const in0 = loadPolicyInputs(src, t);
    const in7 = loadPolicyInputs(src, t + WEEK);
    const S0 = in0.market.base.S;
    const R0 = in0.market.R;
    const pot0 = initPortfolioLedger(S0, R0, t, { navUsd: nav, stakeIdleHbar: true }).book;
    const pEnd = src.pricesAtSync(t + WEEK);
    const rm = src.realizedBetweenSync(t, t + WEEK);
    const variants: Array<{ id: string; spec: { legs: Array<{ pool: PoolKey; widthPct: number | null; fracNav: number }> } }> = widths.map((w) => ({ id: `p9_w${w}`, spec: { legs: [{ pool: POOL9_KEY as PoolKey, widthPct: w, fracNav: frac }] } }));
    if (o.includeV1 ?? true) {
      variants.push({ id: 'v160_full', spec: { legs: [{ pool: 'v1:160', widthPct: null, fracNav: frac }] } });
      variants.push({ id: 'v156_full', spec: { legs: [{ pool: 'v1:156', widthPct: null, fracNav: Math.min(frac, 0.25) }] } });
    }
    for (const v of variants) {
      const b = buildTarget(pot0, v.spec as never, in0.market);
      if (!b.ok) {
        log(`kappa: ${iso(t)} ${v.id} not buildable (${b.code}: ${b.reason})`);
        continue;
      }
      const pot = b.state;
      const bt = backtestRules({ snap: { pot, market: in0.market, history: in7.history, incentives: in0.incentives, t }, variants: [], days: 7 });
      const row = bt.rows[0];
      if (!row) continue;
      const isV2 = v.id.startsWith('p9');
      const simFees = isV2 ? row.componentsUsd.fees / kappa9 : row.componentsUsd.fees;
      let ledgerFees = 0;
      const pos = pot.positions.find((p) => p.L > 0 && p.pool === v.spec.legs[0]?.pool);
      if (!pos) continue;
      if (pos.kind === 'V2') {
        const f = v2FeesOnSwaps(pos, swapsInInterval(rm.swaps[POOL9_KEY], t, t + WEEK));
        ledgerFees = valueUsd(f, pEnd.S, pEnd.R);
      } else {
        const only: PortfolioState = { ...pot, positions: [pos], idle: { USDC: 0, HBAR: 0, SAUCE: 0 }, accrued: { USDC: 0, HBAR: 0, SAUCE: 0 } };
        for (let a = t; a < t + WEEK; a += 3600) {
          const r = accrueRealized(only, src.realizedBetweenSync(a, a + 3600));
          const fp = r.byPool[pos.pool]?.fees;
          if (fp) ledgerFees += valueUsd(fp, pEnd.S, pEnd.R);
        }
      }
      rows.push({ start: t, variant: v.id, simFeesUsd: simFees, ledgerFeesUsd: ledgerFees, timeInRange: row.timeInRange ?? null });
    }
    weeks += 1;
    if (weeks % 10 === 0) log(`kappa: ${weeks} weeks (${iso(t)}) ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
  const byVariant: KappaScanResult['byVariant'] = {};
  const sumOf = (xs: readonly KappaWeek[], k: 'simFeesUsd' | 'ledgerFeesUsd') => xs.reduce((a, r) => a + r[k], 0);
  const ratio = (xs: readonly KappaWeek[]) => {
    const s = sumOf(xs, 'simFeesUsd');
    return xs.length && s > 0 ? sumOf(xs, 'ledgerFeesUsd') / s : null;
  };
  for (const id of [...new Set(rows.map((r) => r.variant))]) {
    const xs = rows.filter((r) => r.variant === id);
    const wr = xs.filter((r) => r.simFeesUsd > 0).map((r) => r.ledgerFeesUsd / r.simFeesUsd).sort((a, b) => a - b);
    byVariant[id] = {
      n: xs.length,
      simUsd: sumOf(xs, 'simFeesUsd'),
      ledgerUsd: sumOf(xs, 'ledgerFeesUsd'),
      ratio: ratio(xs) ?? Number.NaN,
      ratioTune: ratio(xs.filter((r) => r.start + WEEK <= split)),
      ratioValidate: ratio(xs.filter((r) => r.start >= split)),
      weeklyRatioMedian: wr.length ? (wr[Math.floor(wr.length / 2)] as number) : null,
    };
  }
  const p9 = rows.filter((r) => r.variant.startsWith('p9'));
  return {
    kind: 'kappa-fee-scan',
    label: 'REPLAY',
    method: 'research/16 §1.5: simulator accounting on the realized path (backtestRules, κ = 1) vs the ledger per-swap fee rule (v2FeesOnSwaps), static bands from a 50/50 pot, rolling 7-day DEV weeks',
    start: o.start,
    end: o.end,
    minDataTs: o.minDataTs,
    weeks,
    byVariant,
    pooledPool9: { simUsd: sumOf(p9, 'simFeesUsd'), ledgerUsd: sumOf(p9, 'ledgerFeesUsd'), ratio: ratio(p9) ?? Number.NaN },
    rows,
    runtimeSec: (performance.now() - t0) / 1000,
  };
}
