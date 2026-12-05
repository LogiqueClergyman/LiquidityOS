/**
 * simulate_policy — 7-day Monte Carlo of policy variants (a start pot + standing rules) on ONE joint path set
 * (common random numbers), research 16 §1.2 accounting generalized to the four pools.
 *
 * Excess (USD) of a variant on a path = NAV_T(variant) − benchmark_T, benchmark_T = B.USDC + B.HBAR·S_T with
 * B = the CURRENT pot's total holdings (idle + accrued + positions at the decision prices), every SAUCE unit counted
 * as HBAR at R0, held, never staked (the mandate benchmark — identical for every variant).
 * Per 5-minute step t → t+1, prices marked at the step close (S_{t+1}, R_{t+1}):
 *   V2 leg in range:  fees += vol_t·feeRate·lpShare·κ_fee[pool]·Φ_fee(ℓ)   (pool tokens: quote units at S_{t+1})
 *                     incentives += Σ_LARI rate·300·Φ(ℓ)·m_epoch          (reward tokens, valued at the horizon)
 *     Φ(ℓ) = time-weighted mean of ℓ/(c·L_i + ℓ) over the trailing-week active-L histogram, Φ_fee notional-weighted,
 *     c = crowdingMult (research 16 §1.2: E[ℓ/(L+ℓ)], not ℓ/(E[L]+ℓ)).
 *   V1 leg:           fees += vol_t·feeRate·lpShare·ℓ/(poolL + ℓ); farm (staked) += Σ rate·300·ourLP/(stakedLP + ourLP)
 *   staking:          idle HBAR · APR · 300 / year (idle HBAR includes exit proceeds), valued at the horizon.
 * Rules (src/earn/policy/rules.ts ruleStep) are checked every rule.checkSec on the leg they manage:
 *   re-centre: new centred band (rule.widthPct) holding the old position value minus the costs of the existing cost
 *     models (pool 2: shTransitionCost with exact CLMM swap maths; pool 9: transitionCost), gas at the path's S;
 *   exit: the leg goes idle (pool 2: SAUCE sold for HBAR on pool 2; pool 9: tokens kept), HBAR proceeds staked.
 * Components (path means, USD at the horizon): fees, incentives, staking, costs (entry + rule costs at the time paid)
 * and priceEffect = excess − fees − incentives − staking + costs (LVR, SAUCE-vs-HBAR, HBAR-vs-USD and token mix).
 */
import { AGENT_ENGINE_VERSION, type LiquidityObs, type PolicyHistory, type PolicySimRequest, type PolicySimResult, type PolicySimRow, type PolicySimVariant, type SimulatePolicy, type StandingRule } from '../../agentic/contract.ts';
import type { Asset, AssetAmounts, IncentiveStream, PoolKey, PoolPosition, PortfolioMarket, PortfolioState, V2PoolKey } from '../contract.ts';
import { DEFAULT_EARN_COSTS, profileArrays, profileLAt, type ProfileArrays, shTransitionCost } from '../costs.ts';
import { transitionCost } from '../../engine/costs.ts';
import { makePaths7d, STEP_SEC, STEPS_PER_DAY, type Paths7d } from './paths7d.ts';
import { ruleStep, validateRule } from './rules.ts';
import { stressPaths, STRESS_IDS } from './stress.ts';

const YEAR_SEC = 365 * 86_400;
export const DEFAULT_SIM_PATHS = 2000;
export const MAX_VARIANTS = 5;
/**
 * Fee calibration κ_fee per V2 pool: Σ ledger fees / Σ simulator fees (κ = 1) on the realized path, static bands,
 * rolling 7-day DEV weeks (research 16 §1.5 method; ledger = the per-swap fee rule of src/earn/valuation.ts).
 *   pool 2 = 0.7  (research 16 §1.5: farmer / static ±1–2% at 25% of NAV, 77 weeks).
 *   pool 9 = 0.84 (2026-12-06, `npx tsx scripts/replay-agent.ts agent kappa`, data/replay/kappa-fee.json: 77 daily week
 *            starts 2026-09-12 → 11-27, a 50/50 $2,000 pot with 50% in the band, backtestRules vs v2FeesOnSwaps):
 *            ±2.4% 0.810 (TUNE 0.790, VALIDATE 0.852), ±4.8% 0.872 (0.849 / 0.919); pooled over both widths 0.838.
 *            The 5-minute close in-range rule and candle volumes overstate the per-swap fee share, more so for narrow
 *            bands; one constant per pool (the engine menu uses exactly these two widths).
 */
export const KAPPA_FEE: Readonly<Record<V2PoolKey, number>> = Object.freeze({
  'v2:2': 0.7,
  'v2:9': 0.84,
});
/**
 * κ_fee of the V1 legs (fees by volume share ℓ/(poolL + ℓ) with the pool L at the decision): checked the same way
 * (full-range legs, hourly ledger accrual): v1:160 1.001, v1:156 1.016 (TUNE 1.022, VALIDATE 0.998) → 1.
 */
export const KAPPA_FEE_V1: Readonly<Record<'v1:160' | 'v1:156', number>> = Object.freeze({ 'v1:160': 1, 'v1:156': 1 });
const BATCHES = 10;

// ───────────────────────────────────────── CLMM helpers ─────────────────────────────────────────

/** Position value per unit of human L at P (quote units). */
export function vPerL(P: number, Pa: number, Pb: number): number {
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return (1 / sa - 1 / sb) * P;
  if (P >= Pb) return sb - sa;
  return 2 * Math.sqrt(P) - sa - P / sb;
}

