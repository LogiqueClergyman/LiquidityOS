import { describe, expect, it } from 'vitest';
import { RISK_BUDGETS, type PolicySimRow, type SessionSnapshot } from '../../src/agentic/contract.ts';
import type { PoolKey, PortfolioState } from '../../src/earn/contract.ts';
import { backtestRules } from '../../src/earn/policy/backtest.ts';
import { makePaths7d, POOL_KEYS } from '../../src/earn/policy/paths7d.ts';
import { checkRisk, checkVariantRisk, needsMorePaths, variantStressLosses } from '../../src/earn/policy/risk.ts';
import { buildSimContext, mean, pairedDiff, potNavUsd, runVariant, simulatePolicy, vPerL, type SimContext } from '../../src/earn/policy/simulate.ts';
import { stressLogPath } from '../../src/earn/policy/stress.ts';
import { devSnapshot, syntheticSnapshot } from '../agentic/analysis-fixture.ts';
import { clonePot, rule, variant, withV2Leg } from './policy-sim-helpers.ts';

const SEED = 'aa11bb22cc33dd44ee55ff6600778899';

function flatPaths(S0: number, R0: number, T: number, vols: Partial<Record<PoolKey, number>>, rJump?: { at: number; factor: number }) {
  const S = new Float64Array(T + 1).fill(S0);
  const R = new Float64Array(T + 1).fill(R0);
  if (rJump) for (let t = rJump.at; t <= T; t++) R[t] = R0 * rJump.factor;
  const idx = new Int32Array(T);
  for (let t = 0; t < T; t++) idx[t] = t;
  const volRows = {} as Record<PoolKey, Float64Array>;
  for (const k of POOL_KEYS) volRows[k] = new Float64Array(T).fill(vols[k] ?? 0);
  return { N: 1, T, S, R, idx, volRows };
}

function zeroIncentives(ctx: SimContext): void {
  for (const k of POOL_KEYS) ctx.pools[k].rates = { lari: { USDC: 0, HBAR: 0, SAUCE: 0 }, other: { USDC: 0, HBAR: 0, SAUCE: 0 }, any: false };
}

function hbarOnlyPot(snap: SessionSnapshot, usd: number, staked: boolean): PortfolioState {
  return { ts: snap.t, idle: { USDC: 0, HBAR: usd / snap.market.base.S, SAUCE: 0 }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: staked };
}

