/**
 * EARNING-MODE decision output schema (separate from the base schema in ./schema.ts, which is unchanged).
 *
 * = the base decision fields (action, candidateId, justification, riskNotes, anomalyFlags, citedFigures)
 *   + `adjustments`: null, or bounded, conservative-only re-scoring requests (contract `EarnAdjustments`)
 *   + `adjustmentReason`: one short sentence ("" when adjustments is null).
 *
 * Wire form (what the model emits, strict structured output): every property required, objects closed;
 * `adjustments` is `object | null` (one union param), and inside it every field is required with the
 * neutral value meaning "no change" (0, 1, 1, 1, []). Pools are named by neutral labels POOL_1..POOL_4 in
 * BOTH live and anonymized prompts, so one static schema serves both (no pool ids leak into replays).
 *
 * Bounds (min/max) are not supported by the grammar: the SDK transform moves them into descriptions and
 * zod re-checks them here. An out-of-bounds or ill-typed adjustment is a SCHEMA failure (→ HOLD). Values
 * are never clamped. Unknown keys inside `adjustments` are rejected (a typo must not silently drop a
 * requested adjustment and validate against the unadjusted table).
 */
import { z } from 'zod';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import type { EarnAdjustments, PoolKey } from '../earn/contract.ts';
import { ANOMALY_FLAGS, DecisionSchema, DecisionWireSchema, LIMITS, normalizeDecisionJson, type Decision } from './schema.ts';

// ---------------------------------------------------------------------------------------------
// Pools: neutral labels (prompt + wire) ↔ contract keys
// ---------------------------------------------------------------------------------------------

/** Canonical pool order (research/12 §2 table order). */
export const EARN_POOL_KEYS = ['v2:9', 'v1:160', 'v2:2', 'v1:156'] as const satisfies readonly PoolKey[];
export const POOL_LABELS = ['POOL_1', 'POOL_2', 'POOL_3', 'POOL_4'] as const;
export type PoolLabel = (typeof POOL_LABELS)[number];

export const POOL_LABEL_OF: Readonly<Record<PoolKey, PoolLabel>> = Object.freeze({ 'v2:9': 'POOL_1', 'v1:160': 'POOL_2', 'v2:2': 'POOL_3', 'v1:156': 'POOL_4' });
export const POOL_KEY_OF: Readonly<Record<PoolLabel, PoolKey>> = Object.freeze({ POOL_1: 'v2:9', POOL_2: 'v1:160', POOL_3: 'v2:2', POOL_4: 'v1:156' });

const poolRank = (k: PoolKey): number => EARN_POOL_KEYS.indexOf(k as (typeof EARN_POOL_KEYS)[number]);

/** Lenient label/key resolution: "POOL_3", "pool 3", "pool-3", "v2:2" → 'v2:2'; anything else → undefined. */
export function poolKeyFromWire(s: unknown): PoolKey | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.trim();
  if ((EARN_POOL_KEYS as readonly string[]).includes(t.toLowerCase())) return t.toLowerCase() as PoolKey;
  const m = /^pool[\s_-]?([1-4])$/i.exec(t);
  if (m) return POOL_KEY_OF[`POOL_${m[1]}` as PoolLabel];
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Flags and limits
// ---------------------------------------------------------------------------------------------

/** Base flags + earning-specific ones (OTHER stays last). */
export const EARN_ANOMALY_FLAGS = [...ANOMALY_FLAGS.filter((f) => f !== 'OTHER'), 'INCENTIVE_UNRELIABLE', 'MANDATE_DRIFT', 'OTHER'] as const;
export type EarnAnomalyFlag = (typeof EARN_ANOMALY_FLAGS)[number];

/** Bounds of each adjustment (contract EarnAdjustments) and its neutral ("no change") value. */
export const ADJUSTMENT_BOUNDS = Object.freeze({
  incentiveHaircut: { min: 0, max: 0.75, neutral: 0 },
  rVolMultiplier: { min: 1, max: 2, neutral: 1 },
  sVolMultiplier: { min: 1, max: 2, neutral: 1 },
  crowdingMultiplier: { min: 1, max: 3, neutral: 1 },
});
export type NumericAdjustment = keyof typeof ADJUSTMENT_BOUNDS;
export const NUMERIC_ADJUSTMENTS = Object.keys(ADJUSTMENT_BOUNDS) as NumericAdjustment[];

