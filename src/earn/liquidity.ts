/**
 * Pool-generic active-liquidity model for SaucerSwap V2 pools (earning mode): the base engine's pool-9
 * 'moneyness' model (src/data/source.ts: liquidity as a function of the distance |ln(P / P_t)| from the decision
 * price, measured on the 24 h horizons of the trailing 7 days) for any registered V2 pool, parametrized by its
 * PoolMeta (orientation, decimals). The bin maths reuse the exported pool-agnostic functions of source.ts
 * (moneynessBinsAt / moneynessLiquidity / moneynessProfile / moneynessRefTimes); only the price and input-value
 * extraction from Swap events is generic here.
 *
 * Units: P = price of the pool's base token in quote-token units (pools.ts convention: pool 9 USD per HBAR,
 * pool 2 HBAR per SAUCE). The swap weights v are input values in QUOTE units (USD for pool 9, HBAR for pool 2):
 * the moneyness estimator L_b = Σv / Σ(v/L) is invariant to the unit, and quote units keep it exact for pool 9.
 * For pool 9 every number produced here is bit-identical to HistoricalDataSource.profileAt (tests/earn).
 *
 * Fallback chain (sparse pools such as pool 2, ≈136 swaps/day), reported as `source`:
 *   'moneyness'  — step profile around P_t (needs ≥ minRefTimes reference hours whose 24 h horizon had swaps);
 *   'effective'  — constant volume-weighted harmonic mean of the active L over [t − window, t);
 *   'pool-state' — active L of the latest stored pool state (pool_state_hourly, 4-hourly grid for pool 2) with ts ≤ t
 *                  (the state at grid time ts is read at the block at or before ts, so it is known at ts);
 *   'last-swap'  — active L after the last swap before t (any age).
 * Pool 9 (base) orders the last two the other way round; the moneyness and effective paths are identical.
 */
import { DAY, EFFECTIVE_L_WINDOW_SEC, HOUR, MONEYNESS_EDGES, lowerBound, moneynessBinsAt, moneynessLiquidity, moneynessProfile, moneynessRefTimes, upperBound, type MoneynessBins } from '../data/source.ts';
import type { LiquidityProfile } from '../data/tickProfile.ts';
import { getPool, pRawFromSqrtPriceX96, type PoolMeta } from '../data/pools.ts';
import type { DB } from '../store/db.ts';
import type { SwapEvent } from '../types.ts';

/**
 * P (quote per base, human) from sqrtPriceX96. Same value as pools.ts `sFromSqrtPriceX96For`, written so that for a
 * quote-token0 pool (pool 9) it is the exact floating-point expression of source.ts `sFromSqrtPriceX96` (10^(d1−d0)/p_raw).
 */
export function priceFromSqrtX96(p: PoolMeta, sqrtPriceX96: string | bigint): number {
  const pRaw = pRawFromSqrtPriceX96(sqrtPriceX96);
  return p.quoteIndex === 0 ? 10 ** (p.token1.decimals - p.token0.decimals) / pRaw : pRaw * 10 ** (p.token0.decimals - p.token1.decimals);
}

/**
 * Value of a swap's input leg in QUOTE units (the fee base): quote token in → its amount; base token in → its amount
 * × P after the swap; 0 if neither amount is positive. For pool 9 this equals engine/valuation.ts swapInputUsd exactly.
 */
export function swapInputQuote(p: PoolMeta, swap: Pick<SwapEvent, 'amount0' | 'amount1' | 'sqrtPriceX96'>): number {
  const quote = p.quoteIndex === 0 ? { amt: swap.amount0, dec: p.token0.decimals } : { amt: swap.amount1, dec: p.token1.decimals };
  const base = p.quoteIndex === 0 ? { amt: swap.amount1, dec: p.token1.decimals } : { amt: swap.amount0, dec: p.token0.decimals };
  const q = Number(quote.amt);
  if (q > 0) return q / 10 ** quote.dec;
  const b = Number(base.amt);
  if (b > 0) return (b / 10 ** base.dec) * priceFromSqrtX96(p, swap.sqrtPriceX96);
  return 0;
}