describe('accounting identities (deterministic paths)', () => {
  const snap = syntheticSnapshot();
  const S0 = snap.market.base.S;
  const R0 = snap.market.R;

  it('flat prices: excess = fees + incentives + staking − costs; fees and LARI match the hand formula', () => {
    const T = 288;
    const ctx = buildSimContext(snap, T);
    const start = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, S0, R0);
    const run = runVariant(ctx, flatPaths(S0, R0, T, { 'v2:2': 300 }), variant('static', start));
    const e = run.excess[0]!;
    const comp = run.fees[0]! + run.incentives[0]! + run.staking[0]! - run.costs[0]!;
    expect(e).toBeCloseTo(comp, 9);
    const pos = start.positions[0]!;
    const lraw = pos.L * 1e7;
    const p = ctx.pools['v2:2'];
    const feeHand = T * 300 * p.feeRate * p.lpShare * 0.7 * p.shareFee!.at(lraw);
    expect(run.fees[0]!).toBeCloseTo(feeHand, 9);
    const lari = snap.market.p2.incentives;
    const incHand = T * 300 * p.share!.at(lraw) * lari.reduce((a, s) => a + s.ratePerSec * (s.asset === 'SAUCE' ? R0 * S0 : s.asset === 'HBAR' ? S0 : 1), 0);
    expect(run.incentives[0]!).toBeCloseTo(incHand, 9);
    const stakingHand = start.idle.HBAR * snap.market.stakingAprHbar * (T * 300) / (365 * 86400) * S0;
    expect(run.staking[0]!).toBeCloseTo(stakingHand, 9);
    expect(run.timeInRange).toBe(1);
  });

  it('V1 legs: fees by ℓ/(poolL + ℓ), farm rewards only when staked, value 2L√P', () => {
    const T = 288;
    const ctx = buildSimContext(snap, T);
    const v156 = snap.market.v156;
    const valueUsd = 400;
    const L = valueUsd / S0 / (2 * Math.sqrt(R0)); // 2L√R HBAR = $400
    const mk = (staked: boolean): PortfolioState => {
      const p = clonePot({ ...snap.pot, stakeIdleHbar: false });
      p.idle.HBAR -= valueUsd / S0;
      p.positions.push({ pool: 'v1:156', kind: 'V1', L, staked });
      return p;
    };
    expect(potNavUsd(mk(true), S0, R0)).toBeCloseTo(potNavUsd(snap.pot, S0, R0), 6);
    const ps = flatPaths(S0, R0, T, { 'v1:156': 50 });
    const st = runVariant(ctx, ps, variant('staked', mk(true)));
    const un = runVariant(ctx, ps, variant('unstaked', mk(false)));
    const lraw = L * 1e7;
    const feeHand = T * 50 * v156.feeRate * v156.lpShare * (lraw / (v156.poolLraw + lraw));
    expect(st.fees[0]!).toBeCloseTo(feeHand, 9);
    expect(un.fees[0]!).toBeCloseTo(feeHand, 9);
    expect(un.incentives[0]!).toBe(0);
    const ourLp = v156.lpSupplyRaw > 0 && v156.poolLraw > 0 ? (lraw * v156.lpSupplyRaw) / v156.poolLraw : lraw;
    const farmHand = T * 300 * v156.incentives.reduce((a, s) => a + s.ratePerSec, 0) * (ourLp / (v156.stakedLpRaw + ourLp)) * R0 * S0;
    expect(farmHand).toBeGreaterThan(0);
    expect(st.incentives[0]!).toBeCloseTo(farmHand, 9);
    expect(st.excess[0]!).toBeCloseTo(st.fees[0]! + st.incentives[0]!, 9);
  });

  it('re-centre conserves value minus costs; exit converts to HBAR minus costs', () => {
    const T = 288;
    const ctx = buildSimContext(snap, T);
    zeroIncentives(ctx);
    const start = withV2Leg({ ...snap.pot, stakeIdleHbar: false }, 'v2:2', 1.2, 0.25, S0, R0);
    const ps = flatPaths(S0, R0, T, {}, { at: 1, factor: 1.05 });
    const st = runVariant(ctx, ps, variant('static', start));
    const rc = runVariant(ctx, ps, variant('rc', start, [rule('v2:2')]));
    expect(rc.recentres).toBe(1);
    expect(rc.costs[0]!).toBeGreaterThan(0.5);
    expect(rc.excess[0]! - st.excess[0]!).toBeCloseTo(-rc.costs[0]!, 9);
    const ex = runVariant(ctx, ps, variant('exit', start, [rule('v2:2', { kind: 'static', exitIfIncentiveBelowUsdPerDay: 1 })]));
    expect(ex.exits).toBe(1);
    expect(ex.excess[0]! - st.excess[0]!).toBeCloseTo(-ex.costs[0]!, 9);
    // pool-9 re-centre: same identity with the engine transitionCost
    const s9 = withV2Leg({ ...snap.pot, stakeIdleHbar: false }, 'v2:9', 2.4, 0.25, S0, R0);
    const ps9 = flatPaths(S0, R0, T, {});
    for (let t = 1; t <= T; t++) ps9.S[t] = S0 * 1.04;
    const st9 = runVariant(ctx, ps9, variant('s9', s9));
    const rc9 = runVariant(ctx, ps9, variant('r9', s9, [rule('v2:9', { widthPct: 2.4 })]));
    expect(rc9.recentres).toBe(1);
    expect(rc9.excess[0]! - st9.excess[0]!).toBeCloseTo(-rc9.costs[0]!, 9);
  });

  it('rule expiry exits the leg (contract semantics) and fires are capped per 24 h', () => {
    const T = 2016;
    const ctx = buildSimContext(snap, T);
    const start = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, S0, R0);
    const ps = flatPaths(S0, R0, T, {});
    // alternate the price far above / below the band every 5 minutes → wants to re-centre at every check
    for (let t = 1; t <= T; t++) ps.R[t] = R0 * (t % 2 === 0 ? 1.1 : 0.9);
    const r = runVariant(ctx, ps, variant('rc', start, [rule('v2:2', { maxFiresPer24h: 3, expiresInH: 48 })]));
    expect(r.recentres).toBe(6); // 3 per trailing 24 h over the 48 h life
    expect(r.exits).toBe(1); // EXPIRED at 48 h
  });
});

