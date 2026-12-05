/**
 * EARNING MODE pieces of the shared agent loop (research/12; the loop itself is src/core/loop.ts). Pure helpers,
 * no I/O, no clock: the snapshot / compact snapshot of an earning cycle, the decision context handed to
 * `decideEarn`, the records written when the decision step does not run, the mark extras stored with the
 * PortfolioLedgerState, and the grading fallbacks.
 *
 * Persisted JSON shapes of an earning run (same tables and columns as the base run):
 *   runs.params_json       base keys + { earning: { enabled: true, params, mandate, costs }, callPolicy }
 *   cycles.snapshot_json   EarnFullSnapshot { engineVersion: 'earn-1.0.0', t, pot, market, params, costs, hbarUsd }
 *                          or EarnCompactSnapshot (replay): the market replaced by { ref, marketHash, summary };
 *                          snapshot_hash is ALWAYS hashObject(EarnFullSnapshot).
 *   cycles.evaluation_json the EarnEvaluation the prompt was built from (original, no adjustments).
 *   cycles.decision_json   EarnLoopDecisionRecord (+ receipt): mode 'earning', trigger { triggered, reasons
 *                          (call-policy reasons), incentiveEpoch }, adjustments, adjustedEvaluation(+Hash), …
 *   cycles.policy_json / rail_json  as the base loop (rail.mode 'mirror'; rail.rail.kind 'portfolio' live).
 *   book_marks.state_json  the full PortfolioLedgerState + `mark` (EarnMarkExtras: R, incentives, staking,
 *                          mandate shares, per-pool positions) — parsePortfolioLedgerState ignores `mark`.
 *   grades.json            EarnGradeJson = EarnDecisionGrade + horizonSec + path summary.
 */
import type { RecentDecision } from '../agent/prompt.ts';
import type { EarnDecisionContext, EarnPositionContext } from '../agent/prompt-earn.ts';
import { emptyUsage } from '../agent/llm/types.ts';
import { HOLD_ID } from '../earn/candidates.ts';
import {
  EARN_ENGINE_VERSION,
  type EarnAdjustments,
  type EarnCostModel,
  type EarnEvaluation,
  type EarnParams,
  type Mandate,
  type MandateCheck,
  type PoolKey,
  type PortfolioDataSource,
  type PortfolioMarket,
  type PortfolioState,
  type V1PoolKey,
} from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../earn/costs.ts';
import type { EarnDecisionGrade } from '../earn/grade.ts';
import type { PortfolioLedgerMark, PortfolioLedgerState } from '../earn/ledger.ts';
import { huBookOf, navUsd, positionAmounts, priceOf, valueUsd } from '../earn/portfolio.ts';
import type { AccrueOptions } from '../earn/valuation.ts';
import { policyLimits, type PolicyConfig } from '../policy/config.ts';
import { policyFlagsRecord, type PreDecisionResult } from '../policy/gate.ts';
import type { DecisionOutput } from '../types.ts';
import { bookShapeId, type LoopDecisionRecord, type TriggerResult } from './context.ts';
import type { AgentEarningOptions } from './loop-agent.ts';

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

/**
 * LoopOptions.earning: run the EARNING path for the whole run. With `decider` set ('engine' | 'agent') the run is an
 * AGENT-MODE run (earn-1.1.0, src/core/loop-agent.ts; the agent fields are `AgentEarningOptions`); without it the
 * earn-1.0.0 path below, unchanged.
 */
export interface EarningOptions extends AgentEarningOptions {
  params: EarnParams;
  costs?: EarnCostModel;
  source: PortfolioDataSource;
  /** Owner mandate (default params.mandate). Overrides params.mandate when given. */
  mandate?: Mandate;
  /**
   * At the first cycle, seed the pot's V2 pool states (LARI in force at t) from the realized data of [t − this, t),
   * exactly as the replay baselines do (seedV2State), so LARI accrual starts identically. Default 86400; 0 = off.
   */
  seedV2StateSec?: number;
}

export interface ResolvedEarning {
  /** params with `mandate` = the resolved mandate (what the engine and the snapshot use). */
  params: EarnParams;
  costs: EarnCostModel;
  source: PortfolioDataSource;
  mandate: Mandate;
  seedV2StateSec: number;
}

export const DEFAULT_SEED_V2_STATE_SEC = 86_400;

