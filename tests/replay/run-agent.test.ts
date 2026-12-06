/**
 * Agent-mode replay harness (src/replay/run-agent.ts) on a synthetic four-pool history with the cheap fake simulator:
 * an engine-decider replay through runAgentReplay (report shape, metrics, baselines, process metrics, worst week),
 * the data-discipline guards (HOLDOUT-1 always refused, HOLDOUT-2 only with allowHoldout2), the run budget on the
 * loop clock, and the pure helpers.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { EARN_BASELINE_NAMES } from '../../src/replay/baselines-earn.ts';
import type { EarnNavPoint } from '../../src/replay/metrics-earn.ts';
import {
  AgentRunBudget,
  agentModeSeries,
  assertAgentDataDiscipline,
  blockBootstrapCi90,
  deleteAgentRun,
  deviationClass,
  readAgentReport,
  LlmOutageError,
  runAgentReplay,
  worstRealizedWeek,
  type AgentReplayReport,
} from '../../src/replay/run-agent.ts';
import { agentResultsMarkdown, weekRuns } from '../../src/replay/agent-results-md.ts';
import { HOLDOUT, HOLDOUT2, HOLDOUT2_MIN_DATA_TS, Holdout2Error, HoldoutError, TUNE, DEV_MIN_DATA_TS } from '../../src/replay/windows.ts';
import { migrate } from '../../src/store/db.ts';
import { LlmProviderError } from '../../src/agent/llm/types.ts';
import type { ToolLoopProvider } from '../../src/agentic/contract.ts';
import Database from 'better-sqlite3';
import { agentHistory, agentPlan, DATA_FLOOR, DAY, fixedEngineSim, HOUR, RUN_START, SessionScriptProvider, testEngine } from '../core/agent-fixtures.ts';
import { EARN_SERIES, type EarnSynth } from '../core/synthetic-earn.ts';

const SRC = { ...EARN_SERIES, staking: new HistoricalStakingApr(undefined) };
const END = RUN_START + 2 * DAY;
const window = { name: 'synthetic', start: RUN_START, end: END };

let h: EarnSynth;
let rep: AgentReplayReport;

beforeAll(async () => {
  h = agentHistory(13);
  rep = await runAgentReplay({
    db: h.db,
    window,
    decider: 'engine',
    minDataTs: DATA_FLOOR,
    runId: 'agent-engine-synth',
    label: 'synthetic engine-decider replay',
    policyEngine: testEngine(fixedEngineSim()),
    sourceOptions: SRC,
    baselineSourceOptions: SRC,
    extra: { marker: 7 },
  });
}, 240_000);

describe('runAgentReplay (engine decider, synthetic)', () => {
  it('stores an agent-replay report with the engine policy and every earning baseline', () => {
    const r = readAgentReport(h.db, 'agent-engine-synth');
    expect(r?.kind).toBe('agent-replay-report');
    expect(r?.label).toBe('REPLAY');
    expect(rep.decider).toBe('engine');
    expect(rep.engineVersion).toBe('earn-1.1.0');
    expect(rep.appetite).toBe('balanced');
    expect(rep.riskBudget.worstWeekPctNav).toBe(3);
    expect(rep.agentKey).toBe('engine_policy_1_1');
    expect(Object.keys(rep.strategies).sort()).toEqual(['engine_policy_1_1', ...EARN_BASELINE_NAMES].sort());
    expect(rep.marker).toBe(7);
    expect(rep.minDataTs).toBe(DATA_FLOOR);
    expect(rep.model).toBe('engine-earn-1.1.0');
    expect(rep.kappaFee['v2:2']).toBe(0.7);
    expect(rep.cycles).toBeGreaterThanOrEqual(48);
    expect(rep.windowEnd).toBe(END);
    const run = h.db.prepare('SELECT status, window_start, window_end, params_json FROM runs WHERE id = ?').get('agent-engine-synth') as { status: string; window_start: number; window_end: number; params_json: string };
    expect(run).toMatchObject({ status: 'done', window_start: RUN_START, window_end: END });
    const p = JSON.parse(run.params_json);
    expect(p.engineVersion).toBe('earn-1.1.0');
    expect(p.earning.decider).toBe('engine');
    expect(p.agent.staticCacheTtl).toBe('1h');
  });

  it('the series is hourly + end and matches the stored marks; the hold benchmark agrees with the baseline', () => {
    const s = agentModeSeries(h.db, 'agent-engine-synth', RUN_START, END);
    const ts = s.points.map((p) => p.ts);
    expect(ts[ts.length - 1]).toBe(END);
    expect(ts.filter((t) => (t - RUN_START) % HOUR === 0).length).toBeGreaterThanOrEqual(48);
    expect(rep.holdConsistencyUsd).not.toBeNull();
    expect(rep.holdConsistencyUsd as number).toBeLessThan(0.05);
    const m = rep.strategies[rep.agentKey]!;
    expect(m.switches).toBeGreaterThanOrEqual(1);
    expect(m.excessVsUnmanagedUsd).not.toBeNull();
  });

  it('process metrics: sessions, engine agreement (engine decider deviates never), fires, grades', () => {
    const pm = rep.process;
    expect(pm.sessions).toBeGreaterThan(3);
    expect(pm.sessionsByTrigger.SWITCH).toBe(1);
    expect(pm.deviation.deviating).toBe(0);
    expect(pm.deviation.valueD7Usd).toBe(0);
    expect(pm.executedSessions).toBeGreaterThanOrEqual(1);
    expect(pm.ruleFires).toBeGreaterThanOrEqual(0);
    expect(pm.cost.usd).toBe(0);
    expect(pm.requestsPerSession.mean).toBeNull();
    expect(rep.graded).toBeGreaterThan(0);
    expect(rep.process.regret.meanD7Usd).not.toBeNull();
    expect(rep.budget).toBeNull();
    expect(rep.worstWeek[rep.agentKey]!.budgetPctNav).toBe(3);
  });

  it('AGENT_RESULTS.md: REPLAY label, windows, the engine table with baselines, HOLDOUT-2 pending, LLM pending with commands and costs', () => {
    h.db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) SELECT 'agent-engine-validate', mode, label, created_at, window_start, window_end, params_json, status, report_json FROM runs WHERE id = 'agent-engine-synth'`).run();
    const md = agentResultsMarkdown({ db: h.db, kappaFile: '/nonexistent/kappa.json', generatedAt: 'test' });
    expect(md).toMatch(/^# Agent mode — REPLAY results/);
    expect(md).toMatch(/not profit/);
    for (const m of md.matchAll(/profit/gi)) expect(md.slice(Math.max(0, (m.index ?? 0) - 4), m.index)).toBe('not '); // never "profit" except "not profit"
    expect(md).toMatch(/\| \*\*HOLDOUT-2\*\* \| 2026-03-08 → 2026-06-05 \| 89 \| 2026-03-01 \|/);
    expect(md).toMatch(/### VALIDATE[\s\S]*\| \*\*engine-1\.1 policy\*\* \|/);
    expect(md).toMatch(/naive farmer pool 2/);
    expect(md).toMatch(/### TUNE\n\nNot run yet/);
    expect(md).toMatch(/## 4\. HOLDOUT-2[\s\S]*Not run yet/);
    expect(md).toMatch(/pending a key/);
    expect(md).toMatch(/scripts\/llm-probe\.ts --yes/);
    expect(md).toMatch(/agent dev --window dev-week --yes/);
    expect(md).toMatch(/agent holdout2 agent --holdout2 --week A/);
    expect(md).toMatch(/## 5\. One-week windows[\s\S]*### DEV_WEEK 2026-11-18 → 2026-11-25[^\n]*\n\nNot run yet/);
    expect(md).toMatch(/### HOLDOUT-2 week B 2026-05-10 → 2026-05-17/);
    expect(md).toMatch(/\| openai\/gpt-6-luna \| \d+ \| \$[\d.]+ \| \$[\d.]+ \|/);
    expect(md).toMatch(/claude-sonnet-5-5/);
    expect(md).toMatch(/does not reach back to March/);
  });

  it('AGENT_RESULTS.md §5: the engine and LLM runs of a week side by side; repeats as passes with consistency; failed runs left out', () => {
    const copy = (id: string, status: string, patch: (r: Record<string, unknown>) => void): void => {
      const j = JSON.parse((h.db.prepare("SELECT report_json FROM runs WHERE id = 'agent-engine-synth'").get() as { report_json: string }).report_json) as Record<string, unknown>;
      j.runId = id;
      patch(j);
      h.db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) SELECT ?, mode, label, created_at, window_start, window_end, params_json, ?, ? FROM runs WHERE id = 'agent-engine-synth'`).run(id, status, JSON.stringify(j));
    };
    const llm = (r: Record<string, unknown>): void => {
      r.decider = 'agent';
      r.model = 'probe-model';
      const s = r.strategies as Record<string, unknown>;
      s.agent_llm = s.engine_policy_1_1;
      (r.worstWeek as Record<string, unknown>).agent_llm = (r.worstWeek as Record<string, unknown>).engine_policy_1_1;
      r.agentKey = 'agent_llm';
    };
    copy('agent-engine-dev_week', 'done', () => {});
    copy('agent-dev-dev_week-probe-model', 'done', llm);
    copy('agent-dev-dev_week-probe-model-r1', 'done', llm);
    copy('agent-dev-dev_week-other-model', 'failed', llm);
    copy('holdout2-agent-probe-model-wB', 'done', llm);
    const w = weekRuns(h.db, 'agent-engine-dev_week', 'agent-dev-dev_week-', '');
    expect(w.engine?.runId).toBe('agent-engine-dev_week');
    expect(w.llm.map((r) => [r.runId, r.pass])).toEqual([
      ['agent-dev-dev_week-probe-model', 0],
      ['agent-dev-dev_week-probe-model-r1', 1],
    ]);
    expect(weekRuns(h.db, 'x', 'holdout2-agent-', '-wA').llm).toEqual([]);
    expect(weekRuns(h.db, 'x', 'holdout2-agent-', '-wB').llm.map((r) => r.runId)).toEqual(['holdout2-agent-probe-model-wB']);
    const md = agentResultsMarkdown({ db: h.db, kappaFile: '/nonexistent/kappa.json', generatedAt: 'test' });
    const sec = md.slice(md.indexOf('### DEV_WEEK'), md.indexOf('### HOLDOUT-2 week A'));
    expect(sec).toMatch(/\| \*\*engine-1\.1\*\* \(decider `engine`\) \|/);
    expect(sec).toMatch(/\| \*\*LLM agent\*\* `probe-model` pass 1 \|[^\n]*sessions, LLM \$0\.00/);
    expect(sec).toMatch(/\| \*\*LLM agent\*\* `probe-model` pass 2 \|/);
    expect(sec).toMatch(/Consistency of `probe-model` over 2 passes of the same frozen configuration: excess vs hold [^\n]*decision flips 0/);
    expect(sec).toMatch(/\| hold \(initial tokens\) \|/);
    expect(sec).toMatch(/Run `agent-dev-dev_week-probe-model`/);
    expect(sec).not.toMatch(/other-model/);
    expect(md).toMatch(/\*\*Status:\*\* 3 completed LLM replay run/);
  });

  it('refuses to create the same run id twice; replace deletes every owned row first', async () => {
    await expect(runAgentReplay({ db: h.db, window, decider: 'engine', minDataTs: DATA_FLOOR, runId: 'agent-engine-synth', policyEngine: testEngine(fixedEngineSim()), sourceOptions: SRC, includeBaselines: false })).rejects.toThrow(/already exists/);
    deleteAgentRun(h.db, 'agent-engine-synth-x');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE id = ?').get('agent-engine-synth-x')).toEqual({ n: 0 });
  });
});

describe('runAgentReplay (agent decider, scripted provider)', () => {
  let a: AgentReplayReport;
  let prov: SessionScriptProvider;
  beforeAll(async () => {
    prov = new SessionScriptProvider(agentPlan(48));
    a = await runAgentReplay({
      db: h.db,
      window: { name: 'synthetic', start: RUN_START, end: RUN_START + DAY },
      decider: 'agent',
      provider: prov,
      budget: { dailyCapUsd: 1, runCapUsd: 2 },
      minDataTs: DATA_FLOOR,
      runId: 'agent-llm-synth',
      policyEngine: testEngine(fixedEngineSim()),
      sourceOptions: SRC,
      includeBaselines: false,
    });
  }, 240_000);

  it('records the sessions, tools, validation rejections, deviations and the run budget', () => {
    expect(a.decider).toBe('agent');
    expect(a.agentKey).toBe('agent_llm');
    expect(a.model).toBe('scripted-agent');
    expect(a.promptVersion).toMatch(/^[0-9a-f]{64}$/);
    const p = a.process;
    expect(p.sessions).toBe(prov.sessions);
    expect(p.sessions).toBeGreaterThanOrEqual(3);
    expect(p.toolsByName.evaluate_target).toBe(1);
    expect(p.toolsByName.submit_decision).toBeGreaterThanOrEqual(p.sessions + 1);
    // session 2 proposes an unevaluated target: rejected (default policy: the daily turnover cap binds first), then HOLD
    expect(Object.values(p.validationRejectionsByCode).reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1);
    expect(p.validationAttempts).toBe(p.toolsByName.submit_decision);
    expect(p.firstAttemptRejectionRate).toBeGreaterThan(0);
    expect(p.requestsPerSession.mean).toBeGreaterThanOrEqual(1);
    expect(p.toolCallsPerSession.mean).toBeGreaterThanOrEqual(1);
    expect(p.executedSessions).toBe(1);
    expect(p.deviation.agreeing + p.deviation.deviating).toBe(p.sessions);
    expect(a.budget).toMatchObject({ dailyCapUsd: 1, runCapUsd: 2, denied: 0 });
    expect(a.budget!.requests).toBeGreaterThanOrEqual(p.sessions);
    // the audit rows are dated on the replay day, never the wall-clock day
    const days = h.db.prepare('SELECT DISTINCT day FROM llm_calls').all() as Array<{ day: string }>;
    const replayDays = [RUN_START, RUN_START + DAY - 1].map((t) => new Date(t * 1000).toISOString().slice(0, 10));
    expect(days.length).toBeGreaterThan(0);
    for (const d of days) expect(replayDays).toContain(d.day);
    expect(days.map((d) => d.day)).not.toContain(new Date().toISOString().slice(0, 10));
  });

  it('a session cap ends the window early at the next hour', async () => {
    const r = await runAgentReplay({
      db: h.db,
      window: { name: 'synthetic', start: RUN_START, end: RUN_START + DAY },
      decider: 'agent',
      provider: new SessionScriptProvider(agentPlan(48)),
      minDataTs: DATA_FLOOR,
      runId: 'agent-llm-synth-cap',
      policyEngine: testEngine(fixedEngineSim()),
      sourceOptions: SRC,
      includeBaselines: false,
      gradeAfterWindow: false,
      maxSessions: 2,
    });
    expect(r.process.sessions).toBe(2);
    expect(r.windowEnd).toBeLessThan(RUN_START + DAY);
    expect((r.windowEnd - RUN_START) % HOUR).toBe(0);
    expect(r.windowEndPlanned).toBe(RUN_START + DAY);
  });
});

/** A provider in a sustained outage: every request fails after its retries (unrecovered). */
class DownProvider implements ToolLoopProvider {
  readonly name = 'openai-compatible' as const;
  readonly model = 'down-model';
  private s = { requests: 0, ok: 0, failedAttempts: 0, retries: 0, unrecovered: 0, byCause: {} as Record<string, number>, waitMs: 0 };
  worstCaseUsd(): number {
    return 0.001;
  }
  async send(): Promise<never> {
    this.s.requests += 1;
    this.s.failedAttempts += 1;
    this.s.unrecovered += 1;
    throw new LlmProviderError('openai-compatible HTTP 503: at capacity', { kind: 'http', status: 503, retryable: true });
  }
  requestStats() {
    return { ...this.s, byCause: { ...this.s.byCause } };
  }
}

