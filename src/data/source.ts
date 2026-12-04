/**
 * Market inputs for the engine through ONE interface (`DataSource`), shared by the live loop and the
 * 90-day replay, so the replay builds `MarketInputs` exactly the way the live loop does.
 *
 * Lookahead rule — `market(t)` uses only information that existed strictly before t:
 *   - 5-min candles with end_ts ≤ t (a candle covers trades in [start_ts, end_ts), all < t; the candle
 *     in progress at t is never used),
 *   - swaps with ts < t,
 *   - hourly pool states with ts < t.
 * `HistoricalDataSource` additionally keeps a replay clock (`now()`): asking for anything after the
 * clock (`market(t > now)`, `swapsBetween(…, t1 > now)`, …) throws `LookaheadError`.
 *
 * Orientation: S = USD per HBAR. Pool 9 / pool 160 candles are HBAR per USDC, so S = 1/close.
 * Swaps carry sqrtPriceX96 of the USDC(6)/WHBAR(8) pool: S = 10^(8−6) / p_raw.
 */
import Database from 'better-sqlite3';
import { MAINNET, SWAP_TOPIC0 } from '../config/constants.ts';
import type { MarketInputs } from '../engine/contract.ts';
import { migrate, type DB } from '../store/db.ts';
import type { Candle, SwapEvent } from '../types.ts';
import { POOL160, POOL9, decodeSwapLog, fetchCandles, loadCandles, loadSwaps } from './history.ts';
import { mirrorFor, rawPriceFromSqrtX96, readChainlinkHbarUsd, readClPool, readCpPool, usdPerHbarFromRaw } from './readers.ts';
import { readTickProfile, type LiquidityProfile, type TickProfile } from './tickProfile.ts';

export const STEP_5M = 300;
export const HOUR = 3600;
export const DAY = 86_400;
export const RETURN_STEPS_5M = 2016; // 7 days of 5-min steps
export const HOURLY_STEPS = 720; // 30 days of 1-hour steps
export const POOL9_FEE_RATE = 0.0015;
export const POOL9_LP_SHARE = 0.75;
export const POOL9_TICK_SPACING = 30;
export const POOL160_FEE_RATE = 0.003;
export const POOL160_LP_SHARE = 5 / 6;
/** L_raw = L_human × 10^((6 + 8) / 2) for USDC(6)/WHBAR(8) pools. */
export const RAW_L_SCALE = 1e7;
const DEC0 = 6; // USDC
const DEC1 = 8; // WHBAR

export interface DataSource {
  /** Current time (unix seconds): the wall clock for live, the replay clock for historical. */
  now(): number;
  /** Engine inputs available at decision time t (nothing at or after t). */
  market(t: number): Promise<MarketInputs>;
  /** Pool-9 swaps with t0 ≤ ts < t1, ordered by (ts, logIndex). */
  swapsBetween(t0: number, t1: number): Promise<SwapEvent[]>;
  /** Pool-9 S (USD per HBAR) just before t: last swap < t, else last candle close ending ≤ t. */
  priceAt(t: number): Promise<number>;
  /**
   * Pool-160 (V1) 5-min volumes (USD, one-sided) for the 5-min slots lying entirely inside [t0, t1]
   * (slot ends from ⌈t0/300⌉·300 + 300 to ⌊t1/300⌋·300), oldest → newest; missing candles = 0.
   */
  v1VolumesBetween(t0: number, t1: number): Promise<number[]>;
}

export class LookaheadError extends Error {
  constructor(what: string, t: number, now: number) {
    super(`lookahead: ${what} requested data up to ${t} but the source clock is ${now}`);
    this.name = 'LookaheadError';
  }
}

// ───────────────────────────── pure helpers (shared by both sources) ─────────────────────────────

/** S (USD per HBAR) from a pool-9 sqrtPriceX96. */
export function sFromSqrtPriceX96(sqrtPriceX96: string | bigint): number {
  return usdPerHbarFromRaw(rawPriceFromSqrtX96(BigInt(sqrtPriceX96)), DEC0, DEC1);
}

/** First index i with xs[i] >= x (xs ascending). */
export function lowerBound(xs: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index i with xs[i] > x (xs ascending). */
export function upperBound(xs: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] as number) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

