/**
 * Earning-mode data sources (`PortfolioDataSource`, src/earn/contract.ts): the base HBAR/USDC inputs (pool 9 + V1
 * pool 160, exactly as the base engine gets them) plus the SAUCE family (V2 pool 2, V1 pair 156), the incentive
 * streams (LARI on pools 9/2, MasterChef farms on pairs 160/156) and the native staking rate.
 *
 *   HistoricalPortfolioSource — replays over the SQLite cache. ONE clock: setNow() moves this source and its
 *     HistoricalDataSource `base` together; anything after the clock throws LookaheadError.
 *   LivePortfolioSource       — the worker: wraps LiveDataSource and keeps pool 2 / pair 156 / incentives / V1
 *     snapshots fresh on demand (rate-limited syncs into the given DB). The only class here with network access.
 *
 * Lookahead rule (same as src/data/source.ts): portfolioMarket(t) uses candles with end_ts ≤ t, swaps with ts < t,
 * stored pool states / V1 snapshots with ts ≤ t (read at the block at or before ts), and incentive rows in force at t
 * (LARI epoch rows are published at epoch start, so their epoch end is reported; a farm segment's end is a FUTURE
 * change time and is never reported). realizedBetween(t0, t1) uses data in [t0, t1) only.
 *
 * Orientation: S = USD per HBAR (pool 9), R = HBAR per SAUCE (pool 2: token0 SAUCE, token1 WHBAR, quote token1,
 * R = candle close = p_raw·10^(6−8)); pools.ts `sFromCandleClose` / `sFromSqrtPriceX96For` conventions.
 *
 * Price at t (R): the last pool-2 swap before t, unless a pool-2 candle that STARTED after that swap and traded
 * (volume > 0) ended at or before t — then the swaps table is behind and that candle's close is used; without swaps,
 * the last candle ending ≤ t. Grid prices (rReturns5m, rHourlyReturns) come from candles exactly like the base S grid
 * (forward-filled over empty slots), on exactly the base's 5-minute slots.
 */
import { PAIR_V1_ABI, POOL_V2_ABI } from '../abi/index.ts';
import type { MarketInputs } from '../engine/contract.ts';
import { fetchCandles, fetchPoolStateV2, fetchSwapsForPool, fetchV1Snapshots, loadCandles, loadSwapsForPool, loadV1Snapshots } from '../data/history.ts';
import { EPOCH_SEC, epochAt, epochStart, incentiveRateAt, snapshotLiveLari, snapshotV1Farms, type IncentiveProgram, type IncentiveQuality } from '../data/incentives.ts';
import { politeMainnetMirror } from '../data/polite.ts';
import { candleGridFor } from '../data/poolGrid.ts';
import { MASTERCHEF, TOKENS, getPool, lScale, longZeroEvm, sFromCandleClose, sFromPRaw, sFromSqrtPriceX96For, v1PoolLrawFromCandleFor, type PoolMeta } from '../data/pools.ts';
import {
  DAY,
  HOUR,
  HOURLY_STEPS,
  HistoricalDataSource,
  LiveDataSource,
  LookaheadError,
  STEP_5M,
  StaleDataError,
  logReturns,
  lowerBound,
  seriesWindowStart,
  upperBound,
  v1PoolLrawFromReserves,
  v1VolumesFromCandles,
  type HistoricalOptions,
  type LiveDiagnostics,
  type LiveOptions,
  type SeriesOptions,
} from '../data/source.ts';
import { liquidityAt } from '../data/tickProfile.ts';
import { ContractReader } from '../lib/mirror.ts';
import type { DB } from '../store/db.ts';
import type { Candle } from '../types.ts';
import type { Asset, IncentiveStream, PoolKey, PortfolioDataSource, PortfolioMarket, RealizedPortfolioMarket, V1PoolKey, V1PoolMarket, V2PoolKey, V2PoolMarket } from './contract.ts';
import { V2LiquidityIndex, loadPoolStateColumns, loadV2SwapColumns, type V2LiquidityOptions, type V2ProfileSource } from './liquidity.ts';
import { HistoricalStakingApr, LiveStakingApr, loadStakingHistory, type LiveStakingOptions, type StakingApr, type StakingHistory } from './staking.ts';

const P9: V2PoolKey = 'v2:9';
const P2: V2PoolKey = 'v2:2';
const P160: V1PoolKey = 'v1:160';
const P156: V1PoolKey = 'v1:156';
const ALL_POOLS: readonly PoolKey[] = [P9, P160, P2, P156];

/** Default pool-2 liquidity model: moneyness when ≥ 24 reference hours had swaps, else the fallbacks of liquidity.ts. */
export const DEFAULT_P2_LIQUIDITY: Readonly<V2LiquidityOptions> = Object.freeze({ model: 'moneyness', minRefTimes: 24 });

// ───────────────────────────── errors ─────────────────────────────

/** StaleDataError for a pool other than pool 9 (instanceof StaleDataError). */
export class PoolStaleDataError extends StaleDataError {
  constructor(
    readonly pool: string,
    t: number,
    newest: number | undefined,
    maxAgeSec: number,
  ) {
    super(t, newest, maxAgeSec);
    this.message = `stale market data at ${t}: newest ${pool} observation ${newest === undefined ? 'never' : `${Math.round(t - newest)}s before t`} (max ${maxAgeSec}s)`;
    this.name = 'StaleDataError';
  }
}

// ───────────────────────────── pool data view (shared by both sources) ─────────────────────────────

interface CandleSeries {
  c: Candle[];
  ends: number[];
}

interface V1SnapColumns {
  ts: number[];
  Lraw: number[];
  lpSupply: number[]; // NaN when unknown
  staked: number[]; // NaN when unknown (no farm)
}

/** In-memory data of the SAUCE family + V1 snapshots (whole history for replays, a recent window for live). */
interface PoolDataView {
  c2: CandleSeries;
  c156: CandleSeries;
  liq2: V2LiquidityIndex;
  v1: Record<V1PoolKey, V1SnapColumns>;
}

function candleSeries(db: DB, pool: string, from = 0, to = Number.MAX_SAFE_INTEGER): CandleSeries {
  const c = loadCandles(db, pool, from, to);
  return { c, ends: c.map((x) => x.endTs) };
}

