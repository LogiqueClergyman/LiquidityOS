/**
 * EARNING-MODE replay baselines (research/12 §8): static and naive strategies valued on the SAME earning ledger
 * (src/earn/ledger.ts: realized per-swap V2 fees, LARI per second in range, V1 fees, farm, native staking on idle
 * HBAR, benchmarks) and the SAME real path as the agent — there is no second model. Every strategy starts from
 * the same D1 pot as the agent (`initPortfolioLedger`: $NAV in a ±5% pool-9 range at S0, idle HBAR staked), and
 * every entry / re-centre is a target built by the engine's own candidate code (`buildEarnTargets`,
 * src/earn/candidates.ts, with DEFAULT_EARN_COSTS), so it pays exactly what the engine charges (pool-9 exit gas,
 * pool-2 swap fee + profile impact + gas, mint gas + protocol mint fee + approvals, one-time SAUCE association,
 * farm deposit gas, pool-9 funding swaps).
 *
 *   hold            the initial token amounts of the D1 position, held, never staked (the ledger's hold benchmark).
 *   unmanaged_w5    the D1 ±5% pool-9 position, never touched (the ledger's unmanaged benchmark: base ledger,
 *                   pool-9 fees only — no LARI, no staking — so base and earning runs report identical benchmarks).
 *   pot_untouched   the D1 pot in the EARNING ledger, never switched: pool-9 fees + pool-9 LARI + staking on idle
 *                   dust (vs unmanaged_w5 it isolates the pool-9 LARI).
 *   idle_staked     "base agent idle": the D1 position exited at t0 (RESERVE+SH_HOLD) and held idle, HBAR natively
 *                   staked (isolates staking).
 *   static_p2_w1    RESERVE+P2_W1_F25 at t0: the D1 position exited, 25% of NAV into a pool-2 ±1% band (HBAR→SAUCE
 *                   swap on pool 2 + mint), the rest idle (USDC + staked HBAR); never touched.
 *   static_p2_w2    same with ±2%.
 *   farmer_p2_w1    naive farmer: static_p2_w1 at t0, then at every 5-minute check (realized pool-2 price R = last
 *                   pool-2 swap before t, fee-rule tick check) an out-of-range band is re-centred with the engine's
 *                   HOLD+P2_W1_F25 target (exit, re-pool idle + accrued SAUCE, swap to the new split, mint; 25% of
 *                   the CURRENT NAV; engine costs each time). Mirrors the two real ±1% farming accounts of
 *                   research/08. No re-centre at the window end (the loop never acts at `end`).
 *   static_v156     RESERVE+V156_F25 at t0: V1 pair 156 full range worth 25% of NAV, LP staked in the farm when it
 *                   pays; never touched.
 * The RESERVE leg is common to idle_staked and every SAUCE-family baseline, so (static − idle_staked) is the pure
 * SAUCE-family contribution. Targets are built with a permissive mandate (a baseline never refuses a move); the
 * reported mandate compliance is measured against the default mandate.
 *
 * Accrual runs on 5-minute intervals [t, t+300) of `realizedBetween` (one fetch shared by all strategies); V1 pool
 * snapshots (LP supply for the farm share) are refreshed from `portfolioMarket` every `marketRefreshSec` (default
 * 3600 s, the loop's cycle). Marks: every `markSec` from the start and at the window end; an action at the start is
 * preceded by a pre-action point (the D1 pot) so its costs show in the first day and in the drawdown.
 */
