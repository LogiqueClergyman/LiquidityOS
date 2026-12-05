import { describe, expect, it } from 'vitest';
import {
  estimateDecisionCost,
  estimateLlmCost,
  estimateTokens4,
  formatLlmCostLine,
  llmCostLine,
  measurePrompt,
  MIN_CACHEABLE_PREFIX_TOKENS,
  TYPICAL_PROMPT_SIZES,
} from '../../src/agent/cost.ts';
import { buildEarnPrompt, EARN_SYSTEM_PROMPT } from '../../src/agent/prompt-earn.ts';
import { buildUserPayload, SYSTEM_PROMPT } from '../../src/agent/prompt.ts';
import { makeContext, makeEvaluation } from './fixtures.ts';
import { makeEarnContext, makeEarnEvaluation } from './earn-fixtures.ts';

describe('estimateLlmCost arithmetic', () => {
  it('Sonnet 5.5: hit/miss mix with a cached system prefix', () => {
    // I = 3000 (P = 2400 cached + 600 dynamic), O = 300, h = 0.75
    const e = estimateLlmCost({ calls: 100, model: 'claude-sonnet-5-5', avgInputTokens: 3000, avgOutputTokens: 300, cacheHitRate: 0.75, cachedPrefixTokens: 2400 });
    const hit = (600 * 2 + 2400 * 0.1 + 300 * 10) / 1e6; // 0.00444
    const miss = (600 * 2 + 2400 * 4 + 300 * 10) / 1e6; // 0.0138
    expect(e.perCallHitUsd).toBeCloseTo(hit, 12);
    expect(e.perCallMissUsd).toBeCloseTo(miss, 12);
    expect(e.perCallUsd).toBeCloseTo(0.75 * hit + 0.25 * miss, 12);
    expect(e.totalUsd).toBeCloseTo(100 * (0.75 * hit + 0.25 * miss), 10);
    expect(e.priced).toBe(true);
    expect(e.usageHit).toEqual({ inputTokens: 600, outputTokens: 300, cacheReadTokens: 2400, cacheWriteTokens: 0 });
    expect(e.usageMiss).toEqual({ inputTokens: 600, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 2400 });
  });

  it('Haiku 5.5 without caching; prefix below the cache minimum is not cached', () => {
    const e = estimateLlmCost({ calls: 10, model: 'claude-haiku-5-5', avgInputTokens: 2000, avgOutputTokens: 200, cacheHitRate: 1 });
    expect(e.perCallUsd).toBeCloseTo((2000 * 0.1 + 200 * 0.5) / 1e6, 12);
    expect(e.notes.join(' ')).toMatch(/no prompt caching/);
    const small = estimateLlmCost({ calls: 1, model: 'claude-haiku-5-5', avgInputTokens: 2000, avgOutputTokens: 200, cacheHitRate: 1, cachedPrefixTokens: MIN_CACHEABLE_PREFIX_TOKENS - 1 });
    expect(small.perCallUsd).toBeCloseTo(e.perCallUsd, 15);
    expect(small.notes.join(' ')).toMatch(/below the 512-token cache minimum/);
  });

  it('clamps nonsense inputs; unpriced models report $?', () => {
    const e = estimateLlmCost({ calls: -5, model: 'claude-sonnet-5-5', avgInputTokens: 1000, avgOutputTokens: 100, cacheHitRate: 7, cachedPrefixTokens: 600 });
    expect(e.calls).toBe(0);
    expect(e.totalUsd).toBe(0);
    expect(e.perCallUsd).toBeCloseTo(e.perCallHitUsd, 15); // h clamped to 1
    const u = estimateLlmCost({ calls: 3, model: 'some/unknown-model', avgInputTokens: 1000, avgOutputTokens: 100, cacheHitRate: 0 });
    expect(u.priced).toBe(false);
    expect(formatLlmCostLine(u)).toBe('3 calls ≈ $? on some/unknown-model');
    const p = estimateLlmCost({ calls: 3, model: 'some/unknown-model', avgInputTokens: 1000, avgOutputTokens: 100, cacheHitRate: 0, priceOverride: { inputPerMTok: 1, outputPerMTok: 2 } });
    expect(p.totalUsd).toBeCloseTo(3 * (1000 * 1 + 100 * 2) / 1e6, 12);
  });

  it('formats "N calls ≈ $X on <model>"', () => {
    const e = estimateLlmCost({ calls: 120, model: 'claude-sonnet-5-5', avgInputTokens: 3000, avgOutputTokens: 300, cacheHitRate: 0.9, cachedPrefixTokens: 2400 });
    expect(formatLlmCostLine(e)).toBe(`120 calls ≈ $${e.totalUsd.toFixed(2)} on claude-sonnet-5-5`);
    const tiny = estimateLlmCost({ calls: 1, model: 'claude-haiku-5-5', avgInputTokens: 3000, avgOutputTokens: 300, cacheHitRate: 0.9, cachedPrefixTokens: 2400 });
    expect(formatLlmCostLine(tiny)).toMatch(/^1 calls ≈ \$0\.\d{4} on claude-haiku-5-5$/);
    expect(llmCostLine({ mode: 'earning', calls: 37, model: 'claude-sonnet-5-5' })).toBe(formatLlmCostLine(estimateDecisionCost({ mode: 'earning', calls: 37, model: 'claude-sonnet-5-5' })));
    expect(llmCostLine({ mode: 'base', calls: 0, model: 'claude-sonnet-5-5' })).toBe('0 calls ≈ $0 on claude-sonnet-5-5');
  });
});

