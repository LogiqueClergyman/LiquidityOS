/**
 * Agent-mode calendar additions to src/replay/windows.ts (research/17 §7): HOLDOUT-2 and its data floor, the guard and
 * the window lookup — and that the earlier windows / floors are unchanged (backward compatible).
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_WINDOWS,
  DEV_MIN_DATA_TS,
  HOLDOUT,
  HOLDOUT2,
  HOLDOUT2_MIN_DATA_TS,
  HOLDOUT_MIN_DATA_TS,
  Holdout2Error,
  TUNE,
  VALIDATE,
  WARMUP_A,
  WARMUP_C,
  agentWindowByName,
  assertNotHoldout,
  assertNotHoldout2,
  minDataTsFor,
} from '../../src/replay/windows.ts';

const ts = (s: string) => Date.parse(s) / 1000;

describe('HOLDOUT-2 calendar', () => {
  it('bounds: 2026-03-08 → 06-05, data floor 03-01 (WARMUP_C), day-7 grades end before WARMUP_A / HOLDOUT-1', () => {
    expect(HOLDOUT2.start).toBe(ts('2026-03-08T00:00:00Z'));
    expect(HOLDOUT2.end).toBe(ts('2026-06-05T00:00:00Z'));
    expect(HOLDOUT2_MIN_DATA_TS).toBe(ts('2026-03-01T00:00:00Z'));
    expect(WARMUP_C.end).toBe(HOLDOUT2.start);
    expect(HOLDOUT2.end + 7 * 86_400).toBeLessThan(HOLDOUT.start);
    expect(HOLDOUT2.end).toBeLessThan(WARMUP_A.start);
    expect(Object.keys(AGENT_WINDOWS)).toEqual(['tune', 'validate', 'holdout2']);
  });

  it('assertNotHoldout2 refuses any overlap unless allowed; touching bounds are fine', () => {
    expect(() => assertNotHoldout2(HOLDOUT2.start, HOLDOUT2.end)).toThrow(Holdout2Error);
    expect(() => assertNotHoldout2(HOLDOUT2.end - 1, HOLDOUT2.end + 86_400)).toThrow(Holdout2Error);
    expect(() => assertNotHoldout2(HOLDOUT2.start, HOLDOUT2.end, true)).not.toThrow();
    expect(() => assertNotHoldout2(HOLDOUT2_MIN_DATA_TS, HOLDOUT2.start)).not.toThrow();
    expect(() => assertNotHoldout2(HOLDOUT2.end, HOLDOUT.start)).not.toThrow();
    expect(() => assertNotHoldout2(2, 1)).toThrow(/invalid interval/);
    // the HOLDOUT-1 guard is independent (HOLDOUT-2 does not overlap HOLDOUT-1)
    expect(() => assertNotHoldout(HOLDOUT2.start, HOLDOUT2.end)).not.toThrow();
  });

  it('agentWindowByName: holdout2 needs the acknowledgement', () => {
    expect(agentWindowByName('tune')).toBe(TUNE);
    expect(agentWindowByName('test')).toBe(VALIDATE);
    expect(() => agentWindowByName('holdout2')).toThrow(Holdout2Error);
    expect(agentWindowByName('holdout2', true)).toBe(HOLDOUT2);
    expect(() => agentWindowByName('holdout')).toThrow(/unknown agent-mode window/);
  });

  it('minDataTsFor: HOLDOUT-2 → 03-01; the earlier floors are unchanged', () => {
    expect(minDataTsFor(HOLDOUT2)).toBe(HOLDOUT2_MIN_DATA_TS);
    expect(minDataTsFor(HOLDOUT)).toBe(HOLDOUT_MIN_DATA_TS);
    expect(minDataTsFor(TUNE)).toBe(DEV_MIN_DATA_TS);
    expect(minDataTsFor(VALIDATE)).toBe(DEV_MIN_DATA_TS);
  });
});
