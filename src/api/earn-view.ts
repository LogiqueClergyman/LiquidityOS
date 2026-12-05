/**
 * EARNING MODE views for the dashboard API (src/api/app.ts). Read-only projections of what the loop persisted for an
 * earning run (research/12): the pot per pool, idle per asset, attribution (fees, incentives, staking, costs), the
 * owner mandate shares vs limits, the incentive epoch, the last decision-step adjustments and the candidate table
 * with its expected components. Everything is MAINNET SHADOW (PAPER): paper results, never "profit".
 */
import { POOL_FAMILY, type Asset, type PoolKey, type PortfolioState } from '../earn/contract.ts';
import { assetUsd, positionAmounts, priceOf, valueUsd } from '../earn/portfolio.ts';
import type { DB } from '../store/db.ts';

type Row = Record<string, unknown>;

const isObj = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Row => (isObj(v) ? v : {});
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
function parseJson(v: unknown): unknown {
  if (typeof v !== 'string' || v === '') return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export const EARN_LABEL = 'EARNING MODE';

export const POOL_NAMES: Readonly<Record<PoolKey, string>> = Object.freeze({
  'v2:9': 'SaucerSwap V2 USDC/HBAR 0.15% (pool 9)',
  'v1:160': 'SaucerSwap V1 USDC/HBAR (pair 160, farm)',
  'v2:2': 'SaucerSwap V2 SAUCE/HBAR 0.30% (pool 2, LARI)',
  'v1:156': 'SaucerSwap V1 SAUCE/HBAR (pair 156, farm)',
});

const ASSETS: readonly Asset[] = ['USDC', 'HBAR', 'SAUCE'];

/** True when a run's params_json records earning mode on. */
export function paramsEarning(params: unknown): boolean {
  return obj(obj(params).earning).enabled === true;
}

export function agentModeOf(params: unknown): 'base' | 'earning' {
  return paramsEarning(params) ? 'earning' : 'base';
}

function isPot(v: unknown): v is PortfolioState {
  const o = obj(v);
  return isObj(o.idle) && Array.isArray(o.positions) && isObj(o.accrued);
}

function amountsView(a: unknown, S: number, R: number) {
  const o = obj(a);
  const out: Record<Asset, number> = { USDC: num(o.USDC) ?? 0, HBAR: num(o.HBAR) ?? 0, SAUCE: num(o.SAUCE) ?? 0 };
  return { ...out, valueUsd: valueUsd(out, S, R) };
}

/** The pot per pool at (S, R): positions with value, band and in-range status; idle and accrued per asset. */
export function potView(pot: PortfolioState, S: number, R: number, markPositions: unknown = null) {
  const marks = obj(markPositions);
  const pools = pot.positions
    .filter((p) => p.L > 0)
    .map((p) => {
      const P = priceOf(p.pool, S, R);
      const amounts = positionAmounts(p, S, R);
      const m = obj(marks[p.pool]);
      const inRange = typeof m.inRange === 'boolean' ? m.inRange : p.kind === 'V1' ? true : P >= p.Pa && P < p.Pb;
      return {
        pool: p.pool,
        name: POOL_NAMES[p.pool],
        family: POOL_FAMILY[p.pool],
        kind: p.kind,
        valueUsd: valueUsd(amounts, S, R),
        inRange,
        price: P,
        priceUnit: POOL_FAMILY[p.pool] === 'HU' ? 'USD per HBAR' : 'HBAR per SAUCE',
        band: p.kind === 'V2' ? { low: p.Pa, high: p.Pb, halfWidthPct: (p.Pb - p.Pa) / (p.Pb + p.Pa), distToLowerPct: (P - p.Pa) / P, distToUpperPct: (p.Pb - P) / P } : null,
        staked: p.kind === 'V1' ? p.staked : null,
        amounts: { ...amounts, valueUsd: valueUsd(amounts, S, R) },
      };
    });
  const idle = amountsView(pot.idle, S, R);
  const accrued = amountsView(pot.accrued, S, R);
  return {
    pools,
    idle: { ...idle, hbarStaked: pot.stakeIdleHbar },
    accrued,
    navUsd: pools.reduce((a, p) => a + p.valueUsd, 0) + idle.valueUsd + accrued.valueUsd,
    prices: { S, R, sauceUsd: assetUsd('SAUCE', S, R) },
  };
}

export interface EarnCandidateRow {
  id: string;
  hu: string | null;
  sh: string | null;
  description: string | null;
  deployFraction: number | null;
  feasible: boolean | null;
  infeasibleReason: string | null;
  score: number | null;
  dHoldUsd: number | null;
  meanRelPnlUsd: number | null;
  cvar5RelPnlUsd: number | null;
  p05: number | null;
  p50: number | null;
  p95: number | null;
  pExit: number | null;
  switchCostUsd: number | null;
  components: { feesUsd: number | null; incentivesUsd: number | null; stakingUsd: number | null; priceEffectUsd: number | null };
  mandate: { usdShare: number | null; sauceShare: number | null; ok: boolean | null };
  pools: Record<string, { timeInRange: number | null; pExit: number | null; shareOfActiveL: number | null }>;
  isBest: boolean;
  isHold: boolean;
  isChosen: boolean;
  clearsBuffer: boolean | null;
}

/** Earning candidate table (engine order) with the expected components over the horizon. */
export function earnCandidateRows(evRaw: unknown, chosen: string | null): EarnCandidateRow[] {
  const ev = obj(evRaw);
  const holdId = str(ev.holdId);
  const bestId = str(ev.bestId);
  const buffer = num(ev.bufferUsd);
  const cands = Array.isArray(ev.candidates) ? ev.candidates.filter(isObj) : [];
  const scores = new Map<string, Row>();
  for (const s of Array.isArray(ev.scores) ? ev.scores.filter(isObj) : []) {
    const id = str(s.candidateId);
    if (id) scores.set(id, s);
  }
  const holdScore = holdId ? num(scores.get(holdId)?.score) : null;
  return cands.map((c) => {
    const id = str(c.id) ?? '?';
    const s = scores.get(id) ?? {};
    const score = num(s.score);
    const dHold = score !== null && holdScore !== null ? score - holdScore : null;
    const comp = obj(s.components);
    const md = obj(s.mandate);
    const pools: EarnCandidateRow['pools'] = {};
    for (const [k, v] of Object.entries(obj(s.pools))) {
      const o = obj(v);
      pools[k] = { timeInRange: num(o.timeInRange), pExit: num(o.pExit), shareOfActiveL: num(o.shareOfActiveL) };
    }
    return {
      id,
      hu: str(obj(c.hu).id),
      sh: str(obj(c.sh).id),
      description: str(c.description),
      deployFraction: num(c.deployFraction),
      feasible: typeof s.feasible === 'boolean' ? s.feasible : null,
      infeasibleReason: str(s.infeasibleReason),
      score,
      dHoldUsd: dHold,
      meanRelPnlUsd: num(s.meanRelPnlUsd),
      cvar5RelPnlUsd: num(s.cvar5RelPnlUsd),
      p05: num(s.p05),
      p50: num(s.p50),
      p95: num(s.p95),
      pExit: num(s.pExit),
      switchCostUsd: num(s.switchCostUsd),
      components: { feesUsd: num(comp.feesUsd), incentivesUsd: num(comp.incentivesUsd), stakingUsd: num(comp.stakingUsd), priceEffectUsd: num(comp.priceEffectUsd) },
      mandate: { usdShare: num(md.usdShare), sauceShare: num(md.sauceShare), ok: typeof md.ok === 'boolean' ? md.ok : null },
      pools,
      isBest: id === bestId,
      isHold: id === holdId,
      isChosen: chosen !== null && id === chosen,
      clearsBuffer: dHold !== null && buffer !== null && id !== holdId ? dHold > buffer : null,
    };
  });
}

/** Epoch context of a stored earning snapshot (full: market.context; compact: summary). */
function epochOf(snapshot: unknown): { epoch: number | null; nextEpochStartTs: number | null; p2LariHistory: unknown[] } {
  const s = obj(snapshot);
  const ctx = obj(obj(s.market).context);
  const sum = obj(s.summary);
  return {
    epoch: num(ctx.lariEpoch) ?? num(sum.lariEpoch),
    nextEpochStartTs: num(ctx.nextEpochStartTs) ?? num(sum.nextEpochStartTs),
    p2LariHistory: Array.isArray(ctx.p2LariHistory) ? ctx.p2LariHistory.slice(0, 8) : [],
  };
}

/** The `earning` block of /api/state for an earning run (null when the run has no earning mark yet). */
export function earnStateView(db: DB, runId: string, params: unknown, nowMs: number) {
  const mark = db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(runId) as Row | undefined;
  const latest = db.prepare('SELECT id, seq, ts, s, chosen, action, snapshot_json, evaluation_json, decision_json FROM cycles WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(runId) as Row | undefined;
  const p = obj(params);
  const earningParams = obj(p.earning);
  const mandateCfg = obj(earningParams.mandate);
  const state = obj(parseJson(mark?.state_json));
  const m = obj(state.mark);
  const S = num(mark?.s);
  const R = num(m.R) ?? num(obj(parseJson(latest?.evaluation_json)).R);
  const pot = isPot(state.book) ? (state.book as PortfolioState) : null;
  const pv = pot && S !== null && R !== null ? potView(pot, S, R, m.positions) : null;
  const md = obj(m.mandate);
  const usdTarget = num(mandateCfg.usdTarget);
  const usdBand = num(mandateCfg.usdBand);

  const ep = epochOf(parseJson(latest?.snapshot_json));
  const decision = obj(parseJson(latest?.decision_json));
  const trig = obj(decision.trigger);
  const cycleTs = num(latest?.ts);
  const adjRow = db
    .prepare(
      `SELECT id, seq, ts, decision_json FROM cycles WHERE run_id = ? AND json_valid(decision_json)
         AND json_extract(decision_json, '$.mode') = 'earning' AND json_extract(decision_json, '$.adjustments') IS NOT NULL
         AND json_extract(decision_json, '$.adjustments') <> '{}'
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(runId) as Row | undefined;
  const adjDecision = obj(parseJson(adjRow?.decision_json));
  const adjEval = obj(adjDecision.adjustedEvaluation);

  return {
    label: 'MAINNET SHADOW (PAPER)',
    mode: 'earning' as const,
    engineVersion: str(p.engineVersion),
    note: 'Paper pot valued on the real mainnet path (MAINNET SHADOW, PAPER). Figures are paper results, not profit.',
    asOf: num(mark?.ts),
    prices: pv?.prices ?? (S !== null ? { S, R, sauceUsd: R !== null ? R * S : null } : null),
    navUsd: num(mark?.nav_usd),
    holdNavUsd: num(mark?.hold_nav_usd),
    unmanagedNavUsd: num(mark?.unmanaged_nav_usd),
    vsHoldUsd: num(mark?.nav_usd) !== null && num(mark?.hold_nav_usd) !== null ? (mark!.nav_usd as number) - (mark!.hold_nav_usd as number) : null,
    vsUnmanagedUsd: num(mark?.nav_usd) !== null && num(mark?.unmanaged_nav_usd) !== null ? (mark!.nav_usd as number) - (mark!.unmanaged_nav_usd as number) : null,
    pools: pv?.pools ?? [],
    idle: pv?.idle ?? null,
    accrued: pv?.accrued ?? null,
    attribution: {
      feesUsd: num(m.feesUsd) ?? num(mark?.fees_usd),
      incentivesUsd: num(m.incentivesUsd),
      stakingUsd: num(m.stakingUsd),
      costsUsd: num(m.costsUsd) ?? num(mark?.costs_usd),
      unmanagedFeesUsd: num(m.unmanagedFeesUsd),
      switches: num(m.switches),
    },
    mandate: {
      usdShare: num(md.usdShare),
      sauceShare: num(md.sauceShare),
      ok: typeof md.ok === 'boolean' ? md.ok : null,
      reasons: Array.isArray(md.reasons) ? md.reasons.map(String).slice(0, 5) : [],
      usdTarget,
      usdBand,
      usdLow: usdTarget !== null && usdBand !== null ? usdTarget - usdBand : null,
      usdHigh: usdTarget !== null && usdBand !== null ? usdTarget + usdBand : null,
      sauceCap: num(mandateCfg.sauceCap),
    },
    incentives: {
      epoch: ep.epoch ?? num(trig.incentiveEpoch),
      nextEpochStartTs: ep.nextEpochStartTs,
      secondsToNextEpoch: ep.nextEpochStartTs !== null ? Math.max(0, ep.nextEpochStartTs - Math.floor(nowMs / 1000)) : null,
      secondsToNextEpochAtCycle: ep.nextEpochStartTs !== null && cycleTs !== null ? Math.max(0, ep.nextEpochStartTs - cycleTs) : null,
      p2LariHistory: ep.p2LariHistory,
    },
    callPolicy: isObj(p.callPolicy) ? p.callPolicy : null,
    lastCall: latest ? { cycleId: str(latest.id), seq: num(latest.seq), source: str(decision.source), triggered: trig.triggered === true, reasons: Array.isArray(trig.reasons) ? trig.reasons.map(String) : [] } : null,
    lastAdjustments: adjRow
      ? {
          cycleId: str(adjRow.id),
          seq: num(adjRow.seq),
          ts: num(adjRow.ts),
          adjustments: obj(adjDecision.adjustments),
          reason: str(adjDecision.adjustmentReason),
          decision: str(obj(adjDecision.output).action),
          candidateId: str(obj(adjDecision.output).candidateId),
          adjustedBestId: str(adjEval.bestId),
          adjustedRecommendation: str(adjEval.recommendation),
        }
      : null,
    candidates: latest ? earnCandidateRows(parseJson(latest.evaluation_json), str(latest.chosen)) : [],
    assets: ASSETS,
  };
}

/** Drill-down extras of an earning cycle: components table, adjustments, the adjusted evaluation's verdict. */
export function earnCycleView(evaluationRaw: unknown, decisionRaw: unknown, chosen: string | null) {
  const d = obj(decisionRaw);
  const adj = isObj(d.adjustedEvaluation) ? d.adjustedEvaluation : null;
  return {
    mode: 'earning' as const,
    candidates: earnCandidateRows(evaluationRaw, chosen),
    trigger: isObj(d.trigger) ? d.trigger : null,
    adjustments: obj(d.adjustments),
    adjustmentReason: str(d.adjustmentReason),
    decisionBasis: adj ? 'adjusted' : 'original',
    adjusted: adj ? { bestId: str(adj.bestId), recommendation: str(adj.recommendation), bufferUsd: num(adj.bufferUsd), candidates: earnCandidateRows(adj, chosen) } : null,
  };
}
