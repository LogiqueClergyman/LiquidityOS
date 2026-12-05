/**
 * EARNING-MODE decision step (research/12 §7). Same budget / fallback / fail-closed flow as the base
 * `decide()` (shared loop in ./runner.ts; decide.ts itself is unchanged), with:
 *
 *  - the earning prompt (./prompt-earn.ts) and the earning output schema (./schema-earn.ts);
 *  - optional bounded `adjustments` that can only make deploying less attractive. When the parsed
 *    adjustments are non-default, `args.reevaluate(adjustments)` (synchronous, provided by the loop:
 *    the same engine, the same seed) returns the ADJUSTED evaluation, and the choice is validated
 *    against it:
 *      - HOLD ⇔ candidateId === holdId (always acceptable);
 *      - EXECUTE: the candidate was shown to the model (vetted set of the ORIGINAL evaluation), does not
 *        deploy into an excluded pool, is feasible in the adjusted evaluation, its adjusted score is
 *        ≥ adjustedBest.score − tolerance (default adjusted.noiseUsd) and beats the adjusted HOLD by more
 *        than adjusted.bufferUsd; the model did not raise a blocking anomaly flag.
 *    Without adjustments the same checks run against the original evaluation.
 *  - invalid adjustments (out of bounds, wrong type, unknown key/pool) → schema failure → HOLD (never clamped);
 *    a throwing `reevaluate` → HOLD.
 *
 * The record carries mode 'earning', the normalized adjustments, the adjusted evaluation and its hash
 * (hashObject); engineChoiceId / agreedWithEngine refer to the ORIGINAL evaluation. `verify` re-derives
 * the adjustments from rawText (hashed by outputHash) with `adjustmentsFromRawOutput`.
 */
import type { EarnAdjustments, EarnCandidate, EarnCandidateScore, EarnEvaluation, PoolKey } from '../earn/contract.ts';
import { hashObject, sha256Hex } from '../lib/hash.ts';
import type { DB } from '../store/db.ts';
import type { DecisionOutput } from '../types.ts';
import { LlmBudget } from './budget.ts';
import type { DecisionRecord, DecisionTolerance, SemanticCheck } from './decide.ts';
import { parseJsonLoose, type LlmProvider } from './llm/types.ts';
import { buildEarnPrompt, MAX_EARN_PROMPT_CANDIDATES, type EarnDecisionContext } from './prompt-earn.ts';
import { runDecisionCalls } from './runner.ts';
import { BLOCKING_FLAGS } from './schema.ts';
import { EARN_DECISION_JSON_SCHEMA, EARN_LIMITS, hasAdjustments, normalizeAdjustments, parseEarnDecision, type EarnDecision } from './schema-earn.ts';

export interface DecideEarnArgs {
  evaluation: EarnEvaluation;
  context: EarnDecisionContext;
  provider: LlmProvider;
  /**
   * Re-score under the given NORMALIZED, non-empty adjustments with the same seed and inputs (the loop
   * wraps `evaluatePortfolio(pot, market, params, { ...opts, adjustments })`). Called at most once.
   */
  reevaluate: (adjustments: EarnAdjustments) => EarnEvaluation;
  /** Required for non-stub providers (fail-closed → HOLD when absent). */
  budget?: LlmBudget | null;
  db?: DB;
  dailyBudgetUsd?: number;
  tolerance?: DecisionTolerance;
  fallbackProvider?: LlmProvider | null;
  maxOutputTokens?: number;
  timeoutMs?: number;
  maxCandidates?: number;
  /**
   * 1h cache breakpoint on the system prompt (default true). With the call policy, live calls can be
   * hours apart: a 1h write costs 2× input and rarely hits then, so the loop may pass false.
   */
  cacheSystem?: boolean;
}

