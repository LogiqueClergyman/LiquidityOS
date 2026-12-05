/**
 * Engine policy (engine earn-1.1.0, research/17 §3.4): the engine's own preferred action — advice in the briefing,
 * the engine-only decider and the comparison baseline. Deterministic.
 *
 * Menu (real keys): HOLD; RESERVE (`legs: []`); pool-2 V2 recentre at widths {0.6, 1.2, 2.4} × fracNav {0.1, 0.25, 0.4}
 * (`P2_W{w}_F{f}_RECENTRE`); V1 156 full range 0.25 (`V156_F25`); pool-9 V2 ±{2.4, 4.8} × 0.5, static (no rule) and
 * recentre (`P9_W{w}_F50_STATIC|RECENTRE`). Recentre rule defaults: checkSec 300, delaySec 0, thresholdPct 0, no
 * incentive gates, stopLoss null, maxFiresPer24h 6, expiresInH 48.
 *
 * Procedure: build every variant (buildTarget at hbarUsd = market S); drop variants that are not realizable or fail
 * the mandate (mandateFeasible on the target holdings, plus the worst-case SAUCE share ≤ sauceCap when the target holds
 * a pool-2 V2 leg); simulate the rest 7 days in batches of ≤ 4 (+ the simulator's HOLD row) with
 *   seed_i = sha256(`${AGENT_ENGINE_VERSION}|engine-policy|${snapshotKey}|${i}`),
 *   snapshotKey = sha256(canonicalJson({ t, pot, historyEndTs: history.endTs }))   (src/lib/hash.ts canonicalJson);
 * risk-check each row (CheckRisk with stress losses = −pctNav of each stress scenario); a row flagged MC_NOISE is
 * re-simulated alone with the SAME batch seed at 4,000 paths and re-checked (still MC_NOISE → fails). Choice: the
 * passing variant with the max 7-day mean excess (% NAV); it is chosen iff its paired mean difference vs HOLD
 * (vsHold.meanDiffUsd, CRN within its batch) > max($0.5, 2 × vsHold.meanDiffSe); otherwise HOLD.
 */
import { AGENT_ENGINE_VERSION, type BuildTarget, type CheckRisk, type EnginePolicyChoice, type PolicySimResult, type PolicySimRow, type RiskCheck, type SessionSnapshot, type SimulatePolicy, type StandingRule, type TargetSpec, type WidthPct } from '../../agentic/contract.ts';
import { canonicalJson, sha256Hex } from '../../lib/hash.ts';
import { mandateFeasible } from '../candidates.ts';
import type { PortfolioState, V2PoolKey } from '../contract.ts';
import { mandateCheck, navUsd } from '../portfolio.ts';
import { worstCaseSauceShare } from './targets.ts';

export const ENGINE_BATCH_SIZE = 4;
export const ENGINE_PATHS = 2000;
export const ENGINE_RERUN_PATHS = 4000;
export const ENGINE_BUFFER_FLOOR_USD = 0.5;
export const ENGINE_SE_MULT = 2;

/**
 * The engine policy's / validator's view of a pot. `activeRules` (optional): the pot's ACTIVE standing rules — they keep
 * managing the current pot under HOLD, so HOLD is simulated with them (PolicySimRequest.holdRules).
 */
export type EnginePolicySnapshot = Pick<SessionSnapshot, 't' | 'pot' | 'market' | 'history' | 'incentives' | 'mandate' | 'risk'> & { activeRules?: SessionSnapshot['activeRules'] };

/** Rules that manage the current pot under HOLD (ACTIVE only). */
export function holdRulesOf(snap: Pick<EnginePolicySnapshot, 'activeRules'>): StandingRule[] {
  return (snap.activeRules ?? []).filter((r) => r.status === 'ACTIVE').map((r) => r.rule);
}

export interface EnginePolicyDeps {
  simulate: SimulatePolicy;
  checkRisk: CheckRisk;
  buildTarget: BuildTarget;
}

export interface MenuVariant {
  id: string;
  target: TargetSpec; // RESERVE = legs []
  rule: StandingRule | null;
}

/** Default recentre rule of the engine menu. */
export function defaultRecentreRule(pool: V2PoolKey, widthPct: WidthPct): StandingRule {
  return {
    pool,
    kind: 'recentre',
    widthPct,
    checkSec: 300,
    delaySec: 0,
    thresholdPct: 0,
    minIncentiveUsdPerDay: null,
    exitIfIncentiveBelowUsdPerDay: null,
    stopLossPctNav: null,
    maxFiresPer24h: 6,
    expiresInH: 48,
  };
}

