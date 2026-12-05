import { describe, expect, it } from 'vitest';
import { LlmBudget } from '../../src/agent/budget.ts';
import { adjustmentsFromRawOutput, decideEarn, poolsDeployedBy, validateEarnDecision, type DecideEarnArgs } from '../../src/agent/decide-earn.ts';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { LlmProviderError } from '../../src/agent/llm/types.ts';
import { buildEarnPrompt, EARN_SYSTEM_PROMPT, EARN_SYSTEM_PROMPT_ANON } from '../../src/agent/prompt-earn.ts';
import { EARN_DECISION_JSON_SCHEMA, parseEarnDecision } from '../../src/agent/schema-earn.ts';
import type { EarnAdjustments, EarnEvaluation } from '../../src/earn/contract.ts';
import { hashObject, sha256Hex } from '../../src/lib/hash.ts';
import { adjWire, BEST_ID, earnWire, fakeReevaluate, HOLD_ID, makeEarnContext, makeEarnEvaluation, makeEarnHoldEvaluation } from './earn-fixtures.ts';
import { jsonResult, memDb, ScriptedProvider } from './fixtures.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

function spyReevaluate(ev: EarnEvaluation, impl?: (a: EarnAdjustments) => EarnEvaluation) {
  const calls: EarnAdjustments[] = [];
  const base = impl ?? fakeReevaluate(ev);
  const fn = (a: EarnAdjustments): EarnEvaluation => {
    calls.push(structuredClone(a));
    return base(a);
  };
  return { fn, calls };
}

async function run(decision: Record<string, unknown>, over: Partial<DecideEarnArgs> & { evaluation?: EarnEvaluation } = {}) {
  const db = memDb();
  const budget = new LlmBudget(db, { dailyCapUsd: 3, now: () => NOW });
  const evaluation = over.evaluation ?? makeEarnEvaluation();
  const spy = spyReevaluate(evaluation);
  const provider = new ScriptedProvider([() => jsonResult(decision)]);
  const rec = await decideEarn({ evaluation, context: makeEarnContext(), provider, budget, reevaluate: spy.fn, ...over });
  const rows = db.prepare('SELECT * FROM llm_calls ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>;
  return { rec, rows, spy, provider, evaluation };
}

describe('decideEarn with the stub provider (earning payload)', () => {
  it('follows the engine, no adjustments, record carries mode earning and hashes', async () => {
    const evaluation = makeEarnEvaluation();
    const context = makeEarnContext();
    const spy = spyReevaluate(evaluation);
    const rec = await decideEarn({ evaluation, context, provider: new StubProvider(), reevaluate: spy.fn });
    expect(rec.mode).toBe('earning');
    expect(rec.source).toBe('stub');
    expect(rec.output).toMatchObject({ action: 'EXECUTE', candidateId: BEST_ID });
    expect(rec.output.justification).toMatch(/not an LLM/);
    expect(rec.output.citedFigures).toMatchObject({ [`${BEST_ID}.score`]: 4.2, [`${HOLD_ID}.score`]: 0.5, [`${BEST_ID}.dHoldUsd`]: 3.7, 'engine.bufferUsd': 0.8 });
    expect(rec.validation.ok).toBe(true);
    expect(rec.validation.warnings.filter((w) => w.startsWith('CITED'))).toEqual([]);
    expect(rec.adjustments).toEqual({});
    expect(rec.adjustmentReason).toBe('');
    expect(rec.adjustedEvaluation).toBeNull();
    expect(rec.adjustedEvaluationHash).toBeNull();
    expect(spy.calls).toHaveLength(0);
    expect(rec.agreedWithEngine).toBe(true);
    expect(rec.engineChoiceId).toBe(BEST_ID);
    expect(rec.costUsd).toBe(0);
    expect(JSON.parse(rec.rawText)).toMatchObject({ adjustments: null, adjustmentReason: '' });
    const p = buildEarnPrompt(evaluation, context);
    expect(rec.prompt).toEqual({ system: EARN_SYSTEM_PROMPT, user: p.user });
    expect(rec.promptHash).toBe(sha256Hex(EARN_SYSTEM_PROMPT + p.user));
    expect(rec.outputHash).toBe(sha256Hex(rec.rawText));
    expect(rec.evaluationHash).toBe(hashObject(evaluation));
    expect(rec.candidateAliases).toBeUndefined();
  });

  it('holds when the engine recommends HOLD; flags mandate drift', async () => {
    const ev = makeEarnHoldEvaluation();
    ev.currentMandate = { usdShare: 0.71, sauceShare: 0, ok: false, reasons: ['USD share 71.0% outside 50% ± 10%'] };
    const rec = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: new StubProvider(), reevaluate: fakeReevaluate(ev) });
    expect(rec.output).toMatchObject({ action: 'HOLD', candidateId: HOLD_ID });
    expect(rec.output.anomalyFlags).toContain('MANDATE_DRIFT');
    expect(rec.engineChoiceId).toBe(HOLD_ID);
    expect(rec.agreedWithEngine).toBe(true);
  });

  it('anonymized replay: the stub answers with the alias, the record holds the engine id', async () => {
    const ev = makeEarnEvaluation();
    const rec = await decideEarn({ evaluation: ev, context: makeEarnContext({ anonymize: true }), provider: new StubProvider(), reevaluate: fakeReevaluate(ev) });
    expect(rec.prompt.system).toBe(EARN_SYSTEM_PROMPT_ANON);
    expect(JSON.parse(rec.rawText).candidateId).toBe('HOLD+POOL3_W2_F25');
    expect(rec.output.candidateId).toBe(BEST_ID);
    expect(rec.validation.ok).toBe(true);
    expect(rec.candidateAliases?.['HOLD+POOL3_W2_F25']).toBe(BEST_ID);
    expect(rec.prompt.user).not.toMatch(/HBAR|USDC|SAUCE|v2:2|P2_/);
  });
});

