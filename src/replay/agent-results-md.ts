/**
 * AGENT_RESULTS.md (repo root): the agent-mode replay results (research/17 §7), generated from the runs in the DB and
 * data/replay/kappa-fee.json — never edited by hand. REPLAY label throughout; never "profit".
 *
 * Sections: windows and data coverage; κ_fee calibration; engine-1.1 policy on TUNE and VALIDATE vs the earning
 * baselines (attribution, re-centres / rule fires, worst realized week vs the budget, calibration, process); HOLDOUT-2
 * (engine-1.1, base agent, earn-1.0.0, baselines — each run once); the LLM agent (pending a key: exact commands and
 * cost estimates for the cheap dev model and Claude Sonnet / Haiku 5.5); notes.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config/env.ts';
import { RISK_BUDGETS } from '../agentic/contract.ts';
import { STAKING_HISTORY_FILE } from '../earn/staking.ts';
import type { DB } from '../store/db.ts';
import { agentCostTable, DEV_MODEL_DEFAULT, sessionEstimate } from './agent-llm-guard.ts';
import type { EarnStrategyMetrics } from './metrics-earn.ts';
import type { StrategyMetrics } from './metrics.ts';
import { readReport } from './run.ts';
import { readEarnReport } from './run-earn.ts';
import { readAgentReport, worstRealizedWeek, type AgentReplayReport, type WorstWeek } from './run-agent.ts';
import type { EarnNavPoint } from './metrics-earn.ts';
import { DEV_MIN_DATA_TS, DEV_WEEK, H2_WEEKS, HOLDOUT, HOLDOUT2, HOLDOUT2_MIN_DATA_TS, HOLDOUT_MIN_DATA_TS, TUNE, VALIDATE, iso, windowDays } from './windows.ts';

export const AGENT_RESULTS_MD = resolve(ROOT, 'AGENT_RESULTS.md');
export const KAPPA_FEE_JSON = resolve(ROOT, 'data', 'replay', 'kappa-fee.json');

/** Run ids the document reads (the CLI's fixed ids). */
export const AGENT_RESULT_RUNS = Object.freeze({
  tune: 'agent-engine-tune',
  validate: 'agent-engine-validate',
  h2Engine: 'holdout2-engine-1.1-balanced',
  h2Base: 'holdout2-base-engine-only',
  h2Earn10: 'holdout2-earn10-engine-only',
  h1Earn10: 'holdout-earn-engine-only',
  h1Base: 'holdout-base-engine-only',
});

export interface AgentResultsInput {
  db: DB;
  /** config/frozen-agent-params.json (the frozen agent-mode configuration). */
  frozenFile?: string;
  kappaFile?: string;
  /** Tests: a fixed timestamp line. */
  generatedAt?: string;
}

// ───────────────────────────── formatting ─────────────────────────────

