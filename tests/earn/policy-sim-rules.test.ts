import { describe, expect, it } from 'vitest';
import type { RuleFacts, StandingRule } from '../../src/agentic/contract.ts';
import { beyondPctOf, RuleFactsTracker, ruleStep, validateRule } from '../../src/earn/policy/rules.ts';
import { rule } from './policy-sim-helpers.ts';

const base: RuleFacts = { t: 0, outOfRangeSec: 0, beyondPct: 0, incentiveUsdPerDay: 10, runningExcessPctNav: 0, fires24h: 0, expired: false };
const f = (o: Partial<RuleFacts>): RuleFacts => ({ ...base, ...o });

describe('ruleStep truth table', () => {
  const r: StandingRule = rule('v2:2', { delaySec: 1800, thresholdPct: 0.5, minIncentiveUsdPerDay: 2, exitIfIncentiveBelowUsdPerDay: 1, stopLossPctNav: 2, maxFiresPer24h: 2 });
  const cases: Array<[string, StandingRule, RuleFacts, string]> = [
    ['in range → none', r, f({}), 'none'],
    ['expired beats everything', r, f({ expired: true, incentiveUsdPerDay: 0, runningExcessPctNav: -9, outOfRangeSec: 9999, beyondPct: 9 }), 'exit:EXPIRED'],
    ['incentive below exit level', r, f({ incentiveUsdPerDay: 0.5, runningExcessPctNav: -9 }), 'exit:INCENTIVE_LOW'],
    ['null incentive counts as 0 for the exit gate', r, f({ incentiveUsdPerDay: null }), 'exit:INCENTIVE_LOW'],
    ['stop loss', r, f({ runningExcessPctNav: -2.01 }), 'exit:STOP_LOSS'],
    ['stop loss boundary (−2 is not < −2)', r, f({ runningExcessPctNav: -2 }), 'none'],
    ['unknown running excess never stops', r, f({ runningExcessPctNav: null }), 'none'],
    ['out of range, all gates pass', r, f({ outOfRangeSec: 1800, beyondPct: 0.5 }), 'recentre'],
    ['delay not reached', r, f({ outOfRangeSec: 1500, beyondPct: 2 }), 'none'],
    ['threshold not reached', r, f({ outOfRangeSec: 3600, beyondPct: 0.49 }), 'none'],
    ['fire budget exhausted', r, f({ outOfRangeSec: 3600, beyondPct: 2, fires24h: 2 }), 'none'],
    ['incentive gate blocks re-centre (no exit)', r, f({ outOfRangeSec: 3600, beyondPct: 2, incentiveUsdPerDay: 1.5 }), 'none'],
    ['static rule never re-centres', { ...r, kind: 'static' }, f({ outOfRangeSec: 3600, beyondPct: 2 }), 'none'],
    ['static rule still stops', { ...r, kind: 'static' }, f({ runningExcessPctNav: -5 }), 'exit:STOP_LOSS'],
    ['delay 0: first out-of-range check fires', rule('v2:2'), f({ outOfRangeSec: 0, beyondPct: 0.01 }), 'recentre'],
    ['no gates: null incentive does not block re-centre', rule('v2:9'), f({ outOfRangeSec: 0, beyondPct: 0.3, incentiveUsdPerDay: null }), 'recentre'],
  ];
  for (const [name, rr, facts, want] of cases) {
    it(name, () => {
      const a = ruleStep(rr, facts);
      expect(a.kind === 'exit' ? `exit:${a.reason}` : a.kind).toBe(want);
    });
  }
});

describe('validateRule', () => {
  it('accepts the defaults and rejects out-of-domain fields', () => {
    expect(validateRule(rule('v2:2')).ok).toBe(true);
    const bad: Array<Partial<StandingRule> | Record<string, unknown>> = [
      { pool: 'v1:156' },
      { kind: 'trail' },
      { widthPct: 1.0 },
      { checkSec: 60 },
      { delaySec: 600 },
      { thresholdPct: 2 },
      { maxFiresPer24h: 5 },
      { expiresInH: 5 },
      { expiresInH: 73 },
      { stopLossPctNav: 0 },
      { minIncentiveUsdPerDay: -1 },
      { exitIfIncentiveBelowUsdPerDay: Number.NaN },
    ];
    for (const b of bad) {
      const v = validateRule({ ...rule('v2:2'), ...b } as StandingRule);
      expect(v.ok, JSON.stringify(b)).toBe(false);
      expect(v.errors.length).toBeGreaterThan(0);
    }
    expect(validateRule(rule('v2:9', { expiresInH: 6 })).ok).toBe(true);
    expect(validateRule(rule('v2:9', { expiresInH: 72, stopLossPctNav: 1.5, minIncentiveUsdPerDay: 0 })).ok).toBe(true);
  });
});

describe('RuleFactsTracker', () => {
  it('times out-of-range spells on check boundaries and counts trailing-24h fires', () => {
    const tr = new RuleFactsTracker(rule('v2:2', { checkSec: 3600, expiresInH: 48 }), 1000);
    expect(tr.isCheck(1000 + 3600)).toBe(true);
    expect(tr.isCheck(1000 + 300)).toBe(false);
    expect(tr.facts(1000 + 3600, true, 0, 5, 0).outOfRangeSec).toBe(0);
    expect(tr.facts(1000 + 7200, false, 1.2, 5, 0).outOfRangeSec).toBe(0); // first check out of range starts the timer
    const f3 = tr.facts(1000 + 10800, false, 1.5, 5, 0);
    expect(f3.outOfRangeSec).toBe(3600);
    expect(f3.beyondPct).toBe(1.5);
    tr.recordFire(1000 + 10800);
    expect(tr.facts(1000 + 14400, false, 0.2, 5, 0).outOfRangeSec).toBe(0); // reset by the fire
    expect(tr.facts(1000 + 14400 + 3600, true, 0, 5, 0).fires24h).toBe(1);
    expect(tr.facts(1000 + 10800 + 86_400, true, 0, 5, 0).fires24h).toBe(0);
    expect(tr.facts(1000 + 48 * 3600, true, 0, 5, 0).expired).toBe(true);
    expect(tr.totalFires()).toBe(1);
  });
  it('beyondPctOf', () => {
    expect(beyondPctOf(1, 0.9, 1.1)).toBe(0);
    expect(beyondPctOf(0.8, 0.9, 1.1)).toBeCloseTo(12.5, 12);
    expect(beyondPctOf(1.2, 0.9, 1.1)).toBeCloseTo((0.1 / 1.2) * 100, 12);
  });
});
