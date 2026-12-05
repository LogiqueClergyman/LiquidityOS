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
 *
 * Backfilled caches: the history was later extended backwards (to 2026-06-06) for the earning-mode HOLDOUT
 * (research/12 §10). When the cache overlaps the HOLDOUT, the base replay calendar still starts on
 * 2026-09-05 (`BASE_CALENDAR_START`) so `replayWindows` / `historyBounds` keep returning the original
 * TUNE / TEST windows and never place a window inside the HOLDOUT. `windowsFromBounds` is unchanged.
 *
 * Earning-mode windows (research/12 §10), fixed calendar dates (UTC), named exports:
 *   WARMUP_A  2026-06-06 → 06-13            history for the first holdout decisions
 *   HOLDOUT   2026-06-13 00:00 → 09-05 00:00 untouched until the final frozen runs (a BACKWARD holdout:
 *                                            it precedes the development data in time)
 *   WARMUP_B  2026-09-05 → 09-12
 *   TUNE      2026-09-12 → 11-04            earning grid search (engine only) — = the base TUNE window
 *   VALIDATE  2026-11-04 → 12-04 21:00      check the tuned earning params — = the base TEST window (TEST alias)
 * `assertNotHoldout(t0, t1)` must guard every replay / analysis except the final frozen runs.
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

/**
 * Windows of a history. TEST ends at the last complete hour of data, capped at `opts.testEnd` when given
 * (`replayWindows` caps the base calendar at VALIDATE.end = 2026-12-04 21:00 UTC so base results stay reproducible
 * while the cache keeps growing).
 */
export function windowsFromBounds(firstCandleEnd: number, lastCompleteTs: number, opts: { testEnd?: number } = {}): ReplayWindows {
  const historyStart = Math.ceil(firstCandleEnd / DAY) * DAY;
  const dataEnd = Math.floor(lastCompleteTs / 300) * 300;
  const tuneStart = historyStart + WARMUP_DAYS * DAY;
  const tuneEnd = historyStart + TUNE_LAST_DAY * DAY;
  const testEnd = Math.min(Math.floor(dataEnd / HOUR) * HOUR, opts.testEnd ?? Number.POSITIVE_INFINITY);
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
  const calendarFirst = baseCalendarFirstCandleEnd(first, lastCompleteTs);
  return { firstCandleEnd: first, lastCompleteTs, historyStart: Math.ceil(calendarFirst / DAY) * DAY, dataEnd: Math.floor(lastCompleteTs / 300) * 300 };
}

/**
 * The base replay windows of the cache. On the real calendar (Day 1 = 2026-09-05) TEST is fixed to end at
 * VALIDATE.end (2026-12-04 21:00 UTC) instead of the last complete hour, so base TEST results are reproducible.
 */
export function replayWindows(db: DB): ReplayWindows {
  const b = historyBounds(db);
  const first = baseCalendarFirstCandleEnd(b.firstCandleEnd, b.lastCompleteTs);
  const onBaseCalendar = Math.ceil(first / DAY) * DAY === BASE_CALENDAR_START;
  return windowsFromBounds(first, b.lastCompleteTs, onBaseCalendar ? { testEnd: VALIDATE.end } : {});
}


export function windowByName(w: ReplayWindows, name: string): ReplayWindow {
  if (name === 'tune') return w.tune;
  if (name === 'test' || name === 'validate') return w.test;
  throw new Error(`unknown replay window "${name}" (tune | test)`);
}

// ───────────────────────────── earning-mode calendar (research/12 §10) ─────────────────────────────

export interface NamedWindow extends ReplayWindow {
  /** ISO labels of the bounds (UTC). */
  startIso: string;
  endIso: string;
  use: string;
}

const isoTs = (s: string): number => {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`invalid ISO date ${s}`);
  return t / 1000;
};

function namedWindow(name: string, startIso: string, endIso: string, use: string): NamedWindow {
  return Object.freeze({ name, start: isoTs(startIso), end: isoTs(endIso), startIso, endIso, use });
}

export const WARMUP_A: NamedWindow = namedWindow('warmup_a', '2026-06-06T00:00:00Z', '2026-06-13T00:00:00Z', 'history for the first holdout decisions');
export const HOLDOUT: NamedWindow = namedWindow('holdout', '2026-06-13T00:00:00Z', '2026-09-05T00:00:00Z', 'untouched until the final frozen runs (backward holdout)');
export const WARMUP_B: NamedWindow = namedWindow('warmup_b', '2026-09-05T00:00:00Z', '2026-09-12T00:00:00Z', 'history for the first TUNE decisions');
export const TUNE: NamedWindow = namedWindow('tune', '2026-09-12T00:00:00Z', '2026-11-04T00:00:00Z', 'earning grid search (engine only); = the base TUNE window');
export const VALIDATE: NamedWindow = namedWindow('validate', '2026-11-04T00:00:00Z', '2026-12-04T21:00:00Z', 'check the tuned earning params; = the base TEST window (already seen)');
/** The base harness's TEST window = VALIDATE (alias). */
export const TEST: NamedWindow = VALIDATE;