const f2 = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : x.toFixed(2));
const f3 = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : x.toFixed(3));
const pc = (x: number | null | undefined, d = 1): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${(x * 100).toFixed(d)}%`);
const sgn = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}`);
const dur = (s: number | null | undefined): string => (s === null || s === undefined || !Number.isFinite(s) ? '–' : s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);
const day = (t: number): string => iso(t).slice(0, 16).replace('T', ' ');
const usd = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`);

const NAMES: Record<string, string> = {
  engine_policy_1_1: '**engine-1.1 policy**',
  agent_llm: '**LLM agent**',
  hold: 'hold (initial tokens)',
  unmanaged_w5: 'unmanaged ±5% (D1 pot)',
  pot_untouched: 'pot untouched (D1, accrues)',
  idle_staked: 'idle + staked',
  static_p2_w1: 'static pool 2 ±1% (25%)',
  static_p2_w2: 'static pool 2 ±2% (25%)',
  farmer_p2_w1: 'naive farmer pool 2 ±1% (25%)',
  static_v156: 'static V1 156 (25%)',
};

const BASELINE_ORDER = ['hold', 'unmanaged_w5', 'idle_staked', 'farmer_p2_w1', 'static_p2_w1', 'static_p2_w2', 'static_v156', 'pot_untouched'];

interface Row {
  name: string;
  vsHold: number | null;
  vsUnm: number | null;
  vsFarmer: number | null;
  fees: number | null;
  inc: number | null;
  staking: number | null;
  costs: number | null;
  price: number | null;
  moves: string;
  worst: WorstWeek | null;
}

function earnRow(name: string, m: EarnStrategyMetrics, farmer: EarnStrategyMetrics | undefined, moves: string, worst: WorstWeek | null): Row {
  return {
    name,
    vsHold: m.excessVsHoldUsd,
    vsUnm: m.excessVsUnmanagedUsd,
    vsFarmer: farmer ? m.excessVsHoldUsd - farmer.excessVsHoldUsd : null,
    fees: m.attribution.feesUsd,
    inc: m.attribution.incentivesUsd,
    staking: m.attribution.stakingUsd,
    costs: m.attribution.costsUsd,
    price: m.attribution.priceEffectUsd,
    moves,
    worst,
  };
}

function tableOf(rows: readonly Row[], budgetPct: number): string[] {
  const out = [
    `| Strategy | Excess vs hold $ | vs unmanaged $ | vs naive farmer $ | Fees $ | Incentives $ | Staking $ | Costs $ | Price effect $ | Moves | Worst realized week (budget ${budgetPct}%) |`,
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const w = r.worst;
    const ww = w && w.worstPctNav !== null ? `${f2(w.worstPctNav)}% (${usd(w.worstUsd)}); ${w.breaches} of ${w.weeksUsd.length} weeks beyond budget` : '–';
    out.push(`| ${r.name} | ${sgn(r.vsHold)} | ${sgn(r.vsUnm)} | ${sgn(r.vsFarmer)} | ${f2(r.fees)} | ${f2(r.inc)} | ${f2(r.staking)} | ${f2(r.costs)} | ${sgn(r.price)} | ${r.moves} | ${ww} |`);
  }
  return out;
}

/** Engine/agent report → rows (the strategy first, then the baselines in a fixed order). */
function agentRows(rep: AgentReplayReport): Row[] {
  const farmer = rep.strategies.farmer_p2_w1;
  const m = rep.strategies[rep.agentKey];
  const rows: Row[] = [];
  if (m) {
    const p = rep.process;
    rows.push(earnRow(NAMES[rep.agentKey] ?? rep.agentKey, m, farmer, `${p.executedSessions} switches, ${p.ruleFires} rule fires (${p.recentres} re-centres, ${p.exits} exits)`, rep.worstWeek[rep.agentKey] ?? null));
  }
  for (const b of BASELINE_ORDER) {
    const bm = rep.strategies[b];
    if (!bm) continue;
    const bl = rep.baselines[b];
    rows.push(earnRow(NAMES[b] ?? b, bm, farmer, bl ? `${bl.recenters} re-centres` : '–', rep.worstWeek[b] ?? null));
  }
  return rows;
}

/** Worst week of any run from its book marks (last mark at or before each hourly grid time + end). */
export function worstWeekFromMarks(db: DB, runId: string, start: number, end: number, budgetPct: number): WorstWeek | null {
  const marks = db.prepare('SELECT ts, nav_usd, hold_nav_usd FROM book_marks WHERE run_id = ? AND ts <= ? ORDER BY ts').all(runId, end) as Array<{ ts: number; nav_usd: number; hold_nav_usd: number }>;
  if (!marks.length) return null;
  const pts: EarnNavPoint[] = [];
  let i = 0;
  for (let t = start; t <= end; t += 3600) {
    while (i + 1 < marks.length && (marks[i + 1] as { ts: number }).ts <= t) i++;
    const m = marks[i] as { ts: number; nav_usd: number; hold_nav_usd: number };
    if (m.ts > t) continue;
    pts.push({ ts: t, S: 0, R: 0, navUsd: m.nav_usd, holdNavUsd: m.hold_nav_usd, unmanagedNavUsd: m.hold_nav_usd, feesUsd: {}, incentivesUsd: {}, stakingUsd: 0, costsUsd: 0, inRange: {}, usdShare: 0, sauceShare: 0, switches: 0, turnoverUsd: 0 });
  }
  return worstRealizedWeek(pts, budgetPct);
}

function processLines(rep: AgentReplayReport): string[] {
  const p = rep.process;
  const c = p.calibration;
  const trig = Object.entries(p.sessionsByTrigger).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  const dec = Object.entries(p.decisions).map(([k, v]) => `${k} ${v}`).join(', ');
  const lines = [
    `- Run \`${rep.runId}\` (${rep.windowDays.toFixed(1)} d, ${rep.cycles} cycle rows, runtime ${dur(rep.runtimeSec)}): ${p.sessions} sessions (${trig}); decisions ${dec}; ${p.ruleFires} standing-rule fires executed (${p.recentres} re-centres, ${p.exits} exits), ${p.ruleFiresBlocked} blocked; co-sign required ${p.cosignRequired}× (replay: assumed granted, counted).`,
    `- Graded: ${rep.graded} grades (day 1 + day 7). Mean regret vs best of {chosen, engine, HOLD}: day 1 $${f2(p.regret.meanD1Usd)}, day 7 $${f2(p.regret.meanD7Usd)}.`,
    `- Forecast calibration of executed decisions (PIT of the realized excess in the simulated distribution): day 1 n=${c.nD1}, mean PIT ${f3(c.meanPitD1)}, in [p05, p95] ${pc(c.cov90D1, 0)}; day 7 n=${c.nD7}, mean PIT ${f3(c.meanPitD7)}, in [p05, p95] ${pc(c.cov90D7, 0)}, below p05 ${pc(c.belowP5D7, 0)}. Pooled day-7 realized / forecast: fees ${f3(c.feesRealizedOverForecastD7)}, incentives ${f3(c.incentivesRealizedOverForecastD7)}.`,
  ];
  if (rep.decider === 'agent') {
    lines.push(
      `- Process: requests/session ${f2(p.requestsPerSession.mean)} (p95 ${f2(p.requestsPerSession.p95)}), tool calls/session ${f2(p.toolCallsPerSession.mean)} (p95 ${f2(p.toolCallsPerSession.p95)}); tools ${JSON.stringify(p.toolsByName)}; validation rejections ${JSON.stringify(p.validationRejectionsByCode)} (first attempt ${pc(p.firstAttemptRejectionRate)}); forced HOLDs ${JSON.stringify(p.forcedHoldReasons)}; nudges ${p.nudges}.`,
      `- Deviations from the engine choice: ${p.deviation.deviating} of ${p.sessions} sessions (${JSON.stringify(p.deviation.classes)}); realized value (chosen − engine choice, same path) day 7 $${f2(p.deviation.valueD7Usd)} (90% block-bootstrap CI over weeks ${p.deviation.valueD7Ci90 ? `[${f2(p.deviation.valueD7Ci90[0])}, ${f2(p.deviation.valueD7Ci90[1])}]` : '–'}), day 1 $${f2(p.deviation.valueD1Usd)}.`,
      `- Cost: ${p.cost.usd === 0 && rep.provider === 'openai-compatible' ? costLabel(rep, 0) : `$${p.cost.usd.toFixed(4)} (${p.cost.perSessionUsd !== null ? `$${p.cost.perSessionUsd.toFixed(4)}/session` : '–'})`}, tokens in ${p.cost.inputTokens} / out ${p.cost.outputTokens} / cache read ${p.cost.cacheReadTokens} / write ${p.cost.cacheWriteTokens}, cache-hit share ${pc(p.cost.cacheHitShare)}; prompt ${rep.promptVersion?.slice(0, 12) ?? '–'}.`,
    );
  }
  return lines;
}

