/**
 * EARNING MODE realized-path valuation (paper pot + decision grading): the generic version of
 * src/engine/valuation.ts over every registered pool, plus incentives and native staking.
 *
 * Accrual over one interval [t0, t1) of a RealizedPortfolioMarket (all rewards are TOKENS, valued at mark):
 *   V2 fees   per real Swap event, for each V2 position of the pot (any registry V2 pool): when the swap's tick
 *             is inside the position's tick range (Uniswap rule tickLower ≤ tick < tickUpper, fractional bounds as
 *             in the base engine), fee = input amount × feeRate × lpShare × ℓraw/(L_swap + ℓraw), paid in the
 *             swap's INPUT token (the positive amount). For pool 9 this is exactly `accrueSwapFees`.
 *             Orientation comes from the registry (src/data/pools.ts): pool 9 quote = token0 (USDC) → P = S
 *             decreases as the tick increases; pool 2 quote = token1 (WHBAR) → P = R increases with the tick.
 *   LARI      per second between consecutive swaps (V2, program 'lari'): the tick and active liquidity in force
 *             are those after the latest swap; share = lariShare(ℓraw, L_after_latest_swap, inRange); each stream
 *             is clipped to its [startTs, endTs) ∩ [t0, t1). Before the first swap of the interval the state is
 *             (in order of preference) the given state at t0 (`v2StateAtT0`: the ledger remembers the last swap of
 *             the previous interval), else the PRE-state implied by the first swap (√P_pre = √P_post − Δy_eff/L,
 *             exact when the swap crosses no initialized tick; L unchanged), else the first swap's own state.
 *             No swap and no known state → no LARI for that pool in the interval (warning).
 *   V1 fees   from realized 5-minute USD volumes (like `accrueV1Fees`): vol × feeRate × lpShare × ℓraw/(poolLraw + ℓraw),
 *             booked in the pool's QUOTE token: USDC for v1:160 (identical to the base ledger), HBAR for v1:156
 *             converted at S_end (approximation: the interval's volumes are valued at the end price).
 *   V1 farm   per second while the LP is staked (program 'v1farm'): rate × ourLP/(stakedLP + ourLP) with
 *             ourLP = ℓraw × lpSupplyRaw / poolLraw. APPROXIMATION: the pool's LP supply / L ratio is taken as
 *             constant over the interval; when the LP supply is unknown it is assumed equal to poolLraw (ourLP = ℓraw),
 *             which OVERstates the share when the supply is below √(r0·r1) (measured 0.665 on v1:160, 0.94 on
 *             v1:156 in Sept 2026) — a warning is emitted. Our paper LP is never inside stakedLP.
 *   Staking   idle HBAR × stakingAprHbar × dt / (365·86400) when pot.stakeIdleHbar (accrued HBAR, no compounding
 *             inside the interval; accrued HBAR and HBAR inside positions do not earn it).
 *
 * Everything is pure. Positions and idle tokens do not change inside an interval (only `applyPortfolioTarget` does).
 */
import { lariShare } from '../data/incentives.ts';
import { getPool, lScale, tickFromS, type PoolMeta, type TokenMeta } from '../data/pools.ts';
import type { SwapEvent } from '../types.ts';
import { type Asset, type AssetAmounts, type IncentiveStream, type PoolKey, type PortfolioState, type RealizedPortfolioMarket, type V1PoolKey, type V1Position, type V2PoolKey, type V2Position } from './contract.ts';
import { addAssets, assetUsd, clonePortfolio, emptyAssets, navUsd, priceOf, valueUsd } from './portfolio.ts';

export const YEAR_SEC = 365 * 86_400;
const Q96 = 2 ** 96;
const LN_TICK = Math.log(1.0001);

// ───────────────────────────── extra types ─────────────────────────────

/** Pool state after a swap: the tick and active liquidity (raw) in force until the next swap. */
export interface V2SwapState {
  tick: number;
  liquidity: string; // raw active liquidity (decimal string, JSON-safe)
  ts?: number;
}

