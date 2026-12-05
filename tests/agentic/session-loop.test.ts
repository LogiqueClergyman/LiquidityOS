/**
 * Agent session loop (src/agentic/session/loop.ts) with the scripted provider: every end state of research/13 §2,
 * budgets, tool errors, duplicates, multiple tool calls per response, byte stability of the requests, transcript-hash
 * reproducibility (verify replay), and the Hedera Agent Kit runner path. No network, no LLM.
 */
import { describe, expect, it } from 'vitest';
import { agentKitInvoker, type AgentKitToolRunner } from '../../src/adapters/agentkit/agent-plugin.ts';
import { LlmBudget } from '../../src/agent/budget.ts';
import type { LoopRequest } from '../../src/agentic/contract.ts';
import { ScriptedProvider, textStep, toolCallStep, type ScriptedStep } from '../../src/agentic/llm/scripted.ts';
import { leakScan } from '../../src/agentic/session/anonymize.ts';
import { runSession, type RunSessionOptions, type SessionBudget } from '../../src/agentic/session/loop.ts';
import { NUDGE_TEXT } from '../../src/agentic/session/prompt.ts';
import { chainHead, merkleRoot, type TranscriptRecord } from '../../src/agentic/session/transcript.ts';
import { memDb } from '../agent/fixtures.ts';
import { fakeImpls, type FakeImpls, FIX_R, FIX_S, FIX_T, HOLD_INPUT, makeSnapshot, MODEL_RULE, modelTarget, proposeInput } from './session-fixtures.ts';

const evalStep = (frac: number, id: string, rule: unknown = MODEL_RULE): ScriptedStep => toolCallStep('evaluate_target', { target: modelTarget(frac), rule }, { id });
const submitStep = (input: unknown, id: string): ScriptedStep => toolCallStep('submit_decision', input, { id });

async function run(steps: ScriptedStep[], over: Partial<Omit<RunSessionOptions, 'impls'>> & { impls?: FakeImpls } = {}) {
  const provider = new ScriptedProvider(steps, { name: 'anthropic', model: 'claude-sonnet-5-5' });
  const impls: FakeImpls = over.impls ?? fakeImpls();
  const r = await runSession({ snap: makeSnapshot(), provider, impls, ...over });
  return { ...r, provider, impls };
}

const recordsOf = <T extends TranscriptRecord['type']>(rs: readonly TranscriptRecord[], type: T): Array<Extract<TranscriptRecord, { type: T }>> =>
  rs.filter((r): r is Extract<TranscriptRecord, { type: T }> => r.type === type);

const lastUserParts = (req: string): unknown => {
  const msgs = (JSON.parse(req) as { messages: Array<{ role: string; content: unknown }> }).messages;
  return msgs.at(-1)?.content;
};