import { bookInRange } from '../book/ledger.ts';
import { holdingsOf as bookHoldingsOf } from '../engine/clmm.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import { buildEarnTargets, type EarnTarget } from '../earn/candidates.ts';
import { ASSETS, DEFAULT_MANDATE, type Asset, type AssetAmounts, type EarnCostModel, type EarnParams, type Mandate, type PoolKey, type PoolPosition, type PortfolioMarket, type PortfolioState, type RealizedPortfolioMarket, type V1PoolKey, type V2Position } from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS, profileArrays } from '../earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../earn/evaluate.ts';
import { accruePortfolioLedgerDetailed, applyPortfolioTarget, initPortfolioLedger, markPortfolioLedger, withPortfolioMarket, type PortfolioLedgerMark, type PortfolioLedgerState } from '../earn/ledger.ts';
import { addAssets, assetUsd, clonePortfolio, emptyAssets, mandateCheckAmounts, positionAmounts, valueUsd } from '../earn/portfolio.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../earn/source.ts';
import { accrueRealized, v2ActiveAt, type AccrueOptions } from '../earn/valuation.ts';
import type { DB } from '../store/db.ts';
import { computeEarnMetrics, type EarnNavPoint, type EarnStrategyMetrics } from './metrics-earn.ts';
import { assertNotHoldout, iso, type ReplayWindow } from './windows.ts';

export const EARN_BASELINE_NAMES = ['hold', 'unmanaged_w5', 'pot_untouched', 'idle_staked', 'static_p2_w1', 'static_p2_w2', 'farmer_p2_w1', 'static_v156'] as const;
export type EarnBaselineName = (typeof EARN_BASELINE_NAMES)[number];

/** Mandate used to BUILD baseline targets: never binding (baselines are not mandate-aware). */
export const PERMISSIVE_MANDATE: Readonly<Mandate> = Object.freeze({ usdTarget: 0.5, usdBand: 1, sauceCap: 1 });

export function earnBaselineDescription(name: EarnBaselineName, fraction = 0.25): string {
  const f = `${Math.round(fraction * 100)}% of NAV`;
  switch (name) {
    case 'hold':
      return 'Hold the initial token amounts (never staked)';
    case 'unmanaged_w5':
      return 'Unmanaged ±5% pool 9 (D1 start, never touched; pool-9 fees only)';
    case 'pot_untouched':
      return 'D1 pot in the earning ledger, never switched (pool-9 fees + pool-9 LARI + staking)';
    case 'idle_staked':
      return 'Base agent idle: D1 exited at t0, held idle, HBAR natively staked';
    case 'static_p2_w1':
      return `Static pool-2 ±1% with ${f} (D1 exited, entry costs), rest idle + staked, never touched`;
    case 'static_p2_w2':
      return `Static pool-2 ±2% with ${f} (D1 exited, entry costs), rest idle + staked, never touched`;
    case 'farmer_p2_w1':
      return `Naive farmer: pool-2 ±1% with ${f}, re-centred whenever out of range (5-min checks, engine costs)`;
    case 'static_v156':
      return `Static V1 156 full range + farm with ${f} (D1 exited, entry costs), never touched`;
  }
}

/** What the baselines need from an earning source (HistoricalPortfolioSource satisfies it). */
export interface EarnBaselineSource {
  /** Replay clock (moved to each interval end before reading: no lookahead). */
  setNow?(t: number): void;
  pricesAtSync(t: number): { S: number; R: number };
  realizedBetweenSync(t0: number, t1: number): RealizedPortfolioMarket;
  portfolioMarketSync(t: number): PortfolioMarket;
}

export interface EarnBaselineOptions {
  source: EarnBaselineSource;
  start: number;
  end: number;
  navUsd?: number;
  /** D1 range half-width (default 0.05). */
  widthPct?: number;
  costs?: EarnCostModel;
  /** SAUCE-family deploy size as a fraction of NAV (default 0.25). */
  shDeployFraction?: number;
  /** Static pool-2 widths (default ±1%, ±2% for static_p2_w1 / static_p2_w2). */
  staticP2Widths?: { w1: number; w2: number };
  /** Farmer band half-width (default 0.01). */
  farmerWidth?: number;
  checkSec?: number;
  markSec?: number;
  /** V1 snapshot refresh from portfolioMarket (default 3600 s; 0 = only at the start). */
  marketRefreshSec?: number;
  /** Mandate the compliance is measured against (default DEFAULT_MANDATE). */
  mandate?: Mandate;
  /** Seed the V2 pool states (LARI) from the last swap in [start − this, start) (default 86400; 0 = off). */
  seedV2StateSec?: number;
  /** Subset of baselines (default all). */
  only?: readonly EarnBaselineName[];
  /** Data discipline: the window may overlap the HOLDOUT only in the final frozen runs. */
  allowHoldout?: boolean;
  log?: (msg: string) => void;
}