/**
 * Optional extras a source MAY attach to a RealizedPortfolioMarket (structural extension of the contract type):
 * the V2 state in force at t0 and the V1 LP supply (needed for the exact farm share).
 */
export interface RealizedExtras {
  v2StateAtT0?: Partial<Record<V2PoolKey, V2SwapState>>;
  v1LpSupplyRaw?: Partial<Record<V1PoolKey, number>>;
}
export type RealizedPortfolioMarketExt = RealizedPortfolioMarket & RealizedExtras;

/** Fallbacks used when the realized market lacks a value (the market's own values always win). */
export interface AccrueOptions {
  v2StateAtT0?: Partial<Record<V2PoolKey, V2SwapState>>;
  v1PoolLraw?: Partial<Record<V1PoolKey, number>>;
  v1LpSupplyRaw?: Partial<Record<V1PoolKey, number>>;
  v1StakedLpRaw?: Partial<Record<V1PoolKey, number>>;
}

export interface Earned {
  fees: AssetAmounts;
  incentives: AssetAmounts;
  stakingHbar: number;
}

export interface AccrueResult {
  /** The pot with `accrued` updated and ts = t1 (positions and idle unchanged). */
  pot: PortfolioState;
  earned: Earned;
  /** Fees / incentives per pool held. */
  byPool: Partial<Record<PoolKey, { fees: AssetAmounts; incentives: AssetAmounts }>>;
  /** Per V2 pool with swaps (or a known state): the state after the last swap of the interval. */
  lastV2State: Partial<Record<V2PoolKey, V2SwapState>>;
  warnings: string[];
}

export interface TickRange {
  tickLower: number;
  tickUpper: number;
}

export interface ExitCheck {
  startTs: number;
  stepSec: number;
}

// ───────────────────────────── helpers ─────────────────────────────

export function emptyEarned(): Earned {
  return { fees: emptyAssets(), incentives: emptyAssets(), stakingHbar: 0 };
}

export function addEarned(a: Earned, b: Earned): Earned {
  return { fees: addAssets(a.fees, b.fees), incentives: addAssets(a.incentives, b.incentives), stakingHbar: a.stakingHbar + b.stakingHbar };
}

/** Asset of a registry token (WHBAR is booked as HBAR). */
export function assetOfToken(t: TokenMeta): Asset {
  if (t.symbol === 'USDC') return 'USDC';
  if (t.symbol === 'WHBAR') return 'HBAR';
  if (t.symbol === 'SAUCE') return 'SAUCE';
  throw new Error(`no earning-mode asset for token ${t.symbol}`);
}

function num(v: string | number, what: string): number {
  const x = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(x)) throw new Error(`swap ${what} is not a number: ${v}`);
  return x;
}

/** Snap fractional ticks that are integers up to float noise (tick-aligned bounds built by sFromTick). */
function snapTick(t: number): number {
  const r = Math.round(t);
  return Math.abs(t - r) < 1e-9 ? r : t;
}

/** Tick bounds of a V2 band [Pa, Pb] (P units) in a registry pool, whatever its orientation. */
export function v2TickBounds(pool: V2PoolKey, Pa: number, Pb: number): TickRange {
  if (!(Pa > 0 && Pb > Pa) || !Number.isFinite(Pb)) throw new Error(`invalid V2 band [${Pa}, ${Pb}] for ${pool}`);
  const meta = getPool(pool);
  const a = snapTick(tickFromS(meta, Pa));
  const b = snapTick(tickFromS(meta, Pb));
  return { tickLower: Math.min(a, b), tickUpper: Math.max(a, b) };
}

/** Uniswap activity rule: tickLower ≤ tick < tickUpper. */
export function inTickRange(tick: number, r: TickRange): boolean {
  return tick >= r.tickLower && tick < r.tickUpper;
}