describe('simulatePolicy on simulated paths', () => {
  it('idle USDC/HBAR pot: HOLD excess equals staking on every path', () => {
    const snap = syntheticSnapshot();
    const res = simulatePolicy(snap, { horizonDays: 7, seedHex: SEED, paths: 400, variants: [] });
    const hold = res.rows[0]!;
    expect(hold.id).toBe('HOLD');
    expect(hold.componentsUsd.priceEffect).toBeCloseTo(0, 9);
    expect(hold.excessUsd.mean).toBeCloseTo(hold.componentsUsd.staking, 9);
    const nav = potNavUsd(snap.pot, snap.market.base.S, snap.market.R);
    const expected = (nav / 2) * snap.market.stakingAprHbar * (7 / 365);
    expect(hold.excessUsd.mean / expected).toBeGreaterThan(0.97);
    expect(hold.excessUsd.mean / expected).toBeLessThan(1.03);
    expect(hold.pLoss).toBe(0);
  });

  it('idle SAUCE pot: HOLD mean ≈ 0 with a negative CVaR (pure SAUCE-vs-HBAR risk)', () => {
    const snap = syntheticSnapshot();
    const S0 = snap.market.base.S;
    const R0 = snap.market.R;
    const pot: PortfolioState = { ts: snap.t, idle: { USDC: 0, HBAR: 0, SAUCE: 2000 / (R0 * S0) }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true };
    const T = 2016;
    const ctx = buildSimContext({ ...snap, pot }, T);
    const ps = makePaths7d(snap.history, { S0, R0, horizonSteps: T, paths: 2000, seedHex: SEED });
    const run = runVariant(ctx, ps, variant('HOLD', pot));
    const m = mean(run.excess);
    let v = 0;
    for (const x of run.excess) v += (x - m) * (x - m);
    const se = Math.sqrt(v / (run.excess.length - 1) / run.excess.length);
    expect(Math.abs(m)).toBeLessThan(3.5 * se);
    const res = simulatePolicy({ ...snap, pot }, { horizonDays: 7, seedHex: SEED, paths: 2000, variants: [] });
    expect(res.rows[0]!.excessUsd.cvar5).toBeLessThan(-20);
    expect(res.rows[0]!.pLoss).toBeGreaterThan(0.3);
  });

  it('static band without fees/incentives ≈ −LVR (closed form) within MC error', () => {
    const snap = syntheticSnapshot({ sigmaRDay: 0.014 });
    const S0 = snap.market.base.S;
    const R0 = snap.market.R;
    const pot = hbarOnlyPot(snap, 2000, false);
    const start = withV2Leg(pot, 'v2:2', 19.2, 0.5, S0, R0);
    const T = 3 * 288;
    const ctx = buildSimContext({ ...snap, pot }, T);
    zeroIncentives(ctx);
    const ps = makePaths7d(snap.history, { S0, R0, horizonSteps: T, paths: 4000, seedHex: SEED, jumpPerDay: 0 });
    for (const k of POOL_KEYS) ps.volRows[k].fill(0);
    const run = runVariant(ctx, ps, variant('static', start));
    expect(run.timeInRange).toBeGreaterThan(0.999);
    const L = start.positions[0]!.L;
    const sig2 = (ps.meta.sigmaR24h / 100) ** 2 * 3;
    const lvr = 2 * L * Math.sqrt(R0) * (Math.exp(-sig2 / 8) - 1) * S0; // E[V(R_T)] − V(R0), in range, × E[S_T]
    const m = mean(run.excess);
    let v = 0;
    for (const x of run.excess) v += (x - m) * (x - m);
    const se = Math.sqrt(v / (run.excess.length - 1) / run.excess.length);
    expect(lvr).toBeLessThan(0);
    expect(Math.abs(m - lvr)).toBeLessThan(3 * se + 0.15 * Math.abs(lvr));
  });

  it('common random numbers: paired se of a variant difference ≪ unpaired se', () => {
    const snap = syntheticSnapshot();
    const S0 = snap.market.base.S;
    const R0 = snap.market.R;
    const T = 2016;
    const ctx = buildSimContext(snap, T);
    const ps = makePaths7d(snap.history, { S0, R0, horizonSteps: T, paths: 1000, seedHex: SEED });
    const a = runVariant(ctx, ps, variant('a', withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, S0, R0)));
    const b = runVariant(ctx, ps, variant('b', withV2Leg(snap.pot, 'v2:2', 1.8, 0.25, S0, R0)));
    const sd = (x: Float64Array) => {
      const m = mean(x);
      let v = 0;
      for (const y of x) v += (y - m) * (y - m);
      return Math.sqrt(v / (x.length - 1));
    };
    const unpaired = Math.sqrt((sd(a.excess) ** 2 + sd(b.excess) ** 2) / a.excess.length);
    const paired = pairedDiff(a.excess, b.excess).meanDiffSe;
    expect(paired).toBeLessThan(0.5 * unpaired);
  });

  it('is deterministic for a seed', () => {
    const snap = syntheticSnapshot();
    const start = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, snap.market.base.S, snap.market.R);
    const req = { horizonDays: 1 as const, seedHex: SEED, paths: 200, variants: [variant('farmer', start, [rule('v2:2')])] };
    const a = simulatePolicy(snap, req);
    const b = simulatePolicy(snap, req);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const c = simulatePolicy(snap, { ...req, seedHex: '00ff' });
    expect(JSON.stringify(c.rows)).not.toBe(JSON.stringify(a.rows));
  });

  it('rejects malformed requests', () => {
    const snap = syntheticSnapshot();
    const start = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, snap.market.base.S, snap.market.R);
    expect(() => simulatePolicy(snap, { horizonDays: 7, seedHex: SEED, variants: [variant('x', start, [rule('v2:9')])] })).toThrow(/without a V2 leg/);
    expect(() => simulatePolicy(snap, { horizonDays: 7, seedHex: SEED, variants: [variant('x', start, [rule('v2:2', { expiresInH: 100 })])] })).toThrow(/invalid rule/);
    expect(() => simulatePolicy(snap, { horizonDays: 7, seedHex: SEED, variants: Array.from({ length: 6 }, (_, i) => variant(`v${i}`, start)) })).toThrow(/at most 5/);
    expect(() => simulatePolicy(snap, { horizonDays: 7, seedHex: SEED, variants: [variant('HOLD', start)] })).toThrow(/reserved/);
  });

  it('epoch scenario and crowding lower the incentives', () => {
    const snap = syntheticSnapshot();
    const start = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, snap.market.base.S, snap.market.R);
    const req = { horizonDays: 7 as const, seedHex: SEED, paths: 200, variants: [variant('s', start)] };
    const base = simulatePolicy(snap, req).rows[1]!;
    const epoch = simulatePolicy(snap, { ...req, scenario: { incentiveMultAfterEpoch: 0 } });
    expect(epoch.notes.join(' ')).toMatch(/epoch change/);
    expect(epoch.rows[1]!.componentsUsd.incentives).toBeLessThan(0.9 * base.componentsUsd.incentives); // epoch at 113 h of 168 h
    const crowd = simulatePolicy(snap, { ...req, scenario: { crowdingMult: 3 } }).rows[1]!;
    expect(crowd.componentsUsd.incentives).toBeLessThan(0.6 * base.componentsUsd.incentives);
    expect(crowd.componentsUsd.fees).toBeLessThan(base.componentsUsd.fees);
  });
});

