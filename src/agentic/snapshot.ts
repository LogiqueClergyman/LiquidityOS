/**
 * Session snapshot builder (research/17 §2; contract `SessionSnapshot`). Everything a session — and every tool call in
 * it — may read is frozen here at the trigger time t, from data strictly before t (no lookahead):
 *
 *   - PolicyHistory: aligned 5-minute rows ending at ⌊t/300⌋·300 (≤ 30 days): log returns of S (pool 9) and R (pool 2)
 *     and the four pools' USD volumes, taken from the PortfolioMarket series (the source should be configured with
 *     `AGENT_SOURCE_SERIES`: 30 days of 5-minute returns, 30 days of hourly ones). Rows whose return involves a price
 *     before the data floor (`minDataTs`) and the leading forward-filled prefix (no price change and no volume in any
 *     pool) are dropped. Hourly returns = non-overlapping 12-row sums of the kept rows (aligned at the newest row).
 *     V2 liquidity histograms (≤ 64 log-spaced bins of post-swap active L_raw) over the trailing 7 days of swaps (time
 *     weight = seconds in force until the next swap or t; notional weight = swap input in USD at the S of t); in live
 *     our own liquidity is subtracted from the swaps whose post-swap price lies inside our band (`liveOwnL`).
 *     containsJump = a rolling 288-row |exp(ΣrRet) − 1| ≥ 10%.
 *   - IncentiveContext: epoch / hours to the next epoch from the market context; usdPerDayPer1k per pool = our modeled
 *     incentive USD/day for $1,000 at a ±1.2% band (V1: full range) computed with the analysis module's economics
 *     (`poolModel` / `lRawFor` / `shareOf`, the same numbers quick_check shows); trend = the last ≤ 4 epochs' pool-level
 *     incentive value relative to the newest (pool 2 from the market context; other pools via `opts.incentiveTrend`).
 *   - engine choice (chooseEnginePolicy unless given), active rules, memory head + digest, counters.
 *
 * Deterministic: the same source data, pot and arguments give the same snapshot and `snapshotHash` (= hashObject of the
 * whole snapshot, nothing excluded). Replay rows store the compact form (`compactSessionSnapshot`: hashes + summaries,
 * the market/history rebuilt from history by verify), live rows the full one.
 */
import { getPool } from '../data/pools.ts';
import { swapInputQuote, priceFromSqrtX96 } from '../earn/liquidity.ts';
import { POOL_FAMILY, type Mandate, type PoolKey, type PortfolioMarket, type PortfolioState, type RealizedPortfolioMarket, type V2PoolKey } from '../earn/contract.ts';
import { createEarnPolicyEngine } from '../earn/policy/index.ts';
import type { EnginePolicySnapshot } from '../earn/policy/engine-policy.ts';
import { hashObject } from '../lib/hash.ts';
import type { SwapEvent } from '../types.ts';
import { lRawFor, poolModel, shareOf } from './analysis/quick-check.ts';
import { hourlyFrom5m } from './analysis/vol-forecasts.ts';
import {
  AGENT_ENGINE_VERSION,
  type ActiveRule,
  type EnginePolicyChoice,
  type IncentiveContext,
  type LiquidityObs,
  type PolicyHistory,
  type RiskBudget,
  type SessionSnapshot,
} from './contract.ts';

export const SNAPSHOT_STEP_SEC = 300;
export const HISTORY_MAX_DAYS = 30;
export const LIQUIDITY_WINDOW_SEC = 7 * 86_400;
export const LIQUIDITY_MAX_BINS = 64;
export const JUMP_DAILY_R_MOVE = 0.1;
/** Reference position of the briefing's incentive column: $1,000 at ±1.2% (V1: full range). */
export const INCENTIVE_REF_USD = 1000;
export const INCENTIVE_REF_WIDTH = 0.012;
export const MAX_TREND_EPOCHS = 4;

