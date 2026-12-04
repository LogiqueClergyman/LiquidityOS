import { describe, expect, it } from 'vitest';
import { LlmBudget } from '../../src/agent/budget.ts';
import { decide, validateDecision } from '../../src/agent/decide.ts';
import { AnthropicProvider } from '../../src/agent/llm/anthropic.ts';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { LlmProviderError } from '../../src/agent/llm/types.ts';
import { buildUserPayload, selectPromptCandidates, SYSTEM_PROMPT, SYSTEM_PROMPT_ANON } from '../../src/agent/prompt.ts';
import { parseDecision } from '../../src/agent/schema.ts';
import { sha256Hex } from '../../src/lib/hash.ts';
import { jsonResult, makeContext, makeEvaluation, makeHoldEvaluation, memDb, ScriptedProvider, wireDecision } from './fixtures.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function setup(cap = 3) {
  const db = memDb();
  const budget = new LlmBudget(db, { dailyCapUsd: cap, now: () => NOW });
  const rows = (): Array<Record<string, unknown>> => db.prepare('SELECT * FROM llm_calls ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>;
  return { db, budget, rows };
}

describe('decide() with the stub provider', () => {
  it('follows the engine on SWITCH, validates, and costs nothing', async () => {
    const evaluation = makeEvaluation();
    const context = makeContext();
    const rec = await decide({ evaluation, context, provider: new StubProvider() });
    expect(rec.source).toBe('stub');
    expect(rec.model).toBe('stub-engine');
    expect(rec.output.action).toBe('EXECUTE');
    expect(rec.output.candidateId).toBe('V2_W5_F100');
    expect(rec.output.justification).toMatch(/not an LLM/);
    expect(rec.output.citedFigures).toMatchObject({ 'V2_W5_F100.score': 3.2, 'HOLD.score': 0.5, 'V2_W5_F100.dHoldUsd': 2.7, 'engine.bufferUsd': 0.8 });
    expect(rec.validation.ok).toBe(true);
    expect(rec.validation.warnings.filter((w) => w.startsWith('CITED'))).toEqual([]);
    expect(rec.agreedWithEngine).toBe(true);
    expect(rec.costUsd).toBe(0);
    expect(rec.engineBestId).toBe('V2_W5_F100');
    // hashes per PRD §7
    expect(rec.prompt.system).toBe(SYSTEM_PROMPT);
    expect(rec.prompt.user).toBe(buildUserPayload(evaluation, context));
    expect(rec.promptHash).toBe(sha256Hex(SYSTEM_PROMPT + rec.prompt.user));
    expect(rec.outputHash).toBe(sha256Hex(rec.rawText));
  });

  it('holds when the engine recommends HOLD', async () => {
    const rec = await decide({ evaluation: makeHoldEvaluation(), context: makeContext(), provider: new StubProvider() });
    expect(rec.source).toBe('stub');
    expect(rec.output).toMatchObject({ action: 'HOLD', candidateId: 'HOLD' });
    expect(rec.output.justification).toMatch(/does not clear the 0.8 USD buffer/);
    expect(rec.agreedWithEngine).toBe(true);
    expect(rec.engineChoiceId).toBe('HOLD');
  });

  it('uses the anonymized system prompt for replay', async () => {
    const rec = await decide({ evaluation: makeEvaluation(), context: makeContext({ anonymize: true }), provider: new StubProvider() });
    expect(rec.prompt.system).toBe(SYSTEM_PROMPT_ANON);
    expect(rec.prompt.user).not.toMatch(/HBAR|USDC|2025/);
    expect(rec.output.candidateId).toBe('V2_W5_F100');
  });
});