describe('decideEarn: (a) no adjustments → validated against the original evaluation', () => {
  it('accepts the engine best; reevaluate is not called; budget settled', async () => {
    const { rec, rows, spy } = await run(earnWire());
    expect(rec.source).toBe('llm');
    expect(rec.output).toMatchObject({ action: 'EXECUTE', candidateId: BEST_ID });
    expect(rec.validation).toMatchObject({ ok: true, reasons: [] });
    expect(spy.calls).toHaveLength(0);
    expect(rec.adjustedEvaluation).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ok', prompt_hash: rec.promptHash, output_hash: rec.outputHash });
    expect(rec.costUsd).toBeGreaterThan(0);
  });

  it('accepts a near-tie alternative within noise, rejects one below tolerance', async () => {
    const tie = await run(earnWire({ candidateId: 'HOLD+P2_W5_F25', citedFigures: [{ name: 'HOLD+P2_W5_F25.score', value: 3.9 }] }));
    expect(tie.rec.source).toBe('llm');
    expect(tie.rec.agreedWithEngine).toBe(false);
    const below = await run(earnWire({ candidateId: 'V2_W5_F100+SH_HOLD' }));
    expect(below.rec.source).toBe('fallback-hold');
    expect(below.rec.validation.reasons.join(' ')).toMatch(/BELOW_TOLERANCE: V2_W5_F100\+SH_HOLD/);
    expect(below.rec.validation.reasons.join(' ')).not.toMatch(/\(adjusted\)/);
  });

  it('rejects unknown, unvetted and HOLD-mismatched ids; canonicalizes casing', async () => {
    expect((await run(earnWire({ candidateId: 'HOLD+P2_W9_F25' }))).rec.validation.reasons.join(' ')).toMatch(/UNKNOWN_CANDIDATE/);
    expect((await run(earnWire({ candidateId: 'HOLD+SH_EXIT' }))).rec.validation.reasons.join(' ')).toMatch(/NOT_VETTED/);
    expect((await run(earnWire({ action: 'HOLD' }))).rec.validation.reasons.join(' ')).toMatch(/HOLD_CANDIDATE_MISMATCH/);
    expect((await run(earnWire({ candidateId: HOLD_ID }))).rec.validation.reasons.join(' ')).toMatch(/EXECUTE_HOLD/);
    const c = await run(earnWire({ candidateId: 'hold+p2_w2_f25', action: 'execute' }));
    expect(c.rec.output.candidateId).toBe(BEST_ID);
    expect(c.rec.source).toBe('llm');
  });

  it('cannot force a switch when the engine holds; blocking flags reject an EXECUTE', async () => {
    const ev = makeEarnHoldEvaluation();
    const r = await run(earnWire(), { evaluation: ev, reevaluate: fakeReevaluate(ev) });
    expect(r.rec.validation.reasons.join(' ')).toMatch(/NO_EDGE_OVER_HOLD/);
    const f = await run(earnWire({ anomalyFlags: ['STALE_DATA'] }));
    expect(f.rec.validation.reasons.join(' ')).toMatch(/BLOCKING_FLAG/);
    expect(f.rec.output.anomalyFlags).toEqual(['STALE_DATA']);
  });

  it('cited pool cells are checked softly', async () => {
    const { rec } = await run(
      earnWire({
        citedFigures: [
          { name: `${BEST_ID}.POOL_3.timeInRange`, value: 0.712 },
          { name: `${BEST_ID}.POOL_3.shareOfActiveL`, value: 0.5 },
          { name: 'incentives.hoursToNextEpoch', value: 30 },
        ],
      }),
    );
    expect(rec.source).toBe('llm');
    const w = rec.validation.warnings.join(' ');
    expect(w).not.toMatch(/timeInRange/);
    expect(w).toMatch(/CITED_MISMATCH: HOLD\+P2_W2_F25.POOL_3.shareOfActiveL=0.5 but input has 0.0421/);
    expect(w).not.toMatch(/hoursToNextEpoch/);
  });
});

