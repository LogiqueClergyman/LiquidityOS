/**
 * EARNING-MODE LLM work around the replay (research/12 §7, §10), mirroring src/replay/llm-dev.ts:
 *   - `earnDecisionAt`: rebuild the exact decision of a stored earning cycle — the pot from its (compact) snapshot,
 *     the PortfolioMarket rebuilt from history at t (checked against the stored marketHash), the evaluation re-run
 *     with the stored seed (identical to the stored one unless that was compacted), the pre-decision gate and recent
 *     decisions from the stored rows — and run decideEarn with the given provider (nothing is applied);
 *   - `earnCallEstimate`: LLM calls of a configuration on a window = the decision-step triggers of its engine-only
 *     run under the same call policy (the stub is called exactly when the LLM would be), with the measured prompt
 *     sizes, priced by `llmCostLine` (src/agent/cost.ts).
 * Prompts are anonymized (no dates, no asset names).
 */
import type { LlmBudget } from '../agent/budget.ts';
import { potInRange } from '../agent/callpolicy.ts';
import { estimateDecisionCost, llmCostLine, type LlmCostEstimate } from '../agent/cost.ts';
import { decideEarn, type EarnDecisionRecord } from '../agent/decide-earn.ts';
import type { LlmProvider } from '../agent/llm/types.ts';
import type { RecentDecision } from '../agent/prompt.ts';
import { pickRecentDecisions, type TriggerReason } from '../core/context.ts';
import { buildEarnDecisionContext, type EarnCompactSnapshot } from '../core/loop-earn.ts';
import type { EarnAdjustments, EarnEvaluation } from '../earn/contract.ts';
import { earnSeed, evaluatePortfolio } from '../earn/evaluate.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../earn/source.ts';
import { hashObject } from '../lib/hash.ts';
import { DEFAULT_POLICY } from '../policy/config.ts';
import type { PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';
import type { DecisionPoint } from './llm-dev.ts';

export interface EarnDecisionAtOptions {
  provider: LlmProvider;
  budget?: LlmBudget | null;
  anonymize?: boolean;
  /** Source options of the original run (data floor, fee calibration, series). */
  sourceOptions?: Partial<HistoricalPortfolioOptions>;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface EarnRebuiltCycle {
  evaluation: EarnEvaluation;
  /** The re-run evaluation is byte-identical to the stored one (null when the stored one was compacted). */
  identicalToStored: boolean | null;
}

/** Re-run the engine of a stored earning cycle (market from history, stored pot / params / seed). */
export function rebuildEarnCycle(db: DB, cycleId: string, sourceOptions: Partial<HistoricalPortfolioOptions> = {}): EarnRebuiltCycle & { snap: EarnCompactSnapshot; market: ReturnType<HistoricalPortfolioSource['portfolioMarketSync']>; seedHex: string } {
  const r = db.prepare('SELECT ts, snapshot_hash, snapshot_json, evaluation_json FROM cycles WHERE id = ?').get(cycleId) as
    | { ts: number; snapshot_hash: string; snapshot_json: string; evaluation_json: string }
    | undefined;
  if (!r) throw new Error(`rebuildEarnCycle: cycle ${cycleId} not found`);
  const snap = JSON.parse(r.snapshot_json) as EarnCompactSnapshot;
  if (!snap.pot || !snap.params || snap.marketHash === undefined) throw new Error(`rebuildEarnCycle: cycle ${cycleId} has no compact earning snapshot`);
  const src = new HistoricalPortfolioSource(db, { now: r.ts, ...sourceOptions });
  const market = src.portfolioMarketSync(r.ts);
  const mh = hashObject(market);
  if (mh !== snap.marketHash) throw new Error(`rebuildEarnCycle: the market rebuilt from history at ${r.ts} does not match the stored marketHash (${mh.slice(0, 12)} ≠ ${snap.marketHash.slice(0, 12)}): wrong data floor / options or the history changed`);
  const seedHex = earnSeed(r.snapshot_hash);
  const evaluation = evaluatePortfolio(snap.pot, market, snap.params, { seedHex, costs: snap.costs, hbarUsd: snap.hbarUsd });
  const stored = JSON.parse(r.evaluation_json) as { compacted?: unknown };
  return { snap, market, seedHex, evaluation, identicalToStored: stored.compacted !== undefined ? null : JSON.stringify(evaluation) === r.evaluation_json };
}

/** Rebuild the decision context of a stored earning cycle and run decideEarn on it (nothing is applied). */
export async function earnDecisionAt(db: DB, point: DecisionPoint, o: EarnDecisionAtOptions): Promise<EarnDecisionRecord> {
  const r = db.prepare('SELECT seq, ts, policy_json, decision_json FROM cycles WHERE id = ?').get(point.cycleId) as
    | { seq: number; ts: number; policy_json: string | null; decision_json: string | null }
    | undefined;
  if (!r) throw new Error(`earnDecisionAt: cycle ${point.cycleId} not found`);
  const { snap, market, seedHex, evaluation } = rebuildEarnCycle(db, point.cycleId, o.sourceOptions);
  const pol = JSON.parse(r.policy_json ?? '{}') as { pre?: PreDecisionResult; anomalies?: string[] };
  if (!pol.pre) throw new Error(`earnDecisionAt: cycle ${point.cycleId} has no pre-decision gate result`);
  const prev = db
    .prepare('SELECT ts, action, chosen FROM cycles WHERE run_id = ? AND seq < ? ORDER BY seq DESC LIMIT 10')
    .all(point.runId, r.seq) as Array<{ ts: number; action: string; chosen: string }>;
  const recent: RecentDecision[] = prev.reverse().map((p) => ({ ts: p.ts, action: p.action === 'EXECUTE' ? 'EXECUTE' : 'HOLD', candidateId: p.chosen }));
  const stored = JSON.parse(r.decision_json ?? '{}') as { trigger?: { reasons?: TriggerReason[]; mandateDrift?: boolean } };
  const reasons: TriggerReason[] = stored.trigger?.reasons?.length ? stored.trigger.reasons : ['HEARTBEAT'];
  const anomalies = pol.anomalies ?? [];
  const context = buildEarnDecisionContext({
    seq: r.seq,
    triggers: reasons,
    market,
    pot: snap.pot,
    pre: pol.pre,
    policy: DEFAULT_POLICY,
    evaluation,
    anomalies,
    inRange: potInRange(snap.pot, market.base.S, market.R),
    recent: pickRecentDecisions(recent),
    anonymize: o.anonymize ?? true,
    ...(stored.trigger?.mandateDrift !== undefined ? { mandateDrift: stored.trigger.mandateDrift } : {}),
  });
  return decideEarn({
    evaluation,
    context,
    provider: o.provider,
    budget: o.budget ?? null,
    reevaluate: (adjustments: EarnAdjustments) => evaluatePortfolio(snap.pot, market, snap.params, { seedHex, costs: snap.costs, hbarUsd: snap.hbarUsd, adjustments }),
    cacheSystem: true,
    ...(o.maxOutputTokens !== undefined ? { maxOutputTokens: o.maxOutputTokens } : {}),
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
  });
}

export interface EarnCallEstimate {
  /** Where the call count comes from. */
  basis: string;
  calls: number;
  mode: 'base' | 'earning';
  userChars: number | null;
  estimates: LlmCostEstimate[];
  lines: string[];
}

/** Calls from a run's decision-step triggers (cycles.triggered) and its mean user-prompt size. */
export function runCallCount(db: DB, runId: string): { calls: number; userChars: number | null } | null {
  const run = db.prepare('SELECT 1 FROM runs WHERE id = ?').get(runId);
  if (!run) return null;
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(triggered), 0) AS n,
         AVG(CASE WHEN triggered = 1 AND json_valid(decision_json) THEN LENGTH(json_extract(decision_json, '$.prompt.user')) END) AS u
       FROM cycles WHERE run_id = ?`,
    )
    .get(runId) as { n: number; u: number | null };
  return { calls: r.n, userChars: r.u !== null && r.u > 0 ? r.u : null };
}

/**
 * Cost lines ("N calls ≈ $X on <model>") for `models`: the call count is the engine-only run's triggers when the run
 * exists, else `fallbackCalls` (e.g. one per heartbeat over the window).
 */
export function earnCallEstimate(db: DB, mode: 'base' | 'earning', refRunId: string | null, models: readonly string[], fallbackCalls: number, fallbackBasis: string): EarnCallEstimate {
  const ref = refRunId ? runCallCount(db, refRunId) : null;
  const calls = ref ? ref.calls : Math.max(0, Math.round(fallbackCalls));
  const basis = ref ? `decision-step triggers of the engine-only run ${refRunId} (same window, same call policy)` : fallbackBasis;
  const userChars = ref?.userChars ?? null;
  const inputs = models.map((model) => ({ mode, calls, model, ...(userChars !== null ? { userChars } : {}) }));
  return { basis, calls, mode, userChars, estimates: inputs.map((i) => estimateDecisionCost(i)), lines: inputs.map((i) => llmCostLine(i)) };
}
