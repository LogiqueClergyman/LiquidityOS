import { describe, expect, it } from 'vitest';
import type { Claim, MemoryOps } from '../../src/agentic/contract.ts';
import { applyMemoryOps, textProblem, type OpsCtx } from '../../src/agentic/memory/ops.ts';
import { evaluateClaim, maintainClaims, noteStatus } from '../../src/agentic/memory/claims.ts';
import { activeRules, maintainRules, recordRuleFire, registerRule, retireRule } from '../../src/agentic/memory/rules.ts';
import { addOwnerNote, ownerClear, ownerRetire, pinNote, seedNotes } from '../../src/agentic/memory/owner.ts';
import type { MemoryStore } from '../../src/agentic/memory/store.ts';
import { DAY, H, RULE, T0, episode, newStore, seedGraded } from './memory-fixture.ts';

const TLATE = T0 + 40 * DAY;

const claim = (over: Partial<Claim> = {}): Claim => ({
  metric: 'meanRegretUsd',
  filter: { trigger: null, family: null, incentiveTrend: null, volRegime: null, epochPhase: null },
  op: '<=',
  threshold: 100,
  minN: 20,
  window: 100,
  ...over,
});

const ops = (over: Partial<MemoryOps> = {}): MemoryOps => ({ plan: null, hypotheses: [], notes: [], retireRule: null, ...over });

const note = (over: Partial<MemoryOps['notes'][number]> = {}): MemoryOps['notes'][number] => ({
  kind: 'LESSON',
  text: 'Wider bands on POOL_3 beat HOLD after OUT_OF_RANGE triggers',
  tags: ['range'],
  evidence: ['D1'],
  claim: null,
  supersedes: null,
  confidence: 'medium',
  ...over,
});

function ctx(sessionSeq = 41, over: Partial<OpsCtx> = {}): OpsCtx {
  return { sessionSeq, sessionId: `run-test:S${sessionSeq}`, t: TLATE, visibleIds: null, sessionNumbers: [3.8, 1.07], anonymized: true, ...over };
}

function graded(): MemoryStore {
  const s = newStore();
  seedGraded(s, 40);
  return s;
}

describe('text checks', () => {
  it('leak denylist and numbers rule', () => {
    const nums = [3.8, 1.07];
    expect(textProblem('POOL_3 regret 3.8 over 20 sessions, D117 and R2', nums)).toBeNull();
    expect(textProblem('HBAR fell', nums)).toMatch(/^LEAK_TOKEN/);
    expect(textProblem('SaucerSwap pool', nums)).toMatch(/^LEAK_/);
    expect(textProblem('see 0.0.731861', nums)).toMatch(/^LEAK_/);
    expect(textProblem('on 2025-11-02', nums)).toMatch(/^LEAK_/);
    expect(textProblem('back in 2024 it worked', nums)).toBe('LEAK_YEAR');
    expect(textProblem('after epoch 57', nums)).toBe('LEAK_EPOCH_NUMBER');
    expect(textProblem('ts 1760000000', nums)).toMatch(/^LEAK_/);
    expect(textProblem('price was 0.1734', nums)).toBe('NUMBER_NOT_FROM_SESSION_0.1734');
    expect(textProblem('v2:2 range', nums)).toMatch(/^LEAK_POOL/);
  });
});

