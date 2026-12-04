/**
 * Decision step (PRD §3, §6): one structured LLM call that can only SELECT a vetted candidate or
 * VETO (HOLD). Everything is validated in code; any failure — provider error, refusal, timeout,
 * truncation, budget exhausted, invalid output — yields HOLD with source 'fallback-hold'.
 *
 *   promptHash = sha256(system + user)      outputHash = sha256(rawText)     (PRD §7 receipt)
 *
 * Validation of a parsed decision:
 *  1. schema (zod, after case/shape normalization);
 *  2. candidateId resolves to a known candidate (case-insensitive) — never invented;
 *  3. HOLD ⇔ candidateId === holdId;
 *  4. EXECUTE: candidate was shown to the model (vetted set), is feasible, its score is
 *     ≥ best.score − tolerance.scoreUsd when it is not the engine best, it beats HOLD by more than
 *     evaluation.bufferUsd (requireBuffer, default on: the LLM cannot force a switch the engine
 *     does not support), and the model did not itself raise a blocking anomaly flag;
 *  5. citedFigures: soft check against the rendered payload (warnings only, never rejects).
 */
import type { CandidateScore, Evaluation } from '../engine/contract.ts';
import { sha256Hex } from '../lib/hash.ts';
import type { DB } from '../store/db.ts';
import type { DecisionOutput } from '../types.ts';
import { LlmBudget, type LlmCallStatus } from './budget.ts';
import { estimateTokens, worstCaseCostUsd } from './llm/pricing.ts';
import {
  addUsage,
  emptyUsage,
  LlmProviderError,
  parseJsonLoose,
  type LlmProvider,
  type LlmProviderName,
  type LlmRequest,
  type LlmResult,
  type LlmUsage,
} from './llm/types.ts';
import { buildUserPayload, CANDIDATE_COLS, MAX_PROMPT_CANDIDATES, selectPromptCandidates, systemPromptFor, type DecisionContext } from './prompt.ts';
import { BLOCKING_FLAGS, DECISION_JSON_SCHEMA, LIMITS, parseDecision, type Decision } from './schema.ts';

export interface DecisionTolerance {
  /** EXECUTE of a candidate other than the engine best needs score ≥ best.score − scoreUsd. Default: evaluation.noiseUsd. */
  scoreUsd?: number;
  /** EXECUTE needs score − holdScore > evaluation.bufferUsd. Default true. */
  requireBuffer?: boolean;
  /** Model-raised anomaly flags that turn an EXECUTE into a rejection. Default BLOCKING_FLAGS. */
  blockingFlags?: readonly string[];
}

export interface DecideArgs {
  evaluation: Evaluation;
  context: DecisionContext;
  provider: LlmProvider;
  /** Required for non-stub providers (fail-closed → HOLD when absent). */
  budget?: LlmBudget | null;
  /** Alternative to `budget`: build one on this DB with `dailyBudgetUsd`. */
  db?: DB;
  dailyBudgetUsd?: number;
  tolerance?: DecisionTolerance;
  /** One extra attempt on this provider after a retryable primary failure or a budget denial. */
  fallbackProvider?: LlmProvider | null;
  maxOutputTokens?: number;
  timeoutMs?: number;
  maxCandidates?: number;
}

export interface DecisionValidation {
  ok: boolean;
  reasons: string[];
  /** Soft findings (e.g. cited figures that do not match the input); never cause a rejection. */
  warnings: string[];
}

export interface DecisionCallLog {
  provider: LlmProviderName;
  model: string;
  status: LlmCallStatus | 'skipped';
  costUsd: number;
  latencyMs: number;
  stopReason?: string;
  error?: string;
}

export interface DecisionRecord {
  output: DecisionOutput;
  source: 'llm' | 'stub' | 'fallback-hold';
  provider: LlmProviderName;
  model: string;
  promptHash: string;
  outputHash: string;
  usage: LlmUsage;
  costUsd: number;
  latencyMs: number;
  validation: DecisionValidation;
  engineBestId: string;
  /** What the engine alone would do: bestId on SWITCH, holdId on HOLD. */
  engineChoiceId: string;
  agreedWithEngine: boolean;
  rawText: string;
  stopReason: string | null;
  /** Exact prompt texts (persist them so `verify` can recompute promptHash). */
  prompt: { system: string; user: string };
  calls: DecisionCallLog[];
}