/** First day of the base replay calendar (Day 1 = 2026-09-05 = WARMUP_B start = HOLDOUT end). */
export const BASE_CALENDAR_START = WARMUP_B.start;

export const EARN_WINDOWS: Readonly<Record<'warmup_a' | 'holdout' | 'warmup_b' | 'tune' | 'validate', NamedWindow>> = Object.freeze({
  warmup_a: WARMUP_A,
  holdout: HOLDOUT,
  warmup_b: WARMUP_B,
  tune: TUNE,
  validate: VALIDATE,
});

/** True if [a0, a1) and [b0, b1) overlap (non-empty intersection). */
export function windowsOverlap(a0: number, a1: number, b0: number, b1: number): boolean {
  return Math.min(a1, b1) > Math.max(a0, b0);
}

export class HoldoutError extends Error {
  constructor(
    readonly t0: number,
    readonly t1: number,
  ) {
    super(`[${iso(t0)}, ${iso(t1)}) overlaps the HOLDOUT window [${HOLDOUT.startIso}, ${HOLDOUT.endIso}); only the final frozen runs may use it (allowHoldout)`);
    this.name = 'HoldoutError';
  }
}

/**
 * Data-discipline guard (research/12 §10): throws HoldoutError when [t0, t1) overlaps the HOLDOUT, unless
 * `allowHoldout` (the final frozen runs only). Touching bounds are fine (t1 = HOLDOUT.start, t0 = HOLDOUT.end).
 */
export function assertNotHoldout(t0: number, t1: number, allowHoldout = false): void {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) throw new Error(`assertNotHoldout: invalid interval [${t0}, ${t1})`);
  if (!allowHoldout && windowsOverlap(t0, t1, HOLDOUT.start, HOLDOUT.end)) throw new HoldoutError(t0, t1);
}

/** Earning-mode window by name ('test' = 'validate'); 'holdout' / 'warmup_a' need allowHoldout. */
export function earnWindowByName(name: string, allowHoldout = false): NamedWindow {
  const key = name === 'test' ? 'validate' : name;
  const w = (EARN_WINDOWS as Record<string, NamedWindow | undefined>)[key];
  if (!w) throw new Error(`unknown earning window "${name}" (${Object.keys(EARN_WINDOWS).join(' | ')} | test)`);
  if (w === HOLDOUT || w === WARMUP_A) assertNotHoldout(HOLDOUT.start, HOLDOUT.end, allowHoldout);
  return w;
}

/**
 * The base calendar's "first candle end": the cache's own, unless the cache overlaps the HOLDOUT (backfilled
 * history) — then the calendar starts at BASE_CALENDAR_START (2026-09-05) as before the backfill.
 */
export function baseCalendarFirstCandleEnd(firstCandleEnd: number, lastCompleteTs: number): number {
  if (firstCandleEnd < BASE_CALENDAR_START && windowsOverlap(firstCandleEnd, lastCompleteTs, HOLDOUT.start, HOLDOUT.end)) return BASE_CALENDAR_START;
  return firstCandleEnd;
}

// ───────────────────────────── data floors ─────────────────────────────

/**
 * Data floors (research/12 §10; `minDataTs` of HistoricalDataSource / HistoricalPortfolioSource): development runs
 * (TUNE / VALIDATE / base TEST) read nothing before 2026-09-05 00:00 UTC — what the base replays saw before the
 * June backfill — and HOLDOUT runs nothing before 2026-06-06 00:00 UTC (WARMUP_A start).
 */
export const DEV_MIN_DATA_TS: number = BASE_CALENDAR_START;
export const HOLDOUT_MIN_DATA_TS: number = WARMUP_A.start;

/**
 * The data floor of a replay window: a HOLDOUT-overlapping window → 2026-06-06, a HOLDOUT-2-overlapping one →
 * 2026-03-01, any other → 2026-09-05.
 */
export function minDataTsFor(w: Pick<ReplayWindow, 'start' | 'end'>): number {
  if (windowsOverlap(w.start, w.end, HOLDOUT.start, HOLDOUT.end)) return HOLDOUT_MIN_DATA_TS;
  if (windowsOverlap(w.start, w.end, HOLDOUT2.start, HOLDOUT2.end)) return HOLDOUT2_MIN_DATA_TS;
  return DEV_MIN_DATA_TS;
}

