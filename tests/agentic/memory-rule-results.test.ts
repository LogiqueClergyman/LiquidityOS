/**
 * Regression: rule-fire results reach the rule (day-1 OUTCOME of the RULE episode), renewals with an identical spec keep
 * the fire history, and auto-suspend therefore works and cannot be undone by a mere renewal.
 */
import { describe, expect, it } from 'vitest';
import { activeRules, maintainRules, recordRuleFire, registerRule } from '../../src/agentic/memory/rules.ts';
import { sameRuleSpec } from '../../src/agentic/memory/store.ts';
import { DAY, H, RULE, T0, dumpCaches, episode, newStore } from './memory-fixture.ts';

function fireWithOutcome(store: ReturnType<typeof newStore>, ruleId: string, t: number, realUsd: number): void {
  expect(recordRuleFire(store, { ruleId, t, netVsHoldUsd: null, regretUsd: null, bufferUsd: 0.5 }).ok).toBe(true);
  const ep = store.appendEpisode(episode({ ts: t, kind: 'RULE', ruleId, action: 'RECENTRE', chosen: `${ruleId}:recentre`, sessionId: null, sessionN: null }));
  store.appendOutcome({ id: ep.ref, day: 1, realUsd, regretUsd: Math.max(0, -realUsd), pct: null, devVsEngineUsd: null, best: 'HOLD', exited: false, incRatio: null, feeRatio: null });
}

describe('rule results and renewal', () => {
  it('sameRuleSpec ignores only the expiry', () => {
    expect(sameRuleSpec(RULE, { ...RULE, expiresInH: 72 })).toBe(true);
    expect(sameRuleSpec(RULE, { ...RULE, widthPct: 2.4 })).toBe(false);
  });

  it('day-1 outcomes become fire results; 5 losing fires auto-suspend the rule', () => {
    const store = newStore();
    const reg = registerRule(store, RULE, { t: T0, sessionId: 'S1', sessionN: 1 });
    expect(reg.ok).toBe(true);
    const id = reg.ok ? reg.id : '';
    for (let i = 0; i < 5; i++) fireWithOutcome(store, id, T0 + (i + 1) * H, -1);
    // day-1 outcomes become visible only after their horizon (no lookahead): look after the last fire + 1 day
    expect(maintainRules(store, T0 + 5 * H + DAY - 1)).toBe(0);
    const t = T0 + 6 * H + DAY;
    expect(maintainRules(store, t)).toBeGreaterThan(0);
    const st = activeRules(store.viewAt(t), t).find((r) => r.id === id)!;
    expect(st.status).toBe('SUSPENDED');
    expect(st.netVsHoldUsd).toBeCloseTo(-5, 9);
  });

  it('a renewal with the same spec keeps the history (stays suspended); a changed spec starts fresh', () => {
    const store = newStore();
    const reg = registerRule(store, RULE, { t: T0, sessionId: 'S1', sessionN: 1 });
    const id = reg.ok ? reg.id : '';
    for (let i = 0; i < 5; i++) fireWithOutcome(store, id, T0 + (i + 1) * H, -1);
    const t = T0 + 6 * H + DAY;
    maintainRules(store, t);
    // renewal (identical spec): history carried → auto-suspend re-derived
    registerRule(store, { ...RULE, expiresInH: 48 }, { t: t + H, sessionId: 'S2', sessionN: 2 });
    const renewed = activeRules(store.viewAt(t + H), t + H).find((r) => r.id === id)!;
    expect(renewed.version).toBe(2);
    expect(renewed.firesTotal).toBe(5);
    expect(renewed.status).toBe('SUSPENDED');
    // a modified rule is a new rule: fresh history, ACTIVE
    registerRule(store, { ...RULE, widthPct: 2.4 }, { t: t + 2 * H, sessionId: 'S3', sessionN: 3 });
    const changed = activeRules(store.viewAt(t + 2 * H), t + 2 * H).find((r) => r.id === id)!;
    expect(changed.firesTotal).toBe(0);
    expect(changed.status).toBe('ACTIVE');
  });

  it('after the suspended rule expires, the same rule starts afresh (suspension = cool-down until expiry)', () => {
    const store = newStore();
    const reg = registerRule(store, RULE, { t: T0, sessionId: 'S1', sessionN: 1 });
    const id = reg.ok ? reg.id : '';
    for (let i = 0; i < 5; i++) fireWithOutcome(store, id, T0 + (i + 1) * H, -1);
    const expiry = T0 + RULE.expiresInH * H;
    maintainRules(store, expiry + 1);
    registerRule(store, RULE, { t: expiry + H, sessionId: 'S2', sessionN: 2 });
    // the expired rule is not renewed: a new rule (new id) for the same pool starts with an empty history
    const fresh = activeRules(store.viewAt(expiry + H), expiry + H).find((r) => r.rule.pool === RULE.pool && r.status === 'ACTIVE')!;
    expect(fresh.id).not.toBe(id);
    expect(fresh.firesTotal).toBe(0);
    expect(fresh.status).toBe('ACTIVE');
  });

  it('caches stay rebuildable after rule outcomes and renewals', () => {
    const store = newStore('run-rr');
    const reg = registerRule(store, RULE, { t: T0, sessionId: 'S1', sessionN: 1 });
    const id = reg.ok ? reg.id : '';
    fireWithOutcome(store, id, T0 + H, 2);
    registerRule(store, { ...RULE, expiresInH: 24 }, { t: T0 + DAY, sessionId: 'S2', sessionN: 2 });
    fireWithOutcome(store, id, T0 + DAY + H, -0.5);
    const before = dumpCaches(store.db, 'run-rr');
    store.rebuild();
    expect(dumpCaches(store.db, 'run-rr')).toEqual(before);
  });
});
