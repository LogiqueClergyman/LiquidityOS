/**
 * Frozen AGENT-MODE parameters (config/frozen-agent-params.json; shape documented in
 * config/frozen-agent-params.example.json). The live agent-mode worker (src/worker.ts --agent / --decider) runs the
 * earn-1.1.0 engine with exactly these earning params, costs, mandate, risk appetite, triggers and session settings; it
 * refuses to start without them unless it is a read-only `--dry-run --default-params` demo. The LLM provider itself
 * comes from the environment (src/agentic/llm/factory.ts); only per-run model settings live here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { AGENT_ENGINE_VERSION, DEFAULT_APPETITE, type RiskAppetite, type SessionLimits } from '../agentic/contract.ts';
import { ROOT } from '../config/env.ts';
import type { AgentDecider, AgentTriggerConfig } from '../core/loop-agent.ts';
import { DEFAULT_MANDATE, type EarnCostModel, type EarnParams, type Mandate } from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../earn/evaluate.ts';
import { ParamsSchema } from './frozen.ts';

export const FROZEN_AGENT_PARAMS_FILE = resolve(ROOT, 'config', 'frozen-agent-params.json');

export const APPETITES = ['conservative', 'balanced', 'aggressive'] as const satisfies readonly RiskAppetite[];
export const DECIDERS = ['engine', 'agent'] as const satisfies readonly AgentDecider[];

const MandateSchema = z.object({ usdTarget: z.number().min(0).max(1), usdBand: z.number().min(0).max(1), sauceCap: z.number().min(0).max(1) });

const EarnParamsSchema = z.object({
  base: ParamsSchema,
  p2Widths: z.array(z.number().positive()).min(1),
  shDeployFractions: z.array(z.number().positive().max(1)).min(1),
  includeV156: z.boolean(),
  incentiveHaircut: z.number().min(0).max(0.9),
  stakeIdleHbar: z.boolean(),
  mandate: MandateSchema,
});

const CostModelSchema = z.object({
  hbar: z.object({ v2Mint: z.number(), v2MintFee: z.number(), v2Exit: z.number(), approve: z.number(), v1Add: z.number(), v1Remove: z.number(), swap: z.number() }),
  swapFeeRate: z.number().nonnegative(),
  impactBpsPer1kUsd: z.number().nonnegative(),
});

const EarnCostsSchema = z.object({
  base: CostModelSchema,
  p2SwapFeeRate: z.number().nonnegative(),
  hbar: z.object({ associate: z.number().nonnegative(), farmDeposit: z.number().nonnegative(), farmWithdraw: z.number().nonnegative(), stakeSetup: z.number().nonnegative() }),
});

const TriggersSchema = z
  .object({
    heartbeatSec: z.number().nonnegative(),
    heartbeatSlackSec: z.number().nonnegative(),
    largeMovePct: z.number().positive(),
    ruleExpiringSec: z.number().nonnegative(),
    nearTieUsd: z.number().nonnegative(),
    driftTolerance: z.number().min(0).max(0.5),
    onSwitch: z.boolean(),
    onNearTie: z.boolean(),
    onOutOfRange: z.boolean(),
    onLargeMove: z.boolean(),
    onMandateDrift: z.boolean(),
    onEpochChange: z.boolean(),
    onRuleEvents: z.boolean(),
    onAnomaly: z.boolean(),
  })
  .partial();

const LimitsSchema = z
  .object({
    maxInvestigationCalls: z.number().int().positive(),
    maxRequests: z.number().int().positive(),
    maxTokensPerRequest: z.number().int().positive(),
    maxInputTokensPerRequest: z.number().int().positive(),
    maxOutputTokensPerSession: z.number().int().positive(),
  })
  .partial();

const SessionSchema = z
  .object({
    maxSessionsPerDay: z.number().int().positive(),
    limits: LimitsSchema,
    maxMemoryCalls: z.number().int().nonnegative(),
    memoryMode: z.enum(['off', 'read', 'full']),
    autonomyCapUsd: z.number().positive(),
    staticCacheTtl: z.enum(['5m', '1h']),
    invoker: z.enum(['agent-kit', 'direct']),
  })
  .partial();

const ProviderSchema = z
  .object({
    model: z.string().min(1),
    thinking: z.enum(['between_tools', 'adaptive', 'disabled']),
    effort: z.enum(['low', 'medium', 'high']),
    reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high']).nullable(),
    timeoutMs: z.number().int().positive(),
  })
  .partial();

const FrozenAgentSchema = z.object({
  version: z.literal(1),
  engineVersion: z.string().min(1),
  frozenAt: z.string().optional(),
  tuneRunId: z.string().optional(),
  label: z.string().optional(),
  note: z.string().optional(),
  /** Default risk appetite (the worker's --appetite overrides). */
  appetite: z.enum(APPETITES).optional(),
  params: EarnParamsSchema,
  costs: EarnCostsSchema.optional(),
  mandate: MandateSchema.optional(),
  feeCalibration: z.number().positive().optional(),
  triggers: TriggersSchema.optional(),
  session: SessionSchema.optional(),
  provider: ProviderSchema.optional(),
  rail: z.object({ stakeNodeId: z.number().int().nonnegative().optional(), sauceSwapVenue: z.enum(['v2', 'v1']).optional() }).optional(),
  tuneWindow: z.record(z.string(), z.unknown()).optional(),
  chosen: z.record(z.string(), z.unknown()).optional(),
});

