/**
 * EARNING MODE paper ledger (MAINNET SHADOW, PAPER): ONE pot across the registered pools, kept on the real mainnet
 * path with the realized valuation of src/earn/valuation.ts, and the SAME two benchmarks as the base agent.
 *
 *   book       — the managed pot (PortfolioState); changes only through `applyPortfolioTarget` (an earning-engine
 *                target state, transition costs already deducted from its tokens).
 *   base       — a base LedgerState (src/book/ledger.ts) used ONLY for the benchmarks: its `unmanaged` (the starting
 *                ±5% pool-9 position, never touched, accruing pool-9 fees) and `holdTokens` (the starting tokens, held).
 *                It is advanced in lock-step with the pot through the base `accrueLedger` on the pool-9 swaps / V160
 *                volumes of the same interval, so base and earning runs on the same window report IDENTICAL benchmarks.
 *                `base.book` is never rebalanced here (a frozen copy of the start, unused).
 *   holdTokens — the base hold benchmark in asset form (HBAR = base.holdTokens.x, USDC = base.holdTokens.y).
 *
 * Start: the pot = portfolioFromBook(initialPosition(S0, ts, nav, width)) — the base agent's D1 start ($2,000 in a
 * ±5% pool-9 range at S0), so earning and base runs start identical. Idle HBAR is staked by default.
 *
 * Accrued rewards stay in pot.accrued (counted in NAV at mark prices) until a target state moves them; lifetime
 * earned tokens are tallied separately (`earned`) and marked at the mark prices (estimate: collected tokens are
 * revalued at the mark rather than at collection).
 *
 * The ledger remembers the V2 pool state after the last swap seen (`v2State`, the LARI state in force at the start
 * of the next interval) and the latest V1 pool data (`v1`: pool L, LP supply, staked LP) as fallbacks when an
 * interval's realized data lacks them. Everything is pure and JSON-serializable.
 */
import { accrueLedger, cloneLedger, DEFAULT_BOOK_NAV_USD, DEFAULT_BOOK_WIDTH_PCT, initLedger, markLedger, parseLedgerState, withV1PoolLraw, type LedgerState } from '../book/ledger.ts';
import { ASSETS, DEFAULT_MANDATE, POOL_FAMILY, type AssetAmounts, type Mandate, type MandateCheck, type PoolKey, type PoolPosition, type PortfolioDataSource, type PortfolioMarket, type PortfolioState, type RealizedPortfolioMarket, type V1PoolKey, type V2PoolKey } from './contract.ts';
import { addAssets, clonePortfolio, mandateCheck, navUsd, portfolioFromBook, positionAmounts, priceOf, valueUsd } from './portfolio.ts';
import { accrueRealized, addEarned, emptyEarned, v2ActiveAt, type AccrueOptions, type Earned, type RealizedPortfolioMarketExt, type V2SwapState } from './valuation.ts';

export const PORTFOLIO_LEDGER_VERSION = 1 as const;

export interface V1PoolMemory {
  poolLraw?: number;
  lpSupplyRaw?: number;
  stakedLpRaw?: number;
}

export interface PortfolioLedgerState {
  version: typeof PORTFOLIO_LEDGER_VERSION;
  /** The managed pot. */
  book: PortfolioState;
  /** Base ledger used ONLY for the benchmarks (unmanaged ±5% pool-9 position + holdTokens), kept in lock-step. */
  base: LedgerState;
  /** Hold benchmark tokens (= base.holdTokens). */
  holdTokens: AssetAmounts;
  startTs: number;
  /** Accrued for data with ts < lastTs. */
  lastTs: number;
  S0: number;
  R0: number;
  initialNavUsd: number;
  /** Lifetime earned tokens (uncollected + already moved to idle). */
  earned: Earned;
  /** Number of applied switches. */
  switches: number;
  mandate: Mandate;
  /** Latest known V1 pool data (fallbacks for intervals without it). */
  v1?: Partial<Record<V1PoolKey, V1PoolMemory>>;
  /** State after the last swap seen per V2 pool (LARI state in force at the next interval's start). */
  v2State?: Partial<Record<V2PoolKey, V2SwapState>>;
  /**
   * Lifetime fees / incentives tokens per pool (the per-pool split of `earned`; reporting only — attribution by pool).
   * Absent in ledgers written before it existed (then the split is unknown, `earned` is still complete).
   */
  earnedByPool?: Partial<Record<PoolKey, { fees: AssetAmounts; incentives: AssetAmounts }>>;
}

