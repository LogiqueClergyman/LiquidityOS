/**
 * Shared domain types. Orientation convention used everywhere in the engine:
 *   S = USD per HBAR (human units). Pools are USDC(token0)/WHBAR(token1), so the raw
 *   pool price p_raw = token1_raw / token0_raw and S = 10^(dec1 - dec0) / p_raw.
 */

export type NetworkName = 'testnet' | 'mainnet';

/** Live or historical state of a concentrated-liquidity pool (SaucerSwap V2). */
export interface ClPoolState {
  network: NetworkName;
  poolId: string; // Hedera contract id
  evm: string;
  token0: string; // evm
  token1: string; // evm
  decimals0: number;
  decimals1: number;
  fee: number; // hundredths of a bip, e.g. 1500 = 0.15%
  tickSpacing: number;
  lpShare: number; // fraction of the swap fee that goes to LPs (1 - protocol share)
  tick: number;
  sqrtPriceX96: string;
  liquidity: string; // active liquidity, raw
  priceUsdPerHbar: number; // S
  feeGrowthGlobal0X128?: string;
  feeGrowthGlobal1X128?: string;
  block?: number;
  fetchedAt: number; // unix ms
}

/** Constant-product pool (SaucerSwap V1). */
export interface CpPoolState {
  network: NetworkName;
  poolId: string;
  evm: string;
  token0: string;
  token1: string;
  decimals0: number;
  decimals1: number;
  reserve0: string;
  reserve1: string;
  totalSupply: string;
  priceUsdPerHbar: number; // S from reserves
  feeRate: number; // 0.003
  lpShare: number; // 5/6 when the protocol fee switch is on
  fetchedAt: number;
}

export interface OraclePrice {
  source: 'chainlink-hedera-testnet' | 'pyth' | 'none';
  priceUsd: number;
  updatedAt: number; // unix seconds
  roundId?: string;
  fetchedAt: number;
}

/** One swap observed in a pool, used for exact per-swap fee accrual. */
export interface SwapEvent {
  ts: number; // consensus timestamp, unix seconds (float)
  block?: number;
  amount0: string; // raw, signed (positive = into pool)
  amount1: string;
  sqrtPriceX96: string;
  liquidity: string; // active liquidity at the swap
  tick: number;
  txHash?: string;
  logIndex?: number;
}

/** Candle as returned by the SaucerSwap REST API (prices are HBAR per USDC for our pools). */
export interface Candle {
  startTs: number; // unix seconds
  endTs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
  liquidityUsd: number;
}

export type CandidateKind = 'HOLD' | 'RESERVE' | 'V1_FULL' | 'V2_RANGE' | 'V2_RANGE_ORDER';

export interface Candidate {
  id: string; // stable, e.g. "V2_W5_F100"
  kind: CandidateKind;
  widthPct?: number; // for V2_RANGE: half-width, e.g. 0.05 = ±5%
  side?: 'sell-hbar-above' | 'buy-hbar-below'; // for V2_RANGE_ORDER
  deployFraction: number; // share of deployable capital, 0..1
  description: string;
}

export interface CandidateScore {
  candidateId: string;
  meanRelPnlUsd: number; // vs HOLD of current state, over the horizon
  cvar5RelPnlUsd: number;
  pExit: number; // probability the range is left within the horizon (V2 only)
  switchCostUsd: number;
  score: number;
  feasible: boolean;
  infeasibleReason?: string;
  notes: string[];
}

export interface DecisionOutput {
  action: 'HOLD' | 'EXECUTE';
  candidateId: string;
  justification: string;
  riskNotes: string[];
  anomalyFlags: string[];
  citedFigures?: Record<string, number>;
}
