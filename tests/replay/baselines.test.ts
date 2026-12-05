import { beforeAll, describe, expect, it } from 'vitest';
import { accrueLedger, initLedger, markLedger } from '../../src/book/ledger.ts';
import { HistoricalDataSource } from '../../src/data/source.ts';
import { DEFAULT_COSTS } from '../../src/engine/costs.ts';
import { computeBaselines, type BaselineResult } from '../../src/replay/baselines.ts';
import { v1PoolLrawLookup } from '../../src/replay/run.ts';
import { DAY, HOUR, synthHistory, type SynthHistory } from '../core/synthetic.ts';

const H0 = 1_790_006_400;
const START = H0 + 6 * HOUR;
const END = START + DAY + 7 * HOUR; // not a whole number of hours after the start of a day

let hist: SynthHistory;
let res: BaselineResult[];
const by = (n: string) => res.find((r) => r.name === n) as BaselineResult;

beforeAll(async () => {
  hist = synthHistory({
    startTs: H0,
    days: 2.2,
    sigma5m: 0.0015,
    volumeUsd: 12_000,
    // ≈ −7% in 3 hours, then ≈ +9% later: the ±5% range is left twice
    shocks: [
      { from: START + 5 * HOUR, to: START + 8 * HOUR, drift: -0.002 },
      { from: START + 18 * HOUR, to: START + 22 * HOUR, drift: 0.0019 },
    ],
  });
  const source = new HistoricalDataSource(hist.db, { now: START });
  res = await computeBaselines({ source, start: START, end: END, v1PoolLrawAt: v1PoolLrawLookup(hist.db) });
});

describe('baselines on a synthetic history', () => {
  it('computes every baseline with hourly marks plus the window end', () => {
    expect(res.map((r) => r.name).sort()).toEqual(['hold', 'naive_recenter_w5', 'static_v1_full', 'static_v2_w10', 'static_v2_w5', 'unmanaged_w5']);
    const hold = by('hold');
    const ts = hold.points.map((p) => p.ts);
    expect(ts[0]).toBe(START);
    expect(ts.at(-1)).toBe(END);
    expect(ts.slice(0, -1).every((t) => (t - START) % HOUR === 0)).toBe(true);
    // every strategy is valued at the same timestamps (static mints add a pre-mint point at the start)
    for (const r of res) expect([...new Set(r.points.map((p) => p.ts))]).toEqual([...new Set(ts)]);
  });

  it('hold keeps constant token amounts (NAV = x0·S + y0, no fees, no costs)', async () => {
    const hold = by('hold');
    const S0 = hold.points[0]?.S as number;
    const led = initLedger(S0, START);
    for (const p of hold.points) {
      expect(p.navUsd).toBeCloseTo(led.holdTokens.x * p.S + led.holdTokens.y, 9);
      expect(p.navUsd).toBe(p.holdNavUsd);
      expect(p.feesUsd).toBe(0);
      expect(p.costsUsd).toBe(0);
      expect(p.inRange).toBeNull();
    }
    expect(hold.metrics.excessVsHoldUsd).toBe(0);
    expect(hold.metrics.switches).toBe(0);
  });

  it('unmanaged = the ledger benchmark: same NAV as accrueLedger over the window, no costs', async () => {
    const unm = by('unmanaged_w5');
    const src = new HistoricalDataSource(hist.db, { now: END });
    const S0 = await src.priceAt(START);
    const led = accrueLedger(initLedger(S0, START), END, { swaps: await src.swapsBetween(START, END), v1VolumesUsd: [] });
    const m = markLedger(led, await src.priceAt(END), END);
    expect(unm.metrics.finalNavUsd).toBeCloseTo(m.unmanagedNavUsd, 6);
    expect(unm.metrics.feesUsd).toBeCloseTo(m.unmanagedFeesUsd, 6);
    expect(unm.metrics.costsUsd).toBe(0);
    expect(unm.metrics.feesUsd).toBeGreaterThan(0);
    expect(unm.metrics.timeInRangeShare).toBeLessThan(1); // the shocks push it out of range
  });

  it('static mints pay entry costs at the start (pre-mint point, then the post-mint mark)', () => {
    for (const n of ['static_v2_w5', 'static_v2_w10', 'static_v1_full']) {
      const r = by(n);
      const [pre, post] = r.points;
      expect(r.entryCostUsd).toBeGreaterThan(0);
      expect(pre?.ts).toBe(START);
      expect(post?.ts).toBe(START);
      expect(pre?.costsUsd).toBe(0);
      expect(post?.costsUsd).toBeCloseTo(r.entryCostUsd, 9);
      expect((pre?.navUsd as number) - (post?.navUsd as number)).toBeCloseTo(r.entryCostUsd, 6);
      expect(r.metrics.switches).toBe(1);
      expect(r.metrics.costsUsd).toBeCloseTo(r.entryCostUsd, 9); // never touched afterwards
    }
    // ±5% minted from the hold tokens ≈ unmanaged minus the mint costs (same range, same S0)
    const s5 = by('static_v2_w5').metrics;
    const u = by('unmanaged_w5').metrics;
    expect(u.finalNavUsd - s5.finalNavUsd).toBeGreaterThan(0);
    expect(u.finalNavUsd - s5.finalNavUsd).toBeLessThan(by('static_v2_w5').entryCostUsd * 1.5);
    // V1 fees come from pool-160 volume
    expect(by('static_v1_full').metrics.feesUsd).toBeGreaterThan(0);
  });

  it('naive re-centre: triggers whenever out of range, pays the engine transition costs, is in range at every mark', () => {
    const r = by('naive_recenter_w5');
    expect(r.metrics.switches).toBeGreaterThanOrEqual(2);
    for (const p of r.points) expect(p.inRange).toBe(true);
    // each re-centre costs at least the V2 exit + mint + mint-fee gas
    const S = r.points[0]?.S as number;
    const minGas = (DEFAULT_COSTS.hbar.v2Exit + DEFAULT_COSTS.hbar.v2Mint + DEFAULT_COSTS.hbar.v2MintFee) * S * 0.8;
    expect(r.metrics.costsUsd).toBeGreaterThan(r.metrics.switches * minGas);
    expect(r.metrics.turnoverUsd).toBeGreaterThan(r.metrics.switches * 1000);
    // the unmanaged position (same start) never re-centres and pays nothing
    expect(by('unmanaged_w5').metrics.switches).toBe(0);
    expect(r.metrics.timeInRangeShare).toBe(1);
  });

  it('refuses the V1 baseline without a pool-160 liquidity lookup', async () => {
    const source = new HistoricalDataSource(hist.db, { now: START });
    await expect(computeBaselines({ source, start: START, end: START + HOUR })).rejects.toThrow(/v1PoolLrawAt/);
    const only = await computeBaselines({ source: new HistoricalDataSource(hist.db, { now: START }), start: START, end: START + HOUR, only: ['hold', 'naive_recenter_w5'] });
    expect(only.map((r) => r.name)).toEqual(['hold', 'naive_recenter_w5']);
  });
});
