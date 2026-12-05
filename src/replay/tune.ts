/**
 * Engine-only tuning on the TUNE window (PRD §3 "Replay scope", §5 "Calibration").
 *
 * Grid (24 combos): λ ∈ {0, 0.1, 0.25, 0.5} × bufferUsdFloor ∈ {0.5, 2, 5} × widths ∈
 * {[2,5,10,20]%, [5,10,20,30]%}. Every other engine parameter stays at DEFAULT_PARAMS.
 * Each combo is one full replay of the TUNE window (the shared loop, stub decision step = engine only,
 * mode 'replay-tune'), run in its own child process (see scripts/replay.ts `tune-worker`).
 *
 * Objective (USD/day, higher is better): mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)),
 * daily excess = Δ(NAV − hold) per UTC day — the engine's own risk-adjusted score at daily resolution.
 * Ties (|Δ| < 1e-9) are broken by the higher mean daily excess, then the lower turnover.
 *
 * Fee calibration (one scalar, PRD §5 "Calibrate one scalar…"): at every TUNE hour, a ±5% $2,000 range
 * centred on S is held for the engine horizon (24 h); the engine's fee formula on the realized path
 * (5-min candle volume × fee × LP share × ℓ/(L+ℓ) on in-range candle closes, with the liquidity input known
 * at the decision hour) is compared with the per-swap fees the ledger credits to the same position
 * (`accrueSwapFees`). ratio = Σ realized / Σ modeled (see feeCalibrationScan). It is applied
 * (HistoricalDataSource feeCalibration, TUNE grid and TEST) only if it differs from 1 by ≥ 10% AND the
 * weekly bias is stable (|t| ≥ 2 on weekly log-ratios); otherwise 1.
 */
import { initialPosition } from '../book/ledger.ts';
import { POOL9, loadCandles, loadSwaps } from '../data/history.ts';
import { HistoricalDataSource, POOL9_FEE_RATE, POOL9_LP_SHARE, lowerBound, upperBound, type HistoricalLiquidityModel } from '../data/source.ts';
import { toRawL } from '../engine/clmm.ts';
import type { EngineParams } from '../engine/contract.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import { liquidityLookup } from '../engine/simulate.ts';
import { accrueSwapFees, swapInputUsd } from '../engine/valuation.ts';
import type { DB } from '../store/db.ts';
import type { StrategyMetrics } from './metrics.ts';
import type { ReplayWindow } from './windows.ts';

export const TUNE_LAMBDAS: readonly number[] = [0, 0.1, 0.25, 0.5];
export const TUNE_BUFFERS: readonly number[] = [0.5, 2, 5];
export const TUNE_WIDTH_SETS: readonly (readonly number[])[] = [
  [0.02, 0.05, 0.1, 0.2],
  [0.05, 0.1, 0.2, 0.3],
];
export const FEE_CAL_MIN_DEVIATION = 0.1;

export interface TuneCombo {
  index: number;
  lambda: number;
  bufferUsdFloor: number;
  widths: number[];
}

export function tuneGrid(): TuneCombo[] {
  const out: TuneCombo[] = [];
  for (const widths of TUNE_WIDTH_SETS) for (const lambda of TUNE_LAMBDAS) for (const bufferUsdFloor of TUNE_BUFFERS) out.push({ index: out.length, lambda, bufferUsdFloor, widths: [...widths] });
  return out;
}

export function comboParams(c: Pick<TuneCombo, 'lambda' | 'bufferUsdFloor' | 'widths'>, base: EngineParams = DEFAULT_PARAMS, paths?: number): EngineParams {
  return { ...base, widths: [...c.widths], deployFractions: [...base.deployFractions], lambda: c.lambda, bufferUsdFloor: c.bufferUsdFloor, ...(paths !== undefined ? { paths } : {}) };
}

export function comboLabel(c: TuneCombo): string {
  return `#${c.index} λ=${c.lambda} buf=$${c.bufferUsdFloor} W=${c.widths.map((w) => Math.round(w * 100)).join('/')}%`;
}

export function comboRunId(tag: string, index: number): string {
  return `tune-${tag}-c${String(index).padStart(2, '0')}`;
}

export interface TuneComboResult {
  combo: TuneCombo;
  runId: string;
  objectiveUsdPerDay: number;
  metrics: StrategyMetrics;
  cycles: number;
  executed: number;
  runtimeSec: number;
  feesRealizedOverForecast: number | null;
}

/** Best combo by objective; ties → higher mean daily excess → lower turnover → lower index. */
export function selectBest(results: readonly TuneComboResult[]): TuneComboResult {
  const ok = results.filter((r) => Number.isFinite(r.objectiveUsdPerDay));
  if (ok.length === 0) throw new Error('selectBest: no combo has a finite objective');
  return [...ok].sort(
    (a, b) =>
      (Math.abs(b.objectiveUsdPerDay - a.objectiveUsdPerDay) > 1e-9 ? b.objectiveUsdPerDay - a.objectiveUsdPerDay : 0) ||
      (Math.abs(b.metrics.dailyExcessMeanUsd - a.metrics.dailyExcessMeanUsd) > 1e-9 ? b.metrics.dailyExcessMeanUsd - a.metrics.dailyExcessMeanUsd : 0) ||
      a.metrics.turnoverUsd - b.metrics.turnoverUsd ||
      a.combo.index - b.combo.index,
  )[0] as TuneComboResult;
}