/** Series options the earning source should use for agent / engine-1.1 runs (30 days of 5-minute and hourly returns). */
export const AGENT_SOURCE_SERIES = Object.freeze({ returnSteps: HISTORY_MAX_DAYS * 288, hourlySteps: HISTORY_MAX_DAYS * 24 });

const POOLS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
const V2_POOLS: readonly V2PoolKey[] = ['v2:9', 'v2:2'];
const STEPS_PER_DAY = 288;

// ───────────────────────────────────────── sources ─────────────────────────────────────────

/** What the snapshot needs from a synchronous (replay) source — HistoricalPortfolioSource satisfies it. */
export interface SnapshotSource {
  portfolioMarketSync(t: number): PortfolioMarket;
  /** Only `swaps` is read (the trailing 7 days of V2 swaps). */
  realizedBetweenSync(t0: number, t1: number): Pick<RealizedPortfolioMarket, 'swaps'>;
  readonly minDataTs?: number | undefined;
}

/** Async variant (live sources): the PortfolioDataSource methods. */
export interface AsyncSnapshotSource {
  portfolioMarket(t: number): Promise<PortfolioMarket>;
  realizedBetween(t0: number, t1: number): Promise<Pick<RealizedPortfolioMarket, 'swaps'>>;
  readonly minDataTs?: number | undefined;
}

/** Our own V2 liquidity in force (live): subtracted from the post-swap active L while the swap price is inside [Pa, Pb]. */
export type OwnLiquidity = Partial<Record<V2PoolKey, { lraw: number; Pa: number; Pb: number }>>;

export interface PolicyInputOptions {
  liveOwnL?: OwnLiquidity;
  /** Incentive trend overrides per pool (oldest → newest, newest = 1); pool 2 defaults to the market context. */
  incentiveTrend?: Partial<Record<PoolKey, number[]>>;
  /** Data floor override (default: the source's minDataTs). */
  floorTs?: number;
}

/** The expensive, decision-independent part of a snapshot at t (shared by the hourly engine policy and a session). */
export interface PolicyInputs {
  t: number;
  market: PortfolioMarket;
  history: PolicyHistory;
  incentives: IncentiveContext;
}

// ───────────────────────────────────────── history ─────────────────────────────────────────

const fin = (x: number | undefined): number => (x !== undefined && Number.isFinite(x) ? x : 0);
const sig6 = (x: number): number => Number(x.toPrecision(6));

/** Last `n` elements of an array (aligned at the newest), padded with zeros at the front when shorter. */
function tail(a: readonly number[] | undefined, n: number): number[] {
  const src = a ?? [];
  const out = new Array<number>(n).fill(0);
  const k = Math.min(n, src.length);
  for (let i = 0; i < k; i++) out[n - k + i] = fin(src[src.length - k + i]);
  return out;
}

/** True when a rolling one-day window of R log returns moves R by ≥ 10%. */
export function containsDailyJump(rRet: readonly number[], threshold = JUMP_DAILY_R_MOVE): boolean {
  let s = 0;
  for (let i = 0; i < rRet.length; i++) {
    s += rRet[i] as number;
    if (i >= STEPS_PER_DAY) s -= rRet[i - STEPS_PER_DAY] as number;
    if (i >= STEPS_PER_DAY - 1 && Math.abs(Math.exp(s) - 1) >= threshold) return true;
  }
  return false;
}

/**
 * Liquidity histogram of one V2 pool over `swaps` (any order; sorted here by ts, logIndex) in [from, t): post-swap
 * active L_raw (minus our own L inside our band), ≤ 64 log-spaced bins, bin centre = geometric mean (6 significant
 * digits), time weight = seconds in force (rounded), notional weight = USD input (6 significant digits).
 */
