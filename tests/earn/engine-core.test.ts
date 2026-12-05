import { describe, expect, it } from 'vitest';
import { liquidityForCapital, liquidityV1ForCapital } from '../../src/engine/clmm.ts';
import { DEFAULT_COSTS } from '../../src/engine/costs.ts';
import { makeRng } from '../../src/engine/prng.ts';
import { hashObject } from '../../src/lib/hash.ts';
import type { EarnCostModel, EarnParams, PortfolioState } from '../../src/earn/contract.ts';
import { clmmBuyBaseExactOut, clmmSellBaseExactIn, DEFAULT_EARN_COSTS, profileArrays } from '../../src/earn/costs.ts';
import { DEFAULT_EARN_PARAMS, earnSeed, evaluatePortfolio, normalizeEarnAdjustments } from '../../src/earn/evaluate.ts';
import { generateJointPaths } from '../../src/earn/paths.ts';
import { holdingsOf } from '../../src/earn/portfolio.ts';
import { emptyPot, syntheticMarket } from './fixtures.ts';

const FAST: EarnParams = { ...DEFAULT_EARN_PARAMS, base: { ...DEFAULT_EARN_PARAMS.base, paths: 400 } };
const SEED = earnSeed('test-snapshot');

describe('pool-2 CLMM swap maths', () => {
  const L = 6e7; // human
  const prof = profileArrays({ constantLraw: L * 1e7 });
  it('constant L: exact closed form, fee on input', () => {
    const P0 = 0.13;
    const dx = 1000;
    const buy = clmmBuyBaseExactOut(prof, P0, dx, 0.003, 1e7);
    const inv1 = 1 / Math.sqrt(P0) - dx / L;
    const yEff = L * (1 / inv1 - Math.sqrt(P0));
    expect(buy.ok).toBe(true);
    expect(buy.quote).toBeCloseTo(yEff / 0.997, 9);
    expect(buy.P1).toBeGreaterThan(P0);
    expect(buy.costQuote).toBeGreaterThan(dx * P0 * 0.003);
    const sell = clmmSellBaseExactIn(prof, P0, dx, 0.003, 1e7);
    expect(sell.quote).toBeLessThan(dx * P0 * 0.997);
    expect(sell.P1).toBeLessThan(P0);
  });
  it('segments: crossing a boundary equals two constant-L legs', () => {
    const P0 = 0.13;
    const seg = profileArrays({ S: [0.1, 0.131, 0.2], Lraw: [6e14, 3e14, 1e14] });
    const dx = 1_000_000;
    const r = clmmBuyBaseExactOut(seg, P0, dx, 0, 1e7);
    const L1 = 6e7;
    const cap1 = L1 * (1 / Math.sqrt(P0) - 1 / Math.sqrt(0.131));
    const q1 = L1 * (Math.sqrt(0.131) - Math.sqrt(P0));
    const L2 = 3e7;
    const inv = 1 / Math.sqrt(0.131) - (dx - cap1) / L2;
    const q2 = L2 * (1 / inv - Math.sqrt(0.131));
    expect(cap1).toBeLessThan(dx);
    expect(r.quote).toBeCloseTo(q1 + q2, 6);
    // zero liquidity everywhere above → cannot fill
    const empty = profileArrays({ S: [0.1, 0.13], Lraw: [6e14, 0] });
    expect(clmmBuyBaseExactOut(empty, 0.135, 10, 0.003, 1e7).ok).toBe(false);
  });
});