export interface EarnDecisionRecord extends DecisionRecord {
  mode: 'earning';
  /** Normalized adjustments parsed from the model output ({} when none or when the output was invalid). */
  adjustments: EarnAdjustments;
  adjustmentReason: string;
  /** hashObject of the ORIGINAL evaluation the prompt was built from. */
  evaluationHash: string;
  /** hashObject of the adjusted evaluation (null when no adjustment was applied). */
  adjustedEvaluationHash: string | null;
  /** The adjusted evaluation, for persistence and verify (null when none). */
  adjustedEvaluation: EarnEvaluation | null;
  /** Anonymized payloads only: displayed id → engine id for the ids that were rewritten. */
  candidateAliases?: Record<string, string>;
}

// ---------------------------------------------------------------------------------------------
// Pools a candidate deploys into (for excludePools)
// ---------------------------------------------------------------------------------------------

/** Pools that receive new liquidity under this candidate (HOLD/RESERVE/SH_HOLD/SH_EXIT deploy nowhere). */
export function poolsDeployedBy(c: EarnCandidate): PoolKey[] {
  const out: PoolKey[] = [];
  if (c.hu.kind === 'V2_RANGE' || c.hu.kind === 'V2_RANGE_ORDER') out.push('v2:9');
  if (c.hu.kind === 'V1_FULL') out.push('v1:160');
  if (c.sh.kind === 'P2_RANGE') out.push('v2:2');
  if (c.sh.kind === 'V156_FULL') out.push('v1:156');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Payload index for the citedFigures soft check (earning payload shape)
// ---------------------------------------------------------------------------------------------

interface PayloadIndex {
  named: Map<string, number>;
  values: number[];
}

function indexEarnPayload(user: string): PayloadIndex {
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
  if (pol?.limits) for (const [k, v] of Object.entries(pol.limits)) walk(v, `policy.${k}`);
  const pot = d.pot as { positionCols?: unknown; positions?: unknown } | undefined;
  if (pot && Array.isArray(pot.positionCols) && Array.isArray(pot.positions)) {
    const pc = (pot.positionCols as unknown[]).map(String);
    for (const row of pot.positions as unknown[]) {
      if (!Array.isArray(row)) continue;
      row.forEach((cell, i) => {
        if (typeof cell === 'number' && Number.isFinite(cell) && pc[i]) named.set(`pot.${String(row[0])}.${pc[i]}`, cell);
      });
    }
  }
  const cols = Array.isArray(d.candidateCols) ? (d.candidateCols as unknown[]).map(String) : [];
  if (Array.isArray(d.candidates)) {
    for (const row of d.candidates as unknown[]) {
      if (!Array.isArray(row)) continue;
      const id = String(row[0]);
      row.forEach((cell, i) => {
        const col = cols[i];
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          values.push(cell);
          if (col) named.set(`${id}.${col}`, cell);
        } else if (col === 'pools' && Array.isArray(cell)) {
          for (const pc of cell as unknown[]) {
            if (!Array.isArray(pc)) continue;
            const [label, tir, share] = pc as [unknown, unknown, unknown];
            if (typeof tir === 'number') {
              values.push(tir);
              named.set(`${id}.${String(label)}.timeInRange`, tir);
            }
            if (typeof share === 'number') {
              values.push(share);
              named.set(`${id}.${String(label)}.shareOfActiveL`, share);
            }
          }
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
    const expected = idx.named.get(name);
    if (expected !== undefined) {
      if (!near(expected, value)) warnings.push(`CITED_MISMATCH: ${name}=${value} but input has ${expected}`);
    } else if (!idx.values.some((v) => near(v, value))) {
      warnings.push(`CITED_UNKNOWN: ${name}=${value} does not appear in the input`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// Semantic validation (pure; exported for tests and verify)
// ---------------------------------------------------------------------------------------------

export interface ValidateEarnOptions {
  /** Engine ids shown to the model (vetted set of the ORIGINAL evaluation). */
  shownIds: ReadonlySet<string>;
  /** Displayed id → engine id (anonymized payloads). Identity when absent. */
  aliasToId?: ReadonlyMap<string, string>;
  /** The adjusted evaluation when the decision carries non-default adjustments. */
  adjusted?: EarnEvaluation | null;
  tolerance?: DecisionTolerance;
  /** Rendered user payload for the citedFigures soft check. */
  payload?: string;
}

function resolveId(wanted: string, original: EarnEvaluation, aliasToId: ReadonlyMap<string, string> | undefined): string | undefined {
  const known = new Set<string>([...original.candidates.map((c) => c.id), ...original.scores.map((s) => s.candidateId), original.holdId]);
  if (aliasToId?.has(wanted)) return aliasToId.get(wanted);
  if (known.has(wanted)) return wanted;
  const lower = wanted.toLowerCase();
  if (aliasToId) for (const [a, id] of aliasToId) if (a.toLowerCase() === lower) return id;
  return [...known].find((id) => id.toLowerCase() === lower);
}

export function validateEarnDecision(decision: EarnDecision, original: EarnEvaluation, opts: ValidateEarnOptions): SemanticCheck {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const adjusted = opts.adjusted ?? null;
  const target = adjusted ?? original;
  const tag = adjusted ? ' (adjusted)' : '';
  const scoreById = new Map<string, EarnCandidateScore>();
  for (const s of target.scores) scoreById.set(s.candidateId, s);

  const wanted = decision.candidateId.trim();
  const canonicalId = resolveId(wanted, original, opts.aliasToId);

  if (hasAdjustments(decision.adjustments) && !adjusted) reasons.push('ADJUSTED_EVALUATION_MISSING: adjustments requested but no adjusted evaluation was provided');
  if (adjusted && adjusted.holdId !== original.holdId) {
    reasons.push(`ADJUSTED_EVALUATION_MISMATCH: adjusted holdId ${adjusted.holdId} differs from ${original.holdId}`);
  }
  if (adjusted && hashObject(normalizeAdjustments(adjusted.adjustments)) !== hashObject(normalizeAdjustments(decision.adjustments))) {
    warnings.push('ADJUSTMENTS_NOT_REFLECTED: the adjusted evaluation does not report the requested adjustments');
  }

  if (!canonicalId) {
    reasons.push(`UNKNOWN_CANDIDATE: "${wanted.slice(0, EARN_LIMITS.candidateIdMax)}" is not an engine candidate`);
  } else if (decision.action === 'HOLD') {
    if (canonicalId !== original.holdId) reasons.push(`HOLD_CANDIDATE_MISMATCH: action HOLD requires candidateId ${original.holdId}, got ${canonicalId}`);
  } else if (reasons.length === 0) {
    const tolUsd = Math.max(0, opts.tolerance?.scoreUsd ?? (Number.isFinite(target.noiseUsd) ? target.noiseUsd : 0));
    const requireBuffer = opts.tolerance?.requireBuffer ?? true;
    const blocking = new Set(opts.tolerance?.blockingFlags ?? BLOCKING_FLAGS);
    const cand = original.candidates.find((c) => c.id === canonicalId);
    const excluded = new Set(decision.adjustments.excludePools ?? []);
    const hitPools = cand ? poolsDeployedBy(cand).filter((p) => excluded.has(p)) : [];
    const row = scoreById.get(canonicalId);
    const holdScore = scoreById.get(target.holdId)?.score;
    const best = scoreById.get(target.bestId);
    if (canonicalId === original.holdId) reasons.push(`EXECUTE_HOLD: EXECUTE cannot target the HOLD candidate ${original.holdId}`);
    else if (!opts.shownIds.has(canonicalId)) reasons.push(`NOT_VETTED: ${canonicalId} was not among the candidates presented`);
    else if (hitPools.length > 0) reasons.push(`EXCLUDED_POOL: ${canonicalId} deploys into excluded ${hitPools.join(', ')}`);
    else if (!row || !row.feasible || !Number.isFinite(row.score)) reasons.push(`INFEASIBLE${tag}: ${canonicalId}${row?.infeasibleReason ? ` (${row.infeasibleReason})` : ''}`);
    else {
      if (canonicalId !== target.bestId) {
        if (!best || !best.feasible || !Number.isFinite(best.score)) {
          reasons.push(`ENGINE_BEST_UNAVAILABLE${tag}: cannot compare ${canonicalId} with engine best ${target.bestId}`);
        } else if (row.score < best.score - tolUsd) {
          reasons.push(
            `BELOW_TOLERANCE${tag}: ${canonicalId} score ${row.score.toFixed(4)} < best ${target.bestId} score ${best.score.toFixed(4)} - tolerance ${tolUsd.toFixed(4)}`,
          );
        }
      }
      if (requireBuffer) {
        const h = holdScore ?? 0;
        if (holdScore === undefined) warnings.push('HOLD_SCORE_MISSING: treated as 0 for the buffer check');
        if (!(row.score - h > target.bufferUsd)) {
          reasons.push(`NO_EDGE_OVER_HOLD${tag}: ${canonicalId} beats HOLD by ${(row.score - h).toFixed(4)} USD, not above buffer ${target.bufferUsd}`);
        }
      }
      const raised = decision.anomalyFlags.filter((f) => blocking.has(f));
      if (raised.length) reasons.push(`BLOCKING_FLAG: EXECUTE while flagging ${raised.join(', ')}`);
      if (Object.keys(decision.citedFigures).length === 0) warnings.push('NO_CITED_FIGURES: EXECUTE without cited figures');
    }
  }
  if (opts.payload !== undefined) warnings.push(...checkCitedFigures(decision.citedFigures, indexEarnPayload(opts.payload)));
  const out: SemanticCheck = { ok: reasons.length === 0, reasons, warnings };
  if (canonicalId) out.canonicalId = canonicalId;
  return out;
}

/** verify helper: the normalized adjustments encoded in a stored raw model output (null when it does not parse). */
export function adjustmentsFromRawOutput(rawText: string): EarnAdjustments | null {
  const json = parseJsonLoose(rawText);
  if (json === null) return null;
  const parsed = parseEarnDecision(json);
  return parsed.ok ? parsed.decision.adjustments : null;
}

// ---------------------------------------------------------------------------------------------
// decideEarn()
// ---------------------------------------------------------------------------------------------

function holdOutput(evaluation: EarnEvaluation, reasons: string[], flags: string[]): DecisionOutput {
  const first = reasons[0] ?? 'no valid decision';
  return {
    action: 'HOLD',
    candidateId: evaluation.holdId,
    justification: `Automatic HOLD: the decision step did not produce a valid decision (${first}).`.slice(0, EARN_LIMITS.justificationMax),
    riskNotes: reasons.slice(0, EARN_LIMITS.riskNotesMax).map((r) => r.slice(0, EARN_LIMITS.riskNoteLenMax)),
    anomalyFlags: flags.slice(0, EARN_LIMITS.anomalyFlagsMax),
    citedFigures: {},
  };
}

const cloneAdjustments = (a: EarnAdjustments): EarnAdjustments => ({ ...a, ...(a.excludePools ? { excludePools: [...a.excludePools] } : {}) });

/** Run the earning-mode decision step. Never throws for provider/validation problems: returns a HOLD record instead. */
export async function decideEarn(args: DecideEarnArgs): Promise<EarnDecisionRecord> {
  const { evaluation, context, provider } = args;
  const prompt = buildEarnPrompt(evaluation, context, { maxCandidates: args.maxCandidates ?? MAX_EARN_PROMPT_CANDIDATES });
  const { system, user, shownIds, aliasToId } = prompt;
  const promptHash = sha256Hex(system + user);
  const engineChoiceId = evaluation.recommendation === 'SWITCH' ? evaluation.bestId : evaluation.holdId;
  const budget = args.budget ?? (args.db && args.dailyBudgetUsd !== undefined ? new LlmBudget(args.db, { dailyCapUsd: args.dailyBudgetUsd }) : null);

  let adjustments: EarnAdjustments = {};
  let adjustmentReason = '';
  let adjusted: EarnEvaluation | null = null;
  const reevaluated = new Map<string, EarnEvaluation>();

  const run = await runDecisionCalls<EarnDecision>({
    system,
    user,
    jsonSchema: EARN_DECISION_JSON_SCHEMA,
    promptHash,
    provider,
    fallbackProvider: args.fallbackProvider ?? null,
    budget,
    ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.cacheSystem !== undefined ? { cacheSystem: args.cacheSystem } : {}),
    accept: (json) => {
      const parsed = parseEarnDecision(json);
      if (!parsed.ok) return { ok: false, reasons: [`SCHEMA: ${parsed.issues.join('; ')}`], warnings: [], flags: [] };
      let decision = parsed.decision;
      const flags = decision.anomalyFlags;
      const warnings: string[] = [];
      adjustments = decision.adjustments;
      adjustmentReason = decision.adjustmentReason;
      adjusted = null;
      if (hasAdjustments(adjustments)) {
        if (!adjustmentReason) warnings.push('ADJUSTMENT_WITHOUT_REASON: adjustments given without adjustmentReason');
        const key = hashObject(adjustments);
        const cached = reevaluated.get(key);
        if (cached) adjusted = cached;
        else {
          try {
            adjusted = args.reevaluate(cloneAdjustments(adjustments));
            reevaluated.set(key, adjusted);
          } catch (e) {
            return { ok: false, reasons: [`REEVALUATE_FAILED: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`], warnings, flags };
          }
        }
      }
      const check = validateEarnDecision(decision, evaluation, {
        shownIds,
        aliasToId,
        adjusted,
        payload: user,
        ...(args.tolerance ? { tolerance: args.tolerance } : {}),
      });
      warnings.push(...check.warnings);
      if (!check.ok) return { ok: false, reasons: check.reasons, warnings, flags };
      if (check.canonicalId) decision = { ...decision, candidateId: check.canonicalId };
      return { ok: true, decision, warnings, flags };
    },
  });

  const ok = run.decision !== null;
  const output: DecisionOutput = run.decision
    ? {
        action: run.decision.action,
        candidateId: run.decision.candidateId,
        justification: run.decision.justification,
        riskNotes: run.decision.riskNotes,
        anomalyFlags: run.decision.anomalyFlags,
        citedFigures: run.decision.citedFigures,
      }
    : holdOutput(evaluation, run.reasons, run.modelFlags);
  const source: DecisionRecord['source'] = run.decision ? (run.source ?? 'llm') : 'fallback-hold';
  const adjustedEvaluation = adjusted as EarnEvaluation | null;

  const record: EarnDecisionRecord = {
    output,
    source,
    provider: run.provider,
    model: run.model,
    promptHash,
    outputHash: sha256Hex(run.rawText),
    usage: run.usage,
    costUsd: run.costUsd,
    latencyMs: run.latencyMs,
    validation: { ok, reasons: run.reasons, warnings: run.warnings },
    engineBestId: evaluation.bestId,
    engineChoiceId,
    agreedWithEngine: output.candidateId === engineChoiceId,
    rawText: run.rawText,
    stopReason: run.stopReason,
    prompt: { system, user },
    calls: run.calls,
    mode: 'earning',
    adjustments: normalizeAdjustments(adjustments),
    adjustmentReason,
    evaluationHash: hashObject(evaluation),
    adjustedEvaluationHash: adjustedEvaluation ? hashObject(adjustedEvaluation) : null,
    adjustedEvaluation,
  };
  const rewritten: Record<string, string> = {};
  for (const [a, id] of aliasToId) if (a !== id) rewritten[a] = id;
  if (Object.keys(rewritten).length > 0) record.candidateAliases = rewritten;
  return record;
}