export interface InitPortfolioLedgerOptions {
  navUsd?: number;
  widthPct?: number;
  /** Pool-160 raw liquidity (as for the base ledger). */
  v1PoolLraw?: number;
  mandate?: Mandate;
  stakeIdleHbar?: boolean;
}

export interface PortfolioLedgerMark {
  ts: number;
  S: number;
  R: number;
  navUsd: number;
  holdNavUsd: number;
  unmanagedNavUsd: number;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number;
  /** Lifetime fees / incentives / staking of the pot at (S, R) (estimate, see module doc). */
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  /** Lifetime pool-9 fees of the unmanaged benchmark at S (= the base mark's unmanagedFeesUsd). */
  unmanagedFeesUsd: number;
  /** Cumulative transition costs paid by the pot. */
  costsUsd: number;
  mandate: MandateCheck;
  /** Per held pool: V2 active at the mark price by the fee rule (V1: always true) and the position value. */
  positions: Partial<Record<PoolKey, { inRange: boolean; valueUsd: number }>>;
}

function holdAssets(base: LedgerState): AssetAmounts {
  return { USDC: base.holdTokens.y, HBAR: base.holdTokens.x, SAUCE: 0 };
}

/** A fresh earning ledger: the pot = the base agent's D1 start; benchmarks = the base ledger's. */
export function initPortfolioLedger(S0: number, R0: number, ts: number, opts: InitPortfolioLedgerOptions = {}): PortfolioLedgerState {
  if (!(R0 > 0) || !Number.isFinite(R0)) throw new Error(`initPortfolioLedger: R0 must be a positive price, got ${R0}`);
  const baseOpts: { navUsd: number; widthPct: number; v1PoolLraw?: number } = { navUsd: opts.navUsd ?? DEFAULT_BOOK_NAV_USD, widthPct: opts.widthPct ?? DEFAULT_BOOK_WIDTH_PCT };
  if (opts.v1PoolLraw !== undefined) baseOpts.v1PoolLraw = opts.v1PoolLraw;
  const base = initLedger(S0, ts, baseOpts);
  const book = portfolioFromBook(base.book, opts.stakeIdleHbar ?? true);
  const out: PortfolioLedgerState = {
    version: PORTFOLIO_LEDGER_VERSION,
    book,
    base,
    holdTokens: holdAssets(base),
    startTs: ts,
    lastTs: ts,
    S0,
    R0,
    initialNavUsd: navUsd(book, S0, R0),
    earned: emptyEarned(),
    switches: 0,
    mandate: { ...(opts.mandate ?? DEFAULT_MANDATE) },
  };
  if (opts.v1PoolLraw !== undefined) out.v1 = { 'v1:160': { poolLraw: opts.v1PoolLraw } };
  return out;
}

/**
 * Seed the ledger's V2 pool states (the LARI state in force at `t`: tick + active liquidity after the last swap before
 * t, per V2 pool) from realized data that ends at t (e.g. [t − 1 day, t)) — known at t, no lookahead. A pool that
 * already has a state is left alone. Without it the ledger accrues no LARI for a pool until that pool's first swap
 * after the start (pool 2 trades sparsely). The agent loop and the replay baselines seed identically.
 */
export function seedV2StateFromRealized(ledger: PortfolioLedgerState, rm: Pick<RealizedPortfolioMarket, 'swaps'>, t: number): PortfolioLedgerState {
  const v2State: NonNullable<PortfolioLedgerState['v2State']> = { ...(ledger.v2State ?? {}) };
  for (const k of ['v2:9', 'v2:2'] as const) {
    const sw = (rm.swaps[k] ?? []).filter((x) => x.ts < t);
    let last = sw[0];
    for (const x of sw) if (last === undefined || x.ts >= last.ts) last = x;
    if (last && v2State[k] === undefined) v2State[k] = { tick: last.tick, liquidity: last.liquidity, ts: last.ts };
  }
  return { ...ledger, v2State };
}