describe('end states', () => {
  it('ACCEPTED: evaluate → submit citing it; nothing is sent after acceptance', async () => {
    const r = await run([evalStep(0.25, 'tu1'), submitStep(proposeInput(0.25, ['t1']), 'tu2')]);
    expect(r.outcome.end).toBe('ACCEPTED');
    expect(r.outcome.requests).toBe(2);
    expect(r.outcome.toolCalls).toBe(2);
    expect(r.provider.remaining).toBe(0);
    expect(r.outcome.decision.target).toEqual({ legs: [{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 }] });
    expect(r.outcome.decision.rule?.minIncentiveUsdPerDay).toBeNull();
    const v = r.impls.validateCalls[0];
    expect(v?.attempt).toBe(1);
    expect(Object.keys(v?.outputs ?? {}).sort()).toEqual(['B', 't1']);
    expect(v?.outputs.B).toBe(r.briefing);
    expect(v?.evaluations[0]?.seed).toBe(r.impls.evalSeeds[0]);
    expect(recordsOf(r.transcript.records, 'validation').map((x) => x.result)).toEqual(['ACCEPTED']);
    expect(r.transcript.records.map((x) => x.type)).toEqual(['header', 'request', 'response', 'tool', 'request', 'response', 'tool', 'validation', 'outcome']);
    expect(r.outcome.transcriptHash).toBe(chainHead('run-test:S7', r.transcript.records));
    expect(r.outcome.toolRoot).toBe(merkleRoot(recordsOf(r.transcript.records, 'tool').map((x) => x.outputHash)));
  });

  it('HOLD submitted and accepted → end HOLD', async () => {
    const r = await run([submitStep(HOLD_INPUT, 'tu1')]);
    expect(r.outcome.end).toBe('HOLD');
    expect(r.outcome.decision.decision).toBe('HOLD');
    expect(r.outcome.decision.justification).toBe(HOLD_INPUT.justification);
  });

  it('reject → retry → ACCEPTED: the rejection is an is_error tool result with codes and anonymized numbers', async () => {
    const r = await run([
      evalStep(0.4, 'tu1'),
      submitStep(proposeInput(0.4, ['t1']), 'tu2'),
      evalStep(0.25, 'tu3'),
      submitStep(proposeInput(0.25, ['t3']), 'tu4'),
    ]);
    expect(r.outcome.end).toBe('ACCEPTED');
    expect(r.outcome.requests).toBe(4);
    expect(r.impls.validateCalls.map((v) => v.attempt)).toEqual([1, 2]);
    const third = lastUserParts(r.provider.requests[2] as string) as Array<{ content: Array<{ type: string; content: string; isError: boolean }> }>;
    const part = (third as unknown as Array<{ type: string; content: string; isError: boolean }>)[0];
    expect(part?.isError).toBe(true);
    const body = JSON.parse(part?.content ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({ id: 't2', rejected: ['RISK_BUDGET'], numbers: { worstWeekPctNav: 3.28, limit: 3, tokCShare: 0.18 } });
    expect(leakScan(part?.content ?? '')).toEqual([]);
    expect(recordsOf(r.transcript.records, 'control').map((c) => c.event)).toEqual(['RETRY']);
  });

  it('reject → reject → HOLD_REJECTED (forced HOLD)', async () => {
    const r = await run([submitStep(proposeInput(0.25, ['t9']), 'tu1'), submitStep(proposeInput(0.25, ['B']), 'tu2')]);
    expect(r.outcome.end).toBe('HOLD_REJECTED');
    expect(r.outcome.decision).toMatchObject({ decision: 'HOLD', target: null, rule: null, confidence: 'low' });
    expect(r.validations.map((v) => v.codes)).toEqual([['NOT_EVALUATED'], ['NOT_EVALUATED']]);
    expect(r.outcome.requests).toBe(2);
    expect(recordsOf(r.transcript.records, 'outcome')[0]?.holdReason).toBe('HOLD_REJECTED');
  });

  it('a schema-invalid submit_decision uses the single retry (SCHEMA)', async () => {
    const r = await run([submitStep({ decision: 'MAYBE' }, 'tu1'), submitStep(HOLD_INPUT, 'tu2')]);
    expect(r.outcome.end).toBe('HOLD');
    expect(r.validations[0]?.codes).toEqual(['SCHEMA']);
    expect(r.impls.validateCalls).toHaveLength(1);
  });

  it('no terminal → one static nudge → HOLD_NO_TERMINAL', async () => {
    const r = await run([textStep('I would hold.'), textStep('Holding.')]);
    expect(r.outcome.end).toBe('HOLD_NO_TERMINAL');
    expect(r.outcome.requests).toBe(2);
    const second = JSON.parse(r.provider.requests[1] as string) as { messages: Array<{ role: string; content: Array<{ text?: string }> }> };
    expect(second.messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: NUDGE_TEXT }] });
    expect(recordsOf(r.transcript.records, 'control').map((c) => c.event)).toEqual(['NUDGE', 'NO_TERMINAL']);
  });

  it('nudge → submit → HOLD', async () => {
    const r = await run([textStep('thinking out loud'), submitStep(HOLD_INPUT, 'tu1')]);
    expect(r.outcome.end).toBe('HOLD');
  });

  it('refusal → HOLD_REFUSAL; max_tokens → HOLD_TRUNCATED; other stop → HOLD_LLM_ERROR', async () => {
    expect((await run([{ content: [], stopReason: 'refusal' }])).outcome.end).toBe('HOLD_REFUSAL');
    expect((await run([{ content: [{ type: 'text', text: 'partial' }], stopReason: 'max_tokens' }])).outcome.end).toBe('HOLD_TRUNCATED');
    expect((await run([{ content: [{ type: 'text', text: '?' }], stopReason: 'other' }])).outcome.end).toBe('HOLD_LLM_ERROR');
  });

  it('provider error → HOLD_LLM_ERROR; a possibly billed timeout keeps the reservation', async () => {
    const settles: Array<{ usd: number; status: string }> = [];
    const budget: SessionBudget = { reserve: () => 'tok', settle: (_t, usd, meta) => void settles.push({ usd, status: meta.status }) };
    const r = await run([{ error: { kind: 'timeout', mayHaveBilled: true } }], { budget });
    expect(r.outcome.end).toBe('HOLD_LLM_ERROR');
    expect(settles).toEqual([{ usd: 0.001, status: 'timeout' }]);
    const sp = await run([{ error: { kind: 'spend_limit', status: 429 } }], { budget });
    expect(sp.outcome.end).toBe('HOLD_LLM_ERROR');
    expect(recordsOf(sp.transcript.records, 'control')[0]?.detail).toMatchObject({ kind: 'spend_limit', status: 429 });
  });
});