export interface EarnBaselineEvent {
  ts: number;
  kind: 'entry' | 'recenter' | 'recenter_skipped';
  candidateId: string;
  S: number;
  R: number;
  costUsd: number;
  reason?: string;
}

export interface EarnBaselineResult {
  name: EarnBaselineName;
  description: string;
  points: EarnNavPoint[];
  metrics: EarnStrategyMetrics;
  entryCostUsd: number;
  recenters: number;
  recentersSkipped: number;
  events: EarnBaselineEvent[];
  /** The pot at the end (hold: the hold tokens as idle; unmanaged: the D1 position). */
  finalState: PortfolioState;
  /** Accrual warnings, by message with digits masked, with counts. */
  warnings: Record<string, number>;
}

export interface EarnBaselinesRun {
  start: number;
  end: number;
  S0: number;
  R0: number;
  initialNavUsd: number;
  holdTokens: AssetAmounts;
  results: EarnBaselineResult[];
  elapsedMs: number;
  marketRefreshFailures: number;
}

// ───────────────────────────── helpers ─────────────────────────────

interface Managed {
  name: EarnBaselineName;
  /** Target id at the start (undefined: no action). */
  entryId?: string;
  /** Re-centre the pool-2 band with this candidate whenever it is out of range. */
  recenterId?: string;
  ledger: PortfolioLedgerState;
  fees: Partial<Record<PoolKey, AssetAmounts>>;
  inc: Partial<Record<PoolKey, AssetAmounts>>;
  switches: number;
  turnoverUsd: number;
  entryCostUsd: number;
  recenters: number;
  recentersSkipped: number;
  events: EarnBaselineEvent[];
  points: EarnNavPoint[];
  warnings: Record<string, number>;
}

const REL_TOL = 1e-9;
const approxEq = (a: number, b: number) => Math.abs(a - b) <= REL_TOL * Math.max(Math.abs(a), Math.abs(b));

function samePosition(a: PoolPosition, b: PoolPosition): boolean {
  if (a.pool !== b.pool || a.kind !== b.kind) return false;
  if (a.kind === 'V2' && b.kind === 'V2') return approxEq(a.Pa, b.Pa) && approxEq(a.Pb, b.Pb) && approxEq(a.L, b.L);
  return approxEq(a.L, b.L);
}

/** USD withdrawn from changed/closed positions + deployed into new/changed positions at (S, R). */
export function positionTurnoverUsd(from: PortfolioState, to: PortfolioState, S: number, R: number): number {
  const val = (p: PoolPosition) => (p.L > 0 ? valueUsd(positionAmounts(p, S, R), S, R) : 0);
  let t = 0;
  for (const p of from.positions) {
    const q = to.positions.find((x) => x.pool === p.pool);
    if (!q || !samePosition(p, q)) t += val(p);
  }
  for (const q of to.positions) {
    const p = from.positions.find((x) => x.pool === q.pool);
    if (!p || !samePosition(p, q)) t += val(q);
  }
  return t;
}

/** The ledger's accrual fallbacks (same as src/earn/ledger.ts), for the per-pool split of the earned tokens. */
function accrueOptionsOf(l: PortfolioLedgerState): AccrueOptions {
  const o: Required<AccrueOptions> = { v2StateAtT0: { ...(l.v2State ?? {}) }, v1PoolLraw: {}, v1LpSupplyRaw: {}, v1StakedLpRaw: {} };
  for (const [k, v] of Object.entries(l.v1 ?? {}) as Array<[V1PoolKey, { poolLraw?: number; lpSupplyRaw?: number; stakedLpRaw?: number } | undefined]>) {
    if (!v) continue;
    if (v.poolLraw !== undefined) o.v1PoolLraw[k] = v.poolLraw;
    if (v.lpSupplyRaw !== undefined) o.v1LpSupplyRaw[k] = v.lpSupplyRaw;
    if (v.stakedLpRaw !== undefined) o.v1StakedLpRaw[k] = v.stakedLpRaw;
  }
  return o;
}

