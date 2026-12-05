/**
 * One REPLAY run (PRD §3 "Replay scope"): the shared AgentLoop on a HistoricalDataSource over a window —
 * hourly scheduled cycles, 5-minute cheap checks (early cycle when the book leaves its range), decisions
 * graded on the realized 24 h after each cycle — then metrics vs hold / unmanaged and the static
 * baselines on the same path, written to runs.report_json.
 *
 * Window convention: the loop steps t = start, start+300, …, end−300 (last scheduled cycle at end−3600);
 * the book is then advanced (fees of real swaps) and marked at `end` without a decision, so every
 * strategy is valued at exactly the same timestamps (hourly grid + end). After the window, cycles whose
 * 24 h horizon crosses `end` are graded from the data after it (up to the history's dataEnd); grades
 * never feed the tuning objective.
 */
import type { LlmBudget } from '../agent/budget.ts';
import type { LlmProvider } from '../agent/llm/types.ts';
import { advanceLedger, markLedger } from '../book/ledger.ts';
import { AgentLoop, type CycleSummary, type LoopMode } from '../core/loop.ts';
import { POOL160, loadCandles } from '../data/history.ts';
import { HistoricalDataSource, upperBound, v1PoolLrawFromCandle } from '../data/source.ts';
import { holdingsOf, valueV1, valueV2 } from '../engine/clmm.ts';
import type { BookState, CostModel, EngineParams, Evaluation } from '../engine/contract.ts';
import { DEFAULT_COSTS } from '../engine/costs.ts';
import { ENGINE_VERSION } from '../engine/evaluate.ts';
import { percentileInQuantiles, type DecisionGrade } from '../grading/grade.ts';
import { DEFAULT_POLICY } from '../policy/config.ts';
import type { DB } from '../store/db.ts';
import { BASELINE_DESCRIPTIONS, computeBaselines, type BaselineName, type BaselineResult } from './baselines.ts';
import { computeMetrics, dailyExcess, finiteOrNull, replayCalibration, type FeePair, type NavPoint, type ReplayCalibration, type StrategyMetrics } from './metrics.ts';
import { dayIndex, historyBounds, iso, type ReplayWindow } from './windows.ts';

export const REPORT_VERSION = 1;
export const REPLAY_CYCLE_SEC = 3600;
export const REPLAY_CHECK_SEC = 300;

export interface RunReplayOptions {
  db: DB;
  window: ReplayWindow;
  mode: LoopMode;
  params: EngineParams;
  costs?: CostModel;
  /** Scalar applied to modeled V2 fees (HistoricalDataSource feeCalibration). Undefined = none (1). */
  feeCalibration?: number;
  /**
   * Data floor of the historical sources (HistoricalOptions.minDataTs; undefined = the whole cache). The harness sets
   * 2026-09-05 for TUNE / TEST and 2026-06-06 for HOLDOUT runs (windows.ts minDataTsFor).
   */
  minDataTs?: number;
  provider: LlmProvider;
  fallbackProvider?: LlmProvider | null;
  budget?: LlmBudget | null;
  /** Strip dates / asset names from prompts (default true: replay prompts are anonymized). */
  anonymize?: boolean;
  /** Decision-step heartbeat (default 3600 s, as live; 0 disables). */
  heartbeatSec?: number;
  label?: string;
  runId?: string;
  /** Delete an existing run with the same id first (default false: AgentLoop.create refuses). */
  replace?: boolean;
  /** Compute the static baselines over the same window (default true). */
  includeBaselines?: boolean;
  /** Grade the last horizon from data after the window end (default true). */
  gradeAfterWindow?: boolean;
  log?: (msg: string) => void;
  /** Progress callback every N cycles (default 168 = a week). */
  progressEvery?: number;
  /** Extra top-level keys merged into the report (e.g. the tune combo). */
  extra?: Record<string, unknown>;
}

export interface WorstDay {
  day: number;
  dateUtc: string;
  excessVsHoldUsd: number;
  unmanagedVsHoldUsd: number | null;
}

export interface WorstDecision {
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
}