export function liquidityHistogram(pool: V2PoolKey, swaps: readonly SwapEvent[], from: number, t: number, S: number, own?: { lraw: number; Pa: number; Pb: number }): LiquidityObs {
  const meta = getPool(pool);
  const quoteUsd = POOL_FAMILY[pool] === 'HU' ? 1 : S;
  const xs = swaps.filter((x) => x.ts >= from && x.ts < t).sort((a, b) => a.ts - b.ts || (a.logIndex ?? 0) - (b.logIndex ?? 0));
  const L: number[] = [];
  const dt: number[] = [];
  const notional: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i] as SwapEvent;
    const end = i + 1 < xs.length ? (xs[i + 1] as SwapEvent).ts : t;
    let liq = Number(x.liquidity);
    if (own && own.lraw > 0) {
      const P = priceFromSqrtX96(meta, x.sqrtPriceX96);
      if (P >= own.Pa && P <= own.Pb) liq -= own.lraw;
    }
    if (!(liq > 0) || !Number.isFinite(liq)) continue;
    L.push(liq);
    dt.push(Math.max(0, end - x.ts));
    notional.push(swapInputQuote(meta, x) * quoteUsd);
  }
  if (L.length === 0) return { lraw: [], timeWeights: [], notionalWeights: [] };
  let lo = Infinity;
  let hi = -Infinity;
  for (const l of L) {
    const g = Math.log(l);
    if (g < lo) lo = g;
    if (g > hi) hi = g;
  }
  const B = LIQUIDITY_MAX_BINS;
  const width = (hi - lo) / B || 1;
  const tw = new Array<number>(B).fill(0);
  const nw = new Array<number>(B).fill(0);
  const cnt = new Array<number>(B).fill(0);
  const sumLog = new Array<number>(B).fill(0);
  for (let i = 0; i < L.length; i++) {
    const g = Math.log(L[i] as number);
    const b = Math.min(B - 1, Math.max(0, Math.floor((g - lo) / width)));
    tw[b] = (tw[b] as number) + (dt[i] as number);
    nw[b] = (nw[b] as number) + (Number.isFinite(notional[i]) ? (notional[i] as number) : 0);
    cnt[b] = (cnt[b] as number) + 1;
    sumLog[b] = (sumLog[b] as number) + g;
  }
  const out: LiquidityObs = { lraw: [], timeWeights: [], notionalWeights: [] };
  for (let b = 0; b < B; b++) {
    const c = cnt[b] as number;
    if (c === 0) continue;
    out.lraw.push(sig6(Math.exp((sumLog[b] as number) / c)));
    out.timeWeights.push(Math.round(tw[b] as number));
    out.notionalWeights.push(sig6(nw[b] as number));
  }
  return out;
}

export interface HistoryOptions {
  floorTs?: number;
  liveOwnL?: OwnLiquidity;
  maxDays?: number;
}

/**
 * PolicyHistory at t from the market's aligned 5-minute series (S/R returns, the four volumes) and the trailing 7 days
 * of V2 swaps. Pure.
 */
