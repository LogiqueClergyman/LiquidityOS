/**
 * quick_check (research/16 §2): closed-form per-day economics of ONE band (V2, centred ±w) or full-range position
 * (V1) of size fracNav × NAV, from the frozen snapshot. Pure: no clock, no I/O.
 *
 * Also the shared analysis library used by capacity.ts and inspect-pool.ts: the closed forms (LVR, P(stay), expected
 * time in range, expected exit time), the empirical τ-reset re-centre count, the pool model built from the snapshot
 * (price family, fee/incentive parameters, share functions Φ(ℓ)), and the re-centre cost estimate.
 *
 * Accounting per unit position value V per day (research/16 §2):
 *   fee  = volUsdDay·γ·s_LP·κ_fee·Φ_fee(ℓ)/V            (V2: while in range; κ_fee 0.7 on the SH V2 pool, the market's
 *                                                       feeCalibration on the HU V2 pool, 1 on V1)
 *   inc  = Σ streams rate·86,400·price·Φ(ℓ)/V           (V2 LARI while in range; V1 farm when staked)
 *   lvr  = σ²·√P/(4·v_L(P))  (centred ±w ≈ σ²/(4w)); full range σ²/8; σ = EWMA-3d hourly σ per day of the pool price
 *   rc   = n_rc·C_rc/V with n_rc the EMPIRICAL τ-reset count on the trailing 5-minute closes (GBM 1/E[τ] reported)
 *   stk  = −f_A·V·APR/365, the staking forgone on the value moved out of idle (staked) TOKEN_A
 *   net  = fee + inc − lvr − rc + stk
 * Φ(ℓ) = Σ w_i·ℓ/(L_i + ℓ)/Σ w_i over the snapshot's 7-day histogram of competing active L_raw (time weights for
 * incentives, swap-notional weights for fees); V1: ℓ/(L_pool + ℓ) for fees, ourLP/(stakedLP + ourLP) for the farm.
 */
import type { Asset, IncentiveStream, PoolKey } from '../../earn/contract.ts';
import { POOL_FAMILY } from '../../earn/contract.ts';
import { DEFAULT_EARN_COSTS, clmmBuyBaseExactOut, clmmSellBaseExactIn, profileArrays, profileLAt, type ProfileArrays } from '../../earn/costs.ts';
import { navUsd } from '../../earn/portfolio.ts';
import { swapFeeAndImpactUsd } from '../../engine/costs.ts';
import { MAX_LEG_FRAC_NAV, WIDTHS_PCT, type LiquidityObs, type SessionSnapshot, type WidthPct } from '../contract.ts';
import { AnalysisArgError, fmt, fmtN } from './format.ts';
import { type SeriesId, finiteOrZero, sigmaRvDay } from './vol-forecasts.ts';

export { AnalysisArgError } from './format.ts';

export const DAY_SEC = 86_400;
export const STEPS_PER_DAY = 288;
export const POOL_KEYS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
/** Fee calibration of the SH V2 pool (research/16 §1.5: modeled 5-minute fees × 0.7 match the per-swap ledger). */
export const KAPPA_FEE_SH_V2 = 0.7;
/** Trailing window for the fee volume (days). */
export const FEE_VOLUME_DAYS = 7;

// ───────────────────────────────────────── closed forms ─────────────────────────────────────────

/** Value per unit (human) L of a band [Pa, Pb] at P, in quote units. */
export function vPerL(P: number, Pa: number, Pb: number): number {
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return (1 / sa - 1 / sb) * P;
  if (P >= Pb) return sb - sa;
  const s = Math.sqrt(P);
  return 2 * s - sa - P / sb;
}

/** Instantaneous LVR per unit value per unit σ² (in range): √P/(4·v_L(P)); 0 out of range (Milionis et al. 2022). */
export function lvrPerValuePerVar(P: number, Pa: number, Pb: number): number {
  if (P <= Pa || P >= Pb) return 0;
  return Math.sqrt(P) / (4 * vPerL(P, Pa, Pb));
}

/** Centred ±w band: LVR/V per σ² = 1/(4(2 − √(1−w) − 1/√(1+w))) ≈ 1/(4w). */
export function lvrCentred(w: number): number {
  return 1 / (4 * (2 - Math.sqrt(1 - w) - 1 / Math.sqrt(1 + w)));
}