/** The V2 position is active at price P (its pool's P units) by the fee rule. */
export function v2ActiveAt(pos: Pick<V2Position, 'pool' | 'Pa' | 'Pb'>, P: number): boolean {
  if (!(P > 0) || !Number.isFinite(P)) throw new Error(`price must be positive, got ${P}`);
  return inTickRange(tickFromS(getPool(pos.pool), P), v2TickBounds(pos.pool, pos.Pa, pos.Pb));
}

/** Swaps with t0 ≤ ts < t1, in time order (stable for equal ts). */
export function swapsInInterval(swaps: readonly SwapEvent[] | undefined, t0: number, t1: number): SwapEvent[] {
  if (!swaps || swaps.length === 0) return [];
  const out = swaps.filter((s) => s.ts >= t0 && s.ts < t1);
  for (let i = 1; i < out.length; i++) {
    if ((out[i] as SwapEvent).ts < (out[i - 1] as SwapEvent).ts) {
      return out.map((s, k) => ({ s, k })).sort((a, b) => a.s.ts - b.s.ts || a.k - b.k).map((x) => x.s);
    }
  }
  return out;
}

export function stateOfSwap(sw: SwapEvent): V2SwapState {
  return { tick: sw.tick, liquidity: sw.liquidity, ts: sw.ts };
}

/**
 * Pool state just BEFORE a swap, implied by its amounts: √P_pre = √P_post − Δy_eff / L (p = token1/token0 raw,
 * Δy = amount1, net of the fee when token1 is the input), tick_pre = ⌊2·ln √P_pre / ln 1.0001⌋, L unchanged.
 * Exact when the swap crosses no initialized tick; undefined when it cannot be derived (L = 0, √P_pre ≤ 0).
 */
export function preSwapState(sw: SwapEvent, feeRate: number): V2SwapState | undefined {
  const L = Number(sw.liquidity);
  const a1 = Number(sw.amount1);
  if (!(L > 0) || !Number.isFinite(a1)) return undefined;
  const sqrtPost = Number(BigInt(sw.sqrtPriceX96)) / Q96;
  const dy = a1 > 0 ? a1 * (1 - feeRate) : a1;
  const sqrtPre = sqrtPost - dy / L;
  if (!(sqrtPre > 0) || !Number.isFinite(sqrtPre)) return undefined;
  return { tick: Math.floor((2 * Math.log(sqrtPre)) / LN_TICK), liquidity: sw.liquidity, ts: sw.ts };
}

function overlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

type TimedStream = IncentiveStream & { startTs: number; endTs: number };

function streamsOf(rm: RealizedPortfolioMarket, pool: PoolKey, program: IncentiveStream['program']): TimedStream[] {
  return (rm.incentives[pool] ?? []).filter((s) => s.program === program && Number.isFinite(s.ratePerSec) && s.ratePerSec !== 0);
}

// ───────────────────────────── per-position accrual ─────────────────────────────

/** V2 fees of one position on the given swaps (in interval, ordered). */
export function v2FeesOnSwaps(pos: V2Position, swaps: readonly SwapEvent[], meta: PoolMeta = getPool(pos.pool)): AssetAmounts {
  const out = emptyAssets();
  if (!(pos.L > 0)) return out;
  const range = v2TickBounds(pos.pool, pos.Pa, pos.Pb);
  const lraw = pos.L * lScale(meta);
  const k = meta.feeRate * meta.lpShare;
  const as0 = assetOfToken(meta.token0);
  const as1 = assetOfToken(meta.token1);
  const d0 = 10 ** meta.token0.decimals;
  const d1 = 10 ** meta.token1.decimals;
  let f0 = 0;
  let f1 = 0;
  for (const sw of swaps) {
    if (!inTickRange(sw.tick, range)) continue;
    const L = num(sw.liquidity, 'liquidity');
    const share = lraw / (Math.max(0, L) + lraw);
    const a0 = num(sw.amount0, 'amount0');
    const a1 = num(sw.amount1, 'amount1');
    if (a0 > 0) f0 += (a0 / d0) * k * share;
    if (a1 > 0) f1 += (a1 / d1) * k * share;
  }
  out[as0] += f0;
  out[as1] += f1;
  return out;
}

