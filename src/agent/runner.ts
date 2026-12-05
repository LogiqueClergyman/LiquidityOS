/**
 * Generic decision-step call loop: budget reservation → provider call → stop-reason / refusal checks →
 * caller-supplied acceptance (schema + semantics) → budget settle, with one optional fallback provider.
 *
 * This is a faithful generalization of the loop inside `decide()` (src/agent/decide.ts), which is left
 * untouched so base mode stays byte-identical. Earning mode (`decideEarn`) uses this runner. The rules are
 * the same: the stub needs no budget; a paid provider without a budget fails closed; a budget denial or a
 * retryable provider error moves on to the fallback provider; refusals, truncations and invalid outputs
 * are NOT retried on another model (research/05 §5.6); a timed-out call keeps its reservation as cost.
 */
import { sha256Hex } from '../lib/hash.ts';
import type { LlmBudget, LlmCallStatus } from './budget.ts';
import type { DecisionCallLog } from './decide.ts';
import { estimateTokens, worstCaseCostUsd } from './llm/pricing.ts';
import { addUsage, emptyUsage, LlmProviderError, parseJsonLoose, type LlmProvider, type LlmProviderName, type LlmRequest, type LlmResult, type LlmUsage } from './llm/types.ts';

export type AcceptResult<D> =
  | { ok: true; decision: D; warnings: string[]; flags: string[] }
  | { ok: false; reasons: string[]; warnings: string[]; flags: string[] };

export interface RunnerSpec<D> {
  system: string;
  user: string;
  jsonSchema: object;
  promptHash: string;
  provider: LlmProvider;
  fallbackProvider?: LlmProvider | null;
  budget: LlmBudget | null;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** Put the 1h cache breakpoint on the system prompt (default true, as in base decide()). */
  cacheSystem?: boolean;
  /**
   * Schema + semantic validation of the parsed JSON of one provider answer. `flags` are the model's own
   * anomaly flags (kept in a fallback HOLD). Exceptions are caught and treated as a rejection.
   */
  accept(json: unknown): AcceptResult<D>;
}

export interface RunnerResult<D> {
  /** The accepted decision, or null (→ the caller returns a fallback HOLD). */
  decision: D | null;
  source: 'llm' | 'stub' | null;
  reasons: string[];
  warnings: string[];
  modelFlags: string[];
  calls: DecisionCallLog[];
  usage: LlmUsage;
  costUsd: number;
  latencyMs: number;
  rawText: string;
  stopReason: string | null;
  provider: LlmProviderName;
  model: string;
}

const OK_STOP_REASONS = new Set(['end_turn', 'stop']);
const TRUNCATED_STOP_REASONS = new Set(['max_tokens', 'length', 'model_context_window_exceeded']);

function errorOf(e: unknown): LlmProviderError {
  if (e instanceof LlmProviderError) return e;
  return new LlmProviderError(e instanceof Error ? e.message : String(e), { kind: 'bad_response' });
}