describe('decideEarn: (b) adjustments → re-scored, validated against the ADJUSTED evaluation', () => {
  it('a choice valid originally but not after the adjustment is rejected → HOLD; reevaluate called once with the normalized adjustments', async () => {
    const wire = earnWire({ adjustments: adjWire({ incentiveHaircut: 0.75 }), adjustmentReason: 'incentives.changePct is -16.7 and the epoch resets in 30 hours.' });
    const { rec, spy, evaluation, rows } = await run(wire);
    expect(spy.calls).toEqual([{ incentiveHaircut: 0.75 }]);
    expect(rec.source).toBe('fallback-hold');
    expect(rec.output).toMatchObject({ action: 'HOLD', candidateId: HOLD_ID });
    const reasons = rec.validation.reasons.join(' ');
    expect(reasons).toMatch(/BELOW_TOLERANCE \(adjusted\): HOLD\+P2_W2_F25 score 0.8250 < best V2_W5_F100\+SH_HOLD score 2.3750/);
    expect(reasons).toMatch(/NO_EDGE_OVER_HOLD \(adjusted\)/);
    expect(rec.adjustments).toEqual({ incentiveHaircut: 0.75 });
    expect(rec.adjustmentReason).toMatch(/-16.7/);
    expect(rec.adjustedEvaluation).not.toBeNull();
    expect(rec.adjustedEvaluation?.bestId).toBe('V2_W5_F100+SH_HOLD');
    expect(rec.adjustedEvaluationHash).toBe(hashObject(rec.adjustedEvaluation));
    expect(rec.adjustedEvaluationHash).not.toBe(rec.evaluationHash);
    // engine choice / agreement stay relative to the ORIGINAL evaluation
    expect(rec.engineChoiceId).toBe(BEST_ID);
    expect(rec.engineBestId).toBe(evaluation.bestId);
    expect(rec.agreedWithEngine).toBe(false);
    expect(rows[0]).toMatchObject({ status: 'rejected' });
    // verify can re-derive the adjustments from the stored raw output
    expect(adjustmentsFromRawOutput(rec.rawText)).toEqual(rec.adjustments);
  });

  it('passes the exact normalized adjustments (neutral fields dropped, pools mapped/sorted/deduped)', async () => {
    const wire = earnWire({
      action: 'HOLD',
      candidateId: HOLD_ID,
      adjustments: adjWire({ rVolMultiplier: 1.5, crowdingMultiplier: 2, excludePools: ['POOL_4', 'POOL_3', 'POOL_4'] }),
      adjustmentReason: 'sigma24hR 0.08123 looks low for POOL_3.',
    });
    const { rec, spy } = await run(wire);
    const expected = { rVolMultiplier: 1.5, crowdingMultiplier: 2, excludePools: ['v2:2', 'v1:156'] };
    expect(spy.calls).toEqual([expected]);
    expect(rec.adjustments).toEqual(expected);
    expect(rec.source).toBe('llm'); // HOLD with adjustments is valid
    expect(rec.output.action).toBe('HOLD');
    expect(rec.adjustedEvaluation?.adjustments).toEqual(expected);
  });

  it('an alternative that is below tolerance originally becomes valid after the adjustment', async () => {
    const wire = earnWire({
      candidateId: 'V2_W5_F100+SH_HOLD',
      adjustments: adjWire({ incentiveHaircut: 0.75 }),
      adjustmentReason: 'incentives.changePct is -16.7.',
      citedFigures: [{ name: 'V2_W5_F100+SH_HOLD.dHoldUsd', value: 2.1 }],
    });
    const { rec } = await run(wire);
    expect(rec.source).toBe('llm');
    expect(rec.output).toMatchObject({ action: 'EXECUTE', candidateId: 'V2_W5_F100+SH_HOLD' });
    expect(rec.agreedWithEngine).toBe(false);
    // the same decision without adjustments fails on the original evaluation
    const ev = makeEarnEvaluation();
    const parsed = parseEarnDecision({ ...wire, adjustments: null });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const shownIds = buildEarnPrompt(ev, makeEarnContext()).shownIds;
    expect(validateEarnDecision(parsed.decision, ev, { shownIds }).reasons.join(' ')).toMatch(/BELOW_TOLERANCE/);
  });

  it('excludePools vetoes candidates that deploy into an excluded pool', async () => {
    const { rec } = await run(earnWire({ adjustments: adjWire({ excludePools: ['POOL_3'] }), adjustmentReason: 'POOL_3 crowding.' }));
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/EXCLUDED_POOL: HOLD\+P2_W2_F25 deploys into excluded v2:2/);
    expect(poolsDeployedBy(makeEarnEvaluation().candidates.find((c) => c.id === 'V2_W2_F50+P2_W5_F25')!)).toEqual(['v2:9', 'v2:2']);
    expect(poolsDeployedBy(makeEarnEvaluation().candidates.find((c) => c.id === HOLD_ID)!)).toEqual([]);
  });

  it('a throwing reevaluate fails closed (HOLD); a missing adjustmentReason is a warning', async () => {
    const ev = makeEarnEvaluation();
    const thrown = await run(earnWire({ adjustments: adjWire({ sVolMultiplier: 1.3 }) }), {
      evaluation: ev,
      reevaluate: () => {
        throw new Error('engine exploded');
      },
    });
    expect(thrown.rec.source).toBe('fallback-hold');
    expect(thrown.rec.validation.reasons.join(' ')).toMatch(/REEVALUATE_FAILED: engine exploded/);
    expect(thrown.rec.validation.warnings.join(' ')).toMatch(/ADJUSTMENT_WITHOUT_REASON/);
    expect(thrown.rec.adjustments).toEqual({ sVolMultiplier: 1.3 });
    expect(thrown.rec.adjustedEvaluation).toBeNull();
  });

  it('warns when the adjusted evaluation does not report the adjustments; rejects a holdId mismatch', async () => {
    const ev = makeEarnEvaluation();
    const silent = await run(earnWire({ action: 'HOLD', candidateId: HOLD_ID, adjustments: adjWire({ incentiveHaircut: 0.1 }), adjustmentReason: 'x' }), {
      evaluation: ev,
      reevaluate: () => structuredClone(ev),
    });
    expect(silent.rec.validation.warnings.join(' ')).toMatch(/ADJUSTMENTS_NOT_REFLECTED/);
    const bad = await run(earnWire({ adjustments: adjWire({ incentiveHaircut: 0.1 }), adjustmentReason: 'x' }), {
      evaluation: ev,
      reevaluate: (a) => ({ ...fakeReevaluate(ev)(a), holdId: 'SOMETHING_ELSE' }),
    });
    expect(bad.rec.validation.reasons.join(' ')).toMatch(/ADJUSTED_EVALUATION_MISMATCH/);
  });

  it('neutral adjustments are treated as none (no re-score)', async () => {
    const { rec, spy } = await run(earnWire({ adjustments: adjWire(), adjustmentReason: '' }));
    expect(spy.calls).toHaveLength(0);
    expect(rec.source).toBe('llm');
    expect(rec.adjustments).toEqual({});
  });
});

