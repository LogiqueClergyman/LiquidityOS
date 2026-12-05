/**
 * Pure helpers of the shared agent loop (PRD §3 "Flow", "Triggers"; §6 decision step):
 *   - trigger evaluation: does the decision step (LLM) run this cycle?
 *   - early-cycle rule for the cheap intra-cycle checks;
 *   - the DecisionContext handed to `decide()` (book / market / policy / recent decisions);
 *   - synthetic pre-decision inputs for replay;
 *   - the record persisted when the decision step does not run (the engine HOLD stands).
 * No I/O, no clock: every input is passed in, so the replay and the live worker behave identically.
 */
import type { DecisionRecord } from '../agent/decide.ts';
import { emptyUsage, type LlmProviderName } from '../agent/llm/types.ts';
import type { DecisionContext, RecentDecision } from '../agent/prompt.ts';
import { bookInRange } from '../book/ledger.ts';
import { holdingsOf, navUsd, valueV1, valueV2 } from '../engine/clmm.ts';
import type { BookState, Evaluation, MarketInputs } from '../engine/contract.ts';
import type { PolicyConfig } from '../policy/config.ts';
import { policyLimits } from '../policy/config.ts';
import { policyFlagsRecord, preDecisionChecks, type GateFlag, type PreDecisionResult } from '../policy/gate.ts';
import type { DecisionOutput } from '../types.ts';

// ---------------------------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------------------------

export interface TriggerConfig {
  /** The engine recommends a switch (best beats HOLD by more than the buffer). */
  onSwitch: boolean;
  /** The book's V2 range is not active at S. */
  onOutOfRange: boolean;
  /** An anomaly is flagged (stale data, oracle problems). */
  onAnomaly: boolean;
  /** Heartbeat: run the decision step when it has not run for this long. 0 disables. */
  heartbeatSec: number;
  /** Tolerance on the heartbeat (cycles do not land on exact seconds in live). Default 60 s. */
  heartbeatSlackSec?: number;
}

export const DEFAULT_TRIGGERS: Readonly<TriggerConfig> = Object.freeze({ onSwitch: true, onOutOfRange: true, onAnomaly: true, heartbeatSec: 3600, heartbeatSlackSec: 60 });

/**
 * Why the decision step ran. The legacy `evaluateTriggers` produces SWITCH / OUT_OF_RANGE / ANOMALY / HEARTBEAT;
 * the LLM call policy (src/agent/callpolicy.ts, earning runs and base runs with `callPolicy`) adds NEAR_TIE,
 * MANDATE_DRIFT and EPOCH_CHANGE (TriggerReason ⊇ CallReason).
 */
export type TriggerReason = 'SWITCH' | 'OUT_OF_RANGE' | 'ANOMALY' | 'HEARTBEAT' | 'NEAR_TIE' | 'MANDATE_DRIFT' | 'EPOCH_CHANGE';

export interface TriggerInput {
  t: number;
  recommendation: Evaluation['recommendation'];
  /** Book in range at S (null: no position). */
  inRange: boolean | null;
  /** Anomaly flags of this cycle (pre-decision gate flags, data problems). */
  anomalies: readonly string[];
  /** Last time the decision step ran (null/undefined: never). */
  lastDecisionStepTs: number | null | undefined;
}

export interface TriggerResult {
  triggered: boolean;
  reasons: TriggerReason[];
  /** Earning runs: the incentive (LARI) epoch at the cycle (null when unknown); the call policy's EPOCH_CHANGE reference. */
  incentiveEpoch?: number | null;
  /** Earning runs: the pot was drifted outside the mandate (with the call policy's hysteresis) at the cycle. */
  mandateDrift?: boolean;
}

/** Pre-decision gate flags that count as anomalies (data / oracle problems, not pause or cooldown). */
export const ANOMALY_GATE_FLAGS: readonly GateFlag[] = ['STALE_DATA', 'ORACLE_UNAVAILABLE', 'ORACLE_STALE', 'ORACLE_DIVERGENCE', 'INVALID_INPUT'];

export function anomaliesFrom(pre: PreDecisionResult, extra: readonly string[] = []): string[] {
  const out = pre.flags.filter((f) => ANOMALY_GATE_FLAGS.includes(f)).map(String);
  for (const e of extra) if (!out.includes(e)) out.push(e);
  return out;
}

export function evaluateTriggers(i: TriggerInput, cfg: TriggerConfig = DEFAULT_TRIGGERS): TriggerResult {
  const reasons: TriggerReason[] = [];
  if (cfg.onSwitch && i.recommendation === 'SWITCH') reasons.push('SWITCH');
  if (cfg.onOutOfRange && i.inRange === false) reasons.push('OUT_OF_RANGE');
  if (cfg.onAnomaly && i.anomalies.length > 0) reasons.push('ANOMALY');
  if (cfg.heartbeatSec > 0) {
    const slack = Math.max(0, cfg.heartbeatSlackSec ?? 60);
    if (i.lastDecisionStepTs === null || i.lastDecisionStepTs === undefined || i.t - i.lastDecisionStepTs >= cfg.heartbeatSec - slack) reasons.push('HEARTBEAT');
  }
  return { triggered: reasons.length > 0, reasons };
}

