/**
 * EARNING-MODE replay metrics (research/12 §8): pure functions over an earning NAV/mark series (one point per
 * hour plus the window end) of a strategy, the hold benchmark and the unmanaged benchmark on the SAME realized
 * path. Everything src/replay/metrics.ts reports (computed by its `computeMetrics`), plus attribution, per-pool
 * time in range, mandate compliance and incentive dependence.
 *
 * Definitions (USD unless the key ends in Bps / Share; bp are of the initial NAV):
 *   excessVsHold / excessVsUnmanaged, max drawdown of NAV and of the excess, daily excess distribution
 *                       (CVaR5, share of positive days), turnover, switches — exactly as metrics.ts.
 *   earnings          = fees + incentives + staking (lifetime tokens valued at the mark, ledger convention).
 *   feesUsd           = swap fees only (all pools). The base `impermanentLossUsd` key is the price effect below.
 *   attribution       (at the last mark):
 *     feesByPool, incentivesByPool (by reward asset), incentivesByAsset, staking, costs (cumulative, at payment),
 *     priceEffect     = Δexcess − fees − incentives − staking + costs, with Δexcess = excess_end − excess_first
 *                       (= excessVsHold when the series starts at the hold tokens, as every replay does): the
 *                       residual — LVR / divergence of the deployed inventory, SAUCE-vs-HBAR moves, the token mix
 *                       of switches and the revaluation of collected reward tokens at the mark.
 *     identity        navChange = holdChange + fees + incentives + staking − costs + priceEffect (exact).
 *   pools[p]          heldShare (marks holding p), inRangeShare (marks holding p in range, of all marks),
 *                       inRangeWhenHeldShare (of the marks holding p; V1 positions are always in range). "Marks"
 *                       here and in `mandate` are one per timestamp (a pre-action point at the same timestamp as
 *                       the post-action mark is dropped).
 *   mandate           share of marks with |usdShare − usdTarget| ≤ usdBand (usdBandShare), with sauceShare ≤ cap,
 *                       both (compliantShare), min/max USD share, max SAUCE share.
 *   incentiveDependence  excess vs hold (and vs unmanaged) with the incentives removed = excess − incentives
 *                       (first order: SAUCE compounded into positions is not unwound), and incentives as a share
 *                       of earnings.
 *   inRange (base key timeInRangeShare): a mark is "in range" when every held position is active; null when
 *                       nothing is held.
 */
import type { Asset, Mandate, PoolKey } from '../earn/contract.ts';
import { DEFAULT_MANDATE } from '../earn/contract.ts';
import { computeMetrics, type NavPoint, type StrategyMetrics } from './metrics.ts';

export const EARN_POOLS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
export const REWARD_ASSETS: readonly Asset[] = ['SAUCE', 'HBAR', 'USDC'];

export interface EarnNavPoint {
  ts: number;
  /** USD per HBAR (pool 9) and HBAR per SAUCE (pool 2) at the mark. */
  S: number;
  R: number;
  navUsd: number;
  holdNavUsd: number;
  unmanagedNavUsd: number;
  /** Lifetime swap fees by pool (USD at the mark). */
  feesUsd: Partial<Record<PoolKey, number>>;
  /** Lifetime incentives by pool and reward asset (USD at the mark). */
  incentivesUsd: Partial<Record<PoolKey, Partial<Record<Asset, number>>>>;
  /** Lifetime native staking rewards (USD at the mark). */
  stakingUsd: number;
  /** Cumulative transition costs paid. */
  costsUsd: number;
  /** Per HELD pool: active at the mark (V2 fee rule; V1 always true). Pools not held are absent. */
  inRange: Partial<Record<PoolKey, boolean>>;
  /** Value shares of total holdings at the mark. */
  usdShare: number;
  sauceShare: number;
  /** Cumulative switches / re-centres / entries. */
  switches: number;
  /** Cumulative turnover (USD withdrawn from + deployed into changed positions). */
  turnoverUsd: number;
}

export interface EarnAttribution {
  feesByPoolUsd: Partial<Record<PoolKey, number>>;
  feesUsd: number;
  incentivesByPoolUsd: Partial<Record<PoolKey, { byAsset: Partial<Record<Asset, number>>; totalUsd: number }>>;
  incentivesByAssetUsd: Partial<Record<Asset, number>>;
  incentivesUsd: number;
  stakingUsd: number;
  costsUsd: number;
  /** Residual: Δexcess − fees − incentives − staking + costs. */
  priceEffectUsd: number;
  /** holdNav_end − holdNav_first. */
  holdChangeUsd: number;
  /** NAV_end − NAV_first = holdChange + fees + incentives + staking − costs + priceEffect. */
  navChangeUsd: number;
}

export interface PoolTimeInRange {
  heldShare: number;
  inRangeShare: number;
  inRangeWhenHeldShare: number | null;
}

