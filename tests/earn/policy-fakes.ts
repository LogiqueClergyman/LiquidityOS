/** Fake simulate / checkRisk / ruleStep for the earn-1.1.0 policy tests (no Monte Carlo). */
import { AGENT_ENGINE_VERSION, RISK_BUDGETS, type CheckRisk, type PolicyHistory, type PolicySimRequest, type PolicySimResult, type PolicySimRow, type RiskCheck, type SimulatePolicy } from '../../src/agentic/contract.ts';
import { DEFAULT_MANDATE, type PortfolioMarket, type PortfolioState } from '../../src/earn/contract.ts';
import type { EnginePolicySnapshot } from '../../src/earn/policy/engine-policy.ts';

export function fakeRow(id: string, meanUsd: number, nav: number, o: { se?: number; holdMeanUsd?: number; cvar5Usd?: number } = {}): PolicySimRow {
  const pct = (u: number) => (u / nav) * 100;
  const cvar = o.cvar5Usd ?? meanUsd - 10;
  const row: PolicySimRow = {
    id,
    excessUsd: { mean: meanUsd, p05: meanUsd - 8, p50: meanUsd, p95: meanUsd + 8, cvar5: cvar, cvar5Se: 0.2 },
    excessPctNav: { mean: pct(meanUsd), p05: pct(meanUsd - 8), cvar5: pct(cvar), cvar5Se: pct(0.2) },
    day1Usd: { mean: meanUsd / 7, p05: meanUsd / 7 - 3, p50: meanUsd / 7, p95: meanUsd / 7 + 3 },
    pLoss: 0.3,
    recentres: 0,
    exits: 0,
    timeInRange: 1,
    componentsUsd: { fees: 0, incentives: 0, staking: 0, costs: 0, priceEffect: meanUsd },
  };
  if (id !== 'HOLD') row.vsHold = { meanDiffUsd: meanUsd - (o.holdMeanUsd ?? 0), meanDiffSe: o.se ?? 0.1, pBetter: 0.6 };
  return row;
}

export interface FakeSimCall {
  req: PolicySimRequest;
}

/** simulate: HOLD first, then the variants; per-id means (USD) and se from tables; records calls and the paths of each row. */
export function fakeSimulate(nav: number, means: Record<string, number>, ses: Record<string, number> = {}): { simulate: SimulatePolicy; calls: FakeSimCall[]; pathsOf: WeakMap<PolicySimRow, number> } {
  const calls: FakeSimCall[] = [];
  const pathsOf = new WeakMap<PolicySimRow, number>();
  const simulate: SimulatePolicy = (_snap, req) => {
    calls.push({ req: JSON.parse(JSON.stringify(req)) as PolicySimRequest });
    const holdMean = means.HOLD ?? 0;
    const rows = [fakeRow('HOLD', holdMean, nav), ...req.variants.map((v) => fakeRow(v.id, means[v.id] ?? holdMean - 1, nav, { holdMeanUsd: holdMean, se: ses[v.id] ?? 0.1 }))];
    for (const r of rows) pathsOf.set(r, req.paths ?? 2000);
    const res: PolicySimResult = {
      engineVersion: AGENT_ENGINE_VERSION,
      horizonDays: req.horizonDays,
      paths: req.paths ?? 2000,
      seed: req.seedHex,
      pathModel: { historyDays: 30, meanBlockH: 24, sigmaS24h: 0.03, sigmaR24h: 0.03, jumpPerWeek: 0.08, historyContainsJump: false, feeCalibration: { 'v2:9': 1, 'v2:2': 0.7 } },
      rows,
      stress: [{ id: 'trend-day', byVariant: Object.fromEntries(rows.map((r) => [r.id, { excessUsd: -1, pctNav: -0.05 }])) }],
      notes: [],
    };
    return res;
  };
  return { simulate, calls, pathsOf };
}

/** checkRisk: fails ids in `fail`; MC_NOISE for ids in `noisy` when the row came from a 2,000-path run. */
export function fakeCheckRisk(o: { fail?: string[]; noisy?: string[]; pathsOf?: WeakMap<PolicySimRow, number> } = {}): CheckRisk {
  return (row, stress, budget) => {
    const worst = -row.excessPctNav.cvar5;
    const codes: RiskCheck['codes'] = [];
    if (o.fail?.includes(row.id)) codes.push('RISK_BUDGET');
    if (o.noisy?.includes(row.id) && (o.pathsOf?.get(row) ?? 2000) < 4000) codes.push('MC_NOISE');
    return {
      appetite: budget.appetite,
      worstWeekPctNav: worst,
      worstWeekSePctNav: row.excessPctNav.cvar5Se,
      stressPctNav: Math.max(0, ...stress),
      limitWorstWeek: budget.worstWeekPctNav,
      limitStress: budget.stressPctNav,
      pass: codes.length === 0,
      codes,
    };
  };
}

export function fakeHistory(endTs: number): PolicyHistory {
  return {
    stepSec: 300,
    endTs,
    sRet: [],
    rRet: [],
    vol: { 'v2:9': [], 'v2:2': [], 'v1:160': [], 'v1:156': [] },
    hourlyS: [],
    hourlyR: [],
    liquidity: { 'v2:9': { lraw: [], timeWeights: [], notionalWeights: [] }, 'v2:2': { lraw: [], timeWeights: [], notionalWeights: [] } },
    containsJump: false,
  };
}

export function fakeSnap(pot: PortfolioState, market: PortfolioMarket): EnginePolicySnapshot {
  return {
    t: market.ts,
    pot,
    market,
    history: fakeHistory(Math.floor(market.ts / 300) * 300),
    incentives: { epoch: null, hoursToEpoch: null, usdPerDayPer1k: {}, trend: {} },
    mandate: { ...DEFAULT_MANDATE },
    risk: RISK_BUDGETS.balanced,
  };
}
