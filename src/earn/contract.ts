/**
 * EARNING MODE contract (types only). Binding for every src/earn module, the loop integration,
 * the testnet rail and the decision step. Design: research/12-earning-mode-spec.md (local).
 *
 * Toggle. Earning mode OFF = the base agent, unchanged: src/engine (engine-1.1.0), src/book/ledger.ts,
 * one HBAR/USDC inventory on pool 9 + V1 pool 160. Earning mode ON = this module: ONE pot managed across
 * the registered pools (config/pools.mainnet.json) under an owner exposure mandate, plus incentives
 * (SaucerSwap LARI on V2, MasterChef farms on V1) and native staking of idle HBAR. Every earning-mode
 * evaluation, receipt and snapshot carries EARN_ENGINE_VERSION; base receipts keep engine-1.1.0.
 *
 * Units and orientation (human units everywhere):
 *   Assets: 'USDC' | 'HBAR' | 'SAUCE'. USDC ≡ $1.
 *   S = USD per HBAR (pool v2:9 price, quote USDC / base HBAR) — the same S as the base engine.
 *   R = HBAR per SAUCE (pool v2:2 price, quote HBAR / base SAUCE). SAUCE in USD = R · S.
 *   Pool families and their price P:
 *     'v2:9', 'v1:160'  → base HBAR,  quote USDC, P = S   (the base engine's family; reuse src/engine as is)
 *     'v2:2', 'v1:156'  → base SAUCE, quote HBAR, P = R   (the SAUCE family)
 *   The CLMM math of src/engine/clmm.ts applies to every pool with x = base amount, y = quote amount,
 *   value in quote units; L_raw = L_human · lScale (10^((dec0+dec1)/2) = 1e7 for all four pools).
 *   A V2 band [Pa, Pb] has Pa < Pb in P units; the V1 positions are full range.
 *
 * Scoring benchmark (the key rule): the relative PnL of a candidate is
 *   rel = NAV_end(target after costs, incl. fees, incentives, staking accrued over the horizon)
 *       − NAV_end(benchmark),
 *   benchmark = the CURRENT total holdings (idle + all position amounts at the decision prices + accrued),
 *   with every SAUCE unit replaced by HBAR at R0 ("SAUCE counts as HBAR"), held unchanged, never staked.
 *   So the agent is never rewarded for a price bet: holding SAUCE instead of HBAR is pure SAUCE-vs-HBAR
 *   risk (zero mean, penalized by CVaR), and moving HBAR into a SAUCE/HBAR range is scored on fees +
 *   incentives − LVR − SAUCE/HBAR risk − costs. USDC/HBAR drift is not penalized (as in the base engine).
 */
import type { Candidate, CandidateScore, CostModel, EngineParams, Evaluation, MarketInputs } from '../engine/contract.ts';

export const EARN_ENGINE_VERSION = 'earn-1.0.0';

export type Asset = 'USDC' | 'HBAR' | 'SAUCE';
export const ASSETS: readonly Asset[] = ['USDC', 'HBAR', 'SAUCE'];
export type AssetAmounts = Record<Asset, number>;

export type V2PoolKey = 'v2:9' | 'v2:2';
export type V1PoolKey = 'v1:160' | 'v1:156';
export type PoolKey = V2PoolKey | V1PoolKey;
/** 'HU' = HBAR/USDC family (P = S), 'SH' = SAUCE/HBAR family (P = R). */
export type Family = 'HU' | 'SH';
export const POOL_FAMILY: Readonly<Record<PoolKey, Family>> = { 'v2:9': 'HU', 'v1:160': 'HU', 'v2:2': 'SH', 'v1:156': 'SH' };

export interface V2Position {
  pool: V2PoolKey;
  kind: 'V2';
  Pa: number; // lower band edge in the pool's P units
  Pb: number; // upper band edge
  L: number; // human liquidity
}

export interface V1Position {
  pool: V1PoolKey;
  kind: 'V1';
  L: number; // human liquidity (full range: x = L/√P, y = L·√P)
  /** LP tokens staked in the pool's MasterChef farm (earns farm rewards). */
  staked: boolean;
}

export type PoolPosition = V2Position | V1Position;