describe('decideEarn: (c) invalid adjustments → schema failure → HOLD (never clamped)', () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ['haircut above 0.75', adjWire({ incentiveHaircut: 0.8 })],
    ['negative haircut', adjWire({ incentiveHaircut: -0.1 })],
    ['rVol below 1', adjWire({ rVolMultiplier: 0.9 })],
    ['sVol above 2', adjWire({ sVolMultiplier: 2.5 })],
    ['crowding above 3', adjWire({ crowdingMultiplier: 3.5 })],
    ['string value', adjWire({ crowdingMultiplier: '2' })],
    ['unknown pool', adjWire({ excludePools: ['POOL_5'] })],
    ['unknown key', adjWire({ leverage: 2 })],
  ];
  for (const [name, adj] of bad) {
    it(name, async () => {
      const { rec, spy, rows } = await run(earnWire({ adjustments: adj, adjustmentReason: 'because' }));
      expect(rec.source).toBe('fallback-hold');
      expect(rec.output).toMatchObject({ action: 'HOLD', candidateId: HOLD_ID });
      expect(rec.validation.reasons.join(' ')).toMatch(/^SCHEMA: adjustments/);
      expect(spy.calls).toHaveLength(0);
      expect(rec.adjustments).toEqual({});
      expect(rec.adjustedEvaluation).toBeNull();
      expect(rows[0]).toMatchObject({ status: 'rejected' });
      expect(adjustmentsFromRawOutput(rec.rawText)).toBeNull();
    });
  }
});