/**
 * LARI of one V2 position over [t0, t1): piecewise-constant state between swaps (see module doc).
 * Returns the incentives and the state after the last swap (or the initial state when there is none).
 */
export function v2LariOnSwaps(
  pos: V2Position,
  swaps: readonly SwapEvent[],
  streams: readonly TimedStream[],
  t0: number,
  t1: number,
  stateAtT0: V2SwapState | undefined,
  meta: PoolMeta = getPool(pos.pool),
): { incentives: AssetAmounts; state0: V2SwapState | undefined; missingState: boolean } {
  const out = emptyAssets();
  const first = swaps[0];
  const state0 = stateAtT0 ?? (first ? (preSwapState(first, meta.feeRate) ?? stateOfSwap(first)) : undefined);
  if (!(pos.L > 0) || streams.length === 0) return { incentives: out, state0, missingState: false };
  const range = v2TickBounds(pos.pool, pos.Pa, pos.Pb);
  const lraw = pos.L * lScale(meta);
  let missingState = false;
  const seg = (a: number, b: number, st: V2SwapState | undefined) => {
    if (!(b > a)) return;
    if (!st) {
      if (streams.some((s) => overlap(a, b, Math.max(s.startTs, t0), Math.min(s.endTs, t1)) > 0)) missingState = true;
      return;
    }
    const share = lariShare(lraw, num(st.liquidity, 'liquidity'), inTickRange(st.tick, range));
    if (share === 0) return;
    for (const s of streams) {
      const dt = overlap(a, b, Math.max(s.startTs, t0), Math.min(s.endTs, t1));
      if (dt > 0) out[s.asset] += s.ratePerSec * dt * share;
    }
  };
  let cur = state0;
  let start = t0;
  for (const sw of swaps) {
    seg(start, sw.ts, cur);
    cur = stateOfSwap(sw);
    start = Math.max(start, sw.ts);
  }
  seg(start, t1, cur);
  return { incentives: out, state0, missingState };
}

/** V1 LP share of the pool's fees: ℓraw/(poolLraw + ℓraw). */
function v1Share(pos: V1Position, poolLraw: number, meta: PoolMeta): number {
  const lraw = pos.L * lScale(meta);
  return lraw / (Math.max(0, poolLraw) + lraw);
}

// ───────────────────────────── accrual ─────────────────────────────

/**
 * Pure: accrue fees, incentives and staking on the pot over [rm.t0, rm.t1). Returns a new pot (accrued += earned,
 * ts = t1) plus the earned tokens. Throws when a held V1 position needs the pool liquidity (or a staked one the
 * farm's staked LP) and neither the market nor the fallbacks provide it.
 */
