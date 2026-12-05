/**
 * REPLAY baselines (PRD §5 "Replay baselines"): static strategies valued on the SAME real path with the
 * SAME primitives as the agent's book — `initLedger` / `initialPosition` for the D1 start, per-swap fee
 * accrual (`accrueSwapFees`), V1 fees on realized pool-160 volume (`accrueV1Fees`), `targetStateFor` +
 * `DEFAULT_COSTS` for every mint / re-centre (gas, protocol mint fee, approvals, swap fee + impact) and
 * `navUsd` / `bookInRange` for marks. There is no second valuation model.
 *
 *   hold              the initial token amounts of the D1 position, held (= ledger.holdTokens).
 *   unmanaged_w5      the D1 start: $NAV in a ±5% range centred on S0, minted by the human setup script
 *                     (no costs), never touched (= ledger.unmanaged).
 *   static_v2_w5      ±5% minted at the window start FROM THE HOLD TOKENS, entry costs paid, never touched
 *                     (≈ unmanaged minus the mint costs).
 *   static_v2_w10     same with ±10%.
 *   static_v1_full    pool-160 full-range LP minted from the hold tokens (V1 add + approval + 50/50 swap).
 *   naive_recenter_w5 starts as the D1 position; at every 5-minute check (realized price = last swap before
 *                     t, fee-rule tick check) an out-of-range book is re-centred to ±5% around S, paying
 *                     the engine's transition costs (exit, mint, mint fee, approval, rebalancing swap).
 *
 * Fee accrual runs on 5-minute intervals [t, t+300) exactly as the ledger does between cycles; the pool-160
 * raw liquidity for V1 fees is the value known at the start of each hour (the loop refreshes it from the
 * hourly market snapshot). Marks: every `markSec` from the start and at the window end.
 */
import { bookInRange, initLedger, POOL_FEE_RATES, type FeeRates } from '../book/ledger.ts';
import type { DataSource } from '../data/source.ts';
import { cloneBook, targetStateFor } from '../engine/candidates.ts';
import { navUsd, valueV1, valueV2 } from '../engine/clmm.ts';
import type { BookState, Candidate, CostModel, EngineParams } from '../engine/contract.ts';
import { DEFAULT_COSTS } from '../engine/costs.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import { accrueSwapFees, accrueV1Fees } from '../engine/valuation.ts';
import { computeMetrics, type NavPoint, type StrategyMetrics } from './metrics.ts';

export const BASELINE_NAMES = ['hold', 'unmanaged_w5', 'static_v2_w5', 'static_v2_w10', 'static_v1_full', 'naive_recenter_w5'] as const;
export type BaselineName = (typeof BASELINE_NAMES)[number];

export const BASELINE_DESCRIPTIONS: Record<BaselineName, string> = {
  hold: 'Hold the initial token amounts',
  unmanaged_w5: 'Unmanaged ±5% (D1 start, never touched, no entry cost)',
  static_v2_w5: 'Static V2 ±5% minted at window start (entry costs), never touched',
  static_v2_w10: 'Static V2 ±10% minted at window start (entry costs), never touched',
  static_v1_full: 'Static V1 full range minted at window start (entry costs), never touched',
  naive_recenter_w5: 'Naive: re-centre ±5% whenever out of range (5-min checks, engine transition costs)',
};

export interface BaselineOptions {
  source: DataSource;
  /** Replay clock (moved to each step end before reading: no lookahead). Default: the source if it has setNow. */
  clock?: { setNow(t: number): void } | null;
  start: number;
  end: number;
  navUsd?: number;
  widthPct?: number;
  costs?: CostModel;
  /** Engine params for targetStateFor (reserve floor forced to 0: baselines deploy everything). */
  params?: EngineParams;
  checkSec?: number;
  markSec?: number;
  rates?: FeeRates;
  /** Pool-160 raw liquidity known at t (required for the V1 baseline). */
  v1PoolLrawAt?: (t: number) => number;
  /** Subset of baselines to compute (default all). */
  only?: readonly BaselineName[];
}