/** Base amount per unit of human L at P. */
export function xPerL(P: number, Pa: number, Pb: number): number {
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return 1 / Math.sqrt(Pa) - 1 / sb;
  if (P >= Pb) return 0;
  return 1 / Math.sqrt(P) - 1 / sb;
}

/** Fee + impact (quote units) of swapping |dx| base on a constant-L pool (research 16 §1.2 fallback). */
export function constantLSwapCost(dx: number, P: number, Lh: number, fee: number): number {
  const a = Math.abs(dx);
  if (a === 0) return 0;
  const s = Math.sqrt(P);
  if (dx > 0) {
    const inv1 = 1 / s - a / Lh;
    return inv1 > 0 ? (Lh * (1 / inv1 - s)) / (1 - fee) - a * P : a * P; // unfillable: charge 100% (never chosen)
  }
  const inv1 = 1 / s + (a * (1 - fee)) / Lh;
  return a * P - Lh * (s - 1 / inv1);
}

const FAMILY_SH: Readonly<Record<PoolKey, boolean>> = { 'v2:9': false, 'v1:160': false, 'v2:2': true, 'v1:156': true };

/** Total holdings (USDC, HBAR, SAUCE) of a pot at (S, R): idle + accrued + position amounts. */
export function holdings(pot: PortfolioState, S: number, R: number): AssetAmounts {
  const h: AssetAmounts = { USDC: pot.idle.USDC + pot.accrued.USDC, HBAR: pot.idle.HBAR + pot.accrued.HBAR, SAUCE: pot.idle.SAUCE + pot.accrued.SAUCE };
  for (const pos of pot.positions) {
    if (!(pos.L > 0)) continue;
    const sh = FAMILY_SH[pos.pool];
    const P = sh ? R : S;
    let x: number;
    let y: number;
    if (pos.kind === 'V2') {
      x = pos.L * xPerL(P, pos.Pa, pos.Pb);
      y = pos.L * vPerL(P, pos.Pa, pos.Pb) - x * P;
    } else {
      x = pos.L / Math.sqrt(P);
      y = pos.L * Math.sqrt(P);
    }
    if (sh) {
      h.SAUCE += x;
      h.HBAR += y;
    } else {
      h.HBAR += x;
      h.USDC += y;
    }
  }
  return h;
}

/** NAV (USD) of a pot at (S, R). */
export function potNavUsd(pot: PortfolioState, S: number, R: number): number {
  const h = holdings(pot, S, R);
  return h.USDC + h.HBAR * S + h.SAUCE * R * S;
}

/** Mandate benchmark holdings: the pot's holdings with SAUCE counted as HBAR at R0. */
export function benchmarkOf(pot: PortfolioState, S0: number, R0: number): { USDC: number; HBAR: number } {
  const h = holdings(pot, S0, R0);
  return { USDC: h.USDC, HBAR: h.HBAR + h.SAUCE * R0 };
}

// ───────────────────────────────────────── share Φ(ℓ) ─────────────────────────────────────────

/** Φ(ℓ) = Σ w_i ℓ/(c·L_i + ℓ) / Σ w_i over the histogram (fallback: the profile L at P0). Cached on a log grid. */
export class ShareFn {
  private readonly cache = new Map<number, number>();
  constructor(
    private readonly lraw: readonly number[],
    private readonly w: readonly number[],
    private readonly crowding: number,
    private readonly fallbackL: number,
  ) {}
  exact(l: number): number {
    if (!(l > 0)) return 0;
    let num = 0;
    let den = 0;
    const n = Math.min(this.lraw.length, this.w.length);
    for (let i = 0; i < n; i++) {
      const wi = this.w[i] as number;
      const Li = this.lraw[i] as number;
      if (!(wi > 0) || !(Li >= 0)) continue;
      num += (wi * l) / (this.crowding * Li + l);
      den += wi;
    }
    if (den > 0) return num / den;
    return l / (this.crowding * Math.max(0, this.fallbackL) + l);
  }
  at(l: number): number {
    if (!(l > 0)) return 0;
    const key = Math.round(Math.log(l) * 200);
    let v = this.cache.get(key);
    if (v === undefined) {
      v = this.exact(l);
      this.cache.set(key, v);
    }
    return v;
  }
}

function medianPositive(xs: readonly number[]): number {
  const a = xs.filter((x) => x > 0).sort((p, q) => p - q);
  if (a.length === 0) return 0;
  return a[Math.floor(a.length / 2)] as number;
}

// ───────────────────────────────────────── context ─────────────────────────────────────────

interface StreamRates {
  /** Per-step whole-pool reward tokens (before share), per asset; LARI part and other (farm) part separated for the epoch multiplier. */
  lari: AssetAmounts;
  other: AssetAmounts;
  any: boolean;
}

function streamRates(streams: readonly IncentiveStream[] | undefined): StreamRates {
  const lari: AssetAmounts = { USDC: 0, HBAR: 0, SAUCE: 0 };
  const other: AssetAmounts = { USDC: 0, HBAR: 0, SAUCE: 0 };
  let any = false;
  for (const s of streams ?? []) {
    if (!(s.ratePerSec > 0) || !Number.isFinite(s.ratePerSec)) continue;
    any = true;
    const tgt = s.program === 'lari' ? lari : other;
    tgt[s.asset as Asset] += s.ratePerSec * STEP_SEC;
  }
  return { lari, other, any };
}