function cloneEarned(e: Earned): Earned {
  return { fees: { ...e.fees }, incentives: { ...e.incentives }, stakingHbar: e.stakingHbar };
}

export function clonePortfolioLedger(l: PortfolioLedgerState): PortfolioLedgerState {
  const out: PortfolioLedgerState = {
    version: l.version,
    book: clonePortfolio(l.book),
    base: cloneLedger(l.base),
    holdTokens: { ...l.holdTokens },
    startTs: l.startTs,
    lastTs: l.lastTs,
    S0: l.S0,
    R0: l.R0,
    initialNavUsd: l.initialNavUsd,
    earned: cloneEarned(l.earned),
    switches: l.switches,
    mandate: { ...l.mandate },
  };
  if (l.v1) {
    out.v1 = {};
    for (const [k, v] of Object.entries(l.v1) as Array<[V1PoolKey, V1PoolMemory | undefined]>) if (v) out.v1[k] = { ...v };
  }
  if (l.v2State) {
    out.v2State = {};
    for (const [k, v] of Object.entries(l.v2State) as Array<[V2PoolKey, V2SwapState | undefined]>) if (v) out.v2State[k] = { ...v };
  }
  if (l.earnedByPool) {
    out.earnedByPool = {};
    for (const [k, v] of Object.entries(l.earnedByPool) as Array<[PoolKey, { fees: AssetAmounts; incentives: AssetAmounts } | undefined]>) if (v) out.earnedByPool[k] = { fees: { ...v.fees }, incentives: { ...v.incentives } };
  }
  return out;
}

/** Record the latest V1 pool data (e.g. from a portfolioMarket snapshot). Pool 160's L also feeds the base ledger. */
export function withV1Snapshot(ledger: PortfolioLedgerState, pool: V1PoolKey, data: V1PoolMemory): PortfolioLedgerState {
  const out = clonePortfolioLedger(ledger);
  const cur: V1PoolMemory = { ...(out.v1?.[pool] ?? {}) };
  const ok = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x >= 0;
  if (ok(data.poolLraw)) cur.poolLraw = data.poolLraw;
  if (ok(data.lpSupplyRaw) && data.lpSupplyRaw > 0) cur.lpSupplyRaw = data.lpSupplyRaw; // 0 = unknown
  if (ok(data.stakedLpRaw)) cur.stakedLpRaw = data.stakedLpRaw;
  out.v1 = { ...(out.v1 ?? {}), [pool]: cur };
  if (pool === 'v1:160' && ok(data.poolLraw)) out.base = withV1PoolLraw(out.base, data.poolLraw);
  return out;
}

/**
 * Record the V1 pool data of a decision-time market snapshot (pool L, LP supply, staked LP of v1:160 and v1:156)
 * as accrual fallbacks — the realized data of an interval may lack the LP supply needed for the exact farm share.
 * Non-positive LP supplies (unknown) are ignored.
 */
export function withPortfolioMarket(ledger: PortfolioLedgerState, market: Pick<PortfolioMarket, 'base' | 'v160' | 'v156'>): PortfolioLedgerState {
  const lp = (x: number) => (x > 0 ? x : undefined);
  const d160: V1PoolMemory = { poolLraw: market.base.v1.poolLraw, stakedLpRaw: market.v160.stakedLpRaw };
  const s160 = lp(market.v160.lpSupplyRaw);
  if (s160 !== undefined) d160.lpSupplyRaw = s160;
  const d156: V1PoolMemory = { poolLraw: market.v156.poolLraw, stakedLpRaw: market.v156.stakedLpRaw };
  const s156 = lp(market.v156.lpSupplyRaw);
  if (s156 !== undefined) d156.lpSupplyRaw = s156;
  return withV1Snapshot(withV1Snapshot(ledger, 'v1:160', d160), 'v1:156', d156);
}