describe('budgets and limits', () => {
  it('budget deny (LlmBudget daily cap) → HOLD_BUDGET; earlier requests settled with their real cost', async () => {
    const now = (): number => Date.UTC(2026, 11, 5, 12);
    const steps = (): ScriptedStep[] => [toolCallStep('vol_forecasts', { series: 'S' }, { id: 'tu1', costUsd: 0.0004, usage: { inputTokens: 900, outputTokens: 50 } }), submitStep(HOLD_INPUT, 'tu2')];
    // cap 0.0015: request 1 reserves 0.001 → settles 0.0004; request 2 needs 0.0004 + 0.001 ≤ 0.0015 → allowed
    expect((await run(steps(), { budget: new LlmBudget(memDb(), { dailyCapUsd: 0.0015, now }) })).outcome.end).toBe('HOLD');
    // cap 0.0012: request 2 would need 0.0014 → denied
    const db = memDb();
    const d = await run(steps(), { budget: new LlmBudget(db, { dailyCapUsd: 0.0012, now }) });
    expect(d.outcome.end).toBe('HOLD_BUDGET');
    expect(d.outcome.requests).toBe(1);
    expect(d.outcome.costUsd).toBeCloseTo(0.0004, 10);
    const rows = db.prepare('SELECT status, actual_usd, input_tokens FROM llm_calls ORDER BY created_at, rowid').all() as Array<{ status: string; actual_usd: number; input_tokens: number | null }>;
    expect(rows).toEqual([
      { status: 'ok', actual_usd: 0.0004, input_tokens: 900 },
      { status: 'denied', actual_usd: 0, input_tokens: null },
    ]);
    expect(recordsOf(d.transcript.records, 'control').map((c) => c.event)).toEqual(['BUDGET_DENY']);
  });

  it('step limit → HOLD_STEP_LIMIT', async () => {
    const steps = ['S', 'R', 'both'].map((s, i) => toolCallStep('vol_forecasts', { series: s }, { id: `tu${i}` }));
    const r = await run([...steps, submitStep(HOLD_INPUT, 'tuX')], { limits: { maxRequests: 3 } });
    expect(r.outcome.end).toBe('HOLD_STEP_LIMIT');
    expect(r.outcome.requests).toBe(3);
  });

  it('session output-token limit → HOLD_BUDGET', async () => {
    const r = await run([toolCallStep('vol_forecasts', { series: 'S' }, { id: 'tu1', usage: { outputTokens: 10_500 } }), submitStep(HOLD_INPUT, 'tu2')]);
    expect(r.outcome.end).toBe('HOLD_BUDGET');
    expect(recordsOf(r.transcript.records, 'control')[0]?.event).toBe('OUTPUT_LIMIT');
  });

  it('investigation budget: left in every envelope, TOOL_BUDGET_EXHAUSTED after the limit', async () => {
    const steps = [0, 1, 2].map((i) => toolCallStep('inspect_pool', { pool: 'POOL_3', view: 'flow', lookbackH: [24, 72, 168][i] }, { id: `tu${i}` }));
    const r = await run([...steps, submitStep(HOLD_INPUT, 'tuZ')], { limits: { maxInvestigationCalls: 2 } });
    expect(r.outcome.end).toBe('HOLD');
    const outs = recordsOf(r.transcript.records, 'tool').map((t) => JSON.parse(t.output) as { left?: number; err?: string });
    expect(outs.slice(0, 3).map((o) => [o.left, o.err ?? 'ok'])).toEqual([
      [1, 'ok'],
      [0, 'ok'],
      [0, 'TOOL_BUDGET_EXHAUSTED'],
    ]);
  });
});