/** Time-sorted swap columns of one V2 pool (post-swap price P, input value in quote units, post-swap raw L, tick). */
export interface V2SwapColumns {
  ts: number[];
  S: number[]; // P (named S to satisfy source.ts SwapSeries)
  vin: number[];
  liq: number[];
  tick: number[];
}

export interface PoolStateColumns {
  ts: number[];
  liq: number[];
}

export function emptySwapColumns(): V2SwapColumns {
  return { ts: [], S: [], vin: [], liq: [], tick: [] };
}

/** Swap columns of a registered V2 pool from the `swaps` table, ts in [fromTs, toTs) (default: everything). */
export function loadV2SwapColumns(db: DB, poolKey: string, fromTs = 0, toTs = Number.MAX_SAFE_INTEGER): V2SwapColumns {
  const p = getPool(poolKey);
  if (p.kind !== 'V2') throw new Error(`loadV2SwapColumns: ${poolKey} is not a V2 pool`);
  const out = emptySwapColumns();
  const rows = db
    .prepare('SELECT ts, sqrt_price_x96, liquidity, tick, amount0, amount1 FROM swaps WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts, log_index')
    .raw(true)
    .iterate(p.key, fromTs, toTs) as IterableIterator<[number, string, string, number, string, string]>;
  for (const [t, sqrtP, liq, tick, a0, a1] of rows) {
    out.ts.push(Number(t));
    out.S.push(priceFromSqrtX96(p, sqrtP));
    out.tick.push(Number(tick));
    out.liq.push(Number(liq));
    out.vin.push(swapInputQuote(p, { amount0: a0, amount1: a1, sqrtPriceX96: sqrtP }));
  }
  return out;
}

/** Stored V2 pool states (pool_state_hourly; any grid step) with ts in [fromTs, toTs), ascending. */
export function loadPoolStateColumns(db: DB, poolKey: string, fromTs = 0, toTs = Number.MAX_SAFE_INTEGER): PoolStateColumns {
  const rows = db.prepare('SELECT ts, liquidity FROM pool_state_hourly WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts').all(poolKey, fromTs, toTs) as Array<{ ts: number; liquidity: string }>;
  return { ts: rows.map((r) => r.ts), liq: rows.map((r) => Number(r.liquidity)) };
}

export type V2LiquidityModelKind = 'moneyness' | 'effective';
export type V2ProfileSource = 'moneyness' | 'effective' | 'pool-state' | 'last-swap';

export interface V2LiquidityOptions {
  /** 'moneyness' (default) or 'effective' (constant L_eff, diagnostics / comparisons). */
  model?: V2LiquidityModelKind;
  /** Trailing swap window (default 7 days). */
  windowSec?: number;
  /** Moneyness: fewer reference hours whose 24 h horizon had a usable swap than this → 'effective' (default 0 = any, as the pool-9 base). */
  minRefTimes?: number;
  edges?: readonly number[];
}

export interface V2ProfileResult {
  profile: LiquidityProfile;
  source: V2ProfileSource;
  /** Per-bin moneyness liquidity (raw) when source = 'moneyness'. */
  binL?: number[];
  /** Reference hours of the window and how many had swap data (moneyness). */
  refTimes?: number;
  refTimesWithData?: number;
  /** Swaps used in the window [t − windowSec, t). */
  swapsInWindow: number;
  /** Timestamp of the single observation used by 'pool-state' / 'last-swap'. */
  obsTs?: number;
}

/**
 * In-memory index of one V2 pool's swaps and stored states with a cache of the moneyness bins per reference time
 * (each reference time τ only uses swaps < τ + 24 h ≤ t, so the cache never leaks data after any later t).
 */
export class V2LiquidityIndex {
  private readonly bins = new Map<number, MoneynessBins | null>();

  constructor(
    readonly pool: PoolMeta,
    readonly swaps: V2SwapColumns,
    readonly states: PoolStateColumns = { ts: [], liq: [] },
    readonly opts: V2LiquidityOptions = {},
  ) {}

