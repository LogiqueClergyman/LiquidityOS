import { describe, expect, it } from 'vitest';
import type { AgentDecision, CheckRisk, StandingRule, TargetSpec } from '../../src/agentic/contract.ts';
import { policyConfig } from '../../src/policy/config.ts';
import { navUsd } from '../../src/earn/portfolio.ts';
import { defaultRecentreRule } from '../../src/earn/policy/engine-policy.ts';
import { buildTarget } from '../../src/earn/policy/targets.ts';
import { appearsAtDisplayPrecision, extractNumbers, moveNotionalUsd, PROPOSAL_VARIANT_ID, type ValidationContext, type ValidationDeps, validateProposal } from '../../src/earn/policy/validate.ts';
import { emptyPot, syntheticMarket } from './fixtures.ts';
import { fakeCheckRisk, fakeSimulate, fakeSnap } from './policy-fakes.ts';

const market = syntheticMarket({ S: 0.08, R: 0.13 });
const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 }, true);
const nav = navUsd(pot, market.base.S, market.R);
const snap = fakeSnap(pot, market);

const target: TargetSpec = { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.25 }] };
const rule: StandingRule = defaultRecentreRule('v2:9', 2.4);
const SEED = 'feedfacefeedfacefeedfacefeedface';

function decision(over: Partial<AgentDecision> = {}): AgentDecision {
  return { decision: 'PROPOSE', target, rule, justification: 'Mean 0.21% NAV vs HOLD, worst week 1.4% within budget.', cites: ['t1'], confidence: 'medium', memory: null, ...over };
}

function ctx(over: Partial<ValidationContext> = {}): ValidationContext {
  return {
    evaluatedCalls: [{ id: 't1', target, rule, seed: SEED }],
    citedOutputs: { t1: '{"meanPctNav":0.2149,"pass":true,"worstWeekPctNav":1.4}' },
    briefingJson: '{"navUsd":2000,"stats":{"sessionsSoFar":3}}',
    turnoverTodayUsd: 0,
    autonomyCapUsd: 1000,
    ...over,
  };
}

function deps(over: Partial<ValidationDeps> = {}): ValidationDeps & { calls: ReturnType<typeof fakeSimulate>['calls'] } {
  const fs = fakeSimulate(nav, { HOLD: 0, [PROPOSAL_VARIANT_ID]: 4 });
  return { simulate: fs.simulate, checkRisk: fakeCheckRisk({ pathsOf: fs.pathsOf }), buildTarget, calls: fs.calls, ...over };
}