export function resolveEarning(e: EarningOptions): ResolvedEarning {
  const mandate: Mandate = { ...(e.mandate ?? e.params.mandate) };
  return { params: { ...e.params, mandate }, costs: e.costs ?? DEFAULT_EARN_COSTS, source: e.source, mandate, seedV2StateSec: e.seedV2StateSec ?? DEFAULT_SEED_V2_STATE_SEC };
}

// ---------------------------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------------------------

/** What an earning snapshot_hash commits to. */
export interface EarnFullSnapshot {
  engineVersion: typeof EARN_ENGINE_VERSION;
  t: number;
  pot: PortfolioState;
  market: PortfolioMarket;
  params: EarnParams;
  costs: EarnCostModel;
  hbarUsd: number;
}

export interface EarnMarketSummary {
  S: number;
  R: number;
  oracleS?: number;
  feeCalibration?: number;
  nReturns5m: number;
  nRReturns5m: number;
  nRHourly: number;
  volume24hUsd: Record<PoolKey, number>;
  p2: { feeRate: number; lpShare: number; profile: { kind: 'step'; n: number } | { kind: 'constant'; constantLraw: number }; incentives: number };
  v156: { poolLraw: number; lpSupplyRaw: number; stakedLpRaw: number; incentives: number };
  v160: { poolLraw: number; lpSupplyRaw: number; stakedLpRaw: number; incentives: number };
  p9Incentives: number;
  stakingAprHbar: number;
  lariEpoch?: number;
  nextEpochStartTs?: number;
}

/** snapshot_json of a replay earning cycle (storeFullSnapshot off): the market is rebuilt from history by verify. */
export interface EarnCompactSnapshot {
  ref: 'historical' | 'live-summary';
  engineVersion: typeof EARN_ENGINE_VERSION;
  t: number;
  pot: PortfolioState;
  params: EarnParams;
  costs: EarnCostModel;
  hbarUsd: number;
  /** hashObject(market). */
  marketHash: string;
  summary: EarnMarketSummary;
}

/** Sum of the last 288 finite 5-minute values (≈ 24 h). */
export function last24h(v: readonly number[]): number {
  let s = 0;
  for (let i = Math.max(0, v.length - 288); i < v.length; i++) {
    const x = v[i] as number;
    if (Number.isFinite(x)) s += x;
  }
  return s;
}

export function earnVolumes24h(m: PortfolioMarket): Record<PoolKey, number> {
  return { 'v2:9': last24h(m.base.volumes5mUsd), 'v1:160': last24h(m.base.v1.volumes5mUsd), 'v2:2': last24h(m.p2.volumes5mUsd), 'v1:156': last24h(m.v156.volumes5mUsd) };
}

export function earnMarketSummary(m: PortfolioMarket): EarnMarketSummary {
  const p = m.p2.liquidityProfile;
  const out: EarnMarketSummary = {
    S: m.base.S,
    R: m.R,
    nReturns5m: m.base.returns5m.length,
    nRReturns5m: m.rReturns5m.length,
    nRHourly: m.rHourlyReturns?.length ?? 0,
    volume24hUsd: earnVolumes24h(m),
    p2: { feeRate: m.p2.feeRate, lpShare: m.p2.lpShare, profile: 'constantLraw' in p ? { kind: 'constant', constantLraw: p.constantLraw } : { kind: 'step', n: p.S.length }, incentives: m.p2.incentives.length },
    v156: { poolLraw: m.v156.poolLraw, lpSupplyRaw: m.v156.lpSupplyRaw, stakedLpRaw: m.v156.stakedLpRaw, incentives: m.v156.incentives.length },
    v160: { poolLraw: m.base.v1.poolLraw, lpSupplyRaw: m.v160.lpSupplyRaw, stakedLpRaw: m.v160.stakedLpRaw, incentives: m.v160.incentives.length },
    p9Incentives: m.p9Incentives.length,
    stakingAprHbar: m.stakingAprHbar,
  };
  if (m.base.oracleS !== undefined) out.oracleS = m.base.oracleS;
  if (m.base.feeCalibration !== undefined) out.feeCalibration = m.base.feeCalibration;
  if (m.context?.lariEpoch !== undefined) out.lariEpoch = m.context.lariEpoch;
  if (m.context?.nextEpochStartTs !== undefined) out.nextEpochStartTs = m.context.nextEpochStartTs;
  return out;
}

