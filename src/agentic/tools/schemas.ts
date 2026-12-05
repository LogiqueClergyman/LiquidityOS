/**
 * Model-facing (aliased) input schemas of the 12 agent tools, written once in zod and emitted as STRICT JSON Schemas
 * (research/13 §5 rule 2, research/05 §2.2):
 *   - every property required, `additionalProperties:false`, no `minimum/maximum/minLength/maxLength/maxItems/oneOf`
 *     (ranges and list lengths are checked in code → ARG_RANGE);
 *   - enums list every possible value (aliases, widths, rule parameters, views, metrics), so the schemas never change
 *     between sessions (prompt cache, grammar cache, prefix check);
 *   - union-typed parameters (`nullable`) are scarce: the strict-tool limit is ≤ 16 across ALL strict schemas, so
 *     "off/none/any" is expressed by sentinels where the meaning is unambiguous: `0` = off for the rule's optional
 *     thresholds, `""` = none for optional ids/text, `"ANY"`/`"any"` for memory filters, `0` = default for limits.
 *     Nullable remains for: V1 leg width (full range), the optional rule / target / memory / plan / claim objects.
 */
import { z } from 'zod';
import { WIDTHS_PCT } from '../contract.ts';
import { POOL_ALIASES, V2_POOL_ALIASES } from '../session/anonymize.ts';

const WIDTHS = [...WIDTHS_PCT] as [number, ...number[]];

export const PoolAliasZ = z.enum(POOL_ALIASES);
export const V2PoolAliasZ = z.enum(V2_POOL_ALIASES);
export const WidthZ = z.literal(WIDTHS);

export const LegZ = z.strictObject({
  pool: PoolAliasZ,
  widthPct: WidthZ.nullable().describe('null for POOL_2/POOL_4'),
  fracNav: z.number().describe('0 < x ≤ 0.5'),
});

export const TargetZ = z.strictObject({
  legs: z.array(LegZ).describe('≤ 3, one per pool; [] = exit all'),
  idleUsdShare: z.number().nullable().describe('null = none; 0..1 = after the legs, one swap moves idle TOKEN_A/TOKEN_B so the pot TOKEN_B value share is as close to this as idle allows'),
});

export const RuleZ = z.strictObject({
  pool: V2PoolAliasZ,
  kind: z.enum(['static', 'recentre']),
  widthPct: WidthZ,
  checkSec: z.literal([300, 3600]),
  delaySec: z.literal([0, 1800, 3600]),
  thresholdPct: z.literal([0, 0.5, 1]),
  minIncentiveUsdPerDay: z.number().describe('0 = off'),
  exitIfIncentiveBelowUsdPerDay: z.number().describe('0 = off'),
  stopLossPctNav: z.number().describe('0 = off'),
  maxFiresPer24h: z.literal([1, 2, 3, 4, 6]),
  expiresInH: z.number().describe('6..72'),
});

export const EvaluateTargetZ = z.strictObject({
  target: TargetZ,
  rule: RuleZ.nullable().describe('null = no rule'),
});

export const SimulatePolicyZ = z.strictObject({
  horizonDays: z.literal([1, 3, 7]),
  variants: z
    .array(
      z.strictObject({
        target: TargetZ,
        rule: RuleZ.nullable(),
      }),
    )
    .describe('1..4; HOLD is added automatically'),
  scenario: z
    .object({
      incentiveMultAfterEpoch: z.number().describe('incentive multiplier from the next epoch, 0..3'),
      rVolMult: z.number().describe('σ multiplier for R, 1..3'),
      sVolMult: z.number().describe('σ multiplier for S, 1..3'),
      crowdingMult: z.number().describe('multiplier on competing liquidity, 1..5'),
    })
    .describe('all 1 = baseline'),
});

export const QuickCheckZ = z.strictObject({
  pool: PoolAliasZ,
  widthPct: WidthZ.nullable().describe('null for POOL_2/POOL_4'),
  fracNav: z.number().describe('0 < x ≤ 0.5'),
});

export const VolForecastsZ = z.strictObject({
  series: z.enum(['S', 'R', 'both']),
});

export const BacktestRuleZ = z.strictObject({
  rules: z.array(z.strictObject({ rule: RuleZ, fracNav: z.number().describe('0 < x ≤ 0.5') })).describe('1..4'),
  days: z.literal([7, 14, 30]),
});