describe('joint paths', () => {
  it('rescales S and R to their targets, martingale drift, GBM fallback', () => {
    const rng = makeRng('11'.repeat(16));
    const n = 2016;
    const s = Array.from({ length: n }, () => 0.002 * rng.normal());
    const r = Array.from({ length: n }, () => 0.001 * rng.normal());
    const v = Array.from({ length: n }, () => 100);
    const ps = generateJointPaths({ S0: 0.08, R0: 0.13, sReturns: s, rReturns: r, vol9: v, vol160: v, volP2: v, vol156: v, sigmaPerStepS: 0.003, sigmaPerStepR: 0.0005, volSigmaPerStepR: 0.001, steps: 288, paths: 2000, blockLen: 12, rng: makeRng('22'.repeat(16)) });
    expect(ps.method).toBe('fhs');
    let mS = 0;
    let mR = 0;
    let vR = 0;
    for (let p = 0; p < ps.paths; p++) {
      const sT = ps.S[p * 289 + 288] as number;
      const rT = ps.R[p * 289 + 288] as number;
      mS += sT / 0.08;
      mR += rT / 0.13;
      vR += Math.log(rT / 0.13) ** 2;
    }
    expect(mS / ps.paths).toBeCloseTo(1, 2);
    expect(mR / ps.paths).toBeCloseTo(1, 3);
    expect(Math.sqrt(vR / ps.paths)).toBeGreaterThan(0.0005 * Math.sqrt(288) * 0.85);
    expect(Math.sqrt(vR / ps.paths)).toBeLessThan(0.0005 * Math.sqrt(288) * 1.15);
    // volumes: pool 2 scaled by the (unadjusted) volume target ratio ≈ 1, pool 9 by 0.003/0.002 ≈ 1.5
    const sdOf = (x: number[]) => {
      const m = x.reduce((a, b) => a + b, 0) / x.length;
      return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / x.length);
    };
    expect(ps.volumeScaleR).toBeCloseTo(0.001 / sdOf(r), 9);
    expect(ps.volumeScaleS).toBeCloseTo(0.003 / sdOf(s), 9);
    expect(ps.volP2[0]).toBeCloseTo(100 * ps.volumeScaleR, 9);
    const g = generateJointPaths({ S0: 1, R0: 1, sReturns: s.slice(0, 10), rReturns: r.slice(0, 10), vol9: v, vol160: v, volP2: v, vol156: v, sigmaPerStepS: 0.01, sigmaPerStepR: 0.01, steps: 10, paths: 4, blockLen: 12, rng: makeRng('33'.repeat(16)) });
    expect(g.method).toBe('gbm');
  });
});

describe('evaluatePortfolio basics', () => {
  const market = syntheticMarket();
  const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 1000 / market.base.S }, true);

  it('is deterministic (same inputs + seed → identical evaluation) and HOLD+SH_HOLD is the feasible hold', () => {
    const a = evaluatePortfolio(pot, market, FAST, { seedHex: SEED });
    const b = evaluatePortfolio(pot, market, FAST, { seedHex: SEED });
    expect(hashObject(a)).toBe(hashObject(b));
    expect(a.holdId).toBe('HOLD+SH_HOLD');
    expect(a.candidates[0]?.id).toBe('HOLD+SH_HOLD');
    expect(a.scores[0]?.feasible).toBe(true);
    expect(a.engineVersion).toBe('earn-1.0.0');
    expect(a.candidates.every((c, i) => a.scores[i]?.candidateId === c.id)).toBe(true);
    expect(a.candidates.some((c) => c.sh.id === 'SH_EXIT')).toBe(false); // nothing to exit
    expect(a.adjustments).toEqual({});
    // a different seed changes the paths
    const c = evaluatePortfolio(pot, market, FAST, { seedHex: earnSeed('other') });
    expect(c.scores.find((s) => s.candidateId === 'HOLD+P2_W2_F25')?.meanRelPnlUsd).not.toBe(a.scores.find((s) => s.candidateId === 'HOLD+P2_W2_F25')?.meanRelPnlUsd);
  });

  it('validates inputs', () => {
    expect(() => evaluatePortfolio(pot, { ...market, R: 0 }, FAST, { seedHex: SEED })).toThrow(/positive/);
    expect(() => evaluatePortfolio(pot, { ...market, rReturns5m: market.rReturns5m.slice(1) }, FAST, { seedHex: SEED })).toThrow(/aligned/);
    expect(() => normalizeEarnAdjustments({ excludePools: ['v9:9' as never] })).toThrow(/unknown pool/);
    expect(normalizeEarnAdjustments({ incentiveHaircut: 2, rVolMultiplier: 0.5, crowdingMultiplier: 5 })).toEqual({ incentiveHaircut: 0.75, crowdingMultiplier: 3 });
  });
});