/** Run the call loop. Never throws for provider/validation problems. */
export async function runDecisionCalls<D>(spec: RunnerSpec<D>): Promise<RunnerResult<D>> {
  const { system, user, promptHash, budget } = spec;
  const providers = [spec.provider, ...(spec.fallbackProvider ? [spec.fallbackProvider] : [])];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const calls: DecisionCallLog[] = [];
  let usage = emptyUsage();
  let totalCost = 0;
  let totalLatency = 0;
  let rawText = '';
  let stopReason: string | null = null;
  let lastProvider: LlmProviderName = spec.provider.name;
  let lastModel = spec.provider.model;
  let modelFlags: string[] = [];

  const settle = (token: string | null, usd: number, meta: Parameters<LlmBudget['settle']>[2]): void => {
    if (!token || !budget) return;
    try {
      budget.settle(token, usd, meta);
    } catch (e) {
      warnings.push(`BUDGET_SETTLE_FAILED: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const result = (decision: D | null, source: 'llm' | 'stub' | null): RunnerResult<D> => ({
    decision,
    source,
    reasons: [...reasons],
    warnings: [...warnings],
    modelFlags,
    calls,
    usage,
    costUsd: totalCost,
    latencyMs: totalLatency,
    rawText,
    stopReason,
    provider: lastProvider,
    model: lastModel,
  });

  for (let i = 0; i < providers.length; i += 1) {
    const p = providers[i];
    if (!p) continue;
    const hasNext = i < providers.length - 1;
    const maxOut = spec.maxOutputTokens ?? p.recommendedMaxOutputTokens ?? 2048;
    const req: LlmRequest = { system, user, jsonSchema: spec.jsonSchema, maxOutputTokens: maxOut, cacheSystem: spec.cacheSystem ?? true };
    if (spec.timeoutMs !== undefined) req.timeoutMs = spec.timeoutMs;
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
    let res: LlmResult;
    try {
      res = await p.complete(req);
    } catch (e) {
      const err = errorOf(e);
      const latencyMs = Date.now() - t0;
      totalLatency += latencyMs;
      const billed = err.mayHaveBilled && token && budget ? (budget.reservedUsd(token) ?? 0) : 0;
      totalCost += billed;
      const status: LlmCallStatus = err.kind === 'timeout' ? 'timeout' : 'error';
      settle(token, billed, { status, provider: p.name, model: p.model, latencyMs, promptHash, error: `${err.kind}: ${err.message}` });
      reasons.push(`PROVIDER_ERROR (${p.name}/${p.model}) ${err.kind}${err.status ? ` ${err.status}` : ''}: ${err.message.slice(0, 160)}`);
      calls.push({ provider: p.name, model: p.model, status, costUsd: billed, latencyMs, error: err.message.slice(0, 200) });
      if (err.retryable && hasNext) continue;
      break;
    }

    usage = addUsage(usage, res.usage);
    totalCost += res.costUsd;
    totalLatency += res.latencyMs;
    rawText = res.text;
    stopReason = res.stopReason;
    lastModel = res.model || p.model;
    if (res.priced === false && p.name !== 'stub') warnings.push(`UNPRICED_MODEL: ${lastModel} cost reported as 0 (set LLM_PRICE_* to price it)`);

    // 3. Stop reason / refusal, then acceptance.
    let status: LlmCallStatus = 'ok';
    const callReasons: string[] = [];
    let decision: D | undefined;
    if (res.refusal || res.stopReason === 'refusal') {
      status = 'refusal';
      callReasons.push(`REFUSAL${res.refusalDetail ? `: ${res.refusalDetail}` : ''}`);
    } else if (TRUNCATED_STOP_REASONS.has(res.stopReason)) {
      status = 'truncated';
      callReasons.push(`TRUNCATED: stop reason ${res.stopReason} (output treated as invalid)`);
    } else if (!OK_STOP_REASONS.has(res.stopReason)) {
      status = 'rejected';
      callReasons.push(`UNEXPECTED_STOP_REASON: ${res.stopReason}`);
    } else {
      const json = res.parsed ?? parseJsonLoose(res.text);
      if (json === null) {
        status = 'rejected';
        callReasons.push('INVALID_JSON: output is not a JSON object');
      } else {
        let acc: AcceptResult<D>;
        try {
          acc = spec.accept(json);
        } catch (e) {
          acc = { ok: false, reasons: [`VALIDATION_ERROR: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`], warnings: [], flags: [] };
        }
        warnings.push(...acc.warnings);
        if (acc.flags.length) modelFlags = acc.flags;
        if (acc.ok) decision = acc.decision;
        else {
          status = 'rejected';
          callReasons.push(...acc.reasons);
        }
      }
    }

    settle(token, res.costUsd, {
      status,
      provider: p.name,
      model: lastModel,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      cacheReadTokens: res.usage.cacheReadTokens,
      cacheWriteTokens: res.usage.cacheWriteTokens,
      latencyMs: res.latencyMs,
      promptHash,
      outputHash: sha256Hex(res.text),
      ...(callReasons.length ? { error: callReasons.join('; ') } : {}),
    });
    calls.push({ provider: p.name, model: lastModel, status, costUsd: res.costUsd, latencyMs: res.latencyMs, stopReason: res.stopReason });

    if (status === 'ok' && decision !== undefined) return result(decision, p.name === 'stub' ? 'stub' : 'llm');
    reasons.push(...callReasons);
    break;
  }

  if (reasons.length === 0) reasons.push('NO_PROVIDER_RESULT');
  return result(null, null);
}
