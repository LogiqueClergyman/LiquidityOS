/**
 * The paper book (MAINNET SHADOW, PAPER) and its two benchmarks, kept on the REAL mainnet path with the
 * ONE valuation core (PRD §3 "The book", "One valuation core"): no second fee model lives here.
 *
 *   book       — the managed paper position; changes only through `applyTarget` (a target state the
 *                engine built, transition costs already deducted from its tokens).
 *   unmanaged  — benchmark (a): the starting ±5% position, never touched; it accrues fees.
 *   holdTokens — benchmark (b): the starting position's token amounts held from t0 (no fees).
 *
 * Fees (both book and unmanaged) come from `valuation.ts`:
 *   - pool 9 (V2): per real Swap event with `accrueSwapFees` (share ℓ/(L+ℓ), fee on the input token,
 *     LP share) — only swaps whose tick is inside the range earn;
 *   - pool 160 (V1): `accrueV1Fees` on realized 5-minute volumes with the pool's raw liquidity. The
 *     pool-160 L_raw is the one from the latest market snapshot (`LedgerState.v1PoolLraw`, set by the loop
 *     after each `market(t)` read), held constant until the next snapshot. Simplification: the V1 pool
 *     depth moves little within an hour; the error is ≪ the V1 fee itself.
 *
 * Accrued fees stay in BookState.feesHbar/feesUsdc (counted in NAV) until the engine's target state moves
 * them to idle tokens on a switch. Lifetime fee tokens are tallied separately (`bookFeesEarned`), so the
 * mark's `feesUsd` = lifetime HBAR fees × S_mark + lifetime USDC fees (an estimate: collected HBAR fees
 * are revalued at the mark price rather than at the collection price).
 *
 * Everything is pure and JSON-serializable (the loop persists `LedgerState` in book_marks.state_json).
 */
import type { DataSource } from '../data/source.ts';
import { POOL160_FEE_RATE, POOL160_LP_SHARE, POOL9_FEE_RATE, POOL9_LP_SHARE } from '../data/source.ts';
import { cloneBook, targetStateFor } from '../engine/candidates.ts';
import { holdingsOf, navUsd } from '../engine/clmm.ts';
import type { BookState, Candidate, CostModel, V2Pos } from '../engine/contract.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import { accrueSwapFees, accrueV1Fees, tickForS, tickInRange, v2TickRange } from '../engine/valuation.ts';
import type { SwapEvent } from '../types.ts';

export const LEDGER_VERSION = 1 as const;
export const DEFAULT_BOOK_NAV_USD = 2000;
export const DEFAULT_BOOK_WIDTH_PCT = 0.05;

/** Zero transition costs (the initial position is minted by the human setup script, not by the agent). */
export const ZERO_COSTS: CostModel = Object.freeze({
  hbar: Object.freeze({ v2Mint: 0, v2MintFee: 0, v2Exit: 0, approve: 0, v1Add: 0, v1Remove: 0, swap: 0 }),
  swapFeeRate: 0,
  impactBpsPer1kUsd: 0,
}) as CostModel;

export interface TokenAmounts {
  x: number; // HBAR
  y: number; // USDC
}

export interface LedgerState {
  version: typeof LEDGER_VERSION;
  /** The managed paper book. */
  book: BookState;
  /** Benchmark (a): the starting position, never rebalanced (accrues fees). */
  unmanaged: BookState;
  /** Benchmark (b): the starting token amounts, held. */
  holdTokens: TokenAmounts;
  startTs: number;
  /** Fees have been accrued for swaps/volumes with ts < lastTs. */
  lastTs: number;
  S0: number;
  initialNavUsd: number;
  /** Lifetime fee tokens earned by the book (uncollected + already moved to idle). */
  bookFeesEarned: TokenAmounts;
  unmanagedFeesEarned: TokenAmounts;
  /** Latest known pool-160 raw liquidity (from the last market snapshot), used for V1 fee accrual. */
  v1PoolLraw?: number;
  /** Number of applied switches. */
  switches: number;
}