function validClose(c: Candle): boolean {
  return Number.isFinite(c.close) && c.close > 0;
}

export interface CandleGrid {
  ends: number[]; // slot end timestamps (regular, step apart)
  S: number[]; // S at each slot end (forward-filled; NaN before the first candle)
  volumeUsd: number[]; // sum of volumes of candles ending in (end − step, end]; 0 if none
}

/**
 * Pure: sample sorted candles onto a regular grid of slot ends firstEnd, firstEnd+step, …, lastEnd.
 * S at a slot end is 1/close of the last candle ending at or before it (forward fill over gaps,
 * seeded from any earlier candle). Candles ending after lastEnd are never read.
 */
export function candleGrid(candles: readonly Candle[], firstEnd: number, lastEnd: number, step = STEP_5M): CandleGrid {
  const ends: number[] = [];
  const S: number[] = [];
  const volumeUsd: number[] = [];
  // candles are ordered by startTs with a fixed duration, so endTs is non-decreasing
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((candles[mid] as Candle).endTs <= firstEnd - step) lo = mid + 1;
    else hi = mid;
  }
  let j = lo;
  let last = Number.NaN;
  for (let k = j - 1; k >= 0; k -= 1) {
    const c = candles[k] as Candle;
    if (validClose(c)) {
      last = 1 / c.close;
      break;
    }
  }
  for (let e = firstEnd; e <= lastEnd; e += step) {
    let vol = 0;
    while (j < candles.length && (candles[j] as Candle).endTs <= e) {
      const c = candles[j] as Candle;
      if (validClose(c)) last = 1 / c.close;
      if (Number.isFinite(c.volumeUsd)) vol += c.volumeUsd;
      j += 1;
    }
    ends.push(e);
    S.push(last);
    volumeUsd.push(vol);
  }
  return { ends, S, volumeUsd };
}

/** Log returns of consecutive values: out[k-1] = ln(xs[k] / xs[k-1]). */
export function logReturns(xs: readonly number[]): number[] {
  const out: number[] = [];
  for (let k = 1; k < xs.length; k += 1) out.push(Math.log((xs[k] as number) / (xs[k - 1] as number)));
  return out;
}

export interface SeriesOptions {
  returnSteps?: number; // default 2016 (7 days)
  hourlySteps?: number; // default 720 (30 days)
}

export interface MarketSeries {
  returns5m: number[];
  volumes5mUsd: number[];
  v1Volumes5mUsd: number[];
  hourlyReturns: number[];
  /** End of the last 5-min slot used (⌊t/300⌋·300) and of the last complete hour. */
  lastEnd5m: number;
  lastEndHour: number;
  /** endTs of the newest pool-9 candle used (undefined if none): staleness check for callers. */
  newestCandleEnd?: number;
}

export class StaleDataError extends Error {
  constructor(t: number, newest: number | undefined, maxAgeSec: number) {
    super(`stale market data at ${t}: newest pool-9 candle ends ${newest === undefined ? 'never' : `${Math.round(t - newest)}s`} before t (max ${maxAgeSec}s)`);
    this.name = 'StaleDataError';
  }
}

/** Throw if the newest candle is older than maxAgeSec (the series would be silently forward-filled). */
export function assertFresh(t: number, series: MarketSeries, maxAgeSec: number): void {
  if (series.newestCandleEnd === undefined || t - series.newestCandleEnd > maxAgeSec) throw new StaleDataError(t, series.newestCandleEnd, maxAgeSec);
}

/** Earliest candle end any series for decision time t may need (callers load candles from here − 1 day). */
export function seriesWindowStart(t: number, opts: SeriesOptions = {}): number {
  const N = opts.returnSteps ?? RETURN_STEPS_5M;
  const M = opts.hourlySteps ?? HOURLY_STEPS;
  const E = Math.floor(t / STEP_5M) * STEP_5M;
  const H = Math.floor(t / HOUR) * HOUR;
  return Math.min(E - N * STEP_5M, H - M * HOUR);
}