export function isEarnSnapshot(x: unknown): boolean {
  return !!x && typeof x === 'object' && (x as { engineVersion?: unknown }).engineVersion === EARN_ENGINE_VERSION;
}

// ---------------------------------------------------------------------------------------------
// Pot description
// ---------------------------------------------------------------------------------------------

const pctId = (f: number): string => String(Math.round(Math.min(1, Math.max(0, f)) * 100));

/**
 * Shape of the current pot in candidate-id terms: `${hu}+${sh}` with hu = the base book shape of the HBAR/USDC part
 * (bookShapeId) and sh = P2_W{w}_F{f} / P2_RO_… / V156_F{f} / SH_SAUCE_IDLE / SH_NONE.
 */
export function potShapeId(pot: PortfolioState, S: number, R: number): string {
  const nav = navUsd(pot, S, R);
  const hu = bookShapeId(huBookOf(pot), S);
  const frac = (v: number) => pctId(nav > 0 ? v / nav : 0);
  const p2 = pot.positions.find((p) => p.pool === 'v2:2' && p.L > 0);
  const v156 = pot.positions.find((p) => p.pool === 'v1:156' && p.L > 0);
  let sh = 'SH_NONE';
  if (p2 && p2.kind === 'V2') {
    const half = (p2.Pb - p2.Pa) / (p2.Pb + p2.Pa);
    const w = String(Number((half * 100).toFixed(1)));
    const f = frac(valueUsd(positionAmounts(p2, S, R), S, R));
    sh = R <= p2.Pa || R >= p2.Pb ? `P2_RO_W${w}_F${f}` : `P2_W${w}_F${f}`;
  } else if (v156) sh = `V156_F${frac(valueUsd(positionAmounts(v156, S, R), S, R))}`;
  else if (pot.idle.SAUCE + pot.accrued.SAUCE > 0) sh = 'SH_SAUCE_IDLE';
  return `${hu}+${sh}`;
}

/** Per position: value, V2 band status (price form Pa ≤ P < Pb), signed distance to the nearest edge, V1 farm stake. */
export function potPositions(pot: PortfolioState, S: number, R: number): EarnPositionContext[] {
  return pot.positions
    .filter((p) => p.L > 0)
    .map((p) => {
      const out: EarnPositionContext = { pool: p.pool, valueUsd: valueUsd(positionAmounts(p, S, R), S, R) };
      if (p.kind === 'V2') {
        const P = priceOf(p.pool, S, R);
        out.inRange = P >= p.Pa && P < p.Pb;
        out.distToRangeEdgePct = P < p.Pa ? -(p.Pa - P) / P : P >= p.Pb ? -(P - p.Pb) / P : Math.min(P - p.Pa, p.Pb - P) / P;
      } else out.staked = p.staked;
      return out;
    });
}

export function potIdleUsd(pot: PortfolioState, S: number, R: number): number {
  return valueUsd({ USDC: pot.idle.USDC + pot.accrued.USDC, HBAR: pot.idle.HBAR + pot.accrued.HBAR, SAUCE: pot.idle.SAUCE + pot.accrued.SAUCE }, S, R);
}

// ---------------------------------------------------------------------------------------------
// Decision context
// ---------------------------------------------------------------------------------------------

export interface EarnContextInput {
  seq: number;
  triggers: readonly string[];
  market: PortfolioMarket;
  pot: PortfolioState;
  pre: PreDecisionResult;
  policy: PolicyConfig;
  evaluation: EarnEvaluation;
  anomalies: readonly string[];
  inRange: boolean | null;
  recent: readonly RecentDecision[];
  anonymize: boolean;
  /** The pot is drifted with the call policy's hysteresis (default: the engine's hard check, currentMandate.ok). */
  mandateDrift?: boolean;
}

/**
 * Engine-side flags of an earning evaluation (confidence, path method, range, mandate) + anomalies. MANDATE_DRIFT
 * follows `mandateDrift` when given (the loop passes the call policy's hysteresis flag), else the hard check.
 */
