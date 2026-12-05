/**
 * LLM call policy (research/12 §7), pure, for BOTH modes: call the decision step only when there is a real
 * choice or something new worth a reviewed explanation; otherwise the engine's HOLD stands (recorded by the
 * loop as an untriggered decision, no call, no cost).
 *
 * Reasons (any one triggers a call):
 *   SWITCH         the engine recommends a switch (best beats HOLD by more than the buffer).
 *   NEAR_TIE       another feasible candidate ≠ best (and ≠ HOLD) scores within noiseUsd of the best AND also
 *                  beats HOLD by more than the buffer: an executable tie the LLM may break.
 *                  (Under the engine's own rule this implies SWITCH; it is reported separately so tie-break
 *                  calls are visible, and it still fires when onSwitch is disabled.)
 *   OUT_OF_RANGE   a current V2 position is out of range.
 *   ANOMALY        a data / oracle anomaly is flagged this cycle.
 *   MANDATE_DRIFT  (earning) the current pot is outside the owner mandate.
 *   EPOCH_CHANGE   (earning) the incentive epoch differs from the one seen at the last LLM call
 *                  (both known; an unknown epoch never triggers).
 *   HEARTBEAT      no LLM call for ≥ heartbeatSec (default 6 h; minus a small slack), or never called.
 *
 * Why no call is useful when none of these hold: with no SWITCH and no NEAR_TIE, the best feasible score
 * does not beat HOLD by more than the buffer, so `validateDecision` / `validateEarnDecision` reject every
 * EXECUTE (NO_EDGE_OVER_HOLD, with the default requireBuffer) and the only valid answer is HOLD — which is
 * exactly what the engine already does. Earning-mode adjustments can only make deploying LESS attractive,
 * so they cannot create an executable candidate either. With no out-of-range position, no anomaly, no
 * mandate drift and no new incentive epoch there is also nothing new for the LLM to flag or explain, and
 * the heartbeat bounds how long the record can go without a reviewed explanation. The call would cost money
 * and could only return HOLD.
 */
import type { PortfolioState } from '../earn/contract.ts';
import { priceOf } from '../earn/portfolio.ts';

export type CallReason = 'SWITCH' | 'NEAR_TIE' | 'OUT_OF_RANGE' | 'ANOMALY' | 'MANDATE_DRIFT' | 'EPOCH_CHANGE' | 'HEARTBEAT';

export interface CallPolicyConfig {
  onSwitch: boolean;
  onNearTie: boolean;
  onOutOfRange: boolean;
  onAnomaly: boolean;
  /** Earning only. */
  onMandateDrift: boolean;
  /** Earning only. */
  onEpochChange: boolean;
  /** Heartbeat in seconds since the last LLM call; 0 disables. Default 21600 (6 h). */
  heartbeatSec: number;
  /** Tolerance on the heartbeat (cycles do not land on exact seconds). Default 60 s. */
  heartbeatSlackSec: number;
}

export const DEFAULT_CALL_POLICY: Readonly<CallPolicyConfig> = Object.freeze({
  onSwitch: true,
  onNearTie: true,
  onOutOfRange: true,
  onAnomaly: true,
  onMandateDrift: true,
  onEpochChange: true,
  heartbeatSec: 21_600,
  heartbeatSlackSec: 60,
});

/** The part of an Evaluation / EarnEvaluation the policy reads (both satisfy it structurally). */
export interface CallPolicyEvaluation {
  recommendation: 'HOLD' | 'SWITCH';
  bestId: string;
  holdId: string;
  noiseUsd: number;
  bufferUsd: number;
  scores: ReadonlyArray<{ candidateId: string; feasible: boolean; score: number }>;
  /** EarnEvaluation only: mandate status of the current pot. */
  currentMandate?: { ok: boolean };
}

export interface CallPolicyInput {
  mode: 'base' | 'earning';
  /** Decision time (unix s). */
  t: number;
  evaluation: CallPolicyEvaluation;
  /** false when a current V2 position is out of range; null/undefined when there is none. */
  inRange: boolean | null | undefined;
  /** Anomaly flags of this cycle (pre-decision gate data/oracle flags etc.). */
  anomalies: readonly string[];
  /** Earning: the pot is outside the mandate. Default: evaluation.currentMandate.ok === false. */
  mandateDrift?: boolean;
  /** Earning: current incentive epoch (LARI). */
  incentiveEpoch?: number | null;
  /** The last LLM call (null/undefined: never). */
  lastCall?: { ts: number; incentiveEpoch?: number | null } | null;
}

export interface CallDecision {
  call: boolean;
  reasons: CallReason[];
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** True when a feasible candidate other than best and HOLD is an executable near-tie with the best. */
export function hasNearTie(e: CallPolicyEvaluation): boolean {
  const byId = new Map(e.scores.map((s) => [s.candidateId, s]));
  const best = byId.get(e.bestId);
  const hold = byId.get(e.holdId);
  if (!best || !best.feasible || !finite(best.score)) return false;
  const holdScore = hold && finite(hold.score) ? hold.score : 0;
  const noise = finite(e.noiseUsd) ? Math.max(0, e.noiseUsd) : 0;
  return e.scores.some(
    (s) => s.candidateId !== e.bestId && s.candidateId !== e.holdId && s.feasible && finite(s.score) && s.score >= best.score - noise && s.score - holdScore > e.bufferUsd,
  );
}

export function shouldCallLlm(input: CallPolicyInput, cfg: CallPolicyConfig = DEFAULT_CALL_POLICY): CallDecision {
  const reasons: CallReason[] = [];
  const e = input.evaluation;
  if (cfg.onSwitch && e.recommendation === 'SWITCH') reasons.push('SWITCH');
  if (cfg.onNearTie && hasNearTie(e)) reasons.push('NEAR_TIE');
  if (cfg.onOutOfRange && input.inRange === false) reasons.push('OUT_OF_RANGE');
  if (cfg.onAnomaly && input.anomalies.length > 0) reasons.push('ANOMALY');
  if (input.mode === 'earning') {
    const drift = input.mandateDrift ?? e.currentMandate?.ok === false;
    if (cfg.onMandateDrift && drift) reasons.push('MANDATE_DRIFT');
    const cur = input.incentiveEpoch;
    const last = input.lastCall?.incentiveEpoch;
    if (cfg.onEpochChange && finite(cur) && finite(last) && cur !== last) reasons.push('EPOCH_CHANGE');
  }
  if (cfg.heartbeatSec > 0) {
    const slack = Math.max(0, cfg.heartbeatSlackSec);
    const lastTs = input.lastCall?.ts;
    if (!finite(lastTs) || input.t - lastTs >= cfg.heartbeatSec - slack) reasons.push('HEARTBEAT');
  }
  return { call: reasons.length > 0, reasons };
}

/**
 * Earning helper for `inRange`: null when the pot holds no V2 position; false when any V2 position's
 * band does not contain its pool price (S for v2:9, R for v2:2); true otherwise. Price form of the
 * active-tick rule (tickLower ≤ tick < tickUpper ⇔ Pa ≤ P < Pb); V1 positions are never out of range.
 */
export function potInRange(pot: Pick<PortfolioState, 'positions'>, S: number, R: number): boolean | null {
  const v2 = pot.positions.filter((p) => p.kind === 'V2' && p.L > 0);
  if (v2.length === 0) return null;
  return v2.every((p) => {
    if (p.kind !== 'V2') return true;
    const P = priceOf(p.pool, S, R);
    return P >= p.Pa && P < p.Pb;
  });
}
