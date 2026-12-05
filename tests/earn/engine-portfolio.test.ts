import { describe, expect, it } from 'vitest';
import { targetStateFor } from '../../src/engine/candidates.ts';
import type { EarnAdjustments, EarnEvaluation, PortfolioMarket } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../../src/earn/costs.ts';
import { DEFAULT_EARN_PARAMS, earnSeed, evaluatePortfolio } from '../../src/earn/evaluate.ts';
import { huBookOf, navUsd } from '../../src/earn/portfolio.ts';
import { d1Pot, emptyPot, loadTuneFixture } from './fixtures.ts';

const market = loadTuneFixture();
const S0 = market.base.S;
const R0 = market.R;
const SEED = earnSeed('tune-20261015');
const pot = d1Pot(S0, market.ts);
const base = evaluatePortfolio(pot, market, DEFAULT_EARN_PARAMS, { seedHex: SEED });

function score(ev: EarnEvaluation, id: string) {
  const s = ev.scores.find((x) => x.candidateId === id);
  if (!s) throw new Error(`no candidate ${id}`);
  return s;
}

describe('mandate feasibility (D1 pot)', () => {
  it('P2_*_F50 is feasible with RESERVE at SAUCE ≈ 25%; violating combos are infeasible with reasons', () => {
    expect(base.currentMandate.ok).toBe(true);
    for (const w of [1, 2, 5]) {
      const s = score(base, `RESERVE+P2_W${w}_F50`);
      expect(s.feasible).toBe(true);
      expect(s.mandate?.sauceShare).toBeGreaterThan(0.24);
      expect(s.mandate?.sauceShare).toBeLessThanOrEqual(0.25 + 1e-9);
      expect(Math.abs((s.mandate?.usdShare ?? 0) - 0.5)).toBeLessThanOrEqual(0.1);
      expect(s.pools?.['v2:2']?.pExit).toBeGreaterThanOrEqual(0);
    }
    const bad = score(base, 'V2_W5_F100+P2_W1_F50');
    expect(bad.feasible).toBe(false);
    expect(bad.infeasibleReason).toMatch(/mandate: USD share/);
    // HOLD keeps the pool-9 position: it cannot fund the SH target from idle (no idle USDC)
    expect(score(base, 'HOLD+P2_W1_F25').feasible).toBe(false);
    // HOLD is exempt; every feasible non-HOLD target complies (the current pot complies)
    for (const s of base.scores) if (s.feasible && s.candidateId !== 'HOLD+SH_HOLD') expect(s.mandate?.ok).toBe(true);
  });

  it('a pot above the SAUCE cap: moving toward compliance is feasible, staying above is not', () => {
    const sauce = 1500 / (R0 * S0); // 37.5% of $4000
    const p = emptyPot(market.ts, { USDC: 2000, HBAR: 500 / S0, SAUCE: sauce }, true);
    const ev = evaluatePortfolio(p, market, { ...DEFAULT_EARN_PARAMS, base: { ...DEFAULT_EARN_PARAMS.base, paths: 300 } }, { seedHex: SEED });
    expect(ev.currentMandate.ok).toBe(false);
    expect((ev.notes ?? []).some((n) => n.startsWith('MANDATE_DRIFT'))).toBe(true);
    expect(score(ev, 'HOLD+SH_EXIT').feasible).toBe(true);
    const p2 = score(ev, 'HOLD+P2_W5_F50'); // 25% SAUCE share: compliant
    expect(p2.feasible).toBe(true);
    const keep = score(ev, 'V2_W5_F50+SH_HOLD'); // SAUCE share unchanged → still violated, not improved
    expect(keep.feasible).toBe(false);
    expect(keep.infeasibleReason).toMatch(/SAUCE share .* above cap/);
  });
});

describe('target pots conserve value', () => {
  it('NAV(target) = NAV(pot) − switch cost for every feasible candidate (swaps value-preserving at mid)', () => {
    const nav0 = navUsd(pot, S0, R0);
    let n = 0;
    for (const s of base.scores) {
      if (!s.feasible) continue;
      n++;
      expect(navUsd(s.targetState!, S0, R0)).toBeCloseTo(nav0 - s.switchCostUsd, 6);
      expect(s.targetState!.costsUsd).toBeCloseTo(s.switchCostUsd, 9);
      const sum = (s.costItems ?? []).reduce((a, it) => a + it.usd, 0);
      expect(sum).toBeCloseTo(s.switchCostUsd, 9);
    }
    expect(n).toBeGreaterThan(30);
  });
});