describe('decide() validation → fallback HOLD', () => {
  const evaluation = makeEvaluation();
  const context = makeContext();

  async function run(decision: Record<string, unknown>, over: { tolerance?: { scoreUsd?: number }; maxCandidates?: number; evaluation?: typeof evaluation } = {}) {
    const s = setup();
    const provider = new ScriptedProvider([() => jsonResult(decision)]);
    const rec = await decide({
      evaluation: over.evaluation ?? evaluation,
      context,
      provider,
      budget: s.budget,
      ...(over.tolerance ? { tolerance: over.tolerance } : {}),
      ...(over.maxCandidates ? { maxCandidates: over.maxCandidates } : {}),
    });
    return { rec, ...s, provider };
  }

  it('accepts the engine best (source llm) and settles the budget with the actual cost', async () => {
    const { rec, rows, budget } = await run(wireDecision());
    expect(rec.source).toBe('llm');
    expect(rec.output).toMatchObject({ action: 'EXECUTE', candidateId: 'V2_W5_F100' });
    expect(rec.validation).toMatchObject({ ok: true, reasons: [] });
    expect(rec.costUsd).toBeGreaterThan(0);
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: 'ok', input_tokens: 1800, output_tokens: 220, prompt_hash: rec.promptHash, output_hash: rec.outputHash });
    expect(budget.spentToday()).toBeCloseTo(rec.costUsd, 12);
  });

  it('rejects an unknown candidate', async () => {
    const { rec, rows } = await run(wireDecision({ candidateId: 'V2_W7_F100' }));
    expect(rec.source).toBe('fallback-hold');
    expect(rec.output).toMatchObject({ action: 'HOLD', candidateId: 'HOLD' });
    expect(rec.validation.ok).toBe(false);
    expect(rec.validation.reasons.join(' ')).toMatch(/UNKNOWN_CANDIDATE/);
    expect(rec.output.riskNotes[0]).toMatch(/UNKNOWN_CANDIDATE/);
    expect(rows()[0]).toMatchObject({ status: 'rejected' });
    expect(rec.costUsd).toBeGreaterThan(0); // the call was still billed
  });

  it('rejects an infeasible candidate', async () => {
    const { rec } = await run(wireDecision({ candidateId: 'V2_W20_F50' }), { maxCandidates: 20 });
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/INFEASIBLE: V2_W20_F50 \(exceeds hot-account cap\)/);
  });

  it('rejects a real candidate that was not presented to the model', async () => {
    const { rec } = await run(wireDecision({ candidateId: 'V2_W20_F50' }));
    expect(rec.validation.reasons.join(' ')).toMatch(/NOT_VETTED/);
  });

  it('rejects an alternative below the score tolerance, accepts one within it', async () => {
    const below = await run(wireDecision({ candidateId: 'V2_W2_F100' }), { tolerance: { scoreUsd: 0.4 } });
    expect(below.rec.source).toBe('fallback-hold');
    expect(below.rec.validation.reasons.join(' ')).toMatch(/BELOW_TOLERANCE/);

    const within = await run(wireDecision({ candidateId: 'V2_W10_F100', citedFigures: [{ name: 'V2_W10_F100.score', value: 2.9 }] }), { tolerance: { scoreUsd: 0.4 } });
    expect(within.rec.source).toBe('llm');
    expect(within.rec.output.candidateId).toBe('V2_W10_F100');
    expect(within.rec.agreedWithEngine).toBe(false);
  });

  it('default tolerance is the engine noise estimate', async () => {
    // 2.9 ≥ 3.2 − 0.4 (noiseUsd) → accepted without an explicit tolerance
    const { rec } = await run(wireDecision({ candidateId: 'V2_W10_F100' }));
    expect(rec.source).toBe('llm');
  });

  it('enforces HOLD ⇔ holdId', async () => {
    const a = await run(wireDecision({ action: 'HOLD', candidateId: 'V2_W5_F100' }));
    expect(a.rec.validation.reasons.join(' ')).toMatch(/HOLD_CANDIDATE_MISMATCH/);
    const b = await run(wireDecision({ action: 'EXECUTE', candidateId: 'HOLD' }));
    expect(b.rec.validation.reasons.join(' ')).toMatch(/EXECUTE_HOLD/);
  });

  it('accepts a HOLD veto of an engine SWITCH', async () => {
    const { rec } = await run(
      wireDecision({ action: 'HOLD', candidateId: 'HOLD', justification: 'Holding: engine confidence is medium and the position was switched 360 minutes ago.', citedFigures: [] }),
    );
    expect(rec.source).toBe('llm');
    expect(rec.output.action).toBe('HOLD');
    expect(rec.agreedWithEngine).toBe(false);
  });

  it('cannot force a switch the engine does not support (edge below buffer)', async () => {
    const { rec } = await run(wireDecision(), { evaluation: makeHoldEvaluation() });
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/NO_EDGE_OVER_HOLD/);
  });

  it('rejects EXECUTE when the model itself raises a blocking flag', async () => {
    const { rec } = await run(wireDecision({ anomalyFlags: ['ORACLE_DIVERGENCE'] }));
    expect(rec.validation.reasons.join(' ')).toMatch(/BLOCKING_FLAG/);
    expect(rec.output.anomalyFlags).toEqual(['ORACLE_DIVERGENCE']); // caution is preserved in the HOLD
  });

  it('canonicalizes candidate id casing', async () => {
    const { rec } = await run(wireDecision({ candidateId: 'v2_w5_f100', action: 'execute' }));
    expect(rec.source).toBe('llm');
    expect(rec.output.candidateId).toBe('V2_W5_F100');
  });

  it('treats cited-figure mismatches as warnings only', async () => {
    const { rec } = await run(wireDecision({ citedFigures: [{ name: 'V2_W5_F100.score', value: 9.99 }, { name: 'made.up', value: 123456 }] }));
    expect(rec.source).toBe('llm');
    expect(rec.validation.warnings.join(' ')).toMatch(/CITED_MISMATCH: V2_W5_F100.score=9.99 but input has 3.2/);
    expect(rec.validation.warnings.join(' ')).toMatch(/CITED_UNKNOWN: made.up=123456/);
  });

  it('rejects schema violations (oversized justification) and invalid JSON', async () => {
    const big = await run(wireDecision({ justification: 'x'.repeat(601) }));
    expect(big.rec.source).toBe('fallback-hold');
    expect(big.rec.validation.reasons.join(' ')).toMatch(/SCHEMA: justification/);

    const s = setup();
    const p = new ScriptedProvider([() => jsonResult(null, { text: 'I think you should hold.' })]);
    const rec = await decide({ evaluation, context, provider: p, budget: s.budget });
    expect(rec.validation.reasons.join(' ')).toMatch(/INVALID_JSON/);
    expect(rec.rawText).toBe('I think you should hold.');
    expect(rec.outputHash).toBe(sha256Hex('I think you should hold.'));
  });
});

