import { describe, expect, it } from 'vitest';
import { accrueLedger, initLedger, markLedger } from '../../src/book/ledger.ts';
import type { PortfolioDataSource, PortfolioState, RealizedPortfolioMarket } from '../../src/earn/contract.ts';
import { DEFAULT_MANDATE } from '../../src/earn/contract.ts';
import {
  accruePortfolioLedger,
  accruePortfolioLedgerDetailed,
  advancePortfolioLedger,
  applyPortfolioTarget,
  clonePortfolioLedger,
  initPortfolioLedger,
  markPortfolioLedger,
  parsePortfolioLedgerState,
  withPortfolioMarket,
  withV1Snapshot,
} from '../../src/earn/ledger.ts';
import { clonePortfolio, holdingsOf, mandateCheck, navUsd, valueUsd } from '../../src/earn/portfolio.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { navUsd as baseNavUsd } from '../../src/engine/clmm.ts';
import type { SwapEvent } from '../../src/types.ts';
import { lariStream, p2Swap, p9Swap, realizedMarket, RR0, RS0, RT0 } from './realized-fixtures.ts';

const H = 3600;

/** Two hours of two-way pool-9 flow around RS0 (a few swaps out of the ±5% range) + pool-2 flow around RR0. */
function p9Swaps(t0: number, n = 40): SwapEvent[] {
  const out: SwapEvent[] = [];
  for (let i = 0; i < n; i++) {
    const k = 1 + 0.06 * Math.sin(i / 3);
    out.push(p9Swap(RS0 * k, { inAsset: i % 2 ? 'USDC' : 'HBAR', amountIn: i % 2 ? 3000 : 60_000, ts: t0 + i * 170 }));
  }
  return out;
}
function p2Swaps(t0: number, n = 20): SwapEvent[] {
  const out: SwapEvent[] = [];
  for (let i = 0; i < n; i++) out.push(p2Swap(RR0 * (1 + 0.01 * Math.cos(i)), { inAsset: i % 2 ? 'SAUCE' : 'HBAR', amountIn: i % 2 ? 20_000 : 3_000, ts: t0 + 30 + i * 340 }));
  return out;
}
function interval(t0: number, t1: number, over: Partial<RealizedPortfolioMarket> = {}): RealizedPortfolioMarket {
  return realizedMarket({
    t0,
    t1,
    swaps: { 'v2:9': p9Swaps(t0), 'v2:2': p2Swaps(t0) },
    incentives: { 'v2:9': [lariStream('SAUCE', 0.01, t0 - H, t1 + H)], 'v2:2': [lariStream('SAUCE', 0.5, t0 - H, t1 + H), lariStream('HBAR', 0.2, t0 - H, t1 + H)] },
    stakingAprHbar: 0.0181,
    ...over,
  });
}

/** A target that moves half of the pot into a ±2% pool-2 band (synthetic; costs 1.5 USD). */
function shTarget(pot: PortfolioState, ts: number): PortfolioState {
  const t = clonePortfolio(pot);
  const h = holdingsOf(pot, RS0, RR0);
  const usdIn = 600;
  const Pa = RR0 * 0.98;
  const Pb = RR0 * 1.02;
  const pos = liquidityForCapital(RR0, Pa, Pb, usdIn / RS0); // x = SAUCE, y = HBAR
  t.positions = [{ pool: 'v2:2', kind: 'V2', Pa, Pb, L: pos.L }];
  t.idle = { USDC: h.USDC, HBAR: h.HBAR - usdIn / RS0 - 1.5 / RS0, SAUCE: 0 };
  t.accrued = { USDC: 0, HBAR: 0, SAUCE: 0 };
  t.costsUsd = pot.costsUsd + 1.5;
  t.ts = ts;
  return t;
}

