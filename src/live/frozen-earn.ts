/**
 * Frozen EARNING-MODE parameters (config/frozen-earn-params.json, written by the earning tune; the shape is
 * documented in config/frozen-earn-params.example.json). The live earning worker runs with exactly these engine
 * parameters, costs, mandate and LLM call policy; it refuses to start without them unless it is a read-only
 * `--dry-run --default-params` demo.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { CallPolicyConfig } from '../agent/callpolicy.ts';
import { ROOT } from '../config/env.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION, type EarnCostModel, type EarnParams, type Mandate } from '../earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../earn/evaluate.ts';
import { ParamsSchema } from './frozen.ts';

export const FROZEN_EARN_PARAMS_FILE = resolve(ROOT, 'config', 'frozen-earn-params.json');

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

const CallPolicySchema = z
  .object({
    onSwitch: z.boolean(),
    onNearTie: z.boolean(),
    onOutOfRange: z.boolean(),
    onAnomaly: z.boolean(),
    onMandateDrift: z.boolean(),
    onEpochChange: z.boolean(),
    heartbeatSec: z.number().nonnegative(),
    heartbeatSlackSec: z.number().nonnegative(),
    /** Mandate-drift hysteresis (share points; default 0.05). */
    driftTolerance: z.number().min(0).max(0.5),
  })
  .partial();

const FrozenEarnSchema = z.object({
  version: z.literal(1),
  engineVersion: z.string().min(1),
  frozenAt: z.string().optional(),
  tuneRunId: z.string().optional(),
  params: EarnParamsSchema,
  costs: EarnCostsSchema.optional(),
  mandate: MandateSchema.optional(),
  callPolicy: CallPolicySchema.optional(),
  /** Pool-9 fee calibration for the base source (as the base frozen file). */
  feeCalibration: z.number().positive().optional(),
  tuneWindow: z.record(z.string(), z.unknown()).optional(),
  /** The selected grid combination and its tune metrics (informational). */
  chosen: z.record(z.string(), z.unknown()).optional(),
  rail: z.object({ stakeNodeId: z.number().int().nonnegative().optional(), sauceSwapVenue: z.enum(['v2', 'v1']).optional() }).optional(),
});

export interface FrozenEarnParams {
  version: 1;
  engineVersion: string;
  params: EarnParams;
  costs: EarnCostModel;
  mandate: Mandate;
  callPolicy: Partial<CallPolicyConfig>;
  feeCalibration?: number;
  frozenAt?: string;
  tuneRunId?: string;
  tuneWindow?: Record<string, unknown>;
  chosen?: Record<string, unknown>;
  rail: { stakeNodeId?: number; sauceSwapVenue?: 'v2' | 'v1' };
  /** 'file' or 'defaults' (dry-run demo only). */
  source: 'file' | 'defaults';
}

/** Read and validate the frozen earning parameters; throws with a clear message when missing or invalid. */
export function loadFrozenEarnParams(file = FROZEN_EARN_PARAMS_FILE): FrozenEarnParams {
  if (!existsSync(file)) {
    throw new Error(
      `frozen EARNING parameters not found (${file}); run the earning tune first (shape: config/frozen-earn-params.example.json) — the live earning worker never runs on unfrozen parameters (a read-only demo: --dry-run --default-params)`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`frozen earning parameters ${file} are not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = FrozenEarnSchema.safeParse(raw);
  if (!r.success) throw new Error(`frozen earning parameters ${file} are invalid: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const d = r.data;
  const mandate = d.mandate ?? d.params.mandate;
  const out: FrozenEarnParams = {
    version: 1,
    engineVersion: d.engineVersion,
    params: { ...d.params, mandate },
    costs: d.costs ?? DEFAULT_EARN_COSTS,
    mandate,
    callPolicy: d.callPolicy ?? {},
    rail: d.rail ?? {},
    source: 'file',
  };
  if (d.feeCalibration !== undefined) out.feeCalibration = d.feeCalibration;
  if (d.frozenAt !== undefined) out.frozenAt = d.frozenAt;
  if (d.tuneRunId !== undefined) out.tuneRunId = d.tuneRunId;
  if (d.tuneWindow !== undefined) out.tuneWindow = d.tuneWindow;
  if (d.chosen !== undefined) out.chosen = d.chosen;
  return out;
}

/** The code defaults, for a read-only dry-run demo only (`--dry-run --default-params`). */
export function defaultEarnParams(baseFeeCalibration?: number): FrozenEarnParams {
  const out: FrozenEarnParams = {
    version: 1,
    engineVersion: EARN_ENGINE_VERSION,
    params: { ...DEFAULT_EARN_PARAMS, mandate: { ...DEFAULT_MANDATE } },
    costs: DEFAULT_EARN_COSTS,
    mandate: { ...DEFAULT_MANDATE },
    callPolicy: {},
    rail: {},
    source: 'defaults',
  };
  if (baseFeeCalibration !== undefined) out.feeCalibration = baseFeeCalibration;
  return out;
}