export function buildPolicyHistory(market: PortfolioMarket, swaps: Pick<RealizedPortfolioMarket, 'swaps'>['swaps'], t: number, opts: HistoryOptions = {}): PolicyHistory {
  const E = Math.floor(t / SNAPSHOT_STEP_SEC) * SNAPSHOT_STEP_SEC;
  const maxRows = Math.round((opts.maxDays ?? HISTORY_MAX_DAYS) * STEPS_PER_DAY);
  const m0 = Math.min(market.base.returns5m.length, market.rReturns5m.length);
  let m = Math.min(m0, maxRows);
  // rows whose return uses a price before the floor: row i (of m) ends at E − (m−1−i)·300; keep ends ≥ floor + 600
  if (opts.floorTs !== undefined) {
    const firstEnd = opts.floorTs + 2 * SNAPSHOT_STEP_SEC;
    const keep = Math.floor((E - firstEnd) / SNAPSHOT_STEP_SEC) + 1;
    m = Math.max(0, Math.min(m, keep));
  }
  let sRet = tail(market.base.returns5m, m);
  let rRet = tail(market.rReturns5m, m);
  let vol: Record<PoolKey, number[]> = {
    'v2:9': tail(market.base.volumes5mUsd, m),
    'v1:160': tail(market.base.v1.volumes5mUsd, m),
    'v2:2': tail(market.p2.volumes5mUsd, m),
    'v1:156': tail(market.v156.volumes5mUsd, m),
  };
  // leading forward-filled prefix (before the first data): no price change and no volume anywhere
  let lead = 0;
  while (lead < m && sRet[lead] === 0 && rRet[lead] === 0 && POOLS.every((k) => (vol[k][lead] as number) <= 0)) lead++;
  if (lead > 0) {
    sRet = sRet.slice(lead);
    rRet = rRet.slice(lead);
    vol = Object.fromEntries(POOLS.map((k) => [k, vol[k].slice(lead)])) as Record<PoolKey, number[]>;
  }
  const S = market.base.S;
  const from = Math.max(opts.floorTs ?? -Infinity, t - LIQUIDITY_WINDOW_SEC);
  const liquidity = {} as Record<V2PoolKey, LiquidityObs>;
  for (const pool of V2_POOLS) liquidity[pool] = liquidityHistogram(pool, swaps[pool] ?? [], from, t, S, opts.liveOwnL?.[pool]);
  const h: PolicyHistory = {
    stepSec: 300,
    endTs: E,
    sRet,
    rRet,
    vol,
    hourlyS: hourlyFrom5m(sRet).slice(-HISTORY_MAX_DAYS * 24),
    hourlyR: hourlyFrom5m(rRet).slice(-HISTORY_MAX_DAYS * 24),
    liquidity,
    containsJump: containsDailyJump(rRet),
  };
  if (opts.floorTs !== undefined) h.floorTs = opts.floorTs;
  return h;
}

// ───────────────────────────────────────── incentives ─────────────────────────────────────────

/**
 * IncentiveContext at t. usdPerDayPer1k uses the analysis module's pool model (quick_check / capacity economics) on the
 * snapshot's market and history, so the briefing and the tools show the same incentive rate. Pure.
 */
export function buildIncentiveContext(market: PortfolioMarket, history: PolicyHistory, t: number, trendOverride: Partial<Record<PoolKey, number[]>> = {}): IncentiveContext {
  const ctx = market.context;
  const pseudo = { market, history } as unknown as SessionSnapshot; // poolModel reads market + history only
  const usdPerDayPer1k: Partial<Record<PoolKey, number>> = {};
  for (const pool of POOLS) {
    const pm = poolModel(pseudo, pool);
    if (!(pm.incUsdDayPool > 0)) {
      usdPerDayPer1k[pool] = 0;
      continue;
    }
    const l = lRawFor(pm, INCENTIVE_REF_USD, pm.kind === 'V2' ? INCENTIVE_REF_WIDTH : null);
    const inc = pm.incUsdDayPool * shareOf(pm, l).inc;
    usdPerDayPer1k[pool] = Number.isFinite(inc) ? sig6(inc) : 0;
  }
  const trend: Partial<Record<PoolKey, number[]>> = {};
  const hist = ctx?.p2LariHistory ?? [];
  if (hist.length > 0) {
    const S = market.base.S;
    const R = market.R;
    const usd = hist.slice(-MAX_TREND_EPOCHS).map((e) => e.saucePerDay * R * S + e.hbarPerDay * S);
    const cur = usd[usd.length - 1] as number;
    if (cur > 0) trend['v2:2'] = usd.map((x) => sig6(x / cur));
  }
  for (const [k, v] of Object.entries(trendOverride) as Array<[PoolKey, number[] | undefined]>) if (v && v.length > 0) trend[k] = v.slice(-MAX_TREND_EPOCHS);
  return {
    epoch: ctx?.lariEpoch ?? null,
    hoursToEpoch: ctx?.nextEpochStartTs !== undefined ? (ctx.nextEpochStartTs - t) / 3600 : null,
    usdPerDayPer1k,
    trend,
  };
}

// ───────────────────────────────────────── inputs ─────────────────────────────────────────

function floorOf(source: { readonly minDataTs?: number | undefined }, opts: PolicyInputOptions): number | undefined {
  return opts.floorTs ?? source.minDataTs;
}