describe('HU family reuses the base engine', () => {
  it('X+SH_HOLD targets equal targetStateFor on huBookOf(pot) for the HU side', () => {
    const book = huBookOf(pot);
    for (const id of ['RESERVE', 'V2_W2_F100', 'V2_W10_F50', 'V2_RO_SELL_F50']) {
      const cand = base.candidates.find((c) => c.id === `${id}+SH_HOLD`);
      const t = targetStateFor(cand!.hu, book, S0, DEFAULT_EARN_PARAMS.base, DEFAULT_EARN_COSTS.base, S0);
      const st = score(base, `${id}+SH_HOLD`).targetState!;
      expect(st.idle.USDC).toBeCloseTo(t.state.usdc, 9);
      expect(st.idle.HBAR).toBeCloseTo(t.state.hbar, 9);
      const v2 = st.positions.find((p) => p.pool === 'v2:9');
      if (t.state.v2) expect(v2 && v2.kind === 'V2' ? v2.L : NaN).toBeCloseTo(t.state.v2.L, 9);
      else expect(v2).toBeUndefined();
    }
  });
});

describe('adjustments and incentives (monotonicity)', () => {
  const cases: Array<[string, EarnAdjustments, number]> = [
    ['haircut', { incentiveHaircut: 0.5 }, 0],
    ['crowding', { crowdingMultiplier: 2 }, 0],
    ['R vol', { rVolMultiplier: 1.5 }, 0.02],
    ['S vol', { sVolMultiplier: 1.5 }, 0.02],
  ];
  for (const [name, adj, tol] of cases) {
    it(`${name}: never increases a non-HOLD score; HOLD unchanged where unaffected; echoed`, () => {
      const ev = evaluatePortfolio(pot, market, DEFAULT_EARN_PARAMS, { seedHex: SEED, adjustments: adj });
      expect(ev.adjustments).toEqual(adj);
      let worse = 0;
      ev.scores.forEach((s, i) => {
        const b = base.scores[i]!;
        expect(s.candidateId).toBe(b.candidateId);
        expect(s.feasible).toBe(b.feasible);
        if (!s.feasible || s.candidateId === 'HOLD+SH_HOLD') return;
        expect(s.score).toBeLessThanOrEqual(b.score + tol);
        if (s.score < b.score - 1e-9) worse++;
      });
      expect(worse).toBeGreaterThan(0);
    });
  }

  it('incentives raise pool-2 scores (pathwise); haircut 0.9 total cap', () => {
    const noInc: PortfolioMarket = { ...market, p2: { ...market.p2, incentives: [] } };
    const ev = evaluatePortfolio(pot, noInc, DEFAULT_EARN_PARAMS, { seedHex: SEED });
    for (const w of [1, 2, 5]) {
      const id = `RESERVE+P2_W${w}_F25`;
      expect(score(base, id).score).toBeGreaterThan(score(ev, id).score);
      expect(score(ev, id).components?.incentivesUsd).toBe(0);
      expect(score(base, id).components?.incentivesUsd).toBeGreaterThan(0);
    }
    const capped = evaluatePortfolio(pot, market, { ...DEFAULT_EARN_PARAMS, incentiveHaircut: 0.5 }, { seedHex: SEED, adjustments: { incentiveHaircut: 0.75 } });
    const inc = score(capped, 'RESERVE+P2_W1_F25').components?.incentivesUsd ?? NaN;
    expect(inc).toBeCloseTo((score(base, 'RESERVE+P2_W1_F25').components?.incentivesUsd ?? NaN) * 0.1, 9);
  });

  it('excludePools vetoes new deployments into a pool (HOLD keeps existing positions)', () => {
    const ev = evaluatePortfolio(pot, market, DEFAULT_EARN_PARAMS, { seedHex: SEED, adjustments: { excludePools: ['v2:2', 'v2:9'] } });
    const cur = pot.positions[0]!;
    for (const s of ev.scores) {
      if (/P2_W/.test(s.candidateId)) {
        expect(s.feasible).toBe(false);
        expect(s.infeasibleReason).toMatch(/excluded/);
      } else if (/^V2_/.test(s.candidateId)) {
        // only a target identical to the current pool-9 position (no new deployment) survives: V2_W5_F100 = the D1 band
        if (s.feasible) {
          const v2 = s.targetState?.positions.find((p) => p.pool === 'v2:9');
          expect(v2 && v2.kind === 'V2' && cur.kind === 'V2' ? [v2.Pa / cur.Pa, v2.Pb / cur.Pb, v2.L / cur.L].map((x) => Math.abs(x - 1) < 1e-9) : null).toEqual([true, true, true]);
        }
        else expect(s.infeasibleReason).toMatch(/excluded|mandate|HU:/);
      }
    }
    expect(score(ev, 'V2_W2_F100+SH_HOLD').infeasibleReason).toMatch(/excluded/);
    expect(score(ev, 'HOLD+SH_HOLD').score).toBe(score(base, 'HOLD+SH_HOLD').score);
    expect(score(ev, 'RESERVE+V156_F25').feasible).toBe(score(base, 'RESERVE+V156_F25').feasible);
    expect((ev.notes ?? []).some((n) => n.includes('excluded pools'))).toBe(true);
  });
});