export interface PoolCtx {
  pool: PoolKey;
  sh: boolean;
  v2: boolean;
  feeRate: number;
  lpShare: number;
  kappa: number;
  lScale: number;
  rates: StreamRates;
  share?: ShareFn; // V2 (time weights, LARI)
  shareFee?: ShareFn; // V2 (notional weights, fees)
  poolLraw: number; // V1
  lpSupplyRaw: number; // V1
  stakedLpRaw: number; // V1
}

export interface SimContext {
  S0: number;
  R0: number;
  nav0: number;
  bench: { USDC: number; HBAR: number };
  /** Staking reward per 5-minute step per idle HBAR (used when the variant's pot stakes idle HBAR). */
  aprStep: number;
  pools: Record<PoolKey, PoolCtx>;
  p2Profile: ProfileArrays;
  p2ImpactLh: number;
  /** Step index at which the LARI rates are multiplied by epochMult (−1: none inside the horizon). */
  epochStep: number;
  epochMult: number;
  notes: string[];
  /**
   * Rules are treated as renewed for the whole horizon (`RuleFacts.expired` always false). Set by simulatePolicy
   * (PolicySimRequest.renewRules, default true: owner decision 2026-12-06 — a 7-day simulation assumes the rule is
   * renewed at each session); unset/false = contract expiry semantics (the leg exits at expiresInH).
   */
  renewRules?: boolean;
}

function histShare(obs: LiquidityObs | undefined, weights: 'time' | 'notional', crowding: number, fallbackL: number): ShareFn {
  const lraw = obs?.lraw ?? [];
  const w = weights === 'time' ? (obs?.timeWeights ?? []) : (obs?.notionalWeights ?? []);
  return new ShareFn(lraw, w, crowding, fallbackL);
}

/** Builds the pool contexts and constants of a simulation (pure). */
export function buildSimContext(snap: { pot: PortfolioState; market: PortfolioMarket; history: PolicyHistory; incentives?: { hoursToEpoch: number | null } }, horizonSteps: number, scenario: PolicySimRequest['scenario'] = {}): SimContext {
  const m = snap.market;
  const S0 = m.base.S;
  const R0 = m.R;
  if (!(S0 > 0) || !(R0 > 0)) throw new Error(`simulatePolicy: market S/R must be > 0 (got ${S0} / ${R0})`);
  const crowd = Math.max(1, scenario?.crowdingMult ?? 1);
  const notes: string[] = [];
  const p9Profile = profileArrays(m.base.liquidityProfile);
  const p2Profile = profileArrays(m.p2.liquidityProfile);
  const liq = snap.history.liquidity;
  const pools = {} as Record<PoolKey, PoolCtx>;
  pools['v2:9'] = {
    pool: 'v2:9',
    sh: false,
    v2: true,
    feeRate: m.base.feeRate,
    lpShare: m.base.lpShare,
    kappa: KAPPA_FEE['v2:9'],
    lScale: 1e7,
    rates: streamRates(m.p9Incentives),
    share: histShare(liq?.['v2:9'], 'time', crowd, profileLAt(p9Profile, S0)),
    shareFee: histShare(liq?.['v2:9'], 'notional', crowd, profileLAt(p9Profile, S0)),
    poolLraw: 0,
    lpSupplyRaw: 0,
    stakedLpRaw: 0,
  };
  pools['v2:2'] = {
    pool: 'v2:2',
    sh: true,
    v2: true,
    feeRate: m.p2.feeRate,
    lpShare: m.p2.lpShare,
    kappa: KAPPA_FEE['v2:2'],
    lScale: m.p2.lScale > 0 ? m.p2.lScale : 1e7,
    rates: streamRates(m.p2.incentives),
    share: histShare(liq?.['v2:2'], 'time', crowd, profileLAt(p2Profile, R0)),
    shareFee: histShare(liq?.['v2:2'], 'notional', crowd, profileLAt(p2Profile, R0)),
    poolLraw: 0,
    lpSupplyRaw: 0,
    stakedLpRaw: 0,
  };
  pools['v1:160'] = {
    pool: 'v1:160',
    sh: false,
    v2: false,
    feeRate: m.base.v1.feeRate,
    lpShare: m.base.v1.lpShare,
    kappa: KAPPA_FEE_V1['v1:160'],
    lScale: 1e7,
    rates: streamRates(m.v160.incentives),
    poolLraw: m.base.v1.poolLraw,
    lpSupplyRaw: m.v160.lpSupplyRaw,
    stakedLpRaw: m.v160.stakedLpRaw,
  };
  pools['v1:156'] = {
    pool: 'v1:156',
    sh: true,
    v2: false,
    feeRate: m.v156.feeRate,
    lpShare: m.v156.lpShare,
    kappa: KAPPA_FEE_V1['v1:156'],
    lScale: m.v156.lScale > 0 ? m.v156.lScale : 1e7,
    rates: streamRates(m.v156.incentives),
    poolLraw: m.v156.poolLraw,
    lpSupplyRaw: m.v156.lpSupplyRaw,
    stakedLpRaw: m.v156.stakedLpRaw,
  };
  let epochStep = -1;
  let epochMult = 1;
  const mult = scenario?.incentiveMultAfterEpoch;
  if (mult !== undefined && mult !== 1) {
    const h = snap.incentives?.hoursToEpoch ?? null;
    if (h === null) notes.push('incentiveMultAfterEpoch ignored: the next epoch start is unknown');
    else {
      const st = Math.max(0, Math.ceil((h * 3600) / STEP_SEC));
      if (st < horizonSteps) {
        epochStep = st;
        epochMult = Math.max(0, mult);
        notes.push(`epoch change in ${h.toFixed(0)} h: LARI × ${epochMult} from then on (scenario)`);
      } else notes.push('incentiveMultAfterEpoch: the next epoch starts after the horizon (no effect)');
    }
  }
  const lhImpact = medianPositive(liq?.['v2:2']?.lraw ?? []) || profileLAt(p2Profile, R0);
  return {
    S0,
    R0,
    nav0: potNavUsd(snap.pot, S0, R0),
    bench: benchmarkOf(snap.pot, S0, R0),
    aprStep: (Math.max(0, Number.isFinite(m.stakingAprHbar) ? m.stakingAprHbar : 0) * STEP_SEC) / YEAR_SEC, // applied only when the variant stakes idle HBAR
    pools,
    p2Profile,
    p2ImpactLh: lhImpact / (pools['v2:2'].lScale || 1e7),
    epochStep,
    epochMult,
    notes,
  };
}

