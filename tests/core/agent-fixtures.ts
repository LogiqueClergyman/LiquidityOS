/**
 * Fixtures of the agent-mode loop tests: a synthetic four-pool history (tests/core/synthetic-earn.ts), a cheap fake
 * simulator for the earn-1.1.0 engine (tests/earn/policy-fakes.ts: per-variant means, no Monte Carlo), loop options
 * for decider 'engine' / 'agent', and a per-session scripted tool-loop provider.
 */
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { LoopRequest, LoopResponse, SimulatePolicy, ToolLoopProvider } from '../../src/agentic/contract.ts';
import { ScriptedProvider, toolCallStep, type ScriptedStep } from '../../src/agentic/llm/scripted.ts';
import type { LoopOptions } from '../../src/core/loop.ts';
import type { AgentEarningOptions } from '../../src/core/loop-agent.ts';
import type { EarnParams, PortfolioState } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { createEarnPolicyEngine } from '../../src/earn/policy/index.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { DEFAULT_POLICY, type PolicyConfig } from '../../src/policy/config.ts';
import { fakeSimulate } from '../earn/policy-fakes.ts';
import { earnHistory, earnSource, DAY, HOUR, type EarnSynth } from './synthetic-earn.ts';

export { DAY, HOUR };

export const H0 = 1_790_006_400; // multiple of 3600
/** 2 days of warm-up (1 day of 5-minute returns + 2 days of hourly ones). */
export const RUN_START = H0 + 2 * DAY;
/** Data floor of the synthetic source (the policy inputs read ≤ 7 days of swaps back; the history starts at H0). */
export const DATA_FLOOR = H0 + HOUR;
export const BASE: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48 };
export const EPARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: BASE };
export const NAV = 2000;
export const ENGINE_PICK = 'P2_W1.2_F10_RECENTRE';

/** History long enough for day-7 grades of a 3-day run. */
export function agentHistory(days = 13): EarnSynth {
  return earnHistory({ startTs: H0, days });
}

/** A pot-independent fake: the engine always prefers ENGINE_PICK (+$6 vs HOLD over 7 days); an agent TARGET +$6. */
export function fixedEngineSim(): SimulatePolicy {
  return fakeSimulate(NAV, { HOLD: 0, [ENGINE_PICK]: 6, TARGET: 6 }).simulate;
}

/** A pot-dependent fake: ENGINE_PICK beats HOLD only while the pot holds no pool-2 position (no renewal once held). */
export function onceEngineSim(): SimulatePolicy {
  const pick = fakeSimulate(NAV, { HOLD: 0, [ENGINE_PICK]: 6, TARGET: 6 }).simulate;
  const flat = fakeSimulate(NAV, { HOLD: 0, [ENGINE_PICK]: -1, TARGET: 6 }).simulate;
  return (snap, req) => (snap.pot.positions.some((p: PortfolioState['positions'][number]) => p.pool === 'v2:2' && p.L > 0) ? flat(snap, req) : pick(snap, req));
}

export function agentOpts(h: EarnSynth, runId: string, agent: AgentEarningOptions, over: Partial<LoopOptions> = {}, now = RUN_START, policy: PolicyConfig = DEFAULT_POLICY): LoopOptions {
  const src = earnSource(h, now, { minDataTs: DATA_FLOOR });
  return {
    db: h.db,
    source: src.base,
    runId,
    mode: 'replay-tune',
    label: 'agent-mode test',
    params: BASE,
    policy,
    decider: { provider: new StubProvider(), anonymize: true },
    earning: { params: EPARAMS, source: src, ...agent },
    ...over,
  };
}

// ───────────────────────────── scripted agent ─────────────────────────────

/** Model-form rule (POOL_3 = pool 2) used by the scripted agent. */
export function modelRule(expiresInH: number): Record<string, unknown> {
  return {
    pool: 'POOL_3',
    kind: 'recentre',
    widthPct: 1.2,
    checkSec: 300,
    delaySec: 0,
    thresholdPct: 0,
    minIncentiveUsdPerDay: 0,
    exitIfIncentiveBelowUsdPerDay: 0,
    stopLossPctNav: 0,
    maxFiresPer24h: 6,
    expiresInH,
  };
}

export const modelTarget = (frac: number) => ({ legs: [{ pool: 'POOL_3', widthPct: 1.2, fracNav: frac }], idleUsdShare: null });

export const HOLD_SUBMIT = { decision: 'HOLD', target: null, rule: null, justification: 'nothing beats holding after costs', cites: ['B'], confidence: 'medium', memory: null };

/** The scripted plan: S1 evaluate + PROPOSE (rule, plan memory op); S2 an unevaluated PROPOSE (rejected) then HOLD; else HOLD. */
export function agentPlan(ruleExpiresInH: number): (n: number) => ScriptedStep[] {
  return (n) => {
    if (n === 1) {
      const rule = modelRule(ruleExpiresInH);
      return [
        toolCallStep('evaluate_target', { target: modelTarget(0.1), rule }, { id: 'tu_s1_1' }),
        toolCallStep(
          'submit_decision',
          {
            decision: 'PROPOSE',
            target: modelTarget(0.1),
            rule,
            justification: 'the evaluated target beats holding after costs inside the weekly risk budget',
            cites: ['t1'],
            confidence: 'medium',
            memory: { plan: { text: 'hold a small concentrated leg and review it after a few sessions', reviewAfterSessions: 5 }, hypotheses: [], notes: [], retireRule: '' },
          },
          { id: 'tu_s1_2' },
        ),
      ];
    }
    if (n === 2) {
      return [
        toolCallStep('submit_decision', { decision: 'PROPOSE', target: modelTarget(0.2), rule: null, justification: 'a larger leg', cites: ['B'], confidence: 'low', memory: null }, { id: 'tu_s2_1' }),
        toolCallStep('submit_decision', HOLD_SUBMIT, { id: 'tu_s2_2' }),
      ];
    }
    return [toolCallStep("submit_decision", HOLD_SUBMIT, { id: `tu_s${n}_1` })];
  };
}

/** One ScriptedProvider per session (a new session = a request with a single message). */
export class SessionScriptProvider implements ToolLoopProvider {
  readonly name = 'stub' as const;
  readonly model = 'scripted-agent';
  sessions = 0;
  readonly requestHashes: string[] = [];
  private inner: ScriptedProvider | null = null;
  constructor(private readonly plan: (n: number) => ScriptedStep[]) {}
  worstCaseUsd(): number {
    return 0.001;
  }
  settings(): Record<string, unknown> {
    return { scripted: true };
  }
  async send(req: LoopRequest): Promise<LoopResponse> {
    if (req.messages.length === 1 || !this.inner) {
      this.sessions += 1;
      this.inner = new ScriptedProvider(this.plan(this.sessions), { model: this.model });
    }
    const r = await this.inner.send(req);
    this.requestHashes.push(r.requestBodyHash);
    return r;
  }
  lastExchange(): { body: string; rawBody: string } | null {
    return this.inner?.lastExchange() ?? null;
  }
}

export function testEngine(sim: SimulatePolicy) {
  return createEarnPolicyEngine({ simulate: sim });
}