/** Full-range (constant product) LVR/V per σ². */
export const LVR_FULL_RANGE = 1 / 8;

/** Log distances of a centred ±w band: a = −ln(1−w) (down), b = ln(1+w) (up). */
export function bandLogs(w: number): { a: number; b: number } {
  return { a: -Math.log(1 - w), b: Math.log(1 + w) };
}

/** Standard normal CDF via erfc (W. J. Cody rational approximation through Numerical Recipes erfcc, |rel err| < 1.2e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - 0.5 * r : 0.5 * r;
}

/** Driftless P(BM with variance σ² per day stays in (−a, b) up to T days), method of images. */
export function pStayImages(a: number, b: number, sigma: number, T: number, K = 6): number {
  const W = a + b;
  const s = sigma * Math.sqrt(T);
  if (!(s > 0)) return 1;
  let p = 0;
  for (let k = -K; k <= K; k++) {
    p += normCdf((b - 2 * k * W) / s) - normCdf((-a - 2 * k * W) / s) - normCdf((-b + 2 * k * W) / s) + normCdf((-a - 2 * b + 2 * k * W) / s);
  }
  return Math.min(1, Math.max(0, p));
}

/** P(stay in (−a, b) up to T) for BM with drift μ and variance σ² per day: eigenfunction series (fast for large σ²T/W²). */
export function pStayEigen(a: number, b: number, sigma: number, T: number, mu = 0, nTerms = 400): number {
  const W = a + b;
  const s2 = sigma * sigma;
  if (!(s2 > 0) || !(T > 0)) return 1;
  const c = mu / s2;
  let sum = 0;
  for (let n = 1; n <= nTerms; n++) {
    const k = (n * Math.PI) / W;
    const integ = (k * (1 - (n % 2 === 0 ? 1 : -1) * Math.exp(c * W))) / (c * c + k * k);
    const term = (2 / W) * integ * Math.sin(k * a) * Math.exp(-0.5 * s2 * k * k * T);
    sum += term;
    if (n > 20 && Math.abs(term) < 1e-15) break;
  }
  return Math.min(1, Math.max(0, Math.exp(-c * a - (mu * mu * T) / (2 * s2)) * sum));
}

/**
 * P(stay in (−a, b) up to T days) of the log price (σ per day, drift μ): images (driftless; the drift is negligible
 * there) when σ√T/W < 0.5, else the eigen series with drift.
 */
export function pStay(a: number, b: number, sigma: number, T: number, mu = 0): number {
  const x = (sigma * Math.sqrt(T)) / (a + b);
  return x < 0.5 ? pStayImages(a, b, sigma, T) : pStayEigen(a, b, sigma, T, mu);
}

/** Expected fraction of [0, T] that a STATIC band (−a, b) contains the free BM with drift μ (midpoint rule, n nodes). */
export function expectedTimeInRange(a: number, b: number, sigma: number, T: number, mu = 0, n = 400): number {
  if (!(sigma > 0)) return 1;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const t = ((i + 0.5) / n) * T;
    const sd = sigma * Math.sqrt(t);
    s += normCdf((b - mu * t) / sd) - normCdf((-a - mu * t) / sd);
  }
  return s / n;
}

/** Expected first exit time (days) of (−a, b) for BM with drift μ, variance σ² per day (driftless: ab/σ²). */
export function expectedExitTime(a: number, b: number, sigma: number, mu = 0): number {
  const s2 = sigma * sigma;
  if (!(s2 > 0)) return Infinity;
  if (Math.abs(mu) < 1e-12 * s2 || Math.abs((2 * mu * Math.max(a, b)) / s2) < 1e-9) return (a * b) / s2;
  const sc = (x: number) => Math.exp((-2 * mu * x) / s2);
  const pb = (sc(0) - sc(-a)) / (sc(b) - sc(-a));
  return (b * pb - a * (1 - pb)) / mu;
}

/**
 * Empirical τ-reset re-centre count on 5-minute log returns: the band is centred on the close that triggered the last
 * re-centre (the first close initially); a re-centre happens at every close beyond ±w of the centre (strictly).
 */
