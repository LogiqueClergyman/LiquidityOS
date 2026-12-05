/**
 * Types of the agent tool layer that are not in src/agentic/contract.ts (A3-owned; the contract stays untouched).
 *
 * The 12 tools are pure functions of the frozen `SessionSnapshot`. The numerical work is INJECTED (`ToolImpls`): the
 * loop integration passes the real implementations (src/earn/policy, src/agentic/analysis, src/agentic/memory); tests
 * pass fakes. Implementations receive REAL keys and may return real keys: every output is anonymized, display-rounded
 * and capped by the tool layer before the model sees it.
 */
import type { PoolKey, V2PoolKey } from '../../earn/contract.ts';
import type {
  AgentDecision,
  AgentTool,
  MemoryReader,
  PolicyScenario,
  SessionSnapshot,
  StandingRule,
  TargetSpec,
  ToolErrorCode,
  ValidationResult,
  WidthPct,
} from '../contract.ts';

/** Result of one injected implementation call (errors are model-visible codes, never throws for model mistakes). */
export type ImplResult = { ok: true; data: unknown } | { ok: false; err: ToolErrorCode; hint: string };

/** `simulate_policy` request after alias resolution (real keys). The HOLD variant is added by the implementation. */
export interface SimulateToolRequest {
  horizonDays: 1 | 3 | 7;
  /** ≤ 4 variants, ids `V1`… in model order. Each is a target applied now (costs included) with an optional rule. */
  variants: Array<{ id: string; target: TargetSpec; rule: StandingRule | null }>;
  scenario: PolicyScenario | null;
}

export interface QuickCheckRequest {
  pool: PoolKey;
  widthPct: WidthPct | null; // null = full range (V1 pools)
  fracNav: number;
}

export interface VolForecastsRequest {
  series: 'S' | 'R' | 'both';
}

export interface BacktestRuleRequest {
  /** ≤ 4 rules; each manages one leg of `fracNav` of NAV in the rule's pool, entered at the window start. */
  rules: Array<{ id: string; rule: StandingRule; fracNav: number }>;
  days: 7 | 14 | 30;
}

export interface CapacityRequest {
  pool: V2PoolKey;
  widthPct: WidthPct;
}

export interface InspectPoolRequest {
  pool: PoolKey;
  view: 'liquidity' | 'flow' | 'incentives';
  lookbackH: 24 | 72 | 168;
}

/** One successful `evaluate_target` call of the session (real keys), for the NOT_EVALUATED / CITATION checks. */
export interface EvaluatedCall {
  ordinal: number;
  id: string; // 't<n>'
  target: TargetSpec;
  rule: StandingRule | null;
  seed: string;
  data: unknown; // implementation output (real keys, full precision)
}

/** Input of the injected validator (A1b's validateProposal adapted by the integration). */
export interface ValidateInput {
  snap: SessionSnapshot;
  /** De-anonymized decision (real keys). */
  decision: AgentDecision;
  attempt: 1 | 2;
  evaluations: EvaluatedCall[];
  /** Rendered (anonymized, display-precision) model-visible texts by citation id: 't<n>' tool envelopes and 'B' = briefing. */
  outputs: Record<string, string>;
}

export type ValidateProposalImpl = (input: ValidateInput) => ValidationResult | Promise<ValidationResult>;

/** The injected implementations (REAL keys in and out; outputs are anonymized by the tool layer). */
export interface ToolImpls {
  /** buildTarget + simulatePolicy (7 days) + risk check + mandate — the validator's numbers (pass, failCodes, worst week
   *  vs limit, stress, mean, p05, components, mandate shares, costs). Same seed ⇒ same numbers. */
  evaluateTarget(snap: SessionSnapshot, target: TargetSpec, rule: StandingRule | null, seedHex: string): ImplResult;
  simulatePolicy(snap: SessionSnapshot, req: SimulateToolRequest, seedHex: string): ImplResult;
  quickCheck(snap: SessionSnapshot, req: QuickCheckRequest): ImplResult;
  volForecasts(snap: SessionSnapshot, req: VolForecastsRequest): ImplResult;
  backtestRule(snap: SessionSnapshot, req: BacktestRuleRequest): ImplResult;
  capacity(snap: SessionSnapshot, req: CapacityRequest): ImplResult;
  inspectPool(snap: SessionSnapshot, req: InspectPoolRequest): ImplResult;
  memory: MemoryReader;
  validateProposal: ValidateProposalImpl;
}

/** Parse result of a tool input: on failure the model-visible error code is part of the result. */
export type ToolParseResult<I> = { ok: true; value: I } | { ok: false; hint: string; err: ToolErrorCode };

/**
 * An `AgentTool` (contract) plus what the runtime needs: the zod schema the strict JSON schema was generated from (also
 * the Hedera Agent Kit `parameters`), whether it is the terminal tool / a memory tool, and a typed parse result.
 */
export interface ToolDef<I = unknown> extends AgentTool<I> {
  /** zod object of the model-facing (aliased) input. */
  readonly zodSchema: import('zod').ZodObject;
  readonly terminal: boolean;
  readonly memoryTool: boolean;
  parse(raw: unknown): ToolParseResult<I>;
}