export const CapacityZ = z.strictObject({
  pool: V2PoolAliasZ,
  widthPct: WidthZ,
});

export const InspectPoolZ = z.strictObject({
  pool: PoolAliasZ,
  view: z.enum(['liquidity', 'flow', 'incentives']),
  lookbackH: z.literal([24, 72, 168]),
});

export const MEMORY_TAGS = ['incentives', 'volatility', 'range', 'costs', 'epoch', 'crowding', 'exits', 'sizing', 'risk', 'timing'] as const;
export const CLAIM_METRICS = ['incentiveRatioChosen', 'feeRatioChosen', 'in90Band', 'executeMeanVsHoldUsd', 'meanRegretUsd', 'ruleNetVsHoldUsd', 'exitRate'] as const;
export const DECISION_FAMILIES = ['POOL_1_RANGE', 'POOL_2_FULL', 'POOL_3_RANGE', 'POOL_4_FULL', 'RESERVE', 'HOLD', 'ANY'] as const;

export const MemDecisionsZ = z.strictObject({
  kind: z.enum(['SESSION', 'RULE', 'ANY']),
  action: z.enum(['HOLD', 'EXECUTE', 'ANY']),
  trigger: z.string().describe('Trigger name to filter on, or "ANY".'),
  chosenFamily: z.enum(DECISION_FAMILIES),
  matured: z.enum(['yes', 'no', 'any']).describe('Only decisions whose outcome horizon has ended (yes) / not ended (no).'),
  minRegretUsd: z.number().describe('Only decisions with regret ≥ X USD; 0 = no filter.'),
  sort: z.enum(['recent', 'regret_desc', 'similar']),
  lookbackSessions: z.number().describe('Sessions to look back, ≤ 200; 0 = 200.'),
  limit: z.number().describe('Rows, ≤ 10; 0 = 5.'),
});

export const MemDecisionZ = z.strictObject({
  id: z.string().describe('Decision id, e.g. "D111".'),
  detail: z.enum(['concise', 'full']),
});

export const MemStatsZ = z.strictObject({
  metric: z.enum(['calibration', 'scorecard', 'regret', 'exits', 'rules']),
  groupBy: z.enum(['none', 'trigger', 'chosenFamily', 'incentiveTrend', 'volRegime', 'epochPhase', 'action']),
  lastGraded: z.number().describe('Window of graded decisions, ≤ 500; 0 = all visible.'),
  lookbackSessions: z.number().describe('Sessions to look back; 0 = all visible.'),
});

export const MemNotesZ = z.strictObject({
  kind: z.enum(['LESSON', 'OBSERVATION', 'HYPOTHESIS', 'OWNER', 'PLAN_HISTORY', 'ANY']),
  status: z.enum(['SUPPORTED', 'REFUTED', 'INCONCLUSIVE', 'UNVERIFIED', 'EXPIRED', 'ANY']),
  tag: z.enum([...MEMORY_TAGS, 'ANY']),
  text: z.string().describe('Substring filter (≤ 40 chars); "" = none.'),
  limit: z.number().describe('Rows, ≤ 10; 0 = 5.'),
});

export const ClaimZ = z.strictObject({
  metric: z.enum(CLAIM_METRICS),
  filter: z.strictObject({
    trigger: z.string().describe('or "ANY"'),
    family: z.enum(DECISION_FAMILIES),
    incentiveTrend: z.enum(['down', 'flat', 'up', 'any']),
    volRegime: z.enum(['low', 'mid', 'high', 'any']),
    epochPhase: z.enum(['lt12h', '12to48h', 'gt48h', 'any']),
  }),
  op: z.enum(['>=', '<=']),
  threshold: z.number(),
  minN: z.number().describe('integer ≥ 20'),
  window: z.number().describe('last graded decisions, integer ≤ 500'),
});

