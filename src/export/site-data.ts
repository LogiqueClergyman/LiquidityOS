/**
 * Site data export: the DB's replay reports, NAV marks, sessions, grades, live runs and HCS receipts → the JSON files
 * the web app (app/) renders at view time (contract: src/export/contract.ts). Pure reads; no decision is re-run.
 * Model text is translated from the anonymized aliases (POOL_n / TOKEN_x) back to real names for display only.
 */
import { MODEL_PRICES } from '../agent/llm/pricing.ts';
import type { DB } from '../store/db.ts';
import { readAgentReport, type AgentReplayReport } from '../replay/run-agent.ts';
import { DEV_WEEK, H2_WEEKS, HOLDOUT2, type NamedWindow } from '../replay/windows.ts';
import {
  SITE_DATA_VERSION,
  type LiveEvidence,
  type ModelInfo,
  type RequestStats,
  type RunDetail,
  type RunSummary,
  type SessionPoint,
  type SiteIndex,
  type StrategyResult,
  type WindowInfo,
} from './contract.ts';

// ───────────────────────────── display helpers ─────────────────────────────

const ALIASES: ReadonlyArray<[RegExp, string]> = [
  [/POOL_1/g, 'USDC/HBAR V2'],
  [/POOL_2/g, 'USDC/HBAR V1'],
  [/POOL_3/g, 'SAUCE/HBAR V2'],
  [/POOL_4/g, 'SAUCE/HBAR V1'],
  [/TOKEN_A|tokA/g, 'HBAR'],
  [/TOKEN_B|tokB/g, 'USDC'],
  [/TOKEN_C|tokC/g, 'SAUCE'],
];

/** Model text → display text: real names, citation tags removed, one line. */
export function displayText(s: string, max = 240): string {
  let t = s;
  for (const [re, v] of ALIASES) t = t.replace(re, v);
  t = t.replace(/\s*\((?:B|t\d+)(?:[;,]\s*(?:B|t\d+))*\)/g, '').replace(/\b(?:B|t\d+):\s*/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export const POOL_NAME: Readonly<Record<string, string>> = { 'v2:9': 'USDC/HBAR V2', 'v1:160': 'USDC/HBAR V1', 'v2:2': 'SAUCE/HBAR V2', 'v1:156': 'SAUCE/HBAR V1' };

/** Spec label (v2:2/W0.6/F10/R~U50) → short human label. */
export function displayLabel(label: string): string {
  if (label === 'HOLD') return 'hold';
  if (label === 'RESERVE') return 'exit to idle';
  return label
    .split('+')
    .map((leg) => {
      const m = /^(v[12]:\d+)(?:\/W([\d.]+))?\/F([\d.]+)/.exec(leg);
      if (!m) return leg;
      return `${POOL_NAME[m[1]!] ?? m[1]} ${m[2] ? `±${m[2]}% ` : ''}${m[3]}%${leg.slice(m[0].length)}`;
    })
    .join(' + ')
    .replace(/^RESERVE/, 'exit to idle')
    .replace(/~U([\d.]+)/, ' + idle rebalanced to $1% USD')
    .replace(/\/R(@[^ +]*)?/, ' + re-centre rule')
    .replace(/\/S(@[^ +]*)?/, ' (static)');
}

const MODEL_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/^engine-/, 'Engine only (no LLM)'],
  [/nemotron-3\.5-super/i, 'Nemotron 3.5 Super (NVIDIA)'],
  [/gemini-4-hydrogen/i, 'Gemini 4 Hydrogen'],
  [/gemini-4-neon/i, 'Gemini 4 Neon'],
  [/gemini-4-carbon/i, 'Gemini 4 Carbon'],
  [/claude-opus-5-5/i, 'Claude Opus 5.5'],
  [/claude-sonnet-5-5/i, 'Claude Sonnet 5.5'],
  [/claude-haiku-5-5/i, 'Claude Haiku 5.5'],
  [/claude-opus/i, 'Claude Opus'],
  [/claude-sonnet/i, 'Claude Sonnet'],
  [/claude-haiku/i, 'Claude Haiku'],
];