export interface BaselineResult {
  name: BaselineName;
  description: string;
  points: NavPoint[];
  metrics: StrategyMetrics;
  /** Entry cost paid at the start (static mints) and re-centre count (naive). */
  entryCostUsd: number;
}

interface StratState {
  name: BaselineName;
  book: BookState;
  feesX: number;
  feesY: number;
  switches: number;
  turnoverUsd: number;
  recenterWidth?: number;
  entryCostUsd: number;
  points: NavPoint[];
}

function positionsValue(book: BookState, S: number): number {
  let v = 0;
  if (book.v2 && book.v2.L > 0) v += valueV2(book.v2, S);
  if (book.v1 && book.v1.L > 0) v += valueV1(book.v1, S);
  return v;
}

function hasV1(b: BookState): boolean {
  return b.v1 !== undefined && b.v1.L > 0;
}

function widthId(w: number): string {
  return String(Number((w * 100).toFixed(4)));
}

export function v2Candidate(widthPct: number): Candidate {
  return { id: `V2_W${widthId(widthPct)}_F100`, kind: 'V2_RANGE', widthPct, deployFraction: 1, description: `baseline V2 ±${widthId(widthPct)}%` };
}

export const V1_FULL_CANDIDATE: Candidate = { id: 'V1_FULL_F100', kind: 'V1_FULL', deployFraction: 1, description: 'baseline V1 full range' };

function hasSetNow(x: unknown): x is { setNow(t: number): void } {
  return !!x && typeof (x as { setNow?: unknown }).setNow === 'function';
}

/**
 * Compute the baselines over [start, end] on the source's realized path. Every strategy starts with the
 * same $navUsd as the agent's D1 book at S0 = priceAt(start).
 */