/**
 * Pure: 5-min returns/volumes (last `returnSteps` slots ending at ⌊t/300⌋·300) and hourly returns
 * (last `hourlySteps` complete hours ending at ⌊t/3600⌋·3600, hourly price = last 5-min close of the
 * hour) for decision time t. Candles ending after t are dropped defensively. Series are shorter
 * than nominal only if history starts inside the window (leading slots without any price are cut).
 * v1Volumes5mUsd is aligned element-by-element with returns5m/volumes5mUsd.
 */
export function buildSeries(t: number, candles9: readonly Candle[], candles160: readonly Candle[], opts: SeriesOptions = {}): MarketSeries {
  const N = opts.returnSteps ?? RETURN_STEPS_5M;
  const M = opts.hourlySteps ?? HOURLY_STEPS;
  const E = Math.floor(t / STEP_5M) * STEP_5M;
  const H = Math.floor(t / HOUR) * HOUR;
  const first = seriesWindowStart(t, opts);
  const c9 = candles9.filter((c) => c.endTs <= t);
  const c160 = candles160.filter((c) => c.endTs <= t);
  const g9 = candleGrid(c9, first, E);
  const g160 = candleGrid(c160, first, E);

  // 5-min window: slots E − N·300 … E (N + 1 prices → N returns)
  const i0 = (E - N * STEP_5M - first) / STEP_5M;
  let S5 = g9.S.slice(i0);
  let vol5 = g9.volumeUsd.slice(i0);
  let v1vol5 = g160.volumeUsd.slice(i0);
  const k0 = S5.findIndex((s) => Number.isFinite(s));
  if (k0 < 0) {
    S5 = [];
    vol5 = [];
    v1vol5 = [];
  } else if (k0 > 0) {
    S5 = S5.slice(k0);
    vol5 = vol5.slice(k0);
    v1vol5 = v1vol5.slice(k0);
  }

  // hourly window: ends H − M·3600 … H
  const SH: number[] = [];
  for (let h = H - M * HOUR; h <= H; h += HOUR) {
    const s = g9.S[(h - first) / STEP_5M];
    if (s !== undefined && (SH.length > 0 || Number.isFinite(s))) SH.push(s);
  }

  return {
    returns5m: logReturns(S5),
    volumes5mUsd: vol5.slice(1),
    v1Volumes5mUsd: v1vol5.slice(1),
    hourlyReturns: logReturns(SH),
    lastEnd5m: E,
    lastEndHour: H,
    ...(c9.length > 0 ? { newestCandleEnd: Math.max(...c9.slice(-3).map((c) => c.endTs)) } : {}),
  };
}

export interface LiquidityObservation {
  tick: number;
  liquidity: number; // raw active liquidity after the swap
}

export interface ProfileOptions {
  tickSpacing?: number; // default 30 (pool 9)
  /** Fewer observations than this → constant profile (default 20). */
  minObs?: number;
  /** Fewer distinct tick buckets than this → constant profile (default 2). */
  minBuckets?: number;
  decimals0?: number;
  decimals1?: number;
}

/**
 * Pure: active-liquidity step function from swap observations (Swap event = post-swap tick and the
 * active liquidity there). Bucket = initialized-tick interval [k·spacing, (k+1)·spacing) containing
 * the tick; Lraw = median observed liquidity in the bucket. The bucket's S range is
 * (S((k+1)·spacing), S(k·spacing)], stored left-closed with left edge S((k+1)·spacing), S ascending
 * (same convention as tickProfile.ts: Lraw[i] applies for S in [S[i], S[i+1])). Buckets the price
 * jumped over are covered by the neighbour below them in S. Sparse → { constantLraw: median }.
 * Returns undefined when there are no observations.
 */
export function profileFromSwapObservations(obs: readonly LiquidityObservation[], opts: ProfileOptions = {}): LiquidityProfile | undefined {
  if (obs.length === 0) return undefined;
  const spacing = opts.tickSpacing ?? POOL9_TICK_SPACING;
  const minObs = opts.minObs ?? 20;
  const minBuckets = opts.minBuckets ?? 2;
  const dec0 = opts.decimals0 ?? DEC0;
  const dec1 = opts.decimals1 ?? DEC1;
  const buckets = new Map<number, number[]>();
  for (const o of obs) {
    if (!Number.isFinite(o.liquidity)) continue;
    const b = Math.floor(o.tick / spacing) * spacing;
    let arr = buckets.get(b);
    if (!arr) buckets.set(b, (arr = []));
    arr.push(o.liquidity);
  }
  const all = obs.map((o) => o.liquidity).filter((x) => Number.isFinite(x));
  if (all.length < minObs || buckets.size < minBuckets) return { constantLraw: median(all) };
  const ticksDesc = [...buckets.keys()].sort((a, b) => b - a); // S ascending
  const S: number[] = [];
  const Lraw: number[] = [];
  for (const b of ticksDesc) {
    S.push(10 ** (dec1 - dec0) / 1.0001 ** (b + spacing));
    Lraw.push(median(buckets.get(b) as number[]));
  }
  return { S, Lraw };
}