function maskDigits(s: string): string {
  return s.replace(/\d+(\.\d+)?/g, '#');
}

function usdByPool(x: Partial<Record<PoolKey, AssetAmounts>>, S: number, R: number): Partial<Record<PoolKey, number>> {
  const out: Partial<Record<PoolKey, number>> = {};
  for (const [k, v] of Object.entries(x) as Array<[PoolKey, AssetAmounts | undefined]>) if (v) out[k] = valueUsd(v, S, R);
  return out;
}

function usdByPoolAsset(x: Partial<Record<PoolKey, AssetAmounts>>, S: number, R: number): Partial<Record<PoolKey, Partial<Record<Asset, number>>>> {
  const out: Partial<Record<PoolKey, Partial<Record<Asset, number>>>> = {};
  for (const [k, v] of Object.entries(x) as Array<[PoolKey, AssetAmounts | undefined]>) {
    if (!v) continue;
    const by: Partial<Record<Asset, number>> = {};
    for (const a of ASSETS) if (v[a] !== 0) by[a] = v[a] * assetUsd(a, S, R);
    out[k] = by;
  }
  return out;
}

function p2Position(pot: PortfolioState): V2Position | undefined {
  const p = pot.positions.find((x) => x.pool === 'v2:2' && x.kind === 'V2' && x.L > 0);
  return p && p.kind === 'V2' ? p : undefined;
}

function widthId(w: number): string {
  return String(Number((w * 100).toFixed(4)));
}
function pctId(f: number): string {
  return String(Math.round(f * 100));
}

/** Engine params that make the requested baseline candidates exist (HU: HOLD / RESERVE + a minimal grid). */
function constructionParams(p2Widths: number[], fraction: number, includeV156: boolean): EarnParams {
  return {
    ...DEFAULT_EARN_PARAMS,
    base: { ...DEFAULT_PARAMS, widths: [0.05], deployFractions: [1], reserveFloorUsd: 0 },
    p2Widths,
    shDeployFractions: [fraction],
    includeV156,
    stakeIdleHbar: true,
    mandate: { ...PERMISSIVE_MANDATE },
  };
}

/** The engine's target for candidate `id` on `pot` at the market's decision prices. */
export function earnTargetById(pot: PortfolioState, market: PortfolioMarket, id: string, params: EarnParams, costs: EarnCostModel = DEFAULT_EARN_COSTS): EarnTarget {
  const set = buildEarnTargets(pot, market, params, { costs, hbarUsd: market.base.S, adjustments: {}, p2Profile: profileArrays(market.p2.liquidityProfile) });
  const i = set.candidates.findIndex((c) => c.id === id);
  if (i < 0) throw new Error(`earnTargetById: candidate ${id} not built (have ${set.candidates.map((c) => c.id).join(', ')})`);
  return set.targets[i] as EarnTarget;
}

/**
 * The V2 pool states in force at `t` (tick + active liquidity after the last swap before t, per V2 pool), read from
 * the realized data of [t − lookbackSec, t) — known at t, no lookahead. Without it the ledger accrues no LARI for a
 * pool until that pool's first swap after the start (pool 2 trades sparsely: often tens of minutes).
 */
export function seedV2State(ledger: PortfolioLedgerState, source: Pick<EarnBaselineSource, 'realizedBetweenSync'>, t: number, lookbackSec = 86_400): PortfolioLedgerState {
  const rm = source.realizedBetweenSync(t - lookbackSec, t);
  const v2State: NonNullable<PortfolioLedgerState['v2State']> = { ...(ledger.v2State ?? {}) };
  for (const k of ['v2:9', 'v2:2'] as const) {
    const sw = (rm.swaps[k] ?? []).filter((x) => x.ts < t);
    let last = sw[0];
    for (const x of sw) if (last === undefined || x.ts >= last.ts) last = x;
    if (last && v2State[k] === undefined) v2State[k] = { tick: last.tick, liquidity: last.liquidity, ts: last.ts };
  }
  return { ...ledger, v2State };
}

// ───────────────────────────── main ─────────────────────────────

