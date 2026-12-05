/**
 * quick_check / capacity / inspect_pool / format on synthetic snapshots: accounting identities, shapes and caps,
 * monotone capacity, output size ≤ 4,000 chars, no price levels, no exponent notation, determinism, purity.
 */
import { describe, expect, it } from 'vitest';
import { CAPACITY_SIZES_USD, capacity, marginalZero } from '../../src/agentic/analysis/capacity.ts';
import { canonicalJson, fmt, table } from '../../src/agentic/analysis/format.ts';
import { INSPECT_MAX_ROWS, inspectPool, type FlowView, type IncentivesView, type LiquidityView } from '../../src/agentic/analysis/inspect-pool.ts';
import { AnalysisArgError, LVR_FULL_RANGE, lvrCentred, poolModel, positionEcon, quickCheck } from '../../src/agentic/analysis/quick-check.ts';
import { sigmaRvDay, volForecasts } from '../../src/agentic/analysis/vol-forecasts.ts';
import type { SessionSnapshot } from '../../src/agentic/contract.ts';
import type { PoolKey } from '../../src/earn/contract.ts';
import { allOutputs, assertNoPriceLevels, numbersIn, syntheticSnapshot } from './analysis-fixture.ts';

describe('format', () => {
  it('implements the research/13 §4 rounding rules', () => {
    expect(fmt(0.0123456, 'ratio')).toBe(0.0123);
    expect(fmt(123456, 'sigma')).toBe(123000);
    expect(fmt(1.23456, 'pctNav')).toBe(1.23);
    expect(fmt(99.996, 'usd')).toBe(100);
    expect(fmt(12.3456, 'usd')).toBe(12.35);
    expect(fmt(1234.56, 'usd')).toBe(1234.6);
    expect(fmt(10.6, 'bp')).toBe(11);
    expect(fmt(9.94, 'bp')).toBe(9.9);
    expect(fmt(-0.000000004, 'ratio')).toBe(0);
    expect(fmt(1e-9, 'share')).toBe(0);
    expect(fmt(Number.NaN, 'usd')).toBeNull();
    expect(fmt(113.04, 'h')).toBe(113);
    expect(Object.is(fmt(-0.001, 'usd'), 0)).toBe(true);
    expect(String(fmt(0.00000123, 'share'))).not.toMatch(/e/);
  });

  it('table and canonical JSON', () => {
    expect(table(['a', 'b'], [[1, 2]])).toEqual({ c: ['a', 'b'], r: [[1, 2]] });
    expect(() => table(['a', 'b'], [[1]])).toThrow();
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe('quick_check', () => {
  const snap = syntheticSnapshot();

  it('V2 band: LVR at the EWMA σ, net = fee + inc − lvr − rc + stk, empirical vs GBM re-centres', () => {
    const out = quickCheck(snap, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 });
    const sig = sigmaRvDay(snap.history, 'R');
    expect(out.posUsd).toBe(500);
    expect(out.bpD.lvr).toBe(fmt(sig * sig * lvrCentred(0.012) * 1e4, 'bp'));
    const u = out.usdD;
    expect(Math.abs(u.fee! + u.inc! - u.lvr! - u.rc! + u.stk! - u.net!)).toBeLessThan(0.03);
    expect(u.stk!).toBeLessThan(0);
    expect(out.rcD!.emp!).toBeGreaterThan(0);
    // 5-minute sampling misses some exits of a GBM path: empirical ≤ continuous-time rate (+ noise)
    expect(out.rcD!.emp!).toBeLessThan(out.rcD!.gbm! * 1.15);
    expect(out.rcUsd!).toBeGreaterThan(0);
    expect(out.cover!).toBeGreaterThan(0);
    expect(out.stat!.p24!).toBeGreaterThan(out.stat!.p7d!);
    expect(out.stat!.tir7d!).toBeLessThan(out.stat!.tir24!);
    expect(out.shPct.inc!).toBeGreaterThan(0);
    expect(out.shPct.inc!).toBeLessThan(100);
  });

  it('break-even incentive: incX = inc / (lvr + rc − fee − stk)', () => {
    const low = syntheticSnapshot({ volP2Usd5m: 20 }); // fees small → incentives must cover
    const out = quickCheck(low, { pool: 'v2:2', widthPct: 0.6, fracNav: 0.1 });
    const m = poolModel(low, 'v2:2');
    expect(m.kind).toBe('V2');
    const u = out.usdD;
    const need = u.lvr! + u.rc! - u.fee! - u.stk!;
    expect(need).toBeGreaterThan(0);
    expect(Math.abs(out.incX! - u.inc! / need) / out.incX!).toBeLessThan(0.05);
    expect(Math.abs(out.beIncBpD! - (need / out.posUsd!) * 1e4)).toBeLessThan(1.5);
  });

  it('V1 full range: σ²/8, no re-centres, no static block', () => {
    const out = quickCheck(snap, { pool: 'v1:156', widthPct: null, fracNav: 0.25 });
    const sig = sigmaRvDay(snap.history, 'R');
    expect(out.rcD).toBeNull();
    expect(out.stat).toBeNull();
    expect(out.rcUsd).toBeNull();
    expect(out.bpD.rc).toBe(0);
    expect(out.bpD.lvr).toBe(fmt(sig * sig * LVR_FULL_RANGE * 1e4, 'bp'));
    expect(out.cover).toBe(out.viabFR);
    const hu = quickCheck(snap, { pool: 'v1:160', widthPct: null, fracNav: 0.25 });
    expect(hu.sig24Pct).toBe(fmt(sigmaRvDay(snap.history, 'S') * 100, 'sigma'));
  });

  it('rejects invalid arguments', () => {
    expect(() => quickCheck(snap, { pool: 'v2:2', widthPct: 1.0 as 1.2, fracNav: 0.25 })).toThrow(AnalysisArgError);
    expect(() => quickCheck(snap, { pool: 'v2:2', widthPct: null, fracNav: 0.25 })).toThrow(AnalysisArgError);
    expect(() => quickCheck(snap, { pool: 'v1:156', widthPct: 1.2, fracNav: 0.25 })).toThrow(AnalysisArgError);
    expect(() => quickCheck(snap, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.6 })).toThrow(AnalysisArgError);
    expect(() => quickCheck(snap, { pool: 'v2:2', widthPct: 1.2, fracNav: 0 })).toThrow(AnalysisArgError);
    expect(() => quickCheck(snap, { pool: 'v3:1' as PoolKey, widthPct: 1.2, fracNav: 0.25 })).toThrow(AnalysisArgError);
  });

  it('tolerates non-finite history entries (treated as zero returns)', () => {
    const bad = syntheticSnapshot();
    bad.history.rRet[100] = Number.NaN;
    bad.history.hourlyR[10] = Number.POSITIVE_INFINITY;
    const out = quickCheck(bad, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 });
    for (const x of numbersIn(out)) expect(Number.isFinite(x)).toBe(true);
    expect(out.rcD!.emp!).toBeGreaterThan(0);
    expect(volForecasts(bad, { series: 'R' }).ser.R!.sig24.rec).not.toBeNull();
  });

  it('narrower bands: more LVR and re-centres per day, higher share at the same size', () => {
    const a = quickCheck(snap, { pool: 'v2:2', widthPct: 0.6, fracNav: 0.25 });
    const b = quickCheck(snap, { pool: 'v2:2', widthPct: 2.4, fracNav: 0.25 });
    expect(a.bpD.lvr!).toBeGreaterThan(b.bpD.lvr!);
    expect(a.rcD!.emp!).toBeGreaterThan(b.rcD!.emp!);
    expect(a.shPct.inc!).toBeGreaterThan(b.shPct.inc!);
  });
});

describe('capacity', () => {
  it('share increases and the marginal edge decreases with size; the zero is where mPer1k changes sign', () => {
    const snap = syntheticSnapshot({ p2Lraw: 5e13 }); // crowded → capacity binds inside the table
    const out = capacity(snap, { pool: 'v2:2', widthPct: 1.2 });
    const rows = out.curve.r as number[][];
    const col = (name: string) => out.curve.c.indexOf(name);
    expect(rows).toHaveLength(CAPACITY_SIZES_USD.length);
    expect(rows.length).toBeLessThanOrEqual(7);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]![col('shIncPct')]!).toBeGreaterThan(rows[i - 1]![col('shIncPct')]!);
      expect(rows[i]![col('shFeePct')]!).toBeGreaterThan(rows[i - 1]![col('shFeePct')]!);
      expect(rows[i]![col('mPer1k')]!).toBeLessThanOrEqual(rows[i - 1]![col('mPer1k')]! + 0.011);
    }
    // unrounded marginal edge is strictly decreasing
    const m = poolModel(snap, 'v2:2');
    const g = (v: number) => positionEcon(m, v + 1000, 0.012, 1).netUsd - positionEcon(m, v, 0.012, 1).netUsd;
    for (let v = 100; v < 20_000; v *= 1.5) expect(g(v * 1.5)).toBeLessThan(g(v));
    expect(out.zeroAt).toBe('within');
    expect(out.zeroMargUsd!).toBeGreaterThan(250);
    expect(out.zeroMargUsd!).toBeLessThan(5000);
    {
      const z = out.zeroMargUsd!;
      for (const r of rows) {
        if (r[col('usd')]! < z - 50) expect(r[col('mPer1k')]!).toBeGreaterThanOrEqual(-0.01);
        if (r[col('usd')]! > z + 50) expect(r[col('mPer1k')]!).toBeLessThanOrEqual(0.01);
      }
    }
    expect(out.best.usd).not.toBeNull();
  });

  it('marginalZero: below / within / above', () => {
    expect(marginalZero((v) => 1000 - v).at).toBe('within');
    expect(Math.abs(marginalZero((v) => 1000 - v).v! - 1000)).toBeLessThan(1);
    expect(marginalZero(() => -1).at).toBe('below');
    expect(marginalZero(() => 1).at).toBe('above');
  });

  it('V1 capacity has no re-centre costs; held position reported', () => {
    const snap = syntheticSnapshot();
    const out = capacity(snap, { pool: 'v1:156', widthPct: null });
    const rc = out.curve.c.indexOf('rcUsdD');
    for (const r of out.curve.r) expect(r[rc]).toBe(0);
    expect(out.rcD).toBeNull();
    expect(out.heldUsd).toBeNull();
    expect(() => capacity(snap, { pool: 'v2:2', widthPct: null })).toThrow(AnalysisArgError);
  });
});

