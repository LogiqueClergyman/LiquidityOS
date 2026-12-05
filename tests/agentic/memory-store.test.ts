import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../../src/store/db.ts';
import { GENESIS_HASH, MemoryStore, reduceEvents } from '../../src/agentic/memory/store.ts';
import { addOwnerNote, ownerClear, ownerRetire, pinNote, seedNotes } from '../../src/agentic/memory/owner.ts';
import { registerRule, recordRuleFire } from '../../src/agentic/memory/rules.ts';
import { DAY, H, RULE, T0, dumpCaches, episode, memDb, newStore, seedGraded } from './memory-fixture.ts';

const MEM_TABLES = ['llm_sessions', 'session_steps', 'memory_events', 'mem_episodes', 'mem_notes', 'mem_rules'];

describe('migration 7', () => {
  it('creates the memory tables on a fresh DB (version 7)', () => {
    const db = memDb();
    const v = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(v.version).toBeGreaterThanOrEqual(7);
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of MEM_TABLES) expect(names).toContain(t);
  });

  it('applies on top of a version-6 DB without touching existing rows', () => {
    const db = new Database(':memory:');
    migrate(db);
    for (const t of MEM_TABLES) db.exec(`DROP TABLE ${t}`);
    db.prepare('UPDATE schema_version SET version = 6').run();
    db.prepare('INSERT INTO fetch_state (key, value, updated_at) VALUES (?, ?, ?)').run('k', 'v', 1);
    migrate(db);
    expect((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version).toBe(7);
    expect((db.prepare('SELECT value FROM fetch_state WHERE key = ?').get('k') as { value: string }).value).toBe('v');
    migrate(db); // idempotent
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of MEM_TABLES) expect(names).toContain(t);
  });
});

describe('MemoryStore chain', () => {
  it('starts empty at genesis and chains hashes', () => {
    const s = newStore();
    expect(s.head()).toEqual({ seq: 0, hash: GENESIS_HASH });
    const e1 = s.appendEpisode(episode({ ts: T0 }));
    const e2 = s.appendEpisode(episode({ ts: T0 + H, sessionN: 2 }));
    expect(e1.ref).toBe('D1');
    expect(e2.ref).toBe('D2');
    expect(e1.prevHash).toBe(GENESIS_HASH);
    expect(e2.prevHash).toBe(e1.hash);
    expect(s.head()).toEqual({ seq: 2, hash: e2.hash });
    expect(s.verifyChain()).toEqual({ ok: true, n: 2, head: e2.hash });
  });

  it('detects tampering (payload, hash, deletion)', () => {
    const s = newStore();
    seedGraded(s, 5);
    expect(s.verifyChain().ok).toBe(true);
    const row = s.db.prepare('SELECT payload_json FROM memory_events WHERE run_id = ? AND seq = 3').get(s.runId) as { payload_json: string };
    s.db.prepare('UPDATE memory_events SET payload_json = ? WHERE run_id = ? AND seq = 3').run(row.payload_json.replace('HEARTBEAT', 'HEARTBEAX'), s.runId);
    const r = s.verifyChain();
    expect(r).toMatchObject({ ok: false, seq: 3, reason: 'HASH_MISMATCH' });

    const s2 = newStore();
    seedGraded(s2, 3);
    s2.db.prepare('DELETE FROM memory_events WHERE run_id = ? AND seq = 2').run(s2.runId);
    expect(s2.verifyChain()).toMatchObject({ ok: false, reason: 'SEQ_GAP' });

    const s3 = newStore();
    seedGraded(s3, 3);
    s3.db.prepare("UPDATE memory_events SET payload_json = ' ' || payload_json WHERE run_id = ? AND seq = 1").run(s3.runId);
    expect(s3.verifyChain()).toMatchObject({ ok: false, seq: 1, reason: 'NOT_CANONICAL' });
  });

  it('keeps runs separate', () => {
    const db = memDb();
    const a = new MemoryStore(db, 'A');
    const b = new MemoryStore(db, 'B');
    a.appendEpisode(episode({ ts: T0 }));
    expect(b.head().seq).toBe(0);
    expect(b.nextId('D')).toBe('D1');
    expect(a.nextId('D')).toBe('D2');
  });
});

