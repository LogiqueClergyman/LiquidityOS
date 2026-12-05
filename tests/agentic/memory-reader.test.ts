import { describe, expect, it } from 'vitest';
import { leakScan, POOL_TO_ALIAS } from '../../src/agentic/session/anonymize.ts';
import { jcs } from '../../src/agentic/session/canonical.ts';
import { computeFingerprint, familyOf, fpDistance, tercile } from '../../src/agentic/memory/fingerprint.ts';
import { createMemoryReader } from '../../src/agentic/memory/reader.ts';
import { DIGEST_MAX_CHARS, renderDigest } from '../../src/agentic/memory/digest.ts';
import { prepareSession } from '../../src/agentic/memory/index.ts';
import { addOwnerNote } from '../../src/agentic/memory/owner.ts';
import { registerRule } from '../../src/agentic/memory/rules.ts';
import { DAY, H, RULE, T0, episode, newStore, seedGraded } from './memory-fixture.ts';

const TLATE = T0 + 40 * DAY;

describe('fingerprint', () => {
  it('buckets and distance are deterministic', () => {
    expect(tercile(1, [])).toBe('mid');
    expect(tercile(0.1, [1, 2, 3, 4, 5, 6])).toBe('low');
    expect(tercile(9, [1, 2, 3, 4, 5, 6])).toBe('high');
    const fp = computeFingerprint({
      inRange: { 'v2:2': true, 'v2:9': false },
      distToEdgePct: 0.3,
      sigma24hS: 5,
      sigma24hR: 1,
      priorSigmaS: [1, 2, 3],
      priorSigmaR: [1, 2, 3],
      hoursToEpoch: 10,
      incentiveChangePct: -20,
      mandateOk: true,
      engineFamily: 'HOLD',
      engineEdgeRatio: 1.5,
      trigger: ['OUT_OF_RANGE', 'HEARTBEAT', 'HEARTBEAT'],
    });
    expect(fp).toEqual({ inRange: 'some', dist: 'lt0.5', volS: 'high', volR: 'low', volRegime: 'high', epochPhase: 'lt12h', incentiveTrend: 'down', mandateOk: 'y', engine: 'HOLD', edge: '1to2', trig: 'HEARTBEAT|OUT_OF_RANGE' });
    const f = fp as unknown as Record<string, string>;
    expect(fpDistance(f, f)).toBe(0);
    expect(fpDistance(f, { ...f, volS: 'low' })).toBe(1);
    expect(fpDistance(f, { ...f, volS: 'mid' })).toBe(0.5);
    expect(fpDistance(f, { ...f, trig: 'HEARTBEAT' })).toBe(1);
  });

  it('families use the session anonymizer aliases', () => {
    expect(POOL_TO_ALIAS).toEqual({ 'v2:9': 'POOL_1', 'v1:160': 'POOL_2', 'v2:2': 'POOL_3', 'v1:156': 'POOL_4' });
    expect(familyOf('HOLD', null)).toBe('HOLD');
    expect(familyOf('PROPOSE', { legs: [] })).toBe('RESERVE');
    expect(familyOf('PROPOSE', { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.2 }, { pool: 'v1:156', widthPct: null, fracNav: 0.3 }] })).toBe('POOL_4_FULL');
    expect(familyOf('PROPOSE', { legs: [{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.2 }] })).toBe('POOL_3_RANGE');
  });
});