export const EARN_LIMITS = { ...LIMITS, adjustmentReasonMax: 300 } as const;

// ---------------------------------------------------------------------------------------------
// Wire schema (what the model emits)
// ---------------------------------------------------------------------------------------------

const B = ADJUSTMENT_BOUNDS;
const earnFlags = z.array(z.enum(EARN_ANOMALY_FLAGS)).max(EARN_LIMITS.anomalyFlagsMax).describe('Anomalies detected in the input data.');

const AdjustmentsWire = z
  .strictObject({
    incentiveHaircut: z
      .number()
      .min(B.incentiveHaircut.min)
      .max(B.incentiveHaircut.max)
      .describe('Extra fraction of modeled incentives to ignore, added to engine.incentiveHaircut. 0 = no change.'),
    rVolMultiplier: z.number().min(B.rVolMultiplier.min).max(B.rVolMultiplier.max).describe('Multiplier on the volatility of R (the POOL_3/POOL_4 price). 1 = no change.'),
    sVolMultiplier: z.number().min(B.sVolMultiplier.min).max(B.sVolMultiplier.max).describe('Multiplier on the volatility of S (the POOL_1/POOL_2 price). 1 = no change.'),
    crowdingMultiplier: z
      .number()
      .min(B.crowdingMultiplier.min)
      .max(B.crowdingMultiplier.max)
      .describe('Multiplier on the competing active liquidity of POOL_3. 1 = no change.'),
    excludePools: z.array(z.enum(POOL_LABELS)).describe('Pools that must not receive new liquidity this cycle. Empty = none.'),
  })
  .nullable()
  .describe('null for no adjustment (the usual case), or conservative re-scoring requests.');

export const EarnDecisionWireSchema = DecisionWireSchema.extend({
  anomalyFlags: earnFlags,
  adjustments: AdjustmentsWire,
  adjustmentReason: z
    .string()
    .max(EARN_LIMITS.adjustmentReasonMax)
    .describe('One short sentence with the input numbers that motivate the adjustments; empty string when adjustments is null.'),
});
export type EarnDecisionWire = z.infer<typeof EarnDecisionWireSchema>;

/** Provider-ready strict JSON schema for earning mode (static across calls). */
export const EARN_DECISION_JSON_SCHEMA: Record<string, unknown> = Object.freeze(
  transformJSONSchema(z.toJSONSchema(EarnDecisionWireSchema)) as Record<string, unknown>,
) as Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// Canonical schema (after normalization): pools as contract keys, fields optional
// ---------------------------------------------------------------------------------------------

const AdjustmentsCanonical = z.strictObject({
  incentiveHaircut: z.number().min(B.incentiveHaircut.min).max(B.incentiveHaircut.max).optional(),
  rVolMultiplier: z.number().min(B.rVolMultiplier.min).max(B.rVolMultiplier.max).optional(),
  sVolMultiplier: z.number().min(B.sVolMultiplier.min).max(B.sVolMultiplier.max).optional(),
  crowdingMultiplier: z.number().min(B.crowdingMultiplier.min).max(B.crowdingMultiplier.max).optional(),
  excludePools: z.array(z.enum(EARN_POOL_KEYS)).max(EARN_POOL_KEYS.length).optional(),
});

export const EarnDecisionSchema = DecisionSchema.extend({
  anomalyFlags: earnFlags,
  adjustments: AdjustmentsCanonical.nullable(),
  adjustmentReason: z.string().max(EARN_LIMITS.adjustmentReasonMax),
});

/** A validated earning decision: the base Decision + NORMALIZED adjustments ({} = none). */
export interface EarnDecision extends Omit<Decision, 'anomalyFlags'> {
  anomalyFlags: string[];
  adjustments: EarnAdjustments;
  adjustmentReason: string;
}

// ---------------------------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------------------------

const EARN_FLAG_SET = new Set<string>(EARN_ANOMALY_FLAGS);

