/**
 * One EARNING-MODE REPLAY run (research/12 §8, §10): the shared AgentLoop with `earning` on a HistoricalPortfolioSource
 * over a window — hourly scheduled cycles, 5-minute cheap checks (early cycle when a V2 band of the pot leaves its
 * range), the LLM call policy, decisions graded on the realized 24 h after each cycle — then the earning metrics
 * (src/replay/metrics-earn.ts) of the agent and of every earning baseline (src/replay/baselines-earn.ts) on the SAME
 * realized path and earning ledger, the component calibration (earnCalibrationReport), written to runs.report_json.
 *
 * Window convention (as src/replay/run.ts): the loop steps t = start, start+300, …, end−300; the pot is then advanced
 * to `end` and marked without a decision, so the agent and the baselines are valued at the same timestamps (hourly
 * grid + end). Cycles whose 24 h horizon crosses `end` are graded from the data after it (never past the cache end).
 *
 * Data discipline: `minDataTs` is the historical sources' data floor (nothing older is read by any series or
 * lookback); the harness passes 2026-09-05 for TUNE / VALIDATE and 2026-06-06 for HOLDOUT (windows.ts
 * `minDataTsFor`). A window — or a lookback without a floor — that touches the HOLDOUT is refused unless
 * `allowHoldout` (the final frozen runs only).
 */
import type { LlmBudget } from '../agent/budget.ts';
import { DEFAULT_CALL_POLICY, type CallPolicyConfig, type CallReason } from '../agent/callpolicy.ts';
import type { LlmProvider } from '../agent/llm/types.ts';
import { AgentLoop, writeEarnMark, type CycleSummary, type LoopMode } from '../core/loop.ts';
import { HOURLY_STEPS, RETURN_STEPS_5M } from '../data/source.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION, type Asset, type EarnCandidateScore, type EarnCostModel, type EarnEvaluation, type EarnParams, type Mandate, type PoolKey, type PortfolioState } from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../earn/costs.ts';
import type { EarnCalibrationReport, EarnDecisionGrade } from '../earn/grade.ts';
import { advancePortfolioLedger, parsePortfolioLedgerState, type PortfolioLedgerState } from '../earn/ledger.ts';
import { assetUsd, mandateCheck, navUsd, positionAmounts, valueUsd } from '../earn/portfolio.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../earn/source.ts';
import { DEFAULT_POLICY } from '../policy/config.ts';
import type { DB } from '../store/db.ts';
import { EARN_BASELINE_SOURCE_OPTIONS, computeEarnBaselines, positionTurnoverUsd, type EarnBaselineResult, type EarnBaselinesRun } from './baselines-earn.ts';
import { dailyExcess, finiteOrNull } from './metrics.ts';
import { computeEarnMetrics, toNavPoint, type EarnNavPoint, type EarnStrategyMetrics } from './metrics-earn.ts';
import { deleteRun } from './run.ts';
import { HOLDOUT, HoldoutError, assertNotHoldout, historyBounds, iso, windowsOverlap, type ReplayWindow } from './windows.ts';

export const EARN_REPORT_VERSION = 1;
export const EARN_REPLAY_CYCLE_SEC = 3600;
export const EARN_REPLAY_CHECK_SEC = 300;
const DAY = 86_400;

export interface RunEarnReplayOptions {
  db: DB;
  window: ReplayWindow;
  mode: LoopMode;
  params: EarnParams;
  costs?: EarnCostModel;
  provider: LlmProvider;
  fallbackProvider?: LlmProvider | null;
  budget?: LlmBudget | null;
  /** Strip dates / asset names from prompts (default true). */
  anonymize?: boolean;
  /** LLM call policy (merged over DEFAULT_CALL_POLICY by the loop). */
  callPolicy?: Partial<CallPolicyConfig>;
  label?: string;
  runId?: string;
  /** Delete an existing run with the same id first (default false: AgentLoop.create refuses). */
  replace?: boolean;
  /** Data floor of the historical sources (see module doc). */
  minDataTs?: number;
  /** The window (or its lookback) may touch the HOLDOUT: the final frozen runs only. */
  allowHoldout?: boolean;
  /** Pool-9 fee calibration scalar of the base inputs (the frozen base value; undefined = 1). */
  feeCalibration?: number;
  /** Earning baselines over the same window (default true). */
  includeBaselines?: boolean;
  /** Grade the last horizon from the data after the window end (default true). */
  gradeAfterWindow?: boolean;
  /** Extra source options (tests: shorter series). */
  sourceOptions?: Partial<HistoricalPortfolioOptions>;
  baselineSourceOptions?: Partial<HistoricalPortfolioOptions>;
  log?: (msg: string) => void;
  /** Progress log every N cycles (default 168). */
  progressEvery?: number;
  /** Extra top-level keys merged into the report. */
  extra?: Record<string, unknown>;
  /**
   * Compact the evaluations of graded non-EXECUTE cycles during the run (every 24 cycles) and after the report
   * (compactEarnEvaluations). Default false (every evaluation kept: byte-identical verify).
   */
  compact?: boolean;
}

