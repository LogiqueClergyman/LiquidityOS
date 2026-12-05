import { describe, expect, it } from 'vitest';
import { DEFAULT_CALL_POLICY, DEFAULT_DRIFT_TOLERANCE, hasNearTie, mandateDriftOf, mandateDrifted, potInRange, shouldCallLlm, type CallPolicyEvaluation, type CallPolicyInput } from '../../src/agent/callpolicy.ts';
import { validateDecision } from '../../src/agent/decide.ts';
import { parseDecision } from '../../src/agent/schema.ts';
import { makeEvaluation, makeHoldEvaluation, wireDecision } from './fixtures.ts';
import { makeEarnEvaluation, makeEarnHoldEvaluation } from './earn-fixtures.ts';

const T = 1_764_928_800;

/** Engine HOLD, best edge 0.5 < buffer 0.8, no other candidate near the best. */
function quietEval(): CallPolicyEvaluation {
  return {
    recommendation: 'HOLD',
    bestId: 'B',
    holdId: 'H',
    noiseUsd: 0.2,
    bufferUsd: 0.8,
    scores: [
      { candidateId: 'H', feasible: true, score: 1 },
      { candidateId: 'B', feasible: true, score: 1.5 },
      { candidateId: 'C', feasible: true, score: 1.0 },
    ],
  };
}

function input(over: Partial<CallPolicyInput> = {}): CallPolicyInput {
  return { mode: 'earning', t: T, evaluation: quietEval(), inRange: true, anomalies: [], incentiveEpoch: 57, lastCall: { ts: T - 3600, incentiveEpoch: 57 }, ...over };
}

describe('shouldCallLlm truth table', () => {
  it('quiet cycle → no call', () => {
    expect(shouldCallLlm(input())).toEqual({ call: false, reasons: [] });
    expect(shouldCallLlm(input({ mode: 'base' }))).toEqual({ call: false, reasons: [] });
  });

  const cases: Array<[string, Partial<CallPolicyInput>, string[]]> = [
    ['SWITCH', { evaluation: { ...quietEval(), recommendation: 'SWITCH' } }, ['SWITCH']],
    ['OUT_OF_RANGE', { inRange: false }, ['OUT_OF_RANGE']],
    ['no position (null) is not out of range', { inRange: null }, []],
    ['ANOMALY', { anomalies: ['STALE_DATA'] }, ['ANOMALY']],
    ['MANDATE_DRIFT (explicit)', { mandateDrift: true }, ['MANDATE_DRIFT']],
    ['MANDATE_DRIFT (from currentMandate)', { evaluation: { ...quietEval(), currentMandate: { ok: false } } }, ['MANDATE_DRIFT']],
    ['EPOCH_CHANGE', { incentiveEpoch: 58 }, ['EPOCH_CHANGE']],
    ['unknown current epoch never triggers', { incentiveEpoch: null }, []],
    ['unknown last epoch never triggers', { lastCall: { ts: T - 3600 } }, []],
    ['HEARTBEAT (6 h)', { lastCall: { ts: T - 21_600, incentiveEpoch: 57 } }, ['HEARTBEAT']],
    ['HEARTBEAT within slack', { lastCall: { ts: T - 21_550, incentiveEpoch: 57 } }, ['HEARTBEAT']],
    ['no HEARTBEAT before 6 h − slack', { lastCall: { ts: T - 21_500, incentiveEpoch: 57 } }, []],
    ['never called → HEARTBEAT', { lastCall: null }, ['HEARTBEAT']],
  ];
  for (const [name, over, reasons] of cases) {
    it(name, () => {
      const r = shouldCallLlm(input(over));
      expect(r.reasons).toEqual(reasons);
      expect(r.call).toBe(reasons.length > 0);
    });
  }

  it('MANDATE_DRIFT and EPOCH_CHANGE are earning-only', () => {
    expect(shouldCallLlm(input({ mode: 'base', mandateDrift: true, incentiveEpoch: 58 }))).toEqual({ call: false, reasons: [] });
  });

  it('reasons accumulate in a fixed order', () => {
    const r = shouldCallLlm(
      input({ evaluation: { ...quietEval(), recommendation: 'SWITCH' }, inRange: false, anomalies: ['X'], mandateDrift: true, incentiveEpoch: 58, lastCall: { ts: T - 30_000, incentiveEpoch: 57 } }),
    );
    expect(r.reasons).toEqual(['SWITCH', 'OUT_OF_RANGE', 'ANOMALY', 'MANDATE_DRIFT', 'EPOCH_CHANGE', 'HEARTBEAT']);
  });

  it('config switches each reason off; heartbeat 0 disables', () => {
    const cfg = { ...DEFAULT_CALL_POLICY, onSwitch: false, onNearTie: false, onOutOfRange: false, onAnomaly: false, onMandateDrift: false, onEpochChange: false, heartbeatSec: 0 };
    const r = shouldCallLlm(input({ evaluation: { ...quietEval(), recommendation: 'SWITCH' }, inRange: false, anomalies: ['X'], mandateDrift: true, incentiveEpoch: 58, lastCall: null }), cfg);
    expect(r).toEqual({ call: false, reasons: [] });
    expect(DEFAULT_CALL_POLICY.heartbeatSec).toBe(21_600);
  });
});

