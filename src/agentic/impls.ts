/**
 * The REAL tool implementations of an agent session (src/agentic/tools/types.ts `ToolImpls`), wired to the earn-1.1.0
 * policy engine (src/earn/policy), the analysis module (src/agentic/analysis) and the memory reader frozen at the
 * session head. Everything here is a pure function of (snapshot, input, seed) — no clock, no DB writes; the tool layer
 * anonymizes, rounds and caps the outputs.
 *
 *   evaluate_target  engine.evaluateTarget (buildTarget → mandate → simulatePolicy 7 d → CheckRisk; the validator's
 *                    numbers with the call's seed) → { pass, failCodes, mean/p05/cvar5 % NAV, worst week vs limit,
 *                    stress vs limit, vs HOLD, components, costs, mandate shares }
 *   simulate_policy  each variant built with buildTarget (costs paid) + its rule, engine.simulate on CRN with the call
 *                    seed (2,000 paths), rows vs HOLD + stress + the weekly risk verdict (7-day horizon only)
 *   backtest_rule    backtestRules (last 7/14/30 days of the snapshot history replayed from today's prices): per rule
 *                    the leg with the rule and the same leg static, vs HOLD
 *   quick_check / vol_forecasts / capacity / inspect_pool   the analysis functions (AnalysisArgError → ARG_RANGE)
 *   validateProposal engine.validateProposal with validationContextOf(the session's evaluations and outputs, turnover
 *                    today, autonomy cap, policy)
 */
import { AnalysisArgError } from './analysis/format.ts';
import { capacity } from './analysis/capacity.ts';
import { inspectPool } from './analysis/inspect-pool.ts';
import { quickCheck } from './analysis/quick-check.ts';
import { volForecasts } from './analysis/vol-forecasts.ts';
import { MAX_LEG_FRAC_NAV, WIDTHS_PCT, type MemoryReader, type PolicySimRow, type PolicySimVariant, type SessionSnapshot, type TargetLeg, type ToolErrorCode, type WidthPct } from './contract.ts';
import type { ImplResult, ToolImpls } from './tools/types.ts';
import { backtestRules } from '../earn/policy/backtest.ts';
import { holdRulesOf, stressLossesOf } from '../earn/policy/engine-policy.ts';
import { validationContextOf, type EarnPolicyEngine } from '../earn/policy/index.ts';
import type { PoolKey, PortfolioMarket, PortfolioState } from '../earn/contract.ts';
import { navUsd, positionAmounts, valueUsd } from '../earn/portfolio.ts';
import type { PolicyConfig } from '../policy/config.ts';

export const TOOL_SIM_PATHS = 2000;

export interface ImplsOptions {
  engine: EarnPolicyEngine;
  memory: MemoryReader;
  /** USD notional executed today (UTC day of the snapshot) — for the validator's daily-turnover check. */
  turnoverTodayUsd: number;
  /** Autonomy cap (default: policy.perActionMaxUsd or 600). */
  autonomyCapUsd?: number;
  policy?: PolicyConfig;
  contractIds?: readonly string[];
}

const r4 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : x);

function fail(err: ToolErrorCode, hint: string): ImplResult {
  return { ok: false, err, hint };
}

function guarded(f: () => unknown): ImplResult {
  try {
    return { ok: true, data: f() };
  } catch (e) {
    if (e instanceof AnalysisArgError) return fail('ARG_RANGE', e.hint);
    throw e;
  }
}

function nearestWidth(w: number): WidthPct {
  let best: WidthPct = WIDTHS_PCT[0];
  for (const x of WIDTHS_PCT) if (Math.abs(x - w) < Math.abs(best - w)) best = x;
  return best;
}

/**
 * The pot's live positions as target legs (V2: nearest WIDTHS_PCT half-width of the band, V1: null; fracNav = value /
 * NAV clamped to (0, MAX_LEG_FRAC_NAV]). Used with buildTarget `keep` so these legs stay untouched.
 */
