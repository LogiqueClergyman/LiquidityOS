/**
 * `verify` for agent-mode cycles (receipt v2; src/verify/verify-agent.ts), end to end and offline on tiny synthetic
 * replays (tests/core/agent-fixtures.ts): (a) an engine-decider run (engine policy re-run, rule fires re-derived) and
 * (b) a scripted LLM session run (the session loop replayed with a scripted provider over the recorded responses).
 * Every check PASSes on the untouched store; tampering with a transcript record, a tool output, a raw model response,
 * a memory event or the receipt makes it FAIL. The LLM is never called.
 */
import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { jcs } from '../../src/agentic/session/canonical.ts';
import { chainHead, type TranscriptRecord } from '../../src/agentic/session/transcript.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { buildReceiptV2, type ReceiptV2 } from '../../src/ledger/receipts-v2.ts';
import { canonicalJson, sha256Hex } from '../../src/lib/hash.ts';
import { policyConfig } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import { formatReport, verifyCycle, verifyReceiptSeq, type VerifyDeps, type VerifyReport } from '../../src/verify/verify.ts';
import { fakeMirror } from '../live/fakes.ts';
import { agentHistory, agentOpts, agentPlan, ENGINE_PICK, fixedEngineSim, HOUR, NAV, onceEngineSim, RUN_START, SessionScriptProvider, testEngine } from '../core/agent-fixtures.ts';
import { fakeSimulate } from '../earn/policy-fakes.ts';
import { EARN_SERIES, type EarnSynth } from '../core/synthetic-earn.ts';

interface Row {
  id: string;
  seq: number;
  ts: number;
  decision_json: string;
}

const rowsOf = (db: DB, runId: string): Row[] => db.prepare('SELECT id, seq, ts, decision_json FROM cycles WHERE run_id = ? ORDER BY seq').all(runId) as Row[];
const dj = (r: Row) => JSON.parse(r.decision_json) as Record<string, any>;
const status = (rep: VerifyReport, name: string) => rep.checks.find((c) => c.name === name)?.status;
const fails = (rep: VerifyReport) => rep.checks.filter((c) => c.status === 'FAIL').map((c) => `${c.name}: ${c.detail}`);
const clone = (db: DB): DB => new Database(db.serialize()) as unknown as DB;
const sourceOptions = () => ({ ...EARN_SERIES, staking: new HistoricalStakingApr(undefined) });