function loadV1Columns(db: DB, pool: V1PoolKey, from = 0, to = Number.MAX_SAFE_INTEGER): V1SnapColumns {
  const out: V1SnapColumns = { ts: [], Lraw: [], lpSupply: [], staked: [] };
  for (const s of loadV1Snapshots(db, pool, from, to)) {
    out.ts.push(s.ts);
    out.Lraw.push(v1PoolLrawFromReserves(s.reserve0, s.reserve1));
    out.lpSupply.push(s.lpSupply === null ? Number.NaN : Number(s.lpSupply));
    out.staked.push(s.farmStaked === null ? Number.NaN : Number(s.farmStaked));
  }
  return out;
}

function loadView(db: DB, liq: V2LiquidityOptions, win?: { from: number; to: number; swapFrom: number }): PoolDataView {
  const from = win?.from ?? 0;
  const to = win?.to ?? Number.MAX_SAFE_INTEGER;
  return {
    c2: candleSeries(db, P2, from, to),
    c156: candleSeries(db, P156, from, to),
    liq2: new V2LiquidityIndex(getPool(P2), loadV2SwapColumns(db, P2, win?.swapFrom ?? 0, to), loadPoolStateColumns(db, P2, from, to), liq),
    v1: { [P160]: loadV1Columns(db, P160, from, to), [P156]: loadV1Columns(db, P156, from, to) } as Record<V1PoolKey, V1SnapColumns>,
  };
}

/** Candles with endTs in (from, t]. */
function candlesWindow(s: CandleSeries, from: number, t: number): Candle[] {
  return s.c.slice(upperBound(s.ends, from), upperBound(s.ends, t));
}

const validClose = (c: Candle) => Number.isFinite(c.close) && c.close > 0;

function lastValidCandle(s: CandleSeries, t: number, minEnd = Number.NEGATIVE_INFINITY): Candle | undefined {
  for (let k = upperBound(s.ends, t) - 1; k >= 0; k -= 1) {
    const c = s.c[k] as Candle;
    if (c.endTs <= minEnd) return undefined;
    if (validClose(c)) return c;
  }
  return undefined;
}

export interface PriceObservation {
  P: number;
  obsTs: number;
  source: 'swap' | 'candle' | 'slot0';
}

/** Pool-2 price just before t (see the module doc for the rule). undefined when nothing is known. */
function poolPriceAt(meta: PoolMeta, liq: V2LiquidityIndex, cs: CandleSeries, t: number): PriceObservation | undefined {
  const i = liq.lastSwapBefore(t);
  const hiC = upperBound(cs.ends, t);
  if (i >= 0) {
    const swTs = liq.swaps.ts[i] as number;
    for (let k = hiC - 1; k >= 0; k -= 1) {
      const c = cs.c[k] as Candle;
      if (c.startTs <= swTs) break;
      if (c.volumeUsd > 0 && validClose(c)) return { P: sFromCandleClose(meta, c.close), obsTs: c.endTs, source: 'candle' };
    }
    return { P: liq.swaps.S[i] as number, obsTs: swTs, source: 'swap' };
  }
  const c = lastValidCandle(cs, t);
  return c ? { P: sFromCandleClose(meta, c.close), obsTs: c.endTs, source: 'candle' } : undefined;
}

