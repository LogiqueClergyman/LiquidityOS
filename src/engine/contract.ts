/**
 * Engine contract (types only). The engine is pure and deterministic: same inputs + seed → same outputs.
 *
 * Units and orientation (human units everywhere inside the engine):
 *   S       = USD per HBAR (price of HBAR in USDC)
 *   x       = HBAR amount, y = USDC amount (USDC ≡ $1)
 *   L       = liquidity in human units, L_raw(pool) = L × 10^7 for USDC(6)/WHBAR(8) pools
 *   V2 range [Sa, Sb] in S terms (Sa < Sb). Amounts at price S (Uniswap v3 whitepaper §6.2):
 *     S <= Sa: x = L(1/√Sa − 1/√Sb), y = 0          (all HBAR)
 *     S >= Sb: x = 0,                y = L(√Sb − √Sa) (all USDC)
 *     else:    x = L(1/√S − 1/√Sb), y = L(√S − √Sa)
 *   V1 (constant product) = full range: x = L/√S, y = L√S, value = 2L√S.
 */

export interface V2Pos {
  Sa: number;
  Sb: number;
  L: number;
}
export interface V1Pos {
  L: number;
}

/** The paper book (or any token inventory) at a point in time. */
export interface BookState {
  ts: number; // unix seconds
  hbar: number; // idle HBAR
  usdc: number; // idle USDC
  v2?: V2Pos; // at most one V2 position
  v1?: V1Pos; // at most one V1 position
  feesHbar: number; // accrued, uncollected fees (counted in NAV)
  feesUsdc: number;
  costsUsd: number; // cumulative costs paid (already deducted from tokens; kept for reporting)
}

/** Market inputs available at decision time t (nothing after t). */
export interface MarketInputs {
  ts: number;
  S: number; // mainnet pool-9 USD/HBAR at t
  oracleS?: number; // Chainlink HBAR/USD at t (for divergence checks)
  returns5m: number[]; // recent 5-min log returns of S, oldest → newest (≈7 days = 2016)
  volumes5mUsd: number[]; // pool-9 5-min volume (one-sided notional), aligned with returns5m
  hourlyReturns?: number[]; // ≈30 days of 1-hour log returns (for the σ blend)
  /** Pool-9 active liquidity (raw) as a step function of S: sorted ascending by S. */
  liquidityProfile: { S: number[]; Lraw: number[] } | { constantLraw: number };
  feeRate: number; // pool-9 fee (0.0015)
  lpShare: number; // pool-9 LP share (0.75)
  v1: { volumes5mUsd: number[]; poolLraw: number; feeRate: number; lpShare: number }; // pool 160
  /** Calibration scalar applied to modeled V2 fees (default 1). */
  feeCalibration?: number;
}

export type CandidateKind = 'HOLD' | 'RESERVE' | 'V1_FULL' | 'V2_RANGE' | 'V2_RANGE_ORDER';

export interface Candidate {
  id: string; // e.g. "HOLD", "RESERVE", "V1_FULL_F100", "V2_W5_F100", "V2_RO_SELL_F50"
  kind: CandidateKind;
  widthPct?: number; // V2_RANGE half-width (0.05 = ±5%)
  side?: 'sell-hbar-above' | 'buy-hbar-below'; // V2_RANGE_ORDER
  deployFraction: number; // 0..1 of deployable NAV
  description: string;
}

/** Cost schedule. HBAR amounts measured on Hedera testnet (see INTEGRATION_STATUS.md). */
export interface CostModel {
  hbar: {
    v2Mint: number; // gas incl. refund
    v2MintFee: number; // protocol mint fee (also on increase)
    v2Exit: number; // decrease + 2 collects + unwrap
    approve: number; // one HTS allowance
    v1Add: number;
    v1Remove: number;
    swap: number; // gas for one rebalancing swap
  };
  /** Swap fee rate + price-impact model for rebalancing swaps on the mainnet book. */
  swapFeeRate: number; // 0.0015 (pool 9)
  impactBpsPer1kUsd: number; // linear impact approximation
}

export interface EngineParams {
  horizonSteps: number; // 288 = 24h of 5-min steps
  paths: number; // 2000
  blockLen: number; // 12 (block bootstrap length)
  widths: number[]; // [0.02, 0.05, 0.10, 0.20]
  deployFractions: number[]; // [0.5, 1]
  rangeOrderWidthPct: number; // 0.05: range-order band width
  lambda: number; // CVaR penalty weight
  bufferUsdFloor: number; // absolute switch buffer
  bufferNoiseMult: number; // × MC noise estimate
  reserveFloorUsd: number; // never deploy below this idle reserve
  ewmaHalfLifeSteps: number; // 288 (1 day) for 5-min EWMA
}

export interface CandidateScore {
  candidateId: string;
  feasible: boolean;
  infeasibleReason?: string;
  meanRelPnlUsd: number; // E[NAV_end(c) − NAV_end(hold tokens)] over the horizon, after costs
  cvar5RelPnlUsd: number; // mean of the worst 5% relative outcomes (usually negative)
  p05: number;
  p50: number;
  p95: number;
  pExit: number; // probability the V2 range is left at some point within the horizon (0 if n/a)
  expectedFeesUsd: number;
  switchCostUsd: number;
  score: number; // mean − λ·max(0, −cvar5). The switch cost is already inside mean (target tokens are net of costs) and is not subtracted again; switchCostUsd is reported separately for the UI.
  targetState?: BookState; // the book right after executing this candidate (for the executor and the book)
  notes: string[];
  /** Forecast quantiles of the relative PnL at levels 0, 0.05, …, 1 (21 values, linear interpolation). */
  quantiles?: number[];
  /** Itemized transition costs (sum = switchCostUsd). */
  costItems?: Array<{ label: string; hbar?: number; usd: number }>;
  /** USD placed into the new position at decision time. */
  deployedUsd?: number;
  /** Mean share of steps with the V2 range active (0 without V2). */
  timeInRange?: number;
  /** Range orders (S outside the range at t): probability the far bound is reached within the horizon. */
  pFill?: number;
}

export interface Evaluation {
  engineVersion: string;
  seed: string;
  ts: number;
  sigma24h: number; // volatility used (fraction per 24h)
  sigmaSources: Record<string, number>;
  confidence: 'high' | 'medium' | 'low';
  noiseUsd: number; // MC seed-noise estimate for the score difference
  bufferUsd: number;
  candidates: Candidate[];
  scores: CandidateScore[]; // same order as candidates
  holdId: string;
  bestId: string; // best feasible by score
  recommendation: 'HOLD' | 'SWITCH'; // SWITCH only if best beats HOLD by > bufferUsd
  /** Sorted relative-PnL samples per candidate are NOT included (too large); percentiles above suffice. */
  /** Decision-time price S (the paths' S0). */
  S?: number;
  /** Path generator used ('fhs' bootstrap, or the 'gbm' fallback when data is short). */
  pathMethod?: 'fhs' | 'gbm';
  /** Parameters the evaluation ran with (for verify / grading). */
  params?: EngineParams;
  /** Volatility-estimate notes and other run-level warnings. */
  notes?: string[];
}