export interface FrozenAgentSession {
  maxSessionsPerDay?: number;
  limits?: Partial<SessionLimits>;
  maxMemoryCalls?: number;
  memoryMode?: 'off' | 'read' | 'full';
  autonomyCapUsd?: number;
  staticCacheTtl?: '5m' | '1h';
  invoker?: 'agent-kit' | 'direct';
}

export interface FrozenAgentProvider {
  model?: string;
  thinking?: 'between_tools' | 'adaptive' | 'disabled';
  effort?: 'low' | 'medium' | 'high';
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | null;
  timeoutMs?: number;
}

export interface FrozenAgentParams {
  version: 1;
  engineVersion: string;
  appetite: RiskAppetite;
  params: EarnParams;
  costs: EarnCostModel;
  mandate: Mandate;
  feeCalibration?: number;
  triggers: Partial<AgentTriggerConfig>;
  session: FrozenAgentSession;
  provider: FrozenAgentProvider;
  rail: { stakeNodeId?: number; sauceSwapVenue?: 'v2' | 'v1' };
  frozenAt?: string;
  tuneRunId?: string;
  /** 'file' or 'defaults' (dry-run demo only). */
  source: 'file' | 'defaults';
}

const dropUndef = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Read and validate the frozen agent-mode parameters; throws with a clear message when missing or invalid. */
export function loadFrozenAgentParams(file = FROZEN_AGENT_PARAMS_FILE): FrozenAgentParams {
  if (!existsSync(file)) {
    throw new Error(
      `frozen AGENT-MODE parameters not found (${file}); freeze them from the replay results first (shape: config/frozen-agent-params.example.json) — the live agent-mode worker never runs on unfrozen parameters (a read-only demo: --dry-run --default-params)`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`frozen agent-mode parameters ${file} are not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseFrozenAgentParams(raw, file);
}

/**
 * The replay harness's frozen file (scripts/replay-agent.ts) writes the same content with flat keys: `earnParams`
 * (= params), `sessionLimits`, `maxSessionsPerDay`, `maxMemoryCalls`, `memoryMode` (= session.*). Both shapes are
 * accepted; replay-only keys (risk budget table, κ calibration record, cadence, windows, provider defaults) are ignored
 * here (the live staticCacheTtl stays '5m' unless session.staticCacheTtl says otherwise).
 */
function normalizeFrozenShape(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const r = { ...(raw as Record<string, unknown>) };
  if (r.params === undefined && r.earnParams !== undefined) r.params = r.earnParams;
  if (r.session === undefined) {
    const s: Record<string, unknown> = {};
    if (r.sessionLimits !== undefined) s.limits = r.sessionLimits;
    for (const k of ['maxSessionsPerDay', 'maxMemoryCalls', 'memoryMode', 'autonomyCapUsd'] as const) if (r[k] !== undefined) s[k] = r[k];
    if (Object.keys(s).length) r.session = s;
  }
  return r;
}

export function parseFrozenAgentParams(raw: unknown, file = 'frozen-agent-params'): FrozenAgentParams {
  const r = FrozenAgentSchema.safeParse(normalizeFrozenShape(raw));
  if (!r.success) throw new Error(`frozen agent-mode parameters ${file} are invalid: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const d = r.data;
  if (d.engineVersion !== AGENT_ENGINE_VERSION) throw new Error(`frozen agent-mode parameters ${file} are for ${d.engineVersion} but agent mode runs ${AGENT_ENGINE_VERSION}; re-freeze them`);
  const mandate = d.mandate ?? d.params.mandate;
  const out: FrozenAgentParams = {
    version: 1,
    engineVersion: d.engineVersion,
    appetite: d.appetite ?? DEFAULT_APPETITE,
    params: { ...d.params, mandate },
    costs: d.costs ?? DEFAULT_EARN_COSTS,
    mandate,
    triggers: dropUndef(d.triggers ?? {}),
    session: dropUndef({ ...(d.session ?? {}), ...(d.session?.limits ? { limits: dropUndef(d.session.limits) } : {}) }) as FrozenAgentSession,
    provider: dropUndef(d.provider ?? {}) as FrozenAgentProvider,
    rail: dropUndef(d.rail ?? {}),
    source: 'file',
  };
  if (d.feeCalibration !== undefined) out.feeCalibration = d.feeCalibration;
  if (d.frozenAt !== undefined) out.frozenAt = d.frozenAt;
  if (d.tuneRunId !== undefined) out.tuneRunId = d.tuneRunId;
  return out;
}

/** The code defaults, for a read-only dry-run demo only (`--dry-run --default-params`). */
export function defaultAgentParams(baseFeeCalibration?: number): FrozenAgentParams {
  const out: FrozenAgentParams = {
    version: 1,
    engineVersion: AGENT_ENGINE_VERSION,
    appetite: DEFAULT_APPETITE,
    params: { ...DEFAULT_EARN_PARAMS, mandate: { ...DEFAULT_MANDATE } },
    costs: DEFAULT_EARN_COSTS,
    mandate: { ...DEFAULT_MANDATE },
    triggers: {},
    session: {},
    provider: {},
    rail: {},
    source: 'defaults',
  };
  if (baseFeeCalibration !== undefined) out.feeCalibration = baseFeeCalibration;
  return out;
}
