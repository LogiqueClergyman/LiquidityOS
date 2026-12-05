/**
 * AGENT-MODE views for the dashboard API (src/api/app.ts; research/17). Read-only projections of what the agent-mode
 * loop persisted (cycles, llm_sessions / session_steps, memory_events, grades):
 *
 *   agentParamsOf     decider ('engine' | 'agent') and risk appetite of a run (params_json.earning.decider, agent.risk)
 *   agentStateView    /api/state `agent` block: the latest session (trigger, briefing summary, tool calls in order with
 *                     compact outputs, decision, validation, justification with its citations, cost / tokens), the
 *                     standing rules (status, fires, results), the memory digest (plan, notes, hypotheses with their
 *                     code-checked status, calibration, scorecard), the deviations from the engine choice and their
 *                     realized value, the weekly risk budget used vs its limit, counters
 *   sessionList / sessionDetail   /api/sessions?run= and /api/sessions/:id — the PUBLIC transcript records (thinking only
 *                     as hashes, as chained); the private sidecar (verbatim responses, raw bodies) is never served
 *
 * Everything is MAINNET SHADOW (PAPER) and the dashboard has no force-trade control.
 */
import { activeRules as memActiveRules, buildDigest, MemoryStore } from '../agentic/memory/index.ts';
import type { DB } from '../store/db.ts';

type Row = Record<string, unknown>;

const isObj = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Row => (isObj(v) ? v : {});
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
function parseJson(v: unknown): unknown {
  if (typeof v !== 'string' || v === '') return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}
const clip = (s: string | null, n: number): string | null => (s === null ? null : s.length > n ? `${s.slice(0, n)}…` : s);

export const AGENT_LABEL = 'AGENT MODE';

export interface AgentParams {
  decider: 'engine' | 'agent';
  appetite: string | null;
  engineVersion: string | null;
  risk: { worstWeekPctNav: number | null; stressPctNav: number | null } | null;
  provider: { name: string | null; model: string | null } | null;
}

/** Decider / appetite of an agent-mode run (null for base and earn-1.0.0 runs). */
export function agentParamsOf(params: unknown): AgentParams | null {
  const p = obj(params);
  const d = str(obj(p.earning).decider);
  if (d !== 'engine' && d !== 'agent') return null;
  const a = obj(p.agent);
  const risk = obj(a.risk);
  const prov = isObj(a.provider) ? a.provider : null;
  return {
    decider: d,
    appetite: str(risk.appetite),
    engineVersion: str(p.engineVersion),
    risk: isObj(a.risk) ? { worstWeekPctNav: num(risk.worstWeekPctNav), stressPctNav: num(risk.stressPctNav) } : null,
    provider: prov ? { name: str(prov.name), model: str(prov.model) } : null,
  };
}

// ───────────────────────────────── sessions ─────────────────────────────────

interface ToolRec {
  type: 'tool';
  ordinal: number;
  id: string;
  name: string;
  input: unknown;
  output: string;
  isError: boolean;
  charged: boolean;
  terminal: boolean;
}

function stepRecords(db: DB, sessionId: string): { records: Row[]; briefing: string | null } {
  const rows = db.prepare('SELECT idx, kind, args_json, content_json FROM session_steps WHERE session_id = ? ORDER BY idx').all(sessionId) as Row[];
  let briefing: string | null = null;
  const records: Row[] = [];
  for (const r of rows) {
    const rec = parseJson(r.content_json);
    if (!isObj(rec)) continue;
    records.push(rec);
    // the briefing (anonymized user message) is public; a model row's args_json is the PRIVATE sidecar: never read here
    if (r.kind === 'briefing') briefing = str(obj(parseJson(r.args_json)).briefing);
  }
  return { records, briefing };
}

function toolCalls(records: Row[], outputChars: number) {
  return records
    .filter((r): r is Row & ToolRec => r.type === 'tool')
    .map((r) => ({ ordinal: num(r.ordinal), id: str(r.id), name: str(r.name), terminal: r.terminal === true, isError: r.isError === true, charged: r.charged === true, input: r.input ?? null, output: clip(str(r.output), outputChars) }));
}