export function tauResetCount(ret5m: ArrayLike<number>, w: number): number {
  const lo = Math.log(1 - w);
  const hi = Math.log(1 + w);
  let x = 0;
  let c = 0;
  let n = 0;
  for (let i = 0; i < ret5m.length; i++) {
    x += ret5m[i] as number;
    const d = x - c;
    if (d < lo || d > hi) {
      c = x;
      n++;
    }
  }
  return n;
}

// ───────────────────────────────────────── pool model from the snapshot ─────────────────────────────────────────

export interface PoolModel {
  pool: PoolKey;
  kind: 'V2' | 'V1';
  series: SeriesId; // price series of the pool: S (HU family) or R (SH family)
  /** Pool price in its own units (internal only; never emitted). */
  P: number;
  S: number;
  R: number;
  /** USD per quote unit (HU: 1, SH: S). */
  quoteUsd: number;
  lScale: number;
  feeRate: number;
  lpShare: number;
  kappaFee: number;
  incentives: IncentiveStream[];
  /** Whole-pool incentive value at the snapshot prices (USD/day; internal only). */
  incUsdDayPool: number;
  /** Trailing 7-day mean pool volume (USD/day; internal only). */
  volUsdDay: number;
  /** 5-minute log returns of the pool's price series (history). */
  ret5m: number[];
  /** EWMA-3d hourly σ of the pool price, per day. */
  sigmaDay: number;
  stakingApr: number;
  /** V2: active-L step profile (pool P units) and the 7-day histogram of competing active L. */
  profile?: ProfileArrays;
  liq?: LiquidityObs;
  /** V1 pool LP accounting. */
  poolLraw?: number;
  lpSupplyRaw?: number;
  stakedLpRaw?: number;
  /** The share functions used the profile L at the price (empty histogram). */
  shareFallback: boolean;
}

export function assetPriceUsd(a: Asset, S: number, R: number): number {
  return a === 'USDC' ? 1 : a === 'HBAR' ? S : R * S;
}

export function streamsUsdPerDay(streams: readonly IncentiveStream[], S: number, R: number): number {
  let u = 0;
  for (const x of streams) if (x.ratePerSec > 0 && Number.isFinite(x.ratePerSec)) u += x.ratePerSec * DAY_SEC * assetPriceUsd(x.asset, S, R);
  return u;
}

/** Trailing mean of a 5-minute volume series per day over the last `days` (fewer rows when not available). */
export function trailingVolUsdDay(vol5m: readonly number[] | undefined, days = FEE_VOLUME_DAYS): number {
  if (!vol5m || vol5m.length === 0) return 0;
  const k = Math.min(vol5m.length, days * STEPS_PER_DAY);
  let s = 0;
  for (let i = vol5m.length - k; i < vol5m.length; i++) {
    const v = vol5m[i] as number;
    if (v > 0 && Number.isFinite(v)) s += v;
  }
  return (s * STEPS_PER_DAY) / k;
}

function histWeightSum(w: readonly number[] | undefined): number {
  let s = 0;
  for (const x of w ?? []) if (x > 0 && Number.isFinite(x)) s += x;
  return s;
}

export function assertPool(pool: unknown): asserts pool is PoolKey {
  if (!POOL_KEYS.includes(pool as PoolKey)) throw new AnalysisArgError('pool must be one of the four pool aliases');
}