describe('benchmark rule (SAUCE counts as HBAR)', () => {
  const market = syntheticMarket({ volP2: 0, vol156: 0, vol9: 0, vol160: 0, stakingApr: 0 });
  const sauce = 500 / (market.R * market.base.S); // $500 of idle SAUCE
  const pot = emptyPot(market.ts, { USDC: 1500, SAUCE: sauce }, false);
  const params: EarnParams = { ...DEFAULT_EARN_PARAMS, stakeIdleHbar: false, mandate: { usdTarget: 0.5, usdBand: 0.5, sauceCap: 1 } };
  const ev = evaluatePortfolio(pot, market, params, { seedHex: SEED });
  const hold = ev.scores[0];
  const exit = ev.scores.find((s) => s.candidateId === 'HOLD+SH_EXIT');

  it('idle SAUCE: HOLD mean ≈ 0 (MC error), CVaR < 0', () => {
    expect(hold?.feasible).toBe(true);
    const spread = ((hold?.p95 ?? 0) - (hold?.p05 ?? 0)) / 3.29; // ≈ σ
    expect(Math.abs(hold?.meanRelPnlUsd ?? NaN)).toBeLessThan((4 * spread) / Math.sqrt(2000));
    expect(hold?.cvar5RelPnlUsd).toBeLessThan(0);
    expect(hold?.score).toBeLessThan(hold?.meanRelPnlUsd ?? NaN);
  });

  it('SH_EXIT converts all SAUCE to HBAR and pays the swap costs', () => {
    expect(exit?.feasible).toBe(true);
    const st = exit?.targetState;
    expect(st?.idle.SAUCE).toBe(0);
    expect(st?.accrued.SAUCE).toBe(0);
    const h = holdingsOf(st!, market.base.S, market.R);
    expect(h.SAUCE).toBe(0);
    expect(h.HBAR * market.base.S).toBeCloseTo(500 - (exit?.switchCostUsd ?? 0), 6);
    expect(exit?.costItems?.some((c) => c.label.startsWith('pool-2 swap'))).toBe(true);
    expect(exit?.switchCostUsd).toBeGreaterThan(500 * 0.003);
    // rel = −cost · S_T/S0 → mean ≈ −cost, tiny CVaR spread
    expect(exit?.meanRelPnlUsd).toBeCloseTo(-(exit?.switchCostUsd ?? 0), 1);
    expect(exit?.score).toBeGreaterThan(hold?.score ?? NaN);
  });
});

describe('LVR sanity (no fees, no incentives, GBM paths, zero costs)', () => {
  it('pool-2 range mean ≈ −LVR within MC error', () => {
    const sigRh = 0.01 / Math.sqrt(24); // σ(R) = 1 %/day from hourly returns
    const market = syntheticMarket({ n: 6, sigmaRh: sigRh, sigmaSh: 0.02 / Math.sqrt(24), vol9: 0, vol160: 0, volP2: 0, vol156: 0, p2Lraw: 1e30, stakingApr: 0, seed: '44'.repeat(16) });
    const zeroCosts: EarnCostModel = {
      base: { hbar: { v2Mint: 0, v2MintFee: 0, v2Exit: 0, approve: 0, v1Add: 0, v1Remove: 0, swap: 0 }, swapFeeRate: 0, impactBpsPer1kUsd: 0 },
      p2SwapFeeRate: 0,
      hbar: { associate: 0, farmDeposit: 0, farmWithdraw: 0, stakeSetup: 0 },
    };
    const pot = emptyPot(market.ts, { HBAR: 2000 / market.base.S }, false);
    const params: EarnParams = { ...DEFAULT_EARN_PARAMS, p2Widths: [0.05], shDeployFractions: [0.5], includeV156: false, stakeIdleHbar: false, mandate: { usdTarget: 0.5, usdBand: 0.5, sauceCap: 1 } };
    const ev = evaluatePortfolio(pot, market, params, { seedHex: SEED, costs: zeroCosts });
    expect(ev.pathMethod).toBe('gbm');
    const s = ev.scores.find((x) => x.candidateId === 'HOLD+P2_W5_F50');
    expect(s?.feasible).toBe(true);
    expect(s?.switchCostUsd).toBeCloseTo(0, 6);
    const pos = s?.targetState?.positions.find((p) => p.pool === 'v2:2');
    expect(pos?.kind).toBe('V2');
    const sig = ev.sigma24hR;
    const lvrUsd = ((sig * sig) / 4) * (pos?.L ?? NaN) * Math.sqrt(market.R) * market.base.S;
    const sd = ((s?.p95 ?? 0) - (s?.p05 ?? 0)) / 3.29;
    const se = sd / Math.sqrt(2000);
    expect(lvrUsd).toBeGreaterThan(0.05);
    expect(Math.abs((s?.meanRelPnlUsd ?? NaN) + lvrUsd)).toBeLessThan(3 * se + 0.1 * lvrUsd);
    expect(s?.components?.feesUsd).toBe(0);
    expect(s?.components?.incentivesUsd).toBe(0);
  });
});

