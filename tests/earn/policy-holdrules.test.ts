/**
 * Regression: HOLD is simulated WITH the pot's active standing rules (PolicySimRequest.holdRules), so the engine does
 * not see "the current pot under its own rule" as a better option than HOLD and flip between the two.
 */
import { describe, expect, it } from 'vitest';
import type { ActiveRule } from '../../src/agentic/contract.ts';
import { holdRulesOf } from '../../src/earn/policy/engine-policy.ts';
import { holdVariant, simulatePolicy } from '../../src/earn/policy/simulate.ts';
import { devSnapshot } from '../agentic/analysis-fixture.ts';
import { rule, variant, withV2Leg } from './policy-sim-helpers.ts';

const SEED = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

describe('holdRules', () => {
  const snap = devSnapshot();
  const S = snap.market.base.S;
  const R = snap.market.R;
  const pot = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, S, R);
  const r = rule('v2:2', { widthPct: 1.2 });

  it('holdVariant attaches only rules whose pool is held as a V2 leg', () => {
    expect(holdVariant(pot, [r]).rules).toEqual([r]);
    expect(holdVariant(pot, [rule('v2:9', { widthPct: 2.4 })]).rules).toEqual([]);
    expect(holdVariant(snap.pot, [r]).rules).toEqual([]);
  });

  it('HOLD with the active rule equals the same pot simulated as a variant with that rule (same seed)', () => {
    const res = simulatePolicy({ ...snap, pot }, { horizonDays: 7, seedHex: SEED, paths: 400, holdRules: [r], variants: [variant('SAME', pot, [r])] });
    const hold = res.rows.find((x) => x.id === 'HOLD')!;
    const same = res.rows.find((x) => x.id === 'SAME')!;
    expect(hold.excessUsd.mean).toBeCloseTo(same.excessUsd.mean, 9);
    expect(hold.recentres).toBeCloseTo(same.recentres, 9);
    expect(Math.abs(same.vsHold!.meanDiffUsd)).toBeLessThan(1e-9);
  });

  it('without holdRules the HOLD row is the static pot (no re-centres)', () => {
    const res = simulatePolicy({ ...snap, pot }, { horizonDays: 7, seedHex: SEED, paths: 400, variants: [] });
    expect(res.rows[0]!.recentres).toBe(0);
  });

  it('holdRulesOf keeps ACTIVE rules only', () => {
    const mk = (status: ActiveRule['status']): ActiveRule => ({ id: 'R1', version: 1, rule: r, status, createdTs: 0, expiresTs: 1, firesTotal: 0, fires24h: 0, netVsHoldUsd: null });
    expect(holdRulesOf({ activeRules: [mk('ACTIVE'), mk('SUSPENDED'), mk('EXPIRED')] })).toEqual([r]);
    expect(holdRulesOf({})).toEqual([]);
  });
});