describe('applyMemoryOps', () => {
  it('accepts valid ops and records events with a write hash', () => {
    const s = graded();
    const view = s.viewAt(TLATE);
    const before = s.head().seq;
    const r = applyMemoryOps(s, view, ops({ plan: { text: 'Hold POOL_1; revisit POOL_3', reviewAfterSessions: 5 }, notes: [note()], hypotheses: [{ op: 'open', ref: null, claim: claim(), text: 'regret stays small' }] }), ctx());
    expect(r.rejected).toEqual([]);
    expect(r.accepted.map((a) => a.ref)).toEqual(['P', 'H1', 'N1']);
    expect(r.writeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.head().seq).toBe(before + 3);
    expect(s.verifyChain().ok).toBe(true);
  });

  it('null ops → nothing, writeHash null', () => {
    const s = graded();
    expect(applyMemoryOps(s, s.viewAt(TLATE), null, ctx())).toEqual({ accepted: [], rejected: [], writeHash: null });
  });

  it('truth table of rejections (decision never blocked)', () => {
    const s = graded();
    const view = s.viewAt(TLATE);
    const cases: Array<[MemoryOps, string]> = [
      [ops({ plan: { text: 'x'.repeat(241), reviewAfterSessions: 5 } }), 'TEXT_TOO_LONG'],
      [ops({ plan: { text: 'ok plan', reviewAfterSessions: 2 } }), 'REVIEW_AFTER_RANGE'],
      [ops({ plan: { text: 'HBAR heavy plan', reviewAfterSessions: 5 } }), 'LEAK_TOKEN_NAME'],
      [ops({ notes: [note({ evidence: [] })] }), 'EVIDENCE_COUNT'],
      [ops({ notes: [note({ evidence: ['D999'] })] }), 'EVIDENCE_NOT_VISIBLE_D999'],
      [ops({ notes: [note({ evidence: ['X1'] })] }), 'EVIDENCE_ID'],
      [ops({ notes: [note({ tags: ['bogus' as never] })] }), 'TAGS'],
      [ops({ notes: [note({ kind: 'RULE' as never })] }), 'NOTE_KIND'],
      [ops({ notes: [note({ claim: claim({ minN: 10 }) })] }), 'CLAIM_MIN_N'],
      [ops({ notes: [note({ claim: claim({ window: 501 }) })] }), 'CLAIM_WINDOW'],
      [ops({ notes: [note({ claim: claim({ filter: { ...claim().filter, family: 'POOL_9_RANGE' } }) })] }), 'CLAIM_FAMILY'],
      [ops({ notes: [note({ supersedes: 'N77' })] }), 'SUPERSEDES_INVALID'],
      [ops({ notes: [note({ text: 'band at 0.1734' })] }), 'NUMBER_NOT_FROM_SESSION_0.1734'],
      [ops({ hypotheses: [{ op: 'open', ref: null, claim: null, text: null }] }), 'CLAIM_MISSING'],
      [ops({ hypotheses: [{ op: 'close', ref: 'H9', claim: null, text: null }] }), 'HYP_NOT_OPEN'],
      [ops({ retireRule: 'R5' }), 'RULE_NOT_ACTIVE'],
    ];
    for (const [o, reason] of cases) {
      const r = applyMemoryOps(s, view, o, ctx());
      expect(r.rejected.map((x) => x.reason), reason).toEqual([reason]);
      expect(r.accepted).toEqual([]);
      expect(r.writeHash).toBeNull();
    }
    // visibleIds restricts evidence to ids shown in the session
    const r = applyMemoryOps(s, view, ops({ notes: [note({ evidence: ['D2'] })] }), ctx(41, { visibleIds: new Set(['D1']) }));
    expect(r.rejected[0]?.reason).toBe('EVIDENCE_NOT_SHOWN_D2');
    // non-anonymized run skips the denylist
    expect(applyMemoryOps(s, view, ops({ notes: [note({ text: 'HBAR side' })] }), ctx(41, { anonymized: false })).accepted).toHaveLength(1);
  });

  it('evidence from this session and future evidence are rejected', () => {
    const s = newStore();
    s.appendEpisode(episode({ ts: T0, sessionN: 1 }));
    s.appendEpisode(episode({ ts: T0 + H, sessionN: 2, sessionId: 'run-test:S2' }));
    const view = s.viewAt(T0 + H);
    const r = applyMemoryOps(s, view, ops({ notes: [note({ evidence: ['D2'] })] }), ctx(2, { t: T0 + H }));
    expect(r.rejected[0]?.reason).toBe('EVIDENCE_FROM_THIS_SESSION_D2');
    const early = s.viewAt(T0);
    expect(applyMemoryOps(s, early, ops({ notes: [note({ evidence: ['D2'] })] }), ctx(2, { t: T0 })).rejected[0]?.reason).toBe('EVIDENCE_NOT_VISIBLE_D2');
  });

  it('per-session rate limits', () => {
    const s = graded();
    const view = s.viewAt(TLATE);
    const r = applyMemoryOps(
      s,
      view,
      ops({
        notes: [note(), note({ text: 'second note' }), note({ text: 'third note' })],
        hypotheses: [
          { op: 'open', ref: null, claim: claim(), text: null },
          { op: 'open', ref: null, claim: claim({ threshold: 50 }), text: null },
          { op: 'open', ref: null, claim: claim({ threshold: 40 }), text: null },
        ],
      }),
      ctx(),
    );
    expect(r.accepted).toHaveLength(4);
    expect(r.rejected).toEqual([
      { op: 'hypothesis[2]', ref: null, reason: 'RATE_LIMIT' },
      { op: 'note[2]', ref: null, reason: 'RATE_LIMIT' },
    ]);
  });

  it('duplicate-claim cooldown (20 sessions) and caps', () => {
    const s = graded();
    applyMemoryOps(s, s.viewAt(TLATE), ops({ notes: [note({ claim: claim() })] }), ctx(41));
    const t2 = TLATE + H;
    expect(applyMemoryOps(s, s.viewAt(t2), ops({ notes: [note({ claim: claim() })] }), ctx(50, { t: t2 })).rejected[0]?.reason).toBe('DUPLICATE_CLAIM');
    expect(applyMemoryOps(s, s.viewAt(t2), ops({ hypotheses: [{ op: 'open', ref: null, claim: claim(), text: null }] }), ctx(60, { t: t2 })).rejected[0]?.reason).toBe('DUPLICATE_CLAIM');
    expect(applyMemoryOps(s, s.viewAt(t2), ops({ notes: [note({ claim: claim() })] }), ctx(61, { t: t2 })).accepted).toHaveLength(1);

    // hypothesis cap 3
    const h = graded();
    for (let i = 0; i < 3; i += 1) applyMemoryOps(h, h.viewAt(TLATE), ops({ hypotheses: [{ op: 'open', ref: null, claim: claim({ threshold: i + 1 }), text: null }] }), ctx(41 + i));
    expect(applyMemoryOps(h, h.viewAt(TLATE), ops({ hypotheses: [{ op: 'open', ref: null, claim: claim({ threshold: 9 }), text: null }] }), ctx(45)).rejected[0]?.reason).toBe('HYP_CAP');
    // close then open in the same session frees a slot
    const r = applyMemoryOps(h, h.viewAt(TLATE), ops({ hypotheses: [{ op: 'close', ref: 'H1', claim: null, text: null }, { op: 'open', ref: null, claim: claim({ threshold: 9 }), text: null }] }), ctx(46));
    expect(r.rejected).toEqual([]);

    // note cap 30
    const n = graded();
    for (let i = 0; i < 15; i += 1) applyMemoryOps(n, n.viewAt(TLATE), ops({ notes: [note({ text: `note a${i}` }), note({ text: `note b${i}` })] }), ctx(41 + i));
    expect(applyMemoryOps(n, n.viewAt(TLATE), ops({ notes: [note({ text: 'one too many' })] }), ctx(60)).rejected[0]?.reason).toBe('NOTE_CAP');
    expect(applyMemoryOps(n, n.viewAt(TLATE), ops({ notes: [note({ text: 'replacement', supersedes: 'N1' })] }), ctx(60)).accepted).toHaveLength(1);
  });
});

