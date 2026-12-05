import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import type { StrategyMetrics } from '../../src/replay/metrics.ts';
import { comboParams, comboRunId, decideFeeCalibration, feeCalibrationScan, rankResults, selectBest, tuneGrid, type TuneComboResult } from '../../src/replay/tune.ts';
import { windowsFromBounds } from '../../src/replay/windows.ts';
import { DAY, HOUR, STEP, memDb, synthHistory } from '../core/synthetic.ts';
import { swapAt } from '../engine/fixtures.ts';
import type { DB } from '../../src/store/db.ts';

const metrics = (over: Partial<StrategyMetrics>): StrategyMetrics =>
  ({
    dailyExcessMeanUsd: 0,
    turnoverUsd: 0,
    ...over,
  }) as StrategyMetrics;

const res = (index: number, objective: number, mean = 0, turnover = 0): TuneComboResult => ({
  combo: tuneGrid()[index] as TuneComboResult['combo'],
  runId: comboRunId('t', index),
  objectiveUsdPerDay: objective,
  metrics: metrics({ dailyExcessMeanUsd: mean, turnoverUsd: turnover }),
  cycles: 1,
  executed: 0,
  runtimeSec: 1,
  feesRealizedOverForecast: null,
});

describe('tune grid', () => {
  it('24 distinct combos: λ × buffer floor × width set; other params at the defaults', () => {
    const g = tuneGrid();
    expect(g).toHaveLength(24);
    expect(new Set(g.map((c) => `${c.lambda}|${c.bufferUsdFloor}|${c.widths.join(',')}`)).size).toBe(24);
    expect(g.map((c) => c.index)).toEqual(Array.from({ length: 24 }, (_, i) => i));
    const p = comboParams({ lambda: 0.25, bufferUsdFloor: 2, widths: [0.05, 0.1, 0.2, 0.3] }, DEFAULT_PARAMS, 500);
    expect(p.lambda).toBe(0.25);
    expect(p.bufferUsdFloor).toBe(2);
    expect(p.widths).toEqual([0.05, 0.1, 0.2, 0.3]);
    expect(p.paths).toBe(500);
    expect(p.horizonSteps).toBe(DEFAULT_PARAMS.horizonSteps);
    expect(p.deployFractions).toEqual(DEFAULT_PARAMS.deployFractions);
    expect(comboParams(g[0] as TuneComboResult['combo']).paths).toBe(DEFAULT_PARAMS.paths);
    expect(comboRunId('main', 3)).toBe('tune-main-c03');
  });

  it('selects the highest objective; ties → higher mean daily excess → lower turnover → lower index', () => {
    expect(selectBest([res(0, -1), res(1, 0.5), res(2, 0.2)]).combo.index).toBe(1);
    expect(selectBest([res(0, 0.5, 0.1), res(1, 0.5, 0.3), res(2, 0.5 + 1e-12, 0.2)]).combo.index).toBe(1);
    expect(selectBest([res(0, 0.5, 0.1, 900), res(1, 0.5, 0.1, 100)]).combo.index).toBe(1);
    expect(selectBest([res(3, Number.NaN), res(4, -2)]).combo.index).toBe(4);
    expect(() => selectBest([res(0, Number.NaN)])).toThrow();
    expect(rankResults([res(0, 1), res(1, 3), res(2, Number.NaN), res(3, 2)]).map((r) => r.combo.index)).toEqual([1, 3, 0, 2]);
  });
});