export function earnEngineFlags(evaluation: EarnEvaluation, inRange: boolean | null, anomalies: readonly string[] = [], mandateDrift?: boolean): string[] {
  const out: string[] = [];
  if (evaluation.confidence === 'low') out.push('LOW_CONFIDENCE');
  if (evaluation.pathMethod === 'gbm') out.push('GBM_PATHS_SHORT_HISTORY');
  if (inRange === false) out.push('OUT_OF_RANGE');
  if (mandateDrift ?? (evaluation.currentMandate && !evaluation.currentMandate.ok)) out.push('MANDATE_DRIFT');
  for (const a of anomalies) if (!out.includes(a)) out.push(a);
  return out;
}

export function buildEarnDecisionContext(i: EarnContextInput): EarnDecisionContext {
  const S = i.market.base.S;
  const R = i.market.R;
  const market: EarnDecisionContext['market'] = { S, R, volume24hUsd: earnVolumes24h(i.market) };
  if (i.market.base.oracleS !== undefined) market.oracleS = i.market.base.oracleS;
  if (Number.isFinite(i.pre.metrics.snapshotAgeSec)) market.dataAgeSec = Math.max(0, i.pre.metrics.snapshotAgeSec);
  const pot: EarnDecisionContext['pot'] = {
    navUsd: navUsd(i.pot, S, R),
    currentCandidateId: potShapeId(i.pot, S, R),
    idleUsd: potIdleUsd(i.pot, S, R),
    stakingIdle: i.pot.stakeIdleHbar,
    positions: potPositions(i.pot, S, R),
  };
  const ctx = i.market.context;
  const incentives: NonNullable<EarnDecisionContext['incentives']> = {};
  if (ctx?.lariEpoch !== undefined) incentives.epoch = ctx.lariEpoch;
  if (ctx?.nextEpochStartTs !== undefined) incentives.nextEpochStartTs = ctx.nextEpochStartTs;
  if (ctx?.p2LariHistory?.length) incentives.p2LariHistory = ctx.p2LariHistory.map((h) => ({ ...h }));
  const q = i.market.p2.incentives[0]?.quality;
  if (q) incentives.quality = q;
  if (ctx?.notes?.length) incentives.notes = ctx.notes.slice(0, 6);
  return {
    cycle: i.seq,
    trigger: i.triggers.join('+') || 'NONE',
    market,
    pot,
    incentives,
    policyFlags: policyFlagsRecord(i.pre),
    policyLimits: policyLimits(i.policy),
    engineFlags: earnEngineFlags(i.evaluation, i.inRange, i.anomalies, i.mandateDrift),
    recentDecisions: [...i.recent],
    anonymize: i.anonymize,
  };
}

// ---------------------------------------------------------------------------------------------
// Decision records
// ---------------------------------------------------------------------------------------------

/** decision_json of an earning cycle (decideEarn's record, or synthesized when the step did not run). */
export interface EarnLoopDecisionRecord extends LoopDecisionRecord {
  mode: 'earning';
  adjustments: EarnAdjustments;
  adjustmentReason: string;
  /** hashObject of the evaluation the prompt was built from (null when the step did not run). */
  evaluationHash: string | null;
  adjustedEvaluationHash: string | null;
  adjustedEvaluation: EarnEvaluation | null;
  candidateAliases?: Record<string, string>;
}

function synthesizedEarn(output: DecisionOutput, source: 'untriggered' | 'no-evaluation', engineBestId: string, engineChoiceId: string, trigger: TriggerResult): EarnLoopDecisionRecord {
  return {
    output,
    source,
    provider: 'none',
    model: 'none',
    promptHash: '',
    outputHash: '',
    usage: emptyUsage(),
    costUsd: 0,
    latencyMs: 0,
    validation: { ok: true, reasons: [], warnings: [] },
    engineBestId,
    engineChoiceId,
    agreedWithEngine: output.candidateId === engineChoiceId,
    rawText: '',
    stopReason: null,
    prompt: { system: '', user: '' },
    calls: [],
    trigger,
    mode: 'earning',
    adjustments: {},
    adjustmentReason: '',
    evaluationHash: null,
    adjustedEvaluationHash: null,
    adjustedEvaluation: null,
  };
}