describe('initPortfolioLedger', () => {
  it('starts from the base agent D1 position: same NAV, same benchmarks', () => {
    const l = initPortfolioLedger(RS0, RR0, RT0);
    const b = initLedger(RS0, RT0);
    expect(l.book.positions).toEqual([{ pool: 'v2:9', kind: 'V2', Pa: b.book.v2!.Sa, Pb: b.book.v2!.Sb, L: b.book.v2!.L }]);
    expect(l.book.idle).toEqual({ USDC: b.book.usdc, HBAR: b.book.hbar, SAUCE: 0 });
    expect(l.book.stakeIdleHbar).toBe(true);
    expect(l.initialNavUsd).toBeCloseTo(b.initialNavUsd, 9);
    expect(l.initialNavUsd).toBeCloseTo(2000, 8);
    expect(l.holdTokens).toEqual({ USDC: b.holdTokens.y, HBAR: b.holdTokens.x, SAUCE: 0 });
    expect(l.base).toEqual(b);
    expect(l.mandate).toEqual(DEFAULT_MANDATE);
    const m = markPortfolioLedger(l, RS0, RR0, RT0);
    const bm = markLedger(b, RS0, RT0);
    expect(m.navUsd).toBeCloseTo(bm.navUsd, 9);
    expect(m.holdNavUsd).toBe(bm.holdNavUsd);
    expect(m.unmanagedNavUsd).toBe(bm.unmanagedNavUsd);
    expect(m.positions['v2:9']?.inRange).toBe(true);
    expect(m.feesUsd + m.incentivesUsd + m.stakingUsd + m.costsUsd).toBe(0);
  });

  it('honours size, width, mandate and staking options', () => {
    const l = initPortfolioLedger(RS0, RR0, RT0, { navUsd: 500, widthPct: 0.1, mandate: { usdTarget: 0.4, usdBand: 0.2, sauceCap: 0.1 }, stakeIdleHbar: false, v1PoolLraw: 8.7e12 });
    expect(l.initialNavUsd).toBeCloseTo(500, 8);
    expect(l.book.stakeIdleHbar).toBe(false);
    expect(l.mandate.sauceCap).toBe(0.1);
    expect(l.base.v1PoolLraw).toBe(8.7e12);
    expect(l.v1?.['v1:160']?.poolLraw).toBe(8.7e12);
    expect(() => initPortfolioLedger(RS0, 0, RT0)).toThrow();
  });
});

describe('accrual in lock-step with the base benchmarks', () => {
  it('reports exactly the base ledger benchmarks on the same pool-9 swaps; the untouched pot earns like the base book', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    let b = initLedger(RS0, RT0);
    for (let k = 0; k < 3; k++) {
      const rm = interval(RT0 + k * H * 2, RT0 + (k + 1) * H * 2);
      l = accruePortfolioLedger(l, rm);
      b = accrueLedger(b, rm.t1, { swaps: rm.swaps['v2:9']!, v1VolumesUsd: [] });
    }
    expect(l.lastTs).toBe(RT0 + 6 * H);
    expect(l.base.lastTs).toBe(l.lastTs);
    expect(l.base).toEqual(b);
    const S = RS0 * 1.01;
    const m = markPortfolioLedger(l, S, RR0, l.lastTs);
    const bm = markLedger(b, S, l.lastTs);
    expect(m.unmanagedNavUsd).toBe(bm.unmanagedNavUsd);
    expect(m.holdNavUsd).toBe(bm.holdNavUsd);
    expect(m.unmanagedFeesUsd).toBe(bm.unmanagedFeesUsd);
    // pot = the initial position (no switch): pool-9 fees identical to the base book's, plus pool-9 LARI
    expect(l.earned.fees.HBAR).toBeCloseTo(b.bookFeesEarned.x, 12);
    expect(l.earned.fees.USDC).toBeCloseTo(b.bookFeesEarned.y, 12);
    expect(l.earned.incentives.SAUCE).toBeGreaterThan(0);
    expect(m.navUsd).toBeCloseTo(baseNavUsd(b.book, S) + l.earned.incentives.SAUCE * RR0 * S + l.earned.stakingHbar * S, 9);
  });

  it('applyPortfolioTarget never changes the benchmarks (before or after later accruals)', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    let b = initLedger(RS0, RT0);
    const rm1 = interval(RT0, RT0 + 2 * H);
    l = accruePortfolioLedger(l, rm1);
    b = accrueLedger(b, rm1.t1, { swaps: rm1.swaps['v2:9']!, v1VolumesUsd: [] });
    const before = clonePortfolioLedger(l);
    l = applyPortfolioTarget(l, shTarget(l.book, l.lastTs), l.lastTs);
    expect(l.base).toEqual(before.base);
    expect(l.holdTokens).toEqual(before.holdTokens);
    expect(l.earned).toEqual(before.earned);
    expect(l.switches).toBe(1);
    expect(l.book.positions[0]?.pool).toBe('v2:2');
    const rm2 = interval(RT0 + 2 * H, RT0 + 4 * H);
    l = accruePortfolioLedger(l, rm2);
    b = accrueLedger(b, rm2.t1, { swaps: rm2.swaps['v2:9']!, v1VolumesUsd: [] });
    expect(l.base).toEqual(b);
    const m = markPortfolioLedger(l, RS0, RR0, l.lastTs);
    expect(m.unmanagedNavUsd).toBe(markLedger(b, RS0, l.lastTs).unmanagedNavUsd);
    expect(m.costsUsd).toBe(1.5);
    expect(m.positions['v2:2']?.inRange).toBe(true);
    expect(m.positions['v2:9']).toBeUndefined();
    expect(l.earned.fees.SAUCE).toBeGreaterThan(0); // pool-2 SAUCE-in swaps
  });

  it('rejects stale targets and out-of-order intervals', () => {
    const l = accruePortfolioLedger(initPortfolioLedger(RS0, RR0, RT0), interval(RT0, RT0 + H));
    const t = shTarget(l.book, l.lastTs);
    expect(() => applyPortfolioTarget(l, { ...t, costsUsd: -1 }, l.lastTs)).toThrow(/costsUsd/);
    expect(() => applyPortfolioTarget(l, t, RT0)).toThrow(/before lastTs/);
    expect(() => applyPortfolioTarget(l, { ...t, positions: [t.positions[0]!, t.positions[0]!] }, l.lastTs)).toThrow(/more than one/);
    expect(() => accruePortfolioLedger(l, interval(RT0, RT0 + 2 * H))).toThrow(/lastTs/);
  });
});

