/**
 * Rule backtest on the single historical path (no bootstrap, no scaling, no jumps): the last `days` of the snapshot's
 * history rows are replayed as RELATIVE moves from the decision prices (S_t = S0·exp(Σ sRet), R_t = R0·exp(Σ rRet)),
 * with the historical 5-minute volumes, and every variant (HOLD first) is valued with the simulator's accounting
 * (src/earn/policy/simulate.ts runVariant). Each row's statistics are the realized value of that one path.
 * Caveat: the window overlaps the history the path model and the liquidity shares are calibrated on (in-sample),
 * and the variants' bands are centred on today's price, so this is a "what if the last N days repeated" check,
 * not an out-of-sample validation.
 */
import type { PolicySimRow, PolicySimVariant, SessionSnapshot } from '../../agentic/contract.ts';
import type { PoolKey } from '../contract.ts';
import { historyRows, POOL_KEYS, STEPS_PER_DAY } from './paths7d.ts';
import { buildSimContext, checkVariant, holdVariant, runVariant, type VariantRun } from './simulate.ts';

export interface BacktestRequest {
  snap: Pick<SessionSnapshot, 'pot' | 'market' | 'history' | 'incentives' | 't'>;
  variants: PolicySimVariant[];
  days: 7 | 14 | 30;
}

export interface BacktestResult {
  days: number; // days actually replayed
  rows: PolicySimRow[]; // HOLD first
  notes: string[];
}

function pointRow(run: VariantRun, nav0: number, hold: VariantRun | null): PolicySimRow {
  const e = run.excess[0] as number;
  const d1 = run.day1[0] as number;
  const pct = (x: number) => (x / (nav0 > 0 ? nav0 : 1)) * 100;
  const fees = run.fees[0] as number;
  const incentives = run.incentives[0] as number;
  const staking = run.staking[0] as number;
  const costs = run.costs[0] as number;
  const row: PolicySimRow = {
    id: run.id,
    excessUsd: { mean: e, p05: e, p50: e, p95: e, cvar5: e, cvar5Se: 0 },
    excessPctNav: { mean: pct(e), p05: pct(e), cvar5: pct(e), cvar5Se: 0 },
    day1Usd: { mean: d1, p05: d1, p50: d1, p95: d1 },
    pLoss: e < 0 ? 1 : 0,
    recentres: run.recentres,
    exits: run.exits,
    timeInRange: run.timeInRange,
    componentsUsd: { fees, incentives, staking, costs, priceEffect: e - fees - incentives - staking + costs },
  };
  if (hold && hold !== run) {
    const d = e - (hold.excess[0] as number);
    row.vsHold = { meanDiffUsd: d, meanDiffSe: 0, pBetter: d > 0 ? 1 : 0 };
  }
  return row;
}

export function backtestRules(req: BacktestRequest): BacktestResult {
  const { snap } = req;
  if (![7, 14, 30].includes(req.days)) throw new Error(`backtestRules: days must be 7|14|30 (got ${req.days})`);
  for (const v of req.variants) checkVariant(v);
  const { rS, rR, vol, n } = historyRows(snap.history, req.days);
  if (n < STEPS_PER_DAY) throw new Error(`backtestRules: need ≥ 1 day of history (got ${n} rows)`);
  const notes: string[] = [];
  const T = n;
  const days = T / STEPS_PER_DAY;
  if (T < req.days * STEPS_PER_DAY) notes.push(`history shorter than ${req.days} d: replayed ${days.toFixed(1)} d`);
  const ctx = buildSimContext(snap, T, {});
  const S = new Float64Array(T + 1);
  const R = new Float64Array(T + 1);
  S[0] = ctx.S0;
  R[0] = ctx.R0;
  let ls = 0;
  let lr = 0;
  for (let t = 0; t < T; t++) {
    ls += rS[t] as number;
    lr += rR[t] as number;
    S[t + 1] = ctx.S0 * Math.exp(ls);
    R[t + 1] = ctx.R0 * Math.exp(lr);
  }
  const idx = new Int32Array(T);
  for (let t = 0; t < T; t++) idx[t] = t;
  const volRows = {} as Record<PoolKey, Float64Array>;
  for (const k of POOL_KEYS) volRows[k] = vol[k];
  const ps = { N: 1, T, S, R, idx, volRows };
  const variants = [holdVariant(snap.pot), ...req.variants];
  const runs = variants.map((v) => runVariant(ctx, ps, v));
  const hold = runs[0]!;
  notes.push(...ctx.notes);
  notes.push('single historical path replayed as relative moves from today\'s prices (bands centred on today\'s price); no bootstrap, scaling or jumps');
  notes.push('in-sample: the window overlaps the history used for the path model and the liquidity shares; not an out-of-sample validation');
  notes.push('standing rules exit their leg at expiry (≤ 72 h): later days hold the exit proceeds idle');
  return { days, rows: runs.map((r) => pointRow(r, ctx.nav0, hold)), notes };
}