describe('claims', () => {
  it('SUPPORTED / REFUTED / INCONCLUSIVE / UNTESTED', () => {
    const s = graded(); // regret7 = |real| + 1 ∈ [1, 7]
    const v = s.viewAt(TLATE);
    expect(evaluateClaim(v, claim({ op: '<=', threshold: 100 })).status).toBe('SUPPORTED');
    expect(evaluateClaim(v, claim({ op: '>=', threshold: 100 })).status).toBe('REFUTED');
    const mean = evaluateClaim(v, claim()).value as number;
    expect(evaluateClaim(v, claim({ op: '>=', threshold: mean })).status).toBe('INCONCLUSIVE');
    expect(evaluateClaim(v, claim({ minN: 50 })).status).toBe('UNTESTED');
    expect(evaluateClaim(v, claim({ filter: { ...claim().filter, family: 'POOL_1_RANGE' } }))).toMatchObject({ status: 'UNTESTED', n: 0, value: null });
    expect(evaluateClaim(v, claim({ metric: 'executeMeanVsHoldUsd' })).n).toBe(20);
    // deterministic CI
    expect(evaluateClaim(v, claim()).ci90).toEqual(evaluateClaim(s.viewAt(TLATE), claim()).ci90);
    // nothing graded yet at the start → UNTESTED
    expect(evaluateClaim(s.viewAt(T0 + DAY), claim()).status).toBe('UNTESTED');
  });

  it('expiry by session counter; SUPPORTED notes renew', () => {
    const s = graded();
    applyMemoryOps(s, s.viewAt(TLATE), ops({ notes: [note({ claim: claim() }), note({ text: 'no claim' })], hypotheses: [{ op: 'open', ref: null, claim: claim({ threshold: 2 }), text: null }] }), ctx(41));
    expect(maintainClaims(s, 70, TLATE)).toBe(0);
    expect(maintainClaims(s, 71, TLATE)).toBe(1); // hypothesis (41 + 30)
    expect(s.viewAt(TLATE).hypotheses.get('H1')?.closeReason).toBe('EXPIRED');
    expect(maintainClaims(s, 81, TLATE)).toBe(2); // notes (41 + 40)
    const v = s.viewAt(TLATE);
    expect(v.notes.get('N1')).toMatchObject({ version: 2, state: 'active', expiresSession: 121 });
    expect(v.notes.get('N2')).toMatchObject({ state: 'retired', retiredReason: 'EXPIRED' });
    expect(noteStatus(v, v.notes.get('N2')!).status).toBe('EXPIRED');
    expect(maintainClaims(s, 81, TLATE)).toBe(0); // idempotent
  });
});

