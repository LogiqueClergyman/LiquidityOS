/**
 * Walk-forward replay windows (PRD §3 "Replay scope", §5 "Calibration", D7), derived from the history
 * cache. Day 1 starts at the first 00:00 UTC covered by pool-9 5-minute candles (2026-09-05).
 *
 *   warm-up  days 1–7       the engine needs 7 days of 5-minute returns; nothing is decided
 *   TUNE     days 8–60      engine-only grid search (start of day 8 → end of day 60)
 *   TEST     day 61 → end   out of sample (the last ≈30.9 days, to the last complete hour of data)
 *
 * All window bounds are hour-aligned; `dataEnd` is the last moment with complete candles AND swaps
 * (grading never reads past it).
 */
import type { DB } from '../store/db.ts';

export const DAY = 86_400;
export const HOUR = 3600;
export const WARMUP_DAYS = 7;
export const TUNE_LAST_DAY = 60;

export interface ReplayWindow {
  name: string;
  start: number;
  end: number;
}

export interface ReplayWindows {
  historyStart: number;
  /** Last complete data moment (min of the newest pool-9 / pool-160 candle end and the newest swap), floored to 5 min. */
  dataEnd: number;
  warmup: ReplayWindow;
  tune: ReplayWindow;
  test: ReplayWindow;
}

export function iso(t: number): string {
  return new Date(t * 1000).toISOString().replace('.000Z', 'Z');
}

/** 1-based replay day of a timestamp. */
export function dayIndex(ts: number, historyStart: number): number {
  return Math.floor((ts - historyStart) / DAY) + 1;
}

export function windowDays(w: ReplayWindow): number {
  return (w.end - w.start) / DAY;
}

export function windowsFromBounds(firstCandleEnd: number, lastCompleteTs: number): ReplayWindows {
  const historyStart = Math.ceil(firstCandleEnd / DAY) * DAY;
  const dataEnd = Math.floor(lastCompleteTs / 300) * 300;
  const tuneStart = historyStart + WARMUP_DAYS * DAY;
  const tuneEnd = historyStart + TUNE_LAST_DAY * DAY;
  const testEnd = Math.floor(dataEnd / HOUR) * HOUR;
  if (!(testEnd > tuneEnd)) throw new Error(`replay windows: history ends ${iso(dataEnd)}, before the end of day ${TUNE_LAST_DAY} (${iso(tuneEnd)})`);
  return {
    historyStart,
    dataEnd,
    warmup: { name: 'warmup', start: historyStart, end: tuneStart },
    tune: { name: 'tune', start: tuneStart, end: tuneEnd },
    test: { name: 'test', start: tuneEnd, end: testEnd },
  };
}

export interface HistoryBounds {
  /** End of the first pool-9 5-minute candle. */
  firstCandleEnd: number;
  /** min(newest pool-9 candle end, newest pool-160 candle end, newest swap). */
  lastCompleteTs: number;
  historyStart: number;
  dataEnd: number;
}

/** Bounds of the history cache (no window split: works on any history length). */
export function historyBounds(db: DB): HistoryBounds {
  const q = (sql: string): number | null => (db.prepare(sql).get() as { v: number | null }).v;
  const first = q(`SELECT MIN(end_ts) AS v FROM candles WHERE pool = 'v2:9' AND interval = 'FIVEMIN'`);
  const last9 = q(`SELECT MAX(end_ts) AS v FROM candles WHERE pool = 'v2:9' AND interval = 'FIVEMIN'`);
  const last160 = q(`SELECT MAX(end_ts) AS v FROM candles WHERE pool = 'v1:160' AND interval = 'FIVEMIN'`);
  const lastSwap = q(`SELECT MAX(ts) AS v FROM swaps WHERE pool = 'v2:9'`);
  if (first === null || last9 === null || last160 === null || lastSwap === null) throw new Error('replay: the history cache has no pool-9/pool-160 candles or pool-9 swaps');
  const lastCompleteTs = Math.min(last9, last160, lastSwap);
  return { firstCandleEnd: first, lastCompleteTs, historyStart: Math.ceil(first / DAY) * DAY, dataEnd: Math.floor(lastCompleteTs / 300) * 300 };
}

export function replayWindows(db: DB): ReplayWindows {
  const b = historyBounds(db);
  return windowsFromBounds(b.firstCandleEnd, b.lastCompleteTs);
}

export function windowByName(w: ReplayWindows, name: string): ReplayWindow {
  if (name === 'tune') return w.tune;
  if (name === 'test') return w.test;
  throw new Error(`unknown replay window "${name}" (tune | test)`);
}