describe('simulatePolicy on the DEV snapshot (performance, stress, risk)', () => {
  const snap = devSnapshot();
  const S = snap.market.base.S;
  const R = snap.market.R;
  const nav = potNavUsd(snap.pot, S, R);
  const farmer = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, S, R);
  const v9 = withV2Leg(snap.pot, 'v2:9', 2.4, 0.25, S, R);
  const t0 = performance.now();
  const res = simulatePolicy(snap, {
    horizonDays: 7,
    seedHex: SEED,
    variants: [
      variant('farmer', farmer, [rule('v2:2')]),
      variant('static', farmer),
      variant('p9', v9, [rule('v2:9', { widthPct: 2.4 })]),
      variant('farmer-h', farmer, [rule('v2:2', { checkSec: 3600, delaySec: 3600 })]),
    ],
  });
  const ms = performance.now() - t0;

  it('HOLD + 4 variants at 2,000 paths × 2,016 steps within budget', () => {
    console.log(`simulatePolicy HOLD + 4 variants, 2000 paths × 2016 steps (+ stress): ${ms.toFixed(0)} ms`);
    expect(res.paths).toBe(2000);
    expect(res.rows.map((r) => r.id)).toEqual(['HOLD', 'farmer', 'static', 'p9', 'farmer-h']);
    expect(ms).toBeLessThan(3000); // target ≤ 2 s single-threaded (≈ 0.7 s on Apple Silicon)
    expect(res.pathModel.feeCalibration).toEqual({ 'v2:9': 0.84, 'v2:2': 0.7 });
    expect(res.pathModel.historyContainsJump).toBe(true);
  });

  it('rows are coherent: components sum to the mean, CRN vsHold, re-centres only with rules', () => {
    for (const r of res.rows) {
      const c = r.componentsUsd;
      expect(c.fees + c.incentives + c.staking - c.costs + c.priceEffect).toBeCloseTo(r.excessUsd.mean, 9);
      expect(r.excessUsd.p05).toBeLessThanOrEqual(r.excessUsd.p50);
      expect(r.excessUsd.cvar5).toBeLessThanOrEqual(r.excessUsd.p05);
      expect(r.excessPctNav.cvar5).toBeCloseTo((r.excessUsd.cvar5 / nav) * 100, 9);
      if (r.id !== 'HOLD') expect(r.vsHold).toBeDefined();
    }
    const by = Object.fromEntries(res.rows.map((r) => [r.id, r]));
    expect(by.static!.recentres).toBe(0);
    expect(by.farmer!.recentres).toBeGreaterThan(0.5);
    expect(by['farmer-h']!.recentres).toBeLessThan(by.farmer!.recentres);
    expect(by.farmer!.timeInRange).toBeGreaterThan(by.static!.timeInRange);
    expect(by.farmer!.excessUsd.cvar5Se).toBeGreaterThan(0);
    expect(by.farmer!.vsHold!.meanDiffSe).toBeGreaterThan(0);
  });

  it('stress: a pool-2 band loses several % of NAV in the trend day; idle ≈ 0', () => {
    const trend = res.stress.find((s) => s.id === 'trend-day')!;
    const week = res.stress.find((s) => s.id === 'worst-dev-week')!;
    expect(Math.abs(trend.byVariant.HOLD!.pctNav)).toBeLessThan(0.1);
    expect(Math.abs(week.byVariant.HOLD!.pctNav)).toBeLessThan(0.1);
    expect(trend.byVariant.static!.pctNav).toBeLessThan(-2);
    expect(trend.byVariant.farmer!.pctNav).toBeLessThan(-2);
    expect(week.byVariant.static!.pctNav).toBeLessThan(-2);
    expect(variantStressLosses(res, 'static').every((x) => x > 0)).toBe(true);
    // the worst-dev-week path reproduces the realized week: S ×1.159, R ×0.835 (DEV 09-24 → 10-01)
    const lp = stressLogPath('worst-dev-week');
    expect(Math.exp(lp.ls[lp.ls.length - 1]!)).toBeCloseTo(1.159, 2);
    expect(Math.exp(lp.lr[lp.lr.length - 1]!)).toBeCloseTo(0.835, 2);
  });

  it('risk check on the simulated rows', () => {
    const hold = checkVariantRisk(res, 'HOLD', RISK_BUDGETS.conservative, nav);
    expect(hold.pass).toBe(true);
    const st = checkVariantRisk(res, 'static', RISK_BUDGETS.conservative, nav);
    expect(st.pass).toBe(false);
    expect(st.codes).toContain('STRESS');
  });
});