export function currentLegs(pot: PortfolioState, market: PortfolioMarket): TargetLeg[] {
  const S = market.base.S;
  const R = market.R;
  const nav = navUsd(pot, S, R);
  const out: TargetLeg[] = [];
  for (const p of pot.positions) {
    if (!(p.L > 0)) continue;
    const v = valueUsd(positionAmounts(p, S, R), S, R);
    const fracNav = Math.min(MAX_LEG_FRAC_NAV, Math.max(1e-6, nav > 0 ? v / nav : 1e-6));
    out.push({ pool: p.pool, widthPct: p.kind === 'V2' ? nearestWidth((100 * (p.Pb - p.Pa)) / (p.Pb + p.Pa)) : null, fracNav });
  }
  return out;
}

function rowData(row: PolicySimRow): Record<string, unknown> {
  return {
    meanPctNav: r4(row.excessPctNav.mean),
    p05PctNav: r4(row.excessPctNav.p05),
    cvar5PctNav: r4(row.excessPctNav.cvar5),
    meanUsd: r4(row.excessUsd.mean),
    p05Usd: r4(row.excessUsd.p05),
    p95Usd: r4(row.excessUsd.p95),
    day1MeanUsd: r4(row.day1Usd.mean),
    pLoss: r4(row.pLoss),
    recentres: r4(row.recentres),
    exits: r4(row.exits),
    timeInRange: r4(row.timeInRange),
    componentsUsd: { fees: r4(row.componentsUsd.fees), incentives: r4(row.componentsUsd.incentives), staking: r4(row.componentsUsd.staking), costs: r4(row.componentsUsd.costs), priceEffect: r4(row.componentsUsd.priceEffect) },
    vsHold: row.vsHold ? { meanDiffUsd: r4(row.vsHold.meanDiffUsd), meanDiffSeUsd: r4(row.vsHold.meanDiffSe), pBetter: r4(row.vsHold.pBetter) } : null,
  };
}

function simSnapOf(snap: SessionSnapshot): Pick<SessionSnapshot, 'pot' | 'market' | 'history' | 'incentives' | 't'> {
  return { pot: snap.pot, market: snap.market, history: snap.history, incentives: snap.incentives, t: snap.t };
}