// ───────────────────────────────────────── per-leg state ─────────────────────────────────────────

class Leg {
  readonly ctx: PoolCtx;
  readonly vol: Float64Array;
  readonly rule: StandingRule | null;
  readonly w: number; // rule re-centre half-width (fraction)
  readonly hasIncentive: boolean;
  // start position
  readonly L0: number;
  readonly Pa0: number;
  readonly Pb0: number;
  readonly staked: boolean;
  // per path
  L = 0;
  Pa = 0;
  Pb = 0;
  active = false;
  feeCoef = 0; // fees per USD of volume (quote units after dividing by quoteUsd)
  incPre: AssetAmounts = { USDC: 0, HBAR: 0, SAUCE: 0 }; // reward tokens per in-range step before the epoch change
  incPost: AssetAmounts = { USDC: 0, HBAR: 0, SAUCE: 0 };
  feeQ = 0; // accumulated fees (quote units: HBAR for SH, USD for HU)
  accU = 0;
  accH = 0;
  accS = 0;
  inSteps = 0;
  actSteps = 0;
  ruleOn = false;
  outSince = -1;
  fires: number[] = [];
  recentres = 0;
  exits = 0;
  // leg benchmark for the running excess
  x0 = 0;
  y0 = 0;
  w0Q = 0;
  costUsd = 0;

  constructor(ctx: PoolCtx, vol: Float64Array, pos: PoolPosition, rule: StandingRule | null) {
    this.ctx = ctx;
    this.vol = vol;
    this.rule = rule;
    this.w = rule ? rule.widthPct / 100 : 0;
    this.hasIncentive = ctx.rates.any;
    this.L0 = pos.L;
    this.Pa0 = pos.kind === 'V2' ? pos.Pa : 0;
    this.Pb0 = pos.kind === 'V2' ? pos.Pb : 0;
    this.staked = pos.kind === 'V1' ? pos.staked : false;
  }

  /** Refresh the ℓ-dependent coefficients (after entry or a re-centre). */
  refresh(epochMult: number): void {
    const c = this.ctx;
    const lraw = this.L * c.lScale;
    let shFee: number;
    let shInc: number;
    if (c.v2) {
      shFee = c.shareFee!.at(lraw);
      shInc = c.share!.at(lraw);
    } else {
      shFee = lraw > 0 ? lraw / (Math.max(0, c.poolLraw) + lraw) : 0;
      const ourLp = c.lpSupplyRaw > 0 && c.poolLraw > 0 ? (lraw * c.lpSupplyRaw) / c.poolLraw : lraw;
      shInc = this.staked && ourLp > 0 ? ourLp / (Math.max(0, c.stakedLpRaw) + ourLp) : 0;
    }
    this.feeCoef = c.feeRate * c.lpShare * c.kappa * shFee;
    const r = c.rates;
    for (const a of ['USDC', 'HBAR', 'SAUCE'] as const) {
      this.incPre[a] = (r.lari[a] + r.other[a]) * shInc;
      this.incPost[a] = (r.lari[a] * epochMult + r.other[a]) * shInc;
    }
  }

  valueQ(P: number): number {
    if (!(this.L > 0)) return 0;
    return this.ctx.v2 ? this.L * vPerL(P, this.Pa, this.Pb) : 2 * this.L * Math.sqrt(P);
  }
}

// ───────────────────────────────────────── variant run ─────────────────────────────────────────

export interface VariantRun {
  id: string;
  excess: Float64Array;
  day1: Float64Array;
  fees: Float64Array;
  incentives: Float64Array;
  staking: Float64Array;
  costs: Float64Array;
  recentres: number; // mean per path
  exits: number; // mean per path
  timeInRange: number; // in-range share of V2-leg deployed steps (0 without V2 legs)
}

/** Validates a variant against its start pot (throws on a malformed request). */
export function checkVariant(v: PolicySimVariant): void {
  const pools = new Set<string>();
  for (const p of v.start.positions) {
    if (pools.has(p.pool)) throw new Error(`variant ${v.id}: two positions in ${p.pool}`);
    pools.add(p.pool);
  }
  const ruled = new Set<string>();
  for (const r of v.rules) {
    const val = validateRule(r);
    if (!val.ok) throw new Error(`variant ${v.id}: invalid rule (${val.errors.join('; ')})`);
    if (ruled.has(r.pool)) throw new Error(`variant ${v.id}: more than one rule on ${r.pool}`);
    ruled.add(r.pool);
    const pos = v.start.positions.find((p) => p.pool === r.pool);
    if (!pos || pos.kind !== 'V2' || !(pos.L > 0)) throw new Error(`variant ${v.id}: rule on ${r.pool} without a V2 leg`);
  }
}