export interface EarlyCycleInput {
  /** In-range status at the check (null: no position). */
  inRangeNow: boolean | null;
  /** In-range status at the last cycle. */
  inRangeAtLastCycle: boolean | null;
  anomaliesNow: readonly string[];
  anomaliesAtLastCycle: readonly string[];
  /** Seconds of cooldown left since the last executed switch (≤ 0: passed). */
  cooldownRemainingSec: number;
}

/**
 * Cheap intra-cycle check → early cycle on a state CHANGE since the last cycle (the position just left
 * its range, or a new anomaly appeared), and only once the cooldown has passed. Re-triggering on a
 * persisting condition is left to the scheduled cycles (avoids a decision-step call every check).
 */
export function earlyCycleReason(i: EarlyCycleInput): 'OUT_OF_RANGE' | 'ANOMALY' | null {
  if (i.cooldownRemainingSec > 0) return null;
  if (i.inRangeAtLastCycle === true && i.inRangeNow === false) return 'OUT_OF_RANGE';
  if (i.anomaliesNow.some((a) => !i.anomaliesAtLastCycle.includes(a))) return 'ANOMALY';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Book description
// ---------------------------------------------------------------------------------------------

function pctId(f: number): string {
  return String(Math.round(f * 100));
}

/**
 * Shape of the current position in candidate-id terms (e.g. "V2_W5_F100", "V1_FULL_F50", "RESERVE";
 * "V2_RO" when S is outside the range). Width = half-width of [Sa, Sb] around its geometric centre.
 */
export function bookShapeId(book: BookState, S: number): string {
  const nav = navUsd(book, S);
  const frac = (v: number) => (nav > 0 ? Math.min(1, Math.max(0, v / nav)) : 0);
  if (book.v2 && book.v2.L > 0) {
    const half = (book.v2.Sb - book.v2.Sa) / (book.v2.Sb + book.v2.Sa);
    const w = String(Number((half * 100).toFixed(1)));
    const f = pctId(frac(valueV2(book.v2, S)));
    return S <= book.v2.Sa || S >= book.v2.Sb ? `V2_RO_W${w}_F${f}` : `V2_W${w}_F${f}`;
  }
  if (book.v1 && book.v1.L > 0) return `V1_FULL_F${pctId(frac(valueV1(book.v1, S)))}`;
  return 'RESERVE';
}

/** Signed distance from S to the nearest range edge, as a fraction of S (negative when outside). */
export function distToRangeEdge(book: BookState, S: number): number | undefined {
  if (!book.v2 || !(book.v2.L > 0)) return undefined;
  const { Sa, Sb } = book.v2;
  if (S < Sa) return -(Sa - S) / S;
  if (S > Sb) return -(S - Sb) / S;
  return Math.min(S - Sa, Sb - S) / S;
}

export function idleUsd(book: BookState, S: number): number {
  return (book.hbar + book.feesHbar) * S + book.usdc + book.feesUsdc;
}

// ---------------------------------------------------------------------------------------------
// Decision context
// ---------------------------------------------------------------------------------------------

/** Engine-side flags for the payload: confidence, path method, range status. */
export function engineFlagsFor(evaluation: Evaluation, inRange: boolean | null, anomalies: readonly string[] = []): string[] {
  const out: string[] = [];
  if (evaluation.confidence === 'low') out.push('LOW_CONFIDENCE');
  if (evaluation.pathMethod === 'gbm') out.push('GBM_PATHS_SHORT_HISTORY');
  if (inRange === false) out.push('OUT_OF_RANGE');
  for (const a of anomalies) if (!out.includes(a)) out.push(a);
  return out;
}

export interface ContextInput {
  seq: number;
  triggers: readonly TriggerReason[];
  market: MarketInputs;
  book: BookState;
  pre: PreDecisionResult;
  policy: PolicyConfig;
  evaluation: Evaluation;
  anomalies: readonly string[];
  recent: readonly RecentDecision[];
  anonymize: boolean;
}

/** Sum of the last 288 five-minute volumes (≈ 24 h). */
export function volume24hUsd(market: MarketInputs): number {
  const v = market.volumes5mUsd;
  let s = 0;
  for (let i = Math.max(0, v.length - 288); i < v.length; i++) {
    const x = v[i] as number;
    if (Number.isFinite(x)) s += x;
  }
  return s;
}

export function buildDecisionContext(i: ContextInput): DecisionContext {
  const S = i.market.S;
  const inRange = bookInRange(i.book, S);
  const book: DecisionContext['book'] = {
    navUsd: navUsd(i.book, S),
    currentCandidateId: bookShapeId(i.book, S),
    idleUsd: idleUsd(i.book, S),
  };
  if (inRange !== null) book.inRange = inRange;
  const d = distToRangeEdge(i.book, S);
  if (d !== undefined) book.distToRangeEdgePct = d;
  const market: DecisionContext['market'] = { S, volume24hUsd: volume24hUsd(i.market) };
  if (i.market.oracleS !== undefined) market.oracleS = i.market.oracleS;
  if (Number.isFinite(i.pre.metrics.snapshotAgeSec)) market.dataAgeSec = Math.max(0, i.pre.metrics.snapshotAgeSec);
  const ctx: DecisionContext = {
    cycle: i.seq,
    trigger: i.triggers.join('+') || 'NONE',
    market,
    book,
    policyFlags: policyFlagsRecord(i.pre),
    policyLimits: policyLimits(i.policy),
    engineFlags: engineFlagsFor(i.evaluation, inRange, i.anomalies),
    recentDecisions: [...i.recent],
    anonymize: i.anonymize,
  };
  return ctx;
}

/** The three recent decisions worth showing: the latest switch (if any) and the latest cycles. */
export function pickRecentDecisions(cycles: readonly RecentDecision[], max = 3): RecentDecision[] {
  const sorted = [...cycles].sort((a, b) => b.ts - a.ts);
  const out: RecentDecision[] = [];
  const lastExec = sorted.find((c) => c.action === 'EXECUTE');
  if (lastExec) out.push(lastExec);
  for (const c of sorted) {
    if (out.length >= max) break;
    if (!out.includes(c)) out.push(c);
  }
  return out.sort((a, b) => b.ts - a.ts);
}

// ---------------------------------------------------------------------------------------------
// Replay pre-decision inputs
// ---------------------------------------------------------------------------------------------

/**
 * Replay pre-decision gate: the SAME `preDecisionChecks` with synthetic live inputs — fresh snapshot,
 * no mirror lag, oracle = pool price at t (no divergence: history has no oracle series), not paused,
 * ample gas. Only the cooldown (from the loop's last executed switch) can fail.
 */
export function replayPreDecision(t: number, market: MarketInputs, lastActionTs: number | null | undefined, policy: PolicyConfig): PreDecisionResult {
  return preDecisionChecks(
    {
      now: t,
      snapshotTs: market.ts,
      mirrorLagSec: 0,
      oracle: { priceUsd: market.S, updatedAt: t },
      poolS: market.S,
      paused: false,
      lastActionTs: lastActionTs ?? null,
      hotHbar: Number.MAX_SAFE_INTEGER,
    },
    policy,
  );
}

/** Pre-decision result for a cycle whose market data could not be built (stale / missing history). */
export function dataFailurePreDecision(t: number, message: string, lastActionTs: number | null | undefined, policy: PolicyConfig): PreDecisionResult {
  const remaining = lastActionTs === null || lastActionTs === undefined ? 0 : Math.max(0, policy.cooldownSec - (t - lastActionTs));
  const reasons = [`SNAPSHOT_STALE: market inputs unavailable (${message.slice(0, 160)})`];
  const flags: GateFlag[] = ['STALE_DATA'];
  if (remaining > 0) {
    reasons.push(`COOLDOWN: ${Math.ceil(remaining)}s of ${policy.cooldownSec}s remaining`);
    flags.push('COOLDOWN');
  }
  return { pass: false, reasons, flags, metrics: { snapshotAgeSec: Number.NaN, mirrorLagSec: 0, cooldownRemainingSec: remaining } };
}

// ---------------------------------------------------------------------------------------------
// Decision records written by the loop
// ---------------------------------------------------------------------------------------------

/** A DecisionRecord, or a record the loop synthesized without calling a provider. */
export type LoopDecisionSource = DecisionRecord['source'] | 'untriggered' | 'no-evaluation';

export interface LoopDecisionRecord extends Omit<DecisionRecord, 'source' | 'provider'> {
  source: LoopDecisionSource;
  provider: LlmProviderName | 'none';
  trigger: TriggerResult;
}

function synthesized(output: DecisionOutput, source: LoopDecisionSource, engineBestId: string, engineChoiceId: string, trigger: TriggerResult): LoopDecisionRecord {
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
  };
}