describe('ledger memory', () => {
  it('carries the V2 state after the last swap into the next interval (LARI with no swaps)', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    l = applyPortfolioTarget(l, shTarget(l.book, RT0), RT0);
    l = accruePortfolioLedger(l, interval(RT0, RT0 + 2 * H));
    expect(l.v2State?.['v2:2']).toBeDefined();
    const st = l.v2State!['v2:2']!;
    const pos = l.book.positions[0]!;
    if (pos.kind !== 'V2') throw new Error('expected V2');
    const quiet = realizedMarket({ t0: l.lastTs, t1: l.lastTs + H, incentives: { 'v2:2': [lariStream('SAUCE', 0.5, RT0, RT0 + 10 * H)] } });
    const r = accruePortfolioLedgerDetailed(l, quiet);
    const lraw = pos.L * 1e7;
    expect(r.earned.incentives.SAUCE).toBeCloseTo(0.5 * H * (lraw / (Number(st.liquidity) + lraw)), 9);
    expect(r.warnings).toEqual([]);
    expect(r.ledger.v2State?.['v2:2']).toEqual(st);
  });

  it('remembers V1 pool data as a fallback (withV1Snapshot / realized data)', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    const t = clonePortfolio(l.book);
    t.positions = [{ pool: 'v1:156', kind: 'V1', L: 20_000, staked: true }];
    l = applyPortfolioTarget(l, t, RT0);
    const farm = { 'v1:156': [lariStream('SAUCE', 0.2, RT0, RT0 + 10 * H, 'v1farm')] };
    const bare = (t0: number) => realizedMarket({ t0, t1: t0 + H, v1VolumesUsd: { 'v1:156': [50, 50] }, incentives: farm });
    expect(() => accruePortfolioLedger(l, bare(RT0))).toThrow(/v1PoolLraw/);
    l = withV1Snapshot(l, 'v1:156', { poolLraw: 1.774e14, lpSupplyRaw: 1.667e14, stakedLpRaw: 1.585e14 });
    const r = accruePortfolioLedgerDetailed(l, bare(RT0));
    const lraw = 20_000 * 1e7;
    const our = (lraw * 1.667e14) / 1.774e14;
    expect(r.earned.incentives.SAUCE).toBeCloseTo(0.2 * H * (our / (1.585e14 + our)), 12);
    expect(r.warnings).toEqual([]);
    // realized data overrides and is remembered
    const r2 = accruePortfolioLedgerDetailed(r.ledger, { ...bare(RT0 + H), v1PoolLraw: { 'v1:156': 2e14 } });
    expect(r2.ledger.v1?.['v1:156']?.poolLraw).toBe(2e14);
    expect(r2.ledger.v1?.['v1:156']?.lpSupplyRaw).toBe(1.667e14);
    // pool-160 snapshots also feed the base benchmark ledger
    expect(withV1Snapshot(l, 'v1:160', { poolLraw: 9e12 }).base.v1PoolLraw).toBe(9e12);
    // from a decision-time market snapshot (an LP supply of 0 means unknown and is ignored)
    const fromMarket = withPortfolioMarket(initPortfolioLedger(RS0, RR0, RT0), {
      base: { v1: { poolLraw: 8.9e12 } },
      v160: { lpSupplyRaw: 5.95e12, stakedLpRaw: 5.88e12 },
      v156: { poolLraw: 1.774e14, lpSupplyRaw: 0, stakedLpRaw: 1.585e14 },
    } as unknown as Parameters<typeof withPortfolioMarket>[1]);
    expect(fromMarket.v1).toEqual({ 'v1:160': { poolLraw: 8.9e12, lpSupplyRaw: 5.95e12, stakedLpRaw: 5.88e12 }, 'v1:156': { poolLraw: 1.774e14, stakedLpRaw: 1.585e14 } });
    expect(fromMarket.base.v1PoolLraw).toBe(8.9e12);
  });
});

