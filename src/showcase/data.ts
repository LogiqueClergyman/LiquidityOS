/**
 * Showcase data: the replayed weeks (LLM agent passes, engine-only decider, baselines) and their decisions, read from
 * the runs in the DB. REPLAY values, never profit. Model text is translated from the anonymized aliases back to the
 * real pool / token names for display only.
 */
import type { DB } from '../store/db.ts';
import { readAgentReport, type AgentReplayReport } from '../replay/run-agent.ts';
import { DEV_WEEK, H2_WEEKS, type NamedWindow } from '../replay/windows.ts';

export interface ShowSession {
  t: number;
  trigger: string[];
  decision: 'HOLD' | 'PROPOSE';
  executed: boolean;
  end: string;
  why: string;
  tools: number;
  requests: number;
  chosen: string;
  engine: string | null;
  deviated: boolean;
  rejected: number;
  blockedBy: string | null;
}

export interface ShowFire {
  t: number;
  action: string;
  executed: boolean;
}

export interface ShowRun {
  runId: string;
  decider: 'agent' | 'engine';
  model: string;
  pass: number;
  /** [t, excess vs hold USD] */
  series: Array<[number, number]>;
  unmanaged: Array<[number, number]>;
  finalUsd: number;
  worstPct: number | null;
  /** NAV at the first mark (the pot at the week start). */
  navStart: number;
  sessions: ShowSession[];
  fires: ShowFire[];
  costUsd: number;
  provider: string;
}

export interface ShowWeek {
  key: 'dev' | 'h2a' | 'h2b';
  title: string;
  heldOut: boolean;
  start: number;
  end: number;
  budgetPct: number;
  passes: ShowRun[];
  engine: ShowRun | null;
  /** cumulative excess vs hold from the report's daily increments: [t, USD] */
  farmer: Array<[number, number]>;
  unmanagedDaily: Array<[number, number]>;
  farmerFinal: number | null;
  unmanagedFinal: number | null;
  farmerWorstPct: number | null;
  unmanagedWorstPct: number | null;
}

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
export function displayText(s: string, max = 120): string {
  let t = s;
  for (const [re, v] of ALIASES) t = t.replace(re, v);
  t = t.replace(/\s*\((?:B|t\d+)(?:[;,]\s*(?:B|t\d+))*\)/g, '').replace(/\b(?:B|t\d+):\s*/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const POOL_NAME: Record<string, string> = { 'v2:9': 'USDC/HBAR V2', 'v1:160': 'USDC/HBAR V1', 'v2:2': 'SAUCE/HBAR V2', 'v1:156': 'SAUCE/HBAR V1' };

/** Spec label (v2:2/W0.6/F10/R) → short human label. */
export function displayLabel(label: string): string {
  if (label === 'HOLD' || label === 'RESERVE') return label === 'HOLD' ? 'hold' : 'exit to idle';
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
    .replace(/\/R(@.*)?$/, ' + re-centre rule')
    .replace(/\/S(@.*)?$/, ' (static)');
}

interface MarkRow {
  ts: number;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number | null;
}

/** Largest peak-to-trough drop of an excess-vs-hold curve, in % of navStart (≥ 0). */
export function maxDropPct(series: ReadonlyArray<readonly [number, number]>, navStart: number): number | null {
  if (series.length < 2 || !(navStart > 0)) return null;
  let peak = series[0]![1];
  let dd = 0;
  for (const [, v] of series) {
    peak = Math.max(peak, v);
    dd = Math.max(dd, peak - v);
  }
  return (100 * dd) / navStart;
}

function runSeries(db: DB, runId: string): { series: Array<[number, number]>; unmanaged: Array<[number, number]>; navStart: number } {
  const rows = db.prepare('SELECT ts, nav_usd, hold_nav_usd, unmanaged_nav_usd FROM book_marks WHERE run_id = ? ORDER BY ts').all(runId) as MarkRow[];
  const series: Array<[number, number]> = [];
  const unmanaged: Array<[number, number]> = [];
  for (const r of rows) {
    series.push([r.ts, r.nav_usd - r.hold_nav_usd]);
    if (r.unmanaged_nav_usd !== null && r.unmanaged_nav_usd !== undefined) unmanaged.push([r.ts, r.unmanaged_nav_usd - r.hold_nav_usd]);
  }
  return { series, unmanaged, navStart: rows[0]?.nav_usd ?? 2000 };
}

interface SessionDj {
  kind?: string;
  trigger?: string[];
  engineChoice?: string | null;
  outcome?: { end?: string; requests?: number; toolCalls?: number; decision?: { decision?: 'HOLD' | 'PROPOSE'; justification?: string } };
  execution?: { executed?: boolean; blockedBy?: string | null } | null;
  validations?: Array<{ accepted?: boolean }>;
  action?: string;
  executed?: boolean;
}

function sessionsOf(db: DB, runId: string): { sessions: ShowSession[]; fires: ShowFire[] } {
  const rows = db.prepare('SELECT ts, chosen, decision_json FROM cycles WHERE run_id = ? ORDER BY ts, seq').all(runId) as Array<{ ts: number; chosen: string | null; decision_json: string }>;
  const sessions: ShowSession[] = [];
  const fires: ShowFire[] = [];
  const rejectedOf = db.prepare(`SELECT COUNT(*) AS n FROM session_steps WHERE session_id = ? AND kind = 'validation' AND content_json LIKE '%"accepted":false%'`);
  for (const r of rows) {
    let d: SessionDj & { sessionId?: string };
    try {
      d = JSON.parse(r.decision_json) as SessionDj & { sessionId?: string };
    } catch {
      continue;
    }
    if (d.kind === 'rule-fire') {
      fires.push({ t: r.ts, action: String(d.action ?? 'fire'), executed: d.executed === true });
      continue;
    }
    if (d.kind !== 'session' || !d.outcome) continue;
    const decision = d.outcome.decision?.decision === 'PROPOSE' ? 'PROPOSE' : 'HOLD';
    const chosen = r.chosen ?? (decision === 'HOLD' ? 'HOLD' : '?');
    const engine = d.engineChoice ?? null;
    const executed = d.execution?.executed === true;
    const label = decision === 'HOLD' ? 'HOLD' : chosen;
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
      executed,
      end: d.outcome.end ?? '?',
      why: displayText(d.outcome.decision?.justification ?? ''),
      tools: 0,
      requests: d.outcome.requests ?? 0,
      chosen: label,
      engine,
      deviated: engine !== null && label !== engine,
      rejected,
      blockedBy: d.execution?.blockedBy ?? null,
    });
    // investigation calls = tool calls minus the submit_decision calls (1 + one per rejected attempt)
    sessions[sessions.length - 1]!.tools = Math.max(0, toolCalls - 1 - rejected);
  }
  return { sessions, fires };
}