/**
 * Compute the earning baselines over [start, end] on the source's realized path. All strategies start from the
 * same D1 pot as the agent (S0, R0 = prices at `start`).
 */
export function computeEarnBaselines(o: EarnBaselineOptions): EarnBaselinesRun {
  const t0wall = performance.now();
  const { source, start, end } = o;
  if (!(end > start)) throw new Error(`computeEarnBaselines: end ${end} must be after start ${start}`);
  assertNotHoldout(start, end, o.allowHoldout ?? false);
  const costs = o.costs ?? DEFAULT_EARN_COSTS;
  const checkSec = o.checkSec ?? 300;
  const markSec = o.markSec ?? 3600;
  const refreshSec = o.marketRefreshSec ?? 3600;
  const fraction = o.shDeployFraction ?? 0.25;
  const w1 = o.staticP2Widths?.w1 ?? 0.01;
  const w2 = o.staticP2Widths?.w2 ?? 0.02;
  const wf = o.farmerWidth ?? 0.01;
  const only = new Set<EarnBaselineName>(o.only ?? EARN_BASELINE_NAMES);
  const mandate = o.mandate ?? DEFAULT_MANDATE;
  const log = o.log ?? (() => {});
  const F = pctId(fraction);

  source.setNow?.(start);
  const { S: S0, R: R0 } = source.pricesAtSync(start);
  const m0 = source.portfolioMarketSync(start);
  let ledger0 = initPortfolioLedger(S0, R0, start, { navUsd: o.navUsd ?? 2000, widthPct: o.widthPct ?? 0.05, v1PoolLraw: m0.base.v1.poolLraw, stakeIdleHbar: true });
  ledger0 = withPortfolioMarket(ledger0, m0);
  if (o.seedV2StateSec !== 0) ledger0 = seedV2State(ledger0, source, start, o.seedV2StateSec ?? 86_400);

  const mk = (name: EarnBaselineName, extra: Partial<Managed> = {}): Managed => ({
    name,
    ledger: ledger0,
    fees: {},
    inc: {},
    switches: 0,
    turnoverUsd: 0,
    entryCostUsd: 0,
    recenters: 0,
    recentersSkipped: 0,
    events: [],
    points: [],
    warnings: {},
    ...extra,
  });
  // The untouched pot always runs: it carries the benchmarks (hold / unmanaged) for the hold and unmanaged series.
  const ref = mk('pot_untouched');
  const managed: Managed[] = [ref];
  if (only.has('idle_staked')) managed.push(mk('idle_staked', { entryId: 'RESERVE+SH_HOLD' }));
  if (only.has('static_p2_w1')) managed.push(mk('static_p2_w1', { entryId: `RESERVE+P2_W${widthId(w1)}_F${F}` }));
  if (only.has('static_p2_w2')) managed.push(mk('static_p2_w2', { entryId: `RESERVE+P2_W${widthId(w2)}_F${F}` }));
  if (only.has('farmer_p2_w1')) managed.push(mk('farmer_p2_w1', { entryId: `RESERVE+P2_W${widthId(wf)}_F${F}`, recenterId: `HOLD+P2_W${widthId(wf)}_F${F}` }));
  if (only.has('static_v156')) managed.push(mk('static_v156', { entryId: `RESERVE+V156_F${F}` }));

  const entryParams = constructionParams([...new Set([w1, w2, wf])], fraction, only.has('static_v156'));
  const recenterParams = constructionParams([wf], fraction, false);

  // Marks.
  const markOf = (s: Managed, m: PortfolioLedgerMark): EarnNavPoint => {
    const inRange: EarnNavPoint['inRange'] = {};
    for (const [k, v] of Object.entries(m.positions) as Array<[PoolKey, { inRange: boolean } | undefined]>) if (v) inRange[k] = v.inRange;
    return {
      ts: m.ts,
      S: m.S,
      R: m.R,
      navUsd: m.navUsd,
      holdNavUsd: m.holdNavUsd,
      unmanagedNavUsd: m.unmanagedNavUsd,
      feesUsd: usdByPool(s.fees, m.S, m.R),
      incentivesUsd: usdByPoolAsset(s.inc, m.S, m.R),
      stakingUsd: m.stakingUsd,
      costsUsd: m.costsUsd,
      inRange,
      usdShare: m.mandate.usdShare,
      sauceShare: m.mandate.sauceShare,
      switches: s.switches,
      turnoverUsd: s.turnoverUsd,
    };
  };
  const holdPoints: EarnNavPoint[] = [];
  const unmPoints: EarnNavPoint[] = [];
  const benchPoints = (l: PortfolioLedgerState, m: PortfolioLedgerMark): void => {
    const hc = mandateCheckAmounts(l.holdTokens, m.S, m.R, mandate);
    holdPoints.push({ ts: m.ts, S: m.S, R: m.R, navUsd: m.holdNavUsd, holdNavUsd: m.holdNavUsd, unmanagedNavUsd: m.unmanagedNavUsd, feesUsd: {}, incentivesUsd: {}, stakingUsd: 0, costsUsd: 0, inRange: {}, usdShare: hc.usdShare, sauceShare: hc.sauceShare, switches: 0, turnoverUsd: 0 });
    const h = bookHoldingsOf(l.base.unmanaged, m.S);
    const uc = mandateCheckAmounts({ USDC: h.y, HBAR: h.x, SAUCE: 0 }, m.S, m.R, mandate);
    unmPoints.push({
      ts: m.ts,
      S: m.S,
      R: m.R,
      navUsd: m.unmanagedNavUsd,
      holdNavUsd: m.holdNavUsd,
      unmanagedNavUsd: m.unmanagedNavUsd,
      feesUsd: { 'v2:9': m.unmanagedFeesUsd },
      incentivesUsd: {},
      stakingUsd: 0,
      costsUsd: 0,
      inRange: { 'v2:9': bookInRange(l.base.unmanaged, m.S) === true },
      usdShare: uc.usdShare,
      sauceShare: uc.sauceShare,
      switches: 0,
      turnoverUsd: 0,
    });
  };
  const markAll = (ts: number, S: number, R: number): void => {
    for (const s of managed) {
      const m = markPortfolioLedger(s.ledger, S, R, ts);
      s.points.push(markOf(s, m));
      if (s === ref) benchPoints(s.ledger, m);
    }
  };

  // Entries at the start (pre-action point = the D1 pot).
  const m00 = markPortfolioLedger(ledger0, S0, R0, start);
  for (const s of managed) {
    if (!s.entryId) continue;
    const tgt = earnTargetById(ledger0.book, m0, s.entryId, entryParams, costs);
    if (!tgt.feasible) throw new Error(`computeEarnBaselines: ${s.name} entry ${s.entryId} infeasible at ${iso(start)} (${tgt.reason ?? 'unknown'})`);
    s.points.push(markOf(s, m00));
    s.ledger = applyPortfolioTarget(ledger0, tgt.state, start);
    s.switches = 1;
    s.turnoverUsd = positionTurnoverUsd(ledger0.book, tgt.state, S0, R0);
    s.entryCostUsd = tgt.costUsd;
    s.events.push({ ts: start, kind: 'entry', candidateId: s.entryId, S: S0, R: R0, costUsd: tgt.costUsd });
  }
  markAll(start, S0, R0);

  let refreshFailures = 0;
  let lastRefresh = start;
  for (let t = start; t < end; t += checkSec) {
    const t1 = Math.min(t + checkSec, end);
    source.setNow?.(t1);
    const rm = source.realizedBetweenSync(t, t1);
    for (const s of managed) {
      const split = accrueRealized(s.ledger.book, rm, accrueOptionsOf(s.ledger));
      const d = accruePortfolioLedgerDetailed(s.ledger, rm);
      for (const a of ASSETS) {
        const f = Object.values(split.byPool).reduce((x, v) => x + (v ? v.fees[a] + v.incentives[a] : 0), 0);
        const g = d.earned.fees[a] + d.earned.incentives[a];
        if (Math.abs(f - g) > 1e-9 * Math.max(1, Math.abs(g))) throw new Error(`computeEarnBaselines: per-pool split of ${s.name} diverges from the ledger (${a} ${f} vs ${g})`);
      }
      for (const [k, v] of Object.entries(split.byPool) as Array<[PoolKey, { fees: AssetAmounts; incentives: AssetAmounts } | undefined]>) {
        if (!v) continue;
        s.fees[k] = addAssets(s.fees[k] ?? emptyAssets(), v.fees);
        s.inc[k] = addAssets(s.inc[k] ?? emptyAssets(), v.incentives);
      }
      for (const w of d.warnings) {
        const key = maskDigits(w);
        s.warnings[key] = (s.warnings[key] ?? 0) + 1;
      }
      s.ledger = d.ledger;
    }
    let market: PortfolioMarket | undefined;
    const marketAt = (): PortfolioMarket | undefined => {
      if (market) return market;
      try {
        market = source.portfolioMarketSync(t1);
      } catch (e) {
        refreshFailures += 1;
        log(`portfolioMarket(${iso(t1)}) failed: ${String(e)}`);
        return undefined;
      }
      return market;
    };
    if (t1 < end && refreshSec > 0 && t1 - lastRefresh >= refreshSec) {
      lastRefresh = t1;
      const mk1 = marketAt();
      if (mk1) for (const s of managed) s.ledger = withPortfolioMarket(s.ledger, mk1);
    }
    if (t1 < end) {
      for (const s of managed) {
        if (!s.recenterId) continue;
        const pos = p2Position(s.ledger.book);
        if (!pos || v2ActiveAt(pos, rm.R_end)) continue;
        const mkt = marketAt();
        if (!mkt) {
          s.recentersSkipped += 1;
          s.events.push({ ts: t1, kind: 'recenter_skipped', candidateId: s.recenterId, S: rm.S_end, R: rm.R_end, costUsd: 0, reason: 'no market snapshot (stale data)' });
          continue;
        }
        const tgt = earnTargetById(s.ledger.book, mkt, s.recenterId, recenterParams, costs);
        if (!tgt.feasible) {
          s.recentersSkipped += 1;
          s.events.push({ ts: t1, kind: 'recenter_skipped', candidateId: s.recenterId, S: mkt.base.S, R: mkt.R, costUsd: 0, reason: tgt.reason ?? 'infeasible' });
          continue;
        }
        s.turnoverUsd += positionTurnoverUsd(s.ledger.book, tgt.state, mkt.base.S, mkt.R);
        s.ledger = applyPortfolioTarget(s.ledger, tgt.state, t1);
        s.switches += 1;
        s.recenters += 1;
        s.events.push({ ts: t1, kind: 'recenter', candidateId: s.recenterId, S: mkt.base.S, R: mkt.R, costUsd: tgt.costUsd });
      }
    }
    if ((t1 - start) % markSec === 0 || t1 === end) markAll(t1, rm.S_end, rm.R_end);
  }

  const initialNavUsd = ledger0.initialNavUsd;
  const metricsOf = (pts: EarnNavPoint[]) => computeEarnMetrics(pts, { initialNavUsd, mandate });
  const results: EarnBaselineResult[] = [];
  const last = ref.ledger;
  if (only.has('hold')) {
    results.push({
      name: 'hold',
      description: earnBaselineDescription('hold', fraction),
      points: holdPoints,
      metrics: metricsOf(holdPoints),
      entryCostUsd: 0,
      recenters: 0,
      recentersSkipped: 0,
      events: [],
      finalState: { ts: end, idle: { ...last.holdTokens }, positions: [], accrued: emptyAssets(), costsUsd: 0, stakeIdleHbar: false },
      warnings: {},
    });
  }
  if (only.has('unmanaged_w5')) {
    const u = last.base.unmanaged;
    const positions: PoolPosition[] = u.v2 && u.v2.L > 0 ? [{ pool: 'v2:9', kind: 'V2', Pa: u.v2.Sa, Pb: u.v2.Sb, L: u.v2.L }] : [];
    results.push({
      name: 'unmanaged_w5',
      description: earnBaselineDescription('unmanaged_w5', fraction),
      points: unmPoints,
      metrics: metricsOf(unmPoints),
      entryCostUsd: 0,
      recenters: 0,
      recentersSkipped: 0,
      events: [],
      finalState: { ts: end, idle: { USDC: u.usdc, HBAR: u.hbar, SAUCE: 0 }, positions, accrued: { USDC: u.feesUsdc, HBAR: u.feesHbar, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: false },
      warnings: {},
    });
  }
  for (const s of managed) {
    if (s === ref && !only.has('pot_untouched')) continue;
    results.push({
      name: s.name,
      description: earnBaselineDescription(s.name, fraction),
      points: s.points,
      metrics: metricsOf(s.points),
      entryCostUsd: s.entryCostUsd,
      recenters: s.recenters,
      recentersSkipped: s.recentersSkipped,
      events: s.events,
      finalState: clonePortfolio(s.ledger.book),
      warnings: s.warnings,
    });
  }
  const order = new Map(EARN_BASELINE_NAMES.map((n, i) => [n, i]));
  results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  return { start, end, S0, R0, initialNavUsd, holdTokens: { ...ledger0.holdTokens }, results, elapsedMs: performance.now() - t0wall, marketRefreshFailures: refreshFailures };
}

// ───────────────────────────── DB convenience + table ─────────────────────────────

/** Source options for baseline runs: 7-day 5-minute AND hourly lookbacks (nothing older than WARMUP_B is read for TUNE). */
export const EARN_BASELINE_SOURCE_OPTIONS: Readonly<HistoricalPortfolioOptions> = Object.freeze({ returnSteps: 2016, hourlySteps: 168 });

/** Earning baselines over a replay window of a history DB (open it read-only). Never persists anything. */
export function earnBaselinesOnDb(db: DB, window: Pick<ReplayWindow, 'start' | 'end'>, opts: Omit<EarnBaselineOptions, 'source' | 'start' | 'end'> & { sourceOptions?: HistoricalPortfolioOptions } = {}): EarnBaselinesRun {
  assertNotHoldout(window.start, window.end, opts.allowHoldout ?? false);
  const source = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, ...(opts.sourceOptions ?? {}), now: window.start });
  return computeEarnBaselines({ ...opts, source, start: window.start, end: window.end });
}