describe('caches', () => {
  it('rebuild() reproduces the caches exactly', () => {
    const s = newStore();
    seedGraded(s, 12);
    s.appendNote(T0 + 50 * H, 'run-test:S13', { kind: 'LESSON', tier: 'agent', text: 'Prefer wider bands on POOL_3', tags: ['range'], evidence: ['D1'], claim: null, supersedes: null, confidence: 'low', sessionN: 13, expiresSession: 53 });
    s.appendNote(T0 + 51 * H, 'run-test:S14', { kind: 'LESSON', tier: 'agent', text: 'v2 of the band lesson', tags: ['range'], evidence: ['D2'], claim: null, supersedes: 'N1', confidence: 'low', sessionN: 14, expiresSession: 54 });
    addOwnerNote(s, T0 + 52 * H, 'Keep POOL_4 below a quarter of NAV');
    pinNote(s, T0 + 52 * H, 'N3');
    seedNotes(s, T0 + 52 * H, [{ text: 'seeded owner note' }]);
    s.appendHypothesis(T0 + 52 * H, 'run-test:S14', {
      claim: { metric: 'meanRegretUsd', filter: { trigger: null, family: null, incentiveTrend: null, volRegime: null, epochPhase: null }, op: '<=', threshold: 5, minN: 20, window: 100 },
      text: 'regret is small',
      sessionN: 14,
      expiresSession: 44,
    });
    s.appendPlan(T0 + 52 * H, 'run-test:S14', { text: 'hold', reviewAfterSessions: 5, sessionN: 14 });
    const reg = registerRule(s, RULE, { t: T0 + 53 * H, sessionId: 'run-test:S15', sessionN: 15 });
    expect(reg.ok).toBe(true);
    recordRuleFire(s, { ruleId: 'R1', t: T0 + 54 * H, netVsHoldUsd: 1.5, regretUsd: 0.2, bufferUsd: 1 });
    registerRule(s, { ...RULE, widthPct: 2.4 }, { t: T0 + 55 * H, sessionId: 'run-test:S16', sessionN: 16 }); // replaces → R1 v2
    ownerRetire(s, T0 + 56 * H, 'H1');
    const before = dumpCaches(s.db, s.runId);
    s.rebuild();
    expect(dumpCaches(s.db, s.runId)).toEqual(before);
    const c = before as { notes: Array<{ id: string; owner_state: string }>; rules: Array<{ id: string; version: number; status: string; fires_total: number }> };
    expect(c.notes.find((n) => n.id === 'N1')?.owner_state).toBe('retired');
    expect(c.notes.find((n) => n.id === 'N3')?.owner_state).toBe('pinned');
    expect(c.rules).toMatchObject([
      { id: 'R1', version: 1, status: 'RETIRED', fires_total: 1 },
      { id: 'R1', version: 2, status: 'ACTIVE', fires_total: 0 },
    ]);
  });

  it('episodes cache holds day-1 and day-7 outcomes', () => {
    const s = newStore();
    seedGraded(s, 2);
    const rows = s.db.prepare('SELECT id, matured1, matured7, real1, real7, regret7, dev_vs_engine7, exited7, h1_end - ts AS h1, h7_end - ts AS h7 FROM mem_episodes ORDER BY id').all();
    expect(rows).toMatchObject([
      { id: 'D1', matured1: 1, matured7: 1, h1: DAY, h7: 7 * DAY, exited7: 1 },
      { id: 'D2', matured1: 1, matured7: 1, exited7: 0 },
    ]);
  });
});

describe('views (no lookahead)', () => {
  it('outcomes are invisible before their horizon end', () => {
    const s = newStore();
    s.appendEpisode(episode({ ts: T0 }));
    s.appendOutcome({ id: 'D1', day: 1, realUsd: 1, regretUsd: 0, pct: 0.5, devVsEngineUsd: null, best: null, exited: null, incRatio: null, feeRatio: null });
    s.appendOutcome({ id: 'D1', day: 7, realUsd: 2, regretUsd: 0, pct: 0.5, devVsEngineUsd: 0, best: null, exited: false, incRatio: 1, feeRatio: 1 });
    expect(s.viewAt(T0 + DAY - 1).episodes[0]?.out1).toBeNull();
    expect(s.viewAt(T0 + DAY).episodes[0]?.out1?.realUsd).toBe(1);
    expect(s.viewAt(T0 + 7 * DAY - 1).episodes[0]?.out7).toBeNull();
    expect(s.viewAt(T0 + 7 * DAY).episodes[0]?.out7?.realUsd).toBe(2);
    expect(s.viewAt(T0 - 1).episodes).toHaveLength(0);
  });

  it('a frozen view ignores events appended after the freeze', () => {
    const s = newStore();
    s.appendEpisode(episode({ ts: T0 }));
    const head = s.head();
    s.appendEpisode(episode({ ts: T0, sessionN: 2 }));
    expect(s.viewAt(T0, head.seq).episodes).toHaveLength(1);
    expect(s.viewAt(T0, head.seq).head).toEqual(head);
    expect(reduceEvents(s.runId, s.events(), T0).episodes).toHaveLength(2);
  });

  it('CLEAR sets a floor; history stays', () => {
    const s = newStore();
    seedGraded(s, 3);
    addOwnerNote(s, T0 + 30 * DAY, 'owner note');
    const n = s.head().seq;
    ownerClear(s, T0 + 30 * DAY, 'all');
    const v = s.viewAt(T0 + 31 * DAY);
    expect(v.episodes).toHaveLength(0);
    expect([...v.notes.values()].every((x) => x.state === 'retired')).toBe(true);
    expect(s.events()).toHaveLength(n + 1);
    expect(s.verifyChain().ok).toBe(true);
    expect((s.db.prepare('SELECT COUNT(*) AS c FROM mem_episodes').get() as { c: number }).c).toBe(0);
  });
});