describe('tool errors, duplicates, multiple calls', () => {
  it('ARG_RANGE, UNKNOWN_ALIAS and ARGS_INVALID_JSON are is_error results that count; the session continues', async () => {
    const r = await run([
      toolCallStep('quick_check', { pool: 'POOL_3', widthPct: 1.2, fracNav: 0.9 }, { id: 'tu1' }),
      toolCallStep('quick_check', { pool: 'POOL_7', widthPct: 1.2, fracNav: 0.2 }, { id: 'tu2' }),
      { content: [{ type: 'tool_use', id: 'tu3', name: 'vol_forecasts', input: null, rawArguments: '{"series":' }], stopReason: 'tool_use' },
      submitStep(HOLD_INPUT, 'tu4'),
    ]);
    expect(r.outcome.end).toBe('HOLD');
    const tools = recordsOf(r.transcript.records, 'tool');
    expect(tools.slice(0, 3).map((t) => [JSON.parse(t.output).err, t.isError, t.charged, JSON.parse(t.output).left])).toEqual([
      ['ARG_RANGE', true, true, 7],
      ['UNKNOWN_ALIAS', true, true, 6],
      ['ARGS_INVALID_JSON', true, true, 5],
    ]);
    expect(tools[2]?.input).toBe('{"series":'); // the raw string is recorded, never repaired
  });

  it('DUPLICATE_CALL is answered from cache and not charged', async () => {
    const r = await run([evalStep(0.25, 'tu1'), evalStep(0.25, 'tu2'), submitStep(proposeInput(0.25, ['t1']), 'tu3')]);
    expect(r.outcome.end).toBe('ACCEPTED');
    expect(r.impls.evalSeeds).toHaveLength(1);
    const t2 = recordsOf(r.transcript.records, 'tool')[1];
    expect(JSON.parse(t2?.output ?? '{}')).toMatchObject({ ok: false, err: 'DUPLICATE_CALL', left: 7, id: 't2' });
    expect(t2?.charged).toBe(false);
    expect(recordsOf(r.transcript.records, 'control').map((c) => c.event)).toEqual(['DUPLICATE_CALL']);
  });

  it('several tool calls in one response (OpenAI-style): run in order, extras beyond the budget answered with errors', async () => {
    const multi: ScriptedStep = {
      content: [
        { type: 'text', text: 'checking three things' },
        { type: 'tool_use', id: 'c1', name: 'vol_forecasts', input: { series: 'S' }, rawArguments: '{"series":"S"}' },
        { type: 'tool_use', id: 'c2', name: 'vol_forecasts', input: { series: 'R' }, rawArguments: '{"series":"R"}' },
        { type: 'tool_use', id: 'c3', name: 'capacity', input: { pool: 'POOL_3', widthPct: 1.2 }, rawArguments: '{"pool":"POOL_3","widthPct":1.2}' },
      ],
      stopReason: 'tool_use',
    };
    const r = await run([multi, submitStep(HOLD_INPUT, 'tu9')], { limits: { maxInvestigationCalls: 2 } });
    expect(r.outcome.end).toBe('HOLD');
    const parts = lastUserParts(r.provider.requests[1] as string) as Array<{ toolUseId: string; isError: boolean; content: string }>;
    expect(parts.map((p) => p.toolUseId)).toEqual(['c1', 'c2', 'c3']);
    expect(parts.map((p) => [p.isError, JSON.parse(p.content).left, JSON.parse(p.content).err ?? 'ok'])).toEqual([
      [false, 1, 'ok'],
      [false, 0, 'ok'],
      [true, 0, 'TOOL_BUDGET_EXHAUSTED'],
    ]);
  });

  it('evaluate + submit in the same response: the evaluation is visible to the validator', async () => {
    const both: ScriptedStep = {
      content: [
        { type: 'tool_use', id: 'a', name: 'evaluate_target', input: { target: modelTarget(0.25), rule: MODEL_RULE } },
        { type: 'tool_use', id: 'b', name: 'submit_decision', input: proposeInput(0.25, ['t1']) },
        { type: 'tool_use', id: 'c', name: 'vol_forecasts', input: { series: 'S' } },
      ],
      stopReason: 'tool_use',
    };
    const r = await run([both]);
    expect(r.outcome.end).toBe('ACCEPTED');
    expect(recordsOf(r.transcript.records, 'control').map((c) => c.event)).toEqual(['UNANSWERED_CALLS']);
  });
});