describe('MANDATE_DRIFT: hysteresis (driftTolerance) and onset only', () => {
  const M = { usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.25 };
  const ev = (usdShare: number, sauceShare: number, ok = false): CallPolicyEvaluation => ({ ...quietEval(), currentMandate: { ok, usdShare, sauceShare } });

  it('mandateDrifted: SAUCE share > cap + tol or |USD share − target| > band + tol (default tol 0.05)', () => {
    expect(DEFAULT_CALL_POLICY.driftTolerance).toBe(DEFAULT_DRIFT_TOLERANCE);
    expect(DEFAULT_DRIFT_TOLERANCE).toBe(0.05);
    expect(mandateDrifted({ usdShare: 0.5, sauceShare: 0.29 }, M)).toBe(false); // above the hard cap, inside the tolerance
    expect(mandateDrifted({ usdShare: 0.5, sauceShare: 0.31 }, M)).toBe(true);
    expect(mandateDrifted({ usdShare: 0.36, sauceShare: 0 }, M)).toBe(false); // 0.14 from target ≤ 0.15
    expect(mandateDrifted({ usdShare: 0.34, sauceShare: 0 }, M)).toBe(true);
    expect(mandateDrifted({ usdShare: 0.66, sauceShare: 0 }, M)).toBe(true);
    expect(mandateDrifted({ usdShare: 0.34, sauceShare: 0 }, M, 0.2)).toBe(false);
    expect(mandateDrifted({ usdShare: 0.39, sauceShare: 0 }, M, 0)).toBe(true); // tol 0 = the hard mandate
  });

  it('the engine hard check (ok = false) inside the tolerance does not trigger when the shares and the mandate are known', () => {
    expect(shouldCallLlm(input({ evaluation: ev(0.5, 0.28), mandate: M })).reasons).toEqual([]);
    expect(shouldCallLlm(input({ evaluation: ev(0.5, 0.32), mandate: M })).reasons).toEqual(['MANDATE_DRIFT']);
    // without the mandate: the legacy hard check
    expect(shouldCallLlm(input({ evaluation: ev(0.5, 0.28) })).reasons).toEqual(['MANDATE_DRIFT']);
    expect(mandateDriftOf(ev(0.5, 0.28), M)).toBe(false);
    expect(mandateDriftOf(ev(0.5, 0.28), M, 0)).toBe(true);
    expect(mandateDriftOf({ currentMandate: { ok: false } }, M)).toBe(true);
    expect(mandateDriftOf({}, M)).toBe(false);
  });

  it('fires on onset only: not when the pot was already drifted at the previous cycle; the heartbeat brings the LLM back', () => {
    expect(shouldCallLlm(input({ mandateDrift: true, mandateDriftPrev: false })).reasons).toEqual(['MANDATE_DRIFT']);
    expect(shouldCallLlm(input({ mandateDrift: true, mandateDriftPrev: null })).reasons).toEqual(['MANDATE_DRIFT']);
    expect(shouldCallLlm(input({ mandateDrift: true, mandateDriftPrev: true })).reasons).toEqual([]);
    expect(shouldCallLlm(input({ mandateDrift: true, mandateDriftPrev: true, lastCall: { ts: T - 21_600, incentiveEpoch: 57 } })).reasons).toEqual(['HEARTBEAT']);
    // a drift that ends and comes back fires again
    expect(shouldCallLlm(input({ mandateDrift: false, mandateDriftPrev: true })).reasons).toEqual([]);
    expect(shouldCallLlm(input({ mandateDrift: true, mandateDriftPrev: false })).call).toBe(true);
    // the tolerance comes from the config when the flag is derived
    expect(shouldCallLlm(input({ evaluation: ev(0.5, 0.28), mandate: M }), { ...DEFAULT_CALL_POLICY, driftTolerance: 0 }).reasons).toEqual(['MANDATE_DRIFT']);
  });
});