function usageOf(v: unknown) {
  const u = obj(parseJson(v));
  return { inputTokens: num(u.inputTokens) ?? 0, outputTokens: num(u.outputTokens) ?? 0, cacheReadTokens: num(u.cacheReadTokens) ?? 0, cacheWriteTokens: num(u.cacheWriteTokens) ?? 0 };
}

/** Justification with its citations resolved: t<k> → the tool call it cites, B → the briefing. */
function citations(cites: unknown, calls: ReturnType<typeof toolCalls>) {
  return arr(cites)
    .map(String)
    .map((id) => {
      if (id === 'B') return { id, source: 'briefing' };
      const c = calls.find((x) => x.id === id);
      return { id, source: c ? `tool ${c.name}` : 'unknown' };
    });
}

/** One session (agent or engine decider) as the dashboard shows it. */
export function sessionView(db: DB, cycle: Row, opts: { outputChars?: number; briefingChars?: number } = {}) {
  const d = obj(parseJson(cycle.decision_json));
  const o = obj(d.outcome);
  const dec = obj(o.decision);
  const v = isObj(o.validation) ? o.validation : null;
  const ex = obj(d.execution);
  const sid = str(d.sessionId);
  const ls = sid ? (db.prepare('SELECT * FROM llm_sessions WHERE id = ?').get(sid) as Row | undefined) : undefined;
  const { records, briefing } = ls && sid ? stepRecords(db, sid) : { records: [] as Row[], briefing: null };
  const calls = toolCalls(records, opts.outputChars ?? 400);
  const header = records.find((r) => r.type === 'header');
  const snap = obj(parseJson(cycle.snapshot_json));
  const engine = obj(parseJson(cycle.evaluation_json));
  return {
    sessionId: sid,
    cycleId: str(cycle.id),
    seq: num(cycle.seq),
    ts: num(cycle.ts),
    decider: str(d.decider),
    trigger: arr(d.trigger).map(String),
    cycleKind: str(d.cycleKind),
    end: str(o.end),
    provider: str(o.provider),
    model: str(o.model),
    briefing: {
      chars: briefing?.length ?? null,
      excerpt: clip(briefing, opts.briefingChars ?? 900),
      engineChoice: str(d.engineChoice),
      engineMeanPctNav: num(engine.meanPctNav),
      hoursSinceLastSession: num(obj(snap.stats).hoursSinceLastSession),
      activeRules: arr(snap.activeRules).length,
      memoryHead: str(obj(snap.memory).head),
      promptVersion: header ? str(header.promptVersion) : null,
    },
    toolCalls: calls,
    decision: {
      decision: str(dec.decision),
      target: dec.target ?? null,
      rule: dec.rule ?? null,
      confidence: str(dec.confidence),
      justification: str(dec.justification),
      citations: citations(dec.cites, calls),
      memoryOps: dec.memory ?? null,
    },
    validation: v ? { accepted: v.accepted === true, codes: arr(v.codes).map(String), requiresCosign: v.requiresCosign === true, risk: v.risk ?? null, mandate: v.mandate ?? null, costUsd: num(v.costUsd) } : null,
    execution: { executed: ex.executed === true, requiresCosign: ex.requiresCosign === true, blockedBy: str(ex.blockedBy), notionalUsd: num(ex.notionalUsd), costUsd: num(ex.costUsd), status: str(ex.status) },
    policy: str(obj(parseJson(cycle.policy_json)).policy),
    cost: { usd: num(ls?.cost_usd) ?? num(o.costUsd) ?? 0, requests: num(o.requests) ?? 0, toolCalls: num(o.toolCalls) ?? 0, ...usageOf(ls?.usage_json ?? JSON.stringify(o.usage ?? {})) },
    transcript: ls ? { hash: str(ls.transcript_hash), steps: num(ls.steps), memCalls: num(ls.mem_calls), memWriteHash: str(ls.mem_write_hash) } : null,
    receipt: isObj(d.receipt) ? { decision: str(d.receipt.decision), policy: str(d.receipt.policy), decisionHash: str(d.receipt.decisionHash), receiptSeq: num(cycle.receipt_seq) } : null,
  };
}