/** No trigger fired: the decision step did not run and the engine's HOLD stands. */
export function untriggeredDecision(evaluation: Evaluation, trigger: TriggerResult): LoopDecisionRecord {
  const engineChoiceId = evaluation.recommendation === 'SWITCH' ? evaluation.bestId : evaluation.holdId;
  return synthesized(
    {
      action: 'HOLD',
      candidateId: evaluation.holdId,
      justification: 'Decision step not triggered (no switch signal, position in range, no anomaly, heartbeat not due): the engine HOLD stands.',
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

/** Market inputs unavailable: no engine run, HOLD. */
export function noEvaluationDecision(message: string, trigger: TriggerResult): LoopDecisionRecord {
  return synthesized(
    {
      action: 'HOLD',
      candidateId: 'HOLD',
      justification: `Automatic HOLD: market inputs unavailable, the engine did not run (${message.slice(0, 200)}).`,
      riskNotes: [],
      anomalyFlags: ['STALE_DATA'],
      citedFigures: {},
    },
    'no-evaluation',
    'HOLD',
    'HOLD',
    trigger,
  );
}

/** Token holdings of the decision-time book (the "hold tokens" baseline of grading). */
export function holdTokensAt(book: BookState, S: number): { x: number; y: number } {
  const h = holdingsOf(book, S);
  return { x: h.x, y: h.y };
}