export function modelLabel(id: string): string {
  for (const [re, l] of MODEL_LABELS) if (re.test(id)) return l;
  return id;
}

const STRATEGY_LABELS: Readonly<Record<string, string>> = {
  agent: 'Agent',
  hold: 'Hold (initial tokens)',
  pot_untouched: 'Pot untouched',
  unmanaged_w5: 'Unmanaged wide LP (USDC/HBAR ±5%)',
  idle_staked: 'Idle, HBAR staked',
  static_p2_w1: 'Static SAUCE/HBAR V2 ±1% (25%)',
  static_p2_w2: 'Static SAUCE/HBAR V2 ±2% (25%)',
  farmer_p2_w1: 'Naive farmer (SAUCE/HBAR V2 ±1%, re-centring)',
  static_v156: 'Static SAUCE/HBAR V1 farm (25%)',
};

const r2 = (x: number | null | undefined): number | null => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const n2 = (x: number | null | undefined): number => r2(x) ?? 0;
const sumVals = (o: Record<string, number> | null | undefined): number => Object.values(o ?? {}).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);

// ───────────────────────────── windows / models ─────────────────────────────

const WINDOW_DEFS: ReadonlyArray<{ w: NamedWindow; title: string; heldOut: boolean; description: string }> = [
  { w: H2_WEEKS.A, title: 'Held-out week A', heldOut: true, description: 'Pre-registered HOLDOUT-2 week (2026-04-05 → 04-12); prompt and parameters frozen before any LLM saw it.' },
  { w: H2_WEEKS.B, title: 'Held-out week B', heldOut: true, description: 'Pre-registered HOLDOUT-2 week (2026-05-10 → 05-17); prompt and parameters frozen before any LLM saw it.' },
  { w: HOLDOUT2, title: 'HOLDOUT-2 (13 weeks, continuous)', heldOut: true, description: 'The whole second held-out window (2026-03-08 → 06-05), one continuous run with the frozen configuration.' },
  { w: DEV_WEEK, title: 'Development week', heldOut: false, description: 'A validation week used while developing the prompt (in-sample for the LLM).' },
];

export function windowInfos(): WindowInfo[] {
  return WINDOW_DEFS.map((d) => ({ key: d.w.name, title: d.title, start: d.w.start, end: d.w.end, heldOut: d.heldOut, description: d.description }));
}

// ───────────────────────────── sessions ─────────────────────────────

interface SessionDj {
  kind?: string;
  sessionId?: string;
  trigger?: string[];
  engineChoice?: string | null;
  outcome?: { end?: string; requests?: number; toolCalls?: number; decision?: { decision?: 'HOLD' | 'PROPOSE'; justification?: string } };
  execution?: { executed?: boolean; blockedBy?: string | null } | null;
  action?: string;
  executed?: boolean;
  engine?: { chosen?: string; decision?: string; why?: string } | null;
}

