import { describe, expect, it } from 'vitest';
import { getPool, tickFromS } from '../../src/data/pools.ts';
import type { BookState } from '../../src/engine/contract.ts';
import { transitionCost } from '../../src/engine/costs.ts';
import type { PortfolioState, V2Position } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_COSTS, profileArrays, shTransitionCost } from '../../src/earn/costs.ts';
import { holdingsOf, huBookOf, mandateCheck, navUsd } from '../../src/earn/portfolio.ts';
import { buildTarget, realizableBand, sameSpec, specOfPot, worstCaseSauceShare } from '../../src/earn/policy/targets.ts';
import { emptyPot, syntheticMarket } from './fixtures.ts';

const market = syntheticMarket({ S: 0.08, R: 0.13 });
const S = market.base.S;
const R = market.R;

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

describe('buildTarget', () => {
  it('builds a pool-9 V2 leg with ticks rounded outward to the spacing and a centred band', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 }, true);
    const r = ok(buildTarget(pot, { legs: [{ pool: 'v2:9', widthPct: 2.4, fracNav: 0.5 }] }, market));
    const pos = r.state.positions[0] as V2Position;
    expect(pos.pool).toBe('v2:9');
    const meta = getPool('v2:9');
    for (const P of [pos.Pa, pos.Pb]) {
      const t = tickFromS(meta, P);
      expect(Math.abs(t / 30 - Math.round(t / 30))).toBeLessThan(1e-6);
    }
    expect(pos.Pa).toBeLessThanOrEqual(S * (1 - 0.024) * (1 + 1e-9));
    expect(pos.Pb).toBeGreaterThanOrEqual(S * (1 + 0.024) * (1 - 1e-9));
    expect(pos.Pb / S - 1).toBeLessThan(0.024 + 0.0031);
    // 50/50 pot, centred band: no swap needed
    expect(r.items.some((i) => i.label.includes('swap'))).toBe(false);
    expect(r.state.stakeIdleHbar).toBe(true);
    const nav0 = navUsd(pot, S, R);
    expect(navUsd(r.state, S, R)).toBeCloseTo(nav0 - r.costUsd, 6);
  });

  it('idleUsdShare: one idle swap moves an out-of-mandate pot back toward the USD share; absent/null = unchanged', () => {
    // 35% USD, all idle (the DEV_WEEK case: legs alone cannot move the share)
    const pot = emptyPot(market.ts, { USDC: 700, HBAR: 1300 / S });
    const m = { usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.25 };
    expect(mandateCheck(pot, S, R, m).usdShare).toBeCloseTo(0.35, 6);
    const plain = ok(buildTarget(pot, { legs: [] }, market));
    expect(mandateCheck(plain.state, S, R, m).usdShare).toBeCloseTo(0.35, 6);
    expect(ok(buildTarget(pot, { legs: [], idleUsdShare: null }, market)).state).toEqual(plain.state);
    const fixed = ok(buildTarget(pot, { legs: [], idleUsdShare: 0.5 }, market));
    const u = mandateCheck(fixed.state, S, R, m);
    expect(u.ok).toBe(true);
    expect(u.usdShare).toBeGreaterThan(0.49);
    expect(u.usdShare).toBeLessThan(0.51);
    expect(fixed.items.filter((i) => i.label.startsWith('idle rebalance swap toward USD share 50% ($300.00 HBAR→USDC)'))).toHaveLength(1);
    expect(navUsd(fixed.state, S, R)).toBeCloseTo(navUsd(pot, S, R) - fixed.costUsd, 6);
    // with a leg: the leg is funded first, the rebalance uses what stays idle (and the other direction works)
    const usdHeavy = emptyPot(market.ts, { USDC: 1600, HBAR: 400 / S });
    const withLeg = ok(buildTarget(usdHeavy, { legs: [{ pool: 'v2:9', widthPct: 4.8, fracNav: 0.3 }], idleUsdShare: 0.5 }, market));
    expect(withLeg.items.some((i) => i.label.includes('USDC→HBAR'))).toBe(true);
    expect(mandateCheck(withLeg.state, S, R, m).ok).toBe(true);
    expect(buildTarget(pot, { legs: [], idleUsdShare: 1.5 }, market)).toMatchObject({ ok: false, code: 'NOT_REALIZABLE' });
  });

  it('cost parity with the base transitionCost for an equivalent pool-9 move (incl. the rebalancing swap)', () => {
    const pot = emptyPot(market.ts, { USDC: 2000 });
    const r = ok(buildTarget(pot, { legs: [{ pool: 'v2:9', widthPct: 4.8, fracNav: 0.5 }] }, market));
    expect(r.items.some((i) => i.label.startsWith('rebalancing swap'))).toBe(true);
    const pos = r.state.positions[0] as V2Position;
    const to: BookState = { ...huBookOf(r.state), usdc: r.state.idle.USDC + r.costUsd, v2: { Sa: pos.Pa, Sb: pos.Pb, L: pos.L } };
    const base = transitionCost(huBookOf(pot), to, S, DEFAULT_EARN_COSTS.base, S);
    expect(r.costUsd).toBeCloseTo(base.usd, 9);
  });

  it('cost parity with shTransitionCost for an equivalent pool-2 move; only a pool-2 swap when HBAR suffices', () => {
    const pot = emptyPot(market.ts, { HBAR: 25_000 });
    const r = ok(buildTarget(pot, { legs: [{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 }] }, market));
    expect(r.items.some((i) => i.label.startsWith('pool-2 swap'))).toBe(true);
    expect(r.items.some((i) => i.label.startsWith('rebalancing swap'))).toBe(false);
    const pos = r.state.positions[0] as V2Position;
    const sh = shTransitionCost({ sauce: 0 }, { sauce: 0, v2: pos }, { costs: DEFAULT_EARN_COSTS, hbarUsd: S, S0: S, R0: R, p2Profile: profileArrays(market.p2.liquidityProfile), p2LScale: market.p2.lScale, needsAssociation: true });
    expect(r.costUsd).toBeCloseTo(sh.usd, 9);
    expect(r.state.idle.SAUCE).toBe(0);
  });

  it('gas uses opts.hbarUsd', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 });
    const spec = { legs: [{ pool: 'v2:9' as const, widthPct: 2.4 as const, fracNav: 0.5 }] };
    const a = ok(buildTarget(pot, spec, market));
    const b = ok(buildTarget(pot, spec, market, { hbarUsd: 2 * S }));
    expect(b.costUsd).toBeCloseTo(2 * a.costUsd, 9); // no swap: gas only
  });

  it('keeps an unchanged V2 position (same band ±1 tick, size ±2%) and V1 LP', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 }, true);
    const spec = { legs: [{ pool: 'v2:9' as const, widthPct: 1.2 as const, fracNav: 0.3 }, { pool: 'v1:160' as const, widthPct: null, fracNav: 0.2 }] };
    const first = ok(buildTarget(pot, spec, market));
    const again = ok(buildTarget(first.state, spec, market));
    expect(again.kept.sort()).toEqual(['v1:160', 'v2:9']);
    expect(again.costUsd).toBe(0);
    expect(again.state.positions).toEqual(first.state.positions);
    const s = specOfPot(first.state, market);
    expect(s).not.toBeNull();
    expect(sameSpec(s, spec)).toBe(true);
    // a different size re-mints
    const bigger = ok(buildTarget(first.state, { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.35 }] }, market));
    expect(bigger.kept).toEqual([]);
    expect(bigger.items.some((i) => i.label.includes('V2 exit'))).toBe(true);
  });

  it('V1 legs are staked when the pool has a farm', () => {
    const m = syntheticMarket({ v156Farm: [{ program: 'v1farm', asset: 'SAUCE', ratePerSec: 0.01, quality: 'exact' }] });
    const pot = emptyPot(m.ts, { USDC: 1000, HBAR: 12_500 });
    const r = ok(buildTarget(pot, { legs: [{ pool: 'v1:156', widthPct: null, fracNav: 0.25 }] }, m));
    const p = r.state.positions[0];
    expect(p?.kind === 'V1' && p.staked).toBe(true);
    expect(r.items.some((i) => i.label.includes('farm deposit'))).toBe(true);
    const r2 = ok(buildTarget(pot, { legs: [{ pool: 'v1:160', widthPct: null, fracNav: 0.25 }] }, m));
    expect(r2.state.positions[0]?.kind === 'V1' && (r2.state.positions[0] as { staked: boolean }).staked).toBe(false);
  });

  it('exits everything for RESERVE and converts leftover SAUCE to HBAR', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 5000, SAUCE: 1000 });
    pot.positions.push({ pool: 'v1:160', kind: 'V1', L: 50, staked: false });
    const r = ok(buildTarget(pot, { legs: [] }, market));
    expect(r.state.positions).toEqual([]);
    expect(r.state.idle.SAUCE).toBe(0);
    expect(r.items.some((i) => i.label.includes('SAUCE→HBAR'))).toBe(true);
    expect(r.items.some((i) => i.label.includes('V1 160 remove liquidity'))).toBe(true);
    const h0 = holdingsOf(pot, S, R);
    expect(r.state.idle.HBAR).toBeGreaterThan(h0.HBAR + 1000 * R - 50);
  });

  it('rejects invalid specs as NOT_REALIZABLE', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 });
    const bad = [
      { legs: [{ pool: 'v2:9', widthPct: 0.7, fracNav: 0.2 }] },
      { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.6 }] },
      { legs: [{ pool: 'v1:156', widthPct: 1.2, fracNav: 0.2 }] },
      { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.2 }, { pool: 'v2:9', widthPct: 2.4, fracNav: 0.2 }] },
      { legs: [{ pool: 'v2:9', widthPct: null, fracNav: 0.2 }] },
      { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.1 }, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.1 }, { pool: 'v1:160', widthPct: null, fracNav: 0.1 }, { pool: 'v1:156', widthPct: null, fracNav: 0.1 }] },
    ];
    for (const spec of bad) {
      const r = buildTarget(pot, spec as never, market);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('NOT_REALIZABLE');
    }
    expect(typeof realizableBand('v2:2', -1, 1.2)).toBe('string');
    expect(typeof realizableBand('v2:2', R, 0.6)).toBe('object');
  });

  it('INSUFFICIENT_FUNDS when NAV cannot fund the legs + costs', () => {
    const pot = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 });
    const three = buildTarget(pot, { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.5 }, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.5 }, { pool: 'v1:160', widthPct: null, fracNav: 0.5 }] }, market);
    expect(three.ok === false && three.code).toBe('INSUFFICIENT_FUNDS');
    const full = buildTarget(pot, { legs: [{ pool: 'v2:9', widthPct: 1.2, fracNav: 0.5 }, { pool: 'v1:160', widthPct: null, fracNav: 0.5 }] }, market);
    expect(full.ok === false && full.code).toBe('INSUFFICIENT_FUNDS');
  });
});

describe('worstCaseSauceShare', () => {
  it('equals the plain share without pool-2 V2 legs and exceeds it with one', () => {
    const pot: PortfolioState = emptyPot(market.ts, { USDC: 1000, HBAR: 12_500 });
    expect(worstCaseSauceShare(pot, market)).toBe(0);
    const r = ok(buildTarget(pot, { legs: [{ pool: 'v2:2', widthPct: 2.4, fracNav: 0.4 }] }, market));
    const plain = mandateCheck(r.state, S, R, { usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.25 }).sauceShare;
    const worst = worstCaseSauceShare(r.state, market);
    expect(plain).toBeGreaterThan(0.15);
    expect(plain).toBeLessThan(0.25);
    expect(worst).toBeGreaterThan(plain * 1.8);
    expect(worst).toBeLessThan(0.45);
    const v1 = ok(buildTarget(pot, { legs: [{ pool: 'v1:156', widthPct: null, fracNav: 0.4 }] }, market));
    expect(worstCaseSauceShare(v1.state, market)).toBeCloseTo(mandateCheck(v1.state, S, R, { usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.25 }).sauceShare, 12);
  });
});