describe('rules', () => {
  const ctxR = (t: number, n = 41) => ({ t, sessionId: `run-test:S${n}`, sessionN: n });

  it('registers with default/max expiry, caps, replacement and retire', () => {
    const s = newStore();
    const r1 = registerRule(s, RULE, ctxR(T0));
    expect(r1).toMatchObject({ ok: true, id: 'R1', version: 1, expiresTs: T0 + 48 * H });
    expect(registerRule(s, { ...RULE, pool: 'v2:9', expiresInH: 80 }, ctxR(T0))).toEqual({ ok: false, reason: 'EXPIRY_GT_72H' });
    const r2 = registerRule(s, { ...RULE, pool: 'v2:9', expiresInH: 72 }, ctxR(T0));
    expect(r2).toMatchObject({ ok: true, id: 'R2', expiresTs: T0 + 72 * H });
    const r3 = registerRule(s, { ...RULE, widthPct: 2.4 }, ctxR(T0 + H));
    expect(r3).toMatchObject({ ok: true, id: 'R1', version: 2 });
    expect(activeRules(s.viewAt(T0 + H), T0 + H).map((a) => `${a.id}v${a.version}`)).toEqual(['R1v2', 'R2v1']);
    expect(retireRule(s, 'R2', ctxR(T0 + 2 * H))).toEqual({ ok: true });
    expect(retireRule(s, 'R2', ctxR(T0 + 2 * H))).toMatchObject({ ok: false });
    expect(activeRules(s.viewAt(T0 + 2 * H), T0 + 2 * H).map((a) => a.id)).toEqual(['R1']);
  });

  it('cap of 3 active rules (synthetic log: three rules on one pool)', () => {
    const s2 = newStore();
    for (const id of ['R1', 'R2', 'R3']) s2.appendRule(T0, null, { id, version: 1, rule: RULE, createdTs: T0, expiresTs: T0 + 48 * H, sessionN: 1 });
    expect(activeRules(s2.viewAt(T0), T0)).toHaveLength(3);
    expect(registerRule(s2, { ...RULE, pool: 'v2:9' }, ctxR(T0 + H))).toEqual({ ok: false, reason: 'RULE_CAP' });
  });

  it('expires and is recorded by maintenance', () => {
    const s = newStore();
    registerRule(s, { ...RULE, expiresInH: 6 }, ctxR(T0));
    expect(activeRules(s.viewAt(T0 + 5 * H), T0 + 5 * H)[0]?.status).toBe('ACTIVE');
    expect(activeRules(s.viewAt(T0 + 6 * H), T0 + 6 * H)).toEqual([]);
    expect(maintainRules(s, T0 + 6 * H)).toBe(1);
    expect(maintainRules(s, T0 + 6 * H)).toBe(0);
    expect((s.db.prepare('SELECT status FROM mem_rules').get() as { status: string }).status).toBe('EXPIRED');
  });

  it('auto-suspends on last-5 mean net < 0', () => {
    const s = newStore();
    registerRule(s, RULE, ctxR(T0));
    const nets = [2, -1, -1, -1, 1.5];
    let last: unknown;
    nets.forEach((n, i) => (last = recordRuleFire(s, { ruleId: 'R1', t: T0 + (i + 1) * H, netVsHoldUsd: n, regretUsd: 0, bufferUsd: 1 })));
    expect(last).toEqual({ ok: true, suspended: null }); // mean = 0.1
    expect(recordRuleFire(s, { ruleId: 'R1', t: T0 + 7 * H, netVsHoldUsd: -1, regretUsd: 0, bufferUsd: 1 })).toEqual({ ok: true, suspended: 'LAST5_NET_NEGATIVE' });
    const a = activeRules(s.viewAt(T0 + 8 * H), T0 + 8 * H)[0];
    expect(a).toMatchObject({ status: 'SUSPENDED', firesTotal: 6, fires24h: 6, netVsHoldUsd: -0.5 });
  });

  it('auto-suspends on 2 consecutive fires with regret > 2x buffer', () => {
    const s = newStore();
    registerRule(s, RULE, ctxR(T0));
    expect(recordRuleFire(s, { ruleId: 'R1', t: T0 + H, netVsHoldUsd: 1, regretUsd: 3, bufferUsd: 1 })).toEqual({ ok: true, suspended: null });
    expect(recordRuleFire(s, { ruleId: 'R1', t: T0 + 2 * H, netVsHoldUsd: 1, regretUsd: 2, bufferUsd: 1 })).toEqual({ ok: true, suspended: null });
    expect(recordRuleFire(s, { ruleId: 'R1', t: T0 + 3 * H, netVsHoldUsd: 1, regretUsd: 2.5, bufferUsd: 1 })).toEqual({ ok: true, suspended: null });
    expect(recordRuleFire(s, { ruleId: 'R1', t: T0 + 4 * H, netVsHoldUsd: 1, regretUsd: 2.1, bufferUsd: 1 })).toEqual({ ok: true, suspended: 'REGRET_GT_2X_BUFFER' });
    expect(recordRuleFire(s, { ruleId: 'R9', t: T0 + 4 * H })).toEqual({ ok: false, reason: 'UNKNOWN_RULE' });
  });

  it('agent retire via memory ops', () => {
    const s = graded();
    registerRule(s, RULE, ctxR(TLATE - H, 40));
    const r = applyMemoryOps(s, s.viewAt(TLATE), ops({ retireRule: 'R1' }), ctx());
    expect(r.accepted).toEqual([{ op: 'retireRule', ref: 'R1' }]);
    expect(r.writeHash).not.toBeNull();
    expect(activeRules(s.viewAt(TLATE), TLATE)).toEqual([]);
  });
});

