/**
 * LLM cost estimator for the replay harness and reports ("N calls ≈ $X on <model>").
 *
 * Per call, with I = prompt tokens (system + user), P = cacheable static prefix (the system prompt; the
 * 1h cache breakpoint sits on it), O = output tokens and h = cache hit rate (share of calls that READ the
 * prefix from cache; the others WRITE it with the 1h TTL):
 *   hit  = (I − P)·input + P·cacheRead  + O·output
 *   miss = (I − P)·input + P·cacheWrite1h + O·output
 *   perCall = h·hit + (1 − h)·miss         total = calls · perCall
 * Prices from src/agent/llm/pricing.ts (computeCost). A prefix below the 512-token cache minimum of the
 * 5.5 models is not cached (research/05 §1.2). Token estimates here use chars/4 (typical English/JSON);
 * the budget reservation keeps its conservative chars/3 (pricing.estimateTokens).
 *
 * Output tokens: the decision JSON only. Sonnet 5.5 runs with thinking `between_tools` and Haiku 5.5 with
 * thinking disabled; a single structured call without tools produces no thinking tokens, so
 * avgOutputTokens ≈ the visible JSON (~250–350 tokens). Pass a larger value to model thinking.
 */
import { computeCost, type PriceOverride } from './llm/pricing.ts';
import type { LlmUsage } from './llm/types.ts';
import { EARN_SYSTEM_PROMPT } from './prompt-earn.ts';
import { SYSTEM_PROMPT } from './prompt.ts';

/** Minimum cacheable prefix on Opus/Sonnet/Haiku 5.5 (research/05 §1.2). */
export const MIN_CACHEABLE_PREFIX_TOKENS = 512;

/** Harness token estimate: chars / 4. */
export function estimateTokens4(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface PromptSize {
  systemChars: number;
  userChars: number;
  systemTokens: number;
  userTokens: number;
  totalTokens: number;
}

export function measurePrompt(system: string, user: string): PromptSize {
  const systemTokens = estimateTokens4(system);
  const userTokens = estimateTokens4(user);
  return { systemChars: system.length, userChars: user.length, systemTokens, userTokens, totalTokens: systemTokens + userTokens };
}

/**
 * Typical prompt sizes. System prompts are measured from the actual constants; user payload sizes were
 * measured on the synthetic test fixtures (base: tests/agent/fixtures.ts makeEvaluation, 8 candidates;
 * earning: tests/agent/earn-fixtures.ts, 8 candidates) and are re-checked by tests/agent/cost.test.ts.
 */
export const TYPICAL_PROMPT_SIZES: Readonly<Record<'base' | 'earning', { systemChars: number; userChars: number; outputTokens: number }>> = Object.freeze({
  base: { systemChars: SYSTEM_PROMPT.length, userChars: 1649, outputTokens: 300 },
  earning: { systemChars: EARN_SYSTEM_PROMPT.length, userChars: 2661, outputTokens: 340 },
});

export interface LlmCostInput {
  calls: number;
  model: string;
  /** Prompt tokens per call (system + user). */
  avgInputTokens: number;
  avgOutputTokens: number;
  /** Share (0..1) of calls that read the cached prefix; the rest write it (1h TTL). */
  cacheHitRate: number;
  /** Tokens of the cacheable static prefix (system prompt). Default 0 (no caching). */
  cachedPrefixTokens?: number;
  priceOverride?: PriceOverride;
}

export interface LlmCostEstimate {
  model: string;
  calls: number;
  priced: boolean;
  perCallUsd: number;
  perCallHitUsd: number;
  perCallMissUsd: number;
  totalUsd: number;
  usageHit: LlmUsage;
  usageMiss: LlmUsage;
  notes: string[];
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const nonNeg = (x: number | undefined): number => (x !== undefined && Number.isFinite(x) && x > 0 ? x : 0);

export function estimateLlmCost(i: LlmCostInput): LlmCostEstimate {
  const notes: string[] = [];
  const calls = Math.max(0, Math.floor(nonNeg(i.calls)));
  const input = nonNeg(i.avgInputTokens);
  const out = nonNeg(i.avgOutputTokens);
  const h = clamp01(i.cacheHitRate);
  let prefix = Math.min(nonNeg(i.cachedPrefixTokens), input);
  if (prefix > 0 && prefix < MIN_CACHEABLE_PREFIX_TOKENS) {
    notes.push(`cached prefix ${prefix} tokens is below the ${MIN_CACHEABLE_PREFIX_TOKENS}-token cache minimum: not cached`);
    prefix = 0;
  }
  if (prefix === 0) notes.push('no prompt caching assumed');
  const usageHit: LlmUsage = { inputTokens: input - prefix, outputTokens: out, cacheReadTokens: prefix, cacheWriteTokens: 0 };
  const usageMiss: LlmUsage = { inputTokens: input - prefix, outputTokens: out, cacheReadTokens: 0, cacheWriteTokens: prefix };
  const hit = computeCost(i.model, usageHit, i.priceOverride);
  const miss = computeCost(i.model, usageMiss, i.priceOverride);
  if (!hit.priced) notes.push(`model ${i.model} is not in the price table: cost reported as 0`);
  const perCallUsd = prefix > 0 ? h * hit.usd + (1 - h) * miss.usd : hit.usd;
  return {
    model: i.model,
    calls,
    priced: hit.priced,
    perCallUsd,
    perCallHitUsd: hit.usd,
    perCallMissUsd: miss.usd,
    totalUsd: perCallUsd * calls,
    usageHit,
    usageMiss,
    notes,
  };
}

export interface DecisionCostInput {
  mode: 'base' | 'earning';
  calls: number;
  model: string;
  /** Default 0.9: replays issue calls back to back, so the 1h cache almost always hits. Live: measure. */
  cacheHitRate?: number;
  avgOutputTokens?: number;
  /** Measured user-payload chars (default: TYPICAL_PROMPT_SIZES). */
  userChars?: number;
  priceOverride?: PriceOverride;
}

/** Estimate with the typical (or measured) prompt sizes of a mode. */
export function estimateDecisionCost(i: DecisionCostInput): LlmCostEstimate {
  const t = TYPICAL_PROMPT_SIZES[i.mode];
  const systemTokens = Math.ceil(t.systemChars / 4);
  const userTokens = Math.ceil(nonNeg(i.userChars ?? t.userChars) / 4);
  return estimateLlmCost({
    calls: i.calls,
    model: i.model,
    avgInputTokens: systemTokens + userTokens,
    avgOutputTokens: i.avgOutputTokens ?? t.outputTokens,
    cacheHitRate: i.cacheHitRate ?? 0.9,
    cachedPrefixTokens: systemTokens,
    ...(i.priceOverride ? { priceOverride: i.priceOverride } : {}),
  });
}

function usd(x: number): string {
  if (x === 0) return '0';
  return x < 0.01 ? x.toFixed(4) : x < 100 ? x.toFixed(2) : x.toFixed(0);
}

/** "N calls ≈ $X on <model>" (unpriced models: "$?"). */
export function formatLlmCostLine(e: LlmCostEstimate): string {
  return `${e.calls} calls ≈ $${e.priced ? usd(e.totalUsd) : '?'} on ${e.model}`;
}

/** One call for the replay CLI: e.g. llmCostLine({ mode: 'earning', calls: 37, model: 'claude-sonnet-5-5' }). */
export function llmCostLine(i: DecisionCostInput): string {
  return formatLlmCostLine(estimateDecisionCost(i));
}
