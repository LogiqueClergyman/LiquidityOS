import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { RuleAction, RuleFacts, RuleStep, StandingRule } from '../../src/agentic/contract.ts';
import { LookaheadError } from '../../src/data/source.ts';
import type { PortfolioMarket, RealizedPortfolioMarket } from '../../src/earn/contract.ts';
import { HistoricalPortfolioSource } from '../../src/earn/source.ts';
import { benchmarkHoldings, valueUsd } from '../../src/earn/portfolio.ts';
import { defaultRecentreRule } from '../../src/earn/policy/engine-policy.ts';
import { gradeSession, percentileInQuantiles, realizePolicy, type RealizeSource } from '../../src/earn/policy/realize.ts';
import { buildTarget } from '../../src/earn/policy/targets.ts';
import { DEV_MIN_DATA_TS } from '../../src/replay/windows.ts';
import type { SwapEvent } from '../../src/types.ts';
import { emptyPot, syntheticMarket } from './fixtures.ts';
import { L2_RAW, p2Swap, RR0, RS0, RT0 } from './realized-fixtures.ts';

const DAY = 86_400;
const t = RT0; // synthetic decision time (aligned to 300 s)

/** R path: RR0 for the first 12 slots, then +3% (one jump), constant S. One pool-2 swap per slot ending at the slot price. */
function rAt(k: number): number {
  return k < 12 ? RR0 : RR0 * 1.03;
}

function syntheticSource(clock: number, opts: { stakingApr?: number } = {}): RealizeSource & { calls: number } {
  const swapOf = (k: number): SwapEvent => p2Swap(rAt(k), { inAsset: k % 2 === 0 ? 'HBAR' : 'SAUCE', amountIn: k % 2 === 0 ? 200 : 1000, liquidityRaw: L2_RAW, ts: t + k * 300 + 150 });
  const src = {
    calls: 0,
    now: () => clock,
    pricesAtSync: (ts: number) => {
      if (ts > clock) throw new LookaheadError('pricesAt', ts, clock);
      const k = Math.floor((ts - t) / 300) - 1;
      return { S: RS0, R: k < 0 ? RR0 : rAt(k) };
    },
    realizedBetweenSync: (t0: number, t1: number): RealizedPortfolioMarket => {
      if (t1 > clock) throw new LookaheadError('realizedBetween', t1, clock);
      src.calls++;
      const swaps: SwapEvent[] = [];
      for (let k = Math.ceil((t0 - t - 150) / 300); t + k * 300 + 150 < t1; k++) if (k >= 0) swaps.push(swapOf(k));
      const kEnd = Math.floor((t1 - t) / 300) - 1;
      return {
        t0,
        t1,
        swaps: { 'v2:2': swaps },
        v1VolumesUsd: {},
        v1PoolLraw: {},
        incentives: {},
        v1StakedLpRaw: {},
        S_end: RS0,
        R_end: kEnd < 0 ? RR0 : rAt(kEnd),
        stakingAprHbar: opts.stakingApr ?? 0,
      };
    },
  };
  return src;
}

const market: PortfolioMarket = syntheticMarket({ ts: t, S: RS0, R: RR0, p2Lraw: L2_RAW });
const pot = emptyPot(t, { USDC: 1000, HBAR: 1000 / RS0 }, false);
const p2Target = { decision: 'PROPOSE' as const, target: { legs: [{ pool: 'v2:2' as const, widthPct: 0.6 as const, fracNav: 0.2 }] } };
const p2Rule: StandingRule = defaultRecentreRule('v2:2', 0.6);

function recordingStep(): { step: RuleStep; facts: RuleFacts[]; fired: number[] } {
  const facts: RuleFacts[] = [];
  const fired: number[] = [];
  const step: RuleStep = (_rule, f): RuleAction => {
    facts.push(f);
    if (f.beyondPct > 0 && f.fires24h < 6) {
      fired.push(f.t);
      return { kind: 'recentre' };
    }
    return { kind: 'none' };
  };
  return { step, facts, fired };
}