/** The engine menu (excluding HOLD), in evaluation order. */
export function engineMenu(): MenuVariant[] {
  const out: MenuVariant[] = [{ id: 'RESERVE', target: { legs: [] }, rule: null }];
  for (const w of [0.6, 1.2, 2.4] as const) {
    for (const f of [0.1, 0.25, 0.4]) {
      out.push({ id: `P2_W${w}_F${Math.round(f * 100)}_RECENTRE`, target: { legs: [{ pool: 'v2:2', widthPct: w, fracNav: f }] }, rule: defaultRecentreRule('v2:2', w) });
    }
  }
  out.push({ id: 'V156_F25', target: { legs: [{ pool: 'v1:156', widthPct: null, fracNav: 0.25 }] }, rule: null });
  for (const w of [2.4, 4.8] as const) {
    out.push({ id: `P9_W${w}_F50_STATIC`, target: { legs: [{ pool: 'v2:9', widthPct: w, fracNav: 0.5 }] }, rule: null });
    out.push({ id: `P9_W${w}_F50_RECENTRE`, target: { legs: [{ pool: 'v2:9', widthPct: w, fracNav: 0.5 }] }, rule: defaultRecentreRule('v2:9', w) });
  }
  return out;
}

/** sha256(canonicalJson({ t, pot, historyEndTs })). */
export function snapshotKey(snap: Pick<SessionSnapshot, 't' | 'pot'> & { history: Pick<SessionSnapshot['history'], 'endTs'> }): string {
  return sha256Hex(canonicalJson({ t: snap.t, pot: snap.pot, historyEndTs: snap.history.endTs }));
}

export function engineBatchSeed(key: string, batchIndex: number): string {
  return sha256Hex(`${AGENT_ENGINE_VERSION}|engine-policy|${key}|${batchIndex}`);
}

/** Stress losses (positive = loss, % NAV) of one variant from a simulation result. */
export function stressLossesOf(sim: PolicySimResult, id: string): number[] {
  const out: number[] = [];
  for (const s of sim.stress) {
    const v = s.byVariant[id];
    if (v && Number.isFinite(v.pctNav)) out.push(-v.pctNav);
  }
  return out;
}

/** Mandate check of a built target: feasibility (toward-compliance allowed) + worst-case SAUCE share for pool-2 V2 legs. */
export function targetMandateOk(pot: PortfolioState, state: PortfolioState, snap: Pick<SessionSnapshot, 'market' | 'mandate'>): { ok: boolean; reasons: string[]; worstSauce: number } {
  const S = snap.market.base.S;
  const R = snap.market.R;
  const cur = mandateCheck(pot, S, R, snap.mandate);
  const tgt = mandateCheck(state, S, R, snap.mandate);
  const mf = mandateFeasible(cur, tgt, snap.mandate);
  const reasons = [...mf.reasons];
  const worstSauce = worstCaseSauceShare(state, snap.market);
  const hasP2 = state.positions.some((p) => p.pool === 'v2:2' && p.kind === 'V2' && p.L > 0);
  if (hasP2 && worstSauce > snap.mandate.sauceCap + 1e-12) reasons.push(`worst-case SAUCE share ${(worstSauce * 100).toFixed(1)}% above cap ${(snap.mandate.sauceCap * 100).toFixed(0)}%`);
  return { ok: reasons.length === 0, reasons, worstSauce };
}

interface Evaluated {
  v: MenuVariant;
  costUsd: number;
  row: PolicySimRow;
  risk: RiskCheck;
  batch: number;
  rerun: boolean;
}

/** Edge of a row vs HOLD: paired mean difference (USD) and its se (row.vsHold, else the unpaired difference with se 0). */
export function edgeVsHold(row: PolicySimRow, hold: PolicySimRow): { diffUsd: number; se: number } {
  if (row.vsHold) return { diffUsd: row.vsHold.meanDiffUsd, se: row.vsHold.meanDiffSe };
  return { diffUsd: row.excessUsd.mean - hold.excessUsd.mean, se: 0 };
}