export interface EarnWorstDay {
  day: number;
  dateUtc: string;
  excessVsHoldUsd: number;
  byStrategy: Record<string, number>;
}

export interface EarnWorstDecision {
  cycleId: string;
  ts: number;
  dateUtc: string;
  chosen: string;
  action: string;
  bestHindsightId: string;
  regretUsd: number;
  chosenRealizedUsd: number;
  holdRealizedUsd: number;
  forecastMeanUsd: number | null;
  forecastPercentile: number | null;
  realizedComponents: { feesUsd: number; incentivesUsd: number; stakingUsd: number; priceEffectUsd: number } | null;
}

export interface EarnBaselineSummary {
  description: string;
  entryCostUsd: number;
  recenters: number;
  recentersSkipped: number;
  warnings: Record<string, number>;
}

export interface EarnReplayReport {
  kind: 'earn-replay-report';
  label: 'REPLAY';
  version: number;
  runId: string;
  mode: LoopMode;
  runLabel: string | null;
  window: string;
  windowStart: number;
  windowEnd: number;
  windowDays: number;
  agentKey: string;
  provider: string;
  model: string;
  anonymize: boolean;
  engineVersion: typeof EARN_ENGINE_VERSION;
  params: EarnParams;
  costs: EarnCostModel;
  mandate: Mandate;
  callPolicy: CallPolicyConfig;
  minDataTs: number | null;
  allowHoldout: boolean;
  feeCalibration: number;
  runtimeSec: number;
  cycles: number;
  earlyCycles: number;
  executed: number;
  /** Cycles whose decision step was called (call policy) — the LLM call count of the same run with an LLM. */
  triggered: number;
  /** Call-policy reasons over the triggered cycles (a cycle can carry several). */
  triggerReasons: Partial<Record<CallReason, number>>;
  llmDecisionSteps: number;
  stubDecisionSteps: number;
  fallbackHolds: number;
  untriggered: number;
  blockedExecutes: number;
  llmCostUsd: number;
  /** Mean prompt size of the triggered cycles (chars), for cost estimates. */
  promptChars: { system: number; user: number } | null;
  graded: number;
  objectiveUsdPerDay: number;
  /** Agent value share deployed in positions (time-mean over the hourly marks) and per pool. */
  deployValueShare: number;
  poolValueShare: Partial<Record<PoolKey, number>>;
  strategies: Record<string, EarnStrategyMetrics>;
  strategyDescriptions: Record<string, string>;
  baselines: Record<string, EarnBaselineSummary>;
  daily: { dayStarts: number[]; byStrategy: Record<string, number[]> };
  worstDays: EarnWorstDay[];
  worstDecisions: EarnWorstDecision[];
  calibration: EarnCalibrationReport | null;
  /** Executed switches: time, chosen candidate, cost. */
  switchLog: Array<{ ts: number; chosen: string; costUsd: number | null; reasons: string[] }>;
  /** |agent ledger benchmark − baseline benchmark| at the end (USD): the two implementations must agree. */
  holdConsistencyUsd: number | null;
  unmanagedConsistencyUsd: number | null;
  startPrices: { S: number; R: number };
  endPrices: { S: number; R: number };
  finalPot: PortfolioState;
  notes: string[];
  [k: string]: unknown;
}

// ───────────────────────────── helpers ─────────────────────────────

export function earnAgentKeyFor(provider: LlmProvider): string {
  return provider.name === 'stub' ? 'earn_agent_engine_only' : 'earn_agent_llm';
}