describe('request bytes, transcript, verify replay', () => {
  const script = (): ScriptedStep[] => [
    toolCallStep('vol_forecasts', { series: 'both' }, { id: 'tu1', thinking: { type: 'thinking', thinking: 'progress: checking σ', signature: 'sig-AAA' } }),
    evalStep(0.4, 'tu2'),
    submitStep(proposeInput(0.4, ['t2']), 'tu3'),
    evalStep(0.25, 'tu4'),
    submitStep(proposeInput(0.25, ['t4']), 'tu5'),
  ];

  it('append-only: request n (without its closing "]}") is a byte prefix of request n+1', async () => {
    const r = await run(script());
    const reqs = r.provider.requests;
    expect(reqs).toHaveLength(5);
    for (let i = 0; i + 1 < reqs.length; i++) {
      const a = reqs[i] as string;
      expect((reqs[i + 1] as string).startsWith(a.slice(0, -2))).toBe(true);
    }
    // the thinking block is resent verbatim (signature included)
    expect(reqs[1]).toContain('"signature":"sig-AAA"');
  });

  it('re-running with the same scripted responses reproduces transcriptHash, toolRoot and request hashes', async () => {
    const a = await run(script());
    const b = await run(script());
    expect(b.outcome.transcriptHash).toBe(a.outcome.transcriptHash);
    expect(b.outcome.toolRoot).toBe(a.outcome.toolRoot);
    expect(b.requestBodyHashes).toEqual(a.requestBodyHashes);
    expect(b.transcript.toJsonl()).toBe(a.transcript.toJsonl());
    expect(a.outcome.end).toBe('ACCEPTED');
    // verify: a scripted replay that checks the request bytes passes …
    const replay = new ScriptedProvider(script(), { name: 'anthropic', model: 'claude-sonnet-5-5', expectedRequestHashes: a.requestBodyHashes });
    const v = await runSession({ snap: makeSnapshot(), provider: replay, impls: fakeImpls() });
    expect(v.outcome.transcriptHash).toBe(a.outcome.transcriptHash);
    // … and fails on the first divergent request (a different snapshot → different briefing bytes)
    const replay2 = new ScriptedProvider(script(), { name: 'anthropic', model: 'claude-sonnet-5-5', expectedRequestHashes: a.requestBodyHashes });
    const w = await runSession({ snap: makeSnapshot({ seq: 8 }), provider: replay2, impls: fakeImpls() });
    expect(w.outcome.end).toBe('HOLD_LLM_ERROR');
  });

  it('public records carry thinking only as a hash; the private sidecar keeps it verbatim; no leaks', async () => {
    const r = await run(script());
    const jsonl = r.transcript.toJsonl();
    expect(jsonl).not.toContain('progress: checking');
    expect(jsonl).not.toContain('sig-AAA');
    expect(recordsOf(r.transcript.records, 'response')[0]?.content[0]).toMatchObject({ type: 'thinking', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(r.transcript.priv.responses[0]?.raw)).toContain('sig-AAA');
    expect(r.transcript.priv.requests[0]?.body).toBe(r.provider.requests[0]);
    expect(leakScan(jsonl, [String(FIX_S), String(FIX_R), String(FIX_T)])).toEqual([]);
    const header = recordsOf(r.transcript.records, 'header')[0];
    expect(header).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', toolRunner: 'agent-kit:liquidityos-agent', settings: { staticCacheTtl: '1h' } });
  });

  it('system and tools are byte-identical in every request (built once)', async () => {
    const r = await run(script());
    const metas = r.provider.requests.map((q) => q.slice(0, q.indexOf(',"messages":[')));
    expect(new Set(metas).size).toBe(1);
    const req0 = JSON.parse(r.provider.requests[0] as string) as { meta: LoopRequest & { staticCacheTtl: string } };
    expect(req0.meta.staticCacheTtl).toBe('1h'); // replay default
    expect(req0.meta.tools).toHaveLength(12);
  });

  it('tools run through the Hedera Agent Kit plugin (default): same request bytes and tool outputs as in-process', async () => {
    const runners: AgentKitToolRunner[] = [];
    const direct = await run(script(), { invoker: 'direct' });
    expect(recordsOf(direct.transcript.records, 'header')[0]?.toolRunner).toBe('direct');
    const kit = await run(script(), { invoker: agentKitInvoker({ onCreate: (x) => runners.push(x) }) });
    expect(runners).toHaveLength(1);
    expect(kit.outcome.end).toBe('ACCEPTED');
    expect(kit.requestBodyHashes).toEqual(direct.requestBodyHashes);
    expect(kit.outcome.toolRoot).toBe(direct.outcome.toolRoot);
    expect(recordsOf(kit.transcript.records, 'header')[0]?.toolRunner).toBe('agent-kit:liquidityos-agent');
  });
});
