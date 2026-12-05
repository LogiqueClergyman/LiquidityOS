/**
 * Agent tools (src/agentic/tools): strict schemas within the documented limits, descriptions, parsing (aliases,
 * sentinels, ranges, error codes), the executor (envelopes, `left`, budgets, duplicates, INTERNAL, truncation, seeds,
 * anonymization) and the Hedera Agent Kit plugin runner (same envelopes; call-limit policy). No network.
 */
import { describe, expect, it } from 'vitest';
import { AgentKitToolRunner, AGENT_PLUGIN_NAME, liquidityOsAgentPlugin, SessionCallLimitPolicy } from '../../src/adapters/agentkit/agent-plugin.ts';
import type { ToolEnvelope } from '../../src/agentic/contract.ts';
import { leakScan } from '../../src/agentic/session/anonymize.ts';
import { deriveSeed, ToolSession, type ToolCallRequest, type ToolInvoker } from '../../src/agentic/tools/executor.ts';
import { createAgentTools, TOOL_NAMES } from '../../src/agentic/tools/registry.ts';
import { STRICT_LIMITS, strictSchemaStats } from '../../src/agentic/tools/schemas.ts';
import type { ToolDef } from '../../src/agentic/tools/types.ts';
import { fakeImpls, FIX_R, FIX_S, makeSnapshot, MODEL_RULE, modelTarget, proposeInput } from './session-fixtures.ts';

const snap = makeSnapshot();

function session(opts: { impls?: ReturnType<typeof fakeImpls>; max?: number; invoker?: ToolInvoker } = {}): { s: ToolSession; tools: ToolDef[] } {
  const impls = opts.impls ?? fakeImpls();
  const tools = createAgentTools(impls);
  const s = new ToolSession({ snap, tools, memory: impls.memory, maxInvestigationCalls: opts.max ?? 8, ...(opts.invoker ? { invoker: opts.invoker } : {}) });
  return { s, tools };
}

const call = (name: string, input: unknown, toolUseId = `u_${name}`): ToolCallRequest => ({ toolUseId, name, input });
const env = (c: { envelope?: ToolEnvelope }): ToolEnvelope => c.envelope as ToolEnvelope;

describe('tool definitions', () => {
  const tools = createAgentTools(fakeImpls());

  it('has the 12 tools of research/13 §5 in a fixed order, terminal last', () => {
    expect(tools.map((t) => t.name)).toEqual([
      'inspect_pool',
      'evaluate_target',
      'simulate_policy',
      'quick_check',
      'vol_forecasts',
      'backtest_rule',
      'capacity',
      'mem_decisions',
      'mem_decision',
      'mem_stats',
      'mem_notes',
      'submit_decision',
    ]);
    expect(tools.filter((t) => t.investigation)).toHaveLength(11);
    expect(tools.at(-1)?.terminal).toBe(true);
    expect(tools.filter((t) => t.memoryTool).map((t) => t.name)).toEqual(['mem_decisions', 'mem_decision', 'mem_stats', 'mem_notes']);
    for (const t of tools) expect(t.maxOutputChars).toBeLessThanOrEqual(4000);
  });

  it('strict schemas fit the strict-tool limits (≤ 20 tools, ≤ 24 optional, ≤ 16 union params)', () => {
    const stats = strictSchemaStats(tools.map((t) => t.inputJsonSchema));
    expect(stats.tools).toBeLessThanOrEqual(STRICT_LIMITS.maxStrictTools);
    expect(stats.optionalParams).toBe(0);
    expect(stats.unionParams).toBeLessThanOrEqual(STRICT_LIMITS.maxUnionParams);
    const s = JSON.stringify(tools.map((t) => t.inputJsonSchema));
    for (const kw of ['"minimum"', '"maximum"', '"minLength"', '"maxLength"', '"maxItems"', '"oneOf"', '"$schema"']) expect(s).not.toContain(kw);
  });

  it('descriptions are ≤ 3 sentences, refusal-safe and anonymized', () => {
    for (const t of tools) {
      const sentences = t.description.split(/(?<=[.!?])\s+(?=[A-Z])/).filter((x) => x.trim() !== '');
      expect(sentences.length, t.name).toBeLessThanOrEqual(3);
      expect(t.description).not.toMatch(/reasoning|chain of thought|thinking/i);
      expect(leakScan(t.description + JSON.stringify(t.inputJsonSchema))).toEqual([]);
    }
  });

  it('enums are complete and static (widths, aliases)', () => {
    const ev = tools.find((t) => t.name === 'evaluate_target');
    const s = JSON.stringify(ev?.inputJsonSchema);
    expect(s).toContain('[0.6,1.2,1.8,2.4,3,4.8,6,9.6,19.2]');
    expect(s).toContain('["POOL_1","POOL_2","POOL_3","POOL_4"]');
    expect(s).toContain('["POOL_1","POOL_3"]');
  });

  it('size report (chars, chars/3 token proxy)', () => {
    let total = 0;
    const rows = tools.map((t) => {
      const n = JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputJsonSchema, strict: true }).length;
      total += n;
      return `${t.name.padEnd(16)} ${String(n).padStart(5)} chars ≈ ${Math.ceil(n / 3)} tok`;
    });
    console.log(`[tools size]\n${rows.join('\n')}\n${'total'.padEnd(16)} ${String(total).padStart(5)} chars ≈ ${Math.ceil(total / 3)} tok`);
    expect(total).toBeLessThan(24_000);
  });
});