/** Pool model of one pool from the frozen snapshot. */
export function poolModel(snap: SessionSnapshot, pool: PoolKey): PoolModel {
  assertPool(pool);
  const m = snap.market;
  const S = m.base.S;
  const R = m.R;
  const family = POOL_FAMILY[pool];
  const series: SeriesId = family === 'HU' ? 'S' : 'R';
  const quoteUsd = family === 'HU' ? 1 : S;
  const ret5m = finiteOrZero(series === 'S' ? snap.history.sRet : snap.history.rRet);
  const base = {
    pool,
    series,
    S,
    R,
    quoteUsd,
    ret5m,
    sigmaDay: sigmaRvDay(snap.history, series),
    volUsdDay: trailingVolUsdDay(snap.history.vol[pool]),
    stakingApr: m.stakingAprHbar,
  };
  if (pool === 'v2:9' || pool === 'v2:2') {
    const isP9 = pool === 'v2:9';
    const profile = profileArrays(isP9 ? m.base.liquidityProfile : m.p2.liquidityProfile);
    const liq = snap.history.liquidity[pool];
    const incentives = isP9 ? m.p9Incentives : m.p2.incentives;
    const P = isP9 ? S : m.p2.P > 0 ? m.p2.P : R;
    return {
      ...base,
      kind: 'V2',
      P,
      lScale: isP9 ? 1e7 : m.p2.lScale,
      feeRate: isP9 ? m.base.feeRate : m.p2.feeRate,
      lpShare: isP9 ? m.base.lpShare : m.p2.lpShare,
      kappaFee: isP9 ? (m.base.feeCalibration ?? 1) : KAPPA_FEE_SH_V2,
      incentives,
      incUsdDayPool: streamsUsdPerDay(incentives, S, R),
      profile,
      liq,
      shareFallback: !(liq && liq.lraw.length > 0 && histWeightSum(liq.timeWeights) > 0),
    };
  }
  const isV160 = pool === 'v1:160';
  const incentives = isV160 ? m.v160.incentives : m.v156.incentives;
  return {
    ...base,
    kind: 'V1',
    P: isV160 ? S : m.v156.P > 0 ? m.v156.P : R,
    lScale: isV160 ? 1e7 : m.v156.lScale,
    feeRate: isV160 ? m.base.v1.feeRate : m.v156.feeRate,
    lpShare: isV160 ? m.base.v1.lpShare : m.v156.lpShare,
    kappaFee: 1,
    incentives,
    incUsdDayPool: streamsUsdPerDay(incentives, S, R),
    poolLraw: isV160 ? m.base.v1.poolLraw : m.v156.poolLraw,
    lpSupplyRaw: isV160 ? m.v160.lpSupplyRaw : m.v156.lpSupplyRaw,
    stakedLpRaw: isV160 ? m.v160.stakedLpRaw : m.v156.stakedLpRaw,
    shareFallback: false,
  };
}

/** Raw liquidity ℓ of a position worth `usd`: V2 centred ±w band (w as a fraction), V1 full range (w = null). */
export function lRawFor(m: PoolModel, usd: number, w: number | null): number {
  if (!(usd > 0)) return 0;
  const perL = w === null || m.kind === 'V1' ? 2 * Math.sqrt(m.P) : vPerL(m.P, m.P * (1 - w), m.P * (1 + w));
  return (usd / m.quoteUsd / perL) * m.lScale;
}

function weightedShare(lraw: readonly number[], weights: readonly number[], l: number): number | null {
  let s = 0;
  let W = 0;
  for (let i = 0; i < lraw.length; i++) {
    const w = weights[i] as number;
    const L = lraw[i] as number;
    if (!(w > 0) || !Number.isFinite(w) || !(L >= 0) || !Number.isFinite(L)) continue;
    s += (w * l) / (L + l);
    W += w;
  }
  return W > 0 ? s / W : null;
}

/** Our share of incentives (`inc`) and fees (`fee`) for raw liquidity ℓ. */
export function shareOf(m: PoolModel, l: number): { inc: number; fee: number } {
  if (!(l > 0)) return { inc: 0, fee: 0 };
  if (m.kind === 'V1') {
    const poolL = m.poolLraw ?? 0;
    const fee = l / (poolL + l);
    const ourLp = m.lpSupplyRaw && m.lpSupplyRaw > 0 && poolL > 0 ? (l * m.lpSupplyRaw) / poolL : l;
    const inc = ourLp / ((m.stakedLpRaw ?? 0) + ourLp);
    return { inc, fee };
  }
  const lAt = m.profile ? profileLAt(m.profile, m.P) : 0;
  const fallback = l / (lAt + l);
  const liq = m.liq;
  const inc = liq ? weightedShare(liq.lraw, liq.timeWeights, l) : null;
  const fee = liq ? weightedShare(liq.lraw, liq.notionalWeights, l) : null;
  return { inc: inc ?? fallback, fee: fee ?? inc ?? fallback };
}