/** /api/sessions?run= rows (newest first). */
export function sessionList(db: DB, runId: string, limit = 50) {
  const rows = db
    .prepare(`SELECT * FROM cycles WHERE run_id = ? AND json_valid(decision_json) AND json_extract(decision_json, '$.kind') = 'session' ORDER BY seq DESC LIMIT ?`)
    .all(runId, limit) as Row[];
  return rows.map((c) => {
    const s = sessionView(db, c, { outputChars: 0, briefingChars: 0 });
    return {
      sessionId: s.sessionId,
      cycleId: s.cycleId,
      seq: s.seq,
      ts: s.ts,
      decider: s.decider,
      trigger: s.trigger,
      end: s.end,
      model: s.model,
      decision: s.decision.decision,
      target: s.decision.target,
      executed: s.execution.executed,
      blockedBy: s.execution.blockedBy,
      toolCalls: s.toolCalls.map((t) => t.name),
      costUsd: s.cost.usd,
      inputTokens: s.cost.inputTokens,
      outputTokens: s.cost.outputTokens,
    };
  });
}

/** /api/sessions/:id — the session view + its public transcript records (no private thinking / raw bodies). */
export function sessionDetail(db: DB, sessionId: string) {
  const ls = db.prepare('SELECT * FROM llm_sessions WHERE id = ?').get(sessionId) as Row | undefined;
  const cycle = (ls ? db.prepare('SELECT * FROM cycles WHERE id = ?').get(str(ls.cycle_id)) : db.prepare(`SELECT * FROM cycles WHERE json_valid(decision_json) AND json_extract(decision_json, '$.sessionId') = ?`).get(sessionId)) as Row | undefined;
  if (!cycle) return null;
  const view = sessionView(db, cycle, { outputChars: 4000, briefingChars: 20_000 });
  const { records } = ls ? stepRecords(db, sessionId) : { records: [] as Row[] };
  return {
    ...view,
    runId: str(cycle.run_id),
    note: 'public transcript records (research/13 §8): thinking appears only as sha256 hashes; the private sidecar (verbatim responses, raw bodies) is not served',
    records: records.map((r, idx) => ({ idx, ...r })),
    status: ls ? str(ls.status) : null,
    memoryMode: ls ? str(ls.memory_mode) : null,
  };
}

// ───────────────────────────────── state ─────────────────────────────────