export interface LedgerMark {
  ts: number;
  S: number;
  navUsd: number;
  holdNavUsd: number;
  unmanagedNavUsd: number;
  /** Lifetime fees of the book at S (see module doc: estimate). */
  feesUsd: number;
  unmanagedFeesUsd: number;
  /** Cumulative transition costs paid by the book. */
  costsUsd: number;
  /** V2 range active at S (fee rule tickLower ≤ tick < tickUpper); true for V1-only; null without a position. */
  inRange: boolean | null;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number;
}

export interface InitLedgerOptions {
  navUsd?: number;
  widthPct?: number;
  v1PoolLraw?: number;
}

export interface FeeRates {
  feeRate: number;
  lpShare: number;
  v1FeeRate: number;
  v1LpShare: number;
}

export const POOL_FEE_RATES: FeeRates = Object.freeze({
  feeRate: POOL9_FEE_RATE,
  lpShare: POOL9_LP_SHARE,
  v1FeeRate: POOL160_FEE_RATE,
  v1LpShare: POOL160_LP_SHARE,
});

/** Inputs for one accrual interval [ledger.lastTs, t1). */
export interface AccrualData {
  /** Pool-9 swaps; only those with lastTs ≤ ts < t1 are used. */
  swaps: readonly SwapEvent[];
  /** Pool-160 5-minute volumes (USD) inside the interval. */
  v1VolumesUsd: readonly number[];
  /** Pool-160 raw liquidity; default ledger.v1PoolLraw. Required when a V1 position is held. */
  v1PoolLraw?: number;
}

function widthId(w: number): string {
  return String(Number((w * 100).toFixed(4)));
}

/**
 * $navUsd fully in a V2 range centred on S0 with half-width `widthPct`, built by the engine's own
 * `targetStateFor` for the candidate V2_W{w}_F100 from an all-USDC book with zero costs and no reserve
 * floor — so the range convention (Sa = S0·(1−w), Sb = S0·(1+w), L from liquidityForCapital) is exactly
 * the engine's. Idle dust from the value-preserving token split is a float residue (≈1e-12 USD).
 */
export function initialPosition(S0: number, ts: number, navUsdStart = DEFAULT_BOOK_NAV_USD, widthPct = DEFAULT_BOOK_WIDTH_PCT): BookState {
  if (!(S0 > 0) || !Number.isFinite(S0)) throw new Error(`initialPosition: S0 must be a positive price, got ${S0}`);
  if (!(navUsdStart > 0) || !Number.isFinite(navUsdStart)) throw new Error(`initialPosition: navUsd must be > 0, got ${navUsdStart}`);
  const cash: BookState = { ts, hbar: 0, usdc: navUsdStart, feesHbar: 0, feesUsdc: 0, costsUsd: 0 };
  const candidate: Candidate = {
    id: `V2_W${widthId(widthPct)}_F100`,
    kind: 'V2_RANGE',
    widthPct,
    deployFraction: 1,
    description: 'initial position (human setup script)',
  };
  const r = targetStateFor(candidate, cash, S0, { ...DEFAULT_PARAMS, reserveFloorUsd: 0 }, ZERO_COSTS, S0);
  if (!r.feasible) throw new Error(`initialPosition: infeasible (${r.reason ?? 'unknown'})`);
  return { ...r.state, ts };
}

/** A fresh ledger: book = unmanaged = the initial position; hold = its token amounts at S0. */
export function initLedger(S0: number, ts: number, opts: InitLedgerOptions = {}): LedgerState {
  const book = initialPosition(S0, ts, opts.navUsd ?? DEFAULT_BOOK_NAV_USD, opts.widthPct ?? DEFAULT_BOOK_WIDTH_PCT);
  const h = holdingsOf(book, S0);
  const out: LedgerState = {
    version: LEDGER_VERSION,
    book,
    unmanaged: cloneBook(book),
    holdTokens: { x: h.x, y: h.y },
    startTs: ts,
    lastTs: ts,
    S0,
    initialNavUsd: navUsd(book, S0),
    bookFeesEarned: { x: 0, y: 0 },
    unmanagedFeesEarned: { x: 0, y: 0 },
    switches: 0,
  };
  if (opts.v1PoolLraw !== undefined) out.v1PoolLraw = opts.v1PoolLraw;
  return out;
}