function kappaSection(file: string): string[] {
  if (!existsSync(file)) return ['κ_fee scan not run yet (`npx tsx scripts/replay-agent.ts agent kappa`).', ''];
  const k = JSON.parse(readFileSync(file, 'utf8')) as { weeks: number; start: number; end: number; byVariant: Record<string, { n: number; simUsd: number; ledgerUsd: number; ratio: number; ratioTune: number | null; ratioValidate: number | null; weeklyRatioMedian: number | null }>; pooledPool9: { ratio: number } };
  const label: Record<string, string> = { 'p9_w2.4': 'pool 9 ±2.4%, 50% of NAV', 'p9_w4.8': 'pool 9 ±4.8%, 50% of NAV', v160_full: 'V1 160 full range, 50%', v156_full: 'V1 156 full range, 25%' };
  const out = [
    `Method (research/16 §1.5): at each daily week start ${iso(k.start).slice(0, 10)} → ${iso(k.end - 7 * 86_400).slice(0, 10)} (${k.weeks} overlapping weeks, DEV only, data floor ${iso(DEV_MIN_DATA_TS).slice(0, 10)}), a $2,000 50/50 pot moves into a static leg (buildTarget at t); SIM = the 7-day simulator's accounting on the realized path (backtestRules: the week's 5-minute rows from the prices at t and that week's liquidity histogram, κ = 1); LEDGER = the ledger's per-swap fee rule (src/earn/valuation.ts) on the realized swaps (V1: hourly accrual). κ = Σ LEDGER / Σ SIM.`,
    '',
    '| Leg | Weeks | SIM fees $ (κ=1) | LEDGER fees $ | Ratio | TUNE weeks | VALIDATE weeks | Weekly median |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const [id, v] of Object.entries(k.byVariant)) out.push(`| ${label[id] ?? id} | ${v.n} | ${f2(v.simUsd)} | ${f2(v.ledgerUsd)} | ${f3(v.ratio)} | ${f3(v.ratioTune)} | ${f3(v.ratioValidate)} | ${f3(v.weeklyRatioMedian)} |`);
  out.push('', `Set: **κ_fee pool 9 = 0.84** (pooled over both widths ${f3(k.pooledPool9.ratio)}; the engine menu uses exactly these widths), pool 2 = 0.7 (research/16), V1 = 1 (checked: ≈ 1.00). The simulator's 5-minute close in-range rule and candle volumes overstate the per-swap fee share, more for narrow bands. Before this run pool 9 used κ = 1 (fees ≈ 19% optimistic).`, '');
  return out;
}

function coverageSection(db: DB): string[] {
  const q = (sql: string): Array<Record<string, unknown>> => {
    try {
      return db.prepare(sql).all() as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  };
  const h2a = HOLDOUT2_MIN_DATA_TS;
  const h2b = HOLDOUT2.end + 7 * 86_400;
  const cand = q(`SELECT pool, MIN(end_ts) AS a, MAX(end_ts) AS b, SUM(CASE WHEN end_ts > ${h2a} AND end_ts <= ${h2b} THEN 1 ELSE 0 END) AS n FROM candles WHERE interval = 'FIVEMIN' GROUP BY pool ORDER BY pool`);
  const sw = q(`SELECT pool, MIN(ts) AS a, SUM(CASE WHEN ts >= ${h2a} AND ts < ${h2b} THEN 1 ELSE 0 END) AS n FROM swaps GROUP BY pool ORDER BY pool`);
  const v1 = q(`SELECT pool, MIN(ts) AS a, SUM(CASE WHEN ts >= ${h2a} AND ts < ${h2b} THEN 1 ELSE 0 END) AS n FROM v1_reserves GROUP BY pool ORDER BY pool`);
  const inc = q(`SELECT pool, program, MIN(start_ts) AS a, MAX(end_ts) AS b, GROUP_CONCAT(DISTINCT quality) AS qual FROM incentives GROUP BY pool, program ORDER BY pool`);
  const expect5m = Math.round((h2b - h2a) / 300);
  const out = [`History needed for HOLDOUT-2: ${iso(h2a).slice(0, 10)} (data floor) → ${iso(h2b).slice(0, 10)} (day-7 grades of the last week; the decisions stop at ${HOLDOUT2.endIso.slice(0, 10)}), all before HOLDOUT-1 (${HOLDOUT.startIso.slice(0, 10)}); the last grades read WARMUP_A days (from ${iso(HOLDOUT_MIN_DATA_TS).slice(0, 10)}, the warm-up history of the HOLDOUT-1 runs, not their outcomes).`, ''];
  for (const r of cand) out.push(`- 5-minute candles ${String(r.pool)}: from ${iso(Number(r.a)).slice(0, 10)}, ${Number(r.n)} of ${expect5m} slots in the span.`);
  for (const r of sw) out.push(`- swaps ${String(r.pool)}: from ${iso(Number(r.a)).slice(0, 10)}, ${Number(r.n)} in the span.`);
  for (const r of v1) out.push(`- V1 snapshots ${String(r.pool)} (daily reserves, LP supply, farm stake): from ${iso(Number(r.a)).slice(0, 10)}, ${Number(r.n)} in the span.`);
  for (const r of inc) out.push(`- incentives ${String(r.pool)} ${String(r.program)}: ${iso(Number(r.a)).slice(0, 10)} → ${iso(Number(r.b)).slice(0, 10)} (${String(r.qual)}).`);
  let staking = 'no staking history file';
  if (existsSync(STAKING_HISTORY_FILE)) {
    try {
      const h = JSON.parse(readFileSync(STAKING_HISTORY_FILE, 'utf8')) as { fromTs?: number; periods?: Array<{ start: number }> };
      const first = h.periods?.[0]?.start ?? h.fromTs;
      staking = `measured staking periods start ${first !== undefined ? iso(first).slice(0, 10) : '?'}`;
    } catch {
      /* ignore */
    }
  }
  out.push(`- staking (data/cache/staking): ${staking} — **does not reach back to March**: HOLDOUT-2 uses the documented constant fallback (src/earn/staking.ts DEFAULT_STAKING_RATE = 4967 tinybar/HBAR/day ≈ 1.81%/yr, quality 'assumed') for idle-HBAR staking. Staking is ≈ $0.04/day on the $2,000 pot, so the fallback moves results by cents.`, '');
  return out;
}

/** One-week runs of a week window: the engine run (fixed id) and every LLM run on that week (id prefix), done only. */
/** Repeat index of a run id (`…-r<N>` after the week suffix; 0 = the first pass). */
export function passOf(id: string, suffix: string): number | null {
  const m = new RegExp(`${suffix.replace(/[-]/g, '\\-')}(?:-r(\\d+))?$`).exec(id);
  return m ? (m[1] ? Number(m[1]) : 0) : null;
}

/**
 * One-week runs of a week window: the engine run (fixed id) and every LLM run on that week (id prefix + week suffix,
 * first pass and repeats `-r<N>`), done only, in pass order.
 */
export function weekRuns(db: DB, engineRunId: string, llmPrefix: string, llmSuffix: string): { engine: AgentReplayReport | null; llm: Array<AgentReplayReport & { pass: number }> } {
  const engine = readAgentReport(db, engineRunId);
  const ids = (db.prepare("SELECT id FROM runs WHERE status = 'done' AND id LIKE ? ORDER BY created_at").all(`${llmPrefix}%`) as Array<{ id: string }>).map((r) => r.id);
  const llm: Array<AgentReplayReport & { pass: number }> = [];
  for (const id of ids) {
    if (!id.startsWith(llmPrefix)) continue;
    const rest = id.slice(llmPrefix.length);
    // the model slug must not itself contain the week suffix pattern: require suffix(+repeat) at the very end
    const pass = llmSuffix ? passOf(rest, llmSuffix) : /-r(\d+)$/.exec(rest) ? Number(/-r(\d+)$/.exec(rest)![1]) : 0;
    if (pass === null) continue;
    if (llmSuffix === '' && /-w[AB](-r\d+)?$/.test(rest)) continue;
    const r = readAgentReport(db, id);
    if (r && r.decider === 'agent') llm.push({ ...r, pass });
  }
  llm.sort((a, b) => (a.model === b.model ? a.pass - b.pass : a.model < b.model ? -1 : 1));
  return { engine: engine && engine.decider === 'engine' ? engine : null, llm };
}

/** Cost text: unpriced OpenAI-compatible runs (e.g. NVIDIA build.nvidia.com trial credits) are labelled, not hidden. */
export function costLabel(r: Pick<AgentReplayReport, 'provider' | 'model'>, usd: number): string {
  if (usd === 0 && r.provider === 'openai-compatible') return /^nvidia\//.test(r.model) ? '$0 (NVIDIA trial credits)' : '$0 (unpriced: trial credits)';
  return `$${usd.toFixed(2)}`;
}

/**
 * Consistency of repeated passes of one configuration on one week: per pass excess vs hold, mean ± sd, and the flip
 * rate on sessions whose snapshot hash appears in every pass (the same session seen again: same pot, same market).
 */
export function passConsistency(db: DB, runs: ReadonlyArray<AgentReplayReport>): { n: number; meanUsd: number | null; sdUsd: number | null; common: number; flips: number; flipRate: number | null } {
  const ex = runs.map((r) => r.strategies[r.agentKey]?.excessVsHoldUsd).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const meanUsd = ex.length ? ex.reduce((a, b) => a + b, 0) / ex.length : null;
  const sdUsd = ex.length > 1 && meanUsd !== null ? Math.sqrt(ex.reduce((a, b) => a + (b - meanUsd) ** 2, 0) / (ex.length - 1)) : null;
  const maps = runs.map((r) => {
    const rows = db.prepare(`SELECT snapshot_hash AS h, chosen, action FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') = 'session'`).all(r.runId) as Array<{ h: string; chosen: string; action: string }>;
    return new Map(rows.map((x) => [x.h, x.action === 'EXECUTE' ? x.chosen : 'HOLD']));
  });
  let common = 0;
  let flips = 0;
  if (maps.length > 1) {
    for (const [h, d] of maps[0]!) {
      if (!maps.every((m) => m.has(h))) continue;
      common += 1;
      if (maps.some((m) => m.get(h) !== d)) flips += 1;
    }
  }
  return { n: runs.length, meanUsd, sdUsd, common, flips, flipRate: common ? flips / common : null };
}

const WEEK_BASELINES = ['hold', 'farmer_p2_w1', 'unmanaged_w5', 'static_p2_w1'];

function weekSection(db: DB): string[] {
  const weeks = [
    { label: `DEV_WEEK ${DEV_WEEK.startIso.slice(0, 10)} → ${DEV_WEEK.endIso.slice(0, 10)} (inside VALIDATE; development, prompt fixes allowed)`, engine: 'agent-engine-dev_week', prefix: 'agent-dev-dev_week-', suffix: '' },
    { label: `HOLDOUT-2 week A ${H2_WEEKS.A.startIso.slice(0, 10)} → ${H2_WEEKS.A.endIso.slice(0, 10)} (pre-registered; each configuration run once)`, engine: 'holdout2-engine-1.1-balanced-wA', prefix: 'holdout2-agent-', suffix: '-wA' },
    { label: `HOLDOUT-2 week B ${H2_WEEKS.B.startIso.slice(0, 10)} → ${H2_WEEKS.B.endIso.slice(0, 10)} (pre-registered; each configuration run once)`, engine: 'holdout2-engine-1.1-balanced-wB', prefix: 'holdout2-agent-', suffix: '-wB' },
  ];
  const out: string[] = [
    'Full-window LLM replays were cut for time (the replay process grows ≈ 0.15 GB per simulated day on this machine; research/17 budget). The LLM agent is run on single weeks instead: one development week inside VALIDATE and two HOLDOUT-2 weeks pre-registered on 2026-12-06 before any LLM run, each next to the engine-1.1 decider on the same week (same pot, data, triggers, ledger and costs). One week is ~1 independent observation: these tables show process and direction, not statistical significance.',
    '',
    'Protocol: the prompt was tuned on DEV_WEEK only and frozen (config/frozen-agent-params.json) before the first HOLDOUT-2 LLM run; HOLDOUT-2 weeks then get several passes of that same frozen configuration (owner decision 2026-12-06) to measure run-to-run consistency — no change between passes. The engine-only weekly runs predate the last refreezes, which changed only LLM settings (session token limits, prompt), not the engine. Development model: NVIDIA Nemotron 3.5 Super on build.nvidia.com trial credits (cost reported as $0).',
    '',
  ];
  for (const w of weeks) {
    const { engine, llm } = weekRuns(db, w.engine, w.prefix, w.suffix);
    out.push(`### ${w.label}`, '');
    if (!engine && llm.length === 0) {
      out.push('Not run yet.', '');
      continue;
    }
    const budgetPct = (engine ?? llm[0])?.riskBudget.worstWeekPctNav ?? RISK_BUDGETS.balanced.worstWeekPctNav;
    const rows: Row[] = [];
    const ref = engine ?? llm[0];
    const farmer = ref?.strategies.farmer_p2_w1;
    if (engine) rows.push({ ...agentRows(engine)[0]!, name: '**engine-1.1** (decider `engine`)' });
    for (const r of llm) {
      const m = r.strategies[r.agentKey];
      if (!m) continue;
      const p = r.process;
      rows.push(earnRow(`**LLM agent** \`${r.model}\`${r.pass ? ` pass ${r.pass + 1}` : llm.some((o) => o.model === r.model && o.pass > 0) ? ' pass 1' : ''}`, m, farmer, `${p.executedSessions} switches, ${p.ruleFires} rule fires; ${p.sessions} sessions, LLM ${costLabel(r, p.cost.usd)}`, r.worstWeek[r.agentKey] ?? null));
    }
    if (ref) {
      for (const b of WEEK_BASELINES) {
        const bm = ref.strategies[b];
        if (bm) rows.push(earnRow(NAMES[b] ?? b, bm, farmer, ref.baselines[b] ? `${ref.baselines[b].recenters} re-centres` : '–', ref.worstWeek[b] ?? null));
      }
    }
    out.push(...tableOf(rows, budgetPct), '');
    for (const model of [...new Set(llm.map((r) => r.model))]) {
      const passes = llm.filter((r) => r.model === model);
      if (passes.length < 2) continue;
      const c = passConsistency(db, passes);
      const eng = engine?.strategies[engine.agentKey]?.excessVsHoldUsd ?? null;
      out.push(
        `- Consistency of \`${model}\` over ${c.n} passes of the same frozen configuration: excess vs hold ${sgn(c.meanUsd)} ± ${f2(c.sdUsd)} (mean ± sd)${eng !== null ? `, engine-1.1 ${sgn(eng)}` : ''}; identical sessions (same snapshot in every pass) ${c.common}, decision flips ${c.flips}${c.flipRate !== null ? ` (${pc(c.flipRate, 0)})` : ''}. Passes diverge after the first differing executed decision (the pot differs), so later sessions are not comparable one to one.`,
      );
    }
    for (const r of [...(engine ? [engine] : []), ...llm]) out.push(...processLines(r));
    out.push('');
  }
  return out;
}

/** Saved DEV_WEEK reports of earlier prompt versions (data/replay/agent-dev-week-prompt-<version>.json). */
export const DEV_WEEK_PROMPT_DIR = resolve(ROOT, 'data', 'replay');

function promptIterationLines(db: DB, dir = DEV_WEEK_PROMPT_DIR): string[] {
  const rows: string[] = [];
  const add = (r: AgentReplayReport, note: string): void => {
    const m = r.strategies[r.agentKey];
    const p = r.process;
    rows.push(
      `| \`${(r.promptVersion ?? '–').slice(0, 8)}\` | ${r.model} | ${p.sessions} | ${JSON.stringify(p.ends)} | ${f2(p.requestsPerSession.mean)} | ${p.deviation.deviating} | ${p.executedSessions} | ${sgn(m?.excessVsHoldUsd)} | ${note} |`,
    );
  };
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => /^agent-dev-week-prompt-[0-9a-f]+\.json$/.test(f)).sort();
  } catch {
    files = [];
  }
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(resolve(dir, f), 'utf8')) as AgentReplayReport;
      if (r.kind === 'agent-replay-report') add(r, 'saved before the next prompt change');
    } catch {
      /* ignore unreadable files */
    }
  }
  const cur = (db.prepare("SELECT id FROM runs WHERE status = 'done' AND id LIKE 'agent-dev-dev_week-%' ORDER BY created_at").all() as Array<{ id: string }>).map((x) => readAgentReport(db, x.id)).filter((r): r is AgentReplayReport => r !== null && r.decider === 'agent');
  for (const r of cur) add(r, 'current (in §5)');
  if (rows.length === 0) return [];
  return [
    'Prompt iterations on DEV_WEEK (development window; HOLDOUT-2 weeks were run only after the prompt was frozen):',
    '',
    '| Prompt | Model | Sessions | Ends | Requests / session | Deviations from the engine | Executed | Excess vs hold $ | Note |',
    '|---|---|---|---|---|---|---|---|---|',
    '| `be4fe57f` | nvidia/nemotron-3.5-super-vl-120b-a12b | 12 (aborted) | {"HOLD_TRUNCATED":11,"HOLD":1} | 1 | – | 0 | – | 4,096-token request cap: the model reasons 2.5–4k tokens before its first call; limits raised to 16k / 40k |',
    ...rows,
    '',
  ];
}