/**
 * Approximation: V1 (constant product) TVL = x·S + y = 2·L·√S at the pool's own price, with
 * S = 1/close (pool-160 candle). So L_human ≈ liquidityUsd / (2√S) and L_raw = L_human × 10^7.
 * Error sources: SaucerSwap prices the TVL with its own HBAR/USD (≈ pool price, < 0.5% apart), and
 * the candle is up to 5 minutes old. The live source uses the exact √(reserve0·reserve1) instead.
 */
export function v1PoolLrawFromCandle(c: Candle): number {
  const S = 1 / c.close;
  return (c.liquidityUsd / (2 * Math.sqrt(S))) * RAW_L_SCALE;
}

/** Exact V1 raw liquidity from reserves: L_raw = √(reserve0_raw · reserve1_raw). */
export function v1PoolLrawFromReserves(reserve0: string | bigint, reserve1: string | bigint): number {
  return Math.sqrt(Number(reserve0) * Number(reserve1));
}

/** Latest candle with endTs ≤ t and a valid close, or undefined. */
function lastCandleAtOrBefore(candles: readonly Candle[], t: number): Candle | undefined {
  for (let k = candles.length - 1; k >= 0; k -= 1) {
    const c = candles[k] as Candle;
    if (c.endTs <= t && validClose(c)) return c;
  }
  return undefined;
}

// ───────────────────────────────────── historical source ─────────────────────────────────────

export interface HistoricalOptions extends SeriesOptions {
  /** Initial replay clock (unix s). Default: latest pool-9 candle end in the DB. */
  now?: number;
  /** Swap window for the liquidity profile (default 24h). */
  profileWindowSec?: number;
  /** Below this many swaps in the window → constant liquidity (default 20). */
  minProfileObs?: number;
  tickSpacing?: number;
  feeCalibration?: number;
  /** market(t) throws StaleDataError if the newest pool-9 candle ends earlier than this before t (default 3600). */
  maxCandleAgeSec?: number;
}

interface SwapColumns {
  ts: number[];
  S: number[];
  tick: number[];
  liq: number[];
}

/** In-memory, time-sorted copy of the history (one load; all lookups are binary searches). */
class HistoryIndex {
  readonly c9: Candle[];
  readonly c160: Candle[];
  readonly ends9: number[];
  readonly ends160: number[];
  readonly sw: SwapColumns;
  readonly hourlyTs: number[];
  readonly hourlyLiq: number[];

  constructor(db: DB) {
    const all = Number.MAX_SAFE_INTEGER;
    this.c9 = loadCandles(db, POOL9, 0, all);
    this.c160 = loadCandles(db, POOL160, 0, all);
    this.ends9 = this.c9.map((c) => c.endTs);
    this.ends160 = this.c160.map((c) => c.endTs);
    const sw: SwapColumns = { ts: [], S: [], tick: [], liq: [] };
    const rows = db
      .prepare('SELECT ts, sqrt_price_x96, liquidity, tick FROM swaps WHERE pool = ? ORDER BY ts, log_index')
      .raw(true)
      .iterate(POOL9) as IterableIterator<[number, string, string, number]>;
    for (const [ts, sqrtP, liq, tick] of rows) {
      sw.ts.push(Number(ts));
      sw.S.push(sFromSqrtPriceX96(sqrtP));
      sw.tick.push(Number(tick));
      sw.liq.push(Number(liq));
    }
    this.sw = sw;
    const hs = db.prepare('SELECT ts, liquidity FROM pool_state_hourly WHERE pool = ? ORDER BY ts').all(POOL9) as Array<{ ts: number; liquidity: string }>;
    this.hourlyTs = hs.map((h) => h.ts);
    this.hourlyLiq = hs.map((h) => Number(h.liquidity));
  }