describe('realizePolicy (synthetic history)', () => {
  it('HOLD of an idle pot without staking equals the benchmark', () => {
    const r = realizePolicy({ pot, decision: { decision: 'HOLD', target: null }, rule: null, t, horizonDays: 1, source: syntheticSource(t + DAY), deps: { ruleStep: () => ({ kind: 'none' }), buildTarget } });
    expect(r.excessUsd).toBeCloseTo(0, 9);
    expect(r.recentres).toBe(0);
  });

  it('re-centres exactly when ruleStep says, charges the costs and grades vs the mandate benchmark', () => {
    const src = syntheticSource(t + DAY);
    const rs = recordingStep();
    const r = realizePolicy({ pot, decision: p2Target, rule: p2Rule, t, horizonDays: 1, source: src, deps: { ruleStep: rs.step, buildTarget }, market });
    expect(src.calls).toBe(288);
    expect(rs.facts.length).toBe(288); // checkSec 300
    expect(rs.fired).toEqual([t + 13 * 300]); // the slot-12 price (+3%) is first seen at its slot end
    expect(r.recentres).toBe(1);
    expect(r.events.map((e) => e.t)).toEqual(rs.fired);
    const firstOut = rs.facts.find((f) => f.beyondPct > 0);
    expect(firstOut?.outOfRangeSec).toBe(0);
    expect(rs.facts.every((f) => f.incentiveUsdPerDay === null)).toBe(true);
    const built = buildTarget(pot, p2Target.target, market);
    if (!built.ok) throw new Error('build');
    expect(r.entryCostUsd).toBeCloseTo(built.costUsd, 9);
    const recentreCost = r.events[0]?.costUsd ?? 0;
    expect(recentreCost).toBeGreaterThan(0.3);
    expect(r.components.costs).toBeCloseTo(built.costUsd + recentreCost, 9);
    expect(r.endState.costsUsd - pot.costsUsd).toBeCloseTo(built.costUsd + recentreCost, 9);
    // benchmark: the pot's holdings at t with SAUCE as HBAR, valued at the end prices
    const bench = valueUsd(benchmarkHoldings(pot, RS0, RR0), RS0, RR0 * 1.03);
    expect(r.benchEndUsd).toBeCloseTo(bench, 9);
    expect(r.excessUsd).toBeCloseTo(r.navEndUsd - bench, 9);
    const c = r.components;
    expect(c.fees + c.incentives + c.staking - c.costs + c.priceEffect).toBeCloseTo(r.excessUsd, 9);
    expect(c.fees).toBeGreaterThan(0);
    // the re-centred band contains the new price
    const leg = r.endState.positions.find((p) => p.pool === 'v2:2');
    expect(leg?.kind === 'V2' && leg.Pa < RR0 * 1.03 && leg.Pb > RR0 * 1.03).toBe(true);
  });

  it('a static rule (or none) never re-centres; an exit action exits the leg', () => {
    const r = realizePolicy({ pot, decision: p2Target, rule: null, t, horizonDays: 1, source: syntheticSource(t + DAY), deps: { ruleStep: () => ({ kind: 'recentre' }), buildTarget }, market });
    expect(r.recentres).toBe(0);
    const ex = realizePolicy({ pot, decision: p2Target, rule: { ...p2Rule, expiresInH: 6 }, t, horizonDays: 1, source: syntheticSource(t + DAY), deps: { ruleStep: (rule, f) => (f.expired ? { kind: 'exit', reason: 'EXPIRED' } : { kind: 'none' }), buildTarget }, market });
    expect(ex.exits).toBe(1);
    expect(ex.events[0]).toMatchObject({ t: t + 6 * 3600, kind: 'exit', reason: 'EXPIRED' });
    expect(ex.endState.positions.some((p) => p.pool === 'v2:2')).toBe(false);
    expect(ex.endState.idle.SAUCE).toBe(0);
  });

  it('requires the source clock ≥ t + H', () => {
    expect(() => realizePolicy({ pot, decision: p2Target, rule: p2Rule, t, horizonDays: 1, source: syntheticSource(t + DAY - 300), deps: { ruleStep: () => ({ kind: 'none' }), buildTarget }, market })).toThrow(LookaheadError);
  });

  it('gradeSession: agent vs engine vs HOLD, deviation, regret, forecast percentile; day 7 null before the clock', () => {
    const g = gradeSession({
      t,
      pot,
      agent: { decision: p2Target, rule: p2Rule, forecast: { excessUsd: { mean: 0, p05: -5, p50: 0, p95: 5, cvar5: -6, cvar5Se: 0.1 }, day1Usd: { mean: 0, p05: -2, p50: 0, p95: 2 } } },
      engine: { decision: { decision: 'HOLD', target: null }, rule: null },
      source: syntheticSource(t + DAY),
      deps: { ruleStep: recordingStep().step, buildTarget },
      market,
    });
    expect(g.day7).toBeNull();
    expect(g.day1.holdRel).toBeCloseTo(0, 9);
    expect(g.day1.engineRel).toBeCloseTo(0, 9);
    expect(g.day1.deviationValue).toBeCloseTo(g.day1.agentRel - g.day1.engineRel, 12);
    expect(g.day1.regret).toBeCloseTo(Math.max(g.day1.agentRel, 0) - g.day1.agentRel, 12);
    expect(g.day1.forecastPct).toBe(percentileInQuantiles(g.day1.agentRel, { p05: -2, p50: 0, p95: 2 }));
    expect(percentileInQuantiles(0, { p05: -2, p50: 0, p95: 2 })).toBe(50);
    expect(percentileInQuantiles(-100, { p05: -2, p50: 0, p95: 2 })).toBe(0);
    expect(percentileInQuantiles(1, { p05: -2, p50: 0, p95: 2 })).toBeCloseTo(72.5, 9);
  });
});