const OK_STOP_REASONS = new Set(['end_turn', 'stop']);
const TRUNCATED_STOP_REASONS = new Set(['max_tokens', 'length', 'model_context_window_exceeded']);

// ---------------------------------------------------------------------------------------------
// Payload index for the citedFigures soft check
// ---------------------------------------------------------------------------------------------

interface PayloadIndex {
  named: Map<string, number>;
  values: number[];
}

function indexPayload(user: string): PayloadIndex {
  const named = new Map<string, number>();
  const values: number[] = [];
  let doc: unknown;
  try {
    doc = JSON.parse(user);
  } catch {
    return { named, values };
  }
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      values.push(v);
      if (path) named.set(path, v);
    } else if (Array.isArray(v)) {
      v.forEach((x) => walk(x, ''));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, path ? `${path}.${k}` : k);
    }
  };
  const d = (doc ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(d)) if (k !== 'candidates' && k !== 'recentDecisions') walk(v, k);
  const pol = d.policy as { limits?: Record<string, unknown> } | undefined;
  if (pol?.limits) for (const [k, v] of Object.entries(pol.limits)) walk(v, `policy.${k}`); // also accept "policy.<limit>"
  const cols = Array.isArray(d.candidateCols) ? (d.candidateCols as unknown[]).map(String) : [...CANDIDATE_COLS];
  if (Array.isArray(d.candidates)) {
    for (const row of d.candidates as unknown[]) {
      if (!Array.isArray(row)) continue;
      const id = String(row[0]);
      row.forEach((cell, i) => {
        const col = cols[i];
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          values.push(cell);
          if (col) named.set(`${id}.${col}`, cell);
        }
      });
    }
  }
  if (Array.isArray(d.recentDecisions)) walk(d.recentDecisions, '');
  return { named, values };
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 + 1e-6 * Math.max(Math.abs(a), Math.abs(b));