export function sessionsOf(db: DB, runId: string): { sessions: SessionPoint[]; fires: RunDetail['fires'] } {
  const rows = db.prepare('SELECT id, ts, chosen, decision_json FROM cycles WHERE run_id = ? ORDER BY ts, seq').all(runId) as Array<{ id: string; ts: number; chosen: string | null; decision_json: string }>;
  const grades = new Map<string, number>();
  for (const g of db.prepare('SELECT cycle_id, chosen_realized_usd AS c, hold_realized_usd AS h FROM grades WHERE run_id = ?').all(runId) as Array<{ cycle_id: string; c: number; h: number }>) grades.set(g.cycle_id, g.c - g.h);
  const rejectedOf = db.prepare(`SELECT COUNT(*) AS n FROM session_steps WHERE session_id = ? AND kind = 'validation' AND content_json LIKE '%"accepted":false%'`);
  const sessions: SessionPoint[] = [];
  const fires: RunDetail['fires'] = [];
  for (const r of rows) {
    let d: SessionDj;
    try {
      d = JSON.parse(r.decision_json) as SessionDj;
    } catch {
      continue;
    }
    if (d.kind === 'rule-fire') {
      fires.push({ t: r.ts, action: String(d.action ?? 'fire'), executed: d.executed === true });
      continue;
    }
    if (d.kind !== 'session' || !d.outcome) continue;
    const decision = d.outcome.decision?.decision === 'PROPOSE' ? 'PROPOSE' : 'HOLD';
    const chosenRaw = decision === 'HOLD' ? 'HOLD' : (r.chosen ?? '?');
    const engineRaw = d.engineChoice ?? null;
    let rejected = 0;
    try {
      rejected = d.sessionId ? (rejectedOf.get(d.sessionId) as { n: number }).n : 0;
    } catch {
      rejected = 0;
    }
    const toolCalls = d.outcome.toolCalls ?? 0;
    sessions.push({
      t: r.ts,
      trigger: d.trigger ?? [],
      decision,
      executed: d.execution?.executed === true,
      end: d.outcome.end ?? '?',
      chosen: displayLabel(chosenRaw),
      engine: engineRaw === null ? null : displayLabel(engineRaw),
      deviated: engineRaw !== null && chosenRaw !== engineRaw,
      why: displayText(d.outcome.decision?.justification ?? ''),
      tools: Math.max(0, toolCalls - 1 - rejected),
      requests: d.outcome.requests ?? 0,
      rejected,
      blockedBy: d.execution?.blockedBy ?? null,
      gradeD1Usd: r2(grades.get(`${r.id}:d1`)),
      gradeD7Usd: r2(grades.get(`${r.id}:d7`)),
    });
  }
  return { sessions, fires };
}

// ───────────────────────────── replay runs ─────────────────────────────

interface MarkRow {
  ts: number;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number | null;
}

function seriesOf(db: DB, runId: string): RunDetail['series'] {
  const rows = db.prepare('SELECT ts, nav_usd, hold_nav_usd, unmanaged_nav_usd FROM book_marks WHERE run_id = ? ORDER BY ts').all(runId) as MarkRow[];
  return {
    t: rows.map((r) => r.ts),
    nav: rows.map((r) => n2(r.nav_usd)),
    hold: rows.map((r) => n2(r.hold_nav_usd)),
    unmanaged: rows.map((r) => r2(r.unmanaged_nav_usd)),
  };
}

function requestStatsOf(rep: AgentReplayReport): RequestStats | null {
  const rs = rep.requestStats as (RequestStats & { byCause?: Record<string, number>; waitMs?: number; tierFallbacks?: number }) | null | undefined;
  if (!rs) return null;
  return {
    requests: rs.requests,
    failedAttempts: rs.failedAttempts,
    retries: rs.retries,
    unrecovered: rs.unrecovered,
    ...(rs.byCause ? { byCause: rs.byCause } : {}),
    ...(rs.waitMs !== undefined ? { waitMs: rs.waitMs } : {}),
    ...(rs.tierFallbacks !== undefined ? { tierFallbacks: rs.tierFallbacks } : {}),
  } as RequestStats;
}

/** Strategy key in the exported files: the run's own strategy is 'agent'; baselines keep their names. */
const keyOf = (rep: AgentReplayReport, k: string): string => (k === rep.agentKey ? 'agent' : k);