/** Value share of the position funded from idle TOKEN_A (forgone staking): SH pools 1, HU V2 the TOKEN_A leg, HU V1 0.5. */
export function hbarFundedFrac(m: PoolModel, w: number | null): number {
  if (m.series === 'R') return 1;
  if (m.kind === 'V1' || w === null) return 0.5;
  const Pa = m.P * (1 - w);
  const Pb = m.P * (1 + w);
  const x = 1 / Math.sqrt(m.P) - 1 / Math.sqrt(Pb); // TOKEN_A per unit L
  return (x * m.P) / vPerL(m.P, Pa, Pb);
}

/**
 * Cost (USD) of one τ-reset re-centre of a V2 position worth `usd`: exit + mint + mint fee + approvals + one swap of
 * about half the position (the band is one-sided at the edge) with the cost model's fee and impact (SH pool: exact
 * CLMM maths over the snapshot's active-L profile, mean of buying and selling; HU pool: the base linear model).
 */
export function recentreCostUsd(m: PoolModel, usd: number): { usd: number; gasUsd: number; swapUsd: number; profileOk: boolean } {
  const c = DEFAULT_EARN_COSTS;
  const hbarUsd = m.S;
  const sh = m.series === 'R';
  const gasHbar = c.base.hbar.v2Exit + c.base.hbar.v2Mint + c.base.hbar.v2MintFee + c.base.hbar.approve + c.base.hbar.swap + (sh ? 0.5 * c.base.hbar.approve : 0);
  const gasUsd = gasHbar * hbarUsd;
  const notional = usd / 2;
  let swapUsd: number;
  let profileOk = true;
  if (sh && m.profile) {
    const dx = notional / (m.R * m.S); // base tokens
    const buy = clmmBuyBaseExactOut(m.profile, m.P, dx, c.p2SwapFeeRate, m.lScale);
    const sell = clmmSellBaseExactIn(m.profile, m.P, dx, c.p2SwapFeeRate, m.lScale);
    if (buy.ok && sell.ok) swapUsd = ((buy.costQuote + sell.costQuote) / 2) * m.quoteUsd;
    else {
      profileOk = false;
      swapUsd = notional * c.p2SwapFeeRate;
    }
  } else {
    swapUsd = swapFeeAndImpactUsd(notional, c.base);
  }
  return { usd: gasUsd + swapUsd, gasUsd, swapUsd, profileOk };
}

/** Empirical τ-reset re-centres per day on the trailing history and the GBM renewal rate 1/E[τ] (driftless). */
export function recentresPerDay(m: PoolModel, w: number): { emp: number; gbm: number; days: number } {
  const days = m.ret5m.length / STEPS_PER_DAY;
  const emp = days > 0 ? tauResetCount(m.ret5m, w) / days : NaN;
  const { a, b } = bandLogs(w);
  const gbm = m.sigmaDay > 0 ? (m.sigmaDay * m.sigmaDay) / (a * b) : 0;
  return { emp, gbm, days };
}

/** Per-day USD economics of one position (V2 τ-reset band or V1 full range) — shared by quick_check and capacity. */
export interface PositionEcon {
  usd: number;
  l: number;
  share: { inc: number; fee: number };
  feeUsd: number;
  incUsd: number;
  lvrUsd: number;
  rcUsd: number; // expected re-centre cost per day
  stkUsd: number; // ≤ 0
  netUsd: number;
  perRecentreUsd: number | null;
}

export function positionEcon(m: PoolModel, usd: number, w: number | null, rcPerDay: number): PositionEcon {
  const l = lRawFor(m, usd, w);
  const share = shareOf(m, l);
  const feeUsd = m.volUsdDay * m.feeRate * m.lpShare * m.kappaFee * share.fee;
  const incUsd = m.incUsdDayPool * share.inc;
  const s2 = m.sigmaDay * m.sigmaDay;
  const lvrUsd = s2 * (w === null || m.kind === 'V1' ? LVR_FULL_RANGE : lvrCentred(w)) * usd;
  const per = w === null || m.kind === 'V1' ? null : recentreCostUsd(m, usd).usd;
  const rcUsd = per === null ? 0 : rcPerDay * per;
  const stkUsd = -hbarFundedFrac(m, w) * usd * (m.stakingApr / 365);
  return { usd, l, share, feeUsd, incUsd, lvrUsd, rcUsd, stkUsd, netUsd: feeUsd + incUsd - lvrUsd - rcUsd + stkUsd, perRecentreUsd: per };
}