describe('LLM outage circuit breaker', () => {
  it('aborts the run (failed) after 3 consecutive sessions with unrecovered requests', async () => {
    await expect(
      runAgentReplay({
        db: h.db,
        window: { name: 'synthetic', start: RUN_START, end: RUN_START + DAY },
        decider: 'agent',
        provider: new DownProvider(),
        minDataTs: DATA_FLOOR,
        runId: 'agent-llm-down',
        policyEngine: testEngine(fixedEngineSim()),
        sourceOptions: SRC,
        includeBaselines: false,
        gradeAfterWindow: false,
      }),
    ).rejects.toThrow(LlmOutageError);
    expect(h.db.prepare('SELECT status FROM runs WHERE id = ?').get('agent-llm-down')).toEqual({ status: 'failed' });
  });
});

describe('agent data discipline', () => {
  it('HOLDOUT-1 is always refused, HOLDOUT-2 only with allowHoldout2', () => {
    expect(() => assertAgentDataDiscipline(HOLDOUT, HOLDOUT.start - 7 * DAY, false)).toThrow(HoldoutError);
    expect(() => assertAgentDataDiscipline(HOLDOUT2, HOLDOUT2_MIN_DATA_TS, false)).toThrow(Holdout2Error);
    expect(() => assertAgentDataDiscipline(HOLDOUT2, HOLDOUT2_MIN_DATA_TS, true)).not.toThrow();
    expect(() => assertAgentDataDiscipline(TUNE, DEV_MIN_DATA_TS, false)).not.toThrow();
    // a floor reaching back into HOLDOUT-1 is refused even for a DEV window
    expect(() => assertAgentDataDiscipline(TUNE, HOLDOUT.end - DAY, false)).toThrow(HoldoutError);
    // the data floor must not be after the window start
    expect(() => assertAgentDataDiscipline(TUNE, TUNE.start + DAY, false)).toThrow(/data floor/);
  });

  it('a decider agent run needs a provider', async () => {
    await expect(runAgentReplay({ db: h.db, window, decider: 'agent', minDataTs: DATA_FLOOR, runId: 'x-agent', sourceOptions: SRC })).rejects.toThrow(/provider/);
  });
});