export function createToolImpls(o: ImplsOptions): ToolImpls {
  const { engine } = o;
  const autonomyCapUsd = o.autonomyCapUsd ?? o.policy?.perActionMaxUsd ?? 600;
  return {
    evaluateTarget(snap, target, rule, seedHex) {
      const ev = engine.evaluateTarget(snap, target, rule, seedHex);
      if (!ev.build.ok) return fail('NOT_REALIZABLE', `${ev.build.code}: ${ev.build.reason}`.slice(0, 200));
      const mandate = ev.mandate ? { usdShare: r4(ev.mandate.usdShare), sauceShare: r4(ev.mandate.sauceShare), worstSauceShare: r4(ev.mandate.worstSauceShare), ok: ev.mandate.ok } : null;
      const data: Record<string, unknown> = { pass: ev.failCodes.length === 0, failCodes: ev.failCodes, costUsd: r4(ev.build.costUsd), mandate };
      if (ev.mandateReasons?.length) data.mandateReasons = ev.mandateReasons.slice(0, 3);
      const row = ev.sim?.rows.find((r) => r.id === 'TARGET');
      if (row && ev.risk && ev.sim) {
        Object.assign(data, rowData(row), {
          worstWeekPctNav: r4(ev.risk.worstWeekPctNav),
          worstWeekSePctNav: r4(ev.risk.worstWeekSePctNav),
          limitWorstWeekPctNav: ev.risk.limitWorstWeek,
          stressPctNav: r4(ev.risk.stressPctNav),
          limitStressPctNav: ev.risk.limitStress,
          paths: ev.sim.paths,
          rerun: ev.rerun === true,
        });
      }
      return { ok: true, data };
    },

    simulatePolicy(snap, req, seedHex) {
      const variants: PolicySimVariant[] = [];
      for (const v of req.variants) {
        const b = engine.buildTarget(snap.pot, v.target, snap.market, { hbarUsd: snap.market.base.S });
        if (!b.ok) return fail('NOT_REALIZABLE', `${v.id}: ${b.code}: ${b.reason}`.slice(0, 200));
        variants.push({ id: v.id, start: b.state, entryCostUsd: b.costUsd, rules: v.rule ? [v.rule] : [] });
      }
      const sim = engine.simulate(simSnapOf(snap), { horizonDays: req.horizonDays, variants, paths: TOOL_SIM_PATHS, seedHex, holdRules: holdRulesOf(snap), ...(req.scenario ? { scenario: req.scenario } : {}) });
      const nav = navUsd(snap.pot, snap.market.base.S, snap.market.R);
      const rows = sim.rows.map((row) => {
        const d: Record<string, unknown> = { id: row.id, ...rowData(row) };
        if (req.horizonDays === 7) {
          const risk = engine.checkRisk(row, stressLossesOf(sim, row.id), snap.risk, nav);
          d.riskPass = risk.pass && !risk.codes.includes('MC_NOISE');
          d.worstWeekPctNav = r4(risk.worstWeekPctNav);
        }
        return d;
      });
      return {
        ok: true,
        data: {
          horizonDays: sim.horizonDays,
          paths: sim.paths,
          rows,
          stress: sim.stress.map((s) => ({ id: s.id, pctNav: Object.fromEntries(Object.entries(s.byVariant).map(([k, v]) => [k, r4(v.pctNav)])) })),
          pathModel: { sigmaS24h: r4(sim.pathModel.sigmaS24h), sigmaR24h: r4(sim.pathModel.sigmaR24h), historyDays: sim.pathModel.historyDays, jump: sim.pathModel.historyContainsJump },
          notes: sim.notes.slice(0, 4),
        },
      };
    },

    quickCheck: (snap, req) => guarded(() => quickCheck(snap, req)),
    volForecasts: (snap, req) => guarded(() => volForecasts(snap, req)),
    capacity: (snap, req) => guarded(() => capacity(snap, req)),
    inspectPool: (snap, req) => guarded(() => inspectPool(snap, req)),

    backtestRule(snap, req) {
      const legs = currentLegs(snap.pot, snap.market);
      const variants: PolicySimVariant[] = [];
      for (const r of req.rules) {
        const others = legs.filter((l) => l.pool !== r.rule.pool);
        const spec = { legs: [...others, { pool: r.rule.pool as PoolKey, widthPct: r.rule.widthPct, fracNav: r.fracNav }] };
        if (spec.legs.length > 3) return fail('NOT_REALIZABLE', `${r.id}: the pot already holds 3 other legs`);
        const b = engine.buildTarget(snap.pot, spec, snap.market, { hbarUsd: snap.market.base.S, keep: others.map((l) => l.pool) });
        if (!b.ok) return fail('NOT_REALIZABLE', `${r.id}: ${b.code}: ${b.reason}`.slice(0, 200));
        variants.push({ id: r.id, start: b.state, entryCostUsd: b.costUsd, rules: [r.rule] });
        variants.push({ id: `${r.id}_STATIC`, start: b.state, entryCostUsd: b.costUsd, rules: [] });
      }
      const bt = backtestRules({ snap: simSnapOf(snap), variants, days: req.days });
      return {
        ok: true,
        data: {
          days: r4(bt.days),
          rows: bt.rows.map((row) => ({ id: row.id, excessUsd: r4(row.excessUsd.mean), excessPctNav: r4(row.excessPctNav.mean), vsHoldUsd: row.vsHold ? r4(row.vsHold.meanDiffUsd) : null, recentres: r4(row.recentres), exits: r4(row.exits), timeInRange: r4(row.timeInRange), componentsUsd: { fees: r4(row.componentsUsd.fees), incentives: r4(row.componentsUsd.incentives), costs: r4(row.componentsUsd.costs) } })),
          caveats: bt.notes.slice(-3),
        },
      };
    },

    memory: o.memory,

    validateProposal(input) {
      const opts: Parameters<typeof validationContextOf>[1] = { turnoverTodayUsd: o.turnoverTodayUsd, autonomyCapUsd };
      if (o.policy) opts.policy = o.policy;
      if (o.contractIds) opts.contractIds = o.contractIds;
      return engine.validateProposal(input.snap, input.decision, validationContextOf(input, opts));
    },
  };
}