const DB_PATH = resolve(import.meta.dirname, '../../data/liquidityos.db');
const T_REAL = 1_789_344_000; // 2026-09-14T00:00:00Z (DEV/TUNE, ≥ 2026-09-12; data floor 2026-09-05)

describe.skipIf(!existsSync(DB_PATH))('realizePolicy (real DEV 7-day window, read-only DB)', () => {
  it('pool-9 recentre policy vs HOLD on 2026-09-14 → 09-21', { timeout: 120_000 }, () => {
    expect(T_REAL).toBeGreaterThanOrEqual(1_788_566_400);
    const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    try {
      const src = new HistoricalPortfolioSource(db, { now: T_REAL + 7 * DAY, minDataTs: DEV_MIN_DATA_TS });
      const realMarket = src.portfolioMarketSync(T_REAL);
      const S0 = realMarket.base.S;
      const realPot = emptyPot(T_REAL, { USDC: 1000, HBAR: 1000 / S0 }, true);
      const rule = defaultRecentreRule('v2:9', 2.4);
      const steps: RuleFacts[] = [];
      const ruleStep: RuleStep = (r, f) => {
        steps.push(f);
        return f.expired ? { kind: 'exit', reason: 'EXPIRED' } : f.beyondPct > 0 && f.fires24h < r.maxFiresPer24h ? { kind: 'recentre' } : { kind: 'none' };
      };
      const r = realizePolicy({ pot: realPot, decision: { decision: 'PROPOSE', target: { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.5 }] } }, rule, t: T_REAL, horizonDays: 7, source: src, deps: { ruleStep, buildTarget }, market: realMarket });
      const hold = realizePolicy({ pot: realPot, decision: { decision: 'HOLD', target: null }, rule: null, t: T_REAL, horizonDays: 7, source: src, deps: { ruleStep, buildTarget } });
      expect(Number.isFinite(r.excessUsd)).toBe(true);
      expect(r.navStartUsd).toBeCloseTo(2000, 6);
      expect(r.components.fees).toBeGreaterThan(0);
      expect(r.exits).toBe(1); // expires after 48 h
      expect(r.events.at(-1)).toMatchObject({ kind: 'exit', reason: 'EXPIRED', t: T_REAL + 48 * 3600 });
      expect(steps.length).toBe(48 * 12);
      const c = r.components;
      expect(c.fees + c.incentives + c.staking - c.costs + c.priceEffect).toBeCloseTo(r.excessUsd, 6);
      // HOLD of an idle staked pot: excess = staking only
      expect(hold.excessUsd).toBeCloseTo(hold.components.staking, 6);
      expect(hold.components.staking).toBeGreaterThan(0);
      expect(() => realizePolicy({ pot: realPot, decision: { decision: 'HOLD', target: null }, rule: null, t: T_REAL + 1, horizonDays: 7, source: src, deps: { ruleStep, buildTarget } })).toThrow(LookaheadError);
    } finally {
      db.close();
    }
  });
});