export function cloneLedger(l: LedgerState): LedgerState {
  const out: LedgerState = {
    ...l,
    book: cloneBook(l.book),
    unmanaged: cloneBook(l.unmanaged),
    holdTokens: { ...l.holdTokens },
    bookFeesEarned: { ...l.bookFeesEarned },
    unmanagedFeesEarned: { ...l.unmanagedFeesEarned },
  };
  return out;
}

/** Validate a parsed LedgerState (e.g. from book_marks.state_json). Throws on a malformed value. */
export function parseLedgerState(raw: unknown): LedgerState {
  const o = raw as Partial<LedgerState> | null;
  const okBook = (b: unknown): b is BookState => {
    const x = b as Partial<BookState> | null;
    return !!x && typeof x === 'object' && [x.ts, x.hbar, x.usdc, x.feesHbar, x.feesUsdc, x.costsUsd].every((v) => typeof v === 'number' && Number.isFinite(v));
  };
  const okTok = (t: unknown): t is TokenAmounts => !!t && typeof t === 'object' && Number.isFinite((t as TokenAmounts).x) && Number.isFinite((t as TokenAmounts).y);
  if (
    !o ||
    o.version !== LEDGER_VERSION ||
    !okBook(o.book) ||
    !okBook(o.unmanaged) ||
    !okTok(o.holdTokens) ||
    !okTok(o.bookFeesEarned) ||
    !okTok(o.unmanagedFeesEarned) ||
    ![o.startTs, o.lastTs, o.S0, o.initialNavUsd, o.switches].every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    throw new Error('parseLedgerState: not a valid LedgerState');
  }
  return cloneLedger(o as LedgerState);
}

function hasV1(b: BookState): boolean {
  return b.v1 !== undefined && b.v1.L > 0;
}

function accrueOne(book: BookState, swaps: readonly SwapEvent[], v1Vols: readonly number[], v1PoolLraw: number | undefined, r: FeeRates): BookState {
  let out = accrueSwapFees(book, swaps, r.feeRate, r.lpShare);
  if (hasV1(book)) {
    if (v1PoolLraw === undefined || !Number.isFinite(v1PoolLraw)) throw new Error('accrueLedger: a V1 position is held but no pool-160 liquidity (v1PoolLraw) is known');
    out = accrueV1Fees(out, v1Vols, v1PoolLraw, r.v1FeeRate, r.v1LpShare);
  }
  return out;
}

/**
 * Pure: accrue fees on the book AND the unmanaged benchmark for [ledger.lastTs, t1) and set lastTs = t1.
 * Swaps outside the interval are ignored (defensive filter). Returns a new ledger.
 */
export function accrueLedger(ledger: LedgerState, t1: number, data: AccrualData, rates: FeeRates = POOL_FEE_RATES): LedgerState {
  if (!Number.isFinite(t1)) throw new Error(`accrueLedger: t1 must be finite, got ${t1}`);
  if (t1 < ledger.lastTs) throw new Error(`accrueLedger: t1=${t1} is before lastTs=${ledger.lastTs}`);
  const t0 = ledger.lastTs;
  const swaps = data.swaps.filter((s) => s.ts >= t0 && s.ts < t1);
  const v1L = data.v1PoolLraw ?? ledger.v1PoolLraw;
  const out = cloneLedger(ledger);
  const book = accrueOne(ledger.book, swaps, data.v1VolumesUsd, v1L, rates);
  const unm = accrueOne(ledger.unmanaged, swaps, data.v1VolumesUsd, v1L, rates);
  out.bookFeesEarned.x += book.feesHbar - ledger.book.feesHbar;
  out.bookFeesEarned.y += book.feesUsdc - ledger.book.feesUsdc;
  out.unmanagedFeesEarned.x += unm.feesHbar - ledger.unmanaged.feesHbar;
  out.unmanagedFeesEarned.y += unm.feesUsdc - ledger.unmanaged.feesUsdc;
  out.book = { ...book, ts: t1 };
  out.unmanaged = { ...unm, ts: t1 };
  out.lastTs = t1;
  return out;
}

