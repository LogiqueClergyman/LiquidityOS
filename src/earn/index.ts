/**
 * EARNING MODE public API (research/12): the contract, the shared pot helpers, the engine
 * (paths → costs → candidates → simulate → evaluatePortfolio) and the realized side
 * (valuation, ledger, grading) plus the data sources.
 */
export * from './contract.ts';
export * from './portfolio.ts';
// engine
export * from './paths.ts';
export * from './costs.ts';
export * from './candidates.ts';
export * from './simulate.ts';
export * from './evaluate.ts';
// realized side
export * from './valuation.ts';
export * from './ledger.ts';
export * from './grade.ts';
// data sources (assetOfToken is re-exported from valuation.ts; the source's token-id variant is aliased)
export {
  DEFAULT_P2_LIQUIDITY,
  HistoricalPortfolioSource,
  LivePortfolioSource,
  PoolStaleDataError,
  assetOfToken as assetOfTokenId,
  incentiveStreamsAt,
  incentivesBetween,
  lariHistoryAt,
  type HistoricalPortfolioOptions,
  type LivePortfolioOptions,
  type PortfolioDiagnostics,
  type PortfolioLiveDiagnostics,
  type PortfolioSourceOptions,
  type PriceObservation,
} from './source.ts';
export * from './liquidity.ts';
export * from './staking.ts';