describe('AgentRunBudget (loop clock)', () => {
  it('caps per replay day and per run, independent of the wall clock; audit rows dated on the replay day', () => {
    const db = new Database(':memory:');
    migrate(db);
    const clock = { t: Date.parse('2026-03-10T05:00:00Z') / 1000 };
    const b = new AgentRunBudget(db, clock, { dailyCapUsd: 0.1, runCapUsd: 0.15 });
    const t1 = b.reserve(0.06);
    expect(t1).not.toBeNull();
    expect(b.reserve(0.06)).toBeNull(); // day cap 0.1
    b.settle(t1 as string, 0.02, { status: 'ok' });
    const t2 = b.reserve(0.06);
    expect(t2).not.toBeNull();
    b.settle(t2 as string, 0.05, { status: 'ok' });
    clock.t += DAY; // next replay day: the day cap resets, the run cap does not
    const t3 = b.reserve(0.06);
    expect(t3).not.toBeNull();
    b.settle(t3 as string, 0.06, { status: 'ok' });
    expect(b.reserve(0.03)).toBeNull(); // run cap 0.15: spent 0.13
    expect(b.summary()).toMatchObject({ spentUsd: expect.closeTo(0.13, 9), denied: 2, requests: 3 });
    const days = db.prepare('SELECT DISTINCT day FROM llm_calls ORDER BY day').all() as Array<{ day: string }>;
    expect(days.map((d) => d.day)).toEqual(['2026-03-10', '2026-03-11']);
  });
});