export interface MandateCompliance {
  usdTarget: number;
  usdBand: number;
  sauceCap: number;
  usdBandShare: number;
  sauceCapShare: number;
  compliantShare: number;
  minUsdShare: number;
  maxUsdShare: number;
  maxSauceShare: number;
  finalUsdShare: number;
  finalSauceShare: number;
}

export interface IncentiveDependence {
  incentivesUsd: number;
  excessVsHoldUsd: number;
  excessVsHoldExIncentivesUsd: number;
  excessVsHoldExIncentivesBps: number;
  excessVsUnmanagedExIncentivesUsd: number | null;
  /** incentives / (fees + incentives + staking); NaN when nothing was earned. */
  incentivesShareOfEarnings: number;
}

export interface EarnStrategyMetrics extends StrategyMetrics {
  earningsUsd: number;
  attribution: EarnAttribution;
  pools: Partial<Record<PoolKey, PoolTimeInRange>>;
  mandate: MandateCompliance;
  incentiveDependence: IncentiveDependence;
}

export interface EarnMetricsOptions {
  /** Initial NAV for bp conversion (default: the first point's NAV). */
  initialNavUsd?: number;
  mandate?: Mandate;
}

// ───────────────────────────── point helpers ─────────────────────────────

const sum = (xs: Iterable<number>): number => {
  let s = 0;
  for (const x of xs) if (Number.isFinite(x)) s += x;
  return s;
};

export function pointFeesUsd(p: EarnNavPoint): number {
  return sum(Object.values(p.feesUsd) as number[]);
}

export function pointIncentivesUsd(p: EarnNavPoint): number {
  let s = 0;
  for (const byAsset of Object.values(p.incentivesUsd)) if (byAsset) s += sum(Object.values(byAsset) as number[]);
  return s;
}

export function pointEarningsUsd(p: EarnNavPoint): number {
  return pointFeesUsd(p) + pointIncentivesUsd(p) + p.stakingUsd;
}

/** Every held position active → true; nothing held → null. */
export function pointInRange(p: EarnNavPoint): boolean | null {
  const v = Object.values(p.inRange) as boolean[];
  if (v.length === 0) return null;
  return v.every((x) => x === true);
}

/** Base NavPoint view of an earning point (fees = all earnings, so the base IL key is the price effect). */
export function toNavPoint(p: EarnNavPoint): NavPoint {
  return {
    ts: p.ts,
    S: p.S,
    navUsd: p.navUsd,
    holdNavUsd: p.holdNavUsd,
    feesUsd: pointEarningsUsd(p),
    costsUsd: p.costsUsd,
    inRange: pointInRange(p),
    switches: p.switches,
    turnoverUsd: p.turnoverUsd,
  };
}

function sortedPoints(points: readonly EarnNavPoint[]): EarnNavPoint[] {
  if (points.length === 0) throw new Error('earning metrics: empty NAV series');
  // Stable sort: points sharing a timestamp (a pre-action point and the post-action mark) keep their order.
  return points.map((p, i) => ({ p, i })).sort((a, b) => a.p.ts - b.p.ts || a.i - b.i).map((x) => x.p);
}

/** One point per timestamp (the last one: a pre-action point is superseded by the post-action mark). */
export function marksOf(points: readonly EarnNavPoint[]): EarnNavPoint[] {
  const p = sortedPoints(points);
  return p.filter((x, i) => i + 1 >= p.length || (p[i + 1] as EarnNavPoint).ts !== x.ts);
}

// ───────────────────────────── parts ─────────────────────────────

/** Attribution of the change from the first to the last point (see module doc). */
export function earnAttribution(points: readonly EarnNavPoint[]): EarnAttribution {
  const p = sortedPoints(points);
  const first = p[0] as EarnNavPoint;
  const last = p[p.length - 1] as EarnNavPoint;
  const feesByPoolUsd: EarnAttribution['feesByPoolUsd'] = {};
  for (const [k, v] of Object.entries(last.feesUsd) as Array<[PoolKey, number | undefined]>) if (v !== undefined) feesByPoolUsd[k] = v;
  const incentivesByPoolUsd: EarnAttribution['incentivesByPoolUsd'] = {};
  const incentivesByAssetUsd: EarnAttribution['incentivesByAssetUsd'] = {};
  for (const [k, byAsset] of Object.entries(last.incentivesUsd) as Array<[PoolKey, Partial<Record<Asset, number>> | undefined]>) {
    if (!byAsset) continue;
    const copy: Partial<Record<Asset, number>> = {};
    for (const [a, v] of Object.entries(byAsset) as Array<[Asset, number | undefined]>) {
      if (v === undefined) continue;
      copy[a] = v;
      incentivesByAssetUsd[a] = (incentivesByAssetUsd[a] ?? 0) + v;
    }
    incentivesByPoolUsd[k] = { byAsset: copy, totalUsd: sum(Object.values(copy) as number[]) };
  }
  const fees = pointFeesUsd(last) - pointFeesUsd(first);
  const incentives = pointIncentivesUsd(last) - pointIncentivesUsd(first);
  const staking = last.stakingUsd - first.stakingUsd;
  const costs = last.costsUsd - first.costsUsd;
  const dExcess = last.navUsd - last.holdNavUsd - (first.navUsd - first.holdNavUsd);
  return {
    feesByPoolUsd,
    feesUsd: fees,
    incentivesByPoolUsd,
    incentivesByAssetUsd,
    incentivesUsd: incentives,
    stakingUsd: staking,
    costsUsd: costs,
    priceEffectUsd: dExcess - fees - incentives - staking + costs,
    holdChangeUsd: last.holdNavUsd - first.holdNavUsd,
    navChangeUsd: last.navUsd - first.navUsd,
  };
}