function inputsFrom(market: PortfolioMarket, swaps: Pick<RealizedPortfolioMarket, 'swaps'>['swaps'], t: number, floor: number | undefined, opts: PolicyInputOptions): PolicyInputs {
  const hOpts: HistoryOptions = {};
  if (floor !== undefined) hOpts.floorTs = floor;
  if (opts.liveOwnL) hOpts.liveOwnL = opts.liveOwnL;
  const history = buildPolicyHistory(market, swaps, t, hOpts);
  const incentives = buildIncentiveContext(market, history, t, opts.incentiveTrend ?? {});
  return { t, market, history, incentives };
}

/**
 * Start of the trailing swap window: t − 7 d, but at least one 5-minute slot after the data floor (a realized interval
 * needs a price strictly before its start, and nothing before the floor may be read).
 */
export function liquidityWindowStart(floor: number | undefined, t: number): number {
  return Math.max(floor === undefined ? -Infinity : floor + SNAPSHOT_STEP_SEC, t - LIQUIDITY_WINDOW_SEC);
}

/** Market, history and incentives at t from a synchronous (replay) source. */
export function loadPolicyInputs(source: SnapshotSource, t: number, opts: PolicyInputOptions = {}): PolicyInputs {
  const floor = floorOf(source, opts);
  const market = source.portfolioMarketSync(t);
  const t0 = liquidityWindowStart(floor, t);
  const swaps = t0 < t ? source.realizedBetweenSync(t0, t).swaps : {};
  return inputsFrom(market, swaps, t, floor, opts);
}

/** Same as loadPolicyInputs for an async (live) source. */
export async function loadPolicyInputsAsync(source: AsyncSnapshotSource, t: number, opts: PolicyInputOptions = {}): Promise<PolicyInputs> {
  const floor = floorOf(source, opts);
  const market = await source.portfolioMarket(t);
  const t0 = liquidityWindowStart(floor, t);
  const swaps = t0 < t ? (await source.realizedBetween(t0, t)).swaps : {};
  return inputsFrom(market, swaps, t, floor, opts);
}

/** The engine policy's view of a pot at t (no memory, no session fields). */
export function enginePolicySnapshot(inputs: PolicyInputs, pot: PortfolioState, mandate: Mandate, risk: RiskBudget, activeRules: readonly ActiveRule[] = []): EnginePolicySnapshot {
  return { t: inputs.t, pot, market: inputs.market, history: inputs.history, incentives: inputs.incentives, mandate, risk, activeRules: [...activeRules] };
}

// ───────────────────────────────────────── snapshot ─────────────────────────────────────────

export interface SnapshotSessionArgs {
  runId: string;
  /** Session counter n (sessionId = `${runId}:S${n}`). */
  seq: number;
  mode: 'replay' | 'live';
  pot: PortfolioState;
  mandate: Mandate;
  risk: RiskBudget;
  memory: { head: string; digestJson: string };
  activeRules: ActiveRule[];
  trigger: string[];
  engine: EnginePolicyChoice;
  stats?: SessionSnapshot['stats'];
}

/** Assemble the snapshot from precomputed inputs (pure). */
export function assembleSessionSnapshot(inputs: PolicyInputs, a: SnapshotSessionArgs): SessionSnapshot {
  return {
    v: 1,
    engineVersion: AGENT_ENGINE_VERSION,
    sessionId: `${a.runId}:S${a.seq}`,
    runId: a.runId,
    seq: a.seq,
    t: inputs.t,
    mode: a.mode,
    trigger: [...a.trigger],
    pot: a.pot,
    market: inputs.market,
    history: inputs.history,
    incentives: inputs.incentives,
    mandate: { ...a.mandate },
    risk: { ...a.risk },
    engine: a.engine,
    activeRules: a.activeRules.map((r) => ({ ...r, rule: { ...r.rule } })),
    memory: { head: a.memory.head, digestJson: a.memory.digestJson },
    stats: a.stats ?? { hoursSinceLastSession: null, sessionsSoFar: 0 },
  };
}

