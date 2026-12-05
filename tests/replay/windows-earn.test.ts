import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate, type DB } from '../../src/store/db.ts';
import {
  BASE_CALENDAR_START,
  DEV_MIN_DATA_TS,
  EARN_WINDOWS,
  HOLDOUT_MIN_DATA_TS,
  minDataTsFor,
  HOLDOUT,
  HoldoutError,
  TEST,
  TUNE,
  VALIDATE,
  WARMUP_A,
  WARMUP_B,
  assertNotHoldout,
  earnWindowByName,
  historyBounds,
  replayWindows,
  windowByName,
  windowDays,
  windowsFromBounds,
} from '../../src/replay/windows.ts';

const DAY = 86_400;
const utc = (s: string) => Date.parse(s) / 1000;

describe('earning-mode windows (research/12 §10)', () => {
  it('fixed calendar with ISO labels', () => {
    expect([WARMUP_A, HOLDOUT, WARMUP_B, TUNE, VALIDATE].map((w) => [w.name, w.startIso, w.endIso])).toEqual([
      ['warmup_a', '2026-06-06T00:00:00Z', '2026-06-13T00:00:00Z'],
      ['holdout', '2026-06-13T00:00:00Z', '2026-09-05T00:00:00Z'],
      ['warmup_b', '2026-09-05T00:00:00Z', '2026-09-12T00:00:00Z'],
      ['tune', '2026-09-12T00:00:00Z', '2026-11-04T00:00:00Z'],
      ['validate', '2026-11-04T00:00:00Z', '2026-12-04T21:00:00Z'],
    ]);
    expect(HOLDOUT.start).toBe(utc('2026-06-13T00:00:00Z'));
    expect(windowDays(HOLDOUT)).toBe(84);
    expect(windowDays(TUNE)).toBe(53);
    expect(windowDays(VALIDATE)).toBeCloseTo(30.875, 12);
    expect(TEST).toBe(VALIDATE);
    expect(EARN_WINDOWS.tune).toBe(TUNE);
    expect(BASE_CALENDAR_START).toBe(HOLDOUT.end);
    expect(Object.isFrozen(TUNE)).toBe(true);
  });

  it('TUNE / VALIDATE equal the base windows of a history starting 2026-09-05', () => {
    const w = windowsFromBounds(utc('2026-09-05T00:00:00Z'), utc('2026-12-04T21:45:00Z'));
    expect([w.tune.start, w.tune.end]).toEqual([TUNE.start, TUNE.end]);
    expect([w.test.start, w.test.end]).toEqual([VALIDATE.start, VALIDATE.end]);
  });

  it('assertNotHoldout throws on any overlap unless allowed', () => {
    for (const [a, b] of [
      [HOLDOUT.start - 1, HOLDOUT.start + 1],
      [HOLDOUT.start + DAY, HOLDOUT.start + 2 * DAY],
      [HOLDOUT.end - 1, HOLDOUT.end + DAY],
      [WARMUP_A.start, WARMUP_B.end],
    ] as const) {
      expect(() => assertNotHoldout(a, b)).toThrow(HoldoutError);
      expect(() => assertNotHoldout(a, b, true)).not.toThrow();
    }
    for (const [a, b] of [
      [WARMUP_A.start, HOLDOUT.start],
      [HOLDOUT.end, TUNE.end],
      [TUNE.start, TUNE.end],
      [VALIDATE.start, VALIDATE.end],
      [HOLDOUT.start, HOLDOUT.start],
    ] as const) {
      expect(() => assertNotHoldout(a, b)).not.toThrow();
    }
    expect(() => assertNotHoldout(TUNE.end, TUNE.start)).toThrow(/invalid interval/);
    expect(() => assertNotHoldout(Number.NaN, TUNE.end)).toThrow(/invalid interval/);
  });

  it('earnWindowByName guards the holdout; test = validate', () => {
    expect(earnWindowByName('tune')).toBe(TUNE);
    expect(earnWindowByName('test')).toBe(VALIDATE);
    expect(earnWindowByName('validate')).toBe(VALIDATE);
    expect(() => earnWindowByName('holdout')).toThrow(HoldoutError);
    expect(earnWindowByName('holdout', true)).toBe(HOLDOUT);
    expect(() => earnWindowByName('nope')).toThrow(/unknown earning window/);
  });
});