/** Per-pool time in range over the marks (one per timestamp). */
export function poolTimeInRange(points: readonly EarnNavPoint[]): Partial<Record<PoolKey, PoolTimeInRange>> {
  const p = marksOf(points);
  const out: Partial<Record<PoolKey, PoolTimeInRange>> = {};
  for (const pool of EARN_POOLS) {
    const held = p.filter((x) => x.inRange[pool] !== undefined);
    if (held.length === 0) continue;
    const inR = held.filter((x) => x.inRange[pool] === true).length;
    out[pool] = { heldShare: held.length / p.length, inRangeShare: inR / p.length, inRangeWhenHeldShare: inR / held.length };
  }
  return out;
}

const EPS = 1e-12;

/** Mandate compliance over the marks (one per timestamp). */
export function mandateCompliance(points: readonly EarnNavPoint[], m: Mandate = DEFAULT_MANDATE): MandateCompliance {
  const p = marksOf(points);
  const usdOk = (x: EarnNavPoint) => Math.abs(x.usdShare - m.usdTarget) <= m.usdBand + EPS;
  const sauceOk = (x: EarnNavPoint) => x.sauceShare <= m.sauceCap + EPS;
  const last = p[p.length - 1] as EarnNavPoint;
  return {
    usdTarget: m.usdTarget,
    usdBand: m.usdBand,
    sauceCap: m.sauceCap,
    usdBandShare: p.filter(usdOk).length / p.length,
    sauceCapShare: p.filter(sauceOk).length / p.length,
    compliantShare: p.filter((x) => usdOk(x) && sauceOk(x)).length / p.length,
    minUsdShare: Math.min(...p.map((x) => x.usdShare)),
    maxUsdShare: Math.max(...p.map((x) => x.usdShare)),
    maxSauceShare: Math.max(...p.map((x) => x.sauceShare)),
    finalUsdShare: last.usdShare,
    finalSauceShare: last.sauceShare,
  };
}

// ───────────────────────────── all metrics ─────────────────────────────

export function computeEarnMetrics(points: readonly EarnNavPoint[], opts: EarnMetricsOptions = {}): EarnStrategyMetrics {
  const p = sortedPoints(points);
  const first = p[0] as EarnNavPoint;
  const init = opts.initialNavUsd ?? first.navUsd;
  const unm = new Map<number, number>();
  for (const x of p) unm.set(x.ts, x.unmanagedNavUsd); // the last point at a timestamp wins
  const base = computeMetrics(p.map(toNavPoint), { initialNavUsd: init, unmanagedNavAt: (ts) => unm.get(ts) });
  const attribution = earnAttribution(p);
  const bps = (usd: number) => (init > 0 ? (usd / init) * 1e4 : Number.NaN);
  const earnings = attribution.feesUsd + attribution.incentivesUsd + attribution.stakingUsd;
  const exHold = base.excessVsHoldUsd - attribution.incentivesUsd;
  return {
    ...base,
    feesUsd: attribution.feesUsd,
    earningsUsd: earnings,
    impermanentLossUsd: attribution.priceEffectUsd,
    attribution,
    pools: poolTimeInRange(p),
    mandate: mandateCompliance(p, opts.mandate ?? DEFAULT_MANDATE),
    incentiveDependence: {
      incentivesUsd: attribution.incentivesUsd,
      excessVsHoldUsd: base.excessVsHoldUsd,
      excessVsHoldExIncentivesUsd: exHold,
      excessVsHoldExIncentivesBps: bps(exHold),
      excessVsUnmanagedExIncentivesUsd: base.excessVsUnmanagedUsd === null ? null : base.excessVsUnmanagedUsd - attribution.incentivesUsd,
      incentivesShareOfEarnings: earnings !== 0 ? attribution.incentivesUsd / earnings : Number.NaN,
    },
  };
}