export function runSummaryOf(db: DB, rep: AgentReplayReport, status: RunSummary['status'] = 'done'): RunSummary {
  const m = rep.strategies[rep.agentKey];
  const f = rep.strategies.farmer_p2_w1;
  const ww = rep.worstWeek[rep.agentKey]?.worstPctNav;
  const nav = db.prepare('SELECT MIN(ts) AS t0, MAX(ts) AS t1 FROM book_marks WHERE run_id = ?').get(rep.runId) as { t0: number | null; t1: number | null };
  const navAt = (t: number | null): number | null => (t === null ? null : ((db.prepare('SELECT nav_usd FROM book_marks WHERE run_id = ? AND ts = ?').get(rep.runId, t) as { nav_usd: number } | undefined)?.nav_usd ?? null));
  const p = rep.process;
  return {
    runId: rep.runId,
    kind: 'replay',
    decider: rep.decider === 'agent' ? 'agent' : 'engine',
    model: rep.model,
    provider: rep.provider,
    window: rep.window,
    start: rep.windowStart,
    end: rep.windowEnd,
    days: r2(rep.windowDays) ?? 0,
    pass: rep.repeat ?? 0,
    status,
    promptVersion: rep.promptVersion ? rep.promptVersion.slice(0, 8) : null,
    appetite: rep.appetite,
    riskBudgetPct: rep.riskBudget.worstWeekPctNav,
    navStartUsd: n2(navAt(nav.t0) ?? 2000),
    navEndUsd: n2(navAt(nav.t1) ?? 2000),
    excessVsHoldUsd: n2(m?.excessVsHoldUsd),
    excessVsUnmanagedUsd: r2(m?.excessVsUnmanagedUsd ?? null),
    vsFarmerUsd: m && f ? r2(m.excessVsHoldUsd - f.excessVsHoldUsd) : null,
    worstWeekPct: ww === null || ww === undefined ? null : r2(-ww),
    attribution: { feesUsd: n2(m?.attribution.feesUsd), incentivesUsd: n2(m?.attribution.incentivesUsd), stakingUsd: n2(m?.attribution.stakingUsd), costsUsd: n2(m?.attribution.costsUsd) },
    sessions: p.sessions,
    executed: p.executedSessions,
    ruleFires: p.ruleFires,
    deviating: p.deviation.deviating,
    agreeing: p.deviation.agreeing,
    rejections: sumVals(p.validationRejectionsByCode),
    forcedHolds: sumVals(p.forcedHoldReasons),
    llmCostUsd: Math.round((p.cost.usd ?? 0) * 10_000) / 10_000,
    tokens: { input: p.cost.inputTokens ?? 0, output: p.cost.outputTokens ?? 0, cacheRead: p.cost.cacheReadTokens ?? 0 },
    requestStats: requestStatsOf(rep),
    runtimeSec: r2(rep.runtimeSec),
    file: `runs/${rep.runId}.json`,
  };
}

export function runDetailOf(db: DB, rep: AgentReplayReport, summary: RunSummary): RunDetail {
  const strategies: StrategyResult[] = Object.entries(rep.strategies).map(([k, s]) => ({
    key: keyOf(rep, k),
    label: k === rep.agentKey ? (rep.decider === 'engine' ? 'Engine only (no LLM)' : `Agent · ${modelLabel(rep.model)}`) : (STRATEGY_LABELS[k] ?? k),
    description: rep.strategyDescriptions[k] ?? '',
    excessVsHoldUsd: n2(s.excessVsHoldUsd),
    worstWeekPct: rep.worstWeek[k]?.worstPctNav === null || rep.worstWeek[k]?.worstPctNav === undefined ? null : r2(-(rep.worstWeek[k]!.worstPctNav as number)),
    feesUsd: n2(s.attribution.feesUsd),
    incentivesUsd: n2(s.attribution.incentivesUsd),
    stakingUsd: n2(s.attribution.stakingUsd),
    costsUsd: n2(s.attribution.costsUsd),
  }));
  const days = rep.daily.dayStarts;
  const byStrategy: Record<string, number[]> = {};
  for (const [k, inc] of Object.entries(rep.daily.byStrategy)) {
    let acc = 0;
    byStrategy[keyOf(rep, k)] = days.map((_, i) => n2((acc += inc[i] ?? 0)));
  }
  const tEnd = days.map((d, i) => (i + 1 < days.length ? (days[i + 1] as number) : Math.max(rep.windowEnd, d + 86_400)));
  const { sessions, fires } = sessionsOf(db, rep.runId);
  return {
    version: SITE_DATA_VERSION,
    summary,
    series: seriesOf(db, rep.runId),
    strategies,
    dailyCumulative: { t: tEnd, byStrategy },
    sessions,
    fires,
    switches: (rep.switchLog ?? []).map((s) => ({ t: s.ts, kind: s.kind, chosen: displayLabel(s.chosen), notionalUsd: r2(s.notionalUsd) })),
    poolShare: Object.fromEntries(Object.entries(rep.poolValueShare ?? {}).map(([k, v]) => [POOL_NAME[k] ?? k, Math.round((v ?? 0) * 1000) / 1000])),
    notes: rep.notes ?? [],
  };
}