function cumulative(rep: AgentReplayReport, key: string, end: number): Array<[number, number]> {
  const days = rep.daily.dayStarts;
  const inc = rep.daily.byStrategy[key];
  if (!inc || days.length === 0) return [];
  const out: Array<[number, number]> = [[days[0]!, 0]];
  let acc = 0;
  for (let i = 0; i < days.length; i += 1) {
    acc += inc[i] ?? 0;
    out.push([i + 1 < days.length ? days[i + 1]! : end, acc]);
  }
  return out;
}

function showRun(db: DB, rep: AgentReplayReport, pass: number): ShowRun {
  const { series, unmanaged, navStart } = runSeries(db, rep.runId);
  const { sessions, fires } = sessionsOf(db, rep.runId);
  const m = rep.strategies[rep.agentKey];
  return {
    runId: rep.runId,
    decider: rep.decider === 'agent' ? 'agent' : 'engine',
    model: rep.model,
    pass,
    series,
    unmanaged,
    finalUsd: m?.excessVsHoldUsd ?? 0,
    worstPct: rep.worstWeek[rep.agentKey]?.worstPctNav ?? null,
    navStart,
    sessions,
    fires,
    costUsd: rep.process.cost.usd,
    provider: rep.provider,
  };
}

const WEEKS: ReadonlyArray<{ key: ShowWeek['key']; w: NamedWindow; title: string; heldOut: boolean; engine: string; prefix: string; suffix: string }> = [
  { key: 'h2a', w: H2_WEEKS.A, title: 'Held-out week A', heldOut: true, engine: 'holdout2-engine-1.1-balanced-wA', prefix: 'holdout2-agent-', suffix: '-wA' },
  { key: 'h2b', w: H2_WEEKS.B, title: 'Held-out week B', heldOut: true, engine: 'holdout2-engine-1.1-balanced-wB', prefix: 'holdout2-agent-', suffix: '-wB' },
  { key: 'dev', w: DEV_WEEK, title: 'Development week', heldOut: false, engine: 'agent-engine-dev_week', prefix: 'agent-dev-dev_week-', suffix: '' },
];

/** All showcase weeks with at least one run (model filter: only passes of that model, default: the most common). */
export function loadWeeks(db: DB, opts: { model?: string } = {}): ShowWeek[] {
  const out: ShowWeek[] = [];
  for (const wk of WEEKS) {
    const engineRep = readAgentReport(db, wk.engine);
    const ids = (db.prepare("SELECT id FROM runs WHERE status = 'done' AND id LIKE ? ORDER BY created_at").all(`${wk.prefix}%`) as Array<{ id: string }>).map((r) => r.id);
    const passes: ShowRun[] = [];
    for (const id of ids) {
      const rest = id.slice(wk.prefix.length);
      const m = wk.suffix ? new RegExp(`^(.*)${wk.suffix}(?:-r(\\d+))?$`).exec(rest) : /^(.*?)(?:-r(\d+))?$/.exec(rest);
      if (!m) continue;
      if (!wk.suffix && /-w[AB](-r\d+)?$/.test(rest)) continue;
      const rep = readAgentReport(db, id);
      if (!rep || rep.decider !== 'agent') continue;
      if (opts.model && rep.model !== opts.model) continue;
      passes.push(showRun(db, rep, m[2] ? Number(m[2]) : 0));
    }
    passes.sort((a, b) => a.pass - b.pass);
    const ref = passes.length ? readAgentReport(db, passes[0]!.runId) : engineRep;
    if (!ref) continue;
    out.push({
      key: wk.key,
      title: wk.title,
      heldOut: wk.heldOut,
      start: wk.w.start,
      end: wk.w.end,
      budgetPct: ref.riskBudget.worstWeekPctNav,
      passes,
      engine: engineRep && engineRep.decider === 'engine' ? showRun(db, engineRep, 0) : null,
      farmer: cumulative(ref, 'farmer_p2_w1', wk.w.end),
      unmanagedDaily: cumulative(ref, 'unmanaged_w5', wk.w.end),
      farmerFinal: ref.strategies.farmer_p2_w1?.excessVsHoldUsd ?? null,
      unmanagedFinal: ref.strategies.unmanaged_w5?.excessVsHoldUsd ?? null,
      farmerWorstPct: ref.worstWeek.farmer_p2_w1?.worstPctNav ?? null,
      unmanagedWorstPct: ref.worstWeek.unmanaged_w5?.worstPctNav ?? null,
    });
  }
  return out;
}