describe('decideEarn: provider failures and budget (shared flow)', () => {
  it('fails closed without a budget for a paid provider; db + dailyBudgetUsd works', async () => {
    const ev = makeEarnEvaluation();
    const p = new ScriptedProvider([() => jsonResult(earnWire())]);
    const rec = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: p, reevaluate: fakeReevaluate(ev) });
    expect(p.calls).toBe(0);
    expect(rec.source).toBe('fallback-hold');
    expect(rec.validation.reasons.join(' ')).toMatch(/NO_BUDGET/);
    const db = memDb();
    const rec2 = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: p, db, dailyBudgetUsd: 3, reevaluate: fakeReevaluate(ev) });
    expect(rec2.source).toBe('llm');
    expect(p.requests[0]?.jsonSchema).toBe(EARN_DECISION_JSON_SCHEMA);
    expect(p.requests[0]?.cacheSystem).toBe(true);
    await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: p, db, dailyBudgetUsd: 3, reevaluate: fakeReevaluate(ev), cacheSystem: false });
    expect(p.requests[1]?.cacheSystem).toBe(false);
  });

  it('refusal → HOLD without trying the fallback; retryable error → fallback model', async () => {
    const ev = makeEarnEvaluation();
    const db = memDb();
    const budget = new LlmBudget(db, { dailyCapUsd: 3, now: () => NOW });
    const refusing = new ScriptedProvider([() => jsonResult(null, { text: '', stopReason: 'refusal', refusal: true })]);
    const fb = new ScriptedProvider([() => jsonResult(earnWire(), { model: 'claude-haiku-5-5' })], { model: 'claude-haiku-5-5' });
    const r1 = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: refusing, fallbackProvider: fb, budget, reevaluate: fakeReevaluate(ev) });
    expect(r1.source).toBe('fallback-hold');
    expect(r1.validation.reasons.join(' ')).toMatch(/REFUSAL/);
    expect(fb.calls).toBe(0);
    const failing = new ScriptedProvider([
      () => {
        throw new LlmProviderError('HTTP 529', { kind: 'http', status: 529, retryable: true });
      },
    ]);
    const r2 = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: failing, fallbackProvider: fb, budget, reevaluate: fakeReevaluate(ev) });
    expect(r2.source).toBe('llm');
    expect(r2.model).toBe('claude-haiku-5-5');
    expect(r2.calls.map((c) => c.status)).toEqual(['error', 'ok']);
  });

  it('budget exhausted → HOLD without calling the provider', async () => {
    const ev = makeEarnEvaluation();
    const budget = new LlmBudget(memDb(), { dailyCapUsd: 0.001, now: () => NOW });
    const p = new ScriptedProvider([() => jsonResult(earnWire())]);
    const rec = await decideEarn({ evaluation: ev, context: makeEarnContext(), provider: p, budget, reevaluate: fakeReevaluate(ev) });
    expect(p.calls).toBe(0);
    expect(rec.validation.reasons.join(' ')).toMatch(/BUDGET_EXHAUSTED/);
  });
});