/**
 * Refuse a development run that can read HOLDOUT data: the window itself, or — without a data floor at or after the
 * HOLDOUT end — the lookback before it (30 days of hourly returns + 1 day).
 */
export function assertEarnDataDiscipline(window: Pick<ReplayWindow, 'start' | 'end'>, minDataTs: number | undefined, allowHoldout: boolean): void {
  assertNotHoldout(window.start, window.end, allowHoldout);
  if (allowHoldout) return;
  const lookbackStart = window.start - (HOURLY_STEPS + 24) * 3600;
  const from = minDataTs !== undefined ? Math.max(minDataTs, lookbackStart) : lookbackStart;
  if (from < window.start && windowsOverlap(from, window.start, HOLDOUT.start, HOLDOUT.end)) throw new HoldoutError(from, window.start);
}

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

function earnedByPoolUsd(l: PortfolioLedgerState, S: number, R: number): { fees: Partial<Record<PoolKey, number>>; incentives: Partial<Record<PoolKey, Partial<Record<Asset, number>>>> } {
  const fees: Partial<Record<PoolKey, number>> = {};
  const incentives: Partial<Record<PoolKey, Partial<Record<Asset, number>>>> = {};
  const byPool = l.earnedByPool;
  if (byPool) {
    for (const [k, v] of Object.entries(byPool) as Array<[PoolKey, { fees: Record<Asset, number>; incentives: Record<Asset, number> } | undefined]>) {
      if (!v) continue;
      fees[k] = valueUsd(v.fees, S, R);
      const by: Partial<Record<Asset, number>> = {};
      for (const a of ['USDC', 'HBAR', 'SAUCE'] as const) if (v.incentives[a] !== 0) by[a] = v.incentives[a] * assetUsd(a, S, R);
      incentives[k] = by;
    }
  } else {
    // ledger without the per-pool split: everything under the pools held (approximation, flagged by the caller)
    fees['v2:9'] = valueUsd(l.earned.fees, S, R);
    const by: Partial<Record<Asset, number>> = {};
    for (const a of ['USDC', 'HBAR', 'SAUCE'] as const) if (l.earned.incentives[a] !== 0) by[a] = l.earned.incentives[a] * assetUsd(a, S, R);
    incentives['v2:2'] = by;
  }
  return { fees, incentives };
}

/**
 * The agent's earning NAV series from its book marks: one point per hour of the grid start, start+3600, … (< end)
 * plus `end` (the last mark at or before each grid time), with cumulative switches and turnover from the executed
 * cycles (turnover = USD withdrawn from changed positions + deployed into new ones at the switch prices). An action
 * in the very first cycle is preceded by a pre-action point (the D1 pot, NAV = hold, no cost).
 */