describe('inspect_pool', () => {
  const snap = syntheticSnapshot();

  it('liquidity view: ≤ 24 profile rows, shares at sizes, V1 without profile', () => {
    const out = inspectPool(snap, { pool: 'v2:2', view: 'liquidity', lookbackH: 72 }) as LiquidityView;
    expect(out.prof!.r.length).toBeLessThanOrEqual(INSPECT_MAX_ROWS);
    const at0 = out.prof!.r.find((r) => r[0] === 0)!;
    expect(at0[1]).toBe(1);
    expect(out.share.r).toHaveLength(5);
    expect(out.lDist!.p10!).toBeLessThan(1);
    expect(out.lDist!.p90!).toBeGreaterThan(1);
    const v1 = inspectPool(snap, { pool: 'v1:156', view: 'liquidity', lookbackH: 24 }) as LiquidityView;
    expect(v1.prof).toBeNull();
    expect(v1.stakedFrac!).toBeGreaterThan(0);
  });

  it('flow view: bucket counts per lookback, constant volume → index 1 and full activity', () => {
    for (const [lb, bucket, n] of [
      [24, 6, 4],
      [72, 6, 12],
      [168, 12, 14],
    ] as const) {
      const out = inspectPool(snap, { pool: 'v2:2', view: 'flow', lookbackH: lb }) as FlowView;
      expect(out.bucketH).toBe(bucket);
      expect(out.rows.r).toHaveLength(n);
      expect(out.rows.r.length).toBeLessThanOrEqual(INSPECT_MAX_ROWS);
      for (const r of out.rows.r) {
        expect(r[1]).toBe(1);
        expect(r[2]).toBe(1);
      }
      expect(out.rows.r[out.rows.r.length - 1]![0]).toBe(0); // newest bucket last, age 0
      expect(out.tot.volIdx).toBe(1);
    }
  });

  it('incentives view: modeled per-$1k rate consistent with the share model; snapshot value preferred when present', () => {
    const out = inspectPool(snap, { pool: 'v2:2', view: 'incentives', lookbackH: 168 }) as IncentivesView;
    expect(out.program).toBe('lari');
    expect(out.src).toBe('model');
    expect(out.trend).toEqual([1.2, 1.05, 1, 1]);
    expect(out.epH).toBe(113);
    const m = poolModel(snap, 'v2:2');
    const e = positionEcon(m, 1000, 0.012, 0);
    expect(out.usdDPer1k).toBe(fmt(e.incUsd, 'usd'));
    const withSnap: SessionSnapshot = { ...snap, incentives: { ...snap.incentives, usdPerDayPer1k: { 'v2:2': 7.77 } } };
    const o2 = inspectPool(withSnap, { pool: 'v2:2', view: 'incentives', lookbackH: 24 }) as IncentivesView;
    expect(o2.usdDPer1k).toBe(7.77);
    expect(o2.src).toBe('snapshot');
    const none = inspectPool(snap, { pool: 'v1:160', view: 'incentives', lookbackH: 24 }) as IncentivesView;
    expect(none.program).toBeNull();
    expect(() => inspectPool(snap, { pool: 'v2:2', view: 'flow', lookbackH: 48 as 24 })).toThrow(AnalysisArgError);
    expect(() => inspectPool(snap, { pool: 'v2:2', view: 'depth' as 'flow', lookbackH: 24 })).toThrow(AnalysisArgError);
  });
});