describe('verify agent mode: engine decider', () => {
  let h: EarnSynth;
  let rows: Row[];
  const RUN = 'verify-agent-eng';
  const deps = (db: DB): VerifyDeps => ({ db, earnSourceOptions: sourceOptions(), agentEngine: testEngine(fixedEngineSim()) });

  beforeAll(async () => {
    h = agentHistory(4);
    const loop = AgentLoop.create(agentOpts(h, RUN, { decider: 'engine', policyEngine: testEngine(fixedEngineSim()) }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000 })));
    await loop.runWindow(RUN_START, RUN_START + 3 * HOUR);
    rows = rowsOf(h.db, RUN);
  }, 120_000);

  it('the engine-decided session (SWITCH → PROPOSE) verifies: snapshot rebuilt, engine policy and decision re-run, policy', async () => {
    const s = rows.find((r) => dj(r).kind === 'session')!;
    expect(dj(s).outcome.decision.decision).toBe('PROPOSE');
    const rep = await verifyCycle(deps(h.db), s.id);
    expect(fails(rep)).toEqual([]);
    expect(rep.pass).toBe(true);
    for (const n of ['receipt hash', 'receipt ↔ cycle', 'memory chain', 'snapshot hash', 'snapshot identity', 'engine policy', 'engine decision', 'policy', 'transactions']) expect(status(rep, n), n).toBe('PASS');
    expect(rep.checks.find((c) => c.name === 'LLM call')?.detail).toMatch(/no LLM involved/);
    expect(formatReport(rep)).toMatch(/RESULT: PASS/);
  }, 60_000);

  it('an untriggered hourly cycle and a standing-rule fire verify', async () => {
    const cyc = rows.find((r) => dj(r).kind === 'cycle')!;
    const repC = await verifyCycle(deps(h.db), cyc.id);
    expect(fails(repC)).toEqual([]);
    expect(status(repC, 'engine policy')).toBe('PASS');
    const fire = rows.find((r) => dj(r).kind === 'rule-fire');
    if (fire) {
      const repF = await verifyCycle(deps(h.db), fire.id);
      expect(fails(repF)).toEqual([]);
      expect(status(repF, 'rule fire')).toBe('PASS');
      expect(status(repF, 'rule fire memory')).toBe('PASS');
    }
  }, 60_000);

  it('verify <hcs-seq>: the v2 receipt read from the topic (canonical, author, = stored) and then the cycle', async () => {
    const s = rows.find((r) => dj(r).kind === 'session')!;
    const db = clone(h.db);
    const receipt = dj(s).receipt as ReceiptV2;
    const json = canonicalJson(receipt);
    const messages = new Map([[7, { json, txId: '0.0.7@1790179200.000000001' }]]);
    const txs = new Map([['0.0.7@1790179200.000000001', 'SUCCESS']]);
    db.prepare(`INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status) VALUES ('r1', 1, ?, ?, '0.0.99', 7, ?, ?, ?, 'published')`).run(receipt.cycle, s.id, '0.0.7@1790179200.000000001', json, receipt.decisionHash);
    db.prepare('UPDATE cycles SET receipt_seq = 7 WHERE id = ?').run(s.id);
    const mirror = fakeMirror({ messages, txs }, '0.0.99');
    const rep = await verifyReceiptSeq({ ...deps(db), mirror, topicId: '0.0.99', expectedPayer: '0.0.7' }, 7);
    expect(fails(rep)).toEqual([]);
    for (const n of ['receipt hash', 'receipt canonical', 'receipt author', 'cycle lookup', 'receipt = stored decision', 'receipt sequence', 'engine policy']) expect(status(rep, n), n).toBe('PASS');
    // a different payer fails the author check
    const bad = await verifyReceiptSeq({ ...deps(db), mirror, topicId: '0.0.99', expectedPayer: '0.0.8' }, 7);
    expect(status(bad, 'receipt author')).toBe('FAIL');
  }, 60_000);

  it('another simulator than the run used fails the engine policy re-run', async () => {
    const s = rows.find((r) => dj(r).kind === 'session')!;
    const other = testEngine(fakeSimulate(NAV, { HOLD: 0, [ENGINE_PICK]: 7, TARGET: 6 }).simulate);
    const rep = await verifyCycle({ db: h.db, earnSourceOptions: sourceOptions(), agentEngine: other }, s.id);
    expect(status(rep, 'engine policy')).toBe('FAIL');
    expect(rep.pass).toBe(false);
  }, 60_000);

  it('tampering: the receipt (content or hash) and a memory event FAIL', async () => {
    const s = rows.find((r) => dj(r).kind === 'session')!;
    // receipt content changed without the hash
    const db1 = clone(h.db);
    const d1 = dj(s);
    d1.receipt.policy = 'PASS';
    db1.prepare('UPDATE cycles SET decision_json = ? WHERE id = ?').run(JSON.stringify(d1), s.id);
    const rep1 = await verifyCycle(deps(db1), s.id);
    expect(status(rep1, 'receipt hash')).toBe('FAIL');
    // receipt re-hashed with another decision field
    const db2 = clone(h.db);
    const d2 = dj(s);
    const { v: _v, decisionHash: _h, ...fields } = d2.receipt as ReceiptV2;
    d2.receipt = buildReceiptV2({ ...fields, decision: 'HOLD' }).receipt;
    db2.prepare('UPDATE cycles SET decision_json = ? WHERE id = ?').run(JSON.stringify(d2), s.id);
    const rep2 = await verifyCycle(deps(db2), s.id);
    expect(status(rep2, 'receipt hash')).toBe('PASS');
    expect(status(rep2, 'receipt ↔ cycle')).toBe('FAIL');
    expect(rep2.pass).toBe(false);
    // a memory event payload
    const db3 = clone(h.db);
    const ev = db3.prepare('SELECT seq, payload_json FROM memory_events WHERE run_id = ? ORDER BY seq LIMIT 1').get(RUN) as { seq: number; payload_json: string };
    const p = JSON.parse(ev.payload_json);
    p.justification = 'tampered';
    db3.prepare('UPDATE memory_events SET payload_json = ? WHERE run_id = ? AND seq = ?').run(jcs(p), RUN, ev.seq);
    const rep3 = await verifyCycle(deps(db3), s.id);
    expect(status(rep3, 'memory chain')).toBe('FAIL');
    expect(rep3.pass).toBe(false);
  }, 60_000);
});

