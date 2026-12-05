/**
 * Weekly risk budget check (research 16 §6; contract RiskBudget):
 *   worstWeek = −CVaR5 of the simulated 7-day excess in % of NAV (positive = loss), se = its batch-means se;
 *   pass iff (worstWeek + seMult·se ≤ worstWeekPctNav OR worstWeek·NAV/100 ≤ floorUsd) AND max stress loss ≤ stressPctNav.
 *   MC_NOISE is reported when |worstWeek − limit| ≤ seMult·se and the floor does not already pass the row
 *   (the caller re-runs at 4,000 paths: needsMorePaths).
 */
import type { CheckRisk, PolicySimResult, PolicySimRow, RiskBudget, RiskCheck } from '../../agentic/contract.ts';

export const MORE_PATHS = 4000;

export const checkRisk: CheckRisk = (row: PolicySimRow, stressLossesPctNav: number[], budget: RiskBudget, navUsd: number): RiskCheck => {
  const worstWeek = -row.excessPctNav.cvar5;
  const se = Math.max(0, row.excessPctNav.cvar5Se);
  const margin = budget.seMult * se;
  const stress = stressLossesPctNav.reduce((a, x) => (Number.isFinite(x) && x > a ? x : a), 0);
  const worstUsd = (worstWeek * navUsd) / 100;
  const floorOk = worstUsd <= budget.floorUsd;
  const budgetOk = worstWeek + margin <= budget.worstWeekPctNav || floorOk;
  const stressOk = stress <= budget.stressPctNav;
  const codes: RiskCheck['codes'] = [];
  if (!budgetOk) codes.push('RISK_BUDGET');
  if (!stressOk) codes.push('STRESS');
  if (!floorOk && Math.abs(worstWeek - budget.worstWeekPctNav) <= margin) codes.push('MC_NOISE');
  return {
    appetite: budget.appetite,
    worstWeekPctNav: worstWeek,
    worstWeekSePctNav: se,
    stressPctNav: stress,
    limitWorstWeek: budget.worstWeekPctNav,
    limitStress: budget.stressPctNav,
    pass: budgetOk && stressOk,
    codes,
  };
};

/** True when the check sits within the MC noise margin and the run used fewer than 4,000 paths. */
export function needsMorePaths(check: RiskCheck, paths: number): boolean {
  return check.codes.includes('MC_NOISE') && paths < MORE_PATHS;
}

/** Stress losses (% NAV, positive = loss) of one variant of a simulation result. */
export function variantStressLosses(res: PolicySimResult, variantId: string): number[] {
  const out: number[] = [];
  for (const s of res.stress) {
    const v = s.byVariant[variantId];
    if (v) out.push(-v.pctNav);
  }
  return out;
}

/** Convenience: risk check of one variant row of a simulation result. */
export function checkVariantRisk(res: PolicySimResult, variantId: string, budget: RiskBudget, navUsd: number): RiskCheck {
  const row = res.rows.find((r) => r.id === variantId);
  if (!row) throw new Error(`checkVariantRisk: no row ${variantId}`);
  return checkRisk(row, variantStressLosses(res, variantId), budget, navUsd);
}
