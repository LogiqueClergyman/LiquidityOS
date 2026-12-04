import { describe, expect, it } from 'vitest';
import { initialPosition } from '../../src/book/ledger.ts';
import {
  anomaliesFrom,
  bookShapeId,
  buildDecisionContext,
  dataFailurePreDecision,
  distToRangeEdge,
  earlyCycleReason,
  evaluateTriggers,
  pickRecentDecisions,
  replayPreDecision,
  untriggeredDecision,
} from '../../src/core/context.ts';
import { DEFAULT_PARAMS, evaluate } from '../../src/engine/evaluate.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { FIX_S, FIX_TS, marketFixture } from '../engine/fixtures.ts';

const T = FIX_TS;

describe('evaluateTriggers', () => {
  const base = { t: T, recommendation: 'HOLD' as const, inRange: true, anomalies: [], lastDecisionStepTs: T - 600 };
  const cfg = { onSwitch: true, onOutOfRange: true, onAnomaly: true, heartbeatSec: 3600, heartbeatSlackSec: 60 };

  it('does not trigger in a quiet cycle', () => {
    expect(evaluateTriggers(base, cfg)).toEqual({ triggered: false, reasons: [] });
  });

  it('triggers on switch, out of range, anomaly and heartbeat', () => {
    expect(evaluateTriggers({ ...base, recommendation: 'SWITCH' }, cfg).reasons).toEqual(['SWITCH']);
    expect(evaluateTriggers({ ...base, inRange: false }, cfg).reasons).toEqual(['OUT_OF_RANGE']);
    expect(evaluateTriggers({ ...base, inRange: null }, cfg).triggered).toBe(false); // no position: nothing to be out of
    expect(evaluateTriggers({ ...base, anomalies: ['STALE_DATA'] }, cfg).reasons).toEqual(['ANOMALY']);
    expect(evaluateTriggers({ ...base, lastDecisionStepTs: null }, cfg).reasons).toEqual(['HEARTBEAT']);
    expect(evaluateTriggers({ ...base, lastDecisionStepTs: T - 3550 }, cfg).reasons).toEqual(['HEARTBEAT']); // within the slack
    expect(evaluateTriggers({ ...base, lastDecisionStepTs: T - 3500 }, cfg).triggered).toBe(false);
    expect(evaluateTriggers({ ...base, recommendation: 'SWITCH', inRange: false, lastDecisionStepTs: undefined }, cfg).reasons).toEqual(['SWITCH', 'OUT_OF_RANGE', 'HEARTBEAT']);
  });

  it('respects disabled triggers', () => {
    const off = { onSwitch: false, onOutOfRange: false, onAnomaly: false, heartbeatSec: 0 };
    expect(evaluateTriggers({ ...base, recommendation: 'SWITCH', inRange: false, anomalies: ['X'], lastDecisionStepTs: null }, off).triggered).toBe(false);
  });
});

describe('earlyCycleReason', () => {
  const base = { inRangeNow: true, inRangeAtLastCycle: true, anomaliesNow: [], anomaliesAtLastCycle: [], cooldownRemainingSec: 0 };
  it('fires on an in → out transition or a new anomaly, after the cooldown', () => {
    expect(earlyCycleReason(base)).toBeNull();
    expect(earlyCycleReason({ ...base, inRangeNow: false })).toBe('OUT_OF_RANGE');
    expect(earlyCycleReason({ ...base, inRangeNow: false, cooldownRemainingSec: 30 })).toBeNull();
    expect(earlyCycleReason({ ...base, inRangeNow: false, inRangeAtLastCycle: false })).toBeNull(); // persisting: left to scheduled cycles
    expect(earlyCycleReason({ ...base, anomaliesNow: ['ORACLE_DIVERGENCE'] })).toBe('ANOMALY');
    expect(earlyCycleReason({ ...base, anomaliesNow: ['ORACLE_DIVERGENCE'], anomaliesAtLastCycle: ['ORACLE_DIVERGENCE'] })).toBeNull();
  });
});

describe('book description', () => {
  it('names the current shape in candidate-id terms', () => {
    const b = initialPosition(FIX_S, T);
    expect(bookShapeId(b, FIX_S)).toBe('V2_W5_F100');
    expect(bookShapeId(b, FIX_S * 0.9)).toBe('V2_RO_W5_F100');
    expect(bookShapeId({ ...b, v2: undefined, hbar: 100, usdc: 5 } as never, FIX_S)).toBe('RESERVE');
    expect(distToRangeEdge(b, FIX_S)).toBeCloseTo(0.05, 9);
    expect(distToRangeEdge(b, FIX_S * 0.9)).toBeLessThan(0);
  });
});

describe('replay pre-decision', () => {
  const market = marketFixture({ n: 300 });
  it('passes on synthetic inputs and only the cooldown can fail', () => {
    const pass = replayPreDecision(T, market, null, DEFAULT_POLICY);
    expect(pass.pass).toBe(true);
    expect(pass.metrics.oracleDivergenceBps).toBe(0);
    const cd = replayPreDecision(T, market, T - 60, policyConfig({ cooldownSec: 900 }));
    expect(cd.pass).toBe(false);
    expect(cd.flags).toEqual(['COOLDOWN']);
    expect(anomaliesFrom(cd)).toEqual([]);
    const stale = dataFailurePreDecision(T, 'StaleDataError: old', null, DEFAULT_POLICY);
    expect(stale.pass).toBe(false);
    expect(anomaliesFrom(stale, ['X'])).toEqual(['STALE_DATA', 'X']);
  });
});

describe('decision context', () => {
  it('builds the payload context from book, market, policy and recent decisions', () => {
    const book = initialPosition(FIX_S, T);
    const market = marketFixture({ n: 400 });
    const evaluation = evaluate(book, market, { ...DEFAULT_PARAMS, paths: 50, horizonSteps: 12 });
    const pre = replayPreDecision(T, market, null, DEFAULT_POLICY);
    const recent = pickRecentDecisions([
      { ts: T - 7200, action: 'EXECUTE', candidateId: 'V2_W10_F100' },
      { ts: T - 3600, action: 'HOLD', candidateId: 'HOLD' },
      { ts: T - 1800, action: 'HOLD', candidateId: 'HOLD' },
      { ts: T - 900, action: 'HOLD', candidateId: 'HOLD' },
    ]);
    expect(recent.map((r) => r.ts)).toEqual([T - 900, T - 1800, T - 7200]); // keeps the last switch
    const ctx = buildDecisionContext({ seq: 7, triggers: ['HEARTBEAT'], market, book, pre, policy: DEFAULT_POLICY, evaluation, anomalies: [], recent, anonymize: true });
    expect(ctx).toMatchObject({ cycle: 7, trigger: 'HEARTBEAT', anonymize: true, book: { currentCandidateId: 'V2_W5_F100', inRange: true } });
    expect(ctx.book.navUsd).toBeCloseTo(2000, 6);
    expect(ctx.policyFlags?.newActionsAllowed).toBe(true);
    expect(ctx.policyLimits?.cooldownSec).toBe(DEFAULT_POLICY.cooldownSec);
    expect(ctx.market.volume24hUsd).toBeGreaterThan(0);
    expect(ctx.recentDecisions).toHaveLength(3);

    const un = untriggeredDecision(evaluation, { triggered: false, reasons: [] });
    expect(un).toMatchObject({ source: 'untriggered', provider: 'none', output: { action: 'HOLD', candidateId: 'HOLD' }, promptHash: '', calls: [] });
  });
});