/**
 * Runs one variant on a path set with the accounting above. Paths: N × (T+1) prices; step volumes via idx/volRows.
 * Pure given (ctx, paths, variant).
 */
export function runVariant(ctx: SimContext, ps: Pick<Paths7d, 'N' | 'T' | 'S' | 'R' | 'idx' | 'volRows'>, v: PolicySimVariant): VariantRun {
  const { N, T } = ps;
  const W = T + 1;
  const day1Step = Math.min(T, STEPS_PER_DAY);
  const start = v.start;
  const legs: Leg[] = [];
  for (const pos of start.positions) {
    if (!(pos.L > 0)) continue;
    const rule = v.rules.find((r) => r.pool === pos.pool) ?? null;
    legs.push(new Leg(ctx.pools[pos.pool], ps.volRows[pos.pool], pos, rule));
  }
  const nL = legs.length;
  const excess = new Float64Array(N);
  const day1 = new Float64Array(N);
  const feesA = new Float64Array(N);
  const incA = new Float64Array(N);
  const stakA = new Float64Array(N);
  const costA = new Float64Array(N);
  let rcSum = 0;
  let exSum = 0;
  let inSum = 0;
  let actSum = 0;
  const { S0, R0, bench, aprStep, epochStep, epochMult } = ctx;
  const nav0 = ctx.nav0 > 0 ? ctx.nav0 : 1;
  const costs = DEFAULT_EARN_COSTS;
  const idleU0 = start.idle.USDC + start.accrued.USDC;
  const idleH0 = start.idle.HBAR + start.accrued.HBAR;
  const idleS0 = start.idle.SAUCE + start.accrued.SAUCE;
  const staked0 = start.stakeIdleHbar ? start.idle.HBAR : 0;
  // leg benchmarks (start amounts at the decision prices)
  for (const lg of legs) {
    const P = lg.ctx.sh ? R0 : S0;
    if (lg.ctx.v2) {
      lg.x0 = lg.L0 * xPerL(P, lg.Pa0, lg.Pb0);
      lg.y0 = lg.L0 * vPerL(P, lg.Pa0, lg.Pb0) - lg.x0 * P;
    } else {
      lg.x0 = lg.L0 / Math.sqrt(P);
      lg.y0 = lg.L0 * Math.sqrt(P);
    }
    lg.w0Q = lg.x0 * P + lg.y0;
  }

  for (let p = 0; p < N; p++) {
    const b = p * W;
    const bi = p * T;
    let tokU = idleU0;
    let tokH = idleH0;
    let tokS = idleS0;
    let stakedH = staked0;
    let stakH = 0;
    let ruleCost = 0;
    for (const lg of legs) {
      lg.L = lg.L0;
      lg.Pa = lg.Pa0;
      lg.Pb = lg.Pb0;
      lg.active = true;
      lg.feeQ = 0;
      lg.accU = 0;
      lg.accH = 0;
      lg.accS = 0;
      lg.inSteps = 0;
      lg.actSteps = 0;
      lg.ruleOn = lg.rule !== null;
      lg.outSince = -1;
      lg.fires.length = 0;
      lg.recentres = 0;
      lg.exits = 0;
      lg.costUsd = 0;
      lg.refresh(epochMult);
    }
    let S = S0;
    let R = R0;
    for (let t = 0; t < T; t++) {
      S = ps.S[b + t + 1] as number;
      R = ps.R[b + t + 1] as number;
      stakH += stakedH * aprStep;
      const row = ps.idx[bi + t] as number;
      const post = epochStep >= 0 && t >= epochStep;
      const tsec = (t + 1) * STEP_SEC;
      for (let li = 0; li < nL; li++) {
        const lg = legs[li]!;
        if (!lg.active) continue;
        const c = lg.ctx;
        const P = c.sh ? R : S;
        const inR = !c.v2 || (P >= lg.Pa && P <= lg.Pb);
        lg.actSteps++;
        if (inR) {
          lg.inSteps++;
          const volUsd = lg.vol[row] as number;
          lg.feeQ += c.sh ? (volUsd * lg.feeCoef) / S : volUsd * lg.feeCoef;
          const inc = post ? lg.incPost : lg.incPre;
          lg.accU += inc.USDC;
          lg.accH += inc.HBAR;
          lg.accS += inc.SAUCE;
        }
        if (!lg.ruleOn) continue;
        const rule = lg.rule!;
        if (tsec % rule.checkSec !== 0) continue;
        // facts at the check
        const beyond = inR ? 0 : P < lg.Pa ? ((lg.Pa - P) / P) * 100 : ((P - lg.Pb) / P) * 100;
        if (inR) lg.outSince = -1;
        else if (lg.outSince < 0) lg.outSince = tsec;
        const fires = lg.fires;
        while (fires.length > 0 && (fires[0] as number) <= tsec - 86_400) fires.shift();
        const incStep = post ? lg.incPost : lg.incPre;
        const incUsdDay = lg.hasIncentive ? (incStep.USDC + incStep.HBAR * S + incStep.SAUCE * R * S) * STEPS_PER_DAY : null;
        let runExc: number | null = null;
        if (rule.stopLossPctNav !== null) {
          const valQ = lg.valueQ(P);
          const incUsd = lg.accU + lg.accH * S + lg.accS * R * S;
          const excUsd = c.sh ? (valQ + lg.feeQ - lg.w0Q) * S + incUsd : valQ + lg.feeQ + incUsd - (lg.y0 + lg.x0 * S);
          runExc = (excUsd / nav0) * 100;
        }
        const action = ruleStep(rule, {
          t: tsec,
          outOfRangeSec: lg.outSince < 0 ? 0 : tsec - lg.outSince,
          beyondPct: beyond,
          incentiveUsdPerDay: incUsdDay,
          runningExcessPctNav: runExc,
          fires24h: fires.length,
          expired: ctx.renewRules === true ? false : tsec >= rule.expiresInH * 3600,
        });
        if (action.kind === 'none') continue;
        if (action.kind === 'recentre') {
          const cost = recentreLeg(ctx, lg, P, S, R, costs);
          ruleCost += cost;
          lg.costUsd += cost;
          lg.recentres++;
          fires.push(tsec);
          lg.outSince = -1;
          lg.refresh(epochMult);
          continue;
        }
        // exit → idle
        const ex = exitLeg(ctx, lg, P, S, R, costs);
        ruleCost += ex.costUsd;
        lg.costUsd += ex.costUsd;
        tokU += ex.usdc;
        tokH += ex.hbar;
        if (start.stakeIdleHbar) stakedH += Math.max(0, ex.hbar);
        lg.exits++;
        lg.active = false;
        lg.ruleOn = false;
      }
      if (t + 1 === day1Step) day1[p] = navAt(legs, tokU, tokH, tokS, stakH, S, R) - (bench.USDC + bench.HBAR * S);
    }
    const nav = navAt(legs, tokU, tokH, tokS, stakH, S, R);
    excess[p] = nav - (bench.USDC + bench.HBAR * S);
    let fees = 0;
    let inc = 0;
    for (const lg of legs) {
      fees += lg.ctx.sh ? lg.feeQ * S : lg.feeQ;
      inc += lg.accU + lg.accH * S + lg.accS * R * S;
      rcSum += lg.recentres;
      exSum += lg.exits;
      if (lg.ctx.v2) {
        inSum += lg.inSteps;
        actSum += lg.actSteps;
      }
    }
    feesA[p] = fees;
    incA[p] = inc;
    stakA[p] = stakH * S;
    costA[p] = v.entryCostUsd + ruleCost;
  }
  return { id: v.id, excess, day1, fees: feesA, incentives: incA, staking: stakA, costs: costA, recentres: rcSum / N, exits: exSum / N, timeInRange: actSum > 0 ? inSum / actSum : 0 };
}