// ───────────────────────────────────────── input validation ─────────────────────────────────────────

export function assertWidth(m: Pick<PoolModel, 'kind'>, widthPct: unknown): number | null {
  if (m.kind === 'V1') {
    if (widthPct !== null) throw new AnalysisArgError('V1 pools are full range: widthPct must be null');
    return null;
  }
  if (!WIDTHS_PCT.includes(widthPct as WidthPct)) throw new AnalysisArgError(`widthPct must be one of ${WIDTHS_PCT.join(', ')} for V2 pools`);
  return (widthPct as number) / 100;
}

export function snapshotNavUsd(snap: SessionSnapshot): number {
  return navUsd(snap.pot, snap.market.base.S, snap.market.R);
}

// ───────────────────────────────────────── the tool ─────────────────────────────────────────

export interface QuickCheckInput {
  pool: PoolKey;
  /** Band half-width in % (V2, from WIDTHS_PCT); null for V1 (full range). */
  widthPct: WidthPct | null;
  /** Position value / NAV, (0, 0.5]. */
  fracNav: number;
}

export interface PerDay {
  fee: number | null;
  inc: number | null;
  lvr: number | null;
  rc: number | null;
  stk: number | null;
  net: number | null;
}

export interface QuickCheckOutput {
  pool: PoolKey;
  wPct: number | null;
  posUsd: number | null;
  /** σ of the pool price per day, % (EWMA-3d of hourly r²). */
  sig24Pct: number | null;
  /** Per day in bp of position value, and in USD. */
  bpD: PerDay;
  usdD: PerDay;
  /** Our share of the pool's incentives and fees, %. */
  shPct: { inc: number | null; fee: number | null };
  /** Re-centres per day: empirical τ-reset count on the trailing 5-minute closes vs GBM 1/E[τ] (V2 only). */
  rcD: { emp: number | null; gbm: number | null } | null;
  /** Cost of one re-centre (USD, V2 only). */
  rcUsd: number | null;
  /** (fee + inc)/lvr of this position (Cartea–Drissi–Monga viability; > 1 needed). */
  cover: number | null;
  /** Full-range viability (fee_FR + inc_FR)/(σ²/8) at the same size. */
  viabFR: number | null;
  /** Incentive yield needed for net = 0 (bp/day), and current incentive / needed (null when fees alone cover). */
  beIncBpD: number | null;
  incX: number | null;
  /** Static band (no re-centres), closed forms under GBM at the same σ: P(stay) 24 h / 7 d, expected time in range, expected exit time (days), 7-day average net bp/day. */
  stat: { p24: number | null; p7d: number | null; tir24: number | null; tir7d: number | null; exitD: number | null; netBpD: number | null } | null;
  notes: string[];
}

export const QC_NOTES = {
  basis: 'V2: per day in range with tau-reset re-centring at the band edge (centred band); V1: full range. bpD = bp/day of position value.',
  rc: 'rc from the empirical tau-reset count on the trailing 5-min closes; rcD.gbm (GBM 1/E[exit]) overstates narrow-band exits.',
  shares: 'Shares from the 7-day competing-liquidity distribution (time-weighted inc, notional-weighted fee, calibrated); no competitor reaction; incentives at the current rate.',
  lvr: 'lvr at the EWMA-3d hourly sigma; stk = staking forgone on value moved from idle TOKEN_A.',
  stat: 'stat = the band held static (GBM closed forms, continuous monitoring).',
  shareFallback: 'No liquidity histogram: shares use the active liquidity at the price.',
  epochSoon: 'An incentive epoch starts within 24 h: the rate after it is unknown.',
  profile: 'Re-centre swap beyond the known liquidity profile: fee-only swap cost.',
  feesCover: 'Fees alone cover lvr and costs: incX undefined.',
} as const;

const bp = (x: number, usd: number): number | null => (usd > 0 ? fmt((x / usd) * 1e4, 'bp') : null);