  /** Candles with endTs in (from, t] (for series building). */
  candlesWindow(pool: 'c9' | 'c160', from: number, t: number): Candle[] {
    const cs = pool === 'c9' ? this.c9 : this.c160;
    const ends = pool === 'c9' ? this.ends9 : this.ends160;
    return cs.slice(upperBound(ends, from), upperBound(ends, t));
  }
}

/**
 * Replay data source over the SQLite history cache. Loads the cache into memory on first use
 * (`reload()` picks up rows written later, e.g. by a background fetch).
 */
export class HistoricalDataSource implements DataSource {
  private clock: number;
  private idx?: HistoryIndex;

  constructor(
    private readonly db: DB,
    private readonly opts: HistoricalOptions = {},
  ) {
    if (opts.now !== undefined) this.clock = opts.now;
    else {
      const r = db.prepare(`SELECT MAX(end_ts) AS m FROM candles WHERE pool = ? AND interval = 'FIVEMIN'`).get(POOL9) as { m: number | null };
      this.clock = r.m ?? 0;
    }
  }

  now(): number {
    return this.clock;
  }

  /** Move the replay clock (normally forward, one step at a time). */
  setNow(t: number): void {
    this.clock = t;
  }

  /** Re-read the DB (new rows from a background fetch). */
  reload(): void {
    this.idx = new HistoryIndex(this.db);
  }

  private index(): HistoryIndex {
    if (!this.idx) this.idx = new HistoryIndex(this.db);
    return this.idx;
  }

  private guard(what: string, t: number): void {
    if (t > this.clock + 1e-9) throw new LookaheadError(what, t, this.clock);
  }

  async market(t: number): Promise<MarketInputs> {
    return this.marketSync(t);
  }

  /** Synchronous variant of market(t) (the replay can avoid a microtask per step). */
  marketSync(t: number): MarketInputs {
    this.guard('market', t);
    const ix = this.index();
    const from = seriesWindowStart(t, this.opts) - DAY;
    const series = buildSeries(t, ix.candlesWindow('c9', from, t), ix.candlesWindow('c160', from, t), this.opts);
    assertFresh(t, series, this.opts.maxCandleAgeSec ?? HOUR);
    const c160 = lastCandleAtOrBefore(ix.candlesWindow('c160', t - 7 * DAY, t), t);
    if (!c160) throw new Error(`no pool-160 candle ending at or before ${t}`);
    const out: MarketInputs = {
      ts: t,
      S: this.priceAtSync(t),
      returns5m: series.returns5m,
      volumes5mUsd: series.volumes5mUsd,
      hourlyReturns: series.hourlyReturns,
      liquidityProfile: this.profileAt(t),
      feeRate: POOL9_FEE_RATE,
      lpShare: POOL9_LP_SHARE,
      v1: { volumes5mUsd: series.v1Volumes5mUsd, poolLraw: v1PoolLrawFromCandle(c160), feeRate: POOL160_FEE_RATE, lpShare: POOL160_LP_SHARE },
    };
    if (this.opts.feeCalibration !== undefined) out.feeCalibration = this.opts.feeCalibration;
    return out;
  }

  priceAtSync(t: number): number {
    const ix = this.index();
    const i = lowerBound(ix.sw.ts, t) - 1; // last swap with ts < t
    const cs = ix.candlesWindow('c9', t - 7 * DAY, t);
    const c = lastCandleAtOrBefore(cs, t);
    // Prefer the swap unless the swaps table is missing trades the newer candle saw.
    if (i >= 0 && (!c || (ix.sw.ts[i] as number) >= c.endTs - STEP_5M)) return ix.sw.S[i] as number;
    if (c) return 1 / c.close;
    if (i >= 0) return ix.sw.S[i] as number;
    throw new Error(`no pool-9 price before ${t}`);
  }