function navAt(legs: Leg[], tokU: number, tokH: number, tokS: number, stakH: number, S: number, R: number): number {
  let nav = tokU + (tokH + stakH) * S + tokS * R * S;
  for (const lg of legs) {
    const sh = lg.ctx.sh;
    const P = sh ? R : S;
    const q = (lg.active ? lg.valueQ(P) : 0) + lg.feeQ;
    nav += sh ? q * S : q;
    nav += lg.accU + lg.accH * S + lg.accS * R * S;
  }
  return nav;
}

function shiftedProfile(pa: ProfileArrays, factor: number): ProfileArrays {
  if (factor === 1 || pa.xs.length <= 1) return pa;
  const xs = new Float64Array(pa.xs.length);
  for (let i = 0; i < xs.length; i++) xs[i] = (pa.xs[i] as number) * factor;
  return { xs, ls: pa.ls };
}

/** Pool-2 transition cost (USD) between two bands at (S, R) — shTransitionCost on the profile moved with R (moneyness). */
function p2Cost(ctx: SimContext, from: { Pa: number; Pb: number; L: number } | null, to: { Pa: number; Pb: number; L: number } | null, S: number, R: number, costs: typeof DEFAULT_EARN_COSTS): number {
  const res = shTransitionCost(
    { v2: from ? { pool: 'v2:2', kind: 'V2', ...from } : undefined, sauce: 0 },
    { v2: to ? { pool: 'v2:2', kind: 'V2', ...to } : undefined, sauce: 0 },
    { costs, hbarUsd: S, S0: S, R0: R, p2Profile: shiftedProfile(ctx.p2Profile, R / ctx.R0), p2LScale: ctx.pools['v2:2'].lScale, needsAssociation: false },
  );
  if (res.ok) return res.usd;
  // fallback: gas items + constant-L impact on the median competing L
  const xFrom = from ? from.L * xPerL(R, from.Pa, from.Pb) : 0;
  const xTo = to ? to.L * xPerL(R, to.Pa, to.Pb) : 0;
  const swapQ = constantLSwapCost(xTo - xFrom, R, ctx.p2ImpactLh, costs.p2SwapFeeRate);
  const gasUsd = res.items.reduce((a, it) => a + it.usd, 0) + costs.base.hbar.swap * S;
  return gasUsd + swapQ * S;
}