function llmSection(db: DB, i: AgentResultsInput): string[] {
  const vEst = sessionEstimate(db, db.prepare('SELECT 1 FROM runs WHERE id = ?').get(AGENT_RESULT_RUNS.validate) ? AGENT_RESULT_RUNS.validate : null, windowDays(VALIDATE));
  const hEst = sessionEstimate(db, db.prepare('SELECT 1 FROM runs WHERE id = ?').get(AGENT_RESULT_RUNS.h2Engine) ? AGENT_RESULT_RUNS.h2Engine : null, windowDays(HOLDOUT2));
  const sample = 150;
  const rows = (n: number) => agentCostTable(n).map((r) => `| ${r.model} | ${n} | $${r.perSessionUsd.toFixed(4)} | $${r.totalUsd.toFixed(2)} |`);
  void i;
  const llmRuns = (db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'done' AND (id LIKE 'agent-dev-%' OR id LIKE 'holdout2-agent-%')").get() as { n: number }).n;
  return [
    llmRuns > 0
      ? `**Status:** ${llmRuns} completed LLM replay run(s); the one-week results are in §5. Every LLM command prints the estimated sessions and cost first, refuses without a configured provider and needs \`--yes\`. Budget: per replay day and per run on the LOOP clock (\`AgentRunBudget\`; defaults $5/replay day, $60/run; \`--daily-cap\`, \`--cap\`).`
      : '**Status: pending a key.** No LLM call was made. Every LLM command prints the estimated sessions and cost first, refuses without a configured provider (LLM_PROVIDER / key / base URL / model in `.env`, read through src/config/env.ts) and needs `--yes`. Budget: per replay day and per run on the LOOP clock (`AgentRunBudget`; defaults $5/replay day, $60/run; `--daily-cap`, `--cap`).',
    '',
    'Commands (in this order; one-week windows, at most one heavy process at a time, 4 GB RSS watchdog):',
    '',
    '```sh',
    '# 0. provider check: one fixture session against the configured provider (no market data, no chain)',
    'npx tsx scripts/llm-probe.ts --yes',
    '# 1. development week, cheap OpenAI-compatible model (prompt fixes allowed here only)',
    'npx tsx scripts/replay-agent.ts agent dev --window dev-week --yes',
    '# 2. the pre-registered HOLDOUT-2 weeks, once per model (Claude final)',
    'LLM_PROVIDER=anthropic npx tsx scripts/replay-agent.ts agent holdout2 agent --holdout2 --week A --model claude-sonnet-5-5 --yes',
    'LLM_PROVIDER=anthropic npx tsx scripts/replay-agent.ts agent holdout2 agent --holdout2 --week B --model claude-sonnet-5-5 --yes',
    '```',
    '',
    `Cut for time: full-window LLM replays (VALIDATE, HOLDOUT-2) and the repeat-noise runs (\`agent repeat\`); the harness supports them (\`agent dev --window validate\`, \`agent repeat --k 3 --sessions ${Math.round(sample / 3)}\`).`,
    '',
    `Session counts: VALIDATE ≈ ${vEst.sessions} (${vEst.basis}); HOLDOUT-2 ≈ ${hEst.sessions} (${hEst.basis}). Per-session cost model of research/13 §6 (static prefix ≈ 6.4k tokens cached 1 h, briefing 1.1k, 5 requests, tool round 500 tokens, decision 600 output tokens; Sonnet thinking between tools ≈ 150 tokens/request; warm cache, replays back to back). Dev-model prices: ${DEV_MODEL_DEFAULT.model} ${DEV_MODEL_DEFAULT.price.inputPerMTok} / ${DEV_MODEL_DEFAULT.price.outputPerMTok} / read ${DEV_MODEL_DEFAULT.price.cacheReadPerMTok} / write ${DEV_MODEL_DEFAULT.price.cacheWritePerMTok} USD per MTok (config/frozen-agent-params.json; override with LLM_PRICE_*).`,
    '',
    '| Model | Sessions | $/session (typical) | Total $ |',
    '|---|---|---|---|',
    ...rows(sample),
    ...rows(vEst.sessions),
    ...rows(hEst.sessions),
    '',
    'Heavy sessions (8 requests incl. a rejection) cost ≈ 1.8× typical; the per-run cap bounds a runaway. Dev-model decisions are process / cost evidence only, not evidence about Claude (research/13 §9). The headline metric for the LLM runs is the realized value of the agent\'s deviations from the engine choice (day 7, paired on the same path) with the repeat-noise floor.',
    '',
  ];
}

export function agentResultsMarkdown(i: AgentResultsInput): string {
  const db = i.db;
  const budget = RISK_BUDGETS.balanced.worstWeekPctNav;
  const L: string[] = [];
  L.push('# Agent mode — REPLAY results (engine earn-1.1.0)');
  L.push('');
  L.push('> **REPLAY**: simulated on historical Hedera mainnet data (SaucerSwap pools 9, 160, 2, 156) with the live agent loop in agent mode, no lookahead. Excess = NAV − value of the initial token amounts (hold). These are replay results, not profit, and not a forecast. Generated by `npx tsx scripts/replay-agent.ts agent results` from the runs in the DB; do not edit by hand.');
  L.push('');
  if (i.generatedAt) L.push(`Generated ${i.generatedAt}.`, '');

  L.push('## 1. Windows and data', '');
  L.push('| Window | Span (UTC) | Days | Data floor | Use |', '|---|---|---|---|---|');
  L.push(`| TUNE (DEV) | ${TUNE.startIso.slice(0, 10)} → ${TUNE.endIso.slice(0, 10)} | ${windowDays(TUNE)} | ${iso(DEV_MIN_DATA_TS).slice(0, 10)} | engine-1.1 policy, LLM development |`);
  L.push(`| VALIDATE (DEV) | ${VALIDATE.startIso.slice(0, 10)} → ${day(VALIDATE.end)} | ${windowDays(VALIDATE).toFixed(2)} | ${iso(DEV_MIN_DATA_TS).slice(0, 10)} | engine-1.1 policy, LLM development samples |`);
  L.push(`| HOLDOUT-1 | ${HOLDOUT.startIso.slice(0, 10)} → ${HOLDOUT.endIso.slice(0, 10)} | ${windowDays(HOLDOUT)} | ${iso(HOLDOUT_MIN_DATA_TS).slice(0, 10)} | spent on earn-1.0.0 (REPLAY_RESULTS.md); not used here |`);
  L.push(`| **HOLDOUT-2** | ${HOLDOUT2.startIso.slice(0, 10)} → ${HOLDOUT2.endIso.slice(0, 10)} | ${windowDays(HOLDOUT2)} | ${iso(HOLDOUT2_MIN_DATA_TS).slice(0, 10)} | untouched before this document; each frozen configuration run once |`);
  L.push('');
  L.push(...coverageSection(db));

  L.push('## 2. κ_fee calibration (pool 9)', '');
  L.push(...kappaSection(i.kappaFile ?? KAPPA_FEE_JSON));

  L.push('## 3. engine-1.1 policy on DEV (decider `engine`, appetite balanced: worst week 3% of NAV)', '');
  L.push('Decider `engine`: at each trigger (SWITCH, near-tie, out of range, large move, mandate drift, epoch change, rule events, 6-hour heartbeat) the earn-1.1.0 engine policy chooses from its menu (HOLD, RESERVE, pool-2 re-centre bands, V1 156, pool-9 bands) the max 7-day simulated mean among variants inside the weekly risk budget, if it beats HOLD by max($0.5, 2 paired se); standing rules re-centre / exit on the 5-minute grid between sessions. No LLM. Same $2,000 D1 pot and ledger as the baselines; costs included.', '');
  for (const [w, id] of [['TUNE', AGENT_RESULT_RUNS.tune], ['VALIDATE', AGENT_RESULT_RUNS.validate]] as const) {
    const rep = readAgentReport(db, id);
    L.push(`### ${w}`, '');
    if (!rep) {
      L.push(`Not run yet (\`npx tsx scripts/replay-agent.ts agent engine --window ${w.toLowerCase()}\`).`, '');
      continue;
    }
    L.push(`${day(rep.windowStart)} → ${day(rep.windowEnd)} (${rep.windowDays.toFixed(2)} d), κ_fee ${JSON.stringify(rep.kappaFee)}.`, '');
    L.push(...tableOf(agentRows(rep), rep.riskBudget.worstWeekPctNav));
    L.push('');
    L.push(...processLines(rep));
    L.push('');
  }

  L.push('## 4. HOLDOUT-2 (frozen configurations, each run once)', '');
  const h2 = readAgentReport(db, AGENT_RESULT_RUNS.h2Engine);
  const base = readReport(db, AGENT_RESULT_RUNS.h2Base);
  const e10 = readEarnReport(db, AGENT_RESULT_RUNS.h2Earn10);
  if (!h2 && !base && !e10) L.push('Not run yet (`agent holdout2 engine`, `holdout2 base`, `holdout2 earn10` with `--holdout2`).', '');
  else {
    L.push(`${HOLDOUT2.startIso.slice(0, 10)} → ${HOLDOUT2.endIso.slice(0, 10)} (${windowDays(HOLDOUT2)} d), data floor ${iso(HOLDOUT2_MIN_DATA_TS).slice(0, 10)}. engine-1.1 = config/frozen-agent-params.json; base agent = config/frozen-params.json (pool 9 only); earn-1.0.0 = config/frozen-earn-params.json (24 h evaluatePortfolio). All engine only (no LLM).`, '');
    const rows: Row[] = [];
    const farmer = (h2?.strategies.farmer_p2_w1 ?? e10?.strategies.farmer_p2_w1) as EarnStrategyMetrics | undefined;
    if (h2) rows.push(...agentRows(h2).slice(0, 1));
    if (e10) {
      const m = e10.strategies[e10.agentKey] as EarnStrategyMetrics | undefined;
      if (m) rows.push(earnRow('earn-1.0.0 (frozen)', m, farmer, `${m.switches} switches`, worstWeekFromMarks(db, e10.runId, e10.windowStart, e10.windowEnd, budget)));
    }
    if (base) {
      const m = base.strategies[base.agentKey] as StrategyMetrics | undefined;
      if (m) {
        rows.push({
          name: 'base agent (frozen, pool 9)',
          vsHold: m.excessVsHoldUsd,
          vsUnm: m.excessVsUnmanagedUsd,
          vsFarmer: farmer ? m.excessVsHoldUsd - farmer.excessVsHoldUsd : null,
          fees: m.feesUsd,
          inc: null,
          staking: null,
          costs: m.costsUsd,
          price: null,
          moves: `${m.switches} switches`,
          worst: worstWeekFromMarks(db, base.runId, base.windowStart, base.windowEnd, budget),
        });
      }
    }
    if (h2) rows.push(...agentRows(h2).slice(1));
    else if (e10) {
      for (const b of BASELINE_ORDER) {
        const bm = e10.strategies[b] as EarnStrategyMetrics | undefined;
        if (bm) rows.push(earnRow(NAMES[b] ?? b, bm, farmer, '–', worstWeekFromMarks(db, `agent-baseline-holdout2-${b}`, HOLDOUT2.start, HOLDOUT2.end, budget)));
      }
    }
    L.push(...tableOf(rows, budget));
    L.push('');
    const rt = [h2 ? `engine-1.1 ${dur(h2.runtimeSec)}` : null, base ? `base ${dur(base.runtimeSec)}` : null, e10 ? `earn-1.0.0 ${dur(e10.runtimeSec)}` : null].filter(Boolean).join(', ');
    L.push(`Runs: ${[h2?.runId, e10?.runId, base?.runId].filter(Boolean).map((x) => `\`${x}\``).join(', ')}; runtimes ${rt}. The base agent holds pool 9 only (no incentives, no staking: its hold benchmark is the same initial tokens).`, '');
    if (h2) {
      L.push(...processLines(h2));
      L.push('');
    }
  }

  L.push('## 5. One-week windows: engine-1.1 vs the LLM agent on the same week', '');
  L.push(...weekSection(db));
  L.push(...promptIterationLines(db));

  L.push('## 6. LLM agent (decider `agent`): commands and cost', '');
  L.push(...llmSection(db, i));

  L.push('## 7. Notes and limits', '');
  L.push('- REPLAY on one historical path per window; ≈ 8 independent weeks on DEV and ≈ 13 on HOLDOUT-2. Differences of a few dollars over a window are within week-to-week noise.');
  L.push('- Pool-2 incentives (LARI) dominate earnings and depend on epoch weights known only at epoch start; the rate in force is assumed to persist over a decision horizon.');
  L.push('- Rule fires and session switches that need the owner co-sign (above the autonomy cap) are assumed granted at once in replay and counted.');
  L.push('- Worst realized week = worst rolling 7-day Δ(NAV − hold) on the hourly grid as % of NAV at the week start; the budget (3%) is a simulated 7-day CVaR-type limit, so an occasional realized breach in a jump week is expected (research/16 §6.3).');
  L.push('- HOLDOUT-2 precedes the development data (a backward holdout) and has no measured staking history (constant fallback).');
  L.push('');
  return L.join('\n');
}

export function writeAgentResultsMd(i: AgentResultsInput, file = AGENT_RESULTS_MD): string {
  const md = agentResultsMarkdown(i);
  writeFileSync(file, md);
  return md;
}