/** The `agent` block of /api/state for an agent-mode run. */
export function agentStateView(db: DB, runId: string, params: unknown) {
  const ap = agentParamsOf(params);
  if (!ap) return null;
  const latest = db.prepare('SELECT * FROM cycles WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(runId) as Row | undefined;
  const latestSession = db
    .prepare(`SELECT * FROM cycles WHERE run_id = ? AND json_valid(decision_json) AND json_extract(decision_json, '$.kind') = 'session' ORDER BY seq DESC LIMIT 1`)
    .get(runId) as Row | undefined;
  const latestEngine = db
    .prepare(`SELECT ts, evaluation_json FROM cycles WHERE run_id = ? AND json_valid(evaluation_json) AND json_extract(evaluation_json, '$.menu') IS NOT NULL ORDER BY seq DESC LIMIT 1`)
    .get(runId) as Row | undefined;
  const state = obj(obj(parseJson(latest?.decision_json)).agentState);
  const counters = obj(state.counters);
  const t = num(latest?.ts);

  // memory: rules and digest at the latest cycle time (real keys; the model saw the anonymized form)
  let rules: unknown[] = [];
  let ended: unknown[] = [];
  let digest: unknown = null;
  let memory: { events: number; head: string | null } = { events: 0, head: null };
  if (t !== null) {
    const store = new MemoryStore(db, runId);
    const view = store.viewAt(t);
    memory = { events: view.head.seq, head: view.head.hash };
    rules = memActiveRules(view, t).map((r) => ({ id: r.id, version: r.version, status: r.status, pool: r.rule.pool, kind: r.rule.kind, widthPct: r.rule.widthPct, createdTs: r.createdTs, expiresTs: r.expiresTs, expiresInH: Math.round(((r.expiresTs - t) / 3600) * 10) / 10, fires24h: r.fires24h, firesTotal: r.firesTotal, netVsHoldUsd: r.netVsHoldUsd }));
    const activeIds = new Set((rules as Array<{ id: string }>).map((r) => r.id));
    ended = [...view.rules.values()]
      .filter((r) => !activeIds.has(r.id))
      .slice(-10)
      .map((r) => ({ id: r.id, version: r.version, status: r.status, reason: r.statusReason, pool: r.rule.pool, kind: r.rule.kind, widthPct: r.rule.widthPct, fires: r.fires.length, expiresTs: r.expiresTs }));
    const sessionN = num(state.sessions) ?? 0;
    const ls = num(obj(state.lastSession).ts);
    try {
      digest = buildDigest(view, { t, sessionN: sessionN + 1, hoursSinceLastSession: ls !== null ? (t - ls) / 3600 : null });
    } catch {
      digest = null;
    }
  }

  // deviations from the engine choice (realized, from the day-1 / day-7 grades)
  const grades: Row[] = (db.prepare(`SELECT cycle_id, horizon_end, json FROM grades WHERE run_id = ? ORDER BY horizon_end DESC`).all(runId) as Row[]).map((g) => ({ ...obj(parseJson(g.json)), cycleId: str(g.cycle_id), horizonEnd: num(g.horizon_end) }));
  const devSummary = (day: 1 | 7) => {
    const gs = grades.filter((g) => num(g.day) === day);
    const dev = gs.filter((g) => str(g.chosen) !== str(g.engine));
    const sum = dev.reduce((a, g) => a + (num(g.deviationValue) ?? 0), 0);
    return { graded: gs.length, deviations: dev.length, deviationValueUsd: dev.length ? sum : null, meanDeviationUsd: dev.length ? sum / dev.length : null, positive: dev.filter((g) => (num(g.deviationValue) ?? 0) > 0).length };
  };

  // weekly risk budget: the held pot's simulated worst week (the engine's HOLD row) vs the appetite's limit
  const ev = obj(parseJson(latestEngine?.evaluation_json));
  const holdRow = arr(ev.menu).map(obj).find((m) => m.id === 'HOLD');
  const used = holdRow ? num(holdRow.worstWeekPctNav) : null;
  const limit = ap.risk?.worstWeekPctNav ?? null;

  return {
    label: AGENT_LABEL,
    decider: ap.decider,
    appetite: ap.appetite,
    engineVersion: ap.engineVersion,
    provider: ap.provider,
    latestSession: latestSession ? sessionView(db, latestSession) : null,
    engineChoice: latestEngine ? { ts: num(latestEngine.ts), id: str(ev.id), decision: str(ev.decision), meanPctNav: num(ev.meanPctNav), worstWeekPctNav: num(ev.worstWeekPctNav), reason: clip(str(ev.reason), 300) } : null,
    rules: { active: rules, ended },
    memory: { ...memory, digest },
    deviation: { day1: devSummary(1), day7: devSummary(7), recent: grades.slice(0, 10).map((g) => ({ cycleId: g.cycleId, day: num(g.day), chosen: str(g.chosen), engine: str(g.engine), deviationValueUsd: num(g.deviationValue), chosenRel: num(g.chosenRel), engineRel: num(g.engineRel), holdRel: num(g.holdRel) })) },
    riskBudget: { appetite: ap.appetite, usedWorstWeekPctNav: used, limitWorstWeekPctNav: limit, stressLimitPctNav: ap.risk?.stressPctNav ?? null, usedShare: used !== null && limit ? used / limit : null, asOf: num(latestEngine?.ts) },
    counters: { sessions: num(counters.sessions) ?? 0, fires: num(counters.fires) ?? 0, firesBlocked: num(counters.firesBlocked) ?? 0, cosignRequired: num(counters.cosignRequired) ?? 0, llmCostUsd: num(counters.llmCostUsd) ?? 0 },
  };
}
