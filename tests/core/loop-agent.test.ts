/**
 * Agent mode in the shared loop (src/core/loop-agent.ts): decider 'engine' (earn-1.1.0 engine policy, no LLM) and
 * decider 'agent' (scripted tool-loop provider) on a synthetic four-pool history with a cheap fake simulator.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/agentic/memory/index.ts';
import { chainHead, type TranscriptRecord } from '../../src/agentic/session/transcript.ts';
import { AgentLoop, type CycleSummary } from '../../src/core/loop.ts';
import { isAgentExecuteRequest, type AgentExecuteRequest, type AgentGradeJson, type AgentRuntimeState } from '../../src/core/loop-agent.ts';
import { replayPreDecision } from '../../src/core/context.ts';
import type { ReceiptV2Fields } from '../../src/ledger/receipts-v2.ts';
import { RECEIPT_MAX_BYTES } from '../../src/ledger/receipts.ts';
import { verifyReceiptV2Hash, type ReceiptV2 } from '../../src/ledger/receipts-v2.ts';
import { policyConfig } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import { agentHistory, agentOpts, agentPlan, DAY, ENGINE_PICK, fixedEngineSim, HOUR, onceEngineSim, RUN_START, SessionScriptProvider, testEngine } from './agent-fixtures.ts';
import type { EarnSynth } from './synthetic-earn.ts';

interface Row {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  snapshot_hash: string;
  snapshot_json: string;
  evaluation_json: string;
  decision_json: string;
  policy_json: string;
  triggered: number;
  chosen: string;
  action: string;
  nav_usd: number;
}

const rowsOf = (db: DB, runId: string): Row[] => db.prepare('SELECT * FROM cycles WHERE run_id = ? ORDER BY seq').all(runId) as Row[];
const dj = (r: Row) => JSON.parse(r.decision_json) as Record<string, any>;
const sessionsOf = (rows: Row[]) => rows.filter((r) => dj(r).kind === 'session');
const firesOf = (rows: Row[]) => rows.filter((r) => dj(r).kind === 'rule-fire');
const BIG_TURNOVER = policyConfig({ dailyTurnoverMaxUsd: 1_000_000 });

function checkReceipts(rows: Row[]): void {
  for (const r of rows) {
    const rec = dj(r).receipt as ReceiptV2;
    expect(rec, r.id).toBeTruthy();
    expect(rec.v).toBe(2);
    expect(rec.cycle).toBe(r.seq);
    expect(rec.ts).toBe(r.ts);
    expect(rec.snapshotHash).toBe(r.snapshot_hash);
    expect(rec.engineVersion).toBe('earn-1.1.0');
    expect(verifyReceiptV2Hash(rec)).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(rec), 'utf8');
    expect(bytes).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
  }
}

describe('agent mode, decider engine: 3 days on a synthetic four-pool history', () => {
  let h: EarnSynth;
  let summaries: CycleSummary[];
  let rows: Row[];
  let loop: AgentLoop;
  const RUN = 'agent-eng-main';
  const END = RUN_START + 3 * DAY;

  beforeAll(async () => {
    h = agentHistory(13);
    loop = AgentLoop.create(agentOpts(h, RUN, { decider: 'engine', policyEngine: testEngine(fixedEngineSim()) }, {}, RUN_START, BIG_TURNOVER));
    expect(loop.agentDecider).toBe('engine');
    summaries = await loop.runWindow(RUN_START, END);
    await loop.gradeUntil(END + 7 * DAY);
    loop.finish();
    rows = rowsOf(h.db, RUN);
  }, 180_000);

  it('records the run as an earn-1.1.0 agent-mode run', () => {
    const p = JSON.parse((h.db.prepare('SELECT params_json FROM runs WHERE id = ?').get(RUN) as { params_json: string }).params_json);
    expect(p.engineVersion).toBe('earn-1.1.0');
    expect(p.earning).toMatchObject({ enabled: true, decider: 'engine' });
    expect(p.agent).toMatchObject({ decider: 'engine', risk: { appetite: 'balanced', worstWeekPctNav: 3 }, staticCacheTtl: '1h' });
    expect(rows.filter((r) => dj(r).cycleKind === 'scheduled').length).toBe(3 * 24 + 1);
  });

  it('the first hourly cycle switches into the engine choice; SWITCH never repeats once held (no churn)', () => {
    const first = rows[0]!;
    const d = dj(first);
    expect(d.kind).toBe('session');
    expect(d.trigger).toEqual(expect.arrayContaining(['SWITCH', 'HEARTBEAT']));
    expect(JSON.parse(first.evaluation_json).id).toBe(ENGINE_PICK);
    expect(first.action).toBe('EXECUTE');
    expect(first.chosen).toBe('v2:2/W1.2/F10/R');
    expect(d.outcome.end).toBe('ACCEPTED');
    expect(d.outcome.decision.decision).toBe('PROPOSE');
    expect(d.execution.executed).toBe(true);
    expect(d.memory.rule).toMatchObject({ ok: true, id: 'R1', version: 1 });
    const sw = sessionsOf(rows).filter((r) => dj(r).trigger.includes('SWITCH'));
    expect(sw.length).toBe(1);
    // every other session holds (the choice is held) and renews the rule
    const later = sessionsOf(rows).slice(1);
    expect(later.length).toBeGreaterThan(5);
    for (const r of later) {
      expect(r.action).toBe('HOLD');
      expect(dj(r).outcome.decision.decision).toBe('HOLD');
    }
    expect(later.some((r) => dj(r).memory.renewed === true)).toBe(true);
  });

  it('sessions only on triggers: heartbeat every 6 h at most apart, untriggered cycles hold', () => {
    const ss = sessionsOf(rows);
    for (let i = 1; i < ss.length; i++) expect(ss[i]!.ts - ss[i - 1]!.ts).toBeLessThanOrEqual(6 * HOUR);
    for (const r of rows.filter((x) => dj(x).kind === 'cycle')) {
      expect(r.triggered).toBe(0);
      expect(r.action).toBe('HOLD');
      expect(dj(r).trigger).toEqual([]);
    }
    const s = summaries.filter((x) => x.agent?.kind === 'session');
    expect(s.length).toBe(ss.length);
  });

  it('the standing rule fires on the 5-minute grid: re-centres with costs, RULE_FIRE + RULE episode per fire', () => {
    const fr = firesOf(rows);
    expect(fr.length).toBeGreaterThan(0);
    for (const r of fr) {
      const d = dj(r);
      expect(r.action).toBe('EXECUTE');
      expect(d.action).toBe('recentre');
      expect(d.rule.id).toBe('R1');
      expect(r.ts % 300).toBe(0);
      expect(JSON.parse(r.evaluation_json).costUsd).toBeGreaterThan(0);
      expect(d.receipt.decision).toMatch(/^RULE:R1:recentre:[0-9a-f]{64}$/);
      expect(d.grade.episodeId).toMatch(/^D\d+$/);
    }
    const store = new MemoryStore(h.db, RUN);
    const ev = store.events();
    expect(ev.filter((e) => e.kind === 'RULE_FIRE').length).toBe(fr.length);
    expect(ev.filter((e) => e.kind === 'EPISODE' && (e.payload as { kind: string }).kind === 'RULE').length).toBe(fr.length);
    expect(ev.filter((e) => e.kind === 'EPISODE' && (e.payload as { kind: string }).kind === 'AUTO').length).toBe(sessionsOf(rows).length);
    // the pot paid the fire costs
    const costs = (ts: number) => (h.db.prepare('SELECT costs_usd FROM book_marks WHERE run_id = ? AND ts = ?').get(RUN, ts) as { costs_usd: number }).costs_usd;
    const before = costs(rows.filter((r) => r.ts < fr[0]!.ts).at(-1)!.ts);
    expect(costs(fr[0]!.ts)).toBeGreaterThan(before);
  });

  it('grades every session and rule fire at day 1 and day 7 (chosen vs engine vs HOLD) with OUTCOME events', () => {
    const graded = rows.filter((r) => r.triggered === 1);
    const g = h.db.prepare('SELECT * FROM grades WHERE run_id = ?').all(RUN) as Array<{ cycle_id: string; json: string; regret_usd: number; forecast_percentile: number | null }>;
    expect(g.length).toBe(2 * graded.length);
    for (const r of graded) {
      for (const day of [1, 7]) {
        const row = g.find((x) => x.cycle_id === `${r.id}:d${day}`);
        expect(row, `${r.id}:d${day}`).toBeTruthy();
        const j = JSON.parse(row!.json) as AgentGradeJson;
        expect(j.day).toBe(day);
        expect(Number.isFinite(j.deviationValue)).toBe(true);
        expect(j.regret).toBeGreaterThanOrEqual(-1e-9);
        expect(Object.keys(j.components).sort()).toEqual(['costs', 'fees', 'incentives', 'priceEffect', 'staking']);
      }
    }
    const firstD7 = JSON.parse(g.find((x) => x.cycle_id === `${rows[0]!.id}:d7`)!.json) as AgentGradeJson;
    expect(firstD7.forecastPct).not.toBeNull();
    expect(firstD7.forecastComponents).not.toBeNull();
    const store = new MemoryStore(h.db, RUN);
    const outcomes = store.events().filter((e) => e.kind === 'OUTCOME');
    expect(outcomes.length).toBe(2 * graded.length);
    const o7 = outcomes.find((e) => e.payload.day === 7 && e.ref === dj(rows[0]!).grade.episodeId)!;
    expect(o7.payload).toMatchObject({ day: 7, best: expect.any(String) });
    expect((o7.payload.components as Record<string, number>).fcstIncUsd).not.toBeNull();
    // outcomes are stamped at the horizon end (no lookahead)
    for (const o of outcomes) expect(o.ts).toBeGreaterThan(RUN_START);
    const rep = loop.report();
    expect(rep.agent?.grades.day7).toBe(graded.length);
  });

  it('memory chain is valid; receipts v2 ≤ 1,000 bytes with a valid hash; compact snapshots point at the full hash', () => {
    const store = new MemoryStore(h.db, RUN);
    const v = store.verifyChain();
    expect(v.ok).toBe(true);
    checkReceipts(rows);
    for (const r of rows.filter((x) => dj(x).kind !== 'rule-fire')) {
      const snap = JSON.parse(r.snapshot_json);
      expect(snap.snapshotHash).toBe(r.snapshot_hash);
      expect(snap.ref).toBe('historical');
      expect(snap.engineVersion).toBe('earn-1.1.0');
    }
    const rep = loop.report();
    expect(rep.agent).toMatchObject({ decider: 'engine', fires: firesOf(rows).length, sessions: sessionsOf(rows).length });
    expect(rep.agent!.final!.navUsd).toBeGreaterThan(0);
  });
});

describe('agent mode, decider agent (scripted provider)', () => {
  let h: EarnSynth;
  let rows: Row[];
  let provider: SessionScriptProvider;
  let state: AgentRuntimeState;
  const RUN = 'agent-llm-main';
  const END = RUN_START + 14 * HOUR;
  const run = async (hist: EarnSynth, p: SessionScriptProvider) => {
    const loop = AgentLoop.create(
      agentOpts(hist, RUN, { decider: 'agent', provider: p, policyEngine: testEngine(onceEngineSim()) }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000, perActionMaxUsd: 50 })),
    );
    await loop.runWindow(RUN_START, END);
    return loop;
  };

  beforeAll(async () => {
    h = agentHistory(4);
    provider = new SessionScriptProvider(agentPlan(8));
    const loop = await run(h, provider);
    state = loop.agentMode!.runtimeState();
    rows = rowsOf(h.db, RUN);
  }, 120_000);

  it('session 1: evaluate → PROPOSE + rule accepted, above the per-action cap → co-sign assumed (replay), plan written', () => {
    const s1 = sessionsOf(rows)[0]!;
    const d = dj(s1);
    expect(d.outcome.end).toBe('ACCEPTED');
    expect(d.outcome.decision.target.legs).toEqual([{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.1 }]);
    expect(d.execution).toMatchObject({ executed: true, requiresCosign: true });
    expect(s1.action).toBe('EXECUTE');
    expect(JSON.parse(s1.policy_json).policy).toBe('COSIGN');
    expect(d.receipt.policy).toBe('COSIGN');
    expect(d.receipt.decision).toMatch(/^PROPOSE:[0-9a-f]{64}$/);
    expect(d.receipt.transcriptHash).toBe(d.outcome.transcriptHash);
    expect(d.receipt.promptVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(d.memory.rule).toMatchObject({ ok: true, id: 'R1', expiresTs: s1.ts + 8 * HOUR });
    expect(d.memory.write).toMatch(/^[0-9a-f]{64}$/);
    expect(d.memory.ops.accepted).toEqual([{ op: 'plan', ref: 'P' }]);
    expect(state.counters.cosignRequired).toBe(1 + firesOf(rows).filter((r) => dj(r).requiresCosign).length);
  });

  it('session 2: an unevaluated PROPOSE is rejected, the retry submits HOLD', () => {
    const s2 = sessionsOf(rows)[1]!;
    const d = dj(s2);
    expect(d.trigger).toContain('RULE_EXPIRING');
    expect(d.outcome.end).toBe('HOLD');
    expect(s2.action).toBe('HOLD');
    const steps = h.db.prepare('SELECT * FROM session_steps WHERE session_id = ? ORDER BY idx').all(d.sessionId) as Array<{ kind: string; content_json: string }>;
    const vals = steps.filter((s) => s.kind === 'validation').map((s) => JSON.parse(s.content_json));
    expect(vals.map((v) => v.result)).toEqual(['REJECTED', 'ACCEPTED']);
    expect(vals[0].codes).toContain('NOT_EVALUATED');
  });

  it('transcripts are persisted: one llm_sessions row per session, session_steps re-chain to the transcript hash', () => {
    const ls = h.db.prepare('SELECT * FROM llm_sessions WHERE run_id = ? ORDER BY n').all(RUN) as Array<{ id: string; n: number; transcript_hash: string; status: string; steps: number; prompt_version: string; cycle_id: string }>;
    expect(ls.length).toBe(sessionsOf(rows).length);
    expect(ls.length).toBe(provider.sessions);
    for (const s of ls) {
      const steps = h.db.prepare('SELECT * FROM session_steps WHERE session_id = ? ORDER BY idx').all(s.id) as Array<{ idx: number; kind: string; content_json: string }>;
      expect(steps.length).toBe(s.steps);
      expect(steps[0]!.kind).toBe('briefing');
      const records = steps.map((x) => JSON.parse(x.content_json) as TranscriptRecord);
      expect(chainHead(s.id, records)).toBe(s.transcript_hash);
      const cyc = rows.find((r) => r.id === s.cycle_id)!;
      expect(dj(cyc).outcome.transcriptHash).toBe(s.transcript_hash);
    }
    checkReceipts(rows);
  });

  it('rule expiry: no re-centre after the expiry, RULE_EXPIRED starts a session; fires before it', () => {
    const exp = dj(sessionsOf(rows)[0]!).memory.rule.expiresTs as number;
    const fr = firesOf(rows);
    expect(fr.length).toBeGreaterThan(0);
    for (const r of fr) expect(r.ts).toBeLessThan(exp);
    const expired = sessionsOf(rows).filter((r) => dj(r).trigger.includes('RULE_EXPIRED'));
    expect(expired.length).toBe(1);
    expect(expired[0]!.ts).toBeGreaterThanOrEqual(exp);
    const store = new MemoryStore(h.db, RUN);
    const st = store.events().filter((e) => e.kind === 'RULE_STATE');
    expect(st.some((e) => e.payload.status === 'EXPIRED')).toBe(true);
    expect(state.trackers).toEqual([]);
  });

  it('re-running the same scripted run reproduces every transcript hash and decision', async () => {
    const h2 = agentHistory(4);
    const p2 = new SessionScriptProvider(agentPlan(8));
    await run(h2, p2);
    const a = h.db.prepare('SELECT id, transcript_hash, mem_write_hash, status FROM llm_sessions WHERE run_id = ? ORDER BY n').all(RUN);
    const b = h2.db.prepare('SELECT id, transcript_hash, mem_write_hash, status FROM llm_sessions WHERE run_id = ? ORDER BY n').all(RUN);
    expect(b).toEqual(a);
    expect(p2.requestHashes).toEqual(provider.requestHashes);
    const strip = (rs: Row[]) => rs.map((r) => ({ ...r, decision_json: JSON.parse(r.decision_json) }));
    expect(strip(rowsOf(h2.db, RUN))).toEqual(strip(rows));
  }, 120_000);

  it('the per-day session cap forces HOLD_BUDGET without a call', async () => {
    const h3 = agentHistory(4);
    const p3 = new SessionScriptProvider(agentPlan(8));
    const loop = AgentLoop.create(agentOpts(h3, 'agent-cap', { decider: 'agent', provider: p3, maxSessionsPerDay: 1, policyEngine: testEngine(onceEngineSim()) }, {}, RUN_START, BIG_TURNOVER));
    // RUN_START is 16:00 UTC: stay inside one UTC day
    await loop.runWindow(RUN_START, RUN_START + 7 * HOUR);
    const ss = sessionsOf(rowsOf(h3.db, 'agent-cap'));
    expect(new Set(ss.map((r) => Math.floor(r.ts / DAY))).size).toBe(1);
    expect(ss.length).toBeGreaterThan(1);
    expect(p3.sessions).toBe(1);
    for (const r of ss.slice(1)) expect(dj(r).outcome.end).toBe('HOLD_BUDGET');
  }, 60_000);
});

describe('agent mode, live hooks', () => {
  it('hooks.execute gets the agent payload; needs-cosign keeps the pot; v2 receipts are published per row', async () => {
    const h = agentHistory(4);
    const payloads: AgentExecuteRequest[] = [];
    const published: Array<{ f: ReceiptV2Fields; id: string }> = [];
    const loop = AgentLoop.create(
      agentOpts(
        h,
        'agent-live',
        { decider: 'engine', policyEngine: testEngine(fixedEngineSim()), autonomyCapUsd: 100 },
        {
          mode: 'live',
          hooks: {
            preDecision: async ({ t, market, lastActionTs, policy }) => replayPreDecision(t, market, lastActionTs, policy),
            execute: async (x) => {
              if (!isAgentExecuteRequest(x)) throw new Error('expected an agent payload');
              payloads.push(x);
              return x.requiresCosign ? { status: 'needs-cosign', txIds: [], policy: 'REJECT:PER_ACTION_CAP' } : { status: 'executed', txIds: ['0.0.7@1790000000.000000001'] };
            },
            publishReceiptV2: async (f, id) => {
              published.push({ f, id });
              return { sequence: published.length };
            },
          },
        },
        RUN_START,
        BIG_TURNOVER,
      ),
    );
    await loop.runWindow(RUN_START, RUN_START + 2 * HOUR);
    const rows = rowsOf(h.db, 'agent-live');
    expect(payloads.length).toBeGreaterThan(0);
    const p0 = payloads[0]!;
    expect(p0).toMatchObject({ mode: 'agent', decider: 'engine', kind: 'session', seq: 1, requiresCosign: true });
    expect(p0.notionalUsd).toBeGreaterThan(100);
    expect(p0.target.positions.some((p) => p.pool === 'v2:2')).toBe(true);
    const first = rows[0]!;
    expect(first.action).toBe('HOLD');
    expect(JSON.parse(first.policy_json).blockedBy).toBe('needs-cosign');
    expect(loop.portfolioLedgerState()!.book.positions.some((p) => p.pool === 'v2:2')).toBe(false);
    // the live snapshot is stored in full; every row's receipt was published and its sequence stored
    expect(JSON.parse(first.snapshot_json).history.sRet.length).toBeGreaterThan(0);
    expect(published.map((x) => x.id)).toEqual(rows.map((r) => r.id));
    const seqs = h.db.prepare('SELECT receipt_seq FROM cycles WHERE run_id = ? ORDER BY seq').all('agent-live') as Array<{ receipt_seq: number }>;
    expect(seqs.map((x) => x.receipt_seq)).toEqual(published.map((_, i) => i + 1));
    expect(loop.agentMode!.params().staticCacheTtl).toBe('5m');
  }, 60_000);
});

describe('agent mode resume', () => {
  it('a resumed run is identical to an uninterrupted one (cycles, marks, memory, grades)', async () => {
    const RUN = 'agent-resume';
    const mid = RUN_START + 15 * HOUR;
    const end = RUN_START + 30 * HOUR;
    const opts = (hist: EarnSynth, now = RUN_START) => agentOpts(hist, RUN, { decider: 'engine', policyEngine: testEngine(fixedEngineSim()) }, {}, now, BIG_TURNOVER);

    const hA = agentHistory(4);
    const a = AgentLoop.create(opts(hA));
    await a.runWindow(RUN_START, end);
    await a.gradeUntil(end + DAY);

    const hB = agentHistory(4);
    const b1 = AgentLoop.create(opts(hB));
    await b1.runWindow(RUN_START, mid);
    const seqAtCut = b1.cycleCount;
    const { db, runId: _r, mode: _m, ...rest } = opts(hB, mid);
    const b2 = AgentLoop.resume(db, RUN, rest);
    expect(b2.cycleCount).toBe(seqAtCut);
    expect(b2.portfolioLedgerState()).toEqual(b1.portfolioLedgerState());
    expect(b2.agentMode!.runtimeState()).toEqual(b1.agentMode!.runtimeState());
    await b2.runWindow(mid + 300, end);
    await b2.gradeUntil(end + DAY);

    const all = (d: DB, sql: string) => d.prepare(sql).all(RUN);
    for (const sql of [
      'SELECT * FROM cycles WHERE run_id = ? ORDER BY seq',
      'SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts',
      'SELECT * FROM memory_events WHERE run_id = ? ORDER BY seq',
      'SELECT * FROM grades WHERE run_id = ? ORDER BY cycle_id',
    ]) {
      expect(all(hB.db, sql)).toEqual(all(hA.db, sql));
    }
    expect(firesOf(rowsOf(hA.db, RUN)).length).toBeGreaterThan(0);
    expect(() => AgentLoop.resume(db, RUN, { ...rest, earning: { ...rest.earning!, decider: 'agent' } })).toThrow(/decider/);
  }, 180_000);
});