export interface BuildSessionSnapshotArgs extends Omit<SnapshotSessionArgs, 'engine'> {
  source: SnapshotSource;
  t: number;
  /** The engine choice at t; computed with createEarnPolicyEngine().enginePolicy when absent. */
  engineChoice?: EnginePolicyChoice;
  liveOwnL?: OwnLiquidity;
  incentiveTrend?: Partial<Record<PoolKey, number[]>>;
  /** Precomputed inputs at t (skips the source reads). */
  inputs?: PolicyInputs;
}

/** One-shot builder: source reads at t → history/incentives → engine choice (unless given) → snapshot. */
export function buildSessionSnapshot(a: BuildSessionSnapshotArgs): SessionSnapshot {
  const opts: PolicyInputOptions = {};
  if (a.liveOwnL) opts.liveOwnL = a.liveOwnL;
  if (a.incentiveTrend) opts.incentiveTrend = a.incentiveTrend;
  const inputs = a.inputs ?? loadPolicyInputs(a.source, a.t, opts);
  if (inputs.t !== a.t) throw new Error(`buildSessionSnapshot: inputs at ${inputs.t}, expected ${a.t}`);
  const engine = a.engineChoice ?? createEarnPolicyEngine().enginePolicy(enginePolicySnapshot(inputs, a.pot, a.mandate, a.risk, a.activeRules ?? []));
  return assembleSessionSnapshot(inputs, { ...a, engine });
}

/** sha256 of the canonical snapshot (nothing excluded). */
export function snapshotHash(snap: SessionSnapshot): string {
  return hashObject(snap);
}

// ───────────────────────────────────────── compact form ─────────────────────────────────────────

export interface HistorySummary {
  endTs: number;
  rows: number;
  hourly: number;
  floorTs: number | null;
  containsJump: boolean;
  bins: Record<V2PoolKey, number>;
}

export interface MarketBrief {
  S: number;
  R: number;
  oracleS: number | null;
  stakingAprHbar: number;
  lariEpoch: number | null;
  nextEpochStartTs: number | null;
  incentives: Record<PoolKey, number>;
}

/** snapshot_json of a replay session / cycle: the market and history replaced by hashes + summaries. */
export interface CompactSessionSnapshot extends Omit<SessionSnapshot, 'market' | 'history'> {
  ref: 'historical' | 'live-summary';
  potHash: string;
  marketHash: string;
  market: MarketBrief;
  historyHash: string;
  history: HistorySummary;
  /** hashObject of the FULL snapshot. */
  snapshotHash: string;
}

export function marketBrief(m: PortfolioMarket): MarketBrief {
  return {
    S: m.base.S,
    R: m.R,
    oracleS: m.base.oracleS ?? null,
    stakingAprHbar: m.stakingAprHbar,
    lariEpoch: m.context?.lariEpoch ?? null,
    nextEpochStartTs: m.context?.nextEpochStartTs ?? null,
    incentives: { 'v2:9': m.p9Incentives.length, 'v1:160': m.v160.incentives.length, 'v2:2': m.p2.incentives.length, 'v1:156': m.v156.incentives.length },
  };
}

export function historySummary(h: PolicyHistory): HistorySummary {
  return {
    endTs: h.endTs,
    rows: h.sRet.length,
    hourly: h.hourlyS.length,
    floorTs: h.floorTs ?? null,
    containsJump: h.containsJump,
    bins: { 'v2:9': h.liquidity['v2:9']?.lraw.length ?? 0, 'v2:2': h.liquidity['v2:2']?.lraw.length ?? 0 },
  };
}

export function compactSessionSnapshot(snap: SessionSnapshot, ref: CompactSessionSnapshot['ref'] = 'historical', hash: string = snapshotHash(snap)): CompactSessionSnapshot {
  const { market, history, ...rest } = snap;
  return {
    ...rest,
    ref,
    potHash: hashObject(snap.pot),
    marketHash: hashObject(market),
    market: marketBrief(market),
    historyHash: hashObject(history),
    history: historySummary(history),
    snapshotHash: hash,
  };
}