function checkCitedFigures(cited: Record<string, number>, idx: PayloadIndex): string[] {
  const warnings: string[] = [];
  for (const [name, value] of Object.entries(cited)) {
    const expected = idx.named.get(name) ?? idx.named.get(name.replace(/^(SNAPSHOT|POLICY)\./i, (m) => m.toLowerCase()));
    if (expected !== undefined) {
      if (!near(expected, value)) warnings.push(`CITED_MISMATCH: ${name}=${value} but input has ${expected}`);
    } else if (!idx.values.some((v) => near(v, value))) {
      warnings.push(`CITED_UNKNOWN: ${name}=${value} does not appear in the input`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// Semantic validation (pure; exported for tests)
// ---------------------------------------------------------------------------------------------

export interface SemanticCheck extends DecisionValidation {
  /** candidateId resolved to the engine's exact spelling (when found). */
  canonicalId?: string;
}

export function validateDecision(
  decision: Decision,
  evaluation: Evaluation,
  opts: { shownIds: ReadonlySet<string>; tolerance?: DecisionTolerance; payload?: string },
): SemanticCheck {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const scoreById = new Map<string, CandidateScore>();
  for (const s of evaluation.scores) scoreById.set(s.candidateId, s);
  const knownIds = new Set<string>([...evaluation.candidates.map((c) => c.id), ...evaluation.scores.map((s) => s.candidateId), evaluation.holdId]);

  const wanted = decision.candidateId.trim();
  let canonicalId: string | undefined = knownIds.has(wanted) ? wanted : undefined;
  if (!canonicalId) {
    const lower = wanted.toLowerCase();
    canonicalId = [...knownIds].find((id) => id.toLowerCase() === lower);
  }

  if (!canonicalId) {
    reasons.push(`UNKNOWN_CANDIDATE: "${wanted.slice(0, LIMITS.candidateIdMax)}" is not an engine candidate`);
  } else if (decision.action === 'HOLD') {
    if (canonicalId !== evaluation.holdId) reasons.push(`HOLD_CANDIDATE_MISMATCH: action HOLD requires candidateId ${evaluation.holdId}, got ${canonicalId}`);
  } else {
    const tolUsd = Math.max(0, opts.tolerance?.scoreUsd ?? (Number.isFinite(evaluation.noiseUsd) ? evaluation.noiseUsd : 0));
    const requireBuffer = opts.tolerance?.requireBuffer ?? true;
    const blocking = new Set(opts.tolerance?.blockingFlags ?? BLOCKING_FLAGS);
    const row = scoreById.get(canonicalId);
    const holdScore = scoreById.get(evaluation.holdId)?.score;
    const best = scoreById.get(evaluation.bestId);
    if (canonicalId === evaluation.holdId) reasons.push(`EXECUTE_HOLD: EXECUTE cannot target the HOLD candidate ${evaluation.holdId}`);
    else if (!opts.shownIds.has(canonicalId)) reasons.push(`NOT_VETTED: ${canonicalId} was not among the candidates presented`);
    else if (!row || !row.feasible || !Number.isFinite(row.score)) reasons.push(`INFEASIBLE: ${canonicalId}${row?.infeasibleReason ? ` (${row.infeasibleReason})` : ''}`);
    else {
      if (canonicalId !== evaluation.bestId) {
        if (!best || !best.feasible || !Number.isFinite(best.score)) {
          reasons.push(`ENGINE_BEST_UNAVAILABLE: cannot compare ${canonicalId} with engine best ${evaluation.bestId}`);
        } else if (row.score < best.score - tolUsd) {
          reasons.push(
            `BELOW_TOLERANCE: ${canonicalId} score ${row.score.toFixed(4)} < best ${evaluation.bestId} score ${best.score.toFixed(4)} - tolerance ${tolUsd.toFixed(4)}`,
          );
        }
      }
      if (requireBuffer) {
        const h = holdScore ?? 0;
        if (holdScore === undefined) warnings.push(`HOLD_SCORE_MISSING: treated as 0 for the buffer check`);
        if (!(row.score - h > evaluation.bufferUsd)) {
          reasons.push(`NO_EDGE_OVER_HOLD: ${canonicalId} beats HOLD by ${(row.score - h).toFixed(4)} USD, not above buffer ${evaluation.bufferUsd}`);
        }
      }
      const raised = decision.anomalyFlags.filter((f) => blocking.has(f));
      if (raised.length) reasons.push(`BLOCKING_FLAG: EXECUTE while flagging ${raised.join(', ')}`);
      if (Object.keys(decision.citedFigures).length === 0) warnings.push('NO_CITED_FIGURES: EXECUTE without cited figures');
    }
  }
  if (opts.payload !== undefined) warnings.push(...checkCitedFigures(decision.citedFigures, indexPayload(opts.payload)));
  const out: SemanticCheck = { ok: reasons.length === 0, reasons, warnings };
  if (canonicalId) out.canonicalId = canonicalId;
  return out;
}

// ---------------------------------------------------------------------------------------------
// decide()
// ---------------------------------------------------------------------------------------------

function holdOutput(evaluation: Evaluation, reasons: string[], flags: string[]): DecisionOutput {
  const first = reasons[0] ?? 'no valid decision';
  return {
    action: 'HOLD',
    candidateId: evaluation.holdId,
    justification: `Automatic HOLD: the decision step did not produce a valid decision (${first}).`.slice(0, LIMITS.justificationMax),
    riskNotes: reasons.slice(0, LIMITS.riskNotesMax).map((r) => r.slice(0, LIMITS.riskNoteLenMax)),
    anomalyFlags: flags.slice(0, LIMITS.anomalyFlagsMax),
    citedFigures: {},
  };
}

function errorOf(e: unknown): LlmProviderError {
  if (e instanceof LlmProviderError) return e;
  return new LlmProviderError(e instanceof Error ? e.message : String(e), { kind: 'bad_response' });
}

/** Run the decision step. Never throws for provider/validation problems: returns a HOLD record instead. */
export async function decide(args: DecideArgs): Promise<DecisionRecord> {
  const { evaluation, context, provider } = args;
  const maxCandidates = args.maxCandidates ?? MAX_PROMPT_CANDIDATES;
  const system = systemPromptFor({ anonymize: context.anonymize === true });
  const user = buildUserPayload(evaluation, context, { maxCandidates });
  const promptHash = sha256Hex(system + user);
  const shownIds = new Set(selectPromptCandidates(evaluation, maxCandidates).map((c) => c.id));
  const engineChoiceId = evaluation.recommendation === 'SWITCH' ? evaluation.bestId : evaluation.holdId;
  const budget = args.budget ?? (args.db && args.dailyBudgetUsd !== undefined ? new LlmBudget(args.db, { dailyCapUsd: args.dailyBudgetUsd }) : null);

  const providers = [provider, ...(args.fallbackProvider ? [args.fallbackProvider] : [])];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const calls: DecisionCallLog[] = [];
  let usage = emptyUsage();
  let totalCost = 0;
  let totalLatency = 0;
  let rawText = '';
  let stopReason: string | null = null;
  let lastProvider: LlmProviderName = provider.name;
  let lastModel = provider.model;
  let modelFlags: string[] = [];

  const settle = (token: string | null, usd: number, meta: Parameters<LlmBudget['settle']>[2]): void => {
    if (!token || !budget) return;
    try {
      budget.settle(token, usd, meta);
    } catch (e) {
      warnings.push(`BUDGET_SETTLE_FAILED: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const finish = (output: DecisionOutput, source: DecisionRecord['source'], ok: boolean): DecisionRecord => ({
    output,
    source,
    provider: lastProvider,
    model: lastModel,
    promptHash,
    outputHash: sha256Hex(rawText),
    usage,
    costUsd: totalCost,
    latencyMs: totalLatency,
    validation: { ok, reasons: [...reasons], warnings: [...warnings] },
    engineBestId: evaluation.bestId,
    engineChoiceId,
    agreedWithEngine: output.candidateId === engineChoiceId,
    rawText,
    stopReason,
    prompt: { system, user },
    calls,
  });

  for (let i = 0; i < providers.length; i += 1) {
    const p = providers[i];
    if (!p) continue;
    const hasNext = i < providers.length - 1;
    const maxOut = args.maxOutputTokens ?? p.recommendedMaxOutputTokens ?? 2048;
    const req: LlmRequest = { system, user, jsonSchema: DECISION_JSON_SCHEMA, maxOutputTokens: maxOut, cacheSystem: true };
    if (args.timeoutMs !== undefined) req.timeoutMs = args.timeoutMs;
    lastProvider = p.name;
    lastModel = p.model;

    // 1. Budget reservation (the stub costs nothing and needs none).
    let token: string | null = null;
    if (p.name !== 'stub') {
      if (!budget) {
        reasons.push('NO_BUDGET: a daily budget is required for a paid provider (fail-closed)');
        calls.push({ provider: p.name, model: p.model, status: 'skipped', costUsd: 0, latencyMs: 0, error: 'no budget' });
        break;
      }
      const worst = p.estimateWorstCaseUsd?.(req) ?? worstCaseCostUsd(p.model, estimateTokens(system) + estimateTokens(user), maxOut);
      token = budget.reserve(worst, { provider: p.name, model: p.model, promptHash });
      if (token === null) {
        reasons.push(
          `BUDGET_EXHAUSTED: ${p.model} worst case ${worst.toFixed(4)} USD exceeds remaining ${budget.remainingToday().toFixed(4)} of ${budget.dailyCapUsd} USD today`,
        );
        calls.push({ provider: p.name, model: p.model, status: 'denied', costUsd: 0, latencyMs: 0 });
        continue; // a cheaper fallback model may still fit
      }
    }

    // 2. Provider call.
    const t0 = Date.now();
    let result: LlmResult;
    try {
      result = await p.complete(req);
    } catch (e) {
      const err = errorOf(e);
      const latencyMs = Date.now() - t0;
      totalLatency += latencyMs;
      // A timed-out call may have been billed: keep the reservation as its cost.
      const billed = err.mayHaveBilled && token && budget ? (budget.reservedUsd(token) ?? 0) : 0;
      totalCost += billed;
      const status: LlmCallStatus = err.kind === 'timeout' ? 'timeout' : 'error';
      settle(token, billed, { status, provider: p.name, model: p.model, latencyMs, promptHash, error: `${err.kind}: ${err.message}` });
      reasons.push(`PROVIDER_ERROR (${p.name}/${p.model}) ${err.kind}${err.status ? ` ${err.status}` : ''}: ${err.message.slice(0, 160)}`);
      calls.push({ provider: p.name, model: p.model, status, costUsd: billed, latencyMs, error: err.message.slice(0, 200) });
      if (err.retryable && hasNext) continue;
      break;
    }

    usage = addUsage(usage, result.usage);
    totalCost += result.costUsd;
    totalLatency += result.latencyMs;
    rawText = result.text;
    stopReason = result.stopReason;
    lastModel = result.model || p.model;
    if (result.priced === false && p.name !== 'stub') warnings.push(`UNPRICED_MODEL: ${lastModel} cost reported as 0 (set LLM_PRICE_* to price it)`);

    // 3. Stop reason / refusal.
    let status: LlmCallStatus = 'ok';
    const callReasons: string[] = [];
    let decision: Decision | undefined;
    if (result.refusal || result.stopReason === 'refusal') {
      status = 'refusal';
      callReasons.push(`REFUSAL${result.refusalDetail ? `: ${result.refusalDetail}` : ''}`);
    } else if (TRUNCATED_STOP_REASONS.has(result.stopReason)) {
      status = 'truncated';
      callReasons.push(`TRUNCATED: stop reason ${result.stopReason} (output treated as invalid)`);
    } else if (!OK_STOP_REASONS.has(result.stopReason)) {
      status = 'rejected';
      callReasons.push(`UNEXPECTED_STOP_REASON: ${result.stopReason}`);
    } else {
      // 4. Schema.
      const json = result.parsed ?? parseJsonLoose(result.text);
      if (json === null) {
        status = 'rejected';
        callReasons.push('INVALID_JSON: output is not a JSON object');
      } else {
        const parsed = parseDecision(json);
        if (!parsed.ok) {
          status = 'rejected';
          callReasons.push(`SCHEMA: ${parsed.issues.join('; ')}`);
        } else {
          decision = parsed.decision;
          modelFlags = decision.anomalyFlags;
          // 5. Semantics.
          const check = validateDecision(decision, evaluation, {
            shownIds,
            payload: user,
            ...(args.tolerance ? { tolerance: args.tolerance } : {}),
          });
          warnings.push(...check.warnings);
          if (!check.ok) {
            status = 'rejected';
            callReasons.push(...check.reasons);
          } else if (check.canonicalId) {
            decision = { ...decision, candidateId: check.canonicalId };
          }
        }
      }
    }

    settle(token, result.costUsd, {
      status,
      provider: p.name,
      model: lastModel,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      latencyMs: result.latencyMs,
      promptHash,
      outputHash: sha256Hex(result.text),
      ...(callReasons.length ? { error: callReasons.join('; ') } : {}),
    });
    calls.push({ provider: p.name, model: lastModel, status, costUsd: result.costUsd, latencyMs: result.latencyMs, stopReason: result.stopReason });

    if (status === 'ok' && decision) {
      const output: DecisionOutput = {
        action: decision.action,
        candidateId: decision.candidateId,
        justification: decision.justification,
        riskNotes: decision.riskNotes,
        anomalyFlags: decision.anomalyFlags,
        citedFigures: decision.citedFigures,
      };
      return finish(output, p.name === 'stub' ? 'stub' : 'llm', true);
    }
    // Refusals and invalid outputs are not retried on another model (research/05 §5.6).
    reasons.push(...callReasons);
    break;
  }

  if (reasons.length === 0) reasons.push('NO_PROVIDER_RESULT');
  return finish(holdOutput(evaluation, reasons, modelFlags), 'fallback-hold', false);
}