// ───────────────────────────── live runs ─────────────────────────────

function liveRun(db: DB, runId: string): { summary: RunSummary; detail: RunDetail } | null {
  const run = db.prepare('SELECT id, status, params_json FROM runs WHERE id = ?').get(runId) as { id: string; status: RunSummary['status']; params_json: string } | undefined;
  if (!run) return null;
  const series = seriesOf(db, runId);
  if (series.t.length < 2) return null;
  let model = '?';
  let provider = '?';
  try {
    const p = JSON.parse(run.params_json) as { agent?: { provider?: { name?: string; model?: string } | null }; earning?: { decider?: string } };
    model = p.agent?.provider?.model ?? (p.earning?.decider === 'engine' ? 'engine-earn-1.1.0' : '?');
    provider = p.agent?.provider?.name ?? '?';
  } catch {
    /* keep '?' */
  }
  const { sessions, fires } = sessionsOf(db, runId);
  const i1 = series.t.length - 1;
  const summary: RunSummary = {
    runId,
    kind: 'live',
    decider: 'agent',
    model,
    provider,
    window: 'live',
    start: series.t[0] as number,
    end: series.t[i1] as number,
    days: r2(((series.t[i1] as number) - (series.t[0] as number)) / 86_400) ?? 0,
    pass: 0,
    status: run.status,
    promptVersion: null,
    appetite: 'balanced',
    riskBudgetPct: 3,
    navStartUsd: series.nav[0] as number,
    navEndUsd: series.nav[i1] as number,
    excessVsHoldUsd: n2((series.nav[i1] as number) - (series.hold[i1] as number)),
    excessVsUnmanagedUsd: series.unmanaged[i1] === null ? null : n2((series.nav[i1] as number) - (series.unmanaged[i1] as number)),
    vsFarmerUsd: null,
    worstWeekPct: null,
    attribution: { feesUsd: 0, incentivesUsd: 0, stakingUsd: 0, costsUsd: 0 },
    sessions: sessions.length,
    executed: sessions.filter((s) => s.executed).length,
    ruleFires: fires.length,
    deviating: sessions.filter((s) => s.deviated).length,
    agreeing: sessions.filter((s) => !s.deviated).length,
    rejections: sessions.reduce((a, s) => a + s.rejected, 0),
    forcedHolds: sessions.filter((s) => s.end.startsWith('HOLD_')).length,
    llmCostUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0 },
    requestStats: null,
    runtimeSec: null,
    file: `runs/${runId}.json`,
  };
  return {
    summary,
    detail: { version: SITE_DATA_VERSION, summary, series, strategies: [], dailyCumulative: { t: [], byStrategy: {} }, sessions, fires, switches: [], poolShare: {}, notes: ['TESTNET: the live agent on current mainnet data; each executed decision mirrored as Hedera testnet transactions with an HCS receipt.'] },
  };
}

function liveEvidence(db: DB, verified: Record<number, string>): LiveEvidence {
  const rows = db.prepare('SELECT sequence, decision_id, topic_id, tx_id, json FROM receipts WHERE sequence IS NOT NULL ORDER BY sequence DESC LIMIT 60').all() as Array<{ sequence: number; decision_id: string | null; topic_id: string | null; tx_id: string | null; json: string }>;
  const receipts: LiveEvidence['receipts'] = [];
  for (const r of rows) {
    let j: { ts?: number; decision?: string; txIds?: string[]; session?: string | null; model?: string; policy?: string; bookNavUsd?: number } = {};
    try {
      j = JSON.parse(r.json) as typeof j;
    } catch {
      /* keep empty */
    }
    const runId = (r.decision_id ?? '').replace(/:\d+$/, '');
    const dec = String(j.decision ?? '?').split(':')[0] ?? '?';
    const exec = Array.isArray(j.txIds) && j.txIds.length > 0;
    receipts.push({
      seq: r.sequence,
      runId,
      ts: j.ts ?? 0,
      label: `${dec}${exec ? ' (executed on testnet)' : ''}${j.policy ? ` · ${j.policy}` : ''}${j.bookNavUsd ? ` · NAV $${j.bookNavUsd.toFixed(2)}` : ''}`,
      verified: verified[r.sequence] ?? null,
      txIds: [...(r.tx_id ? [r.tx_id] : []), ...(Array.isArray(j.txIds) ? j.txIds : [])],
    });
  }
  return { network: 'testnet', hotAccount: '0.0.11735398', treasuryAccount: '0.0.11735399', hcsTopic: '0.0.11735401', receipts, explorerBase: 'https://hashscan.io/testnet' };
}