function normalizeFlags(flags: unknown): unknown {
  if (flags === undefined || flags === null) return [];
  if (!Array.isArray(flags)) return flags;
  const out: unknown[] = [];
  for (const f of flags) {
    if (typeof f !== 'string') {
      out.push(f);
      continue;
    }
    const up = f.trim().toUpperCase().replace(/[\s-]+/g, '_');
    const v = EARN_FLAG_SET.has(up) ? up : 'OTHER';
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function normalizeAdjustmentsJson(a: unknown): unknown {
  if (a === undefined || a === null) return null;
  if (typeof a !== 'object' || Array.isArray(a)) return a; // rejected by the schema
  const o = { ...(a as Record<string, unknown>) };
  if (o.excludePools === null) delete o.excludePools;
  if (Array.isArray(o.excludePools)) {
    const keys: unknown[] = [];
    for (const p of o.excludePools) {
      const k = poolKeyFromWire(p);
      const v = k ?? p; // unknown labels are kept and rejected by the enum
      if (!keys.includes(v)) keys.push(v);
    }
    o.excludePools = keys;
  }
  return o;
}

/**
 * Lenient shape normalization before strict parsing: the base normalization (casing, wire citedFigures →
 * record, missing lists → []), earning flag set (unknown → OTHER), pool labels → contract keys (deduped),
 * missing `adjustments` → null, missing/null `adjustmentReason` → "". Never changes a numeric value.
 */
export function normalizeEarnDecisionJson(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const src = input as Record<string, unknown>;
  const { anomalyFlags, adjustments, adjustmentReason, ...rest } = src;
  const o = normalizeDecisionJson(rest) as Record<string, unknown>;
  o.anomalyFlags = normalizeFlags(anomalyFlags);
  o.adjustments = normalizeAdjustmentsJson(adjustments);
  o.adjustmentReason = adjustmentReason === undefined || adjustmentReason === null ? '' : typeof adjustmentReason === 'string' ? adjustmentReason.trim() : adjustmentReason;
  return o;
}

/**
 * Canonical adjustments: neutral values dropped (haircut 0, multipliers 1, no pools), pools deduped and
 * sorted in canonical order. `{}` means "no adjustment". Does NOT validate bounds (see parseEarnDecision).
 */
export function normalizeAdjustments(a: EarnAdjustments | null | undefined): EarnAdjustments {
  const out: EarnAdjustments = {};
  if (!a) return out;
  for (const k of NUMERIC_ADJUSTMENTS) {
    const v = a[k];
    if (typeof v === 'number' && v !== ADJUSTMENT_BOUNDS[k].neutral) out[k] = v;
  }
  if (Array.isArray(a.excludePools) && a.excludePools.length > 0) {
    const pools = [...new Set(a.excludePools)].sort((x, y) => poolRank(x) - poolRank(y));
    out.excludePools = pools;
  }
  return out;
}

export function hasAdjustments(a: EarnAdjustments | null | undefined): boolean {
  return Object.keys(normalizeAdjustments(a)).length > 0;
}

/** Bounds check of an EarnAdjustments object (for callers that build adjustments in code). */
export function adjustmentIssues(a: EarnAdjustments): string[] {
  const r = AdjustmentsCanonical.safeParse(a);
  return r.success ? [] : r.error.issues.slice(0, 6).map((i) => `adjustments.${i.path.join('.')}: ${i.message}`);
}

export type ParseEarnDecisionResult = { ok: true; decision: EarnDecision } | { ok: false; issues: string[] };

/** Normalize then strictly validate (bounds, types, enums). Out-of-bounds values are rejected, never clamped. */
export function parseEarnDecision(json: unknown): ParseEarnDecisionResult {
  const r = EarnDecisionSchema.safeParse(normalizeEarnDecisionJson(json));
  if (!r.success) {
    return { ok: false, issues: r.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
  }
  const d = r.data;
  const adj: EarnAdjustments = {};
  if (d.adjustments) {
    for (const k of NUMERIC_ADJUSTMENTS) {
      const v = d.adjustments[k];
      if (v !== undefined) adj[k] = v;
    }
    if (d.adjustments.excludePools) adj.excludePools = [...d.adjustments.excludePools];
  }
  return {
    ok: true,
    decision: {
      action: d.action,
      candidateId: d.candidateId,
      justification: d.justification,
      riskNotes: d.riskNotes,
      anomalyFlags: d.anomalyFlags,
      citedFigures: d.citedFigures,
      adjustments: normalizeAdjustments(adj),
      adjustmentReason: d.adjustmentReason,
    },
  };
}
