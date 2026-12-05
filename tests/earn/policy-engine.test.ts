import { describe, expect, it } from 'vitest';
import { makeRng } from '../../src/engine/prng.ts';
import { navUsd } from '../../src/earn/portfolio.ts';
import { createEarnPolicyEngine } from '../../src/earn/policy/index.ts';
import { chooseEnginePolicy, defaultRecentreRule, engineBatchSeed, engineMenu, snapshotKey } from '../../src/earn/policy/engine-policy.ts';
import { buildTarget } from '../../src/earn/policy/targets.ts';
import { emptyPot, syntheticMarket } from './fixtures.ts';
import { fakeCheckRisk, fakeSimulate, fakeSnap } from './policy-fakes.ts';

const market = syntheticMarket({ S: 0.08, R: 0.13 });
const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 }, true);
const nav = navUsd(pot, market.base.S, market.R);
const snap = fakeSnap(pot, market);

describe('engine menu', () => {
  it('has RESERVE, 9 pool-2 recentre, V156, 4 pool-9 variants with the default recentre rule', () => {
    const menu = engineMenu();
    expect(menu.map((m) => m.id)).toEqual([
      'RESERVE',
      'P2_W0.6_F10_RECENTRE',
      'P2_W0.6_F25_RECENTRE',
      'P2_W0.6_F40_RECENTRE',
      'P2_W1.2_F10_RECENTRE',
      'P2_W1.2_F25_RECENTRE',
      'P2_W1.2_F40_RECENTRE',
      'P2_W2.4_F10_RECENTRE',
      'P2_W2.4_F25_RECENTRE',
      'P2_W2.4_F40_RECENTRE',
      'V156_F25',
      'P9_W2.4_F50_STATIC',
      'P9_W2.4_F50_RECENTRE',
      'P9_W4.8_F50_STATIC',
      'P9_W4.8_F50_RECENTRE',
    ]);
    const r = menu.find((m) => m.id === 'P9_W4.8_F50_RECENTRE')?.rule;
    expect(r).toMatchObject({ pool: 'v2:9', kind: 'recentre', widthPct: 4.8, checkSec: 300, delaySec: 0, thresholdPct: 0, minIncentiveUsdPerDay: null, exitIfIncentiveBelowUsdPerDay: null, stopLossPctNav: null, maxFiresPer24h: 6, expiresInH: 48 });
    expect(menu.find((m) => m.id === 'P9_W4.8_F50_STATIC')?.rule).toBeNull();
    expect(menu[0]?.target.legs).toEqual([]);
  });
});

describe('chooseEnginePolicy', () => {
  it('picks the max-mean passing variant, batches ≤ 4 with derived seeds, skips mandate failures, deterministic', () => {
    const { simulate, calls } = fakeSimulate(nav, { HOLD: 1, 'P2_W1.2_F10_RECENTRE': 9, 'P9_W4.8_F50_RECENTRE': 6, 'P9_W2.4_F50_STATIC': 4 });
    const deps = { simulate, checkRisk: fakeCheckRisk({ fail: ['P2_W1.2_F10_RECENTRE'] }), buildTarget };
    const c = chooseEnginePolicy(snap, deps);
    expect(c.decision).toBe('PROPOSE');
    expect(c.id).toBe('P9_W4.8_F50_RECENTRE');
    expect(c.target?.legs[0]).toEqual({ pool: 'v2:9', widthPct: 4.8, fracNav: 0.5 });
    expect(c.rule?.kind).toBe('recentre');
    expect(c.meanPctNav).toBeCloseTo((6 / nav) * 100, 9);
    // pool-2 F40 at ±2.4% breaks the worst-case SAUCE cap → skipped before simulation
    expect(c.reason).toContain('P2_W2.4_F40_RECENTRE (MANDATE)');
    expect(c.menu[0]?.id).toBe('HOLD');
    expect(c.menu.find((m) => m.id === 'P2_W1.2_F10_RECENTRE')?.pass).toBe(false);
    const key = snapshotKey(snap);
    calls.forEach((call, i) => {
      expect(call.req.variants.length).toBeLessThanOrEqual(4);
      expect(call.req.horizonDays).toBe(7);
      expect(call.req.paths).toBe(2000);
      expect(call.req.seedHex).toBe(engineBatchSeed(key, i));
    });
    expect(new Set(calls.map((x) => x.req.seedHex)).size).toBe(calls.length);
    const simulatedIds = calls.flatMap((x) => x.req.variants.map((v) => v.id));
    expect(simulatedIds).not.toContain('P2_W2.4_F40_RECENTRE');
    expect(c.menu.length).toBe(simulatedIds.length + 1);
    const again = chooseEnginePolicy(snap, { simulate: fakeSimulate(nav, { HOLD: 1, 'P2_W1.2_F10_RECENTRE': 9, 'P9_W4.8_F50_RECENTRE': 6, 'P9_W2.4_F50_STATIC': 4 }).simulate, checkRisk: fakeCheckRisk({ fail: ['P2_W1.2_F10_RECENTRE'] }), buildTarget });
    expect(again).toEqual(c);
  });

  it('snapshot key depends on t, pot and history.endTs only', () => {
    const k = snapshotKey(snap);
    const other = { ...snap, incentives: { epoch: 3, hoursToEpoch: 1, usdPerDayPer1k: {}, trend: {} } };
    expect(snapshotKey(other)).toBe(k);
    expect(snapshotKey({ ...snap, t: snap.t + 300 })).not.toBe(k);
    expect(snapshotKey({ ...snap, history: { ...snap.history, endTs: snap.history.endTs - 300 } })).not.toBe(k);
  });

  it('HOLD when the edge is within the buffer (floor $0.5 or 2 × paired se)', () => {
    const small = chooseEnginePolicy(snap, { simulate: fakeSimulate(nav, { HOLD: 1, 'P9_W4.8_F50_RECENTRE': 1.4 }).simulate, checkRisk: fakeCheckRisk(), buildTarget });
    expect(small.decision).toBe('HOLD');
    expect(small.target).toBeNull();
    expect(small.reason).toContain('buffer $0.50');
    const noisy = chooseEnginePolicy(snap, { simulate: fakeSimulate(nav, { HOLD: 1, 'P9_W4.8_F50_RECENTRE': 4 }, { 'P9_W4.8_F50_RECENTRE': 2 }).simulate, checkRisk: fakeCheckRisk(), buildTarget });
    expect(noisy.decision).toBe('HOLD');
    expect(noisy.reason).toContain('buffer $4.00');
  });

  it('HOLD when nothing passes the risk budget', () => {
    const ids = engineMenu().map((m) => m.id);
    const c = chooseEnginePolicy(snap, { simulate: fakeSimulate(nav, { HOLD: 0, RESERVE: 5 }).simulate, checkRisk: fakeCheckRisk({ fail: ids }), buildTarget });
    expect(c.decision).toBe('HOLD');
    expect(c.reason).toContain('no variant passes');
  });

  it('re-runs an MC_NOISE variant alone at 4,000 paths with its batch seed', () => {
    const fs = fakeSimulate(nav, { HOLD: 0, 'V156_F25': 7 });
    const c = chooseEnginePolicy(snap, { simulate: fs.simulate, checkRisk: fakeCheckRisk({ noisy: ['V156_F25'], pathsOf: fs.pathsOf }), buildTarget });
    expect(c.id).toBe('V156_F25');
    expect(c.reason).toContain('re-run at 4,000 paths');
    const rerun = fs.calls.find((x) => x.req.paths === 4000);
    expect(rerun?.req.variants.map((v) => v.id)).toEqual(['V156_F25']);
    const batch = fs.calls.find((x) => x.req.paths === 2000 && x.req.variants.some((v) => v.id === 'V156_F25'));
    expect(rerun?.req.seedHex).toBe(batch?.req.seedHex);
    // still noisy at 4,000 → not chosen
    const stubborn = chooseEnginePolicy(snap, { simulate: fs.simulate, checkRisk: fakeCheckRisk({ noisy: ['V156_F25'] }), buildTarget });
    expect(stubborn.decision).toBe('HOLD');
  });
});

