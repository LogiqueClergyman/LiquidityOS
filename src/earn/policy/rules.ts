/**
 * Standing rules (research 16 §1.4, τ-reset family): one deterministic evaluation step shared by the policy
 * simulator, backtests, realized grading and the live/replay executor, plus validation and a facts tracker.
 */
import type { RuleAction, RuleFacts, RuleStep, StandingRule } from '../../agentic/contract.ts';
import { WIDTHS_PCT } from '../../agentic/contract.ts';

/**
 * Exits take precedence over re-centring: EXPIRED → INCENTIVE_LOW → STOP_LOSS. A 'recentre' rule fires only when
 * the leg has been out of range ≥ delaySec, the price is beyond the band edge by ≥ thresholdPct, the 24 h fire
 * budget is not exhausted and (when set) the modeled incentive rate is ≥ minIncentiveUsdPerDay.
 */
export const ruleStep: RuleStep = (rule: StandingRule, facts: RuleFacts): RuleAction => {
  if (facts.expired) return { kind: 'exit', reason: 'EXPIRED' };
  if (rule.exitIfIncentiveBelowUsdPerDay !== null) {
    const inc = facts.incentiveUsdPerDay ?? 0;
    if (inc < rule.exitIfIncentiveBelowUsdPerDay) return { kind: 'exit', reason: 'INCENTIVE_LOW' };
  }
  if (rule.stopLossPctNav !== null && facts.runningExcessPctNav !== null && facts.runningExcessPctNav < -rule.stopLossPctNav) {
    return { kind: 'exit', reason: 'STOP_LOSS' };
  }
  if (rule.kind !== 'recentre') return { kind: 'none' };
  if (facts.outOfRangeSec <= 0 && facts.beyondPct <= 0) return { kind: 'none' };
  if (facts.outOfRangeSec < rule.delaySec) return { kind: 'none' };
  if (facts.beyondPct < rule.thresholdPct) return { kind: 'none' };
  if (facts.fires24h >= rule.maxFiresPer24h) return { kind: 'none' };
  if (rule.minIncentiveUsdPerDay !== null && (facts.incentiveUsdPerDay ?? 0) < rule.minIncentiveUsdPerDay) return { kind: 'none' };
  return { kind: 'recentre' };
};

export interface RuleValidation {
  ok: boolean;
  errors: string[];
}

const CHECKS = [300, 3600] as const;
const DELAYS = [0, 1800, 3600] as const;
const THRESHOLDS = [0, 0.5, 1] as const;
const MAX_FIRES = [1, 2, 3, 4, 6] as const;

function isNonNegFinite(x: unknown): boolean {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0;
}

/** Enum and bound checks of a standing rule (code RULE_INVALID on failure). */
export function validateRule(rule: StandingRule): RuleValidation {
  const errors: string[] = [];
  const r = rule as unknown as Record<string, unknown>;
  if (r.pool !== 'v2:2' && r.pool !== 'v2:9') errors.push('pool must be a V2 pool');
  if (r.kind !== 'static' && r.kind !== 'recentre') errors.push('kind must be static|recentre');
  if (!(WIDTHS_PCT as readonly number[]).includes(r.widthPct as number)) errors.push('widthPct not in WIDTHS_PCT');
  if (!(CHECKS as readonly number[]).includes(r.checkSec as number)) errors.push('checkSec must be 300|3600');
  if (!(DELAYS as readonly number[]).includes(r.delaySec as number)) errors.push('delaySec must be 0|1800|3600');
  if (!(THRESHOLDS as readonly number[]).includes(r.thresholdPct as number)) errors.push('thresholdPct must be 0|0.5|1');
  if (!(MAX_FIRES as readonly number[]).includes(r.maxFiresPer24h as number)) errors.push('maxFiresPer24h must be 1|2|3|4|6');
  if (r.minIncentiveUsdPerDay !== null && !isNonNegFinite(r.minIncentiveUsdPerDay)) errors.push('minIncentiveUsdPerDay must be null or ≥ 0');
  if (r.exitIfIncentiveBelowUsdPerDay !== null && !isNonNegFinite(r.exitIfIncentiveBelowUsdPerDay)) errors.push('exitIfIncentiveBelowUsdPerDay must be null or ≥ 0');
  if (r.stopLossPctNav !== null && !(isNonNegFinite(r.stopLossPctNav) && (r.stopLossPctNav as number) > 0 && (r.stopLossPctNav as number) <= 100)) {
    errors.push('stopLossPctNav must be null or in (0, 100]');
  }
  if (typeof r.expiresInH !== 'number' || !Number.isFinite(r.expiresInH) || r.expiresInH < 6 || r.expiresInH > 72) errors.push('expiresInH must be in 6..72');
  return { ok: errors.length === 0, errors };
}

/** validateRule as a list of problems (empty = valid), the shape src/earn/policy/validate.ts deps.validateRule expects. */
export function ruleProblems(rule: StandingRule): string[] {
  return validateRule(rule).errors;
}

/** Band position helper: how far `price` is beyond [lo, hi] in % of price (0 inside). */
export function beyondPctOf(price: number, lo: number, hi: number): number {
  if (price < lo) return ((lo - price) / price) * 100;
  if (price > hi) return ((price - hi) / price) * 100;
  return 0;
}

/**
 * Tracks the out-of-range timer and the trailing-24h fire count of one rule, observed only on check boundaries
 * (every rule.checkSec). The timer starts at the first check that sees the leg out of range and resets at the
 * first check in range (or on a re-centre).
 */
export class RuleFactsTracker {
  private outSince: number | null = null;
  private fires: number[] = [];
  private total = 0;
  constructor(
    readonly rule: StandingRule,
    readonly startTs: number,
  ) {}

  get expiresTs(): number {
    return this.startTs + this.rule.expiresInH * 3600;
  }

  /** True when t is a check time for this rule (t aligned to checkSec since the start). */
  isCheck(t: number): boolean {
    return (t - this.startTs) % this.rule.checkSec === 0;
  }

  /** Builds the facts at a check time t. */
  facts(t: number, inRange: boolean, beyondPct: number, incentiveUsdPerDay: number | null, runningExcessPctNav: number | null): RuleFacts {
    if (inRange) this.outSince = null;
    else if (this.outSince === null) this.outSince = t;
    while (this.fires.length > 0 && this.fires[0]! <= t - 86_400) this.fires.shift();
    return {
      t,
      outOfRangeSec: this.outSince === null ? 0 : t - this.outSince,
      beyondPct: inRange ? 0 : beyondPct,
      incentiveUsdPerDay,
      runningExcessPctNav,
      fires24h: this.fires.length,
      expired: t >= this.expiresTs,
    };
  }

  /** Records a fire at t (re-centre): the leg is in range again. */
  recordFire(t: number): void {
    this.fires.push(t);
    this.total++;
    this.outSince = null;
  }

  totalFires(): number {
    return this.total;
  }

  /** Serializable tracker state (loop resume). */
  state(): RuleTrackerState {
    return { outSince: this.outSince, fires: [...this.fires], total: this.total };
  }

  /** A tracker restored from `state()` (loop resume). */
  static fromState(rule: StandingRule, startTs: number, st: RuleTrackerState): RuleFactsTracker {
    const tr = new RuleFactsTracker(rule, startTs);
    tr.outSince = st.outSince;
    tr.fires = [...st.fires];
    tr.total = st.total;
    return tr;
  }
}

export interface RuleTrackerState {
  outSince: number | null;
  fires: number[];
  total: number;
}