/** Re-centre a V2 leg at P (value conserved minus costs). Returns the cost (USD). */
function recentreLeg(ctx: SimContext, lg: Leg, P: number, S: number, R: number, costs: typeof DEFAULT_EARN_COSTS): number {
  const oldQ = lg.L * vPerL(P, lg.Pa, lg.Pb);
  const nPa = P * (1 - lg.w);
  const nPb = P * (1 + lg.w);
  const vNew = vPerL(P, nPa, nPb);
  const quoteUsd = lg.ctx.sh ? S : 1;
  let L1 = oldQ / vNew;
  let costUsd: number;
  if (lg.ctx.pool === 'v2:2') {
    costUsd = p2Cost(ctx, { Pa: lg.Pa, Pb: lg.Pb, L: lg.L }, { Pa: nPa, Pb: nPb, L: L1 }, S, R, costs);
  } else {
    const tc = transitionCost(
      { ts: 0, hbar: 0, usdc: 0, v2: { Sa: lg.Pa, Sb: lg.Pb, L: lg.L }, feesHbar: 0, feesUsdc: 0, costsUsd: 0 },
      { ts: 0, hbar: 0, usdc: 0, v2: { Sa: nPa, Sb: nPb, L: L1 }, feesHbar: 0, feesUsdc: 0, costsUsd: 0 },
      S,
      costs.base,
      S,
    );
    costUsd = tc.usd;
  }
  L1 = Math.max(0, (oldQ - costUsd / quoteUsd) / vNew);
  lg.L = L1;
  lg.Pa = nPa;
  lg.Pb = nPb;
  return costUsd;
}

/** Exit a V2 leg to idle tokens. Pool 2: SAUCE sold for HBAR; pool 9: tokens kept, gas paid in HBAR. */
function exitLeg(ctx: SimContext, lg: Leg, P: number, S: number, R: number, costs: typeof DEFAULT_EARN_COSTS): { usdc: number; hbar: number; costUsd: number } {
  const valQ = lg.valueQ(P);
  if (lg.ctx.pool === 'v2:2') {
    const costUsd = p2Cost(ctx, { Pa: lg.Pa, Pb: lg.Pb, L: lg.L }, null, S, R, costs);
    lg.L = 0;
    return { usdc: 0, hbar: valQ - costUsd / S, costUsd };
  }
  const x = lg.L * xPerL(P, lg.Pa, lg.Pb);
  const y = valQ - x * P;
  const tc = transitionCost({ ts: 0, hbar: 0, usdc: 0, v2: { Sa: lg.Pa, Sb: lg.Pb, L: lg.L }, feesHbar: 0, feesUsdc: 0, costsUsd: 0 }, { ts: 0, hbar: x, usdc: y, feesHbar: 0, feesUsdc: 0, costsUsd: 0 }, S, costs.base, S);
  lg.L = 0;
  return { usdc: y, hbar: x - tc.usd / S, costUsd: tc.usd };
}

// ───────────────────────────────────────── statistics ─────────────────────────────────────────

export function sortedCopy(x: Float64Array): Float64Array {
  return Float64Array.from(x).sort();
}

/** Linear-interpolated quantile of a sorted array. */
export function quantileSorted(s: Float64Array, q: number): number {
  const n = s.length;
  if (n === 0) return NaN;
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const f = pos - lo;
  return (s[lo] as number) * (1 - f) + (s[hi] as number) * f;
}

/** Mean of the worst max(1, ⌈5% · n⌉) values (signed: negative = loss). */
export function cvar5Sorted(s: Float64Array): number {
  const n = s.length;
  if (n === 0) return NaN;
  const k = Math.max(1, Math.ceil(0.05 * n));
  let a = 0;
  for (let i = 0; i < k; i++) a += s[i] as number;
  return a / k;
}

export function mean(x: ArrayLike<number>): number {
  let a = 0;
  for (let i = 0; i < x.length; i++) a += x[i] as number;
  return x.length > 0 ? a / x.length : NaN;
}

/** Batch-means standard error of CVaR5 (10 contiguous batches). 0 when N < 20. */
export function cvar5BatchSe(x: Float64Array, batches = BATCHES): number {
  const n = x.length;
  const bs = Math.floor(n / batches);
  if (bs < 2) return 0;
  const vals: number[] = [];
  for (let b = 0; b < batches; b++) vals.push(cvar5Sorted(sortedCopy(x.subarray(b * bs, (b + 1) * bs))));
  const m = mean(vals);
  let v = 0;
  for (const y of vals) v += (y - m) * (y - m);
  return Math.sqrt(v / (batches - 1)) / Math.sqrt(batches);
}

/** Paired (CRN) comparison of a vs b. */
export function pairedDiff(a: Float64Array, b: Float64Array): { meanDiffUsd: number; meanDiffSe: number; pBetter: number } {
  const n = a.length;
  let s = 0;
  let better = 0;
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    s += d;
    if (d > 0) better++;
  }
  const m = s / n;
  let v = 0;
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number) - m;
    v += d * d;
  }
  return { meanDiffUsd: m, meanDiffSe: n > 1 ? Math.sqrt(v / (n - 1) / n) : 0, pBetter: better / n };
}

/** Row statistics of a variant run (pure). */
export function rowOf(run: VariantRun, nav0: number, hold?: VariantRun): PolicySimRow {
  const s = sortedCopy(run.excess);
  const d1 = sortedCopy(run.day1);
  const navD = nav0 > 0 ? nav0 : 1;
  const m = mean(run.excess);
  const cv = cvar5Sorted(s);
  const se = cvar5BatchSe(run.excess);
  let loss = 0;
  for (let i = 0; i < run.excess.length; i++) if ((run.excess[i] as number) < 0) loss++;
  const fees = mean(run.fees);
  const incentives = mean(run.incentives);
  const staking = mean(run.staking);
  const costs = mean(run.costs);
  const row: PolicySimRow = {
    id: run.id,
    excessUsd: { mean: m, p05: quantileSorted(s, 0.05), p50: quantileSorted(s, 0.5), p95: quantileSorted(s, 0.95), cvar5: cv, cvar5Se: se },
    excessPctNav: { mean: (m / navD) * 100, p05: (quantileSorted(s, 0.05) / navD) * 100, cvar5: (cv / navD) * 100, cvar5Se: (se / navD) * 100 },
    day1Usd: { mean: mean(run.day1), p05: quantileSorted(d1, 0.05), p50: quantileSorted(d1, 0.5), p95: quantileSorted(d1, 0.95) },
    pLoss: loss / run.excess.length,
    recentres: run.recentres,
    exits: run.exits,
    timeInRange: run.timeInRange,
    componentsUsd: { fees, incentives, staking, costs, priceEffect: m - fees - incentives - staking + costs },
  };
  if (hold && hold !== run) row.vsHold = pairedDiff(run.excess, hold.excess);
  return row;
}