describe('createEarnPolicyEngine (real simulate / checkRisk / ruleStep, synthetic history)', () => {
  const real = createEarnPolicyEngine();
  const rng = makeRng('0123456789abcdef0123456789abcdef');
  const n = 14 * 288;
  const g = (s: number) => Array.from({ length: n }, () => s * rng.normal());
  const m2 = syntheticMarket({ S: 0.08, R: 0.13, p2Lari: [{ program: 'lari', asset: 'SAUCE', ratePerSec: 0.05, quality: 'exact' }] });
  const s2 = fakeSnap(emptyPot(m2.ts, { USDC: 1000, HBAR: 12_500 }, true), m2);
  s2.history = {
    ...s2.history,
    sRet: g(0.0015),
    rRet: g(0.001),
    vol: { 'v2:9': Array(n).fill(2000), 'v2:2': Array(n).fill(300), 'v1:160': Array(n).fill(50), 'v1:156': Array(n).fill(30) },
    hourlyS: Array.from({ length: 336 }, () => 0.006 * rng.normal()),
    hourlyR: Array.from({ length: 336 }, () => 0.004 * rng.normal()),
    liquidity: { 'v2:9': { lraw: [2e14], timeWeights: [1], notionalWeights: [1] }, 'v2:2': { lraw: [6e14], timeWeights: [1], notionalWeights: [1] } },
  };

  it('chooses from the full menu with risk results', { timeout: 60_000 }, () => {
    const c = real.enginePolicy(s2);
    expect(c.menu[0]?.id).toBe('HOLD');
    expect(c.menu.length).toBeGreaterThan(8);
    for (const m of c.menu) expect(Number.isFinite(m.meanPctNav) && Number.isFinite(m.worstWeekPctNav)).toBe(true);
    expect(['HOLD', 'PROPOSE']).toContain(c.decision);
  });

  it('evaluateTarget and validateProposal agree (same seed ⇒ same numbers)', { timeout: 60_000 }, () => {
    const target = { legs: [{ pool: 'v2:9' as const, widthPct: 4.8 as const, fracNav: 0.25 }] };
    const rule = defaultRecentreRule('v2:9', 4.8);
    const seed = 'ab'.repeat(32);
    const ev = real.evaluateTarget(s2, target, rule, seed);
    const v = real.validateProposal(s2, { decision: 'PROPOSE', target, rule, justification: 'Recentre band per evaluation.', cites: ['t1'], confidence: 'low', memory: null }, { evaluatedCalls: [{ id: 't1', target, rule, seed }], citedOutputs: { t1: '{}' }, briefingJson: '{}', turnoverTodayUsd: 0, autonomyCapUsd: 1000 });
    expect(v.sim?.rows).toEqual(ev.sim?.rows);
    expect(v.accepted).toBe(ev.failCodes.length === 0);
    if (!v.accepted) expect(v.codes).toEqual(ev.failCodes);
  });
});
