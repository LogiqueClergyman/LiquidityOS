/**
 * EARNING-MODE engine-only tuning on the TUNE window (research/12 §10): a grid over the risk / incentive / buffer
 * parameters of the earning engine, each combo one full replay of TUNE (the shared loop in earning mode, stub
 * decision step = engine only, mode 'replay-tune'), run in its own child process (scripts/replay.ts
 * `earn tune-worker`).
 *
 * Grid (24 combos): λ ∈ {0, 0.1, 0.25, 0.5} × incentiveHaircut ∈ {0, 0.25, 0.5} × bufferUsdFloor ∈ {0.5, 2}; fixed:
 * p2Widths [±1, ±2, ±5%], shDeployFractions [25, 50%], includeV156 true; every other parameter = DEFAULT_EARN_PARAMS
 * (base engine defaults: 24 h horizon, HU widths ±2/5/10/20%, deploy 50/100%, buffer = max(floor, 3 × MC noise)).
 *
 * Objective (USD/day, higher is better) — identical to the base tuner: mean(daily excess vs hold)
 * − 0.5 · max(0, −CVaR5(daily excess)), daily excess = Δ(NAV − hold) per UTC day. Ties (|Δ| < 1e-9) → higher mean
 * daily excess → lower turnover → lower index. Also reported: excess vs the naive farmer baseline on the same window.
 *
 * Selection rule (binding): FREEZE the TUNE-best combo. VALIDATE runs the top 3 as a check only — nothing is picked
 * on VALIDATE, and the HOLDOUT is never looked at before freezing.
 */
import { DEFAULT_CALL_POLICY, type CallPolicyConfig } from '../agent/callpolicy.ts';
import { DEFAULT_MANDATE, type EarnParams } from '../earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../earn/evaluate.ts';
import { DEFAULT_PARAMS } from '../engine/evaluate.ts';
import type { EarnStrategyMetrics } from './metrics-earn.ts';

export const EARN_TUNE_LAMBDAS: readonly number[] = [0, 0.1, 0.25, 0.5];
export const EARN_TUNE_HAIRCUTS: readonly number[] = [0, 0.25, 0.5];
export const EARN_TUNE_BUFFERS: readonly number[] = [0.5, 2];
export const EARN_TUNE_P2_WIDTHS: readonly number[] = [0.01, 0.02, 0.05];
export const EARN_TUNE_SH_FRACTIONS: readonly number[] = [0.25, 0.5];
/** VALIDATE runs the top N TUNE combos (a check, never a selection). */
export const EARN_VALIDATE_TOP = 3;

export const EARN_OBJECTIVE = 'mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)), USD/day; daily excess = Δ(NAV − hold) per UTC day (identical to the base tuner)';

export interface EarnTuneCombo {
  index: number;
  lambda: number;
  incentiveHaircut: number;
  bufferUsdFloor: number;
}

export function earnTuneGrid(): EarnTuneCombo[] {
  const out: EarnTuneCombo[] = [];
  for (const lambda of EARN_TUNE_LAMBDAS) for (const incentiveHaircut of EARN_TUNE_HAIRCUTS) for (const bufferUsdFloor of EARN_TUNE_BUFFERS) out.push({ index: out.length, lambda, incentiveHaircut, bufferUsdFloor });
  return out;
}

/** The earning params of a combo (everything else = DEFAULT_EARN_PARAMS; paths optional). */
export function earnComboParams(c: Pick<EarnTuneCombo, 'lambda' | 'incentiveHaircut' | 'bufferUsdFloor'>, paths?: number): EarnParams {
  return {
    ...DEFAULT_EARN_PARAMS,
    base: {
      ...DEFAULT_PARAMS,
      widths: [...DEFAULT_PARAMS.widths],
      deployFractions: [...DEFAULT_PARAMS.deployFractions],
      lambda: c.lambda,
      bufferUsdFloor: c.bufferUsdFloor,
      ...(paths !== undefined ? { paths } : {}),
    },
    p2Widths: [...EARN_TUNE_P2_WIDTHS],
    shDeployFractions: [...EARN_TUNE_SH_FRACTIONS],
    includeV156: true,
    incentiveHaircut: c.incentiveHaircut,
    stakeIdleHbar: true,
    mandate: { ...DEFAULT_MANDATE },
  };
}

export function earnComboLabel(c: EarnTuneCombo): string {
  return `#${c.index} λ=${c.lambda} haircut=${c.incentiveHaircut} buf=$${c.bufferUsdFloor}`;
}

export function earnComboRunId(tag: string, index: number): string {
  return `earn-tune-${tag}-c${String(index).padStart(2, '0')}`;
}

export function earnValidateRunId(tag: string, index: number): string {
  return `earn-validate-${tag}-c${String(index).padStart(2, '0')}`;
}

/** Call policy of the tune grid: heartbeat off (with the stub a heartbeat never changes a decision, it only stores prompts). */
export const EARN_TUNE_CALL_POLICY: Readonly<CallPolicyConfig> = Object.freeze({ ...DEFAULT_CALL_POLICY, heartbeatSec: 0 });
/** Call policy frozen with the parameters (VALIDATE / HOLDOUT / live): the defaults (6 h heartbeat, drift tolerance 0.05). */
export const EARN_FROZEN_CALL_POLICY: Readonly<CallPolicyConfig> = Object.freeze({ ...DEFAULT_CALL_POLICY });

export interface EarnTuneComboResult {
  combo: EarnTuneCombo;
  runId: string;
  objectiveUsdPerDay: number;
  metrics: EarnStrategyMetrics;
  /** Final NAV − the naive farmer's final NAV on the same window (null without the farmer baseline). */
  excessVsFarmerUsd: number | null;
  deployValueShare: number;
  cycles: number;
  executed: number;
  triggered: number;
  runtimeSec: number;
}

/** Best combo by objective; ties → higher mean daily excess → lower turnover → lower index. */
export function selectBestEarn(results: readonly EarnTuneComboResult[]): EarnTuneComboResult {
  const ok = results.filter((r) => Number.isFinite(r.objectiveUsdPerDay));
  if (ok.length === 0) throw new Error('selectBestEarn: no combo has a finite objective');
  return [...ok].sort(
    (a, b) =>
      (Math.abs(b.objectiveUsdPerDay - a.objectiveUsdPerDay) > 1e-9 ? b.objectiveUsdPerDay - a.objectiveUsdPerDay : 0) ||
      (Math.abs(b.metrics.dailyExcessMeanUsd - a.metrics.dailyExcessMeanUsd) > 1e-9 ? b.metrics.dailyExcessMeanUsd - a.metrics.dailyExcessMeanUsd : 0) ||
      a.metrics.turnoverUsd - b.metrics.turnoverUsd ||
      a.combo.index - b.combo.index,
  )[0] as EarnTuneComboResult;
}

/** Ranked results (best first; non-finite objectives last, in input order). */
export function rankEarnResults(results: readonly EarnTuneComboResult[]): EarnTuneComboResult[] {
  const out: EarnTuneComboResult[] = [];
  const rest = [...results];
  while (rest.some((r) => Number.isFinite(r.objectiveUsdPerDay))) {
    const b = selectBestEarn(rest);
    out.push(b);
    rest.splice(rest.indexOf(b), 1);
  }
  return [...out, ...rest];
}