// ───────────────────────────────────────── simulatePolicy ─────────────────────────────────────────

/** HOLD variant: the current pot, no costs; managed by the pot's active rules whose pool it holds as a V2 leg (`holdRules`). */
export function holdVariant(pot: PortfolioState, holdRules: readonly StandingRule[] = []): PolicySimVariant {
  const held = new Set(pot.positions.filter((p) => p.kind === 'V2').map((p) => p.pool));
  const rules: StandingRule[] = [];
  for (const r of holdRules) if (held.has(r.pool) && !rules.some((x) => x.pool === r.pool)) rules.push(r);
  return { id: 'HOLD', start: pot, entryCostUsd: 0, rules };
}

export const simulatePolicy: SimulatePolicy = (snap, req: PolicySimRequest): PolicySimResult => {
  if (![1, 3, 7].includes(req.horizonDays)) throw new Error(`simulatePolicy: horizonDays must be 1|3|7 (got ${req.horizonDays})`);
  if (req.variants.length > MAX_VARIANTS) throw new Error(`simulatePolicy: at most ${MAX_VARIANTS} variants (got ${req.variants.length})`);
  const N = req.paths ?? DEFAULT_SIM_PATHS;
  if (!Number.isInteger(N) || N < 20 || N > 20_000) throw new Error(`simulatePolicy: paths must be an integer in 20..20000 (got ${N})`);
  const ids = new Set<string>(['HOLD']);
  for (const v of req.variants) {
    if (ids.has(v.id)) throw new Error(`simulatePolicy: duplicate or reserved variant id ${v.id}`);
    ids.add(v.id);
    checkVariant(v);
  }
  const T = req.horizonDays * STEPS_PER_DAY;
  const ctx = buildSimContext(snap, T, req.scenario);
  ctx.renewRules = req.renewRules !== false;
  const paths = makePaths7d(snap.history, { S0: ctx.S0, R0: ctx.R0, horizonSteps: T, paths: N, seedHex: req.seedHex, scenario: req.scenario });
  const variants = [holdVariant(snap.pot, req.holdRules ?? []), ...req.variants];
  const runs = variants.map((v) => runVariant(ctx, paths, v));
  const hold = runs[0]!;
  const rows = runs.map((r) => rowOf(r, ctx.nav0, hold));

  // deterministic stress weeks (always 7 days: the risk budget is weekly)
  const stress = STRESS_IDS.map((id) => {
    const sp = stressPaths(id, ctx.S0, ctx.R0, snap.history);
    const byVariant: Record<string, { excessUsd: number; pctNav: number }> = {};
    for (const v of variants) {
      const r = runVariant(ctx, sp, v);
      const e = r.excess[0] as number;
      byVariant[v.id] = { excessUsd: e, pctNav: (e / (ctx.nav0 > 0 ? ctx.nav0 : 1)) * 100 };
    }
    return { id, byVariant };
  });

  const notes = [...paths.notes, ...ctx.notes];
  notes.push('benchmark: the current pot with SAUCE counted as HBAR at R0, held, unstaked');
  notes.push(`fee calibration κ_fee vs the ledger's per-swap fee rule (DEV weeks): pool 2 = ${KAPPA_FEE['v2:2']}, pool 9 = ${KAPPA_FEE['v2:9']}, V1 = 1`);
  if (snap.history.containsJump) notes.push('history contains a ≥10% daily R move: the bootstrap replays it (conservative tail, "FHS ghost")');
  notes.push('tail regime shifts are not forecast: the jump overlay only makes them possible; delay/threshold rule effects on CVaR are understated');
  notes.push('stress weeks are 7-day deterministic paths evaluated with the same accounting (history-mean volumes)');
  if (req.variants.some((v) => v.rules.length > 0)) {
    notes.push(
      ctx.renewRules
        ? 'standing rules are treated as renewed for the whole horizon (no expiry exit)'
        : 'standing rules exit their leg at expiry (≤ 72 h, contract RuleStep): the rest of the horizon holds the exit proceeds idle',
    );
  }
  return {
    engineVersion: AGENT_ENGINE_VERSION,
    horizonDays: req.horizonDays,
    paths: N,
    seed: req.seedHex,
    pathModel: {
      historyDays: Math.round(paths.meta.historyDays * 100) / 100,
      meanBlockH: paths.meta.meanBlockH,
      sigmaS24h: paths.meta.sigmaS24h,
      sigmaR24h: paths.meta.sigmaR24h,
      jumpPerWeek: paths.meta.jumpPerWeek,
      historyContainsJump: snap.history.containsJump,
      feeCalibration: { 'v2:9': KAPPA_FEE['v2:9'], 'v2:2': KAPPA_FEE['v2:2'] },
    },
    rows,
    stress,
    notes,
  };
};