/**
 * Accrue fees over [ledger.lastTs, t1) from a DataSource (pool-9 swaps, pool-160 volumes when a V1
 * position is held). In replay the source clock must already be ≥ t1 (no lookahead).
 */
export async function advanceLedger(ledger: LedgerState, source: DataSource, t1: number, opts: { v1PoolLraw?: number; rates?: FeeRates } = {}): Promise<LedgerState> {
  if (t1 <= ledger.lastTs) return t1 === ledger.lastTs ? cloneLedger(ledger) : accrueLedger(ledger, t1, { swaps: [], v1VolumesUsd: [] });
  const needV1 = hasV1(ledger.book) || hasV1(ledger.unmanaged);
  const [swaps, v1VolumesUsd] = await Promise.all([source.swapsBetween(ledger.lastTs, t1), needV1 ? source.v1VolumesBetween(ledger.lastTs, t1) : Promise.resolve([] as number[])]);
  const data: AccrualData = { swaps, v1VolumesUsd };
  if (opts.v1PoolLraw !== undefined) data.v1PoolLraw = opts.v1PoolLraw;
  return accrueLedger(ledger, t1, data, opts.rates ?? POOL_FEE_RATES);
}

/** Record the latest pool-160 raw liquidity (from a market snapshot). */
export function withV1PoolLraw(ledger: LedgerState, v1PoolLraw: number): LedgerState {
  if (!(v1PoolLraw >= 0) || !Number.isFinite(v1PoolLraw)) return ledger;
  return { ...cloneLedger(ledger), v1PoolLraw };
}

/** V2 range active at S by the fee rule (tickLower ≤ tick(S) < tickUpper). */
export function v2InRange(v2: V2Pos, S: number): boolean {
  return tickInRange(tickForS(S), v2TickRange(v2));
}

/** In-range status of a book at S: V2 → fee rule; V1 only → true; no position → null. */
export function bookInRange(book: BookState, S: number): boolean | null {
  if (book.v2 && book.v2.L > 0) return v2InRange(book.v2, S);
  if (hasV1(book)) return true;
  return null;
}

/** Mark the book and both benchmarks at price S (no fee accrual: call accrueLedger/advanceLedger first). */
export function markLedger(ledger: LedgerState, S: number, ts: number): LedgerMark {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`markLedger: S must be a positive price, got ${S}`);
  const nav = navUsd(ledger.book, S);
  const hold = ledger.holdTokens.x * S + ledger.holdTokens.y;
  const unm = navUsd(ledger.unmanaged, S);
  return {
    ts,
    S,
    navUsd: nav,
    holdNavUsd: hold,
    unmanagedNavUsd: unm,
    feesUsd: ledger.bookFeesEarned.x * S + ledger.bookFeesEarned.y,
    unmanagedFeesUsd: ledger.unmanagedFeesEarned.x * S + ledger.unmanagedFeesEarned.y,
    costsUsd: ledger.book.costsUsd,
    inRange: bookInRange(ledger.book, S),
    excessVsHoldUsd: nav - hold,
    excessVsUnmanagedUsd: nav - unm,
  };
}

/**
 * Replace the book with an engine target state (already net of transition costs; accrued fees already
 * moved to idle by the target). Benchmarks are untouched. Cumulative costs are the target's costsUsd,
 * which must not be below the book's (costs only accumulate).
 */
export function applyTarget(ledger: LedgerState, target: BookState, ts: number): LedgerState {
  if (target.costsUsd + 1e-9 < ledger.book.costsUsd) {
    throw new Error(`applyTarget: target costsUsd ${target.costsUsd} < book costsUsd ${ledger.book.costsUsd} (target was not built from this book)`);
  }
  if (ts < ledger.lastTs) throw new Error(`applyTarget: ts=${ts} is before lastTs=${ledger.lastTs}`);
  const out = cloneLedger(ledger);
  out.book = { ...cloneBook(target), ts };
  out.switches += 1;
  return out;
}