/** Newest pool-2 observation (swap < t or candle ending ≤ t), for the staleness rule. */
function newestP2Obs(view: PoolDataView, t: number): number | undefined {
  const i = view.liq2.lastSwapBefore(t);
  const k = upperBound(view.c2.ends, t) - 1;
  const a = i >= 0 ? (view.liq2.swaps.ts[i] as number) : undefined;
  const b = k >= 0 ? (view.c2.ends[k] as number) : undefined;
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

interface V1At {
  Lraw?: number;
  lpSupplyRaw?: number;
  stakedLpRaw?: number;
  snapTs?: number;
  source: 'snapshot' | 'candle-tvl' | 'stale-snapshot' | 'none';
}

/** V1 pool state at t: the latest snapshot ≤ t if not older than maxAge, else the candle TVL approximation. */
function v1At(view: PoolDataView, pool: V1PoolKey, t: number, maxAgeSec: number, quoteUsd: number): V1At {
  const s = view.v1[pool];
  const i = upperBound(s.ts, t) - 1;
  const snap = i >= 0 ? { ts: s.ts[i] as number, L: s.Lraw[i] as number, lp: s.lpSupply[i] as number, st: s.staked[i] as number } : undefined;
  const lpFields = snap ? { ...(Number.isFinite(snap.lp) ? { lpSupplyRaw: snap.lp } : {}), ...(Number.isFinite(snap.st) ? { stakedLpRaw: snap.st } : {}), snapTs: snap.ts } : {};
  if (snap && t - snap.ts <= maxAgeSec) return { Lraw: snap.L, ...lpFields, source: 'snapshot' };
  const cs = pool === P156 ? view.c156 : undefined;
  const c = cs ? lastValidCandle(cs, t, t - DAY) : undefined;
  if (c && quoteUsd > 0 && c.liquidityUsd > 0) return { Lraw: v1PoolLrawFromCandleFor(getPool(pool), c, quoteUsd), ...lpFields, source: 'candle-tvl' };
  if (snap) return { Lraw: snap.L, ...lpFields, source: 'stale-snapshot' };
  return { source: 'none' };
}

// ───────────────────────────── incentives ─────────────────────────────

export function assetOfToken(token: string): Asset | undefined {
  if (token === 'HBAR' || token === TOKENS.WHBAR?.id) return 'HBAR';
  if (token === TOKENS.SAUCE?.id) return 'SAUCE';
  if (token === TOKENS.USDC?.id) return 'USDC';
  return undefined;
}

/**
 * Whole-pool incentive streams in force at t. LARI streams carry their epoch and epoch end; farm streams carry
 * neither (a segment's end is a future change). When no stored row covers t, the latest rows that ended at or
 * before t within carrySec are carried forward with quality 'assumed' (the store lags a new epoch / farm sync).
 */
export function incentiveStreamsAt(db: DB, pool: PoolKey, t: number, program: IncentiveProgram, carrySec: number, notes?: string[], minDataTs?: number): IncentiveStream[] {
  let rows = incentiveRateAt(db, pool, t, program);
  let assumedFrom: number | undefined;
  if (rows.length === 0 && carrySec > 0) {
    // a row that ended at or before the data floor lies entirely before it: never carried forward
    const lo = Math.max(t - carrySec, minDataTs ?? Number.NEGATIVE_INFINITY);
    const r = db.prepare('SELECT MAX(end_ts) AS m FROM incentives WHERE pool = ? AND program = ? AND end_ts <= ? AND end_ts > ?').get(pool, program, t, lo) as { m: number | null };
    if (r.m !== null) {
      rows = incentiveRateAt(db, pool, r.m - 1, program);
      assumedFrom = r.m;
    }
  }
  const out: IncentiveStream[] = [];
  for (const r of rows) {
    const asset = assetOfToken(r.token);
    if (!asset) {
      notes?.push(`${pool} ${program}: reward token ${r.token} is not a portfolio asset (ignored)`);
      continue;
    }
    const quality: IncentiveQuality = assumedFrom !== undefined ? 'assumed' : r.quality;
    const s: IncentiveStream = { program, asset, ratePerSec: r.ratePerSec, quality };
    if (program === 'lari') {
      if (assumedFrom !== undefined) {
        s.epoch = epochAt(t);
        s.endTs = epochStart(epochAt(t) + 1);
      } else {
        s.epoch = r.epoch ?? epochAt(t);
        s.endTs = r.endTs;
      }
    }
    out.push(s);
  }
  if (assumedFrom !== undefined) notes?.push(`${pool} ${program}: no stored rate covers t; carried forward the rates that ended ${Math.round((t - assumedFrom) / 60)} min before t (quality 'assumed')`);
  else if (out.length === 0) notes?.push(`${pool} ${program}: no stored incentive covers t (no stream)`);
  return out;
}

/**
 * Pool LARI per epoch (SAUCE and HBAR per day) for the last `n` epochs that started at or before t, oldest → newest.
 * With a data floor, epochs that ended at or before it (entirely older data) are left out.
 */
export function lariHistoryAt(db: DB, pool: PoolKey, t: number, n: number, minDataTs?: number): Array<{ epoch: number; saucePerDay: number; hbarPerDay: number }> {
  const rows = db
    .prepare(`SELECT epoch, token, rate_per_sec FROM incentives WHERE pool = ? AND program = 'lari' AND epoch IS NOT NULL AND start_ts <= ? AND end_ts > ? ORDER BY start_ts DESC`)
    .all(pool, t, minDataTs ?? Number.MIN_SAFE_INTEGER) as Array<{ epoch: number; token: string; rate_per_sec: number }>;
  const by = new Map<number, { epoch: number; saucePerDay: number; hbarPerDay: number }>();
  for (const r of rows) {
    if (!by.has(r.epoch)) {
      if (by.size >= n) break;
      by.set(r.epoch, { epoch: r.epoch, saucePerDay: 0, hbarPerDay: 0 });
    }
    const e = by.get(r.epoch)!;
    const a = assetOfToken(r.token);
    if (a === 'SAUCE') e.saucePerDay += r.rate_per_sec * DAY;
    else if (a === 'HBAR') e.hbarPerDay += r.rate_per_sec * DAY;
  }
  return [...by.values()].sort((a, b) => a.epoch - b.epoch);
}

/** Incentive streams overlapping [t0, t1) with validity clipped to it, ordered by start. */
export function incentivesBetween(db: DB, pool: PoolKey, t0: number, t1: number): Array<IncentiveStream & { startTs: number; endTs: number }> {
  const rows = db
    .prepare('SELECT program, token, rate_per_sec, epoch, start_ts, end_ts, quality FROM incentives WHERE pool = ? AND start_ts < ? AND end_ts > ? ORDER BY start_ts, program, token')
    .all(pool, t1, t0) as Array<{ program: IncentiveProgram; token: string; rate_per_sec: number; epoch: number | null; start_ts: number; end_ts: number; quality: IncentiveQuality }>;
  const out: Array<IncentiveStream & { startTs: number; endTs: number }> = [];
  for (const r of rows) {
    const asset = assetOfToken(r.token);
    if (!asset) continue;
    const s: IncentiveStream & { startTs: number; endTs: number } = {
      program: r.program,
      asset,
      ratePerSec: r.rate_per_sec,
      quality: r.quality,
      startTs: Math.max(r.start_ts, t0),
      endTs: Math.min(r.end_ts, t1),
    };
    if (r.epoch !== null) s.epoch = r.epoch;
    out.push(s);
  }
  return out;
}

// ───────────────────────────── market builder ─────────────────────────────

export interface PortfolioSourceOptions {
  /** Pool-2 staleness: portfolioMarket(t) throws StaleDataError if the newest pool-2 swap/candle is older (default 6 h). */
  maxP2AgeSec?: number;
  /** Pool-2 liquidity model (default DEFAULT_P2_LIQUIDITY). */
  p2Liquidity?: V2LiquidityOptions;
  /** A V1 snapshot older than this is replaced by the candle-TVL approximation of the pool L (default 3 days). */
  v1SnapshotMaxAgeSec?: number;
  /** LARI rows carried forward this long past their end when nothing newer is stored (default one epoch). */
  lariCarryForwardSec?: number;
  /** Farm rows carried forward this long past the last stored segment end (default 2 days). */
  farmCarryForwardSec?: number;
  /** Epochs of pool-2 LARI history in the context (default 4). */
  lariHistoryEpochs?: number;
  /**
   * Historical source only — data floor (unix s; default undefined = the whole cache): candles starting, swaps, pool
   * states and V1 snapshots before it are never read (the base series of pool 9 / V1 160 too, via HistoricalOptions),
   * LARI rows that ended at or before it are neither carried forward nor listed in the LARI history, and staking
   * periods starting before it are ignored. Same result as a cache that begins at the floor.
   */
  minDataTs?: number;
}

export interface PortfolioDiagnostics {
  ts: number;
  R: PriceObservation;
  p2Profile: { source: V2ProfileSource; lrawAtR: number; swapsInWindow: number; refTimesWithData?: number; obsTs?: number; binL?: number[] };
  p2Newest?: number;
  v1: Record<V1PoolKey, { source: V1At['source'] | 'live-read'; snapTs?: number }>;
  rLeadingFilled: number;
  staking: StakingApr;
  notes: string[];
}

interface BuildArgs {
  db: DB;
  view: PoolDataView;
  base: MarketInputs;
  t: number;
  R: PriceObservation;
  staking: StakingApr;
  series: SeriesOptions;
  opts: PortfolioSourceOptions;
  /** Live overrides (exact reads at t ≈ now). */
  v156Live?: { Lraw: number; lpSupplyRaw: number; stakedLpRaw: number; P: number };
  v160Live?: { lpSupplyRaw: number; stakedLpRaw: number };
}

/** Pool-2 prices and pair-156 volumes on exactly the base 5-minute slots, plus hourly R returns. */
function sauceFamilySeries(view: PoolDataView, t: number, n: number, series: SeriesOptions): { rReturns5m: number[]; p2Vol: number[]; v156Vol: number[]; rHourly: number[]; leadingFilled: number } {
  const E = Math.floor(t / STEP_5M) * STEP_5M;
  const H = Math.floor(t / HOUR) * HOUR;
  const M = series.hourlySteps ?? HOURLY_STEPS;
  const first = seriesWindowStart(t, series);
  const p2 = getPool(P2);
  const g = candleGridFor(p2, candlesWindow(view.c2, first - DAY, t), first, E);
  const i0 = (E - n * STEP_5M - first) / STEP_5M; // index of slot e_0 = E − n·300 (≥ 0: n ≤ returnSteps)
  const R5 = n > 0 ? g.P.slice(i0) : [];
  let leadingFilled = 0;
  const k0 = R5.findIndex((x) => Number.isFinite(x));
  if (k0 < 0) {
    leadingFilled = R5.length;
    R5.fill(1); // no pool-2 price in the window at all: flat (zero returns)
  } else if (k0 > 0) {
    leadingFilled = k0;
    R5.fill(R5[k0] as number, 0, k0);
  }
  const p2Vol = n > 0 ? g.volumeUsd.slice(i0 + 1) : [];
  const g156 = n > 0 ? candleGridFor(getPool(P156), candlesWindow(view.c156, E - n * STEP_5M - 2 * STEP_5M, t), E - n * STEP_5M, E) : undefined;
  const v156Vol = g156 ? g156.volumeUsd.slice(1) : [];
  const RH: number[] = [];
  for (let h = H - M * HOUR; h <= H; h += HOUR) {
    const r = g.P[(h - first) / STEP_5M];
    if (r !== undefined && (RH.length > 0 || Number.isFinite(r))) RH.push(r);
  }
  return { rReturns5m: logReturns(R5), p2Vol, v156Vol, rHourly: logReturns(RH), leadingFilled };
}

function buildPortfolioMarket(a: BuildArgs): { market: PortfolioMarket; diag: PortfolioDiagnostics } {
  const { db, view, base, t, R, opts } = a;
  const notes: string[] = [];
  const n = base.returns5m.length;
  const fam = sauceFamilySeries(view, t, n, a.series);
  if (fam.leadingFilled > 0) notes.push(`rReturns5m: ${fam.leadingFilled} leading slots had no pool-2 price (zero returns)`);

  const p2Meta = getPool(P2);
  const prof = view.liq2.profileAt(t, R.P);
  if (prof.source !== 'moneyness') notes.push(`pool-2 liquidity: ${prof.source}${prof.obsTs !== undefined ? ` (observation ${Math.round((t - prof.obsTs) / 60)} min old)` : ''}`);
  const lariCarry = opts.lariCarryForwardSec ?? EPOCH_SEC;
  const farmCarry = opts.farmCarryForwardSec ?? 2 * DAY;
  const floor = opts.minDataTs;
  const p2: V2PoolMarket = {
    pool: P2,
    P: R.P,
    volumes5mUsd: fam.p2Vol,
    liquidityProfile: prof.profile,
    feeRate: p2Meta.feeRate,
    lpShare: p2Meta.lpShare,
    tickSpacing: p2Meta.tickSpacing ?? 60,
    lScale: lScale(p2Meta),
    incentives: incentiveStreamsAt(db, P2, t, 'lari', lariCarry, notes, floor),
  };

  const maxSnapAge = opts.v1SnapshotMaxAgeSec ?? 3 * DAY;
  const at156 = v1At(view, P156, t, maxSnapAge, base.S);
  const at160 = v1At(view, P160, t, maxSnapAge, base.S);
  const m156 = getPool(P156);
  const c156 = lastValidCandle(view.c156, t, t - DAY);
  let v156Incentives = incentiveStreamsAt(db, P156, t, 'v1farm', farmCarry, notes, floor);
  let v160Incentives = incentiveStreamsAt(db, P160, t, 'v1farm', farmCarry, notes, floor);
  const live156 = a.v156Live;
  const v156Lraw = live156?.Lraw ?? at156.Lraw;
  if (v156Lraw === undefined) throw new Error(`no pair-156 liquidity (snapshot or candle) at or before ${t}`);
  const lp156 = live156 ? { lpSupplyRaw: live156.lpSupplyRaw, stakedLpRaw: live156.stakedLpRaw } : { lpSupplyRaw: at156.lpSupplyRaw, stakedLpRaw: at156.stakedLpRaw };
  if (lp156.stakedLpRaw === undefined || lp156.lpSupplyRaw === undefined) {
    if (v156Incentives.length) notes.push('v1:156: staked LP unknown → farm streams dropped (share not computable)');
    v156Incentives = [];
  }
  if (!live156 && at156.source !== 'snapshot') notes.push(`v1:156 liquidity: ${at156.source}`);
  const v156: V1PoolMarket = {
    pool: P156,
    P: live156?.P ?? (c156 ? sFromCandleClose(m156, c156.close) : R.P),
    volumes5mUsd: fam.v156Vol,
    poolLraw: v156Lraw,
    feeRate: m156.feeRate,
    lpShare: m156.lpShare,
    lScale: lScale(m156),
    incentives: v156Incentives,
    lpSupplyRaw: lp156.lpSupplyRaw ?? 0,
    stakedLpRaw: lp156.stakedLpRaw ?? 0,
  };
  const lp160 = a.v160Live ?? { lpSupplyRaw: at160.lpSupplyRaw, stakedLpRaw: at160.stakedLpRaw };
  if (lp160.stakedLpRaw === undefined || lp160.lpSupplyRaw === undefined) {
    if (v160Incentives.length) notes.push('v1:160: staked LP unknown → farm streams dropped (share not computable)');
    v160Incentives = [];
  } else if (!a.v160Live && at160.snapTs !== undefined && t - at160.snapTs > maxSnapAge) notes.push(`v1:160 LP snapshot ${Math.round((t - at160.snapTs) / 3600)} h old`);

  const epoch = epochAt(t);
  const market: PortfolioMarket = {
    ts: t,
    base,
    R: R.P,
    rReturns5m: fam.rReturns5m,
    ...(fam.rHourly.length > 0 ? { rHourlyReturns: fam.rHourly } : {}),
    p9Incentives: incentiveStreamsAt(db, P9, t, 'lari', lariCarry, notes, floor),
    v160: { incentives: v160Incentives, lpSupplyRaw: lp160.lpSupplyRaw ?? 0, stakedLpRaw: lp160.stakedLpRaw ?? 0 },
    p2,
    v156,
    stakingAprHbar: a.staking.apr,
    context: {
      lariEpoch: epoch,
      nextEpochStartTs: epochStart(epoch + 1),
      p2LariHistory: lariHistoryAt(db, P2, t, opts.lariHistoryEpochs ?? 4, floor),
      notes,
    },
  };
  if (a.staking.quality === 'assumed') notes.push(`staking APR assumed: ${a.staking.source}`);
  const diag: PortfolioDiagnostics = {
    ts: t,
    R,
    p2Profile: {
      source: prof.source,
      lrawAtR: liquidityAt(prof.profile, R.P),
      swapsInWindow: prof.swapsInWindow,
      ...(prof.refTimesWithData !== undefined ? { refTimesWithData: prof.refTimesWithData } : {}),
      ...(prof.obsTs !== undefined ? { obsTs: prof.obsTs } : {}),
      ...(prof.binL ? { binL: prof.binL } : {}),
    },
    v1: {
      [P160]: { source: a.v160Live ? 'live-read' : at160.source, ...(at160.snapTs !== undefined ? { snapTs: at160.snapTs } : {}) },
      [P156]: { source: live156 ? 'live-read' : at156.source, ...(at156.snapTs !== undefined ? { snapTs: at156.snapTs } : {}) },
    } as PortfolioDiagnostics['v1'],
    rLeadingFilled: fam.leadingFilled,
    staking: a.staking,
    notes,
  };
  const newest = newestP2Obs(view, t);
  if (newest !== undefined) diag.p2Newest = newest;
  return { market, diag };
}

/** Time-weighted mean over [t0, t1) of a step function sampled at times `ts` (value in force = latest sample ≤ u). */
function timeWeighted(ts: readonly number[], valueAt: (u: number) => number | undefined, t0: number, t1: number): number | undefined {
  if (!(t1 > t0)) return valueAt(t0);
  const cuts = [t0];
  for (let k = upperBound(ts, t0); k < ts.length && (ts[k] as number) < t1; k += 1) cuts.push(ts[k] as number);
  let sum = 0;
  let w = 0;
  for (let k = 0; k < cuts.length; k += 1) {
    const a = cuts[k] as number;
    const b = k + 1 < cuts.length ? (cuts[k + 1] as number) : t1;
    const v = valueAt(a);
    if (v === undefined || !Number.isFinite(v)) continue;
    sum += v * (b - a);
    w += b - a;
  }
  return w > 0 ? sum / w : undefined;
}

function realizedFromView(db: DB, view: PoolDataView, t0: number, t1: number, maxSnapAge: number, S0: number): Pick<RealizedPortfolioMarket, 'v1PoolLraw' | 'v1StakedLpRaw' | 'incentives'> & { v156Volumes: number[] } {
  const v1PoolLraw: Partial<Record<V1PoolKey, number>> = {};
  const v1StakedLpRaw: Partial<Record<V1PoolKey, number>> = {};
  for (const pool of [P160, P156]) {
    const s = view.v1[pool];
    const L = timeWeighted(s.ts, (u) => v1At(view, pool, u, maxSnapAge, S0).Lraw, t0, t1);
    if (L !== undefined) v1PoolLraw[pool] = L;
    const st = timeWeighted(s.ts, (u) => v1At(view, pool, u, Number.POSITIVE_INFINITY, S0).stakedLpRaw, t0, t1);
    if (st !== undefined) v1StakedLpRaw[pool] = st;
  }
  const incentives: RealizedPortfolioMarket['incentives'] = {};
  for (const pool of ALL_POOLS) {
    const xs = incentivesBetween(db, pool, t0, t1);
    if (xs.length) incentives[pool] = xs;
  }
  const v156Volumes = v1VolumesFromCandles(candlesWindow(view.c156, t0 - STEP_5M, t1), t0, t1);
  return { v1PoolLraw, v1StakedLpRaw, incentives, v156Volumes };
}

// ───────────────────────────── historical source ─────────────────────────────

/** The staking history without the periods that start before the data floor (unchanged when there is no floor). */
export function flooredStakingHistory(h: StakingHistory | undefined, minDataTs: number | undefined): StakingHistory | undefined {
  if (!h || minDataTs === undefined) return h;
  return { ...h, periods: h.periods.filter((p) => p.start >= minDataTs) };
}

export interface HistoricalPortfolioOptions extends HistoricalOptions, PortfolioSourceOptions {
  /** Staking APR by time (default: HistoricalStakingApr over data/cache/staking/rate-history.json, else the constant). */
  staking?: { aprAt(t: number): StakingApr };
}

/**
 * Replay source over the SQLite cache. Loads pool-2 / pair-156 history into memory on first use (`reload()` picks
 * up new rows). Pool 9 / V1 160 come from `base` (a HistoricalDataSource on the same DB and options).
 */
export class HistoricalPortfolioSource implements PortfolioDataSource {
  readonly base: HistoricalDataSource;
  private clock: number;
  private view?: PoolDataView;
  private readonly staking: { aprAt(t: number): StakingApr };
  /** Diagnostics of the last portfolioMarket call. */
  lastDiagnostics?: PortfolioDiagnostics;

  constructor(
    private readonly db: DB,
    private readonly opts: HistoricalPortfolioOptions = {},
  ) {
    this.base = new HistoricalDataSource(db, opts);
    this.clock = this.base.now();
    this.staking = opts.staking ?? new HistoricalStakingApr(flooredStakingHistory(loadStakingHistory(), opts.minDataTs));
  }

  /** The data floor (options.minDataTs), undefined when the whole cache is read. */
  get minDataTs(): number | undefined {
    return this.opts.minDataTs;
  }

  now(): number {
    return this.clock;
  }

  /** Move the replay clock of this source AND its base. */
  setNow(t: number): void {
    this.clock = t;
    this.base.setNow(t);
  }

  reload(): void {
    this.base.reload();
    this.view = undefined;
  }

  private data(): PoolDataView {
    const floor = this.opts.minDataTs;
    this.view ??= loadView(this.db, this.opts.p2Liquidity ?? DEFAULT_P2_LIQUIDITY, floor !== undefined ? { from: floor, to: Number.MAX_SAFE_INTEGER, swapFrom: floor } : undefined);
    return this.view;
  }

  /** max(t, data floor). */
  private floored(t: number): number {
    return this.opts.minDataTs !== undefined ? Math.max(t, this.opts.minDataTs) : t;
  }

  private guard(what: string, t: number): void {
    if (t > this.clock + 1e-9) throw new LookaheadError(what, t, this.clock);
  }

  private rAt(t: number): PriceObservation {
    const r = poolPriceAt(getPool(P2), this.data().liq2, this.data().c2, t);
    if (!r) throw new Error(`no pool-2 price before ${t}`);
    return r;
  }

  async portfolioMarket(t: number): Promise<PortfolioMarket> {
    return this.portfolioMarketSync(t);
  }

  /** Synchronous variant of portfolioMarket(t) (replays). */
  portfolioMarketSync(t: number): PortfolioMarket {
    this.guard('portfolioMarket', t);
    const base = this.base.marketSync(t); // pool-9 staleness → StaleDataError
    const view = this.data();
    const maxAge = this.opts.maxP2AgeSec ?? 6 * HOUR;
    const newest = newestP2Obs(view, t);
    if (newest === undefined || t - newest > maxAge) throw new PoolStaleDataError(P2, t, newest, maxAge);
    const { market, diag } = buildPortfolioMarket({ db: this.db, view, base, t, R: this.rAt(t), staking: this.staking.aprAt(t), series: this.opts, opts: this.opts });
    this.lastDiagnostics = diag;
    return market;
  }

  async realizedBetween(t0: number, t1: number): Promise<RealizedPortfolioMarket> {
    return this.realizedBetweenSync(t0, t1);
  }

  realizedBetweenSync(t0: number, t1: number): RealizedPortfolioMarket {
    this.guard('realizedBetween', t1);
    if (t1 < t0) throw new Error(`realizedBetween: t1 ${t1} < t0 ${t0}`);
    const view = this.data();
    const S0 = this.base.priceAtSync(t0);
    const r = realizedFromView(this.db, view, t0, t1, this.opts.v1SnapshotMaxAgeSec ?? 3 * DAY, S0);
    const v160Volumes = v1VolumesFromCandles(loadCandles(this.db, P160, this.floored(t0 - STEP_5M), t1), t0, t1);
    return {
      t0,
      t1,
      swaps: { [P9]: loadSwapsForPool(this.db, P9, this.floored(t0), t1), [P2]: loadSwapsForPool(this.db, P2, this.floored(t0), t1) },
      v1VolumesUsd: { [P160]: v160Volumes, [P156]: r.v156Volumes },
      v1PoolLraw: r.v1PoolLraw,
      incentives: r.incentives,
      v1StakedLpRaw: r.v1StakedLpRaw,
      S_end: this.base.priceAtSync(t1),
      R_end: this.rAt(t1).P,
      stakingAprHbar: this.staking.aprAt(t0).apr,
    };
  }

  async pricesAt(t: number): Promise<{ S: number; R: number }> {
    return this.pricesAtSync(t);
  }

  pricesAtSync(t: number): { S: number; R: number } {
    this.guard('pricesAt', t);
    return { S: this.base.priceAtSync(t), R: this.rAt(t).P };
  }
}

// ───────────────────────────── live source ─────────────────────────────

export interface LivePortfolioOptions extends LiveOptions, PortfolioSourceOptions {
  /** Minimum seconds between pool-2 / pair-156 candle syncs (default 60). */
  sauceCandleSyncMinIntervalSec?: number;
  /** Minimum seconds between pool-2 swap syncs (default 300). */
  p2SwapSyncMinIntervalSec?: number;
  /** Minimum seconds between LARI / V1-farm snapshots (default 3600; a new LARI epoch forces one). */
  incentiveSyncMinIntervalSec?: number;
  /** Minimum seconds between the history grid refreshes (pool-2 4-hourly state, V1 daily snapshots) (default 21600). */
  gridSyncMinIntervalSec?: number;
  /** Minimum seconds between live V1 reserve / LP reads (default 600). */
  v1ReadMinIntervalSec?: number;
  staking?: LiveStakingOptions;
  /** No network syncs/reads for pools 2/156, incentives and V1 (base and staking still use their own settings). Tests. */
  offline?: boolean;
}

export interface PortfolioLiveDiagnostics extends PortfolioDiagnostics {
  base?: LiveDiagnostics;
  /** Data ages at t in seconds (undefined = no data): newest candle end / swap / snapshot / incentive coverage. */
  ages: Record<string, number | undefined>;
  p2ActiveLraw?: number;
  v156Source: 'reserves' | V1At['source'] | 'live-read';
  warnings: string[];
}

interface V1Live {
  at: number;
  Lraw: number;
  lpSupplyRaw: number;
  stakedLpRaw: number;
  P: number;
}

const ERC20_FACADE_ABI = ['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)'] as const;

/**
 * Live earning-mode source: `base` = LiveDataSource on the same DB (pool 9 + 160, unchanged behaviour); pool 2 /
 * pair 156 candles and pool-2 swaps synced incrementally into the DB (rate-limited), LARI and farm snapshots at most
 * hourly, the 4-hourly pool-2 state and daily V1 snapshots every 6 h, the current pool-2 price from slot0, pair-156
 * reserves / LP supply / staked LP and pair-160 LP supply / staked LP from eth_call (cached 10 min), and the staking
 * APR from the mirror (cached 1 h). Every network failure degrades to the stored data with a warning.
 */
export class LivePortfolioSource implements PortfolioDataSource {
  readonly base: LiveDataSource;
  private readonly staking: LiveStakingApr;
  private readonly last = new Map<string, number>();
  private v1Live = new Map<V1PoolKey, V1Live>();
  private lastLariEpoch?: number;
  lastDiagnostics?: PortfolioLiveDiagnostics;

  constructor(
    private readonly db: DB,
    private readonly opts: LivePortfolioOptions = {},
  ) {
    this.base = new LiveDataSource(db, opts);
    this.staking = new LiveStakingApr(opts.staking);
  }

  now(): number {
    return Date.now() / 1000;
  }

  private log(m: string): void {
    this.opts.log?.(m);
  }

  /** Run `fn` if `key` last ran ≥ minGap seconds ago (recorded before running, so a failure is not retried at once). */
  private async throttled(key: string, t: number, minGap: number, fn: () => Promise<unknown>, warnings: string[]): Promise<void> {
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < minGap) return;
    this.last.set(key, t);
    try {
      await fn();
    } catch (e) {
      warnings.push(`${key} sync failed, using stored data: ${String(e)}`);
    }
  }

  /** Bring pool 2 / pair 156 candles, pool-2 swaps, incentives and history grids up to t (all rate-limited). */
  async sync(t: number, warnings: string[] = []): Promise<string[]> {
    if (this.opts.offline) return warnings;
    const quiet = (m: string) => this.log(m);
    const need = Math.floor((seriesWindowStart(t, this.opts) - DAY) / STEP_5M) * STEP_5M;
    const candleGap = this.opts.sauceCandleSyncMinIntervalSec ?? 60;
    const epoch = epochAt(t);
    const lariDue = this.lastLariEpoch !== epoch;
    await Promise.all([
      ...[P2, P156].map((pool) =>
        this.throttled(
          `candles:${pool}`,
          t,
          candleGap,
          async () => {
            const r = this.db.prepare(`SELECT MAX(start_ts) AS m FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ?`).get(pool, need) as { m: number | null };
            await fetchCandles(this.db, pool, r.m ?? need, Math.ceil(t), quiet);
          },
          warnings,
        ),
      ),
      this.throttled('swaps:v2:2', t, this.opts.p2SwapSyncMinIntervalSec ?? 300, () => fetchSwapsForPool(this.db, P2, t - 8 * DAY, Math.ceil(t), { concurrency: 2, log: quiet }), warnings),
    ]);
    if (lariDue) this.last.delete('lari');
    await this.throttled(
      'lari',
      t,
      this.opts.incentiveSyncMinIntervalSec ?? HOUR,
      async () => {
        await snapshotLiveLari(this.db, quiet);
        this.lastLariEpoch = epoch;
      },
      warnings,
    );
    await this.throttled('farms', t, this.opts.incentiveSyncMinIntervalSec ?? HOUR, () => snapshotV1Farms(this.db, t - 7 * DAY, quiet), warnings);
    await this.throttled(
      'grids',
      t,
      this.opts.gridSyncMinIntervalSec ?? 6 * HOUR,
      async () => {
        await fetchPoolStateV2(this.db, P2, t - 2 * DAY, t, { stepSec: 4 * HOUR, concurrency: 2, log: quiet });
        for (const pool of [P160, P156]) await fetchV1Snapshots(this.db, pool, t - 3 * DAY, t, { stepSec: DAY, log: quiet });
      },
      warnings,
    );
    return warnings;
  }

  /** Exact pair state now (reserves, LP supply, LP staked in the MasterChef), cached v1ReadMinIntervalSec. */
  private async readV1(pool: V1PoolKey, t: number): Promise<V1Live | undefined> {
    if (this.opts.offline) return undefined;
    const hit = this.v1Live.get(pool);
    if (hit && t - hit.at < (this.opts.v1ReadMinIntervalSec ?? 600)) return hit;
    const p = getPool(pool);
    const mirror = politeMainnetMirror();
    const pair = new ContractReader(mirror, p.evm, PAIR_V1_ABI);
    const lp = new ContractReader(mirror, longZeroEvm(p.lpToken ?? '0.0.0'), ERC20_FACADE_ABI);
    const [res, sup, staked] = await Promise.all([pair.call('getReserves'), lp.call('totalSupply'), p.farmPid === undefined ? Promise.resolve(undefined) : lp.call('balanceOf', [MASTERCHEF.evm])]);
    const r0 = res[0] as bigint;
    const r1 = res[1] as bigint;
    const v: V1Live = {
      at: t,
      Lraw: v1PoolLrawFromReserves(r0, r1),
      lpSupplyRaw: Number(sup[0] as bigint),
      stakedLpRaw: staked ? Number(staked[0] as bigint) : 0,
      P: sFromPRaw(p, Number(r1) / Number(r0)),
    };
    this.v1Live.set(pool, v);
    return v;
  }

  /** Pool-2 slot0 price and active liquidity now. */
  private async readP2Slot0(): Promise<{ P: number; L: number } | undefined> {
    if (this.opts.offline) return undefined;
    const p = getPool(P2);
    const pool = new ContractReader(politeMainnetMirror(), p.evm, POOL_V2_ABI);
    const [slot0, liq] = await Promise.all([pool.call('slot0'), pool.call('liquidity')]);
    return { P: sFromSqrtPriceX96For(p, slot0[0] as bigint), L: Number(liq[0] as bigint) };
  }

  private viewAt(t: number): PoolDataView {
    const from = seriesWindowStart(t, this.opts) - 2 * DAY;
    return loadView(this.db, this.opts.p2Liquidity ?? DEFAULT_P2_LIQUIDITY, { from, to: Math.floor(t) + 1, swapFrom: t - 9 * DAY });
  }

  async portfolioMarket(t: number): Promise<PortfolioMarket> {
    const now = this.now();
    if (t > now + 5) throw new LookaheadError('portfolioMarket', t, now);
    if (t < now - 300) throw new Error(`LivePortfolioSource.portfolioMarket(t) needs t ≈ now (t=${t}, now=${now}); use HistoricalPortfolioSource for the past`);
    const warnings: string[] = [];
    const [base, , staking, slot0, l156, l160] = await Promise.all([
      this.base.market(t),
      this.sync(t, warnings),
      this.staking.get(),
      this.readP2Slot0().catch((e: unknown) => {
        warnings.push(`pool-2 slot0 unavailable: ${String(e)}`);
        return undefined;
      }),
      this.readV1(P156, t).catch((e: unknown) => {
        warnings.push(`pair-156 reserves unavailable: ${String(e)}`);
        return undefined;
      }),
      this.readV1(P160, t).catch((e: unknown) => {
        warnings.push(`pair-160 LP state unavailable: ${String(e)}`);
        return undefined;
      }),
    ]);
    const view = this.viewAt(t);
    const maxAge = this.opts.maxP2AgeSec ?? 6 * HOUR;
    const newest = newestP2Obs(view, t);
    if (newest === undefined || t - newest > maxAge) throw new PoolStaleDataError(P2, t, newest, maxAge);
    const R: PriceObservation | undefined = slot0 ? { P: slot0.P, obsTs: t, source: 'slot0' } : poolPriceAt(getPool(P2), view.liq2, view.c2, t);
    if (!R) throw new Error('pool-2 price unavailable (no slot0, no stored swap or candle)');
    const { market, diag } = buildPortfolioMarket({
      db: this.db,
      view,
      base,
      t,
      R,
      staking,
      series: this.opts,
      opts: this.opts,
      ...(l156 ? { v156Live: { Lraw: l156.Lraw, lpSupplyRaw: l156.lpSupplyRaw, stakedLpRaw: l156.stakedLpRaw, P: l156.P } } : {}),
      ...(l160 ? { v160Live: { lpSupplyRaw: l160.lpSupplyRaw, stakedLpRaw: l160.stakedLpRaw } } : {}),
    });
    for (const w of warnings) market.context?.notes?.push(w);
    this.lastDiagnostics = {
      ...diag,
      ...(this.base.lastDiagnostics ? { base: this.base.lastDiagnostics } : {}),
      ages: this.dataAges(t),
      ...(slot0 ? { p2ActiveLraw: slot0.L } : {}),
      v156Source: l156 ? 'reserves' : diag.v1[P156].source,
      warnings,
    };
    for (const w of warnings) this.log(w);
    return market;
  }

  /** Data ages at t (seconds; negative incentive ages = covered into the future). */
  dataAges(t: number): Record<string, number | undefined> {
    const q = <T>(sql: string, ...p: unknown[]) => this.db.prepare(sql).get(...p) as T;
    const out: Record<string, number | undefined> = {};
    for (const pool of [P9, P160, P2, P156]) {
      const c = q<{ m: number | null }>(`SELECT MAX(end_ts) AS m FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND end_ts <= ?`, pool, t);
      out[`candles ${pool}`] = c.m === null ? undefined : t - c.m;
    }
    for (const pool of [P9, P2]) {
      const s = q<{ m: number | null }>('SELECT MAX(ts) AS m FROM swaps WHERE pool = ? AND ts < ?', pool, t);
      out[`swaps ${pool}`] = s.m === null ? undefined : t - s.m;
    }
    const st = q<{ m: number | null }>('SELECT MAX(ts) AS m FROM pool_state_hourly WHERE pool = ? AND ts <= ?', P2, t);
    out[`state ${P2}`] = st.m === null ? undefined : t - st.m;
    for (const pool of [P160, P156]) {
      const v = q<{ m: number | null }>('SELECT MAX(ts) AS m FROM v1_reserves WHERE pool = ? AND ts <= ?', pool, t);
      out[`v1 snapshot ${pool}`] = v.m === null ? undefined : t - v.m;
    }
    for (const [pool, program] of [
      [P2, 'lari'],
      [P9, 'lari'],
      [P156, 'v1farm'],
      [P160, 'v1farm'],
    ] as const) {
      const r = q<{ m: number | null }>('SELECT MAX(end_ts) AS m FROM incentives WHERE pool = ? AND program = ?', pool, program);
      out[`${program} ${pool} coverage`] = r.m === null ? undefined : t - r.m;
    }
    const sa = this.staking.age();
    out.staking = sa;
    return out;
  }

  async realizedBetween(t0: number, t1: number): Promise<RealizedPortfolioMarket> {
    const now = this.now();
    if (t1 > now + 5) throw new LookaheadError('realizedBetween', t1, now);
    if (t1 < t0) throw new Error(`realizedBetween: t1 ${t1} < t0 ${t0}`);
    const warnings: string[] = [];
    if (!this.opts.offline) {
      await Promise.all([
        fetchSwapsForPool(this.db, P2, t0, Math.ceil(t1), { concurrency: 2, log: (m) => this.log(m) }).catch((e: unknown) => warnings.push(`pool-2 swaps: ${String(e)}`)),
        fetchCandles(this.db, P156, Math.floor(t0 / STEP_5M) * STEP_5M, Math.ceil(t1), (m) => this.log(m)).catch((e: unknown) => warnings.push(`pair-156 candles: ${String(e)}`)),
      ]);
    }
    for (const w of warnings) this.log(w);
    const [swaps9, v160Volumes, prices, staking] = await Promise.all([this.base.swapsBetween(t0, t1), this.base.v1VolumesBetween(t0, t1), this.pricesAt(t1), this.staking.get()]);
    const view = loadView(this.db, this.opts.p2Liquidity ?? DEFAULT_P2_LIQUIDITY, { from: t0 - 7 * DAY, to: Math.floor(t1) + 1, swapFrom: t0 - DAY });
    const r = realizedFromView(this.db, view, t0, t1, this.opts.v1SnapshotMaxAgeSec ?? 3 * DAY, prices.S);
    return {
      t0,
      t1,
      swaps: { [P9]: swaps9, [P2]: loadSwapsForPool(this.db, P2, t0, t1) },
      v1VolumesUsd: { [P160]: v160Volumes, [P156]: r.v156Volumes },
      v1PoolLraw: r.v1PoolLraw,
      incentives: r.incentives,
      v1StakedLpRaw: r.v1StakedLpRaw,
      S_end: prices.S,
      R_end: prices.R,
      stakingAprHbar: staking.apr,
    };
  }

  async pricesAt(t: number): Promise<{ S: number; R: number }> {
    const now = this.now();
    if (t > now + 5) throw new LookaheadError('pricesAt', t, now);
    const S = await this.base.priceAt(t);
    if (t >= now - 30) {
      const s0 = await this.readP2Slot0().catch(() => undefined);
      if (s0) return { S, R: s0.P };
    }
    if (!this.opts.offline) await fetchSwapsForPool(this.db, P2, t - DAY, Math.ceil(t), { concurrency: 2, log: (m) => this.log(m) }).catch(() => undefined);
    const view = loadView(this.db, this.opts.p2Liquidity ?? DEFAULT_P2_LIQUIDITY, { from: t - 2 * DAY, to: Math.floor(t) + 1, swapFrom: t - 2 * DAY });
    const r = poolPriceAt(getPool(P2), view.liq2, view.c2, t);
    if (!r) throw new Error(`no pool-2 price before ${t}`);
    return { S, R: r.P };
  }
}