/** The earning-mode paper book (one pot). */
export interface PortfolioState {
  ts: number; // unix seconds
  idle: AssetAmounts; // idle tokens (HBAR includes natively staked HBAR: staking never locks)
  positions: PoolPosition[]; // at most one per pool
  /** Uncollected fees + incentive receivables (LARI is paid later; counted in NAV at mark prices). */
  accrued: AssetAmounts;
  costsUsd: number; // cumulative transition costs paid (already deducted from tokens; reporting only)
  /** Idle HBAR is natively staked (earning mode default true). */
  stakeIdleHbar: boolean;
}

/** Owner exposure mandate. Value shares are of total NAV in USD at decision prices. */
export interface Mandate {
  /** Target USD (USDC) value share. Informational + centre of the band. Default 0.5. */
  usdTarget: number;
  /** Target states must keep the USD share within usdTarget ± usdBand (HOLD exempt). Default 0.1. */
  usdBand: number;
  /** Target states must keep the SAUCE value share ≤ sauceCap (idle + positions + accrued). Default 0.25. */
  sauceCap: number;
}

export const DEFAULT_MANDATE: Readonly<Mandate> = Object.freeze({ usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.25 });

/** One incentive stream for a whole pool at time t (token units per second). */
export interface IncentiveStream {
  program: 'lari' | 'v1farm';
  asset: Asset; // reward asset (LARI: SAUCE and HBAR; farms: SAUCE)
  ratePerSec: number; // whole-pool emission in asset units per second
  quality: 'exact' | 'reconstructed' | 'assumed';
  epoch?: number;
  /** End of the current epoch / segment (unix s), when known. */
  endTs?: number;
}

/** SAUCE-family pool inputs (aligned with the base 5-minute grid). */
export interface V2PoolMarket {
  pool: V2PoolKey;
  P: number; // current price in P units
  volumes5mUsd: number[]; // aligned element-by-element with PortfolioMarket.base.returns5m
  /** Active liquidity (raw) as a step function of P, sorted ascending by P (same semantics as MarketInputs). */
  liquidityProfile: { S: number[]; Lraw: number[] } | { constantLraw: number };
  feeRate: number;
  lpShare: number;
  tickSpacing: number;
  lScale: number;
  /** LARI streams; eligibility = in-range, pro rata ℓ/(L_active + ℓ) (src/data/incentives.ts lariShare). */
  incentives: IncentiveStream[];
}

export interface V1PoolMarket {
  pool: V1PoolKey;
  P: number;
  volumes5mUsd: number[]; // aligned with base.returns5m
  poolLraw: number; // V1 pool liquidity (raw)
  feeRate: number;
  lpShare: number;
  lScale: number;
  /** Farm streams; share = our staked LP / (total staked LP + ours). */
  incentives: IncentiveStream[];
  /** Total LP supply and LP staked in the farm (raw LP token units) at t. */
  lpSupplyRaw: number;
  stakedLpRaw: number;
}

/** Everything the earning engine may know at decision time t (nothing at or after t). */
export interface PortfolioMarket {
  ts: number;
  /** The HBAR/USDC family exactly as the base engine gets it at t (pool 9 + V1 pool 160). */
  base: MarketInputs;
  /** R = HBAR per SAUCE at t (pool v2:2). */
  R: number;
  /** Pool v2:2 5-minute log returns of R, aligned element-by-element with base.returns5m. */
  rReturns5m: number[];
  /** ≈30 days of 1-hour log returns of R (for the σ blend), when available. */
  rHourlyReturns?: number[];
  /** V2 LARI streams for pool 9 too (base family candidates may earn LARI in earning mode). */
  p9Incentives: IncentiveStream[];
  /** V1 pool 160 farm (base family V1 candidate, earning mode only). */
  v160: { incentives: IncentiveStream[]; lpSupplyRaw: number; stakedLpRaw: number };
  p2: V2PoolMarket; // 'v2:2'
  v156: V1PoolMarket; // 'v1:156'
  /** Native staking reward rate for idle HBAR (fraction per year, e.g. 0.0181). */
  stakingAprHbar: number;
  /** Context for the decision step (not used by the engine maths). */
  context?: {
    lariEpoch?: number;
    nextEpochStartTs?: number;
    /** Pool-2 SAUCE LARI rate (SAUCE/day) for the last few epochs, oldest → newest. */
    p2LariHistory?: Array<{ epoch: number; saucePerDay: number; hbarPerDay: number }>;
    /** Our pool-2 liquidity share at t if we deployed the default candidate (crowding indicator). */
    notes?: string[];
  };
}