export function earnAgentSeries(db: DB, runId: string, start: number, end: number, opts: { markSec?: number; mandate?: Mandate } = {}): { points: EarnNavPoint[]; deployValueShare: number; poolValueShare: Partial<Record<PoolKey, number>>; switchLog: EarnReplayReport['switchLog'] } {
  const markSec = opts.markSec ?? EARN_REPLAY_CYCLE_SEC;
  const marks = db.prepare('SELECT ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, costs_usd, state_json FROM book_marks WHERE run_id = ? ORDER BY ts').all(runId) as MarkRow[];
  if (marks.length === 0) throw new Error(`earnAgentSeries: run ${runId} has no book marks`);
  const execs = (db.prepare(`SELECT ts, s, chosen, snapshot_json, evaluation_json, decision_json FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY ts`).all(runId) as Array<{
    ts: number;
    s: number;
    chosen: string;
    snapshot_json: string;
    evaluation_json: string;
    decision_json: string | null;
  }>).map((r) => {
    const snap = JSON.parse(r.snapshot_json) as { pot?: PortfolioState };
    const ev = JSON.parse(r.evaluation_json) as EarnEvaluation;
    const dec = r.decision_json ? (JSON.parse(r.decision_json) as { adjustedEvaluation?: EarnEvaluation | null; trigger?: { reasons?: string[] } }) : {};
    const basis = dec.adjustedEvaluation ?? ev;
    const sc = basis.scores.find((x) => x.candidateId === r.chosen) as EarnCandidateScore | undefined;
    const R = basis.R;
    const turnover = snap.pot && sc?.targetState ? positionTurnoverUsd(snap.pot, sc.targetState, r.s, R) : 0;
    const costUsd = snap.pot && sc?.targetState ? sc.targetState.costsUsd - snap.pot.costsUsd : null;
    return { ts: r.ts, turnover, chosen: r.chosen, costUsd, reasons: dec.trigger?.reasons ?? [], pot: snap.pot, S: r.s, R };
  });
  const markTs = marks.map((m) => m.ts);
  const execTs = execs.map((e) => e.ts);
  const cumTurn: number[] = [];
  execs.reduce((a, e, i) => (cumTurn[i] = a + e.turnover), 0);
  const upper = (xs: number[], x: number) => {
    let lo = 0;
    let hi = xs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((xs[mid] as number) <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const grid: number[] = [];
  for (let t = start; t < end; t += markSec) grid.push(t);
  grid.push(end);
  const points: EarnNavPoint[] = [];
  let deploySum = 0;
  const poolSum: Partial<Record<PoolKey, number>> = {};
  let nDeploy = 0;
  const parsed = new Map<number, { led: PortfolioLedgerState; x: MarkExtras }>();
  const parse = (i: number) => {
    let p = parsed.get(i);
    if (!p) {
      const raw = JSON.parse((marks[i] as MarkRow).state_json) as { mark?: MarkExtras };
      if (!raw.mark) throw new Error(`earnAgentSeries: mark ${(marks[i] as MarkRow).ts} of ${runId} has no earning extras`);
      p = { led: parsePortfolioLedgerState(raw), x: raw.mark };
      parsed.set(i, p);
    }
    return p;
  };
  // pre-action point: the D1 pot at the first cycle when that cycle executed
  const m0 = marks[0] as MarkRow;
  const e0 = execs[0];
  if (m0.ts === start && e0 && e0.ts === start && e0.pot) {
    const pot = e0.pot;
    const nav = navUsd(pot, e0.S, e0.R);
    const mc = mandateCheck(pot, e0.S, e0.R, opts.mandate ?? DEFAULT_MANDATE);
    const inRange: EarnNavPoint['inRange'] = {};
    for (const p of pot.positions) if (p.L > 0) inRange[p.pool] = p.kind === 'V1' || (p.Pa <= (p.pool === 'v2:9' ? e0.S : e0.R) && (p.pool === 'v2:9' ? e0.S : e0.R) < p.Pb);
    points.push({ ts: start, S: e0.S, R: e0.R, navUsd: nav, holdNavUsd: nav, unmanagedNavUsd: nav, feesUsd: {}, incentivesUsd: {}, stakingUsd: 0, costsUsd: pot.costsUsd, inRange, usdShare: mc.usdShare, sauceShare: mc.sauceShare, switches: 0, turnoverUsd: 0 });
  }
  for (const t of grid) {
    const i = upper(markTs, t) - 1;
    if (i < 0) continue;
    const m = marks[i] as MarkRow;
    const { led, x } = parse(i);
    const k = upper(execTs, t);
    const split = earnedByPoolUsd(led, m.s, x.R);
    const inRange: EarnNavPoint['inRange'] = {};
    let posUsd = 0;
    for (const [pool, v] of Object.entries(x.positions) as Array<[PoolKey, { inRange: boolean; valueUsd: number } | undefined]>) {
      if (!v) continue;
      const held = led.book.positions.find((p) => p.pool === pool && p.L > 0);
      if (!held) continue;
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
    switchLog: execs.map((e) => ({ ts: e.ts, chosen: e.chosen, costUsd: e.costUsd, reasons: e.reasons })),
  };
}

function triggerStats(db: DB, runId: string): { reasons: Partial<Record<CallReason, number>>; promptChars: { system: number; user: number } | null } {
  const rows = db.prepare(`SELECT json_extract(decision_json, '$.trigger.reasons') AS r FROM cycles WHERE run_id = ? AND triggered = 1 AND json_valid(decision_json)`).all(runId) as Array<{ r: string | null }>;
  const reasons: Partial<Record<CallReason, number>> = {};
  for (const row of rows) {
    try {
      for (const x of JSON.parse(row.r ?? '[]') as CallReason[]) reasons[x] = (reasons[x] ?? 0) + 1;
    } catch {
      /* ignore */
    }
  }
  const pc = db
    .prepare(
      `SELECT AVG(LENGTH(json_extract(decision_json, '$.prompt.system'))) AS s, AVG(LENGTH(json_extract(decision_json, '$.prompt.user'))) AS u, COUNT(*) AS n
       FROM cycles WHERE run_id = ? AND triggered = 1 AND json_valid(decision_json) AND LENGTH(json_extract(decision_json, '$.prompt.user')) > 0`,
    )
    .get(runId) as { s: number | null; u: number | null; n: number };
  return { reasons, promptChars: pc.n > 0 && pc.s !== null && pc.u !== null ? { system: pc.s, user: pc.u } : null };
}

function worstDecisions(db: DB, runId: string, n = 5): EarnWorstDecision[] {
  const rows = db
    .prepare(
      `SELECT g.cycle_id, g.json, c.ts, c.action, c.evaluation_json FROM grades g JOIN cycles c ON c.id = g.cycle_id
       WHERE g.run_id = ? ORDER BY g.regret_usd DESC LIMIT ?`,
    )
    .all(runId, n) as Array<{ cycle_id: string; json: string; ts: number; action: string; evaluation_json: string }>;
  return rows.map((r) => {
    const g = JSON.parse(r.json) as EarnDecisionGrade;
    const ev = JSON.parse(r.evaluation_json) as EarnEvaluation;
    const sc = ev.scores.find((s) => s.candidateId === g.chosenId);
    return {
      cycleId: r.cycle_id,
      ts: r.ts,
      dateUtc: iso(r.ts),
      chosen: g.chosenId,
      action: r.action,
      bestHindsightId: g.bestHindsightId,
      regretUsd: g.regret,
      chosenRealizedUsd: g.chosenRel,
      holdRealizedUsd: g.holdRel,
      forecastMeanUsd: sc && Number.isFinite(sc.meanRelPnlUsd) ? sc.meanRelPnlUsd : null,
      forecastPercentile: Number.isFinite(g.forecastPercentile) ? g.forecastPercentile : null,
      realizedComponents: g.chosenComponents?.realized ?? null,
    };
  });
}

/** Metrics of an earning baseline run (or the agent) at the end: final prices. */
function lastPoint(points: readonly EarnNavPoint[]): EarnNavPoint {
  return points.reduce((a, b) => (b.ts >= a.ts ? b : a), points[0] as EarnNavPoint);
}

// ───────────────────────────── the run ─────────────────────────────

export async function runEarnReplay(o: RunEarnReplayOptions): Promise<EarnReplayReport> {
  const started = performance.now();
  const { db, window, params } = o;
  const allowHoldout = o.allowHoldout ?? false;
  assertEarnDataDiscipline(window, o.minDataTs, allowHoldout);
  const costs = o.costs ?? DEFAULT_EARN_COSTS;
  const anonymize = o.anonymize ?? true;
  const log = o.log ?? (() => {});
  const runId = o.runId ?? `earn-${o.mode}-${window.name}-${Date.now().toString(36)}`;
  const mandate: Mandate = { ...params.mandate };
  const callPolicy: CallPolicyConfig = { ...DEFAULT_CALL_POLICY, ...(o.callPolicy ?? {}) };
  if (o.replace) deleteRun(db, runId);
  const { dataEnd } = historyBounds(db);
  if (window.end > dataEnd) throw new Error(`runEarnReplay: window end ${iso(window.end)} is after the history's data end ${iso(dataEnd)}`);

  const floorOpt = o.minDataTs !== undefined ? { minDataTs: o.minDataTs } : {};
  const source = new HistoricalPortfolioSource(db, { now: window.start, ...floorOpt, ...(o.feeCalibration !== undefined ? { feeCalibration: o.feeCalibration } : {}), ...(o.sourceOptions ?? {}) });
  source.reload();
  const loop = AgentLoop.create({
    db,
    source: source.base,
    runId,
    mode: o.mode,
    ...(o.label !== undefined ? { label: o.label } : {}),
    params: params.base,
    costs: costs.base,
    policy: DEFAULT_POLICY,
    decider: { provider: o.provider, budget: o.budget ?? null, fallbackProvider: o.fallbackProvider ?? null, anonymize },
    cycleSec: EARN_REPLAY_CYCLE_SEC,
    checkSec: EARN_REPLAY_CHECK_SEC,
    storeFullSnapshot: false,
    hooks: { log },
    earning: { params, costs, source, mandate },
    callPolicy,
  });

  try {
    const every = o.progressEvery ?? 168;
    let n = 0;
    await loop.runWindow(window.start, window.end - EARN_REPLAY_CHECK_SEC, EARN_REPLAY_CHECK_SEC, (c: CycleSummary) => {
      n += 1;
      if (o.compact && n % 24 === 0) compactEarnEvaluations(db, runId);
      if (n % every === 0) {
        log(`[${runId}] ${iso(c.ts)} cycle ${c.seq}: NAV ${c.navUsd.toFixed(2)} vs hold ${c.excessVsHoldUsd.toFixed(2)} vs unmanaged ${c.excessVsUnmanagedUsd.toFixed(2)} (${((performance.now() - started) / 1000).toFixed(0)} s)`);
      }
    });

    // Final mark at the window end (accrual of the last interval; no decision).
    const led = loop.portfolioLedgerState();
    if (!led) throw new Error('runEarnReplay: no cycle ran');
    source.setNow(window.end);
    const adv = await advancePortfolioLedger(led, source, window.end);
    const pEnd = source.pricesAtSync(window.end);
    const fm = writeEarnMark(db, runId, adv, pEnd.S, pEnd.R, window.end);

    // Grade the last horizon from the data after the window (never past the history's end).
    if (o.gradeAfterWindow ?? true) {
      const tG = Math.min(window.end + loop.gradeHorizonSec, dataEnd);
      if (tG > window.end) await loop.gradeUntil(tG);
    }

    // Agent series + metrics.
    const agentKey = earnAgentKeyFor(o.provider);
    const series = earnAgentSeries(db, runId, window.start, window.end, { mandate });
    const agentMetrics = computeEarnMetrics(series.points, { initialNavUsd: adv.initialNavUsd, mandate });

    // Baselines on the same path and ledger.
    let bl: EarnBaselinesRun | null = null;
    if (o.includeBaselines ?? true) {
      const bsrc = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, now: window.start, ...floorOpt, ...(o.baselineSourceOptions ?? {}) });
      bl = computeEarnBaselines({ source: bsrc, start: window.start, end: window.end, costs, mandate, allowHoldout, log });
    }

    const lr = loop.report();
    const calibration = lr.earning?.calibration ?? null;
    const dayRows = dailyExcess(series.points.map(toNavPoint));
    const byStrategy: Record<string, number[]> = { [agentKey]: dayRows.map((d) => d.excessUsd) };
    const strategies: Record<string, EarnStrategyMetrics> = { [agentKey]: agentMetrics };
    const strategyDescriptions: Record<string, string> = {
      [agentKey]: o.provider.name === 'stub' ? 'Earning agent, engine only (stub decision step follows the engine)' : `Earning agent with LLM decision step (${o.provider.model})`,
    };
    const baselines: Record<string, EarnBaselineSummary> = {};
    for (const b of bl?.results ?? []) {
      strategies[b.name] = b.metrics;
      strategyDescriptions[b.name] = b.description;
      byStrategy[b.name] = dailyExcess(b.points.map(toNavPoint)).map((d) => d.excessUsd);
      baselines[b.name] = { description: b.description, entryCostUsd: b.entryCostUsd, recenters: b.recenters, recentersSkipped: b.recentersSkipped, warnings: b.warnings };
    }
    const worstDays: EarnWorstDay[] = dayRows
      .map((d, i) => {
        const by: Record<string, number> = {};
        for (const [k, v] of Object.entries(byStrategy)) if (k !== agentKey && v[i] !== undefined) by[k] = v[i] as number;
        return { day: Math.floor((d.dayStart - window.start) / DAY) + 1, dateUtc: iso(d.dayStart).slice(0, 10), excessVsHoldUsd: d.excessUsd, byStrategy: by };
      })
      .sort((a, b) => a.excessVsHoldUsd - b.excessVsHoldUsd)
      .slice(0, 5);
    const early = (db.prepare(`SELECT COUNT(*) AS n FROM cycles WHERE run_id = ? AND (ts - ?) % ? <> 0`).get(runId, window.start, EARN_REPLAY_CYCLE_SEC) as { n: number }).n;
    const llm = db.prepare(`SELECT COALESCE(SUM(json_extract(decision_json, '$.costUsd')), 0) AS cost FROM cycles WHERE run_id = ? AND json_valid(decision_json)`).get(runId) as { cost: number };
    const ts = triggerStats(db, runId);
    const findB = (name: string): EarnBaselineResult | undefined => bl?.results.find((r) => r.name === name);
    const holdB = findB('hold');
    const unmB = findB('unmanaged_w5');
    const p0 = series.points[0] as EarnNavPoint;
    const report: EarnReplayReport = {
      kind: 'earn-replay-report',
      label: 'REPLAY',
      version: EARN_REPORT_VERSION,
      runId,
      mode: o.mode,
      runLabel: o.label ?? null,
      window: window.name,
      windowStart: window.start,
      windowEnd: window.end,
      windowDays: (window.end - window.start) / DAY,
      agentKey,
      provider: o.provider.name,
      model: o.provider.model,
      anonymize,
      engineVersion: EARN_ENGINE_VERSION,
      params,
      costs,
      mandate,
      callPolicy,
      minDataTs: o.minDataTs ?? null,
      allowHoldout,
      feeCalibration: o.feeCalibration ?? 1,
      runtimeSec: (performance.now() - started) / 1000,
      cycles: lr.cycles,
      earlyCycles: early,
      executed: lr.executed,
      triggered: lr.triggered,
      triggerReasons: ts.reasons,
      llmDecisionSteps: lr.decisionSteps.llm,
      stubDecisionSteps: lr.decisionSteps.stub,
      fallbackHolds: lr.decisionSteps.fallbackHold,
      untriggered: lr.decisionSteps.untriggered,
      blockedExecutes: lr.blockedExecutes,
      llmCostUsd: llm.cost,
      promptChars: ts.promptChars,
      graded: lr.graded,
      objectiveUsdPerDay: agentMetrics.objectiveUsdPerDay,
      deployValueShare: series.deployValueShare,
      poolValueShare: series.poolValueShare,
      strategies,
      strategyDescriptions,
      baselines,
      daily: { dayStarts: dayRows.map((d) => d.dayStart), byStrategy },
      worstDays,
      worstDecisions: worstDecisions(db, runId),
      calibration,
      switchLog: series.switchLog,
      holdConsistencyUsd: holdB ? Math.abs(fm.holdNavUsd - lastPoint(holdB.points).navUsd) : null,
      unmanagedConsistencyUsd: unmB ? Math.abs(fm.unmanagedNavUsd - lastPoint(unmB.points).navUsd) : null,
      startPrices: { S: p0.S, R: p0.R },
      endPrices: { S: pEnd.S, R: pEnd.R },
      finalPot: adv.book,
      notes: [
        'REPLAY: simulated on historical mainnet data with the live agent loop in EARNING MODE (no lookahead); not profit.',
        'Excess vs hold = NAV − value of the initial token amounts (never staked); daily excess = Δ(NAV − hold) per UTC day.',
        'Attribution: price effect = Δexcess − fees − incentives − staking + costs (LVR / divergence, SAUCE-vs-HBAR moves, revaluation of collected reward tokens).',
        'Objective = mean daily excess − 0.5 · max(0, −CVaR5 of daily excess) (USD/day), as the base tuner.',
        `Data floor (minDataTs): ${o.minDataTs !== undefined ? iso(o.minDataTs) : 'none'}; series and lookbacks read nothing older.`,
        'The incentive rate in force at a decision is assumed to hold over the 24 h horizon (epoch weights are only known at epoch start).',
      ],
      ...(o.extra ?? {}),
    };
    if (o.compact) report.compactedCycles = compactEarnEvaluations(db, runId);
    const safe = finiteOrNull(report);
    loop.finish(safe);
    db.prepare('UPDATE runs SET window_start = ?, window_end = ? WHERE id = ?').run(window.start, window.end, runId);
    return safe;
  } catch (e) {
    loop.fail(e);
    throw e;
  }
}

/** Read a stored earning report (null when absent or not an earning replay report). */
export function readEarnReport(db: DB, runId: string): EarnReplayReport | null {
  const r = db.prepare('SELECT report_json FROM runs WHERE id = ?').get(runId) as { report_json: string | null } | undefined;
  if (!r?.report_json) return null;
  const j = JSON.parse(r.report_json) as Partial<EarnReplayReport>;
  return j.kind === 'earn-replay-report' ? (j as EarnReplayReport) : null;
}

/** Score fields kept by the compaction. */
const KEEP_SCORE_FIELDS = ['candidateId', 'feasible', 'score', 'meanRelPnlUsd', 'cvar5RelPnlUsd', 'p05', 'p50', 'p95', 'pExit', 'expectedFeesUsd', 'switchCostUsd', 'deployedUsd', 'components', 'mandate'] as const;

/**
 * Compact the stored evaluations of GRADED, non-EXECUTE cycles of an earning run (an evaluation is ≈ 330 KB: 144
 * candidates with quantiles and target states). Kept: every top-level field except `candidates` (replaced by its
 * length), and the scores of the top `keepTop` candidates by score plus HOLD and the chosen one, each reduced to
 * KEEP_SCORE_FIELDS; `compacted` records it. Grading needs the full target states, so only graded cycles are
 * touched; EXECUTE cycles stay complete (turnover / switch costs, verify). The full evaluation of any cycle can be
 * recomputed exactly from its snapshot (same pot, market rebuilt from history, same seed): `earnDecisionAt`.
 * A compacted cycle no longer passes verify's byte-identical evaluation check (as the compacted base tune runs).
 * Batched transactions (`batch` rows) keep the writer lock short for the live worker. Returns the rows compacted.
 */
export function compactEarnEvaluations(db: DB, runId: string, opts: { keepTop?: number; batch?: number } = {}): number {
  const keepTop = opts.keepTop ?? 12;
  const batch = opts.batch ?? 50;
  const ids = (db
    .prepare(
      `SELECT c.id FROM cycles c JOIN grades g ON g.cycle_id = c.id
       WHERE c.run_id = ? AND c.action <> 'EXECUTE' AND json_valid(c.evaluation_json) AND json_extract(c.evaluation_json, '$.compacted') IS NULL
         AND json_extract(c.evaluation_json, '$.scores') IS NOT NULL ORDER BY c.seq`,
    )
    .all(runId) as Array<{ id: string }>).map((r) => r.id);
  const get = db.prepare('SELECT chosen, evaluation_json FROM cycles WHERE id = ?');
  const upd = db.prepare('UPDATE cycles SET evaluation_json = ? WHERE id = ?');
  let n = 0;
  for (let i = 0; i < ids.length; i += batch) {
    const chunk = ids.slice(i, i + batch);
    // IMMEDIATE: take the write lock first (with the busy timeout). A deferred read-then-write transaction in WAL mode
    // fails at once with SQLITE_BUSY when another writer committed since its read snapshot.
    db.transaction(() => {
      for (const id of chunk) {
        const row = get.get(id) as { chosen: string; evaluation_json: string } | undefined;
        if (!row) continue;
        const ev = JSON.parse(row.evaluation_json) as Record<string, unknown> & { scores: Array<Record<string, unknown>>; candidates?: unknown[]; holdId?: string };
        const ranked = [...ev.scores].filter((s) => s.feasible === true && typeof s.score === 'number').sort((a, b) => (b.score as number) - (a.score as number));
        const keep = new Set<string>(ranked.slice(0, keepTop).map((s) => String(s.candidateId)));
        if (ev.holdId) keep.add(ev.holdId);
        keep.add(row.chosen);
        const scores = ev.scores
          .filter((s) => keep.has(String(s.candidateId)))
          .map((s) => {
            const o: Record<string, unknown> = {};
            for (const k of KEEP_SCORE_FIELDS) if (s[k] !== undefined) o[k] = s[k];
            return o;
          });
        const { candidates, ...rest } = ev;
        upd.run(JSON.stringify({ ...rest, scores, nCandidates: candidates?.length ?? ev.scores.length, compacted: `top${keepTop}+hold+chosen` }), id);
        n += 1;
      }
    }).immediate();
  }
  return n;
}

/** Default series options of the replay (as the live loop: 7 days of 5-minute returns, 30 days of hourly ones). */
export const EARN_REPLAY_SERIES = Object.freeze({ returnSteps: RETURN_STEPS_5M, hourlySteps: HOURLY_STEPS });