  /** Index over the whole stored history of a pool (or a window). */
  static fromDb(db: DB, poolKey: string, opts: V2LiquidityOptions = {}, fromTs = 0, toTs = Number.MAX_SAFE_INTEGER): V2LiquidityIndex {
    return new V2LiquidityIndex(getPool(poolKey), loadV2SwapColumns(db, poolKey, fromTs, toTs), loadPoolStateColumns(db, poolKey, fromTs, toTs), opts);
  }

  private edges(): readonly number[] {
    return this.opts.edges ?? MONEYNESS_EDGES;
  }

  binsAt(tau: number): MoneynessBins | null {
    let b = this.bins.get(tau);
    if (b === undefined) {
      b = moneynessBinsAt(this.swaps, tau, DAY, this.edges());
      this.bins.set(tau, b);
    }
    return b;
  }

  /** Last swap strictly before t (index, or −1). */
  lastSwapBefore(t: number): number {
    return lowerBound(this.swaps.ts, t) - 1;
  }

  /** Latest stored pool state with ts ≤ t (index, or −1). */
  lastStateAtOrBefore(t: number): number {
    return upperBound(this.states.ts, t) - 1;
  }

  /** Volume-weighted harmonic mean of the active L over swaps with ts in [from, to) (undefined if none usable). */
  effectiveBetween(from: number, to: number): { L: number; n: number } | undefined {
    const lo = lowerBound(this.swaps.ts, from);
    const hi = lowerBound(this.swaps.ts, to);
    let v = 0;
    let vl = 0;
    let n = 0;
    for (let k = lo; k < hi; k += 1) {
      const x = this.swaps.vin[k] as number;
      const L = this.swaps.liq[k] as number;
      if (!(x > 0) || !(L > 0) || !Number.isFinite(x) || !Number.isFinite(L)) continue;
      v += x;
      vl += x / L;
      n += 1;
    }
    return v > 0 && vl > 0 ? { L: v / vl, n } : undefined;
  }

  /**
   * Liquidity input at decision time t around price Pt (the caller's price at t, e.g. the last swap before t).
   * Uses only swaps with ts < t and pool states with ts ≤ t. Throws when nothing at all is known.
   */
  profileAt(t: number, Pt: number): V2ProfileResult {
    const model = this.opts.model ?? 'moneyness';
    const W = this.opts.windowSec ?? EFFECTIVE_L_WINDOW_SEC;
    const lo = lowerBound(this.swaps.ts, t - W);
    const hi = lowerBound(this.swaps.ts, t);
    const swapsInWindow = hi - lo;
    if (model === 'moneyness') {
      const taus = moneynessRefTimes(t, { windowSec: W, horizonSec: DAY, stepSec: HOUR });
      const list = taus.map((tau) => this.binsAt(tau));
      const withData = list.filter((b) => b !== null && b.v.some((x) => x > 0)).length;
      if (withData >= (this.opts.minRefTimes ?? 0)) {
        const binL = moneynessLiquidity(list, this.edges().length);
        if (binL) return { profile: moneynessProfile(binL, Pt, this.edges()), source: 'moneyness', binL, refTimes: taus.length, refTimesWithData: withData, swapsInWindow };
      }
    }
    const eff = this.effectiveBetween(t - W, t);
    if (eff) return { profile: { constantLraw: eff.L }, source: 'effective', swapsInWindow };
    const s = this.lastStateAtOrBefore(t);
    if (s >= 0 && (this.states.liq[s] as number) > 0) return { profile: { constantLraw: this.states.liq[s] as number }, source: 'pool-state', swapsInWindow, obsTs: this.states.ts[s] as number };
    const last = hi - 1;
    if (last >= 0) return { profile: { constantLraw: this.swaps.liq[last] as number }, source: 'last-swap', swapsInWindow, obsTs: this.swaps.ts[last] as number };
    throw new Error(`no ${this.pool.key} liquidity observation before ${t}`);
  }
}