/** Earning-mode engine parameters. */
export interface EarnParams {
  /** Shared simulation/scoring params (horizonSteps, paths, blockLen, lambda, buffer, ewmaHalfLifeSteps) and the HU family grid (widths, deployFractions, rangeOrderWidthPct, reserveFloorUsd). */
  base: EngineParams;
  /** SAUCE-family V2 (pool 2) half-widths, e.g. [0.01, 0.02, 0.05]. */
  p2Widths: number[];
  /** SAUCE-family deploy sizes as a fraction of total NAV (the position value), e.g. [0.25, 0.5]. */
  shDeployFractions: number[];
  /** Include the V1 pool 156 (+ farm) candidates. */
  includeV156: boolean;
  /** Fraction of modeled incentives ignored by the engine (0 = full value). Tunable. */
  incentiveHaircut: number;
  /** Stake idle HBAR natively (accrues stakingAprHbar on idle HBAR). */
  stakeIdleHbar: boolean;
  mandate: Mandate;
}

/** Costs: the base CostModel (HU family) + the SAUCE family. HBAR amounts measured on testnet. */
export interface EarnCostModel {
  base: CostModel;
  /** Pool-2 swap fee (0.003) — impact is computed from the pool-2 liquidity profile (CLMM swap math). */
  p2SwapFeeRate: number;
  hbar: {
    /** One-time SAUCE token association (first time SAUCE is held). */
    associate: number;
    /** V1 farm deposit / withdraw (MasterChef) gas. */
    farmDeposit: number;
    farmWithdraw: number;
    /** Native staking setup (AccountUpdate stakedNodeId) — one-time. */
    stakeSetup: number;
  };
}

/**
 * Bounded adjustments the decision step (LLM) may request. They can only make deploying LESS attractive
 * (more conservative); the engine re-scores with the same seed and the decision is validated against
 * the adjusted evaluation. Defaults = no adjustment.
 */
export interface EarnAdjustments {
  /** Extra incentive haircut in [0, 0.75], added to params.incentiveHaircut (capped at 0.9 total). */
  incentiveHaircut?: number;
  /** Multiplier ≥ 1 (≤ 2) on the SAUCE/HBAR (R) volatility target. */
  rVolMultiplier?: number;
  /** Multiplier ≥ 1 (≤ 2) on the USD/HBAR (S) volatility target. */
  sVolMultiplier?: number;
  /** Multiplier ≥ 1 (≤ 3) on the active liquidity of pool 2 (more competing LPs → smaller share). */
  crowdingMultiplier?: number;
  /** Pools the agent must not deploy into this cycle (veto). */
  excludePools?: PoolKey[];
}

export const NO_ADJUSTMENTS: Readonly<EarnAdjustments> = Object.freeze({});

/** SAUCE-family choice. */
export type ShKind = 'SH_HOLD' | 'SH_EXIT' | 'P2_RANGE' | 'V156_FULL';
export interface ShCandidate {
  id: string; // 'SH_HOLD', 'SH_EXIT', 'P2_W1_F25', 'P2_W2_F50', 'V156_F25', …
  kind: ShKind;
  widthPct?: number; // P2_RANGE half-width
  deployFraction: number; // position value / total NAV (0 for HOLD/EXIT)
  description: string;
}

/**
 * A portfolio candidate = one HU-family choice (a base-engine Candidate, built by src/engine/candidates.ts
 * on the HBAR/USDC part of the pot) × one SH-family choice. id = `${hu.id}+${sh.id}`.
 * The no-change candidate is 'HOLD+SH_HOLD' (= Evaluation.holdId).
 */
export interface EarnCandidate {
  id: string;
  kind: 'PORTFOLIO';
  hu: Candidate;
  sh: ShCandidate;
  deployFraction: number; // total deployed value / NAV (for display)
  description: string;
}