describe('pure helpers', () => {
  const pt = (ts: number, nav: number, hold: number): EarnNavPoint => ({ ts, S: 1, R: 1, navUsd: nav, holdNavUsd: hold, unmanagedNavUsd: hold, feesUsd: {}, incentivesUsd: {}, stakingUsd: 0, costsUsd: 0, inRange: {}, usdShare: 0.5, sauceShare: 0, switches: 0, turnoverUsd: 0 });

  it('worstRealizedWeek: rolling 7-day Δ(NAV − hold) vs the budget, breaches on non-overlapping weeks', () => {
    const pts: EarnNavPoint[] = [];
    for (let i = 0; i <= 14 * 24; i++) {
      const ts = i * HOUR;
      const excess = i <= 7 * 24 ? -i * 0.5 : -84 + (i - 7 * 24) * 0.1; // −$84 over week 1, then recovering
      pts.push(pt(ts, 2000 + excess, 2000));
    }
    const w = worstRealizedWeek(pts, 3);
    expect(w.worstUsd).toBeCloseTo(-84, 6);
    expect(w.worstPctNav).toBeCloseTo(-4.2, 6);
    expect(w.weeksUsd.length).toBe(2);
    expect(w.breaches).toBe(1);
  });

  it('deviationClass', () => {
    expect(deviationClass('HOLD', 'HOLD', false)).toBe('agree');
    expect(deviationClass('v2:2/W1.2/F10/R', 'v2:2/W1.2/F10/R', true)).toBe('agree');
    expect(deviationClass('v2:2/W1.2/F10/R', 'v2:2/W1.2/F10/R', false)).toBe('agent-hold-engine-act');
    expect(deviationClass('v2:2/W1.2/F10/R', 'HOLD', true)).toBe('agent-act-engine-hold');
    expect(deviationClass('v2:2/W0.6/F10/R', 'v2:2/W1.2/F10/R', true)).toBe('different-target');
  });

  it('blockBootstrapCi90 is deterministic and brackets the sum', () => {
    const a = blockBootstrapCi90([1, 2, 3, -1, 0.5]);
    const b = blockBootstrapCi90([1, 2, 3, -1, 0.5]);
    expect(a).toEqual(b);
    expect(a![0]).toBeLessThan(5.5);
    expect(a![1]).toBeGreaterThan(5.5);
    expect(blockBootstrapCi90([1])).toBeNull();
  });
});