export function accrueRealized(pot: PortfolioState, rm: RealizedPortfolioMarket, opts: AccrueOptions = {}): AccrueResult {
  const ext = rm as RealizedPortfolioMarketExt;
  const { t0, t1 } = rm;
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) throw new Error(`accrueRealized: invalid interval [${t0}, ${t1})`);
  const earned = emptyEarned();
  const byPool: AccrueResult['byPool'] = {};
  const lastV2State: AccrueResult['lastV2State'] = {};
  const warnings: string[] = [];
  const swapsByPool = new Map<V2PoolKey, SwapEvent[]>();
  const swapsFor = (k: V2PoolKey) => {
    let s = swapsByPool.get(k);
    if (!s) {
      s = swapsInInterval(rm.swaps[k], t0, t1);
      swapsByPool.set(k, s);
    }
    return s;
  };

  for (const pos of pot.positions) {
    const meta = getPool(pos.pool);
    const fees = emptyAssets();
    let inc = emptyAssets();
    if (pos.kind === 'V2') {
      const swaps = swapsFor(pos.pool);
      const f = v2FeesOnSwaps(pos, swaps, meta);
      fees.USDC += f.USDC;
      fees.HBAR += f.HBAR;
      fees.SAUCE += f.SAUCE;
      const st0 = ext.v2StateAtT0?.[pos.pool] ?? opts.v2StateAtT0?.[pos.pool];
      const lari = v2LariOnSwaps(pos, swaps, streamsOf(rm, pos.pool, 'lari'), t0, t1, st0, meta);
      inc = lari.incentives;
      if (lari.missingState) warnings.push(`${pos.pool}: no swap and no known pool state in [${t0}, ${t1}): LARI not accrued`);
    } else {
      const vols = rm.v1VolumesUsd[pos.pool] ?? [];
      let vol = 0;
      for (const v of vols) if (Number.isFinite(v) && v > 0) vol += v;
      const poolLraw = rm.v1PoolLraw[pos.pool] ?? opts.v1PoolLraw?.[pos.pool];
      const needL = (vol > 0 || (pos.staked && streamsOf(rm, pos.pool, 'v1farm').length > 0)) && pos.L > 0;
      if (needL && (poolLraw === undefined || !Number.isFinite(poolLraw) || poolLraw < 0)) {
        throw new Error(`accrueRealized: a ${pos.pool} position is held but the pool liquidity (v1PoolLraw) is unknown`);
      }
      if (vol > 0 && pos.L > 0 && poolLraw !== undefined) {
        const usd = vol * meta.feeRate * meta.lpShare * v1Share(pos, poolLraw, meta);
        const qa = assetOfToken(meta.quoteIndex === 0 ? meta.token0 : meta.token1);
        fees[qa] += qa === 'USDC' ? usd : usd / assetUsd(qa, rm.S_end, rm.R_end);
      }
      const farm = streamsOf(rm, pos.pool, 'v1farm');
      if (pos.staked && pos.L > 0 && farm.length > 0 && poolLraw !== undefined && poolLraw > 0) {
        const staked = rm.v1StakedLpRaw[pos.pool] ?? opts.v1StakedLpRaw?.[pos.pool];
        if (staked === undefined || !Number.isFinite(staked) || staked < 0) throw new Error(`accrueRealized: a staked ${pos.pool} position is held but the farm's staked LP is unknown`);
        let supply = ext.v1LpSupplyRaw?.[pos.pool] ?? opts.v1LpSupplyRaw?.[pos.pool];
        if (supply === undefined || !(supply > 0)) {
          warnings.push(`${pos.pool}: LP supply unknown, farm share assumes lpSupply = poolLraw`);
          supply = poolLraw;
        }
        const ourLp = (pos.L * lScale(meta) * supply) / poolLraw;
        const share = ourLp / (staked + ourLp);
        for (const s of farm) {
          const dt = overlap(t0, t1, s.startTs, s.endTs);
          if (dt > 0) inc[s.asset] += s.ratePerSec * dt * share;
        }
      }
    }
    byPool[pos.pool] = { fees, incentives: inc };
    earned.fees = addAssets(earned.fees, fees);
    earned.incentives = addAssets(earned.incentives, inc);
  }

  // State carried to the next interval, for every V2 pool with data (held or not).
  for (const k of ['v2:9', 'v2:2'] as const) {
    const swaps = swapsFor(k);
    const last = swaps[swaps.length - 1];
    const known = ext.v2StateAtT0?.[k] ?? opts.v2StateAtT0?.[k];
    if (last) lastV2State[k] = stateOfSwap(last);
    else if (known) lastV2State[k] = { ...known };
  }

  if (pot.stakeIdleHbar && pot.idle.HBAR > 0 && rm.stakingAprHbar > 0 && t1 > t0) {
    earned.stakingHbar = (pot.idle.HBAR * rm.stakingAprHbar * (t1 - t0)) / YEAR_SEC;
  }

  const out = clonePortfolio(pot);
  out.accrued = addAssets(addAssets(out.accrued, earned.fees), earned.incentives);
  out.accrued.HBAR += earned.stakingHbar;
  out.ts = t1;
  return { pot: out, earned, byPool, lastV2State, warnings };
}