describe('markPortfolioLedger', () => {
  it('marks lifetime fees/incentives/staking at (S, R), the mandate and per-pool range status', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    l = applyPortfolioTarget(l, shTarget(l.book, RT0), RT0);
    l = accruePortfolioLedger(l, interval(RT0, RT0 + 2 * H));
    const S = RS0 * 0.98;
    const R = RR0 * 1.05; // above the ±2% pool-2 band
    const m = markPortfolioLedger(l, S, R, l.lastTs);
    expect(m.navUsd).toBeCloseTo(navUsd(l.book, S, R), 9);
    expect(m.holdNavUsd).toBeCloseTo(l.holdTokens.HBAR * S + l.holdTokens.USDC, 12);
    expect(m.excessVsHoldUsd).toBeCloseTo(m.navUsd - m.holdNavUsd, 12);
    expect(m.excessVsUnmanagedUsd).toBeCloseTo(m.navUsd - m.unmanagedNavUsd, 12);
    expect(m.feesUsd).toBeCloseTo(valueUsd(l.earned.fees, S, R), 12);
    expect(m.incentivesUsd).toBeCloseTo((l.earned.incentives.SAUCE * R + l.earned.incentives.HBAR) * S + l.earned.incentives.USDC, 12);
    expect(m.stakingUsd).toBeCloseTo(l.earned.stakingHbar * S, 14);
    expect(l.earned.stakingHbar).toBeGreaterThan(0);
    expect(m.positions['v2:2']).toEqual({ inRange: false, valueUsd: expect.any(Number) });
    expect(m.mandate).toEqual(mandateCheck(l.book, S, R, l.mandate));
    expect(() => markPortfolioLedger(l, 0, R, l.lastTs)).toThrow();
  });
});

describe('advancePortfolioLedger', () => {
  it('pulls realizedBetween(lastTs, t1) from the source', async () => {
    const calls: Array<[number, number]> = [];
    const source = {
      realizedBetween: async (t0: number, t1: number) => {
        calls.push([t0, t1]);
        return interval(t0, t1);
      },
    } as unknown as PortfolioDataSource;
    const l0 = initPortfolioLedger(RS0, RR0, RT0);
    const l1 = await advancePortfolioLedger(l0, source, RT0 + H);
    expect(calls).toEqual([[RT0, RT0 + H]]);
    expect(l1).toEqual(accruePortfolioLedger(l0, interval(RT0, RT0 + H)));
    expect(await advancePortfolioLedger(l1, source, RT0 + H)).toEqual(l1);
    expect(calls.length).toBe(1);
    await expect(advancePortfolioLedger(l1, source, RT0)).rejects.toThrow(/before lastTs/);
  });
});

describe('parsePortfolioLedgerState', () => {
  it('round-trips through JSON and rejects malformed or out-of-step states', () => {
    let l = initPortfolioLedger(RS0, RR0, RT0);
    l = applyPortfolioTarget(l, shTarget(l.book, RT0), RT0);
    l = accruePortfolioLedger(l, interval(RT0, RT0 + H));
    const json = JSON.parse(JSON.stringify(l));
    const p = parsePortfolioLedgerState(json);
    expect(p).toEqual(l);
    expect(p.book).not.toBe(l.book);
    expect(() => parsePortfolioLedgerState({ ...json, version: 2 })).toThrow();
    expect(() => parsePortfolioLedgerState({ ...json, base: { ...json.base, lastTs: RT0 } })).toThrow(/lock-step/);
    expect(() => parsePortfolioLedgerState({ ...json, book: { ...json.book, positions: [{ pool: 'v2:2', kind: 'V2', Pa: 2, Pb: 1, L: 1 }] } })).toThrow();
    expect(() => parsePortfolioLedgerState({ ...json, book: { ...json.book, positions: [{ pool: 'v1:156', kind: 'V1', L: 1 }] } })).toThrow();
    expect(() => parsePortfolioLedgerState({ ...json, earned: { ...json.earned, stakingHbar: 'x' } })).toThrow();
    expect(() => parsePortfolioLedgerState({ ...json, v2State: { 'v2:7': { tick: 1, liquidity: '1' } } })).toThrow();
    expect(() => parsePortfolioLedgerState({ ...json, mandate: { usdTarget: 0.5 } })).toThrow();
    expect(() => parsePortfolioLedgerState(null)).toThrow();
  });
});