describe('measured prompt sizes (chars/4)', () => {
  it('TYPICAL_PROMPT_SIZES matches the fixtures', () => {
    const base = measurePrompt(SYSTEM_PROMPT, buildUserPayload(makeEvaluation(), makeContext()));
    const earnP = buildEarnPrompt(makeEarnEvaluation(), makeEarnContext());
    const earn = measurePrompt(earnP.system, earnP.user);
    expect(TYPICAL_PROMPT_SIZES.base.systemChars).toBe(base.systemChars);
    expect(TYPICAL_PROMPT_SIZES.base.userChars).toBe(base.userChars);
    expect(TYPICAL_PROMPT_SIZES.earning.systemChars).toBe(EARN_SYSTEM_PROMPT.length);
    expect(Math.abs(TYPICAL_PROMPT_SIZES.earning.userChars - earn.userChars) / earn.userChars).toBeLessThan(0.1);
    expect(earnP.shown).toHaveLength(8);
    expect(earn.systemTokens).toBe(estimateTokens4(EARN_SYSTEM_PROMPT));
    expect(earn.systemTokens).toBeGreaterThan(MIN_CACHEABLE_PREFIX_TOKENS); // cacheable
    expect(base.systemTokens).toBeGreaterThan(MIN_CACHEABLE_PREFIX_TOKENS);
    console.log(
      `[prompt sizes] base: system ${base.systemChars} chars / ${base.systemTokens} tok, user ${base.userChars} chars / ${base.userTokens} tok; ` +
        `earning (8 candidates): system ${earn.systemChars} chars / ${earn.systemTokens} tok, user ${earn.userChars} chars / ${earn.userTokens} tok`,
    );
  });

  it('per-call estimates for the typical prompts (cached system prompt)', () => {
    const lines: string[] = [];
    for (const mode of ['base', 'earning'] as const) {
      for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) {
        const hit = estimateDecisionCost({ mode, calls: 1, model, cacheHitRate: 1 });
        const mix = estimateDecisionCost({ mode, calls: 100, model });
        expect(hit.perCallUsd).toBeGreaterThan(0);
        expect(mix.perCallUsd).toBeGreaterThanOrEqual(hit.perCallUsd);
        lines.push(`${mode}/${model}: $${hit.perCallUsd.toFixed(5)}/call cached, ${formatLlmCostLine(mix)} (90% hits)`);
      }
    }
    const sonnetEarn = estimateDecisionCost({ mode: 'earning', calls: 1, model: 'claude-sonnet-5-5', cacheHitRate: 1 });
    const haikuEarn = estimateDecisionCost({ mode: 'earning', calls: 1, model: 'claude-haiku-5-5', cacheHitRate: 1 });
    // Sonnet input/output prices are 20× Haiku's, cache reads 10× → the cached ratio lies in between
    const ratio = sonnetEarn.perCallUsd / haikuEarn.perCallUsd;
    expect(ratio).toBeGreaterThan(10);
    expect(ratio).toBeLessThan(20);
    console.log(`[llm cost] ${lines.join(' | ')}`);
  });
});