/** The call policy did not call the decision step: the engine's HOLD stands (no provider call, no cost). */
export function untriggeredEarnDecision(evaluation: EarnEvaluation, trigger: TriggerResult): EarnLoopDecisionRecord {
  const engineChoiceId = evaluation.recommendation === 'SWITCH' ? evaluation.bestId : evaluation.holdId;
  return synthesizedEarn(
    {
      action: 'HOLD',
      candidateId: evaluation.holdId,
      justification:
        'Decision step not called (call policy: no switch, no executable near-tie, positions in range, no anomaly, no mandate drift, no new incentive epoch, heartbeat not due): the engine HOLD stands.',
      riskNotes: [],
      anomalyFlags: [],
      citedFigures: {},
    },
    'untriggered',
    evaluation.bestId,
    engineChoiceId,
    trigger,
  );
}

/** Market inputs unavailable: no engine run, HOLD of the whole pot. */
export function noEvaluationEarnDecision(message: string, trigger: TriggerResult): EarnLoopDecisionRecord {
  return synthesizedEarn(
    {
      action: 'HOLD',
      candidateId: HOLD_ID,
      justification: `Automatic HOLD: market inputs unavailable, the earning engine did not run (${message.slice(0, 200)}).`,
      riskNotes: [],
      anomalyFlags: ['STALE_DATA'],
      citedFigures: {},
    },
    'no-evaluation',
    HOLD_ID,
    HOLD_ID,
    trigger,
  );
}

// ---------------------------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------------------------

/** Stored next to the ledger in book_marks.state_json (`mark`): the earning fields of the mark. */
export interface EarnMarkExtras {
  R: number;
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  unmanagedFeesUsd: number;
  costsUsd: number;
  mandate: MandateCheck;
  positions: PortfolioLedgerMark['positions'];
  switches: number;
}

export function earnMarkExtras(ledger: PortfolioLedgerState, m: PortfolioLedgerMark): EarnMarkExtras {
  return {
    R: m.R,
    feesUsd: m.feesUsd,
    incentivesUsd: m.incentivesUsd,
    stakingUsd: m.stakingUsd,
    unmanagedFeesUsd: m.unmanagedFeesUsd,
    costsUsd: m.costsUsd,
    mandate: m.mandate,
    positions: m.positions,
    switches: ledger.switches,
  };
}

/** book_marks.state_json of an earning mark: the full PortfolioLedgerState plus `mark`. */
export function earnMarkStateJson(ledger: PortfolioLedgerState, m: PortfolioLedgerMark): string {
  return JSON.stringify({ ...ledger, mark: earnMarkExtras(ledger, m) });
}

/** In-range flag of a pot for book_marks.in_range: null without a V2 position; else every V2 band active (fee rule). */
export function markInRange(m: PortfolioLedgerMark, pot: PortfolioState): boolean | null {
  const v2 = pot.positions.filter((p) => p.kind === 'V2' && p.L > 0);
  if (v2.length === 0) return null;
  return v2.every((p) => m.positions[p.pool]?.inRange === true);
}

// ---------------------------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------------------------

/** Valuation fallbacks (V2 state at t0, V1 pool data) remembered by the ledger at the decision time. */
export function accrueOptionsFromLedger(l: Pick<PortfolioLedgerState, 'v1' | 'v2State'>): AccrueOptions {
  const o: Required<AccrueOptions> = { v2StateAtT0: { ...(l.v2State ?? {}) }, v1PoolLraw: {}, v1LpSupplyRaw: {}, v1StakedLpRaw: {} };
  for (const [k, v] of Object.entries(l.v1 ?? {}) as Array<[V1PoolKey, { poolLraw?: number; lpSupplyRaw?: number; stakedLpRaw?: number } | undefined]>) {
    if (!v) continue;
    if (v.poolLraw !== undefined) o.v1PoolLraw[k] = v.poolLraw;
    if (v.lpSupplyRaw !== undefined) o.v1LpSupplyRaw[k] = v.lpSupplyRaw;
    if (v.stakedLpRaw !== undefined) o.v1StakedLpRaw[k] = v.stakedLpRaw;
  }
  return o;
}

/** grades.json of an earning cycle. */
export interface EarnGradeJson extends EarnDecisionGrade {
  horizonSec: number;
  path: {
    S0: number;
    S_end: number;
    R0: number;
    R_end: number;
    /** Pool-9 swaps (same field as the base grade). */
    swaps: number;
    p2Swaps: number;
    v1VolumeUsd: number;
    v156VolumeUsd: number;
  };
}
