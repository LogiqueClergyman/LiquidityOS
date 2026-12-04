/**
 * Decision output schema (zod v4) and the provider-facing JSON schema.
 *
 * Two shapes:
 *  - `DecisionSchema` (canonical, what the app uses): citedFigures is a record<string, number>.
 *  - `DecisionWireSchema` (what the model is asked to emit): citedFigures is an array of
 *    {name, value}. Structured-output grammars reject open maps (research/05 §2.2), and the SDK
 *    transform turns a record into an empty closed object, so the wire form must be an array.
 *
 * The JSON schema sent to providers is STATIC (no per-cycle enums) so the grammar cache and the
 * prompt cache stay valid; per-cycle constraints (vetted candidate set, HOLD⇔holdId, score
 * tolerance) are enforced in code in decide.ts. Length/count limits are not supported by the
 * grammar: the SDK transform moves them into `description` and we re-check them with zod here.
 *
 * Field name is `justification` (never "reasoning"): asking for reasoning can trigger a billed
 * `reasoning_extraction` refusal (research/05 §0.8).
 */
import { z } from 'zod';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import type { DecisionOutput } from '../types.ts';

export const ANOMALY_FLAGS = [
  'STALE_DATA',
  'ORACLE_DIVERGENCE',
  'LOW_CONFIDENCE',
  'THIN_LIQUIDITY',
  'UNUSUAL_VOLUME',
  'OUT_OF_RANGE',
  'COST_EXCEEDS_BENEFIT',
  'SUSPICIOUS_INPUT',
  'OTHER',
] as const;
export type AnomalyFlag = (typeof ANOMALY_FLAGS)[number];

/** Flags that make an EXECUTE self-contradictory: the LLM's own flags can only add caution. */
export const BLOCKING_FLAGS: readonly AnomalyFlag[] = ['STALE_DATA', 'ORACLE_DIVERGENCE', 'SUSPICIOUS_INPUT'];

export const LIMITS = {
  candidateIdMax: 64,
  justificationMax: 600,
  riskNotesMax: 5,
  riskNoteLenMax: 200,
  anomalyFlagsMax: 5,
  citedFiguresMax: 12,
  citedNameMax: 64,
} as const;

const action = z.enum(['HOLD', 'EXECUTE']).describe('HOLD keeps the current state; EXECUTE moves the book to candidateId.');
const candidateId = z
  .string()
  .min(1)
  .max(LIMITS.candidateIdMax)
  .describe('Exactly one id copied from the candidates table, or engine.holdId when action is HOLD.');
const justification = z
  .string()
  .min(1)
  .max(LIMITS.justificationMax)
  .describe('One to three plain sentences stating the choice and the deciding input numbers.');
const riskNotes = z.array(z.string().max(LIMITS.riskNoteLenMax)).max(LIMITS.riskNotesMax).describe('Short risk items, most important first.');
const anomalyFlags = z.array(z.enum(ANOMALY_FLAGS)).max(LIMITS.anomalyFlagsMax).describe('Anomalies detected in the input data.');

/** What the model emits. */
export const DecisionWireSchema = z.object({
  action,
  candidateId,
  justification,
  riskNotes,
  anomalyFlags,
  citedFigures: z
    .array(
      z.object({
        name: z.string().min(1).max(LIMITS.citedNameMax).describe('"<candidateId>.<column>" or "<section>.<field>", e.g. "HOLD.score".'),
        value: z.number().describe('The value exactly as it appears in the input.'),
      }),
    )
    .max(LIMITS.citedFiguresMax)
    .describe('Input values the decision relies on.'),
});
export type DecisionWire = z.infer<typeof DecisionWireSchema>;

/** Canonical decision (matches `DecisionOutput` in src/types.ts, with citedFigures always present). */
export const DecisionSchema = z.object({
  action,
  candidateId,
  justification,
  riskNotes,
  anomalyFlags,
  citedFigures: z
    .record(z.string().min(1).max(LIMITS.citedNameMax), z.number())
    .refine((r) => Object.keys(r).length <= LIMITS.citedFiguresMax, { message: `at most ${LIMITS.citedFiguresMax} cited figures` }),
});
export type Decision = z.infer<typeof DecisionSchema>;
/** Compile-time check: a validated Decision is a DecisionOutput. */
export const asDecisionOutput = (d: Decision): DecisionOutput => d;

/**
 * Provider-ready JSON schema (same transform the SDK's `zodOutputFormat` applies): every object
 * has `additionalProperties:false` and all properties required; unsupported keywords
 * (min/maxLength, maxItems) moved into descriptions. Static across calls.
 */
export const DECISION_JSON_SCHEMA: Record<string, unknown> = Object.freeze(
  transformJSONSchema(z.toJSONSchema(DecisionWireSchema)) as Record<string, unknown>,
) as Record<string, unknown>;

/** Name used for providers that require a schema name (OpenAI-compatible `json_schema.name`). */
export const DECISION_SCHEMA_NAME = 'liquidityos_decision';

const FLAG_SET = new Set<string>(ANOMALY_FLAGS);

/**
 * Lenient normalization before strict parsing (enum casing is not guaranteed, research/05 §2.2):
 * upper-cases `action` and flags, maps unknown flags to OTHER, dedupes flags, converts the wire
 * citedFigures array to a record, and defaults missing list fields to empty (json_object mode).
 */
export function normalizeDecisionJson(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const o = { ...(input as Record<string, unknown>) };
  if (typeof o.action === 'string') o.action = o.action.trim().toUpperCase();
  if (typeof o.candidateId === 'string') o.candidateId = o.candidateId.trim();
  if (typeof o.justification === 'string') o.justification = o.justification.trim();
  if (o.riskNotes === undefined || o.riskNotes === null) o.riskNotes = [];
  if (o.anomalyFlags === undefined || o.anomalyFlags === null) o.anomalyFlags = [];
  if (Array.isArray(o.anomalyFlags)) {
    const flags: string[] = [];
    for (const f of o.anomalyFlags) {
      if (typeof f !== 'string') {
        flags.push(f as string);
        continue;
      }
      const up = f.trim().toUpperCase().replace(/[\s-]+/g, '_');
      const v = FLAG_SET.has(up) ? up : 'OTHER';
      if (!flags.includes(v)) flags.push(v);
    }
    o.anomalyFlags = flags;
  }
  if (o.citedFigures === undefined || o.citedFigures === null) o.citedFigures = {};
  if (Array.isArray(o.citedFigures)) {
    const rec: Record<string, unknown> = {};
    for (const item of o.citedFigures) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const it = item as Record<string, unknown>;
        if (typeof it.name === 'string') rec[it.name.trim()] = it.value;
      }
    }
    o.citedFigures = rec;
  }
  return o;
}

export type ParseDecisionResult = { ok: true; decision: Decision } | { ok: false; issues: string[] };

/** Normalize then strictly validate a parsed JSON value against DecisionSchema. */
export function parseDecision(json: unknown): ParseDecisionResult {
  const r = DecisionSchema.safeParse(normalizeDecisionJson(json));
  if (r.success) return { ok: true, decision: r.data };
  return {
    ok: false,
    issues: r.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}