function fallbacks(ledger: PortfolioLedgerState): AccrueOptions {
  const o: Required<AccrueOptions> = { v2StateAtT0: { ...(ledger.v2State ?? {}) }, v1PoolLraw: {}, v1LpSupplyRaw: {}, v1StakedLpRaw: {} };
  for (const [k, v] of Object.entries(ledger.v1 ?? {}) as Array<[V1PoolKey, V1PoolMemory | undefined]>) {
    if (!v) continue;
    if (v.poolLraw !== undefined) o.v1PoolLraw[k] = v.poolLraw;
    if (v.lpSupplyRaw !== undefined) o.v1LpSupplyRaw[k] = v.lpSupplyRaw;
    if (v.stakedLpRaw !== undefined) o.v1StakedLpRaw[k] = v.stakedLpRaw;
  }
  return o;
}

export interface PortfolioAccrual {
  ledger: PortfolioLedgerState;
  /** Tokens earned by the pot in this interval. */
  earned: Earned;
  warnings: string[];
}

/**
 * Pure: accrue the pot (fees, incentives, staking) AND the base benchmark ledger (pool-9 swaps, V160 volumes of
 * `rm`) over [ledger.lastTs, rm.t1) and set lastTs = rm.t1. `rm.t0` must equal ledger.lastTs (no gaps, no overlap).
 */
export function accruePortfolioLedgerDetailed(ledger: PortfolioLedgerState, rm: RealizedPortfolioMarket): PortfolioAccrual {
  if (rm.t0 !== ledger.lastTs) throw new Error(`accruePortfolioLedger: realized data starts at ${rm.t0}, ledger lastTs is ${ledger.lastTs}`);
  if (!Number.isFinite(rm.t1) || rm.t1 < rm.t0) throw new Error(`accruePortfolioLedger: invalid t1 ${rm.t1}`);
  const acc = accrueRealized(ledger.book, rm, fallbacks(ledger));
  const out = clonePortfolioLedger(ledger);
  const baseData: { swaps: NonNullable<RealizedPortfolioMarket['swaps']['v2:9']>; v1VolumesUsd: number[]; v1PoolLraw?: number } = {
    swaps: rm.swaps['v2:9'] ?? [],
    v1VolumesUsd: rm.v1VolumesUsd['v1:160'] ?? [],
  };
  const l160 = rm.v1PoolLraw['v1:160'];
  if (l160 !== undefined) baseData.v1PoolLraw = l160;
  out.base = accrueLedger(ledger.base, rm.t1, baseData);
  out.book = acc.pot;
  out.earned = addEarned(ledger.earned, acc.earned);
  const byPool: NonNullable<PortfolioLedgerState['earnedByPool']> = { ...(out.earnedByPool ?? {}) };
  for (const [k, v] of Object.entries(acc.byPool) as Array<[PoolKey, { fees: AssetAmounts; incentives: AssetAmounts } | undefined]>) {
    if (!v) continue;
    const cur = byPool[k] ?? { fees: { USDC: 0, HBAR: 0, SAUCE: 0 }, incentives: { USDC: 0, HBAR: 0, SAUCE: 0 } };
    byPool[k] = { fees: addAssets(cur.fees, v.fees), incentives: addAssets(cur.incentives, v.incentives) };
  }
  out.earnedByPool = byPool;
  out.lastTs = rm.t1;
  out.v2State = { ...(out.v2State ?? {}), ...acc.lastV2State };
  // Remember the interval's V1 pool data for the next intervals.
  const ext = rm as RealizedPortfolioMarketExt;
  let withV1 = out;
  for (const k of ['v1:160', 'v1:156'] as const) {
    const d: V1PoolMemory = {};
    const pl = rm.v1PoolLraw[k];
    const ls = ext.v1LpSupplyRaw?.[k];
    const sl = rm.v1StakedLpRaw[k];
    if (pl !== undefined) d.poolLraw = pl;
    if (ls !== undefined) d.lpSupplyRaw = ls;
    if (sl !== undefined) d.stakedLpRaw = sl;
    if (Object.keys(d).length > 0) withV1 = withV1Snapshot(withV1, k, d);
  }
  return { ledger: withV1, earned: acc.earned, warnings: acc.warnings };
}

/** Pure: see accruePortfolioLedgerDetailed (returns the ledger only). */
export function accruePortfolioLedger(ledger: PortfolioLedgerState, rm: RealizedPortfolioMarket): PortfolioLedgerState {
  return accruePortfolioLedgerDetailed(ledger, rm).ledger;
}