describe('NEAR_TIE', () => {
  const tieEval = (over: Partial<CallPolicyEvaluation> = {}): CallPolicyEvaluation => ({
    recommendation: 'SWITCH',
    bestId: 'B',
    holdId: 'H',
    noiseUsd: 0.4,
    bufferUsd: 0.8,
    scores: [
      { candidateId: 'H', feasible: true, score: 0.5 },
      { candidateId: 'B', feasible: true, score: 3.2 },
      { candidateId: 'C', feasible: true, score: 2.9 },
    ],
    ...over,
  });

  it('fires for an executable alternative within noise of the best', () => {
    expect(hasNearTie(tieEval())).toBe(true);
    expect(shouldCallLlm(input({ evaluation: tieEval() })).reasons).toEqual(['SWITCH', 'NEAR_TIE']);
    expect(shouldCallLlm(input({ evaluation: tieEval() }), { ...DEFAULT_CALL_POLICY, onSwitch: false }).reasons).toEqual(['NEAR_TIE']);
  });

  it('does not fire when the alternative is outside noise, infeasible, does not beat HOLD by the buffer, or is HOLD', () => {
    expect(hasNearTie(tieEval({ noiseUsd: 0.2 }))).toBe(false);
    expect(hasNearTie(tieEval({ scores: [{ candidateId: 'H', feasible: true, score: 0.5 }, { candidateId: 'B', feasible: true, score: 3.2 }, { candidateId: 'C', feasible: false, score: 3.1 }] }))).toBe(false);
    expect(hasNearTie(tieEval({ bufferUsd: 2.5 }))).toBe(false); // 2.9 − 0.5 = 2.4 ≤ 2.5
    expect(hasNearTie(tieEval({ scores: [{ candidateId: 'H', feasible: true, score: 3.0 }, { candidateId: 'B', feasible: true, score: 3.2 }] }))).toBe(false);
  });

  it('works on real Evaluation / EarnEvaluation objects', () => {
    expect(hasNearTie(makeEvaluation())).toBe(true); // V2_W10_F100 2.9 vs best 3.2, noise 0.4
    expect(hasNearTie(makeHoldEvaluation())).toBe(false);
    expect(hasNearTie(makeEarnEvaluation())).toBe(true); // HOLD+P2_W5_F25 3.9 vs 4.2
    expect(shouldCallLlm({ mode: 'earning', t: T, evaluation: makeEarnHoldEvaluation(), inRange: true, anomalies: [], lastCall: { ts: T - 60 } })).toEqual({ call: false, reasons: [] });
  });
});

describe('why skipping is safe: without SWITCH/NEAR_TIE the decision step can only HOLD', () => {
  it('every EXECUTE is rejected on an engine-HOLD evaluation (base validation)', () => {
    const ev = makeHoldEvaluation();
    expect(shouldCallLlm({ mode: 'base', t: T, evaluation: ev, inRange: true, anomalies: [], lastCall: { ts: T - 60 } }).call).toBe(false);
    const shown = new Set(ev.candidates.map((c) => c.id));
    for (const c of ev.candidates) {
      if (c.id === ev.holdId) continue;
      const parsed = parseDecision(wireDecision({ candidateId: c.id }));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(validateDecision(parsed.decision, ev, { shownIds: shown }).ok, c.id).toBe(false);
    }
  });
});

describe('potInRange', () => {
  it('null without V2 positions; false when any V2 band excludes its price', () => {
    expect(potInRange({ positions: [] }, 0.28, 0.25)).toBeNull();
    expect(potInRange({ positions: [{ pool: 'v1:160', kind: 'V1', L: 10, staked: false }] }, 0.28, 0.25)).toBeNull();
    const p9 = { pool: 'v2:9' as const, kind: 'V2' as const, Pa: 0.27, Pb: 0.29, L: 100 };
    const p2 = { pool: 'v2:2' as const, kind: 'V2' as const, Pa: 0.24, Pb: 0.26, L: 100 };
    expect(potInRange({ positions: [p9, p2] }, 0.28, 0.25)).toBe(true);
    expect(potInRange({ positions: [p9, p2] }, 0.28, 0.27)).toBe(false); // R out of the pool-2 band
    expect(potInRange({ positions: [p9, p2] }, 0.3, 0.25)).toBe(false); // S out of the pool-9 band
    expect(potInRange({ positions: [p9] }, 0.27, 0.25)).toBe(true); // Pa inclusive
    expect(potInRange({ positions: [p9] }, 0.29, 0.25)).toBe(false); // Pb exclusive
  });
});