export async function computeBaselines(o: BaselineOptions): Promise<BaselineResult[]> {
  const { source, start, end } = o;
  if (!(end > start)) throw new Error(`computeBaselines: end ${end} must be after start ${start}`);
  const clock = o.clock === null ? null : (o.clock ?? (hasSetNow(source) ? source : null));
  const costs = o.costs ?? DEFAULT_COSTS;
  const params: EngineParams = { ...(o.params ?? DEFAULT_PARAMS), reserveFloorUsd: 0 };
  const checkSec = o.checkSec ?? 300;
  const markSec = o.markSec ?? 3600;
  const rates = o.rates ?? POOL_FEE_RATES;
  const width = o.widthPct ?? 0.05;
  const only = new Set<BaselineName>(o.only ?? BASELINE_NAMES);

  clock?.setNow(start);
  const S0 = await source.priceAt(start);
  const ledger = initLedger(S0, start, { navUsd: o.navUsd ?? 2000, widthPct: width });
  const hold = ledger.holdTokens;
  const tokens: BookState = { ts: start, hbar: hold.x, usdc: hold.y, feesHbar: 0, feesUsdc: 0, costsUsd: 0 };

  const mk = (name: BaselineName, book: BookState, extra: Partial<StratState> = {}): StratState => ({
    name,
    book: cloneBook(book),
    feesX: 0,
    feesY: 0,
    switches: 0,
    turnoverUsd: 0,
    entryCostUsd: 0,
    points: [],
    ...extra,
  });
  const minted = (name: BaselineName, c: Candidate): StratState => {
    const r = targetStateFor(c, tokens, S0, params, costs, S0);
    if (!r.feasible) throw new Error(`computeBaselines: ${name} infeasible at the start (${r.reason ?? 'unknown'})`);
    return mk(name, { ...r.state, ts: start }, { switches: 1, turnoverUsd: r.deployedUsd, entryCostUsd: r.costUsd });
  };

  const strats: StratState[] = [];
  if (only.has('hold')) strats.push(mk('hold', tokens));
  if (only.has('unmanaged_w5')) strats.push(mk('unmanaged_w5', ledger.unmanaged));
  if (only.has('static_v2_w5')) strats.push(minted('static_v2_w5', v2Candidate(0.05)));
  if (only.has('static_v2_w10')) strats.push(minted('static_v2_w10', v2Candidate(0.1)));
  if (only.has('static_v1_full')) {
    if (!o.v1PoolLrawAt) throw new Error('computeBaselines: static_v1_full needs v1PoolLrawAt');
    strats.push(minted('static_v1_full', V1_FULL_CANDIDATE));
  }
  if (only.has('naive_recenter_w5')) strats.push(mk('naive_recenter_w5', ledger.book, { recenterWidth: width }));
  const needV1 = strats.some((s) => hasV1(s.book));

  const holdNav = (S: number) => hold.x * S + hold.y;
  const mark = (s: StratState, ts: number, S: number): void => {
    s.points.push({
      ts,
      S,
      navUsd: navUsd(s.book, S),
      holdNavUsd: holdNav(S),
      feesUsd: s.feesX * S + s.feesY,
      costsUsd: s.book.costsUsd,
      inRange: bookInRange(s.book, S),
      switches: s.switches,
      turnoverUsd: s.turnoverUsd,
    });
  };
  // Static mints happen AT the start: a pre-mint point (the initial tokens, no cost) precedes the
  // post-mint mark so the entry cost shows in the first day's excess and in the drawdown.
  const init = navUsd(ledger.book, S0);
  for (const s of strats) {
    if (s.switches > 0) s.points.push({ ts: start, S: S0, navUsd: init, holdNavUsd: holdNav(S0), feesUsd: 0, costsUsd: 0, inRange: null, switches: 0, turnoverUsd: 0 });
    mark(s, start, S0);
  }

  let v1L: number | undefined;
  let v1Hour = Number.NaN;
  for (let t = start; t < end; t += checkSec) {
    const t1 = Math.min(t + checkSec, end);
    clock?.setNow(t1);
    if (needV1) {
      const hourStart = start + Math.floor((t - start) / markSec) * markSec;
      if (hourStart !== v1Hour) {
        v1Hour = hourStart;
        v1L = (o.v1PoolLrawAt as (t: number) => number)(hourStart);
      }
    }
    const [swaps, v1Vols] = await Promise.all([source.swapsBetween(t, t1), needV1 ? source.v1VolumesBetween(t, t1) : Promise.resolve([] as number[])]);
    const sw = swaps.filter((x) => x.ts >= t && x.ts < t1);
    for (const s of strats) {
      let b = accrueSwapFees(s.book, sw, rates.feeRate, rates.lpShare);
      if (hasV1(b)) b = accrueV1Fees(b, v1Vols, v1L as number, rates.v1FeeRate, rates.v1LpShare);
      s.feesX += b.feesHbar - s.book.feesHbar;
      s.feesY += b.feesUsdc - s.book.feesUsdc;
      s.book = { ...b, ts: t1 };
    }
    const S = await source.priceAt(t1);
    for (const s of strats) {
      if (s.recenterWidth === undefined) continue;
      if (bookInRange(s.book, S) !== false) continue;
      const r = targetStateFor(v2Candidate(s.recenterWidth), s.book, S, params, costs, S);
      if (!r.feasible) continue; // cannot pay the costs: stays out of range
      s.turnoverUsd += positionsValue(s.book, S) + r.deployedUsd;
      s.switches += 1;
      s.book = { ...r.state, ts: t1 };
    }
    const isMark = (t1 - start) % markSec === 0 || t1 === end;
    if (isMark) for (const s of strats) mark(s, t1, S);
  }

  const unmanaged = strats.find((s) => s.name === 'unmanaged_w5');
  const unmAt = unmanaged ? new Map(unmanaged.points.map((p) => [p.ts, p.navUsd])) : null;
  return strats.map((s) => ({
    name: s.name,
    description: BASELINE_DESCRIPTIONS[s.name],
    points: s.points,
    metrics: computeMetrics(s.points, { initialNavUsd: init, ...(unmAt ? { unmanagedNavAt: (ts: number) => unmAt.get(ts) } : {}) }),
    entryCostUsd: s.entryCostUsd,
  }));
}