// ───────────────────────────── outcome ─────────────────────────────

/**
 * True if the price left the V2 band at some swap (or, with `exitCheck`, at the closing swap of some step,
 * like the forecast) or at the end (P_end outside [Pa, Pb]). Generic version of exitedV2Range.
 */
export function exitedV2Band(pos: V2Position, swaps: readonly SwapEvent[], P_end: number, exitCheck?: ExitCheck): boolean {
  if (!(pos.L > 0)) return false;
  if (P_end < pos.Pa || P_end > pos.Pb) return true;
  const range = v2TickBounds(pos.pool, pos.Pa, pos.Pb);
  if (!exitCheck) {
    for (const sw of swaps) if (!inTickRange(sw.tick, range)) return true;
    return false;
  }
  const { startTs, stepSec } = exitCheck;
  if (!(stepSec > 0)) throw new Error(`exitCheck.stepSec must be > 0, got ${stepSec}`);
  const bucket = (sw: SwapEvent) => Math.floor((sw.ts - startTs) / stepSec);
  for (let i = 0; i < swaps.length; i++) {
    const sw = swaps[i] as SwapEvent;
    const next = swaps[i + 1];
    if (next !== undefined && bucket(next) === bucket(sw)) continue;
    if (!inTickRange(sw.tick, range)) return true;
  }
  return false;
}

export interface RealizedComponents {
  fees: number;
  incentives: number;
  staking: number;
  /** rel − fees − incentives − staking: value change of positions + idle vs the benchmark (LVR, SAUCE-vs-HBAR, costs already in the target). */
  priceEffect: number;
}

export interface RealizedPortfolioOutcome {
  navEnd: number;
  benchEnd: number;
  /** navEnd − benchEnd (USD at the end prices). */
  rel: number;
  /** USD at (S_end, R_end); fees + incentives + staking + priceEffect = rel. */
  components: RealizedComponents;
  /** Per V2 pool held by the target: the band was left during the interval (or at its end). */
  exited: Partial<Record<V2PoolKey, boolean>>;
  endState: PortfolioState;
  earned: Earned;
  warnings: string[];
}

export interface OutcomeOptions extends AccrueOptions {
  exitCheck?: ExitCheck;
}

/**
 * Value `target` (a pot right after a decision, costs already deducted) on the realized path and compare with
 * holding `benchmark` (token amounts; normally benchmarkHoldings(pot, S0, R0): SAUCE counted as HBAR, never staked).
 */
export function realizedPortfolioOutcome(target: PortfolioState, benchmark: AssetAmounts, rm: RealizedPortfolioMarket, opts: OutcomeOptions = {}): RealizedPortfolioOutcome {
  const S = rm.S_end;
  const R = rm.R_end;
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S_end must be a positive price, got ${S}`);
  if (!(R > 0) || !Number.isFinite(R)) throw new Error(`R_end must be a positive price, got ${R}`);
  const acc = accrueRealized(target, rm, opts);
  const navEnd = navUsd(acc.pot, S, R);
  const benchEnd = valueUsd(benchmark, S, R);
  const rel = navEnd - benchEnd;
  const fees = valueUsd(acc.earned.fees, S, R);
  const incentives = valueUsd(acc.earned.incentives, S, R);
  const staking = acc.earned.stakingHbar * S;
  const exited: Partial<Record<V2PoolKey, boolean>> = {};
  for (const p of target.positions) {
    if (p.kind !== 'V2' || !(p.L > 0)) continue;
    exited[p.pool] = exitedV2Band(p, swapsInInterval(rm.swaps[p.pool], rm.t0, rm.t1), priceOf(p.pool, S, R), opts.exitCheck);
  }
  return {
    navEnd,
    benchEnd,
    rel,
    components: { fees, incentives, staking, priceEffect: rel - fees - incentives - staking },
    exited,
    endState: acc.pot,
    earned: acc.earned,
    warnings: acc.warnings,
  };
}