/** quick_check: closed-form per-day economics of one band or full-range position. Pure. */
export function quickCheck(snap: SessionSnapshot, input: QuickCheckInput): QuickCheckOutput {
  const m = poolModel(snap, input.pool);
  const w = assertWidth(m, input.widthPct);
  if (!(typeof input.fracNav === 'number' && input.fracNav > 0 && input.fracNav <= MAX_LEG_FRAC_NAV)) throw new AnalysisArgError(`fracNav must be in (0, ${MAX_LEG_FRAC_NAV}]`);
  const nav = snapshotNavUsd(snap);
  if (!(nav > 0)) throw new AnalysisArgError('the pot has no value');
  const usd = input.fracNav * nav;
  const notes: string[] = [QC_NOTES.basis];

  const rc = w === null ? null : recentresPerDay(m, w);
  const e = positionEcon(m, usd, w, rc ? rc.emp : 0);
  const s2 = m.sigmaDay * m.sigmaDay;

  // full-range viability at the same size
  const lFR = lRawFor(m, usd, null);
  const shFR = shareOf(m, lFR);
  const feeFR = m.volUsdDay * m.feeRate * m.lpShare * m.kappaFee * shFR.fee;
  const incFR = m.incUsdDayPool * shFR.inc;
  const viabFR = s2 > 0 ? (feeFR + incFR) / usd / (s2 * LVR_FULL_RANGE) : NaN;

  const need = e.lvrUsd + e.rcUsd - e.feeUsd - e.stkUsd; // incentive USD/day for net = 0
  let incX: number | null = null;
  if (need > 0) incX = e.incUsd / need;
  else notes.push(QC_NOTES.feesCover);

  let stat: QuickCheckOutput['stat'] = null;
  if (w !== null) {
    const { a, b } = bandLogs(w);
    const sig = m.sigmaDay;
    const mu = -0.5 * s2;
    const tir7 = expectedTimeInRange(a, b, sig, 7, mu);
    stat = {
      p24: fmt(pStay(a, b, sig, 1, mu), 'ratio'),
      p7d: fmt(pStay(a, b, sig, 7, mu), 'ratio'),
      tir24: fmt(expectedTimeInRange(a, b, sig, 1, mu), 'ratio'),
      tir7d: fmt(tir7, 'ratio'),
      exitD: fmt(expectedExitTime(a, b, sig, mu), 'ratio'),
      netBpD: bp((e.feeUsd + e.incUsd - e.lvrUsd) * tir7 + e.stkUsd, usd),
    };
  }

  if (m.shareFallback && m.kind === 'V2') notes.push(QC_NOTES.shareFallback);
  if (w !== null && !recentreCostUsd(m, usd).profileOk) notes.push(QC_NOTES.profile);
  notes.push(QC_NOTES.shares, QC_NOTES.lvr);
  if (rc) notes.push(QC_NOTES.rc);
  if (stat) notes.push(QC_NOTES.stat);
  const h = snap.incentives.hoursToEpoch;
  if (h !== null && h < 24 && m.incentives.length > 0) notes.push(QC_NOTES.epochSoon);

  return {
    pool: m.pool,
    wPct: w === null ? null : (input.widthPct as number),
    posUsd: fmt(usd, 'usd'),
    sig24Pct: fmt(m.sigmaDay * 100, 'sigma'),
    bpD: { fee: bp(e.feeUsd, usd), inc: bp(e.incUsd, usd), lvr: bp(e.lvrUsd, usd), rc: bp(e.rcUsd, usd), stk: bp(e.stkUsd, usd), net: bp(e.netUsd, usd) },
    usdD: { fee: fmt(e.feeUsd, 'usd'), inc: fmt(e.incUsd, 'usd'), lvr: fmt(e.lvrUsd, 'usd'), rc: fmt(e.rcUsd, 'usd'), stk: fmt(e.stkUsd, 'usd'), net: fmt(e.netUsd, 'usd') },
    shPct: { inc: fmt(e.share.inc * 100, 'share'), fee: fmt(e.share.fee * 100, 'share') },
    rcD: rc ? { emp: fmt(rc.emp, 'ratio'), gbm: fmt(rc.gbm, 'ratio') } : null,
    rcUsd: fmtN(e.perRecentreUsd, 'usd'),
    cover: e.lvrUsd > 0 ? fmt((e.feeUsd + e.incUsd) / e.lvrUsd, 'ratio') : null,
    viabFR: fmt(viabFR, 'ratio'),
    beIncBpD: bp(Math.max(0, need), usd),
    incX: fmtN(incX, 'ratio'),
    stat,
    notes,
  };
}