export function chooseEnginePolicy(snap: EnginePolicySnapshot, deps: EnginePolicyDeps): EnginePolicyChoice {
  const S = snap.market.base.S;
  const nav = navUsd(snap.pot, S, snap.market.R);
  const key = snapshotKey(snap);
  const simSnap = { pot: snap.pot, market: snap.market, history: snap.history, incentives: snap.incentives, t: snap.t };
  const holdRules = holdRulesOf(snap);
  const skipped: string[] = [];
  const runnable: Array<{ v: MenuVariant; start: PortfolioState; costUsd: number }> = [];
  for (const v of engineMenu()) {
    const b = deps.buildTarget(snap.pot, v.target, snap.market, { hbarUsd: S });
    if (!b.ok) {
      skipped.push(`${v.id} (${b.code})`);
      continue;
    }
    const m = targetMandateOk(snap.pot, b.state, snap);
    if (!m.ok) {
      skipped.push(`${v.id} (MANDATE)`);
      continue;
    }
    runnable.push({ v, start: b.state, costUsd: b.costUsd });
  }

  const evaluated: Evaluated[] = [];
  let holdRow: PolicySimRow | undefined;
  let holdRisk: RiskCheck | undefined;
  const nBatches = Math.max(1, Math.ceil(runnable.length / ENGINE_BATCH_SIZE));
  for (let bi = 0; bi < nBatches; bi++) {
    const chunk = runnable.slice(bi * ENGINE_BATCH_SIZE, (bi + 1) * ENGINE_BATCH_SIZE);
    const seedHex = engineBatchSeed(key, bi);
    const sim = deps.simulate(simSnap, {
      horizonDays: 7,
      variants: chunk.map((c) => ({ id: c.v.id, start: c.start, entryCostUsd: c.costUsd, rules: c.v.rule ? [c.v.rule] : [] })),
      paths: ENGINE_PATHS,
      seedHex,
      holdRules,
    });
    const hold = sim.rows.find((r) => r.id === 'HOLD') ?? sim.rows[0];
    if (bi === 0 && hold) {
      holdRow = hold;
      holdRisk = deps.checkRisk(hold, stressLossesOf(sim, hold.id), snap.risk, nav);
    }
    for (const c of chunk) {
      let row = sim.rows.find((r) => r.id === c.v.id);
      if (!row) continue;
      let risk = deps.checkRisk(row, stressLossesOf(sim, c.v.id), snap.risk, nav);
      let rerun = false;
      if (risk.codes.includes('MC_NOISE')) {
        const sim2 = deps.simulate(simSnap, { horizonDays: 7, variants: [{ id: c.v.id, start: c.start, entryCostUsd: c.costUsd, rules: c.v.rule ? [c.v.rule] : [] }], paths: ENGINE_RERUN_PATHS, seedHex, holdRules });
        const row2 = sim2.rows.find((r) => r.id === c.v.id);
        if (row2) {
          row = row2;
          risk = deps.checkRisk(row2, stressLossesOf(sim2, c.v.id), snap.risk, nav);
          rerun = true;
        }
      }
      evaluated.push({ v: c.v, costUsd: c.costUsd, row, risk, batch: bi, rerun });
    }
  }
  if (!holdRow) throw new Error('chooseEnginePolicy: the simulator returned no HOLD row');
  const hold = holdRow;
  const passes = (e: Evaluated) => e.risk.pass && !e.risk.codes.includes('MC_NOISE');

  const menu: EnginePolicyChoice['menu'] = [
    { id: 'HOLD', meanPctNav: hold.excessPctNav.mean, p05PctNav: hold.excessPctNav.p05, worstWeekPctNav: holdRisk?.worstWeekPctNav ?? -hold.excessPctNav.cvar5, costUsd: 0, pass: true },
    ...evaluated.map((e) => ({ id: e.v.id, meanPctNav: e.row.excessPctNav.mean, p05PctNav: e.row.excessPctNav.p05, worstWeekPctNav: e.risk.worstWeekPctNav, costUsd: e.costUsd, pass: passes(e) })),
  ];

  let best: Evaluated | undefined;
  for (const e of evaluated) {
    if (!passes(e)) continue;
    if (!best || e.row.excessPctNav.mean > best.row.excessPctNav.mean) best = e;
  }
  const skippedNote = skipped.length > 0 ? `; skipped ${skipped.join(', ')}` : '';
  const holdChoice = (reason: string): EnginePolicyChoice => ({
    id: 'HOLD',
    decision: 'HOLD',
    target: null,
    rule: null,
    meanPctNav: hold.excessPctNav.mean,
    worstWeekPctNav: holdRisk?.worstWeekPctNav ?? -hold.excessPctNav.cvar5,
    menu,
    reason: reason + skippedNote,
  });
  if (!best) return holdChoice(`no variant passes the risk budget (${evaluated.length} evaluated)`);
  const edge = edgeVsHold(best.row, hold);
  const buffer = Math.max(ENGINE_BUFFER_FLOOR_USD, ENGINE_SE_MULT * edge.se);
  if (!(edge.diffUsd > buffer)) return holdChoice(`best passing ${best.v.id}: edge vs HOLD $${edge.diffUsd.toFixed(2)} ≤ buffer $${buffer.toFixed(2)}`);
  return {
    id: best.v.id,
    decision: 'PROPOSE',
    target: best.v.target,
    rule: best.v.rule,
    meanPctNav: best.row.excessPctNav.mean,
    worstWeekPctNav: best.risk.worstWeekPctNav,
    menu,
    reason: `${best.v.id}: max 7-day mean among ${evaluated.filter(passes).length} passing variants; edge vs HOLD $${edge.diffUsd.toFixed(2)} > buffer $${buffer.toFixed(2)}${best.rerun ? ' (re-run at 4,000 paths)' : ''}${skippedNote}`,
  };
}