export const MemoryOpsZ = z.strictObject({
  plan: z.strictObject({ text: z.string().describe('≤ 240 chars'), reviewAfterSessions: z.number().describe('integer 3..30') }).nullable(),
  hypotheses: z
    .array(
      z.strictObject({
        op: z.enum(['open', 'close']),
        ref: z.string().describe('id to close; "" when opening'),
        claim: ClaimZ.nullable(),
        text: z.string().describe('≤ 240 chars; "" = none'),
      }),
    )
    .describe('≤ 2'),
  notes: z
    .array(
      z.strictObject({
        kind: z.enum(['LESSON', 'OBSERVATION', 'PROCEDURAL_PROPOSAL']),
        text: z.string().describe('≤ 240 chars'),
        tags: z.array(z.enum(MEMORY_TAGS)).describe('≤ 4'),
        evidence: z.array(z.string()).describe('1..8 ids (D…, N…, R…)'),
        claim: ClaimZ.nullable(),
        supersedes: z.string().describe('note id replaced; "" = none'),
        confidence: z.enum(['low', 'medium', 'high']),
      }),
    )
    .describe('≤ 2'),
  retireRule: z.string().describe('rule id (R<n>) to retire; "" = none'),
});

export const SubmitDecisionZ = z.strictObject({
  decision: z.enum(['HOLD', 'PROPOSE']),
  target: TargetZ.nullable().describe('null for HOLD'),
  rule: RuleZ.nullable().describe('null = no rule'),
  justification: z.string().describe('≤ 300 chars; decisive evidence, every number from a cited output'),
  cites: z.array(z.string()).describe('call ids ("t3") and/or "B"'),
  confidence: z.enum(['low', 'medium', 'high']),
  memory: MemoryOpsZ.nullable().describe('null = no writes'),
});

// ───────────────────────────────── strict JSON Schema emission + limits ─────────────────────────────────

const FORBIDDEN_KEYWORDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'oneOf', 'not', 'maxProperties', 'minProperties'];

/** zod → strict JSON Schema (draft 2020-12 subset), with the structural guarantees asserted. Throws on a violation. */
export function strictJsonSchema(schema: z.ZodObject): Record<string, unknown> {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  delete raw.$schema;
  assertStrict(raw, '$');
  return raw;
}

function assertStrict(node: unknown, path: string): void {
  if (Array.isArray(node)) {
    node.forEach((n, i) => assertStrict(n, `${path}[${i}]`));
    return;
  }
  if (!node || typeof node !== 'object') return;
  const o = node as Record<string, unknown>;
  for (const k of FORBIDDEN_KEYWORDS) if (k in o) throw new Error(`strict schema: '${k}' not allowed at ${path}`);
  if ('minItems' in o && typeof o.minItems === 'number' && o.minItems > 1) throw new Error(`strict schema: minItems > 1 at ${path}`);
  if (o.type === 'object') {
    if (o.additionalProperties !== false) throw new Error(`strict schema: additionalProperties must be false at ${path}`);
    const props = Object.keys((o.properties as Record<string, unknown> | undefined) ?? {});
    const req = (o.required as string[] | undefined) ?? [];
    for (const p of props) if (!req.includes(p)) throw new Error(`strict schema: '${p}' must be required at ${path}`);
  }
  for (const [k, v] of Object.entries(o)) if (k !== 'enum' && k !== 'const' && k !== 'required') assertStrict(v, `${path}.${k}`);
}

/** Counts over a set of strict schemas, against the documented limits (≤ 20 strict tools, ≤ 24 optional, ≤ 16 union params). */
export function strictSchemaStats(schemas: readonly Record<string, unknown>[]): { tools: number; optionalParams: number; unionParams: number } {
  let optional = 0;
  let unions = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.type === 'object' && o.properties && typeof o.properties === 'object') {
      const req = new Set((o.required as string[] | undefined) ?? []);
      for (const [name, p] of Object.entries(o.properties as Record<string, unknown>)) {
        if (!req.has(name)) optional += 1;
        const ps = p as Record<string, unknown>;
        if (Array.isArray(ps.anyOf) || Array.isArray(ps.type) || Array.isArray(ps.oneOf)) unions += 1;
      }
    }
    for (const [k, v] of Object.entries(o)) if (k !== 'enum' && k !== 'const' && k !== 'required') visit(v);
  };
  schemas.forEach(visit);
  return { tools: schemas.length, optionalParams: optional, unionParams: unions };
}

export const STRICT_LIMITS = Object.freeze({ maxStrictTools: 20, maxOptionalParams: 24, maxUnionParams: 16 });