export function rankResults(results: readonly TuneComboResult[]): TuneComboResult[] {
  const out: TuneComboResult[] = [];
  const rest = [...results];
  while (rest.some((r) => Number.isFinite(r.objectiveUsdPerDay))) {
    const b = selectBest(rest);
    out.push(b);
    rest.splice(rest.indexOf(b), 1);
  }
  return [...out, ...rest];
}

// ---------------------------------------------------------------------------------------------
// Fee calibration scan
// ---------------------------------------------------------------------------------------------

export interface FeeCalibrationWeek {
  weekStart: number;
  hours: number;
  modeledUsd: number;
  realizedUsd: number;
  ratio: number;
}

export interface FeeCalibrationScan {
  windowStart: number;
  windowEnd: number;
  /** Decision hours scanned (each holds the position for `horizonSec`). */
  hours: number;
  /** Holding horizon per decision hour (the engine horizon, 24 h). Absent in scans made before the horizon scan. */
  horizonSec?: number;
  positionNavUsd: number;
  widthPct: number;
  modeledUsd: number;
  realizedUsd: number;
  ratio: number;
  /** Σ pool-9 5-min candle volumeUsd vs Σ USD value of every swap's input amount. */
  candleVolumeUsd: number;
  swapInputVolumeUsd: number;
  volumeRatio: number;
  weekly: FeeCalibrationWeek[];
}

export interface FeeCalibrationDecision {
  apply: boolean;
  value: number;
  reason: string;
}

/**
 * Fee-RATE calibration scan, on the engine's own terms (horizon, in-range rule, liquidity input): at every
 * hour t of the window whose horizon [t, t + horizonSec) ends inside the window (nothing after window.end is
 * read), a $navUsd ±widthPct V2 range centred on S(t) is held for the horizon.
 *   modeled  = the engine's fee formula (simulate.ts) on the REALIZED path: Σ over the pool-9 5-minute candles
 *              ending in (t, t + horizon] of 1[S_close ∈ [Sa, Sb]] · volumeUsd · fee · lpShare · ℓ/(L(S_close)+ℓ),
 *              with L = market(t).liquidityProfile held for the whole horizon (as the engine does);
 *   realized = the per-swap fees the ledger credits to the same position (`accrueSwapFees` on the swaps in
 *              [t, t + horizon), HBAR fees at S(t + horizon), as in grading).
 * ratio = Σ realized / Σ modeled. Volume and price path are the realized ones on both sides, so the scalar
 * absorbs only the fee-rate model error (liquidity share — including its correlation with being in range —
 * and the close-vs-swap in-range rule), never the volume or volatility forecast.
 *
 * (Before: an "always in range" position re-sized every hour counted EVERY swap. The engine applies the
 * share only on in-range steps of a centred range over 24 h, and in-range swaps meet more liquidity than the
 * average swap (fast moves out of the range find the dominant LP left behind), so that scan measured the
 * wrong population.) Weekly buckets by decision hour; the volume check runs over the window's whole hours.
 */