const usd = (x: number | null, dp = 2) => (x === null || !Number.isFinite(x) ? 'n/a' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(dp)}`);
const bp = (x: number | null) => (x === null || !Number.isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(0)}`);
const pct = (x: number | null) => (x === null || !Number.isFinite(x) ? 'n/a' : `${(x * 100).toFixed(0)}%`);

/** Markdown table of a baseline run (one row per strategy). */
export function earnBaselineTable(run: EarnBaselinesRun): string[] {
  const head = '| baseline | vs hold $ (bp) | vs unmanaged $ (bp) | fees | incentives | staking | costs | re-centres | time in range | max DD | ex-incentive vs hold $ (bp) | mandate ok |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = run.results.map((r) => {
    const m = r.metrics;
    const tir = (Object.entries(m.pools) as Array<[PoolKey, { heldShare: number; inRangeWhenHeldShare: number | null } | undefined]>)
      .filter(([, v]) => v !== undefined && v.heldShare >= 0.1)
      .map(([k, v]) => `${k} ${pct(v?.inRangeWhenHeldShare ?? null)}`)
      .join(', ');
    return `| ${r.name} | ${usd(m.excessVsHoldUsd)} (${bp(m.excessVsHoldBps)}) | ${usd(m.excessVsUnmanagedUsd)} (${bp(m.excessVsUnmanagedBps)}) | ${usd(m.attribution.feesUsd)} | ${usd(m.attribution.incentivesUsd)} | ${usd(m.attribution.stakingUsd)} | ${usd(m.attribution.costsUsd)} | ${r.recenters}${r.recentersSkipped ? ` (+${r.recentersSkipped} skipped)` : ''} | ${tir || '—'} | ${usd(m.maxDrawdownUsd)} | ${usd(m.incentiveDependence.excessVsHoldExIncentivesUsd)} (${bp(m.incentiveDependence.excessVsHoldExIncentivesBps)}) | ${pct(m.mandate.compliantShare)} |`;
  });
  return [head, sep, ...rows];
}