/**
 * Accrue over [ledger.lastTs, t1) from an earning data source (`realizedBetween`). In replay the source clock must
 * already be ≥ t1 (no lookahead). t1 = lastTs → unchanged copy; t1 < lastTs → error.
 */
export async function advancePortfolioLedger(ledger: PortfolioLedgerState, source: PortfolioDataSource, t1: number): Promise<PortfolioLedgerState> {
  if (!Number.isFinite(t1)) throw new Error(`advancePortfolioLedger: t1 must be finite, got ${t1}`);
  if (t1 < ledger.lastTs) throw new Error(`advancePortfolioLedger: t1=${t1} is before lastTs=${ledger.lastTs}`);
  if (t1 === ledger.lastTs) return clonePortfolioLedger(ledger);
  const rm = await source.realizedBetween(ledger.lastTs, t1);
  return accruePortfolioLedger(ledger, rm);
}

function positionInRange(p: PoolPosition, S: number, R: number): boolean {
  if (p.kind === 'V1') return true;
  return v2ActiveAt(p, priceOf(p.pool, S, R));
}

/** Mark the pot and both benchmarks at (S, R) (no accrual: accrue/advance first). */
export function markPortfolioLedger(ledger: PortfolioLedgerState, S: number, R: number, ts: number): PortfolioLedgerMark {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`markPortfolioLedger: S must be a positive price, got ${S}`);
  if (!(R > 0) || !Number.isFinite(R)) throw new Error(`markPortfolioLedger: R must be a positive price, got ${R}`);
  const nav = navUsd(ledger.book, S, R);
  const bm = markLedger(ledger.base, S, ts);
  const hold = valueUsd(ledger.holdTokens, S, R);
  const positions: PortfolioLedgerMark['positions'] = {};
  for (const p of ledger.book.positions) positions[p.pool] = { inRange: positionInRange(p, S, R), valueUsd: valueUsd(positionAmounts(p, S, R), S, R) };
  return {
    ts,
    S,
    R,
    navUsd: nav,
    holdNavUsd: hold,
    unmanagedNavUsd: bm.unmanagedNavUsd,
    excessVsHoldUsd: nav - hold,
    excessVsUnmanagedUsd: nav - bm.unmanagedNavUsd,
    feesUsd: valueUsd(ledger.earned.fees, S, R),
    incentivesUsd: valueUsd(ledger.earned.incentives, S, R),
    stakingUsd: ledger.earned.stakingHbar * S,
    unmanagedFeesUsd: bm.unmanagedFeesUsd,
    costsUsd: ledger.book.costsUsd,
    mandate: mandateCheck(ledger.book, S, R, ledger.mandate),
    positions,
  };
}

/**
 * Replace the pot with an earning-engine target state (net of transition costs). Benchmarks are untouched.
 * The target's cumulative costs must not be below the pot's (costs only accumulate).
 */
export function applyPortfolioTarget(ledger: PortfolioLedgerState, target: PortfolioState, ts: number): PortfolioLedgerState {
  if (target.costsUsd + 1e-9 < ledger.book.costsUsd) {
    throw new Error(`applyPortfolioTarget: target costsUsd ${target.costsUsd} < pot costsUsd ${ledger.book.costsUsd} (target was not built from this pot)`);
  }
  if (ts < ledger.lastTs) throw new Error(`applyPortfolioTarget: ts=${ts} is before lastTs=${ledger.lastTs}`);
  assertPortfolio(target, 'target');
  const out = clonePortfolioLedger(ledger);
  out.book = { ...clonePortfolio(target), ts };
  out.switches += 1;
  return out;
}

// ───────────────────────────── validation ─────────────────────────────

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function okAssets(a: unknown): a is AssetAmounts {
  return isObj(a) && ASSETS.every((k) => fin(a[k]));
}

function okPosition(p: unknown): p is PoolPosition {
  if (!isObj(p) || typeof p.pool !== 'string' || !(p.pool in POOL_FAMILY)) return false;
  const v2 = p.pool.startsWith('v2:');
  if (v2) return p.kind === 'V2' && fin(p.Pa) && fin(p.Pb) && p.Pa > 0 && p.Pb > p.Pa && fin(p.L) && p.L >= 0;
  return p.kind === 'V1' && fin(p.L) && p.L >= 0 && typeof p.staked === 'boolean';
}