describe('validateProposal truth table', () => {
  it('HOLD is always accepted', () => {
    const r = validateProposal(snap, decision({ decision: 'HOLD', target: null, rule: null, justification: 'x'.repeat(400), cites: ['t99'] }), ctx(), deps());
    expect(r.accepted).toBe(true);
    expect(r.codes).toEqual([]);
  });

  it('accepts a valid PROPOSE and simulates with the cited evaluation seed', () => {
    const d = deps();
    const r = validateProposal(snap, decision(), ctx(), d);
    expect(r.codes).toEqual([]);
    expect(r.accepted).toBe(true);
    expect(r.requiresCosign).toBe(false);
    expect(r.targetState?.positions[0]?.pool).toBe('v2:9');
    expect(d.calls[0]?.req.seedHex).toBe(SEED);
    expect(d.calls[0]?.req.variants[0]?.rules).toEqual([rule]);
    expect(d.calls[0]?.req.horizonDays).toBe(7);
    expect(r.policy?.pass).toBe(true);
    // deterministic
    expect(validateProposal(snap, decision(), ctx(), deps())).toEqual(r);
  });

  it('SCHEMA', () => {
    const bad: AgentDecision[] = [
      decision({ target: { legs: [{ pool: 'v2:9', widthPct: 0.7 as never, fracNav: 0.3 }] } }),
      decision({ target: { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.1 }, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.1 }, { pool: 'v1:160', widthPct: null, fracNav: 0.1 }, { pool: 'v1:156', widthPct: null, fracNav: 0.1 }] } }),
      decision({ target: null }),
      decision({ justification: 'x'.repeat(301) }),
      decision({ confidence: 'med' as never }),
      decision({ rule: { ...rule, checkSec: 60 as never } }),
      decision({ target: { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.7 }] } }),
    ];
    for (const d of bad) expect(validateProposal(snap, d, ctx(), deps()).codes).toEqual(['SCHEMA']);
  });

  it('RULE_INVALID', () => {
    expect(validateProposal(snap, decision({ rule: defaultRecentreRule('v2:2', 1.2) }), ctx(), deps()).codes).toEqual(['RULE_INVALID']);
    expect(validateProposal(snap, decision({ rule: { ...rule, expiresInH: 100 } }), ctx(), deps()).codes).toEqual(['RULE_INVALID']);
    expect(validateProposal(snap, decision({ rule: { ...rule, expiresInH: 5 } }), ctx(), deps()).codes).toEqual(['RULE_INVALID']);
    expect(validateProposal(snap, decision(), ctx(), deps({ validateRule: () => ['bad'] })).codes).toEqual(['RULE_INVALID']);
  });

  it('NO_CHANGE', () => {
    const built = buildTarget(pot, target, market);
    if (!built.ok) throw new Error('build');
    const s2 = { ...snap, pot: built.state };
    expect(validateProposal(s2, decision({ rule: null }), ctx(), deps()).codes).toEqual(['NO_CHANGE']);
  });

  it('NOT_REALIZABLE and INSUFFICIENT_FUNDS', () => {
    const tiny = { ...snap, pot: emptyPot(market.ts, { USDC: 1, HBAR: 12.5 }) };
    expect(validateProposal(tiny, decision({ rule: null, target: { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.1 }] } }), ctx(), deps()).codes).toEqual(['NOT_REALIZABLE']);
    const three: TargetSpec = { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.5 }, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.5 }, { pool: 'v1:160', widthPct: null, fracNav: 0.5 }] };
    expect(validateProposal(snap, decision({ target: three, rule: null }), ctx(), deps()).codes).toEqual(['INSUFFICIENT_FUNDS']);
  });

  it('MANDATE (worst-case SAUCE share), checked before NOT_EVALUATED', () => {
    const p2: TargetSpec = { legs: [{ pool: 'v2:2', widthPct: 2.4, fracNav: 0.4 }] };
    const r = validateProposal(snap, decision({ target: p2, rule: null, cites: [] }), ctx(), deps());
    expect(r.codes).toEqual(['MANDATE']);
    expect((r.forModel.worstSauceSharePct as number) > 25).toBe(true);
    expect(r.forModel.rejected).toEqual(['MANDATE']);
  });

  it('RISK_BUDGET, STRESS, MC_NOISE (re-run at 4,000 paths)', () => {
    expect(validateProposal(snap, decision(), ctx(), deps({ checkRisk: fakeCheckRisk({ fail: [PROPOSAL_VARIANT_ID] }) })).codes).toEqual(['RISK_BUDGET']);
    const stress: CheckRisk = (row, s, b) => ({ appetite: b.appetite, worstWeekPctNav: 0.5, worstWeekSePctNav: 0.01, stressPctNav: 9, limitWorstWeek: b.worstWeekPctNav, limitStress: b.stressPctNav, pass: false, codes: ['STRESS'] });
    expect(validateProposal(snap, decision(), ctx(), deps({ checkRisk: stress })).codes).toEqual(['STRESS']);
    expect(validateProposal(snap, decision(), ctx(), deps({ checkRisk: fakeCheckRisk({ noisy: [PROPOSAL_VARIANT_ID] }) })).codes).toEqual(['MC_NOISE']);
    const fs = fakeSimulate(nav, { HOLD: 0, [PROPOSAL_VARIANT_ID]: 4 });
    const ok = validateProposal(snap, decision(), ctx(), { simulate: fs.simulate, checkRisk: fakeCheckRisk({ noisy: [PROPOSAL_VARIANT_ID], pathsOf: fs.pathsOf }), buildTarget });
    expect(ok.accepted).toBe(true);
    expect(ok.sim?.paths).toBe(4000);
    expect(fs.calls.map((c) => [c.req.paths, c.req.seedHex])).toEqual([
      [2000, SEED],
      [4000, SEED],
    ]);
  });

  it('POLICY (daily turnover on the real-world notional); the per-action cap routes to co-sign (owner decision 2026-12-06)', () => {
    const r = validateProposal(snap, decision(), ctx({ policy: policyConfig({ perActionMaxUsd: 50 }) }), deps());
    expect(r.accepted).toBe(true);
    expect(r.codes).toEqual([]);
    expect(r.requiresCosign).toBe(true);
    expect(r.policy?.pass).toBe(true);
    expect(r.policy?.reasons.map((x) => x.split(':')[0])).toEqual(['PER_ACTION_CAP']);
    expect(validateProposal(snap, decision(), ctx(), deps()).requiresCosign).toBe(false);
    expect(validateProposal(snap, decision(), ctx({ turnoverTodayUsd: 2990 }), deps()).codes).toEqual(['POLICY']);
    // per-action cap AND daily turnover: still a POLICY rejection
    const both = validateProposal(snap, decision(), ctx({ turnoverTodayUsd: 2990, policy: policyConfig({ perActionMaxUsd: 50 }) }), deps());
    expect(both.codes).toEqual(['POLICY']);
    expect(both.forModel.reasons).toEqual(['PER_ACTION_CAP', 'DAILY_TURNOVER_CAP']);
  });

  it('NOT_EVALUATED (no cited evaluation with identical target + rule)', () => {
    expect(validateProposal(snap, decision({ cites: [] , justification: 'ok' }), ctx(), deps()).codes).toEqual(['NOT_EVALUATED']);
    const other = ctx({ evaluatedCalls: [{ id: 't1', target: { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.26 }] }, rule, seed: SEED }] });
    expect(validateProposal(snap, decision(), other, deps()).codes).toEqual(['NOT_EVALUATED']);
    const noRule = ctx({ evaluatedCalls: [{ id: 't1', target, rule: null, seed: SEED }] });
    expect(validateProposal(snap, decision(), noRule, deps()).codes).toEqual(['NOT_EVALUATED']);
  });

  it('CITATION (unknown ids, uncited numbers)', () => {
    expect(validateProposal(snap, decision({ cites: ['t1', 't9'] }), ctx(), deps()).codes).toEqual(['CITATION']);
    const r = validateProposal(snap, decision({ justification: 'Mean 0.35% NAV vs HOLD.' }), ctx(), deps());
    expect(r.codes).toEqual(['CITATION']);
    expect(r.forModel.unmatchedNumbers).toEqual(['0.35%']);
    expect(validateProposal(snap, decision({ justification: 'NAV $2000 after 3 sessions, mean 0.2%.' }), ctx(), deps()).accepted).toBe(true);
  });

  it('autonomy cap → requiresCosign, still accepted', () => {
    const r = validateProposal(snap, decision(), ctx({ autonomyCapUsd: 10 }), deps());
    expect(r.accepted).toBe(true);
    expect(r.requiresCosign).toBe(true);
  });
});