  /** Liquidity profile from swaps in [t − window, t); sparse → constant; none → latest known L. */
  profileAt(t: number): LiquidityProfile {
    const ix = this.index();
    const W = this.opts.profileWindowSec ?? DAY;
    const lo = lowerBound(ix.sw.ts, t - W);
    const hi = lowerBound(ix.sw.ts, t);
    const obs: LiquidityObservation[] = [];
    for (let k = lo; k < hi; k += 1) obs.push({ tick: ix.sw.tick[k] as number, liquidity: ix.sw.liq[k] as number });
    const p = profileFromSwapObservations(obs, { tickSpacing: this.opts.tickSpacing ?? POOL9_TICK_SPACING, minObs: this.opts.minProfileObs ?? 20 });
    if (p) return p;
    const last = hi - 1;
    if (last >= 0 && (ix.sw.ts[last] as number) >= t - 7 * DAY) return { constantLraw: ix.sw.liq[last] as number };
    const h = lowerBound(ix.hourlyTs, t) - 1; // hourly state with ts < t
    if (h >= 0) return { constantLraw: ix.hourlyLiq[h] as number };
    throw new Error(`no pool-9 liquidity observation before ${t}`);
  }

  async swapsBetween(t0: number, t1: number): Promise<SwapEvent[]> {
    this.guard('swapsBetween', t1);
    return loadSwaps(this.db, t0, t1);
  }

  async priceAt(t: number): Promise<number> {
    this.guard('priceAt', t);
    return this.priceAtSync(t);
  }

  async v1VolumesBetween(t0: number, t1: number): Promise<number[]> {
    this.guard('v1VolumesBetween', t1);
    return v1VolumesFromCandles(this.index().candlesWindow('c160', t0 - STEP_5M, t1), t0, t1);
  }
}

/** Pure: pool-160 slot volumes for the 5-min slots inside [t0, t1] (see DataSource.v1VolumesBetween). */
export function v1VolumesFromCandles(candles: readonly Candle[], t0: number, t1: number): number[] {
  const firstEnd = Math.ceil(t0 / STEP_5M) * STEP_5M + STEP_5M;
  const lastEnd = Math.floor(t1 / STEP_5M) * STEP_5M;
  if (lastEnd < firstEnd) return [];
  const inside = candles.filter((c) => c.startTs >= t0 && c.endTs <= t1);
  return candleGrid(inside, firstEnd, lastEnd).volumeUsd;
}

// ──────────────────────────────────────── live source ────────────────────────────────────────

export interface LiveOptions extends SeriesOptions {
  /** Tick-profile cache lifetime (default 3600 s). */
  tickProfileTtlSec?: number;
  wordsEachSide?: number; // default 1
  tickConcurrency?: number; // default 8
  /** Minimum seconds between REST candle syncs per pool (default 60). */
  candleSyncMinIntervalSec?: number;
  /** market(t) throws StaleDataError if the newest pool-9 candle ends earlier than this before t (default 900). */
  maxCandleAgeSec?: number;
  feeCalibration?: number;
  log?: (msg: string) => void;
}

export interface LiveDiagnostics {
  ts: number;
  poolTick: number;
  poolLiquidity: number;
  oracleUpdatedAt?: number;
  profileSource: 'tick-bitmap' | 'constant-active-L';
  profile?: Pick<TickProfile, 'initializedTicks' | 'calls' | 'durationMs' | 'SMin' | 'SMax' | 'block' | 'fetchedAt' | 'warnings'>;
  v1Source: 'reserves' | 'candle-tvl';
  v1PoolLrawFromCandle?: number;
  warnings: string[];
}

interface RawLogLike {
  data: string;
  index: number;
  timestamp: string;
  transaction_hash: string;
  block_number: number;
  topics: string[];
}

function memoryDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

/**
 * Live data source: mainnet pool 9 via the mirror node (S, active L, tick profile cached 1h),
 * Chainlink HBAR/USD (testnet aggregator) for oracleS, pool 160 reserves for the V1 liquidity, and
 * 5-min candles from SaucerSwap REST cached in SQLite (the given DB, else a private in-memory DB).
 */
export class LiveDataSource implements DataSource {
  private readonly db: DB;
  private profile?: { at: number; p: TickProfile };
  private profileInflight?: Promise<TickProfile>;
  private readonly lastSync = new Map<string, number>();
  lastDiagnostics?: LiveDiagnostics;