export interface ReplayReport {
  kind: 'replay-report';
  label: 'REPLAY';
  version: number;
  runId: string;
  mode: LoopMode;
  runLabel: string | null;
  window: string;
  windowStart: number;
  windowEnd: number;
  windowDays: number;
  firstDay: number;
  lastDay: number;
  agentKey: string;
  provider: string;
  model: string;
  anonymize: boolean;
  heartbeatSec: number;
  feeCalibration: number;
  engineVersion: string;
  paths: number;
  lambda: number;
  bufferUsdFloor: number;
  widths: string;
  runtimeSec: number;
  cycles: number;
  earlyCycles: number;
  executed: number;
  triggered: number;
  blockedExecutes: number;
  llmDecisionSteps: number;
  stubDecisionSteps: number;
  fallbackHolds: number;
  llmCostUsd: number;
  graded: number;
  objectiveUsdPerDay: number;
  /** Agent (and baseline) metrics, keyed by strategy. */
  strategies: Record<string, StrategyMetrics>;
  strategyDescriptions: Record<string, string>;
  /** Daily Δ(NAV − hold) per strategy (USD), aligned with dayStarts. */
  daily: { dayStarts: number[]; byStrategy: Record<string, number[]> };
  worstDays: WorstDay[];
  worstDecisions: WorstDecision[];
  calibration: ReplayCalibration | null;
  /** Forecast vs realized for every candidate at the graded decisions (chosen or not). */
  candidateForecasts: Record<string, CandidateForecastStats>;
  /** |agent-ledger unmanaged − baseline unmanaged| at the end (USD): the two implementations must agree. */
  unmanagedConsistencyUsd: number | null;
  /** Pool-9 S (USD per HBAR) at the window start / end. */
  startPrice: number;
  endPrice: number;
  /** HBAR share of the value at the window end: the agent's inventory vs the hold tokens (directional exposure). */
  agentFinalHbarShare: number;
  holdFinalHbarShare: number;
  params: EngineParams;
  costs: CostModel;
  notes: string[];
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

export function deleteRun(db: DB, runId: string): void {
  db.transaction(() => {
    for (const t of ['grades', 'book_marks', 'cycles']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
    db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
  })();
}

/** Pool-160 raw liquidity known at t (last pool-160 candle ending ≤ t), as market(t).v1.poolLraw. */
export function v1PoolLrawLookup(db: DB): (t: number) => number {
  const cs = loadCandles(db, POOL160, 0, Number.MAX_SAFE_INTEGER).filter((c) => Number.isFinite(c.close) && c.close > 0);
  const ends = cs.map((c) => c.endTs);
  return (t: number) => {
    const i = upperBound(ends, t) - 1;
    const c = cs[i];
    if (!c) throw new Error(`no pool-160 candle ending at or before ${t}`);
    return v1PoolLrawFromCandle(c);
  };
}

function positionsValue(book: BookState, S: number): number {
  let v = 0;
  if (book.v2 && book.v2.L > 0) v += valueV2(book.v2, S);
  if (book.v1 && book.v1.L > 0) v += valueV1(book.v1, S);
  return v;
}

interface MarkRow {
  ts: number;
  s: number;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number;
  fees_usd: number;
  costs_usd: number;
  in_range: number | null;
}

/**
 * The agent's NAV series from its book marks: one point per hour of the grid start, start+3600, … (< end)
 * plus `end` (the last mark at or before each grid time), with cumulative switches and turnover from the
 * executed cycles (turnover per switch = positions withdrawn + capital deployed, at the switch price).
 */
export function agentSeries(
  db: DB,
  runId: string,
  start: number,
  end: number,
  opts: { markSec?: number; initialNavUsd?: number } = {},
): { points: NavPoint[]; unmanagedAt: Map<number, number> } {
  const markSec = opts.markSec ?? REPLAY_CYCLE_SEC;
  const marks = db.prepare('SELECT ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range FROM book_marks WHERE run_id = ? ORDER BY ts').all(runId) as MarkRow[];
  if (marks.length === 0) throw new Error(`agentSeries: run ${runId} has no book marks`);
  const execs = (db.prepare(`SELECT ts, s, chosen, snapshot_json, evaluation_json FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY ts`).all(runId) as Array<{
    ts: number;
    s: number;
    chosen: string;
    snapshot_json: string;
    evaluation_json: string;
  }>).map((r) => {
    const book = (JSON.parse(r.snapshot_json) as { book?: BookState }).book;
    const ev = JSON.parse(r.evaluation_json) as Evaluation;
    const sc = ev.scores.find((x) => x.candidateId === r.chosen);
    const turnover = (book ? positionsValue(book, r.s) : 0) + (sc?.deployedUsd ?? 0);
    return { ts: r.ts, turnover };
  });
  const markTs = marks.map((m) => m.ts);
  const execTs = execs.map((e) => e.ts);
  const cumTurn: number[] = [];
  execs.reduce((a, e, i) => (cumTurn[i] = a + e.turnover), 0);
  const grid: number[] = [];
  for (let t = start; t < end; t += markSec) grid.push(t);
  grid.push(end);
  const points: NavPoint[] = [];
  const unmanagedAt = new Map<number, number>();
  // An action in the very first cycle: a pre-action point (the D1 start position: NAV = hold at S0, no
  // cost) precedes the first mark so the first day's excess and the drawdown include that cost.
  const m0 = marks[0] as MarkRow;
  if (opts.initialNavUsd !== undefined && m0.ts === start && execs[0]?.ts === start) {
    points.push({ ts: start, S: m0.s, navUsd: opts.initialNavUsd, holdNavUsd: opts.initialNavUsd, feesUsd: 0, costsUsd: 0, inRange: true, switches: 0, turnoverUsd: 0 });
  }
  for (const t of grid) {
    const i = upperBound(markTs, t) - 1;
    if (i < 0) continue;
    const m = marks[i] as MarkRow;
    const k = upperBound(execTs, t);
    points.push({
      ts: t,
      S: m.s,
      navUsd: m.nav_usd,
      holdNavUsd: m.hold_nav_usd,
      feesUsd: m.fees_usd,
      costsUsd: m.costs_usd,
      inRange: m.in_range === null ? null : m.in_range === 1,
      switches: k,
      turnoverUsd: k > 0 ? (cumTurn[k - 1] as number) : 0,
    });
    unmanagedAt.set(t, m.unmanaged_nav_usd);
  }
  return { points, unmanagedAt };
}

/** Grades of a run joined with each decision's fee forecast (chosen candidate's expectedFeesUsd). */
export interface RunGrade extends DecisionGrade {
  cycleId: string;
  ts: number;
  action: string;
  forecastMeanUsd: number | null;
  /** The chosen candidate's forecast had a spread (p95 − p05 > $0.01). */
  nonTrivial: boolean;
}

export function runGrades(db: DB, runId: string): { grades: RunGrade[]; fees: FeePair[] } {
  const rows = db
    .prepare('SELECT g.cycle_id, g.json, c.ts, c.action, c.evaluation_json FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ? ORDER BY c.ts')
    .all(runId) as Array<{ cycle_id: string; json: string; ts: number; action: string; evaluation_json: string }>;
  const grades: RunGrade[] = [];
  const fees: FeePair[] = [];
  for (const r of rows) {
    const g = JSON.parse(r.json) as DecisionGrade;
    const ev = JSON.parse(r.evaluation_json) as Evaluation;
    const sc = ev.scores.find((s) => s.candidateId === g.chosenId);
    const nonTrivial = !!sc && Number.isFinite(sc.p95) && Number.isFinite(sc.p05) && sc.p95 - sc.p05 > 0.01;
    grades.push({ ...g, forecastPercentile: g.forecastPercentile ?? Number.NaN, cycleId: r.cycle_id, ts: r.ts, action: r.action, forecastMeanUsd: sc && Number.isFinite(sc.meanRelPnlUsd) ? sc.meanRelPnlUsd : null, nonTrivial });
    if (sc && Number.isFinite(sc.expectedFeesUsd) && Number.isFinite(g.chosenFeesUsd)) fees.push({ forecastUsd: sc.expectedFeesUsd, realizedUsd: g.chosenFeesUsd });
  }
  return { grades, fees };
}

export interface CandidateForecastStats {
  n: number;
  meanForecastUsd: number;
  meanRealizedUsd: number;
  meanErrorUsd: number;
  withinBandShare: number;
  belowP05Share: number;
  aboveP95Share: number;
  meanPercentile: number | null;
  /**
   * Σ realized fees / Σ forecast fees (expectedFeesUsd) of this candidate over the decisions where both are
   * known and the forecast is > 0 — every evaluation, chosen or not, so no selection bias (null if none:
   * grades written before perCandidateFees existed, or no fee forecast).
   */
  feesRealizedOverForecast: number | null;
  nFees: number;
}

/**
 * Forecast quality per candidate (not only the chosen one): at every graded decision each feasible
 * candidate's forecast (mean, p05–p95, quantiles) is compared with its realized relative PnL on the same
 * 24 h path (grades.json perCandidate). Candidates seen fewer than `minN` times are dropped.
 */
export function candidateForecasts(db: DB, runId: string, minN = 20): Record<string, CandidateForecastStats> {
  const rows = db.prepare('SELECT g.json, c.evaluation_json FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ?').all(runId) as Array<{ json: string; evaluation_json: string }>;
  const acc = new Map<string, { n: number; f: number; r: number; within: number; below: number; above: number; pct: number; nPct: number; ff: number; fr: number; nF: number }>();
  for (const row of rows) {
    const g = JSON.parse(row.json) as DecisionGrade;
    const ev = JSON.parse(row.evaluation_json) as Evaluation;
    for (const sc of ev.scores) {
      const r = g.perCandidate[sc.candidateId];
      if (r === undefined || !sc.feasible || !Number.isFinite(sc.meanRelPnlUsd) || !Number.isFinite(sc.p05) || !Number.isFinite(sc.p95)) continue;
      const a = acc.get(sc.candidateId) ?? { n: 0, f: 0, r: 0, within: 0, below: 0, above: 0, pct: 0, nPct: 0, ff: 0, fr: 0, nF: 0 };
      a.n += 1;
      const rf = g.perCandidateFees?.[sc.candidateId];
      if (rf !== undefined && Number.isFinite(rf) && Number.isFinite(sc.expectedFeesUsd) && sc.expectedFeesUsd > 0) {
        a.ff += sc.expectedFeesUsd;
        a.fr += rf;
        a.nF += 1;
      }
      a.f += sc.meanRelPnlUsd;
      a.r += r;
      if (r < sc.p05) a.below += 1;
      else if (r > sc.p95) a.above += 1;
      else a.within += 1;
      if (sc.quantiles) {
        const p = percentileInQuantiles(r, sc.quantiles);
        if (Number.isFinite(p)) {
          a.pct += p;
          a.nPct += 1;
        }
      }
      acc.set(sc.candidateId, a);
    }
  }
  const out: Record<string, CandidateForecastStats> = {};
  for (const [id, a] of [...acc.entries()].sort((x, y) => x[0].localeCompare(y[0]))) {
    if (a.n < minN) continue;
    out[id] = {
      n: a.n,
      meanForecastUsd: a.f / a.n,
      meanRealizedUsd: a.r / a.n,
      meanErrorUsd: (a.r - a.f) / a.n,
      withinBandShare: a.within / a.n,
      belowP05Share: a.below / a.n,
      aboveP95Share: a.above / a.n,
      meanPercentile: a.nPct ? a.pct / a.nPct : null,
      feesRealizedOverForecast: a.ff > 0 ? a.fr / a.ff : null,
      nFees: a.nF,
    };
  }
  return out;
}

export function agentKeyFor(provider: LlmProvider): string {
  return provider.name === 'stub' ? 'agent_engine_only' : 'agent_llm';
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

export async function runReplay(o: RunReplayOptions): Promise<ReplayReport> {
  const started = performance.now();
  const { db, window, params } = o;
  const costs = o.costs ?? DEFAULT_COSTS;
  const anonymize = o.anonymize ?? true;
  const heartbeatSec = o.heartbeatSec ?? 3600;
  const log = o.log ?? (() => {});
  const runId = o.runId ?? `${o.mode}-${window.name}-${Date.now().toString(36)}`;
  if (o.replace) deleteRun(db, runId);
  const { dataEnd, historyStart } = historyBounds(db);
  if (window.end > dataEnd) throw new Error(`runReplay: window end ${iso(window.end)} is after the history's data end ${iso(dataEnd)}`);

  const floorOpt = o.minDataTs !== undefined ? { minDataTs: o.minDataTs } : {};
  const source = new HistoricalDataSource(db, { now: window.start, ...floorOpt, ...(o.feeCalibration !== undefined ? { feeCalibration: o.feeCalibration } : {}) });
  source.reload();
  const loop = AgentLoop.create({
    db,
    source,
    runId,
    mode: o.mode,
    ...(o.label !== undefined ? { label: o.label } : {}),
    params,
    costs,
    policy: DEFAULT_POLICY,
    decider: { provider: o.provider, budget: o.budget ?? null, fallbackProvider: o.fallbackProvider ?? null, anonymize },
    cycleSec: REPLAY_CYCLE_SEC,
    checkSec: REPLAY_CHECK_SEC,
    llmTriggers: { heartbeatSec },
    storeFullSnapshot: false,
    hooks: { log },
  });

  try {
    const every = o.progressEvery ?? 168;
    let n = 0;
    await loop.runWindow(window.start, window.end - REPLAY_CHECK_SEC, REPLAY_CHECK_SEC, (c: CycleSummary) => {
      n += 1;
      if (n % every === 0) {
        log(`[${runId}] ${iso(c.ts)} cycle ${c.seq}: NAV ${c.navUsd.toFixed(2)} vs hold ${c.excessVsHoldUsd.toFixed(2)} vs unmanaged ${c.excessVsUnmanagedUsd.toFixed(2)} (${((performance.now() - started) / 1000).toFixed(0)} s)`);
      }
    });

    // Final mark at the window end (fees of the last interval; no decision).
    const led = loop.ledgerState();
    if (!led) throw new Error('runReplay: no cycle ran');
    source.setNow(window.end);
    const adv = await advanceLedger(led, source, window.end);
    const Send = await source.priceAt(window.end);
    const fm = markLedger(adv, Send, window.end);
    db.prepare(
      `INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(runId, window.end, Send, fm.navUsd, fm.holdNavUsd, fm.unmanagedNavUsd, fm.feesUsd, fm.costsUsd, fm.inRange === null ? null : fm.inRange ? 1 : 0, JSON.stringify(adv));

    // Grade the last horizon from the data after the window (never past the history's end).
    if (o.gradeAfterWindow ?? true) {
      const tG = Math.min(window.end + loop.gradeHorizonSec, dataEnd);
      if (tG > window.end) await loop.gradeUntil(tG);
    }

    // Agent series + metrics.
    const agentKey = agentKeyFor(o.provider);
    const initNav = led.initialNavUsd; // the D1 start position's NAV at S0 (before any agent action)
    const { points, unmanagedAt } = agentSeries(db, runId, window.start, window.end, { initialNavUsd: initNav });
    const agentMetrics = computeMetrics(points, { initialNavUsd: initNav, unmanagedNavAt: (ts) => unmanagedAt.get(ts) });

    // Baselines on the same path.
    let baselines: BaselineResult[] = [];
    if (o.includeBaselines ?? true) {
      const bsrc = new HistoricalDataSource(db, { now: window.start, ...floorOpt });
      bsrc.reload();
      baselines = await computeBaselines({ source: bsrc, start: window.start, end: window.end, costs, params, v1PoolLrawAt: v1PoolLrawLookup(db) });
    }

    // Calibration from the grades.
    const { grades, fees } = runGrades(db, runId);
    const calibration = grades.length ? replayCalibration(grades, fees, grades.filter((g) => g.nonTrivial)) : null;

    // Daily series and losing cases.
    const dayRows = dailyExcess(points);
    const byStrategy: Record<string, number[]> = { [agentKey]: dayRows.map((d) => d.excessUsd) };
    for (const b of baselines) byStrategy[b.name] = dailyExcess(b.points).map((d) => d.excessUsd);
    const unmDaily = byStrategy.unmanaged_w5 ?? null;
    const worstDays: WorstDay[] = dayRows
      .map((d, i) => ({
        day: dayIndex(d.dayStart, historyStart),
        dateUtc: iso(d.dayStart).slice(0, 10),
        excessVsHoldUsd: d.excessUsd,
        unmanagedVsHoldUsd: unmDaily ? (unmDaily[i] ?? null) : null,
      }))
      .sort((a, b) => a.excessVsHoldUsd - b.excessVsHoldUsd)
      .slice(0, 5);
    const worstDecisions: WorstDecision[] = [...grades]
      .sort((a, b) => b.regret - a.regret)
      .slice(0, 5)
      .map((g) => ({
        cycleId: g.cycleId,
        ts: g.ts,
        dateUtc: iso(g.ts),
        chosen: g.chosenId,
        action: g.action,
        bestHindsightId: g.bestHindsightId,
        regretUsd: g.regret,
        chosenRealizedUsd: g.chosenRel,
        holdRealizedUsd: g.holdRel,
        forecastMeanUsd: g.forecastMeanUsd,
        forecastPercentile: Number.isFinite(g.forecastPercentile) ? g.forecastPercentile : null,
      }));

    const lr = loop.report();
    const early = (db.prepare(`SELECT COUNT(*) AS n FROM cycles WHERE run_id = ? AND (ts - ?) % ? <> 0`).get(runId, window.start, REPLAY_CYCLE_SEC) as { n: number }).n;
    const llm = db
      .prepare(`SELECT COALESCE(SUM(json_extract(decision_json, '$.costUsd')), 0) AS cost FROM cycles WHERE run_id = ? AND json_valid(decision_json)`)
      .get(runId) as { cost: number };
    const unmBase = baselines.find((b) => b.name === 'unmanaged_w5');
    const strategies: Record<string, StrategyMetrics> = { [agentKey]: agentMetrics };
    const strategyDescriptions: Record<string, string> = {
      [agentKey]: o.provider.name === 'stub' ? 'Agent, engine only (stub decision step follows the engine)' : `Agent with LLM decision step (${o.provider.model})`,
    };
    for (const b of baselines) {
      strategies[b.name] = b.metrics;
      strategyDescriptions[b.name] = BASELINE_DESCRIPTIONS[b.name as BaselineName];
    }
    const report: ReplayReport = {
      ...(o.minDataTs !== undefined ? { minDataTs: o.minDataTs } : {}),
      kind: 'replay-report',
      label: 'REPLAY',
      version: REPORT_VERSION,
      runId,
      mode: o.mode,
      runLabel: o.label ?? null,
      window: window.name,
      windowStart: window.start,
      windowEnd: window.end,
      windowDays: (window.end - window.start) / 86_400,
      firstDay: dayIndex(window.start, historyStart),
      lastDay: dayIndex(window.end - 1, historyStart),
      agentKey,
      provider: o.provider.name,
      model: o.provider.model,
      anonymize,
      heartbeatSec,
      feeCalibration: o.feeCalibration ?? 1,
      engineVersion: ENGINE_VERSION,
      paths: params.paths,
      lambda: params.lambda,
      bufferUsdFloor: params.bufferUsdFloor,
      widths: params.widths.map((w) => `±${Number((w * 100).toFixed(2))}%`).join(' '),
      runtimeSec: (performance.now() - started) / 1000,
      cycles: lr.cycles,
      earlyCycles: early,
      executed: lr.executed,
      triggered: lr.triggered,
      blockedExecutes: lr.blockedExecutes,
      llmDecisionSteps: lr.decisionSteps.llm,
      stubDecisionSteps: lr.decisionSteps.stub,
      fallbackHolds: lr.decisionSteps.fallbackHold,
      llmCostUsd: llm.cost,
      graded: grades.length,
      objectiveUsdPerDay: agentMetrics.objectiveUsdPerDay,
      strategies,
      strategyDescriptions,
      daily: { dayStarts: dayRows.map((d) => d.dayStart), byStrategy },
      worstDays,
      worstDecisions,
      calibration,
      candidateForecasts: candidateForecasts(db, runId),
      unmanagedConsistencyUsd: unmBase ? Math.abs((unmanagedAt.get(window.end) ?? Number.NaN) - unmBase.metrics.finalNavUsd) : null,
      startPrice: (points[0] as NavPoint).S,
      endPrice: Send,
      agentFinalHbarShare: fm.navUsd > 0 ? (holdingsOf(adv.book, Send).x * Send) / fm.navUsd : Number.NaN,
      holdFinalHbarShare: fm.holdNavUsd > 0 ? (adv.holdTokens.x * Send) / fm.holdNavUsd : Number.NaN,
      params: { ...params, widths: [...params.widths], deployFractions: [...params.deployFractions] },
      costs,
      notes: [
        'REPLAY: simulated on historical mainnet data with the live agent loop (no lookahead); not profit.',
        'Excess vs hold = NAV − value of the initial token amounts; daily excess = Δ(NAV − hold) per UTC day.',
        'Impermanent loss (approx.) = excess vs hold − fees + costs.',
        `Objective = mean daily excess − 0.5 · max(0, −CVaR5 of daily excess) (USD/day).`,
      ],
      ...(o.extra ?? {}),
    };
    const safe = finiteOrNull(report);
    loop.finish(safe);
    db.prepare('UPDATE runs SET window_start = ?, window_end = ? WHERE id = ?').run(window.start, window.end, runId);
    return safe;
  } catch (e) {
    loop.fail(e);
    throw e;
  }
}

/** Read a stored report. */
export function readReport(db: DB, runId: string): ReplayReport | null {
  const r = db.prepare('SELECT report_json FROM runs WHERE id = ?').get(runId) as { report_json: string | null } | undefined;
  if (!r?.report_json) return null;
  const j = JSON.parse(r.report_json) as Partial<ReplayReport>;
  return j.kind === 'replay-report' ? (j as ReplayReport) : null;
}