describe('parsing (aliases, sentinels, ranges)', () => {
  const tools = createAgentTools(fakeImpls());
  const get = (n: string): ToolDef => tools.find((t) => t.name === n) as ToolDef;

  it('evaluate_target: alias → real key, rule sentinels 0 → null', () => {
    const p = get('evaluate_target').parse({ target: modelTarget(0.25), rule: MODEL_RULE });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.value).toEqual({
      target: { legs: [{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 }] },
      rule: {
        pool: 'v2:2',
        kind: 'recentre',
        widthPct: 1.2,
        checkSec: 300,
        delaySec: 0,
        thresholdPct: 0,
        minIncentiveUsdPerDay: null,
        exitIfIncentiveBelowUsdPerDay: 2,
        stopLossPctNav: null,
        maxFiresPer24h: 2,
        expiresInH: 48,
      },
    });
  });

  it('evaluate_target: idleUsdShare passes through when set (0..1), is omitted when null, ARG_RANGE outside', () => {
    const set = get('evaluate_target').parse({ target: { legs: [], idleUsdShare: 0.5 }, rule: null });
    expect(set.ok && (set.value as { target: unknown }).target).toEqual({ legs: [], idleUsdShare: 0.5 });
    const none = get('evaluate_target').parse({ target: { legs: [], idleUsdShare: null }, rule: null });
    expect(none.ok && (none.value as { target: unknown }).target).toEqual({ legs: [] });
    const bad = get('evaluate_target').parse({ target: { legs: [], idleUsdShare: 1.2 }, rule: null });
    expect(!bad.ok && bad.err).toBe('ARG_RANGE');
  });

  it('UNKNOWN_ALIAS for a pool that is not an alias (strict, exact)', () => {
    for (const pool of ['POOL_9', 'pool_3', 'v2:2']) {
      const p = get('evaluate_target').parse({ target: { legs: [{ pool, widthPct: 1.2, fracNav: 0.2 }], idleUsdShare: null }, rule: null });
      expect(p.ok).toBe(false);
      if (!p.ok) {
        expect(p.err).toBe('UNKNOWN_ALIAS');
        expect(leakScan(p.hint)).toEqual([]);
      }
    }
    const q = get('quick_check').parse({ pool: 'TOKEN_A', widthPct: null, fracNav: 0.1 });
    expect(q.ok ? null : q.err).toBe('UNKNOWN_ALIAS');
  });

  it('ARG_RANGE for out-of-range numbers and width/pool mismatches; ARGS_SCHEMA for shape errors', () => {
    const ev = get('evaluate_target');
    const cases: Array<[unknown, string]> = [
      [{ target: modelTarget(0.9), rule: null }, 'ARG_RANGE'],
      [{ target: { legs: [{ pool: 'POOL_2', widthPct: 1.2, fracNav: 0.2 }], idleUsdShare: null }, rule: null }, 'ARG_RANGE'],
      [{ target: { legs: [{ pool: 'POOL_3', widthPct: null, fracNav: 0.2 }], idleUsdShare: null }, rule: null }, 'ARG_RANGE'],
      [{ target: { legs: [{ pool: 'POOL_3', widthPct: 1.2, fracNav: 0.2 }, { pool: 'POOL_3', widthPct: 2.4, fracNav: 0.1 }], idleUsdShare: null }, rule: null }, 'ARG_RANGE'],
      [{ target: modelTarget(0.2), rule: { ...MODEL_RULE, expiresInH: 100 } }, 'ARG_RANGE'],
      [{ target: modelTarget(0.2), rule: { ...MODEL_RULE, pool: 'POOL_1' } }, 'ARG_RANGE'], // rule pool not a leg
      [{ target: { legs: [{ pool: 'POOL_3', widthPct: 1.3, fracNav: 0.2 }], idleUsdShare: null }, rule: null }, 'ARGS_SCHEMA'], // not a tick width
      [{ target: modelTarget(0.2) }, 'ARGS_SCHEMA'], // missing rule (required, nullable)
      [{ target: modelTarget(0.2), rule: null, extra: 1 }, 'ARGS_SCHEMA'],
    ];
    for (const [input, code] of cases) {
      const p = ev.parse(input);
      expect(p.ok ? 'ok' : p.err, JSON.stringify(input)).toBe(code);
    }
  });

  it('memory tools: sentinels ANY/""/0 → null/defaults', () => {
    const p = get('mem_decisions').parse({ kind: 'ANY', action: 'HOLD', trigger: 'ANY', chosenFamily: 'POOL_3_RANGE', matured: 'any', minRegretUsd: 0, sort: 'recent', lookbackSessions: 0, limit: 0 });
    expect(p.ok && p.value).toEqual({ kind: null, action: 'HOLD', trigger: null, chosenFamily: 'POOL_3_RANGE', matured: null, minRegretUsd: null, sort: 'recent', lookbackSessions: 200, limit: 5 });
    const n = get('mem_notes').parse({ kind: 'LESSON', status: 'ANY', tag: 'ANY', text: '', limit: 11 });
    expect(n.ok ? 'ok' : n.err).toBe('ARG_RANGE');
  });

  it('submit_decision: de-anonymizes to real keys; HOLD/PROPOSE consistency; justification/cites checked', () => {
    const sd = get('submit_decision');
    const ok = sd.parse(
      proposeInput(0.25, ['t1', 'B'], {
        memory: {
          plan: null,
          hypotheses: [],
          notes: [
            {
              kind: 'LESSON',
              text: 'wider POOL_3 band after falling incentives',
              tags: ['range'],
              evidence: ['D5'],
              claim: { metric: 'in90Band', filter: { trigger: 'ANY', family: 'POOL_3_RANGE', incentiveTrend: 'down', volRegime: 'any', epochPhase: 'any' }, op: '>=', threshold: 0.8, minN: 20, window: 100 },
              supersedes: '',
              confidence: 'low',
            },
          ],
          retireRule: '',
        },
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const d = ok.value as import('../../src/agentic/contract.ts').AgentDecision;
      expect(d.target?.legs[0]?.pool).toBe('v2:2');
      expect(d.rule?.pool).toBe('v2:2');
      expect(d.memory?.retireRule).toBeNull();
      expect(d.memory?.notes[0]?.supersedes).toBeNull();
      expect(d.memory?.notes[0]?.claim?.filter).toEqual({ trigger: null, family: 'POOL_3_RANGE', incentiveTrend: 'down', volRegime: null, epochPhase: null });
    }
    const holdWithTarget = sd.parse({ ...proposeInput(0.2, ['t1']), decision: 'HOLD' });
    expect(holdWithTarget.ok ? 'ok' : holdWithTarget.err).toBe('ARG_RANGE');
    const longJ = sd.parse(proposeInput(0.2, ['t1'], { justification: 'x'.repeat(301) }));
    expect(longJ.ok ? 'ok' : longJ.err).toBe('ARG_RANGE');
    const badCite = sd.parse(proposeInput(0.2, ['call-1']));
    expect(badCite.ok ? 'ok' : badCite.err).toBe('ARG_RANGE');
  });
});

describe('executor', () => {
  it('ok envelope: id t<n>, left, anonymized + display-rounded data; evaluations recorded with the derived seed', async () => {
    const impls = fakeImpls();
    const { s } = session({ impls });
    const c = await s.execute(call('evaluate_target', { target: modelTarget(0.25), rule: MODEL_RULE }));
    const e = env(c);
    expect(e.ok).toBe(true);
    expect(e.id).toBe('t1');
    expect(e.left).toBe(7);
    expect(c.charged).toBe(true);
    expect(c.content).toBe(JSON.stringify(JSON.parse(c.content))); // minified
    expect(leakScan(c.content)).toEqual([]);
    expect(c.content).toContain('"pool":"POOL_3"');
    expect(c.content).toContain('"tokCShare":0.182');
    expect(c.content).not.toMatch(/\d\.\d{4,}/); // display rounding
    expect(c.seed).toBe(deriveSeed(snap.sessionId, 1, { target: modelTarget(0.25), rule: MODEL_RULE }));
    expect(impls.evalSeeds).toEqual([c.seed]);
    expect(s.evaluations).toHaveLength(1);
    expect(s.evaluations[0]?.target.legs[0]?.pool).toBe('v2:2');
    expect(s.outputs.t1).toBe(c.content);
  });

  it('errors are envelopes: ARGS_INVALID_JSON / UNKNOWN_TOOL / ARG_RANGE charged; INTERNAL not charged', async () => {
    const impls = fakeImpls({ quickCheckThrows: true });
    const { s } = session({ impls });
    const a = await s.execute({ toolUseId: 'x1', name: 'evaluate_target', input: null, rawArguments: '{"target": ' });
    expect(env(a)).toMatchObject({ ok: false, err: 'ARGS_INVALID_JSON', id: 't1', left: 7 });
    expect(a.isError && a.charged).toBe(true);
    const b = await s.execute(call('get_price', {}));
    expect(env(b)).toMatchObject({ ok: false, err: 'UNKNOWN_TOOL', left: 6 });
    const c = await s.execute(call('quick_check', { pool: 'POOL_3', widthPct: 1.2, fracNav: 0.7 }));
    expect(env(c)).toMatchObject({ ok: false, err: 'ARG_RANGE', left: 5 });
    const d = await s.execute(call('quick_check', { pool: 'POOL_3', widthPct: 1.2, fracNav: 0.2 }));
    expect(env(d)).toMatchObject({ ok: false, err: 'INTERNAL', left: 5 });
    expect(d.charged).toBe(false);
    expect(leakScan(d.content)).toEqual([]); // the thrown message (with a real key) never reaches the model
  });

  it('implementation errors (NOT_REALIZABLE) are charged and anonymized', async () => {
    const { s } = session();
    const c = await s.execute(call('quick_check', { pool: 'POOL_3', widthPct: 1.2, fracNav: 0.45 }));
    expect(env(c)).toMatchObject({ ok: false, err: 'NOT_REALIZABLE', left: 7 });
    expect(c.content).toContain('POOL_3');
    expect(leakScan(c.content)).toEqual([]);
  });

  it('DUPLICATE_CALL: identical name + args answered without running, not charged', async () => {
    const impls = fakeImpls();
    const { s } = session({ impls });
    await s.execute(call('evaluate_target', { target: modelTarget(0.25), rule: MODEL_RULE }, 'a'));
    const dup = await s.execute(call('evaluate_target', { rule: MODEL_RULE, target: modelTarget(0.25) }, 'b')); // key order irrelevant
    expect(env(dup)).toMatchObject({ ok: false, err: 'DUPLICATE_CALL', id: 't2', left: 7 });
    expect(dup.content).toContain('t1');
    expect(dup.charged).toBe(false);
    expect(impls.evalSeeds).toHaveLength(1);
  });

  it('budget: TOOL_BUDGET_EXHAUSTED beyond the limit (not charged); memory tools ≤ 3', async () => {
    const { s } = session({ max: 2 });
    await s.execute(call('vol_forecasts', { series: 'S' }));
    await s.execute(call('vol_forecasts', { series: 'R' }));
    const c = await s.execute(call('vol_forecasts', { series: 'both' }));
    expect(env(c)).toMatchObject({ ok: false, err: 'TOOL_BUDGET_EXHAUSTED', left: 0 });
    expect(c.charged).toBe(false);
    const m = session();
    for (const id of ['D1', 'D2', 'D3']) await m.s.execute(call('mem_decision', { id, detail: 'concise' }));
    const fourth = await m.s.execute(call('mem_decision', { id: 'D4', detail: 'concise' }));
    expect(env(fourth)).toMatchObject({ ok: false, err: 'TOOL_BUDGET_EXHAUSTED', left: 5 });
  });

  it('caps outputs at 4,000 chars with deterministic truncation', async () => {
    const run = async (): Promise<string> => {
      const { s } = session({ impls: fakeImpls({ bigOutput: true }) });
      return (await s.execute(call('evaluate_target', { target: modelTarget(0.25), rule: null }))).content;
    };
    const a = await run();
    expect(a.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(a)).toMatchObject({ ok: true, truncated: true, data: { pass: true } });
    expect(await run()).toBe(a);
  });

  it('memory tools pass sentinel-resolved queries to the injected reader', async () => {
    const { s } = session();
    const c = await s.execute(call('mem_stats', { metric: 'calibration', groupBy: 'trigger', lastGraded: 0, lookbackSessions: 50 }));
    expect(JSON.parse(c.content).data.q).toEqual({ metric: 'calibration', groupBy: 'trigger', window: { lastGraded: null, lookbackSessions: 50 } });
  });

  it('terminal call: parsed only (no charge, no envelope); invalid JSON reported', async () => {
    const { s } = session();
    const t = await s.execute(call('submit_decision', proposeInput(0.25, ['t1'])));
    expect(t.terminal).toBe(true);
    expect(t.charged).toBe(false);
    expect(t.decision?.ok).toBe(true);
    const bad = await s.execute({ toolUseId: 'z', name: 'submit_decision', input: null, rawArguments: 'not json' });
    expect(bad.decision).toMatchObject({ ok: false, err: 'ARGS_INVALID_JSON' });
  });
});

describe('Hedera Agent Kit plugin (liquidityos-agent)', () => {
  it('exposes the 12 tools through ToolDiscovery (query tools + one other)', () => {
    const tools = createAgentTools(fakeImpls());
    const runner = new AgentKitToolRunner({ tools, budgetBlock: () => null });
    try {
      expect(runner.discovered).toEqual([...tools.slice(0, 11).map((t) => `${t.name}:query`), 'submit_decision:other']);
      expect(runner.api.listTools()).toHaveLength(12);
      const plugin = liquidityOsAgentPlugin(runner.session);
      expect(plugin.name).toBe(AGENT_PLUGIN_NAME);
      expect(new SessionCallLimitPolicy(runner.session).relevantTools).not.toContain(TOOL_NAMES.SUBMIT_DECISION);
    } finally {
      runner.close();
    }
  });

  it('runs calls through the kit runner with byte-identical envelopes to the direct runner', async () => {
    const script: ToolCallRequest[] = [
      call('evaluate_target', { target: modelTarget(0.25), rule: MODEL_RULE }),
      call('evaluate_target', { target: { legs: [{ pool: 'POOL_9', widthPct: 1.2, fracNav: 0.2 }], idleUsdShare: null }, rule: null }),
      call('quick_check', { pool: 'POOL_3', widthPct: 1.2, fracNav: 0.45 }),
      call('simulate_policy', { horizonDays: 7, variants: [{ target: modelTarget(0.25), rule: MODEL_RULE }], scenario: { incentiveMultAfterEpoch: 1, rVolMult: 1, sVolMult: 1, crowdingMult: 1 } }),
      call('mem_notes', { kind: 'ANY', status: 'SUPPORTED', tag: 'ANY', text: '', limit: 0 }),
      call('submit_decision', proposeInput(0.25, ['t1'])),
    ];
    const direct = session();
    const viaKit = session();
    const runner = new AgentKitToolRunner({ tools: viaKit.tools, budgetBlock: (m) => viaKit.s.budgetBlock(m) });
    viaKit.s.invoker = runner;
    try {
      for (const r of script) {
        const a = await direct.s.execute(r);
        const b = await viaKit.s.execute(r);
        expect(b.content).toBe(a.content);
        expect(b.decision).toEqual(a.decision);
      }
      expect(viaKit.s.evaluations).toEqual(direct.s.evaluations);
    } finally {
      runner.close();
    }
  });

  it('the session call-limit policy blocks in the kit pipeline → TOOL_BUDGET_EXHAUSTED (not charged)', async () => {
    const tools = createAgentTools(fakeImpls());
    let blocked = true;
    const runner = new AgentKitToolRunner({ tools, budgetBlock: () => (blocked ? 'budget used' : null) });
    const s = new ToolSession({ snap, tools, memory: fakeImpls().memory, maxInvestigationCalls: 8, invoker: runner });
    try {
      const c = await s.execute(call('vol_forecasts', { series: 'S' }));
      expect(env(c)).toMatchObject({ ok: false, err: 'TOOL_BUDGET_EXHAUSTED', left: 8 });
      expect(c.charged).toBe(false);
      blocked = false;
      const d = await s.execute(call('vol_forecasts', { series: 'R' }));
      expect(env(d).ok).toBe(true);
    } finally {
      runner.close();
    }
  });
});

describe('anonymization of tool outputs', () => {
  it('never shows real price levels or keys from the fixture', async () => {
    const { s } = session();
    const outs: string[] = [];
    for (const r of [
      call('inspect_pool', { pool: 'POOL_1', view: 'liquidity', lookbackH: 24 }),
      call('capacity', { pool: 'POOL_3', widthPct: 1.2 }),
      call('backtest_rule', { rules: [{ rule: MODEL_RULE, fracNav: 0.25 }], days: 7 }),
      call('simulate_policy', { horizonDays: 3, variants: [{ target: modelTarget(0.25), rule: null }], scenario: { incentiveMultAfterEpoch: 0.5, rVolMult: 1, sVolMult: 1, crowdingMult: 1 } }),
    ]) {
      outs.push((await s.execute(r)).content);
    }
    const all = outs.join('\n');
    expect(leakScan(all, [String(FIX_S), String(FIX_R)])).toEqual([]);
    expect(all).toContain('TOKEN_A'); // "HBAR" in a note string was replaced
  });
});
