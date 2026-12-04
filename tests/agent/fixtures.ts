/**
 * SYNTHETIC fixtures for the decision-layer tests. All numbers are made up; no network, no keys.
 */
import Database from 'better-sqlite3';
import type { Candidate, CandidateScore, Evaluation } from '../../src/engine/contract.ts';
import type { DecisionContext } from '../../src/agent/prompt.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import type { LlmProvider, LlmRequest, LlmResult } from '../../src/agent/llm/types.ts';
import { computeCost } from '../../src/agent/llm/pricing.ts';

type Spec = [id: string, kind: Candidate['kind'], score: number, feasible: boolean, widthPct?: number, deploy?: number];

const SPECS: Spec[] = [
  ['HOLD', 'HOLD', 0.5, true, undefined, 0],
  ['RESERVE', 'RESERVE', 0.1, true, undefined, 0],
  ['V2_W5_F100', 'V2_RANGE', 3.2, true, 0.05, 1],
  ['V2_W10_F100', 'V2_RANGE', 2.9, true, 0.1, 1],
  ['V2_W5_F50', 'V2_RANGE', 1.8, true, 0.05, 0.5],
  ['V2_W10_F50', 'V2_RANGE', 1.5, true, 0.1, 0.5],
  ['V2_W2_F100', 'V2_RANGE', 1.0, true, 0.02, 1],
  ['V1_FULL_F100', 'V1_FULL', 0.4, true, undefined, 1],
  ['V2_RO_SELL_F50', 'V2_RANGE_ORDER', -0.2, true, 0.05, 0.5],
  ['V2_W20_F50', 'V2_RANGE', 2.0, false, 0.2, 0.5],
];

export function makeEvaluation(overrides: Partial<Evaluation> = {}, scoreOverrides: Record<string, Partial<CandidateScore>> = {}): Evaluation {
  const candidates: Candidate[] = SPECS.map(([id, kind, , , widthPct, deploy]) => ({
    id,
    kind,
    ...(widthPct !== undefined ? { widthPct } : {}),
    deployFraction: deploy ?? 1,
    description: `${id} on HBAR/USDC (synthetic)`,
  }));
  const scores: CandidateScore[] = SPECS.map(([id, , score, feasible]) => ({
    candidateId: id,
    feasible,
    ...(feasible ? {} : { infeasibleReason: 'exceeds hot-account cap' }),
    meanRelPnlUsd: score + 0.31234,
    cvar5RelPnlUsd: -1.23456 - Math.abs(score) / 3,
    p05: -2,
    p50: score,
    p95: score + 3,
    pExit: id.startsWith('V2_W2') ? 0.81234 : id.startsWith('V2') ? 0.26789 : 0,
    expectedFeesUsd: Math.max(0, score) * 1.5,
    switchCostUsd: id === 'HOLD' ? 0 : 0.41234,
    score,
    notes: [],
    ...scoreOverrides[id],
  }));
  return {
    engineVersion: 'engine-0.1.0',
    seed: 'seed-1',
    ts: 1_764_928_800, // 2025-12-05T10:00:00Z (synthetic)
    sigma24h: 0.0523456,
    sigmaSources: { ewma5m: 0.05, hourly30d: 0.055 },
    confidence: 'medium',
    noiseUsd: 0.4,
    bufferUsd: 0.8,
    candidates,
    scores,
    holdId: 'HOLD',
    bestId: 'V2_W5_F100',
    recommendation: 'SWITCH',
    ...overrides,
  };
}

/** Engine says HOLD: best candidate's edge (1.0 − 0.5 = 0.5) is below the 0.8 buffer. */
export function makeHoldEvaluation(): Evaluation {
  return makeEvaluation(
    { bestId: 'V2_W5_F100', recommendation: 'HOLD' },
    { V2_W5_F100: { score: 1.0 }, V2_W10_F100: { score: 0.9 }, V2_W5_F50: { score: 0.8 }, V2_W10_F50: { score: 0.7 }, V2_W2_F100: { score: 0.6 } },
  );
}

export function makeContext(overrides: Partial<DecisionContext> = {}): DecisionContext {
  return {
    cycle: 42,
    trigger: 'CANDIDATE_BEATS_HOLD',
    market: { S: 0.284123, oracleS: 0.2839, dataAgeSec: 38, volume24hUsd: 1_430_000 },
    book: {
      navUsd: 2000.456,
      currentCandidateId: 'V2_W5_F100',
      positionLabel: 'V2 +/-5% HBAR/USDC range opened 2025-12-04 on SaucerSwap',
      inRange: false,
      distToRangeEdgePct: 1.8,
      idleUsd: 12.3,
    },
    policyFlags: { cooldownActive: false, paused: false },
    policyLimits: { maxDivergenceBps: 50, cooldownMin: 60, maxDataAgeSec: 120 },
    engineFlags: ['OUT_OF_RANGE'],
    recentDecisions: [
      { ts: 1_764_928_800 - 3 * 3600, action: 'HOLD', candidateId: 'HOLD', note: 'cost exceeds benefit on 2025-12-05' },
      { ts: 1_764_928_800 - 6 * 3600, action: 'EXECUTE', candidateId: 'V2_W5_F100', note: 'recentered HBAR range' },
    ],
    ...overrides,
  };
}

export function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

/** A scripted fake provider (no network). */
export class ScriptedProvider implements LlmProvider {
  readonly name: 'anthropic' | 'openai-compatible';
  readonly model: string;
  readonly recommendedMaxOutputTokens = 2048;
  readonly requests: LlmRequest[] = [];
  private readonly steps: Array<(req: LlmRequest) => LlmResult | Promise<LlmResult>>;

  constructor(steps: Array<(req: LlmRequest) => LlmResult | Promise<LlmResult>>, opts: { model?: string; name?: 'anthropic' | 'openai-compatible' } = {}) {
    this.steps = steps;
    this.model = opts.model ?? 'claude-sonnet-5-5';
    this.name = opts.name ?? 'anthropic';
  }

  get calls(): number {
    return this.requests.length;
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.requests.push(req);
    const step = this.steps[Math.min(this.requests.length - 1, this.steps.length - 1)];
    if (!step) throw new Error('ScriptedProvider: no step');
    return step(req);
  }
}

/** Build an LlmResult for a JSON decision (wire form) with realistic usage and cost. */
export function jsonResult(decision: unknown, opts: { model?: string; stopReason?: string; refusal?: boolean; text?: string } = {}): LlmResult {
  const model = opts.model ?? 'claude-sonnet-5-5';
  const text = opts.text ?? JSON.stringify(decision);
  const usage = { inputTokens: 1800, outputTokens: 220, cacheReadTokens: 1500, cacheWriteTokens: 0 };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return {
    text,
    parsed,
    usage,
    stopReason: opts.stopReason ?? 'end_turn',
    model,
    latencyMs: 5,
    costUsd: computeCost(model, usage).usd,
    priced: true,
    refusal: opts.refusal ?? false,
  };
}

export function wireDecision(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'EXECUTE',
    candidateId: 'V2_W5_F100',
    justification: 'V2_W5_F100 has the best score 3.2 USD, beating HOLD by 2.7 USD, above the 0.8 USD buffer.',
    riskNotes: ['Position is out of range.'],
    anomalyFlags: ['OUT_OF_RANGE'],
    citedFigures: [
      { name: 'V2_W5_F100.score', value: 3.2 },
      { name: 'V2_W5_F100.dHoldUsd', value: 2.7 },
      { name: 'engine.bufferUsd', value: 0.8 },
    ],
    ...over,
  };
}