describe('fee calibration', () => {
  const week = (ratio: number, hours = 168) => ({ weekStart: 0, hours, modeledUsd: 1, realizedUsd: ratio, ratio });

  it('applies a large, stable bias; rejects a small or unstable one', () => {
    const stable = decideFeeCalibration({ ratio: 0.794, weekly: [week(1.01), week(0.76), week(0.82), week(0.73), week(0.73), week(0.83), week(0.71), week(0.99, 96)] });
    expect(stable.apply).toBe(true);
    expect(stable.value).toBe(0.794);
    const small = decideFeeCalibration({ ratio: 0.95, weekly: [week(0.94), week(0.96), week(0.95)] });
    expect(small.apply).toBe(false);
    expect(small.value).toBe(1);
    const noisy = decideFeeCalibration({ ratio: 0.8, weekly: [week(0.5), week(1.4), week(0.6), week(1.3)] });
    expect(noisy.apply).toBe(false);
    expect(noisy.reason).toMatch(/not stable/);
    expect(decideFeeCalibration({ ratio: Number.NaN, weekly: [] }).apply).toBe(false);
  });

  it('scans a centred ±5% range held for the 24 h engine horizon at every hour (synthetic history)', () => {
    const H0 = 1_790_006_400;
    const h = synthHistory({ startTs: H0, days: 3, sigma5m: 0.0015, volumeUsd: 8000 });
    const scan = feeCalibrationScan(h.db, { start: H0 + DAY, end: H0 + 3 * DAY });
    expect(scan.horizonSec).toBe(DAY);
    expect(scan.hours).toBe(25); // decision hours t with t + 24 h ≤ end: nothing after the window is read
    expect(scan.modeledUsd).toBeGreaterThan(0);
    expect(scan.realizedUsd).toBeGreaterThan(0);
    expect(scan.ratio).toBeCloseTo(scan.realizedUsd / scan.modeledUsd, 12);
    // the synthetic swaps carry ≈ the candle volume (random split): same order of magnitude
    expect(scan.volumeRatio).toBeGreaterThan(0.5);
    expect(scan.volumeRatio).toBeLessThan(2);
    expect(scan.weekly).toHaveLength(1);
    expect(feeCalibrationScan(h.db, { start: H0 + DAY, end: H0 + DAY + 12 * HOUR }).hours).toBe(0);
  });

  it('counts only what the engine counts: swaps outside the centred range (thin liquidity) do not enter either side', () => {
    // Regression for the old "always in range, re-sized hourly" scan: it credited every swap, so a fast move
    // out of a ±5% range — where the dominant LP is left behind and the active L is 4× lower — inflated the
    // realized share relative to what the engine models for the range (ratio here would be ≫ 1).
    const H0 = 1_790_006_400;
    const S0 = 0.047;
    const db: DB = memDb();
    const insC = db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insS = db.prepare(`INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES ('v2:9', ?, ?, ?, 0, ?, ?, ?, ?, ?)`);
    const excursion = (start: number) => start >= H0 + 2 * DAY + 4 * HOUR && start < H0 + 2 * DAY + 6 * HOUR;
    db.transaction(() => {
      let k = 0;
      for (let start = H0; start < H0 + 3 * DAY; start += STEP, k++) {
        const out = excursion(start);
        const S = out ? 1.2 * S0 : S0;
        const usd = out ? 5000 : 1000;
        // USDC in only: WHBAR fees would be valued at S(t + 24 h), which is 1.2·S0 for horizons ending inside the excursion
        const sw = swapAt(S, out && k % 2 ? -usd : usd, out ? 1e14 : 4e14, start + 150);
        insC.run('v2:9', start, start + STEP, 1 / S, 1 / S, 1 / S, 1 / S, usd, 2.75e6);
        insC.run('v1:160', start, start + STEP, 1 / S, 1 / S, 1 / S, 1 / S, 10, 400_000);
        insS.run(sw.ts, k + 1, `0x${(k + 1).toString(16)}`, sw.amount0, sw.amount1, sw.sqrtPriceX96, sw.liquidity, sw.tick);
      }
    })();
    const scan = feeCalibrationScan(db, { start: H0 + DAY, end: H0 + 3 * DAY });
    expect(scan.hours).toBe(25);
    expect(scan.ratio).toBeCloseTo(1, 3);
    expect(scan.volumeRatio).toBeCloseTo(1, 3);
  });
});

describe('windows', () => {
  it('warm-up days 1–7, TUNE days 8–60, TEST day 61 → last complete hour', () => {
    const first = Date.UTC(2026, 8, 5) / 1000; // first candle ends 2026-09-05T00:00Z
    const last = Date.UTC(2026, 11, 4, 21, 45) / 1000;
    const w = windowsFromBounds(first, last);
    expect(new Date(w.historyStart * 1000).toISOString()).toBe('2026-09-05T00:00:00.000Z');
    expect(new Date(w.tune.start * 1000).toISOString()).toBe('2026-09-12T00:00:00.000Z');
    expect(new Date(w.tune.end * 1000).toISOString()).toBe('2026-11-04T00:00:00.000Z');
    expect(w.test.start).toBe(w.tune.end);
    expect(new Date(w.test.end * 1000).toISOString()).toBe('2026-12-04T21:00:00.000Z');
    expect(w.dataEnd).toBe(last);
    expect(() => windowsFromBounds(first, first + 30 * DAY)).toThrow(/before the end of day 60/);
  });
});