export interface MandateCheck {
  usdShare: number;
  sauceShare: number;
  ok: boolean;
  reasons: string[];
}

export interface EarnCandidateScore extends Omit<CandidateScore, 'targetState'> {
  /** The pot right after executing this candidate (costs deducted). */
  targetState?: PortfolioState;
  /** Expected components over the horizon (USD, path means): */
  components?: {
    feesUsd: number;
    incentivesUsd: number;
    stakingUsd: number;
    /** Mean value change of the target positions + idle tokens vs the benchmark, excluding fees/incentives/staking (LVR, SAUCE-vs-HBAR, costs). */
    priceEffectUsd: number;
  };
  mandate?: MandateCheck;
  /** Per-pool time in range / P(exit) for the target's V2 positions. */
  pools?: Partial<Record<PoolKey, { timeInRange?: number; pExit?: number; shareOfActiveL?: number }>>;
}

export interface EarnEvaluation extends Omit<Evaluation, 'candidates' | 'scores' | 'engineVersion' | 'params'> {
  engineVersion: typeof EARN_ENGINE_VERSION;
  candidates: EarnCandidate[];
  scores: EarnCandidateScore[]; // same order as candidates
  /** σ₂₄ₕ of R (SAUCE/HBAR) used; sigma24h (inherited) is S's. */
  sigma24hR: number;
  /** R at decision time (S is inherited as `S`). */
  R: number;
  params: EarnParams;
  /** Adjustments applied (empty object when none). */
  adjustments: EarnAdjustments;
  /** Mandate status of the CURRENT pot (drift flag when outside the band or above the cap). */
  currentMandate: MandateCheck;
}

/** What the earning engine needs besides the market: the pot and its options. */
export interface EvaluatePortfolioOptions {
  seedHex?: string;
  costs?: EarnCostModel;
  /** USD per HBAR used to value gas (default market.base.S; live: Chainlink). */
  hbarUsd?: number;
  adjustments?: EarnAdjustments;
}

/** Signature of the earning engine (implemented in src/earn/evaluate.ts). */
export type EvaluatePortfolio = (pot: PortfolioState, market: PortfolioMarket, params: EarnParams, opts?: EvaluatePortfolioOptions) => EarnEvaluation;

/**
 * Earning-mode data source (historical for replays, live for the worker). Same lookahead rule as the base
 * DataSource: market(t) uses only data strictly before t; the historical implementation throws LookaheadError
 * for anything after its replay clock.
 */
export interface PortfolioDataSource {
  now(): number;
  /** The underlying base source (pool 9 + V1 160): used for the HU family and the unmanaged benchmark. */
  readonly base: import('../data/source.ts').DataSource;
  /** Engine inputs at decision time t. */
  portfolioMarket(t: number): Promise<PortfolioMarket>;
  /** Realized data for [t0, t1) (ledger accrual and grading). */
  realizedBetween(t0: number, t1: number): Promise<RealizedPortfolioMarket>;
  /** Prices just before t: S (USD per HBAR, pool 9) and R (HBAR per SAUCE, pool 2). */
  pricesAt(t: number): Promise<{ S: number; R: number }>;
}

/** Realized market data for one interval [t0, t1) (ledger accrual and grading). */
export interface RealizedPortfolioMarket {
  t0: number;
  t1: number;
  /** Pool swaps with t0 ≤ ts < t1 by pool key (V2 pools: Swap events with sqrtPriceX96, liquidity, tick). */
  swaps: Partial<Record<V2PoolKey, import('../types.ts').SwapEvent[]>>;
  /** V1 5-minute volumes (USD) inside the interval. */
  v1VolumesUsd: Partial<Record<V1PoolKey, number[]>>;
  v1PoolLraw: Partial<Record<V1PoolKey, number>>;
  /** Incentive streams in force during the interval, with their validity [startTs, endTs). */
  incentives: Partial<Record<PoolKey, Array<IncentiveStream & { startTs: number; endTs: number }>>>;
  /** V1 farm staked LP (raw) during the interval (for the farm share). */
  v1StakedLpRaw: Partial<Record<V1PoolKey, number>>;
  /** Prices at t1. */
  S_end: number;
  R_end: number;
  stakingAprHbar: number;
}