describe('owner ops', () => {
  it('note, pin/unpin, retire, clear by kind, seed', () => {
    const s = graded();
    const a = addOwnerNote(s, TLATE, 'Never more than a quarter of NAV in POOL_4');
    expect(a.ok && a.event.actor).toBe('owner');
    expect(addOwnerNote(s, TLATE, 'HBAR only')).toMatchObject({ ok: false });
    expect(pinNote(s, TLATE, 'N1').ok).toBe(true);
    expect(pinNote(s, TLATE, 'N1')).toMatchObject({ ok: false, reason: 'ALREADY_PINNED' });
    expect(s.viewAt(TLATE).notes.get('N1')?.state).toBe('pinned');
    expect(pinNote(s, TLATE, 'N1', false).ok).toBe(true);
    seedNotes(s, TLATE, [{ text: 'seeded lesson' }]);
    expect(s.viewAt(TLATE).notes.get('N2')?.tier).toBe('seed');
    expect(ownerRetire(s, TLATE, 'N2').ok).toBe(true);
    expect(ownerRetire(s, TLATE, 'N2')).toMatchObject({ ok: false });
    s.appendPlan(TLATE, null, { text: 'plan', reviewAfterSessions: 5, sessionN: 41 });
    expect(ownerRetire(s, TLATE, 'P').ok).toBe(true);
    expect(s.viewAt(TLATE).plan).toBeNull();
    registerRule(s, RULE, { t: TLATE, sessionId: null, sessionN: 41 });
    expect(ownerClear(s, TLATE, 'rules').ok).toBe(true);
    const v = s.viewAt(TLATE);
    expect(activeRules(v, TLATE)).toEqual([]);
    expect(v.notes.get('N1')?.state).toBe('active'); // notes untouched by a rules clear
    expect(v.episodes).toHaveLength(40);
    ownerClear(s, TLATE, 'notes');
    expect(s.viewAt(TLATE).notes.get('N1')?.state).toBe('retired');
    expect(s.verifyChain().ok).toBe(true);
  });
});