describe('checkRisk', () => {
  const row = (cvarPct: number, sePct: number): PolicySimRow => ({
    id: 'x',
    excessUsd: { mean: 0, p05: 0, p50: 0, p95: 0, cvar5: cvarPct * 20, cvar5Se: sePct * 20 },
    excessPctNav: { mean: 0, p05: 0, cvar5: cvarPct, cvar5Se: sePct },
    day1Usd: { mean: 0, p05: 0, p50: 0, p95: 0 },
    pLoss: 0,
    recentres: 0,
    exits: 0,
    timeInRange: 0,
    componentsUsd: { fees: 0, incentives: 0, staking: 0, costs: 0, priceEffect: 0 },
  });
  const B = RISK_BUDGETS.balanced; // 3% / 6% / $5 / 2 se

  it('passes inside the budget, fails outside, flags MC noise near the limit', () => {
    const ok = checkRisk(row(-2, 0.2), [1, 2], B, 2000);
    expect(ok).toMatchObject({ pass: true, codes: [], worstWeekPctNav: 2, stressPctNav: 2, limitWorstWeek: 3, limitStress: 6 });
    const noisy = checkRisk(row(-2.8, 0.2), [1], B, 2000);
    expect(noisy.pass).toBe(false);
    expect(noisy.codes).toEqual(['RISK_BUDGET', 'MC_NOISE']);
    expect(needsMorePaths(noisy, 2000)).toBe(true);
    expect(needsMorePaths(noisy, 4000)).toBe(false);
    const noisyPass = checkRisk(row(-3.3, 0.2), [1], B, 2000); // fails anyway (3.3 + 0.4 > 3) but within noise
    expect(noisyPass.codes).toContain('MC_NOISE');
    const bad = checkRisk(row(-5, 0.1), [1], B, 2000);
    expect(bad).toMatchObject({ pass: false, codes: ['RISK_BUDGET'] });
    const stress = checkRisk(row(-1, 0.1), [7, 2], B, 2000);
    expect(stress).toMatchObject({ pass: false, codes: ['STRESS'], stressPctNav: 7 });
  });

  it('the USD floor passes tiny pots; gains never count as stress', () => {
    const tiny = checkRisk(row(-20, 1), [1], B, 20); // 20% of $20 = $4 ≤ $5
    expect(tiny.pass).toBe(true);
    expect(tiny.codes).toEqual([]);
    const gain = checkRisk(row(-1, 0), [-3, -1], B, 2000);
    expect(gain.stressPctNav).toBe(0);
    expect(gain.pass).toBe(true);
  });
});