// ───────────────────────────── agent mode: HOLDOUT-2 (research/17 §7) ─────────────────────────────

/**
 * AGENT-MODE calendar (research/17 §7; additive — nothing above changes):
 *   WARMUP_C   2026-03-01 → 03-08          history for the first HOLDOUT-2 decisions (data floor 2026-03-01)
 *   HOLDOUT2   2026-03-08 00:00 → 06-05 00:00  UNTOUCHED until the final frozen runs, run ONCE per frozen configuration
 *                                          (engine-1.1 policy, base agent, earn-1.0.0, the LLM agent cheap / Claude).
 *                                          Its day-7 grades read up to 06-12, before WARMUP_A / HOLDOUT (06-13).
 * DEV = TUNE + VALIDATE (data floor 2026-09-05); HOLDOUT (-1) was spent on earn-1.0.0.
 * `assertNotHoldout2` guards every development replay / analysis; the CLI needs `--holdout2` (acknowledgement) and
 * refuses a second run of the same configuration on HOLDOUT-2 unless `--force-rerun`.
 */
export const WARMUP_C: NamedWindow = namedWindow('warmup_c', '2026-03-01T00:00:00Z', '2026-03-08T00:00:00Z', 'history for the first HOLDOUT-2 decisions');
export const HOLDOUT2: NamedWindow = namedWindow('holdout2', '2026-03-08T00:00:00Z', '2026-06-05T00:00:00Z', 'untouched until the final frozen agent-mode runs (second backward holdout)');
export const HOLDOUT2_MIN_DATA_TS: number = WARMUP_C.start;

/**
 * One-week windows for the LLM runs (owner decision 2026-12-06: weekly runs instead of 84-day runs).
 * DEV_WEEK lies inside VALIDATE (development: prompt fixes allowed). The two HOLDOUT-2 weeks were PRE-REGISTERED on
 * 2026-12-06 before any look at HOLDOUT-2 agent/engine-1.1 results: both start ≥ 30 days after the data floor so the
 * 30-day policy history is complete. Each frozen configuration runs once per week (same guard as HOLDOUT-2).
 */
export const DEV_WEEK: NamedWindow = namedWindow('dev_week', '2026-11-18T00:00:00Z', '2026-11-25T00:00:00Z', 'one VALIDATE week for LLM development runs');
export const H2_WEEKS: Readonly<Record<'A' | 'B', NamedWindow>> = Object.freeze({
  A: namedWindow('h2_week_a', '2026-04-05T00:00:00Z', '2026-04-12T00:00:00Z', 'HOLDOUT-2 week A (pre-registered 2026-12-06)'),
  B: namedWindow('h2_week_b', '2026-05-10T00:00:00Z', '2026-05-17T00:00:00Z', 'HOLDOUT-2 week B (pre-registered 2026-12-06)'),
});

export const AGENT_WINDOWS: Readonly<Record<'tune' | 'validate' | 'holdout2', NamedWindow>> = Object.freeze({ tune: TUNE, validate: VALIDATE, holdout2: HOLDOUT2 });

export class Holdout2Error extends Error {
  constructor(
    readonly t0: number,
    readonly t1: number,
  ) {
    super(`[${iso(t0)}, ${iso(t1)}) overlaps the HOLDOUT-2 window [${HOLDOUT2.startIso}, ${HOLDOUT2.endIso}); only the final frozen agent-mode runs may use it (allowHoldout2 / --holdout2)`);
    this.name = 'Holdout2Error';
  }
}

/** Data-discipline guard of HOLDOUT-2: throws Holdout2Error when [t0, t1) overlaps it, unless `allowHoldout2`. */
export function assertNotHoldout2(t0: number, t1: number, allowHoldout2 = false): void {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) throw new Error(`assertNotHoldout2: invalid interval [${t0}, ${t1})`);
  if (!allowHoldout2 && windowsOverlap(t0, t1, HOLDOUT2.start, HOLDOUT2.end)) throw new Holdout2Error(t0, t1);
}

/** Agent-mode window by name ('test' = 'validate'); 'holdout2' needs allowHoldout2. */
export function agentWindowByName(name: string, allowHoldout2 = false): NamedWindow {
  const key = name === 'test' ? 'validate' : name;
  const w = (AGENT_WINDOWS as Record<string, NamedWindow | undefined>)[key];
  if (!w) throw new Error(`unknown agent-mode window "${name}" (${Object.keys(AGENT_WINDOWS).join(' | ')} | test)`);
  if (w === HOLDOUT2) assertNotHoldout2(HOLDOUT2.start, HOLDOUT2.end, allowHoldout2);
  return w;
}
