/**
 * Dashboard API for agent-mode runs (src/api/agent-view.ts + src/api/app.ts): decider / appetite on /api/state and
 * /api/runs, the `agent` block, /api/sessions and /api/sessions/:id (public transcript records only). Synthetic replay
 * runs (scripted LLM sessions and the engine decider) on the agent-mode test fixtures; no network, no LLM.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import { policyConfig } from '../../src/policy/config.ts';
import { agentHistory, agentOpts, agentPlan, fixedEngineSim, HOUR, onceEngineSim, RUN_START, SessionScriptProvider, testEngine } from '../core/agent-fixtures.ts';
import type { EarnSynth } from '../core/synthetic-earn.ts';

let h: EarnSynth;
let app: ReturnType<typeof createApp>;
const get = async (path: string): Promise<any> => (await app.request(path)).json();
const LLM = 'api-agent-llm';
const ENG = 'api-agent-eng';

beforeAll(async () => {
  h = agentHistory(4);
  const llm = AgentLoop.create(
    agentOpts(h, LLM, { decider: 'agent', provider: new SessionScriptProvider(agentPlan(8)), policyEngine: testEngine(onceEngineSim()), risk: 'conservative' }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000, perActionMaxUsd: 50 })),
  );
  await llm.runWindow(RUN_START, RUN_START + 3 * HOUR);
  const eng = AgentLoop.create(agentOpts(h, ENG, { decider: 'engine', policyEngine: testEngine(fixedEngineSim()) }, {}, RUN_START, policyConfig({ dailyTurnoverMaxUsd: 1_000_000 })));
  await eng.runWindow(RUN_START, RUN_START + 2 * HOUR);
  app = createApp(h.db, { controlToken: undefined, accountsFile: '/nonexistent/accounts.json' });
}, 120_000);

describe('agent-mode API', () => {
  it('/api/runs exposes decider and appetite (null for other runs)', async () => {
    const { runs } = await get('/api/runs');
    const l = runs.find((r: any) => r.id === LLM);
    const e = runs.find((r: any) => r.id === ENG);
    expect(l).toMatchObject({ decider: 'agent', appetite: 'conservative', earning: true });
    expect(e).toMatchObject({ decider: 'engine', appetite: 'balanced' });
    expect(l.labels).toContain('AGENT MODE (LLM agent)');
    expect(e.labels).toContain('AGENT MODE (engine policy)');
  });

  it('/api/state: decider, appetite and the agent block (latest session, rules, memory digest, deviation, risk budget)', async () => {
    const s = await get(`/api/state?run=${LLM}`);
    expect(s).toMatchObject({ decider: 'agent', appetite: 'conservative', run: { id: LLM, decider: 'agent', appetite: 'conservative', engineVersion: 'earn-1.1.0' } });
    const a = s.agent;
    expect(a).toMatchObject({ label: 'AGENT MODE', decider: 'agent', appetite: 'conservative', engineVersion: 'earn-1.1.0' });
    // latest session: trigger, briefing summary, tool calls, decision, validation, justification with citations, cost
    const ls = a.latestSession;
    expect(ls.sessionId).toMatch(new RegExp(`^${LLM}:S\\d+$`));
    expect(ls.trigger.length).toBeGreaterThan(0);
    expect(ls.briefing.chars).toBeGreaterThan(100);
    expect(typeof ls.briefing.excerpt).toBe('string');
    expect(Array.isArray(ls.toolCalls)).toBe(true);
    expect(ls.toolCalls.at(-1).name).toBe('submit_decision');
    expect(ls.decision).toMatchObject({ decision: expect.any(String), justification: expect.any(String) });
    expect(Array.isArray(ls.decision.citations)).toBe(true);
    expect(ls.cost).toMatchObject({ usd: expect.any(Number), inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
    expect(ls.transcript.hash).toMatch(/^[0-9a-f]{64}$/);
    // standing rules: the agent's rule R1
    expect(a.rules.active.length + a.rules.ended.length).toBeGreaterThan(0);
    const r1 = [...a.rules.active, ...a.rules.ended].find((r: any) => r.id === 'R1');
    expect(r1).toMatchObject({ pool: 'v2:2', kind: 'recentre' });
    // memory digest: plan written by session 1
    expect(a.memory.events).toBeGreaterThan(0);
    expect(a.memory.digest.plan.text).toMatch(/small concentrated leg/);
    expect(a.memory.digest).toHaveProperty('hyp');
    expect(a.memory.digest).toHaveProperty('notes');
    // deviation summary (no grade has matured in a 3-hour run) and the risk budget vs the conservative limit
    expect(a.deviation.day1).toMatchObject({ graded: 0, deviations: 0, deviationValueUsd: null });
    expect(a.riskBudget).toMatchObject({ appetite: 'conservative', limitWorstWeekPctNav: 1 });
    expect(a.riskBudget.usedWorstWeekPctNav === null || typeof a.riskBudget.usedWorstWeekPctNav === 'number').toBe(true);
    expect(a.counters.sessions).toBeGreaterThanOrEqual(2);
    expect(a.engineChoice).toMatchObject({ id: expect.any(String), decision: expect.stringMatching(/HOLD|PROPOSE/) });
  });

  it('/api/state of an engine-decider run: the session has no tool calls and no LLM cost', async () => {
    const s = await get(`/api/state?run=${ENG}`);
    expect(s.decider).toBe('engine');
    const ls = s.agent.latestSession;
    expect(ls.toolCalls).toEqual([]);
    expect(ls.cost.usd).toBe(0);
    expect(ls.model).toBe('engine-earn-1.1.0');
    expect(ls.transcript).toBeNull();
  });

  it('/api/sessions?run= lists sessions newest first; /api/sessions/:id serves public records only', async () => {
    const list = await get(`/api/sessions?run=${LLM}`);
    expect(list).toMatchObject({ runId: LLM, decider: 'agent' });
    expect(list.items.length).toBeGreaterThanOrEqual(2);
    expect(list.items[0].seq).toBeGreaterThan(list.items[1].seq);
    const s1 = list.items.at(-1);
    expect(s1).toMatchObject({ end: 'ACCEPTED', decision: 'PROPOSE', toolCalls: ['evaluate_target', 'submit_decision'] });
    const res = await app.request(`/api/sessions/${encodeURIComponent(s1.sessionId)}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"rawBody"/);
    expect(text).not.toMatch(/"latencyMs"/);
    const d = JSON.parse(text).session;
    expect(d.records[0]).toMatchObject({ idx: 0, type: 'header' });
    expect(d.records.map((r: any) => r.type)).toEqual(expect.arrayContaining(['request', 'response', 'tool', 'validation', 'outcome']));
    expect(d.decision.citations).toEqual([{ id: 't1', source: 'tool evaluate_target' }]);
    expect(d.toolCalls[0].output.length).toBeGreaterThan(10);
    expect(d.note).toMatch(/thinking appears only as sha256/);
    expect((await app.request('/api/sessions/nope')).status).toBe(404);
    const eng = await get(`/api/sessions?run=${ENG}`);
    expect(eng.items[0]).toMatchObject({ decider: 'engine', toolCalls: [] });
  });

  it('/api/cycles/:id of a session row carries the agent session view', async () => {
    const list = await get(`/api/sessions?run=${LLM}`);
    const c = await get(`/api/cycles/${encodeURIComponent(list.items[0].cycleId)}`);
    expect(c.run).toMatchObject({ id: LLM, decider: 'agent' });
    expect(c.agentSession.sessionId).toBe(list.items[0].sessionId);
  });

  it('there is no force-trade endpoint', async () => {
    expect((await app.request('/api/control/trade', { method: 'POST' })).status).toBe(404);
  });
});