// ───────────────────────────── the whole site ─────────────────────────────

export interface SiteData {
  index: SiteIndex;
  details: RunDetail[];
}

export interface BuildSiteOptions {
  gitCommit?: string | null;
  /** HCS sequence → 'passed/total' from `verify` (e.g. {26: '27/27'}). */
  verified?: Record<number, string>;
  now?: () => Date;
}

export function buildSiteData(db: DB, o: BuildSiteOptions = {}): SiteData {
  const windows = windowInfos();
  const keys = new Set(windows.map((w) => w.key));
  const rows = db.prepare(`SELECT id, status FROM runs WHERE mode IN ('replay-test', 'replay-tune') AND report_json IS NOT NULL ORDER BY created_at`).all() as Array<{ id: string; status: RunSummary['status'] }>;
  const runs: RunSummary[] = [];
  const details: RunDetail[] = [];
  for (const r of rows) {
    if (r.status !== 'done') continue;
    const rep = readAgentReport(db, r.id);
    if (!rep || !keys.has(rep.window) || !rep.strategies[rep.agentKey]) continue;
    const s = runSummaryOf(db, rep, r.status);
    runs.push(s);
    details.push(runDetailOf(db, rep, s));
  }
  const lives = db.prepare(`SELECT id FROM runs WHERE mode = 'live' AND id LIKE 'live-agent-%' ORDER BY created_at DESC`).all() as Array<{ id: string }>;
  for (const l of lives) {
    const lr = liveRun(db, l.id);
    if (!lr) continue;
    runs.push(lr.summary);
    details.push(lr.detail);
  }
  const models = new Map<string, ModelInfo>();
  for (const s of runs) {
    if (models.has(s.model)) continue;
    const costs = runs.filter((x) => x.model === s.model && x.kind === 'replay').map((x) => x.llmCostUsd);
    const free = s.decider === 'engine' ? '$0 (no LLM)' : /nvidia/i.test(s.model) && costs.every((c) => c === 0) ? '$0 (NVIDIA trial credits)' : null;
    models.set(s.model, {
      id: s.model,
      label: modelLabel(s.model),
      provider: s.decider === 'engine' ? 'liquidityos' : /gemini/i.test(s.model) ? 'google' : /nvidia/i.test(s.model) ? 'nvidia' : /claude/i.test(s.model) ? 'anthropic' : s.provider,
      decider: s.decider,
      priceInPerMTok: /gemini-4-hydrogen/.test(s.model) ? 1.5 : (MODEL_PRICES[s.model]?.inputPerMTok ?? null),
      priceOutPerMTok: /gemini-4-hydrogen/.test(s.model) ? 7.5 : (MODEL_PRICES[s.model]?.outputPerMTok ?? null),
      costNote: free,
    });
  }
  const index: SiteIndex = {
    version: SITE_DATA_VERSION,
    generatedAt: (o.now ?? (() => new Date()))().toISOString(),
    gitCommit: o.gitCommit ?? null,
    title: 'LiquidityOS — an autonomous LLM liquidity agent on Hedera',
    disclaimer:
      'REPLAY numbers are simulated on historical Hedera mainnet data with the live agent loop and no lookahead; TESTNET numbers are real Hedera testnet transactions mirroring a $2,000 paper pot. None of these numbers are profit or a forecast.',
    windows,
    models: [...models.values()],
    runs,
    live: liveEvidence(db, o.verified ?? {}),
  };
  return { index, details };
}