describe('MemoryReader', () => {
  const s = newStore();
  seedGraded(s, 40);
  const view = s.viewAt(TLATE);
  const fp = view.episodes[5]?.fp ?? null;
  const reader = createMemoryReader(view, { t: TLATE, sessionN: 41, fp });

  it('decisions: filters, sorts, limit ≤ 10, anonymized, ≤ 4000 chars', () => {
    const out = reader.decisions({ kind: null, action: 'EXECUTE', trigger: null, chosenFamily: 'POOL_3_RANGE', matured: true, minRegretUsd: null, sort: 'regret_desc', lookbackSessions: 200, limit: 50 }) as { c: string[]; r: unknown[][]; total: number };
    expect(out.r.length).toBeLessThanOrEqual(10);
    expect(out.total).toBe(20);
    const regrets = out.r.map((r) => r[out.c.indexOf('regret7Usd')] as number);
    expect([...regrets].sort((a, b) => b - a)).toEqual(regrets);
    const text = jcs(out);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(leakScan(text)).toEqual([]);
    expect(text).toContain('POOL_3');
    expect(text).not.toContain(String(T0));
  });

  it('decisions: similar = deterministic k-NN, ties by recency', () => {
    const q = { sort: 'similar', limit: 5 };
    const a = reader.decisions(q) as { c: string[]; r: unknown[][] };
    const b = createMemoryReader(s.viewAt(TLATE), { t: TLATE, sessionN: 41, fp }).decisions(q);
    expect(jcs(a)).toBe(jcs(b));
    const sims = a.r.map((r) => r[a.c.indexOf('sim')] as number);
    expect(sims[0]).toBe(0);
    expect([...sims].sort((x, y) => x - y)).toEqual(sims);
  });

  it('decision: concise and full; unknown id', () => {
    const c = reader.decision('D3', 'concise') as Record<string, unknown>;
    expect(c.id).toBe('D3');
    expect(c).not.toHaveProperty('pastJustification');
    const f = reader.decision('D3', 'full') as { pastJustification: { unverified: boolean; text: string } };
    expect(f.pastJustification.unverified).toBe(true);
    expect(leakScan(jcs(f))).toEqual([]);
    expect(reader.decision('D999', 'concise')).toMatchObject({ error: 'NOT_FOUND' });
  });

  it('stats: seeded CI deterministic, n < 10 → null', () => {
    const q = { metric: 'scorecard', groupBy: 'action', window: { lastGraded: null, lookbackSessions: null } };
    const a = reader.stats(q) as { c: string[]; r: unknown[][] };
    expect(jcs(a)).toBe(jcs(createMemoryReader(s.viewAt(TLATE), { t: TLATE, sessionN: 41, fp: null }).stats(q)));
    const row = a.r.find((r) => r[0] === 'EXECUTE' && r[1] === 'execVsHold7Usd') as unknown[];
    expect(row[2]).toBe(20);
    expect(row[3]).not.toBeNull();
    expect((row[4] as number) <= (row[3] as number) && (row[3] as number) <= (row[5] as number)).toBe(true);
    const small = reader.stats({ metric: 'regret', groupBy: 'none', window: { lastGraded: 5, lookbackSessions: null } }) as { r: unknown[][] };
    expect(small.r[0]?.[3]).toBeNull();
    expect(small.r[0]?.[6]).toBe(false);
  });

  it('nothing matured after t is visible (canary)', () => {
    const s2 = newStore();
    s2.appendEpisode(episode({ ts: T0 }));
    s2.appendOutcome({ id: 'D1', day: 1, realUsd: 123.45, regretUsd: 9.87, pct: 0.5, devVsEngineUsd: null, best: null, exited: null, incRatio: null, feeRatio: null });
    const t = T0 + DAY - 1; // horizon end = t + 1
    const v = s2.viewAt(t);
    const r = createMemoryReader(v, { t, sessionN: 2, fp: null });
    const outs = [r.decisions({}), r.decision('D1', 'full'), r.stats({ metric: 'regret', groupBy: 'none', window: {} }), r.notes({}), renderDigest(v, { t, sessionN: 2, hoursSinceLastSession: 4 })];
    for (const o of outs) {
      const text = typeof o === 'string' ? o : jcs(o);
      expect(text).not.toContain('123.45');
      expect(text).not.toContain('9.87');
    }
  });
});