function cacheDb(firstStart: number, lastStart: number): DB {
  const db = new Database(':memory:');
  migrate(db);
  const c = db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, 20, 20, 20, 20, 1, 1)`);
  for (const pool of ['v2:9', 'v1:160']) for (const s of [firstStart, lastStart]) c.run(pool, s, s + 300);
  db.prepare(`INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES ('v2:9', ?, 1, '0x1', 0, '1', '-1', '1', '1', 0)`).run(lastStart + 299);
  return db;
}

describe('base replay windows on a backfilled cache', () => {
  it('a cache overlapping the HOLDOUT keeps the base calendar (Day 1 = 2026-09-05)', () => {
    const db = cacheDb(utc('2026-06-06T00:00:00Z') - 300, utc('2026-12-04T21:40:00Z'));
    const b = historyBounds(db);
    expect(b.firstCandleEnd).toBe(utc('2026-06-06T00:00:00Z'));
    expect(b.historyStart).toBe(BASE_CALENDAR_START);
    const w = replayWindows(db);
    expect(w.historyStart).toBe(BASE_CALENDAR_START);
    expect([w.tune.start, w.tune.end]).toEqual([TUNE.start, TUNE.end]);
    expect([w.test.start, w.test.end]).toEqual([VALIDATE.start, VALIDATE.end]);
    expect(windowByName(w, 'validate')).toBe(w.test);
    for (const x of [w.warmup, w.tune, w.test]) expect(() => assertNotHoldout(x.start, x.end)).not.toThrow();
  });

  it('TEST / VALIDATE is fixed at 2026-12-04 21:00 UTC when the cache grows past it (base results reproducible)', () => {
    const grown = cacheDb(utc('2026-06-06T00:00:00Z') - 300, utc('2026-12-09T13:40:00Z'));
    const w = replayWindows(grown);
    expect(w.dataEnd).toBeGreaterThan(VALIDATE.end);
    expect([w.test.start, w.test.end]).toEqual([VALIDATE.start, VALIDATE.end]);
    // windowsFromBounds itself still ends at the last complete hour unless capped
    expect(windowsFromBounds(utc('2026-09-05T00:00:00Z'), utc('2026-12-09T13:40:00Z')).test.end).toBe(utc('2026-12-09T13:00:00Z'));
    expect(windowsFromBounds(utc('2026-09-05T00:00:00Z'), utc('2026-12-09T13:40:00Z'), { testEnd: VALIDATE.end }).test.end).toBe(VALIDATE.end);
  });

  it('data floors: development windows 2026-09-05, HOLDOUT 2026-06-06', () => {
    expect(DEV_MIN_DATA_TS).toBe(utc('2026-09-05T00:00:00Z'));
    expect(HOLDOUT_MIN_DATA_TS).toBe(utc('2026-06-06T00:00:00Z'));
    expect(minDataTsFor(TUNE)).toBe(DEV_MIN_DATA_TS);
    expect(minDataTsFor(VALIDATE)).toBe(DEV_MIN_DATA_TS);
    expect(minDataTsFor(HOLDOUT)).toBe(HOLDOUT_MIN_DATA_TS);
  });

  it('caches not overlapping the HOLDOUT are unchanged', () => {
    const late = cacheDb(utc('2026-09-10T00:00:00Z') - 300, utc('2026-12-04T21:40:00Z'));
    expect(replayWindows(late).historyStart).toBe(utc('2026-09-10T00:00:00Z'));
    const old = cacheDb(utc('2025-01-01T00:00:00Z') - 300, utc('2025-04-01T00:00:00Z'));
    expect(replayWindows(old).tune.start).toBe(utc('2025-01-08T00:00:00Z'));
  });
});