describe('backtestRules', () => {
  it('replays a tiny hand-computed path', () => {
    const syn = syntheticSnapshot({ days: 1 });
    const S0 = syn.market.base.S;
    const R0 = syn.market.R;
    const n = 288;
    const sRet = new Array<number>(n).fill(0);
    const rRet = new Array<number>(n).fill(0);
    rRet[100] = Math.log(0.9); // SAUCE −10% vs HBAR at step 100
    sRet[200] = Math.log(1.2); // HBAR +20% vs USD at step 200
    const vol = { 'v2:9': new Array<number>(n).fill(0), 'v1:160': new Array<number>(n).fill(0), 'v2:2': new Array<number>(n).fill(100), 'v1:156': new Array<number>(n).fill(0) };
    const history = { ...syn.history, sRet, rRet, vol };
    const pot: PortfolioState = { ts: syn.t, idle: { USDC: 500, HBAR: 500 / S0, SAUCE: 1000 / (R0 * S0) }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: false };
    const snap = { ...syn, history, pot };
    const wide = withV2Leg(clonePot(pot), 'v2:2', 19.2, 0.25, S0, R0);
    const out = backtestRules({ snap, variants: [variant('wide', wide)], days: 7 });
    expect(out.days).toBe(1);
    expect(out.notes.join(' ')).toMatch(/shorter than 7 d/);
    expect(out.notes.join(' ')).toMatch(/in-sample/);
    const hold = out.rows[0]!;
    // HOLD: the SAUCE leg vs HBAR at R0 → SAUCE·R0·(0.9 − 1) HBAR at S_T = 1.2·S0
    const sauce = pot.idle.SAUCE;
    expect(hold.excessUsd.mean).toBeCloseTo(sauce * R0 * (0.9 - 1) * 1.2 * S0, 9);
    expect(hold.pLoss).toBe(1);
    expect(hold.excessUsd.cvar5Se).toBe(0);
    // wide band: position value at R_T vs its HBAR start value, + fees on 288 steps at 100 USD, + LARI, all at S_T
    const pos = wide.positions[0]!;
    if (pos.kind !== 'V2') throw new Error('expected V2');
    const ctx = buildSimContext(snap, n);
    const p2 = ctx.pools['v2:2'];
    const lraw = pos.L * 1e7;
    const v0 = pos.L * vPerL(R0, pos.Pa, pos.Pb);
    const vT = pos.L * vPerL(R0 * 0.9, pos.Pa, pos.Pb);
    const feesH = 200 * ((100 * p2.feeRate * p2.lpShare * 0.7 * p2.shareFee!.at(lraw)) / S0) + 88 * ((100 * p2.feeRate * p2.lpShare * 0.7 * p2.shareFee!.at(lraw)) / (1.2 * S0));
    const stepTok = syn.market.p2.incentives.reduce((a, s) => ({ ...a, [s.asset]: (a[s.asset as 'SAUCE' | 'HBAR'] ?? 0) + s.ratePerSec * 300 * p2.share!.at(lraw) }), {} as Record<string, number>);
    const incUsd = n * ((stepTok.SAUCE ?? 0) * R0 * 0.9 * 1.2 * S0 + (stepTok.HBAR ?? 0) * 1.2 * S0);
    const expectWide = hold.excessUsd.mean + (vT - v0) * 1.2 * S0 + feesH * 1.2 * S0 + incUsd;
    const w = out.rows[1]!;
    expect(w.excessUsd.mean).toBeCloseTo(expectWide, 6);
    expect(w.componentsUsd.fees).toBeCloseTo(feesH * 1.2 * S0, 9);
    expect(w.vsHold!.meanDiffUsd).toBeCloseTo(expectWide - hold.excessUsd.mean, 6);
    expect(w.timeInRange).toBe(1);
  });

  it('runs 7 / 14 / 30-day windows on the DEV history', () => {
    const snap = devSnapshot();
    const farmer = withV2Leg(snap.pot, 'v2:2', 1.2, 0.25, snap.market.base.S, snap.market.R);
    for (const days of [7, 14, 30] as const) {
      const out = backtestRules({ snap, variants: [variant('farmer', farmer, [rule('v2:2')]), variant('static', farmer)], days });
      expect(out.rows.map((r) => r.id)).toEqual(['HOLD', 'farmer', 'static']);
      expect(out.days).toBeCloseTo(Math.min(days, 8639 / 288), 6);
      for (const r of out.rows) expect(Number.isFinite(r.excessUsd.mean)).toBe(true);
    }
  });
});