describe('digest', () => {
  it('≤ 2400 chars, canonical, anonymized, deterministic', () => {
    const s = newStore();
    seedGraded(s, 40);
    addOwnerNote(s, TLATE - H, 'Keep POOL_4 below a quarter of NAV');
    registerRule(s, RULE, { t: TLATE - H, sessionId: 'run-test:S40', sessionN: 40 });
    s.appendPlan(TLATE - H, 'run-test:S40', { text: 'Hold the POOL_1 range; enter POOL_3 only while its incentive index stays high and no epoch reset is due.', reviewAfterSessions: 10, sessionN: 40 });
    const p1 = prepareSession(s, { t: TLATE, sessionN: 41, hoursSinceLastSession: 4, fp: null });
    const p2 = prepareSession(s, { t: TLATE, sessionN: 41, hoursSinceLastSession: 4, fp: null });
    expect(p1.digestJson).toBe(p2.digestJson);
    expect(p1.digestJson.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(jcs(JSON.parse(p1.digestJson))).toBe(p1.digestJson);
    expect(leakScan(p1.digestJson)).toEqual([]);
    const d = JSON.parse(p1.digestJson) as { recent: { r: unknown[][] }; rules: { r: unknown[][] }; notes: { r: unknown[][] }; plan: unknown; score: { n: number }; truncated?: boolean };
    expect(d.recent.r).toHaveLength(5);
    expect(d.rules.r).toHaveLength(1);
    expect(d.notes.r[0]?.[0]).toBe('N1');
    expect(d.score.n).toBe(30);
    expect(d.truncated).toBeUndefined();
    expect(p1.activeRules).toHaveLength(1);
  });

  it('pending outcomes render as null', () => {
    const s = newStore();
    s.appendEpisode(episode({ ts: T0, action: 'PROPOSE', chosen: 'v2:2_W1.2_F25', family: 'POOL_3_RANGE' }));
    const d = JSON.parse(renderDigest(s.viewAt(T0 + H), { t: T0 + H, sessionN: 2, hoursSinceLastSession: 1 })) as { recent: { c: string[]; r: unknown[][] }; pendingN: number };
    expect(d.pendingN).toBe(1);
    const row = d.recent.r[0] as unknown[];
    expect(row[d.recent.c.indexOf('real7Usd')]).toBeNull();
    expect(row[d.recent.c.indexOf('chosen')]).toBe('POOL_3_W1.2_F25');
  });

  it('truncates deterministically in the documented order', () => {
    const s = newStore();
    const long = 'x'.repeat(230);
    for (let i = 0; i < 5; i += 1) s.appendEpisode(episode({ ts: T0 + i * H, sessionN: i + 1, trigger: ['OUT_OF_RANGE', 'EPOCH_CHANGE', 'NEAR_TIE', 'HEARTBEAT', 'INCENTIVE_DROP_ALERT', 'VOLATILITY_SPIKE_ALERT', 'MANDATE_BREACH_WARN'] }));
    for (let i = 0; i < 3; i += 1) addOwnerNote(s, T0 + 6 * H, `${long}${i}`);
    s.appendNote(T0 + 6 * H, 'run-test:S5', { kind: 'OBSERVATION', tier: 'agent', text: long, tags: [], evidence: ['D1'], claim: null, supersedes: null, confidence: 'low', sessionN: 5, expiresSession: 45 });
    s.appendPlan(T0 + 6 * H, 'run-test:S5', { text: long, reviewAfterSessions: 5, sessionN: 5 });
    for (let i = 0; i < 3; i += 1)
      s.appendHypothesis(T0 + 6 * H, 'run-test:S5', {
        claim: { metric: 'incentiveRatioChosen', filter: { trigger: 'VOLATILITY_SPIKE_ALERT', family: 'POOL_3_RANGE', incentiveTrend: 'down', volRegime: 'high', epochPhase: 'lt12h' }, op: '>=', threshold: i, minN: 20, window: 500 },
        text: null,
        sessionN: 5,
        expiresSession: 35,
      });
    const t = T0 + 7 * H;
    const out = renderDigest(s.viewAt(t), { t, sessionN: 6, hoursSinceLastSession: 1 });
    expect(out.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    const d = JSON.parse(out) as { truncated: boolean; recent: { r: unknown[][] }; plan: { text: string } | null; notes: { r: unknown[][] }; hyp: { r: unknown[][] } };
    expect(d.truncated).toBe(true);
    expect(d.recent.r.length).toBe(3); // step 1: oldest rows dropped down to 3
    expect(d.notes.r.map((r) => r[2])).toEqual(['T1', 'T1', 'T1']); // step 2: the UNVERIFIED (T3) note is gone
    expect(d.plan?.text.length).toBe(160); // step 3
    expect(d.hyp.r).toEqual([]); // step 4: UNTESTED hypotheses dropped
    expect(out).toBe(renderDigest(s.viewAt(t), { t, sessionN: 6, hoursSinceLastSession: 1 }));
  });
});