describe('realistic fixture (real TUNE snapshot 2026-10-15)', () => {
  it('prints the top candidates, the recommendation and the ±1% pool-2 incentive scale', () => {
    const fmt = (x: number | undefined, d = 2) => (x === undefined ? '-' : x.toFixed(d));
    const top = base.scores.filter((s) => s.feasible).sort((a, b) => b.score - a.score).slice(0, 5);
    const lines = top.map(
      (s) =>
        `${s.candidateId.padEnd(24)} score ${fmt(s.score)} mean ${fmt(s.meanRelPnlUsd)} cvar5 ${fmt(s.cvar5RelPnlUsd)} | fees ${fmt(s.components?.feesUsd)} inc ${fmt(s.components?.incentivesUsd)} stake ${fmt(s.components?.stakingUsd, 3)} price ${fmt(s.components?.priceEffectUsd)} | USD ${fmt((s.mandate?.usdShare ?? 0) * 100, 1)}% SAUCE ${fmt((s.mandate?.sauceShare ?? 0) * 100, 1)}% | cost ${fmt(s.switchCostUsd)} pExit ${fmt(s.pExit, 3)}`,
    );
    const hold = score(base, 'HOLD+SH_HOLD');
    console.log(
      [
        `S ${S0.toFixed(5)} R ${R0.toFixed(5)} σS ${(base.sigma24h * 100).toFixed(2)}%/d σR ${(base.sigma24hR * 100).toFixed(2)}%/d paths ${base.pathMethod} confidence ${base.confidence}`,
        `HOLD+SH_HOLD score ${fmt(hold.score)} mean ${fmt(hold.meanRelPnlUsd)} cvar5 ${fmt(hold.cvar5RelPnlUsd)}`,
        ...lines,
        `recommendation ${base.recommendation} best ${base.bestId} buffer $${fmt(base.bufferUsd)} noise $${fmt(base.noiseUsd, 3)}`,
      ].join('\n'),
    );
    expect(top.length).toBe(5);
    expect(base.bestId).toBe(top[0]?.candidateId);

    // $4000 pot at the mandate centre → HOLD+P2_W1_F50 deploys a $2,000 ±1% pool-2 position from idle HBAR.
    const p = emptyPot(market.ts, { USDC: 2000, HBAR: 2000 / S0 }, true);
    const ev = evaluatePortfolio(p, market, DEFAULT_EARN_PARAMS, { seedHex: SEED });
    const s = score(ev, 'HOLD+P2_W1_F50');
    expect(s.feasible).toBe(true);
    const inc = s.components?.incentivesUsd ?? NaN;
    const fees = s.pools?.['v2:2'] ? (s.components?.feesUsd ?? NaN) : NaN;
    const bp = ((inc + fees) / 2000) * 1e4;
    console.log(
      `±1% pool-2 $2,000: incentives $${fmt(inc)}/day, fees $${fmt(fees)}/day (${fmt(bp, 1)} bp/day; research 08 realized ≈ 54 bp/day), time in range ${fmt((s.pools?.['v2:2']?.timeInRange ?? 0) * 100, 1)}%, share of active L ${fmt((s.pools?.['v2:2']?.shareOfActiveL ?? 0) * 100, 2)}%, score ${fmt(s.score)} mean ${fmt(s.meanRelPnlUsd)} cvar5 ${fmt(s.cvar5RelPnlUsd)}`,
    );
    expect(inc).toBeGreaterThan(1);
    expect(bp).toBeGreaterThan(15);
    expect(bp).toBeLessThan(250);
  });

  it(`performance: evaluatePortfolio with DEFAULT_EARN_PARAMS ≤ 600 ms`, () => {
    let best = Infinity;
    let n = 0;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      const ev = evaluatePortfolio(pot, market, DEFAULT_EARN_PARAMS, { seedHex: SEED });
      best = Math.min(best, performance.now() - t0);
      n = ev.candidates.length;
    }
    console.log(`evaluatePortfolio: ${best.toFixed(0)} ms (best of 3), ${n} candidates, ${DEFAULT_EARN_PARAMS.base.paths} paths × ${DEFAULT_EARN_PARAMS.base.horizonSteps} steps`);
    expect(best).toBeLessThan(600);
  });
});
