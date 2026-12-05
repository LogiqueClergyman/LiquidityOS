/**
 * Frozen engine parameters (config/frozen-params.json, written by `scripts/replay.ts tune`). The live
 * agent runs with exactly the parameters and fee calibration of the out-of-sample replay TEST.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { ROOT } from '../config/env.ts';
import type { EngineParams } from '../engine/contract.ts';

export const FROZEN_PARAMS_FILE = resolve(ROOT, 'config', 'frozen-params.json');

/** EngineParams schema (shared with the earning frozen file, src/live/frozen-earn.ts). */
export const ParamsSchema = z.object({
  horizonSteps: z.number().int().positive(),
  paths: z.number().int().min(2),
  blockLen: z.number().int().positive(),
  widths: z.array(z.number().positive()).min(1),
  deployFractions: z.array(z.number().positive().max(1)).min(1),
  rangeOrderWidthPct: z.number().positive(),
  lambda: z.number().nonnegative(),
  bufferUsdFloor: z.number().nonnegative(),
  bufferNoiseMult: z.number().nonnegative(),
  reserveFloorUsd: z.number().nonnegative(),
  ewmaHalfLifeSteps: z.number().positive(),
});

const FrozenSchema = z.object({
  engineVersion: z.string().min(1),
  params: ParamsSchema,
  feeCalibration: z.number().positive(),
  frozenAt: z.string().optional(),
  tuneRunId: z.string().optional(),
});

export interface FrozenParams {
  engineVersion: string;
  params: EngineParams;
  feeCalibration: number;
  frozenAt?: string;
  tuneRunId?: string;
}

/** Read and validate the frozen parameters; throws with a clear message when missing or invalid. */
export function loadFrozenParams(file = FROZEN_PARAMS_FILE): FrozenParams {
  if (!existsSync(file)) throw new Error(`frozen engine parameters not found (${file}); run \`npx tsx scripts/replay.ts tune\` first — the live agent never runs on unfrozen parameters`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`frozen parameters ${file} are not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = FrozenSchema.safeParse(raw);
  if (!r.success) throw new Error(`frozen parameters ${file} are invalid: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const out: FrozenParams = { engineVersion: r.data.engineVersion, params: r.data.params, feeCalibration: r.data.feeCalibration };
  if (r.data.frozenAt !== undefined) out.frozenAt = r.data.frozenAt;
  if (r.data.tuneRunId !== undefined) out.tuneRunId = r.data.tuneRunId;
  return out;
}