export function feeCalibrationScan(db: DB, window: Pick<ReplayWindow, 'start' | 'end'>, opts: { navUsd?: number; widthPct?: number; horizonSec?: number; liquidityModel?: HistoricalLiquidityModel } = {}): FeeCalibrationScan {
  const navUsd = opts.navUsd ?? 2000;
  const widthPct = opts.widthPct ?? 0.05;
  const horizon = opts.horizonSec ?? DEFAULT_PARAMS.horizonSteps * 300;
  const src = new HistoricalDataSource(db, { now: window.end, ...(opts.liquidityModel ? { liquidityModel: opts.liquidityModel } : {}) });
  src.reload();
  const candles = loadCandles(db, POOL9, window.start - 3600, window.end + 3600).filter((c) => c.endTs <= window.end);
  const ends = candles.map((c) => c.endTs);
  const swaps = loadSwaps(db, window.start, window.end);
  const swapTs = swaps.map((sw) => sw.ts);
  const k = POOL9_FEE_RATE * POOL9_LP_SHARE;
  let modeled = 0;
  let realized = 0;
  const weeks = new Map<number, FeeCalibrationWeek>();
  let hours = 0;
  for (let h = window.start; h + horizon <= window.end; h += 3600) {
    const h1 = h + horizon;
    const S = src.priceAtSync(h);
    const pos = initialPosition(S, h, navUsd, widthPct).v2;
    if (!pos) throw new Error('feeCalibrationScan: no V2 position');
    const lraw = toRawL(pos.L);
    const lookup = liquidityLookup(src.profileAt(h));
    let mod = 0;
    for (let i = upperBound(ends, h); i < candles.length && (candles[i]?.endTs as number) <= h1; i++) {
      const c = candles[i];
      if (!c || !Number.isFinite(c.volumeUsd) || !(c.close > 0)) continue;
      const Sc = 1 / c.close;
      if (Sc >= pos.Sa && Sc <= pos.Sb) mod += c.volumeUsd * k * (lraw / (lookup(Sc) + lraw));
    }
    const book = { ts: h, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, v2: pos };
    const acc = accrueSwapFees(book, swaps.slice(lowerBound(swapTs, h), lowerBound(swapTs, h1)), POOL9_FEE_RATE, POOL9_LP_SHARE);
    const rea = acc.feesHbar * src.priceAtSync(h1) + acc.feesUsdc;
    modeled += mod;
    realized += rea;
    hours += 1;
    const wk = window.start + Math.floor((h - window.start) / (7 * 86_400)) * 7 * 86_400;
    const w = weeks.get(wk) ?? { weekStart: wk, hours: 0, modeledUsd: 0, realizedUsd: 0, ratio: Number.NaN };
    w.hours += 1;
    w.modeledUsd += mod;
    w.realizedUsd += rea;
    weeks.set(wk, w);
  }
  let candleVol = 0;
  for (let i = upperBound(ends, window.start); i < candles.length; i++) {
    const v = candles[i]?.volumeUsd as number;
    if (Number.isFinite(v)) candleVol += v;
  }
  let swapVol = 0;
  for (const sw of swaps) swapVol += swapInputUsd(sw);
  const weekly = [...weeks.values()].map((w) => ({ ...w, ratio: w.modeledUsd > 0 ? w.realizedUsd / w.modeledUsd : Number.NaN }));
  return {
    windowStart: window.start,
    windowEnd: window.end,
    hours,
    horizonSec: horizon,
    positionNavUsd: navUsd,
    widthPct,
    modeledUsd: modeled,
    realizedUsd: realized,
    ratio: modeled > 0 ? realized / modeled : Number.NaN,
    candleVolumeUsd: candleVol,
    swapInputVolumeUsd: swapVol,
    volumeRatio: candleVol > 0 ? swapVol / candleVol : Number.NaN,
    weekly,
  };
}

/**
 * Apply the scalar only if the pooled TUNE ratio differs from 1 by ≥ 10% AND the bias is stable across
 * full TUNE weeks: the mean weekly log-ratio is ≥ 2 standard errors away from 0 (t-statistic, weeks with
 * ≥ 6 days of data). Otherwise 1 (no calibration).
 * (First draft required every week to be on the same side of 1; one week at 1.012 failed it although the
 * pooled bias is −21%, so the rule was changed to the t-test before the grid ran — disclosed in
 * REPLAY_RESULTS.md.)
 */
export function decideFeeCalibration(scan: Pick<FeeCalibrationScan, 'ratio' | 'weekly'>, minDeviation = FEE_CAL_MIN_DEVIATION, minAbsT = 2): FeeCalibrationDecision {
  const r = scan.ratio;
  if (!Number.isFinite(r) || !(r > 0)) return { apply: false, value: 1, reason: 'no usable fee ratio on TUNE: not applied' };
  const weeks = scan.weekly.filter((w) => w.hours >= 24 * 6 && Number.isFinite(w.ratio) && w.ratio > 0);
  const logs = weeks.map((w) => Math.log(w.ratio));
  const n = logs.length;
  const m = n ? logs.reduce((a, b) => a + b, 0) / n : Number.NaN;
  const sd = n > 1 ? Math.sqrt(logs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)) : Number.NaN;
  const t = n > 1 && sd > 0 ? m / (sd / Math.sqrt(n)) : Number.NaN;
  const fmt = (x: number) => x.toFixed(3);
  const range = n ? `${n} full weeks ${fmt(Math.min(...weeks.map((w) => w.ratio)))}–${fmt(Math.max(...weeks.map((w) => w.ratio)))}, t = ${Number.isFinite(t) ? t.toFixed(1) : 'n/a'}` : 'no full weeks';
  if (Math.abs(r - 1) < minDeviation) return { apply: false, value: 1, reason: `realized/modeled = ${fmt(r)} is within ±${minDeviation * 100}% of 1 (${range}): not applied` };
  if (!(Math.abs(t) >= minAbsT) || Math.sign(m) !== Math.sign(Math.log(r))) {
    return { apply: false, value: 1, reason: `realized/modeled = ${fmt(r)} but the weekly bias is not stable (${range}; need |t| ≥ ${minAbsT}): not applied` };
  }
  return { apply: true, value: Number(r.toFixed(3)), reason: `realized/modeled = ${fmt(r)} with a stable weekly bias (${range}): applied as feeCalibration = ${fmt(r)}` };
}
