/**
 * Real-data smoke test of the analysis tools on a DEV snapshot (2026-10-15 00:00 UTC; history from 2026-09-15, data
 * floor 2026-09-12): plausibility against research/16's DEV numbers, caps, no price levels, runtime.
 */
import { describe, expect, it } from 'vitest';
import { capacity } from '../../src/agentic/analysis/capacity.ts';
import { canonicalJson } from '../../src/agentic/analysis/format.ts';
import { inspectPool, type FlowView, type IncentivesView, type LiquidityView } from '../../src/agentic/analysis/inspect-pool.ts';
import { quickCheck } from '../../src/agentic/analysis/quick-check.ts';
import { volForecasts } from '../../src/agentic/analysis/vol-forecasts.ts';
import { allOutputs, assertNoPriceLevels, devSnapshot } from './analysis-fixture.ts';

const DEV_FLOOR = 1789171200; // 2026-09-12

describe('analysis tools on the DEV snapshot', () => {
  const snap = devSnapshot();

  it('fixture respects the data floor and is aligned', () => {
    expect(snap.history.floorTs).toBeGreaterThanOrEqual(DEV_FLOOR);
    expect(snap.t - snap.history.sRet.length * 300).toBeGreaterThanOrEqual(DEV_FLOOR);
    expect(snap.history.endTs).toBe(snap.t);
    expect(snap.history.rRet).toHaveLength(snap.history.sRet.length);
    for (const v of Object.values(snap.history.vol)) expect(v).toHaveLength(snap.history.sRet.length);
    expect(snap.history.containsJump).toBe(true); // the 2026-09-28 move is inside the window
  });

  it('quick_check on the SH V2 pool is in the range of research/16 §2 (DEV 2026-10-12: σ 1.46%, share 2%, net +28 bp/day)', () => {
    const out = quickCheck(snap, { pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 });
    expect(out.sig24Pct!).toBeGreaterThan(0.5);
    expect(out.sig24Pct!).toBeLessThan(4);
    expect(out.shPct.inc!).toBeGreaterThan(0.3);
    expect(out.shPct.inc!).toBeLessThan(15);
    expect(out.rcD!.emp!).toBeGreaterThan(0.2);
    expect(out.rcD!.emp!).toBeLessThan(3);
    expect(out.bpD.inc!).toBeGreaterThan(10);
    expect(out.bpD.lvr!).toBeGreaterThan(5);
    expect(out.rcUsd!).toBeGreaterThan(0.5);
    expect(out.rcUsd!).toBeLessThan(5);
    expect(Number.isFinite(out.bpD.net!)).toBe(true);
    expect(out.incX!).toBeGreaterThan(0);
  });

  it('vol_forecasts fits GARCH on S and reports R momentum', () => {
    const out = volForecasts(snap, { series: 'both' });
    expect(out.ser.S!.garch!.ok).toBe(true);
    expect(out.ser.S!.sig24.rec!).toBeGreaterThan(1);
    expect(out.ser.S!.sig24.rec!).toBeLessThan(10);
    expect(out.ser.R!.vr.h24!).toBeGreaterThan(1); // DEV R hourly VR(24) ≈ 2 (research/16 §1.3)
    expect(out.ser.R!.zero.m5!).toBeGreaterThan(0.5); // sparse 5-minute R returns
    expect(out.ser.R!.end.d7!).toBeGreaterThan(out.ser.R!.sig7d.rec!);
  });

  it('capacity: marginal edge turns negative within the DEV range of research/16 §5 ($3–5k)', () => {
    const out = capacity(snap, { pool: 'v2:2', widthPct: 1.2 });
    expect(out.zeroAt).toBe('within');
    expect(out.zeroMargUsd!).toBeGreaterThan(1500);
    expect(out.zeroMargUsd!).toBeLessThan(10_000);
    const mi = out.curve.c.indexOf('mPer1k');
    const ui = out.curve.c.indexOf('usd');
    for (const r of out.curve.r as number[][]) {
      if (r[ui]! + 50 < out.zeroMargUsd!) expect(r[mi]!).toBeGreaterThanOrEqual(-0.01);
      if (r[ui]! - 50 > out.zeroMargUsd!) expect(r[mi]!).toBeLessThanOrEqual(0.01);
    }
  });

  it('inspect_pool views on real data', () => {
    const liq = inspectPool(snap, { pool: 'v2:2', view: 'liquidity', lookbackH: 72 }) as LiquidityView;
    expect(liq.lDist).not.toBeNull();
    expect(liq.prof!.r.length).toBeLessThanOrEqual(24);
    const flow = inspectPool(snap, { pool: 'v2:2', view: 'flow', lookbackH: 168 }) as FlowView;
    expect(flow.rows.r).toHaveLength(14);
    const inc = inspectPool(snap, { pool: 'v2:2', view: 'incentives', lookbackH: 24 }) as IncentivesView;
    expect(inc.program).toBe('lari');
    expect(inc.usdDPer1k!).toBeGreaterThan(0);
    expect(inc.trend!.at(-1)).toBe(1);
    expect(inc.epH!).toBeGreaterThan(0);
  });

  it('every output ≤ 4,000 chars, no price levels, each call fast', () => {
    const t0 = performance.now();
    const outs = allOutputs(snap);
    const ms = (performance.now() - t0) / outs.length;
    for (const { label, out } of outs) expect(canonicalJson(out).length, label).toBeLessThanOrEqual(4000);
    assertNoPriceLevels(outs, [snap.market.base.S, snap.market.R]);
    expect(ms).toBeLessThan(100);
  });
});