describe('verify agent mode: scripted LLM sessions (loop replay)', () => {
  let h: EarnSynth;
  let rows: Row[];
  const RUN = 'verify-agent-llm';
  const deps = (db: DB): VerifyDeps => ({ db, earnSourceOptions: sourceOptions(), agentEngine: testEngine(onceEngineSim()) });
  const sessions = () => rows.filter((r) => dj(r).kind === 'session');

  beforeAll(async () => {
    h = agentHistory(4);
    const loop = AgentLoop.create(
      agentOpts(h, RUN, { decider: 'agent', provider: new SessionScriptProvider(agentPlan(8)), policyEngine: testEngine(onceEngineSim()) }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000, perActionMaxUsd: 50 })),
    );
    await loop.runWindow(RUN_START, RUN_START + 3 * HOUR);
    rows = rowsOf(h.db, RUN);
    expect(sessions().length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('session 1 (evaluate → PROPOSE + rule, co-signed) verifies: transcript chain, toolRoot, prompt version, digest, LOOP REPLAY, memory write', async () => {
    const s1 = sessions()[0]!;
    expect(dj(s1).outcome.end).toBe('ACCEPTED');
    const rep = await verifyCycle(deps(h.db), s1.id);
    expect(fails(rep)).toEqual([]);
    for (const n of ['session row', 'transcript chain', 'tool root', 'prompt version', 'memory digest', 'request bytes', 'tool outputs', 'validation re-run', 'loop replay', 'session decision', 'memory write', 'engine policy', 'policy']) {
      expect(status(rep, n), n).toBe('PASS');
    }
    expect(rep.checks.find((c) => c.name === 'memory write')?.detail).toMatch(/memory event hash/);
    expect(rep.checks.find((c) => c.name === 'LLM call')?.detail).toMatch(/not re-run: the session loop was replayed with a scripted provider/);
  }, 60_000);

  it('owner-signing label: the run records manual; a run marked auto must carry COSIGN:AUTO (stored COSIGN → FAIL)', async () => {
    const s1 = sessions()[0]!;
    const params = JSON.parse((h.db.prepare('SELECT params_json FROM runs WHERE id = ?').get(RUN) as { params_json: string }).params_json) as { agent: { ownerSigning?: string } };
    expect(params.agent.ownerSigning).toBe('manual');
    const db = clone(h.db);
    params.agent.ownerSigning = 'auto';
    db.prepare('UPDATE runs SET params_json = ? WHERE id = ?').run(JSON.stringify(params), RUN);
    const rep = await verifyCycle(deps(db), s1.id);
    expect(status(rep, 'policy')).toBe('FAIL');
    expect(rep.checks.find((c) => c.name === 'policy')?.detail).toMatch(/expected "COSIGN:AUTO" vs stored "COSIGN"/);
  }, 60_000);

  it('session 2 (a rejected PROPOSE, then HOLD) verifies: both validations re-run', async () => {
    const s2 = sessions()[1]!;
    expect(dj(s2).outcome.end).toBe('HOLD');
    const rep = await verifyCycle(deps(h.db), s2.id);
    expect(fails(rep)).toEqual([]);
    expect(rep.checks.find((c) => c.name === 'validation re-run')?.detail).toMatch(/REJECTED, ACCEPTED/);
  }, 60_000);

  it('rule fires of the agent rule verify', async () => {
    const fire = rows.find((r) => dj(r).kind === 'rule-fire');
    if (!fire) return;
    const rep = await verifyCycle(deps(h.db), fire.id);
    expect(fails(rep)).toEqual([]);
  }, 60_000);

  it('tampering with a transcript record FAILs the chain', async () => {
    const s1 = sessions()[0]!;
    const sid = dj(s1).sessionId as string;
    const db = clone(h.db);
    const st = db.prepare(`SELECT idx, content_json FROM session_steps WHERE session_id = ? AND kind = 'validation' LIMIT 1`).get(sid) as { idx: number; content_json: string };
    const rec = JSON.parse(st.content_json);
    rec.codes = ['TAMPERED'];
    db.prepare('UPDATE session_steps SET content_json = ? WHERE session_id = ? AND idx = ?').run(jcs(rec), sid, st.idx);
    const rep = await verifyCycle(deps(db), s1.id);
    expect(status(rep, 'transcript chain')).toBe('FAIL');
    expect(rep.pass).toBe(false);
  }, 60_000);

  it('a tool output that does not recompute FAILs (even with every stored hash made consistent)', async () => {
    const s1 = sessions()[0]!;
    const sid = dj(s1).sessionId as string;
    const db = clone(h.db);
    const steps = db.prepare('SELECT idx, content_json FROM session_steps WHERE session_id = ? ORDER BY idx').all(sid) as Array<{ idx: number; content_json: string }>;
    const records = steps.map((x) => JSON.parse(x.content_json) as TranscriptRecord);
    const i = records.findIndex((r) => r.type === 'tool' && !r.terminal);
    expect(i).toBeGreaterThan(0);
    const t = records[i] as Extract<TranscriptRecord, { type: 'tool' }>;
    t.output = t.output.replace(/\d/, (d) => String((Number(d) + 1) % 10));
    t.outputHash = sha256Hex(t.output);
    const cj = jcs(t);
    db.prepare('UPDATE session_steps SET content_json = ?, content_hash = ? WHERE session_id = ? AND idx = ?').run(cj, sha256Hex(cj), sid, i);
    db.prepare('UPDATE llm_sessions SET transcript_hash = ? WHERE id = ?').run(chainHead(sid, records), sid);
    const rep = await verifyCycle(deps(db), s1.id);
    expect(status(rep, 'tool outputs')).toBe('FAIL');
    expect(status(rep, 'loop replay')).toBe('FAIL');
    expect(rep.pass).toBe(false);
  }, 60_000);

  it('a tampered raw model response (private sidecar) FAILs the loop replay', async () => {
    const s1 = sessions()[0]!;
    const sid = dj(s1).sessionId as string;
    const db = clone(h.db);
    const st = db.prepare(`SELECT idx, args_json FROM session_steps WHERE session_id = ? AND kind = 'model' AND args_json IS NOT NULL ORDER BY idx LIMIT 1`).get(sid) as { idx: number; args_json: string };
    const a = JSON.parse(st.args_json);
    const tu = a.content.find((b: { type: string }) => b.type === 'tool_use');
    tu.input = { ...tu.input, target: { legs: [{ pool: 'POOL_3', widthPct: 2.4, fracNav: 0.1 }], idleUsdShare: null } };
    a.raw = a.content;
    db.prepare('UPDATE session_steps SET args_json = ? WHERE session_id = ? AND idx = ?').run(jcs(a), sid, st.idx);
    const rep = await verifyCycle(deps(db), s1.id);
    expect(status(rep, 'loop replay')).toBe('FAIL');
    expect(rep.pass).toBe(false);
  }, 60_000);

  it('a session whose tools ran through the Hedera Agent Kit plugin replays through the same runner', async () => {
    const h2 = agentHistory(4);
    const loop = AgentLoop.create(
      agentOpts(h2, 'verify-agent-kit', { decider: 'agent', provider: new SessionScriptProvider(agentPlan(8)), policyEngine: testEngine(onceEngineSim()), invoker: 'agent-kit' }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000, perActionMaxUsd: 50 })),
    );
    await loop.runWindow(RUN_START, RUN_START + HOUR);
    const s = rowsOf(h2.db, 'verify-agent-kit').find((r) => dj(r).kind === 'session')!;
    const steps = h2.db.prepare('SELECT content_json FROM session_steps WHERE session_id = ? AND idx = 0').get(dj(s).sessionId) as { content_json: string };
    expect(JSON.parse(steps.content_json).toolRunner).toMatch(/^agent-kit/);
    const rep = await verifyCycle(deps(h2.db), s.id);
    expect(fails(rep)).toEqual([]);
    expect(status(rep, 'loop replay')).toBe('PASS');
  }, 60_000);

  it('a tampered memory event FAILs the chain and the memory write', async () => {
    const s1 = sessions()[0]!;
    const db = clone(h.db);
    const ev = db.prepare(`SELECT seq, payload_json FROM memory_events WHERE run_id = ? AND actor = 'agent' ORDER BY seq LIMIT 1`).get(RUN) as { seq: number; payload_json: string };
    const p = JSON.parse(ev.payload_json);
    p.text = 'tampered plan';
    db.prepare('UPDATE memory_events SET payload_json = ? WHERE run_id = ? AND seq = ?').run(jcs(p), RUN, ev.seq);
    const rep = await verifyCycle(deps(db), s1.id);
    expect(status(rep, 'memory chain')).toBe('FAIL');
    expect(rep.pass).toBe(false);
  }, 60_000);
});