it('default cost model is the base one plus the SAUCE-family items', () => {
  expect(DEFAULT_EARN_COSTS.base).toBe(DEFAULT_COSTS);
  expect(DEFAULT_EARN_COSTS.p2SwapFeeRate).toBe(0.003);
  expect(DEFAULT_EARN_COSTS.hbar).toEqual({ associate: 1.07, farmDeposit: 0.5, farmWithdraw: 0.5, stakeSetup: 0.01 });
});

describe('pot with SAUCE-family positions', () => {
  const market = syntheticMarket({ v156Farm: [{ program: 'v1farm', asset: 'SAUCE', ratePerSec: 0.1, quality: 'exact' }] });
  const S = market.base.S;
  const R = market.R;
  const p2 = liquidityForCapital(R, R * 0.97, R * 1.03, 300 / S); // $300 pool-2 band (value in HBAR)
  const v1 = liquidityV1ForCapital(R, 200 / S); // $200 V1 156
  const pot: PortfolioState = {
    ts: market.ts,
    idle: { USDC: 1000, HBAR: 400 / S, SAUCE: 10 },
    positions: [
      { pool: 'v2:2', kind: 'V2', Pa: R * 0.97, Pb: R * 1.03, L: p2.L },
      { pool: 'v1:156', kind: 'V1', L: v1.L, staked: true },
    ],
    accrued: { USDC: 0, HBAR: 1, SAUCE: 5 },
    costsUsd: 0,
    stakeIdleHbar: true,
  };
  const ev = evaluatePortfolio(pot, market, FAST, { seedHex: SEED });

  it('SH_EXIT exits both positions (farm withdraw), converts idle + accrued SAUCE, no association', () => {
    const s = ev.scores.find((x) => x.candidateId === 'HOLD+SH_EXIT');
    expect(s?.feasible).toBe(true);
    const labels = (s?.costItems ?? []).map((c) => c.label);
    expect(labels.some((l) => l.startsWith('pool-2 V2 exit'))).toBe(true);
    expect(labels.some((l) => l.startsWith('V1 156 remove'))).toBe(true);
    expect(labels.some((l) => l.startsWith('V1 156 farm withdraw'))).toBe(true);
    expect(labels.some((l) => l.includes('association'))).toBe(false);
    const st = s?.targetState;
    expect(st?.positions.some((p) => p.pool === 'v2:2' || p.pool === 'v1:156')).toBe(false);
    expect(holdingsOf(st!, S, R).SAUCE).toBe(0);
    // value conserved up to costs
    const navBefore = holdingsOf(pot, S, R);
    const vb = navBefore.USDC + navBefore.HBAR * S + navBefore.SAUCE * R * S;
    const ha = holdingsOf(st!, S, R);
    expect(ha.USDC + ha.HBAR * S).toBeCloseTo(vb - (s?.switchCostUsd ?? 0), 6);
  });

  it('SH_HOLD keeps the SH positions and SAUCE tokens; pools report per-pool stats', () => {
    const hold = ev.scores[0];
    expect(hold?.targetState?.positions.length).toBe(2);
    expect(hold?.pools?.['v2:2']?.timeInRange).toBeGreaterThan(0);
    expect(hold?.pools?.['v1:156']?.shareOfActiveL).toBeGreaterThan(0);
    expect(hold?.components?.incentivesUsd).toBeGreaterThan(0); // staked V1 156 earns the farm
    expect(hold?.pExit).toBe(hold?.pools?.['v2:2']?.pExit); // only one V2 band
    const v156 = ev.scores.find((x) => x.candidateId === 'HOLD+V156_F25');
    expect(v156?.feasible).toBe(true);
    const lbl = (v156?.costItems ?? []).map((c) => c.label);
    expect(lbl.some((l) => l.startsWith('pool-2 V2 exit'))).toBe(true);
    expect(lbl.some((l) => l.startsWith('V1 156 farm withdraw')) && lbl.some((l) => l.startsWith('V1 156 farm deposit'))).toBe(true);
  });
});
