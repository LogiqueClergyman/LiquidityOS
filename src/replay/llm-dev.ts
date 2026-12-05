/**
 * LLM work around the replay (PRD §3 "Replay scope", D8):
 *   - a guard for every command that spends money: refuse the stub / a missing API key, print an
 *     estimate (calls × tokens × price), require an explicit --yes;
 *   - prompt development: sample decision points from a TUNE run, rebuild the exact decision context
 *     (book, market(t) from history, pre-decision gate, anomalies, recent decisions) and call decide();
 *   - the D8 model A/B on the same points: agreement with the engine, validation failures, cited-figure
 *     warnings, cost and latency.
 * Prompts are anonymized (no dates, no asset names) as in the replay test.
 */
import type { LlmBudget } from '../agent/budget.ts';
import { decide, type DecisionRecord } from '../agent/decide.ts';
import type { ProviderEnv } from '../agent/llm/factory.ts';
import { lookupPrice, worstCaseCostUsd } from '../agent/llm/pricing.ts';
import type { LlmProvider } from '../agent/llm/types.ts';
import type { RecentDecision } from '../agent/prompt.ts';
import { buildDecisionContext, evaluateTriggers, pickRecentDecisions, type TriggerReason } from '../core/context.ts';
import { HistoricalDataSource } from '../data/source.ts';
import type { BookState, Evaluation } from '../engine/contract.ts';
import { makeRng } from '../engine/prng.ts';
import { sha256Hex } from '../lib/hash.ts';
import { DEFAULT_POLICY } from '../policy/config.ts';
import type { PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';

// ---------------------------------------------------------------------------------------------
// Guard + estimate
// ---------------------------------------------------------------------------------------------

export type GuardResult = { ok: true } | { ok: false; code: 'STUB_PROVIDER' | 'MISSING_KEY' | 'NEEDS_YES'; message: string };

/** Refuse paid LLM work with the stub or without a key (does not look at --yes). */
export function llmProviderGuard(env: Pick<ProviderEnv, 'LLM_PROVIDER' | 'ANTHROPIC_API_KEY' | 'OPENAI_COMPAT_BASE_URL' | 'LLM_MODEL'>, what: string): GuardResult {
  if (env.LLM_PROVIDER === 'stub') {
    return {
      ok: false,
      code: 'STUB_PROVIDER',
      message: `refusing ${what}: the configured LLM provider is the stub (LLM_PROVIDER=stub), which only follows the engine — that is the engine-only run. Set LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY in .env to run the LLM.`,
    };
  }
  if (env.LLM_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) {
    return { ok: false, code: 'MISSING_KEY', message: `refusing ${what}: LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set (put it in .env).` };
  }
  if (env.LLM_PROVIDER === 'openai-compatible' && (!env.OPENAI_COMPAT_BASE_URL || !env.LLM_MODEL)) {
    return { ok: false, code: 'MISSING_KEY', message: `refusing ${what}: LLM_PROVIDER=openai-compatible needs OPENAI_COMPAT_BASE_URL and LLM_MODEL.` };
  }
  return { ok: true };
}

/** After the estimate has been printed: proceed only with --yes. */
export function confirmGuard(yes: boolean, what: string): GuardResult {
  return yes ? { ok: true } : { ok: false, code: 'NEEDS_YES', message: `${what}: estimate printed above; re-run with --yes to spend it.` };
}

export interface CostEstimate {
  model: string;
  calls: number;
  inputTokensPerCall: number;
  outputTokensPerCall: number;
  /** System prompt cached after the first call (1 h cache), user payload uncached. */
  typicalUsd: number;
  /** Every call billed at the worst input rate with the full output budget. */
  worstUsd: number;
  priced: boolean;
}

export function estimateCost(model: string, calls: number, systemChars: number, userChars: number, maxOutputTokens = 1024, typicalOutputTokens = 450): CostEstimate {
  const sys = Math.ceil(systemChars / 3);
  const user = Math.ceil(userChars / 3);
  const found = lookupPrice(model);
  const worst = calls * worstCaseCostUsd(model, sys + user, maxOutputTokens);
  let typical = Number.NaN;
  if (found.price) {
    const p = found.price;
    const perCall = (sys * p.cacheReadPerMTok + user * p.inputPerMTok + typicalOutputTokens * p.outputPerMTok) / 1e6;
    typical = calls * perCall + (sys * p.cacheWrite1hPerMTok) / 1e6;
  }
  return { model, calls, inputTokensPerCall: sys + user, outputTokensPerCall: typicalOutputTokens, typicalUsd: typical, worstUsd: worst, priced: found.price !== null };
}

export function formatEstimate(e: CostEstimate, what: string): string {
  const usd = (x: number) => (Number.isFinite(x) ? `$${x.toFixed(2)}` : 'n/a (model not in the price table)');
  return `${what}: ~${e.calls} decision-step calls on ${e.model}, ~${e.inputTokensPerCall} input + ~${e.outputTokensPerCall} output tokens each → typical ${usd(e.typicalUsd)}, worst case ${usd(e.worstUsd)}`;
}

// ---------------------------------------------------------------------------------------------
// Decision points (prompt-dev / A/B)
// ---------------------------------------------------------------------------------------------

export interface DecisionPoint {
  cycleId: string;
  runId: string;
  seq: number;
  ts: number;
  stratum: 'switch' | 'out-of-range' | 'other';
}

interface CycleRow {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  rec: string | null;
  in_range: number | null;
}

/**
 * Deterministic stratified sample of n cycles of a run: up to a third where the engine recommended a
 * switch, up to a third where the book was out of range, the rest from the other cycles (seeded shuffle).
 */
export function sampleDecisionPoints(db: DB, runId: string, n: number, seed = 'prompt-dev'): DecisionPoint[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.run_id, c.seq, c.ts, json_extract(c.evaluation_json, '$.recommendation') AS rec, m.in_range
       FROM cycles c LEFT JOIN book_marks m ON m.run_id = c.run_id AND m.ts = c.ts
       WHERE c.run_id = ? AND json_valid(c.evaluation_json) AND json_extract(c.evaluation_json, '$.holdId') IS NOT NULL ORDER BY c.seq`,
    )
    .all(runId) as CycleRow[];
  const rng = makeRng(sha256Hex(`${seed}|${runId}`));
  const shuffle = <T>(xs: T[]): T[] => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng.uniform() * (i + 1));
      [a[i], a[j]] = [a[j] as T, a[i] as T];
    }
    return a;
  };
  const sw = shuffle(rows.filter((r) => r.rec === 'SWITCH'));
  const oor = shuffle(rows.filter((r) => r.rec !== 'SWITCH' && r.in_range === 0));
  const other = shuffle(rows.filter((r) => r.rec !== 'SWITCH' && r.in_range !== 0));
  const third = Math.floor(n / 3);
  const pick: Array<[CycleRow, DecisionPoint['stratum']]> = [...sw.slice(0, third).map((r) => [r, 'switch'] as [CycleRow, DecisionPoint['stratum']]), ...oor.slice(0, third).map((r) => [r, 'out-of-range'] as [CycleRow, DecisionPoint['stratum']])];
  const used = new Set(pick.map(([r]) => r.id));
  for (const r of [...other, ...sw, ...oor]) {
    if (pick.length >= n) break;
    if (!used.has(r.id)) {
      used.add(r.id);
      pick.push([r, r.rec === 'SWITCH' ? 'switch' : r.in_range === 0 ? 'out-of-range' : 'other']);
    }
  }
  return pick.map(([r, stratum]) => ({ cycleId: r.id, runId: r.run_id, seq: r.seq, ts: r.ts, stratum })).sort((a, b) => a.ts - b.ts);
}

export interface DecisionAtOptions {
  provider: LlmProvider;
  budget?: LlmBudget | null;
  feeCalibration?: number;
  anonymize?: boolean;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

/** Rebuild the decision context of a stored cycle and run decide() on it (nothing is applied). */
export async function decisionAt(db: DB, point: DecisionPoint, o: DecisionAtOptions): Promise<DecisionRecord> {
  const r = db.prepare('SELECT seq, ts, s, snapshot_json, evaluation_json, policy_json, decision_json FROM cycles WHERE id = ?').get(point.cycleId) as
    | { seq: number; ts: number; s: number; snapshot_json: string; evaluation_json: string; policy_json: string | null; decision_json: string | null }
    | undefined;
  if (!r) throw new Error(`decisionAt: cycle ${point.cycleId} not found`);
  const snap = JSON.parse(r.snapshot_json) as { book?: BookState };
  if (!snap.book) throw new Error(`decisionAt: cycle ${point.cycleId} has no book in its snapshot`);
  const evaluation = JSON.parse(r.evaluation_json) as Evaluation;
  const pol = JSON.parse(r.policy_json ?? '{}') as { pre?: PreDecisionResult; anomalies?: string[] };
  if (!pol.pre) throw new Error(`decisionAt: cycle ${point.cycleId} has no pre-decision gate result`);
  const src = new HistoricalDataSource(db, { now: r.ts, ...(o.feeCalibration !== undefined ? { feeCalibration: o.feeCalibration } : {}) });
  const market = await src.market(r.ts);
  const prev = db
    .prepare('SELECT ts, action, chosen FROM cycles WHERE run_id = ? AND seq < ? ORDER BY seq DESC LIMIT 10')
    .all(point.runId, r.seq) as Array<{ ts: number; action: string; chosen: string }>;
  const recent: RecentDecision[] = prev.reverse().map((p) => ({ ts: p.ts, action: p.action === 'EXECUTE' ? 'EXECUTE' : 'HOLD', candidateId: p.chosen }));
  const stored = JSON.parse(r.decision_json ?? '{}') as { trigger?: { reasons?: TriggerReason[] } };
  const anomalies = pol.anomalies ?? [];
  const reasons: TriggerReason[] =
    stored.trigger?.reasons && stored.trigger.reasons.length
      ? stored.trigger.reasons
      : evaluateTriggers({ t: r.ts, recommendation: evaluation.recommendation, inRange: null, anomalies, lastDecisionStepTs: null }).reasons;
  const context = buildDecisionContext({
    seq: r.seq,
    triggers: reasons,
    market,
    book: snap.book,
    pre: pol.pre,
    policy: DEFAULT_POLICY,
    evaluation,
    anomalies,
    recent: pickRecentDecisions(recent),
    anonymize: o.anonymize ?? true,
  });
  return decide({
    evaluation,
    context,
    provider: o.provider,
    budget: o.budget ?? null,
    ...(o.maxOutputTokens !== undefined ? { maxOutputTokens: o.maxOutputTokens } : {}),
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
  });
}

export interface DecisionSummary {
  model: string;
  n: number;
  llm: number;
  fallbackHold: number;
  agreedWithEngine: number;
  agreementShare: number;
  executes: number;
  validationFailures: number;
  citedWarnings: number;
  decisionsWithCitedWarnings: number;
  costUsd: number;
  meanLatencyMs: number;
  p90LatencyMs: number;
}

export function summarizeDecisions(model: string, recs: readonly DecisionRecord[]): DecisionSummary {
  const lat = recs.map((r) => r.latencyMs).sort((a, b) => a - b);
  const cited = recs.map((r) => r.validation.warnings.filter((w) => w.startsWith('CITED_')).length);
  const agreed = recs.filter((r) => r.agreedWithEngine).length;
  return {
    model,
    n: recs.length,
    llm: recs.filter((r) => r.source === 'llm').length,
    fallbackHold: recs.filter((r) => r.source === 'fallback-hold').length,
    agreedWithEngine: agreed,
    agreementShare: recs.length ? agreed / recs.length : Number.NaN,
    executes: recs.filter((r) => r.output.action === 'EXECUTE').length,
    validationFailures: recs.filter((r) => !r.validation.ok).length,
    citedWarnings: cited.reduce((a, b) => a + b, 0),
    decisionsWithCitedWarnings: cited.filter((c) => c > 0).length,
    costUsd: recs.reduce((a, r) => a + r.costUsd, 0),
    meanLatencyMs: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : Number.NaN,
    p90LatencyMs: lat.length ? (lat[Math.min(lat.length - 1, Math.floor(0.9 * lat.length))] as number) : Number.NaN,
  };
}