describe('citations helpers', () => {
  it('extractNumbers skips identifiers and keeps written precision', () => {
    const ns = extractNumbers('mean +0.21% vs HOLD, worst week −1.4% on POOL_2 (t3), $12.5 cost, 7-day, 1,200 USD');
    expect(ns.map((n) => n.value)).toEqual([0.21, -1.4, 12.5, 7, 1200]);
    expect(ns.map((n) => n.decimals)).toEqual([2, 1, 1, 0, 0]);
  });

  it('appearsAtDisplayPrecision rounds the haystack to the written decimals', () => {
    expect(appearsAtDisplayPrecision(0.21, '{"m":0.2149}')).toBe(true);
    expect(appearsAtDisplayPrecision(0.2, '{"m":0.2149}')).toBe(true);
    expect(appearsAtDisplayPrecision(0.22, '{"m":0.2149}')).toBe(false);
    expect(appearsAtDisplayPrecision(1.4, '{"w":-1.4}')).toBe(true);
    const pct = extractNumbers('25%')[0];
    if (!pct) throw new Error('no number');
    expect(appearsAtDisplayPrecision(pct, '{"share":0.25}')).toBe(true);
  });

  it('moveNotionalUsd counts the mint and the swap', () => {
    const allUsdc = emptyPot(market.ts, { USDC: 2000 });
    const b = buildTarget(allUsdc, target, market);
    if (!b.ok) throw new Error('build');
    const n = moveNotionalUsd(allUsdc, b.state, b.costUsd, market, { hbarUsd: market.base.S, sauceUsd: market.R * market.base.S });
    // mint ≈ $500 + swap ≈ $250 of USDC → HBAR
    expect(n).toBeGreaterThan(730);
    expect(n).toBeLessThan(770);
  });
});