  constructor(
    db?: DB,
    private readonly opts: LiveOptions = {},
  ) {
    this.db = db ?? memoryDb();
  }

  now(): number {
    return Date.now() / 1000;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /** Bring pool candles up to t (incremental: from the newest stored candle, at most ~31 days back). */
  async syncCandles(t: number): Promise<void> {
    const need = Math.floor((seriesWindowStart(t, this.opts) - DAY) / STEP_5M) * STEP_5M;
    const minGap = this.opts.candleSyncMinIntervalSec ?? 60;
    await Promise.all(
      [POOL9, POOL160].map(async (pool) => {
        const prev = this.lastSync.get(pool);
        if (prev !== undefined && t - prev < minGap) return;
        const r = this.db
          .prepare(`SELECT MAX(start_ts) AS m FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ?`)
          .get(pool, need) as { m: number | null };
        const from = r.m ?? need; // re-fetch the newest stored candle: it may have been in progress
        await fetchCandles(this.db, pool as 'v2:9' | 'v1:160', from, Math.ceil(t), (m) => this.log(m));
        this.lastSync.set(pool, t);
      }),
    );
  }

  /** Tick profile, cached for `tickProfileTtlSec`; concurrent callers share one refresh. */
  async tickProfile(): Promise<TickProfile> {
    const ttl = (this.opts.tickProfileTtlSec ?? HOUR) * 1000;
    if (this.profile && Date.now() - this.profile.at < ttl) return this.profile.p;
    if (!this.profileInflight) {
      this.profileInflight = readTickProfile('mainnet', this.opts.wordsEachSide ?? 1, { concurrency: this.opts.tickConcurrency ?? 8 })
        .then((p) => {
          this.profile = { at: Date.now(), p };
          return p;
        })
        .finally(() => {
          this.profileInflight = undefined;
        });
    }
    return this.profileInflight;
  }

  private loadWindow(pool: string, from: number, t: number): Candle[] {
    return loadCandles(this.db, pool, from - STEP_5M, t).filter((c) => c.endTs > from && c.endTs <= t);
  }

  async market(t: number): Promise<MarketInputs> {
    const now = this.now();
    if (t > now + 5) throw new LookaheadError('market', t, now);
    if (t < now - 300) throw new Error(`LiveDataSource.market(t) needs t ≈ now (t=${t}, now=${now}); use HistoricalDataSource for the past`);
    const warnings: string[] = [];
    const [pool, oracle, cp, profile] = await Promise.all([
      readClPool('mainnet'),
      readChainlinkHbarUsd().catch((e: unknown) => {
        warnings.push(`oracle unavailable: ${String(e)}`);
        return undefined;
      }),
      readCpPool('mainnet').catch((e: unknown) => {
        warnings.push(`pool 160 reserves unavailable: ${String(e)}`);
        return undefined;
      }),
      this.tickProfile().catch((e: unknown) => {
        warnings.push(`tick profile unavailable: ${String(e)}`);
        return this.profile?.p; // stale beats nothing
      }),
      this.syncCandles(t).catch((e: unknown) => {
        warnings.push(`candle sync failed, using cached candles: ${String(e)}`);
      }),
    ]);
    const from = seriesWindowStart(t, this.opts) - DAY;
    const c9 = this.loadWindow(POOL9, from, t);
    const c160 = this.loadWindow(POOL160, from, t);
    const series = buildSeries(t, c9, c160, this.opts);
    assertFresh(t, series, this.opts.maxCandleAgeSec ?? 900);
    const lastC160 = lastCandleAtOrBefore(c160, t);
    const candleL = lastC160 ? v1PoolLrawFromCandle(lastC160) : undefined;
    let poolLraw: number;
    if (cp) poolLraw = v1PoolLrawFromReserves(cp.reserve0, cp.reserve1);
    else if (candleL !== undefined) poolLraw = candleL;
    else throw new Error('pool 160 liquidity unavailable (no reserves, no candle)');

    const liquidityProfile: LiquidityProfile = profile ? { S: profile.S, Lraw: profile.Lraw } : { constantLraw: Number(pool.liquidity) };
    const out: MarketInputs = {
      ts: t,
      S: pool.priceUsdPerHbar,
      returns5m: series.returns5m,
      volumes5mUsd: series.volumes5mUsd,
      hourlyReturns: series.hourlyReturns,
      liquidityProfile,
      feeRate: pool.fee / 1e6,
      lpShare: pool.lpShare,
      v1: { volumes5mUsd: series.v1Volumes5mUsd, poolLraw, feeRate: cp?.feeRate ?? POOL160_FEE_RATE, lpShare: cp?.lpShare ?? POOL160_LP_SHARE },
    };
    if (oracle) out.oracleS = oracle.priceUsd;
    if (this.opts.feeCalibration !== undefined) out.feeCalibration = this.opts.feeCalibration;
    this.lastDiagnostics = {
      ts: t,
      poolTick: pool.tick,
      poolLiquidity: Number(pool.liquidity),
      ...(oracle ? { oracleUpdatedAt: oracle.updatedAt } : {}),
      profileSource: profile ? 'tick-bitmap' : 'constant-active-L',
      ...(profile
        ? {
            profile: {
              initializedTicks: profile.initializedTicks,
              calls: profile.calls,
              durationMs: profile.durationMs,
              SMin: profile.SMin,
              SMax: profile.SMax,
              ...(profile.block === undefined ? {} : { block: profile.block }),
              fetchedAt: profile.fetchedAt,
              warnings: profile.warnings,
            },
          }
        : {}),
      v1Source: cp ? 'reserves' : 'candle-tvl',
      ...(candleL === undefined ? {} : { v1PoolLrawFromCandle: candleL }),
      warnings,
    };
    for (const w of warnings) this.log(w);
    return out;
  }

  async swapsBetween(t0: number, t1: number): Promise<SwapEvent[]> {
    const end = Math.min(t1, this.now());
    const mirror = mirrorFor('mainnet');
    const out: SwapEvent[] = [];
    for (let a = t0; a < end; a += DAY) {
      const b = Math.min(a + DAY, end);
      const path = `/contracts/${MAINNET.saucer.v2.pool.id}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=gte:${a.toFixed(9)}&timestamp=lt:${b.toFixed(9)}&order=asc&limit=100`;
      const logs = await mirror.paginate<RawLogLike>(path, 'logs');
      for (const l of logs) if ((l.topics[0] ?? '').toLowerCase() === SWAP_TOPIC0) out.push(decodeSwapLog(l));
    }
    return out.filter((s) => s.ts >= t0 && s.ts < t1).sort((x, y) => x.ts - y.ts || (x.logIndex ?? 0) - (y.logIndex ?? 0));
  }

  async priceAt(t: number): Promise<number> {
    const now = this.now();
    if (t > now + 5) throw new LookaheadError('priceAt', t, now);
    if (t >= now - 30) return (await readClPool('mainnet')).priceUsdPerHbar;
    const path = `/contracts/${MAINNET.saucer.v2.pool.id}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=lt:${t.toFixed(9)}&timestamp=gte:${(t - DAY).toFixed(9)}&order=desc&limit=1`;
    const r = await mirrorFor('mainnet').get<{ logs: RawLogLike[] }>(path);
    const l = r.logs.find((x) => (x.topics[0] ?? '').toLowerCase() === SWAP_TOPIC0);
    if (l) return sFromSqrtPriceX96(decodeSwapLog(l).sqrtPriceX96);
    const c = lastCandleAtOrBefore(this.loadWindow(POOL9, t - 7 * DAY, t), t);
    if (c) return 1 / c.close;
    throw new Error(`no pool-9 price before ${t}`);
  }

  async v1VolumesBetween(t0: number, t1: number): Promise<number[]> {
    const end = Math.min(t1, this.now());
    const a = Math.floor(t0 / STEP_5M) * STEP_5M;
    const have = this.db
      .prepare(`SELECT COUNT(*) AS n FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ? AND end_ts <= ?`)
      .get(POOL160, t0, end) as { n: number };
    const expected = Math.max(0, Math.floor(end / STEP_5M) - Math.ceil(t0 / STEP_5M));
    if (have.n < expected) await fetchCandles(this.db, 'v1:160', a, Math.ceil(end), (m) => this.log(m));
    return v1VolumesFromCandles(this.loadWindow(POOL160, t0 - STEP_5M, end), t0, end);
  }
}