describe('all outputs (synthetic snapshot)', () => {
  const snap = syntheticSnapshot();
  const outs = allOutputs(snap);

  it('serialize to ≤ 4,000 chars without exponent notation or non-finite numbers', () => {
    for (const { label, out } of outs) {
      const s = canonicalJson(out);
      expect(s.length, label).toBeLessThanOrEqual(4000);
      for (const x of numbersIn(out)) {
        expect(Number.isFinite(x), label).toBe(true);
        expect(String(x), label).not.toMatch(/e/i);
      }
    }
  });

  it('contain no price levels', () => {
    assertNoPriceLevels(outs, [snap.market.base.S, snap.market.R]);
    // the check itself catches a leaked level (as a number or inside a string)
    expect(() => assertNoPriceLevels([{ label: 'leak', out: { x: snap.market.R } }], [snap.market.R])).toThrow();
    expect(() => assertNoPriceLevels([{ label: 'leak', out: { s: `at ${snap.market.base.S.toPrecision(6)}` } }], [snap.market.base.S])).toThrow();
  });

  it('are deterministic and leave the snapshot unchanged', () => {
    const before = canonicalJson(snap);
    const again = allOutputs(snap);
    expect(again.map((x) => canonicalJson(x.out))).toEqual(outs.map((x) => canonicalJson(x.out)));
    expect(canonicalJson(snap)).toBe(before);
  });
});