describe('decide() provider failures and budget', () => {
  const evaluation = makeEvaluation();
  const context = makeContext();

  it('refusal → HOLD, billed usage still settled, no retry on the fallback model', async () => {
    const s = setup();
    const primary = new ScriptedProvider([() => ({ ...jsonResult(null, { text: '', stopReason: 'refusal', refusal: true }), refusalDetail: 'reasoning_extraction' })]);
    const fallback = new ScriptedProvider([() => jsonResult(wireDecision())], { model: 'claude-haiku-5-5' });
    const rec = await decide({ evaluation, context, provider: primary, fallbackProvider: fallback, budget: s.budget });
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/REFUSAL: reasoning_extraction/);
    expect(fallback.calls).toBe(0);
    expect(s.rows()[0]).toMatchObject({ status: 'refusal' });
    expect(rec.costUsd).toBeGreaterThan(0);
  });

  it('truncation (max_tokens) is a failure even if the JSON parses', async () => {
    const s = setup();
    const p = new ScriptedProvider([() => jsonResult(wireDecision(), { stopReason: 'max_tokens' })]);
    const rec = await decide({ evaluation, context, provider: p, budget: s.budget });
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/TRUNCATED/);
    expect(s.rows()[0]).toMatchObject({ status: 'truncated' });
  });

  it('timeout → HOLD and the reservation is kept as the cost', async () => {
    const s = setup();
    const p = new ScriptedProvider([
      () => {
        throw new LlmProviderError('timed out', { kind: 'timeout', retryable: true, mayHaveBilled: true });
      },
    ]);
    const rec = await decide({ evaluation, context, provider: p, budget: s.budget });
    expect(rec.source).toBe('fallback-hold');
    const row = s.rows()[0] as Record<string, number | string>;
    expect(row.status).toBe('timeout');
    expect(row.actual_usd).toBe(row.reserved_usd);
    expect(Number(row.reserved_usd)).toBeGreaterThan(0);
    expect(rec.costUsd).toBe(row.reserved_usd);
  });

  it('non-retryable 4xx → HOLD at zero cost, fallback not tried', async () => {
    const s = setup();
    const p = new ScriptedProvider([
      () => {
        throw new LlmProviderError('Anthropic HTTP 400', { kind: 'http', status: 400 });
      },
    ]);
    const fb = new ScriptedProvider([() => jsonResult(wireDecision())], { model: 'claude-haiku-5-5' });
    const rec = await decide({ evaluation, context, provider: p, fallbackProvider: fb, budget: s.budget });
    expect(rec.source).toBe('fallback-hold');
    expect(rec.costUsd).toBe(0);
    expect(fb.calls).toBe(0);
    expect(s.rows()[0]).toMatchObject({ status: 'error', actual_usd: 0 });
  });

  it('retryable primary failure → one attempt on the fallback model', async () => {
    const s = setup();
    const p = new ScriptedProvider([
      () => {
        throw new LlmProviderError('Anthropic HTTP 529', { kind: 'http', status: 529, retryable: true });
      },
    ]);
    const fb = new ScriptedProvider([() => jsonResult(wireDecision(), { model: 'claude-haiku-5-5' })], { model: 'claude-haiku-5-5' });
    const rec = await decide({ evaluation, context, provider: p, fallbackProvider: fb, budget: s.budget });
    expect(rec.source).toBe('llm');
    expect(rec.model).toBe('claude-haiku-5-5');
    expect(rec.calls.map((c) => c.status)).toEqual(['error', 'ok']);
    expect(s.rows().map((r) => r.status)).toEqual(['error', 'ok']);
  });

  it('budget exhausted → HOLD without calling the provider', async () => {
    const s = setup(0.01); // below Sonnet's worst case for this prompt
    const p = new ScriptedProvider([() => jsonResult(wireDecision())]);
    const rec = await decide({ evaluation, context, provider: p, budget: s.budget });
    expect(p.calls).toBe(0);
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/BUDGET_EXHAUSTED/);
    expect(s.rows()[0]).toMatchObject({ status: 'denied', actual_usd: 0 });
    expect(s.budget.spentToday()).toBe(0);
  });

  it('a cheaper fallback model can still fit after the primary is denied', async () => {
    const s = setup(0.01);
    const p = new ScriptedProvider([() => jsonResult(wireDecision())]);
    const fb = new ScriptedProvider([() => jsonResult(wireDecision(), { model: 'claude-haiku-5-5' })], { model: 'claude-haiku-5-5' });
    const rec = await decide({ evaluation, context, provider: p, fallbackProvider: fb, budget: s.budget });
    expect(p.calls).toBe(0);
    expect(fb.calls).toBe(1);
    expect(rec.source).toBe('llm');
  });

  it('fails closed without a budget for a paid provider; db + dailyBudgetUsd also works', async () => {
    const p = new ScriptedProvider([() => jsonResult(wireDecision())]);
    const rec = await decide({ evaluation, context, provider: p });
    expect(p.calls).toBe(0);
    expect(rec.validation.reasons.join(' ')).toMatch(/NO_BUDGET/);

    const db = memDb();
    const rec2 = await decide({ evaluation, context, provider: p, db, dailyBudgetUsd: 3 });
    expect(rec2.source).toBe('llm');
    expect((db.prepare('SELECT COUNT(*) AS n FROM llm_calls').get() as { n: number }).n).toBe(1);
  });

  it('end-to-end through the real AnthropicProvider with a mocked fetch', async () => {
    const s = setup();
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'msg_e2e',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: JSON.stringify(wireDecision()), citations: null }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          stop_details: null,
          container: null,
          diagnostics: null,
          usage: { input_tokens: 1200, output_tokens: 250, cache_creation_input_tokens: 0, cache_read_input_tokens: 1400, cache_creation: null, output_tokens_details: null },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const provider = new AnthropicProvider({ apiKey: 'test-key-not-real', fetch: fakeFetch });
    const rec = await decide({ evaluation, context, provider, budget: s.budget });
    expect(rec.source).toBe('llm');
    expect(rec.provider).toBe('anthropic');
    expect(rec.output.candidateId).toBe('V2_W5_F100');
    // 1200×2 + 1400×0.10 + 250×10 = 5040 → $0.00504
    expect(rec.costUsd).toBeCloseTo(0.00504, 10);
    expect(s.rows()[0]).toMatchObject({ status: 'ok', cache_read_tokens: 1400, model: 'claude-sonnet-5-5' });
    expect(bodies[0]?.max_tokens).toBe(2048);
    expect((bodies[0]?.system as Array<{ text: string }>)[0]?.text).toBe(SYSTEM_PROMPT);
    expect(bodies[0]).not.toHaveProperty('temperature');
  });
});

describe('validateDecision (pure)', () => {
  it('matches the vetted set computed from the prompt', () => {
    const evaluation = makeEvaluation();
    const shownIds = new Set(selectPromptCandidates(evaluation).map((c) => c.id));
    const parsed = parseDecision(wireDecision());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(validateDecision(parsed.decision, evaluation, { shownIds })).toMatchObject({ ok: true, canonicalId: 'V2_W5_F100' });
    expect(validateDecision(parsed.decision, evaluation, { shownIds: new Set(['HOLD']) }).ok).toBe(false);
  });
});