function assertPortfolio(b: unknown, what: string): asserts b is PortfolioState {
  if (!isObj(b) || !fin(b.ts) || !okAssets(b.idle) || !okAssets(b.accrued) || !fin(b.costsUsd) || typeof b.stakeIdleHbar !== 'boolean' || !Array.isArray(b.positions)) {
    throw new Error(`${what}: not a valid PortfolioState`);
  }
  const seen = new Set<string>();
  for (const p of b.positions) {
    if (!okPosition(p)) throw new Error(`${what}: invalid position ${JSON.stringify(p)}`);
    if (seen.has(p.pool)) throw new Error(`${what}: more than one position in ${p.pool}`);
    seen.add(p.pool);
  }
}

function okMandate(m: unknown): m is Mandate {
  return isObj(m) && fin(m.usdTarget) && fin(m.usdBand) && fin(m.sauceCap) && m.usdBand >= 0 && m.sauceCap >= 0;
}

function okEarned(e: unknown): e is Earned {
  return isObj(e) && okAssets(e.fees) && okAssets(e.incentives) && fin(e.stakingHbar);
}

/** Validate a parsed PortfolioLedgerState (e.g. from a snapshot's state_json). Throws on a malformed value. */
export function parsePortfolioLedgerState(raw: unknown): PortfolioLedgerState {
  const o = raw as Record<string, unknown> | null;
  if (!isObj(o) || o.version !== PORTFOLIO_LEDGER_VERSION) throw new Error('parsePortfolioLedgerState: not a PortfolioLedgerState v1');
  assertPortfolio(o.book, 'parsePortfolioLedgerState: book');
  const base = parseLedgerState(o.base);
  if (!okAssets(o.holdTokens) || !okEarned(o.earned) || !okMandate(o.mandate)) throw new Error('parsePortfolioLedgerState: invalid holdTokens / earned / mandate');
  if (![o.startTs, o.lastTs, o.S0, o.R0, o.initialNavUsd, o.switches].every(fin)) throw new Error('parsePortfolioLedgerState: invalid scalar field');
  if (base.lastTs !== o.lastTs) throw new Error(`parsePortfolioLedgerState: base ledger lastTs ${base.lastTs} != ${String(o.lastTs)} (not in lock-step)`);
  if (o.v1 !== undefined) {
    if (!isObj(o.v1)) throw new Error('parsePortfolioLedgerState: invalid v1');
    for (const [k, v] of Object.entries(o.v1)) {
      if (k !== 'v1:160' && k !== 'v1:156') throw new Error(`parsePortfolioLedgerState: unknown V1 pool ${k}`);
      if (!isObj(v) || !['poolLraw', 'lpSupplyRaw', 'stakedLpRaw'].every((f) => v[f] === undefined || fin(v[f]))) throw new Error(`parsePortfolioLedgerState: invalid v1 ${k}`);
    }
  }
  if (o.v2State !== undefined) {
    if (!isObj(o.v2State)) throw new Error('parsePortfolioLedgerState: invalid v2State');
    for (const [k, v] of Object.entries(o.v2State)) {
      if (k !== 'v2:9' && k !== 'v2:2') throw new Error(`parsePortfolioLedgerState: unknown V2 pool ${k}`);
      if (!isObj(v) || !fin(v.tick) || typeof v.liquidity !== 'string' || !Number.isFinite(Number(v.liquidity)) || (v.ts !== undefined && !fin(v.ts))) {
        throw new Error(`parsePortfolioLedgerState: invalid v2State ${k}`);
      }
    }
  }
  if (o.earnedByPool !== undefined) {
    if (!isObj(o.earnedByPool)) throw new Error('parsePortfolioLedgerState: invalid earnedByPool');
    for (const [k, v] of Object.entries(o.earnedByPool)) {
      if (!(k in POOL_FAMILY) || !isObj(v) || !okAssets(v.fees) || !okAssets(v.incentives)) throw new Error(`parsePortfolioLedgerState: invalid earnedByPool ${k}`);
    }
  }
  return clonePortfolioLedger({ ...(o as unknown as PortfolioLedgerState), base });
}
