/**
 * Engine earn-1.1.0 (src/earn/policy) wiring: target construction (targets.ts), the policy simulator (simulate.ts),
 * the weekly risk budget (risk.ts), standing rules (rules.ts), the engine policy (engine-policy.ts), proposal
 * validation (validate.ts) and realized grading (realize.ts) bound to the real implementations.
 */
import type { AgentDecision, BuildTarget, CheckRisk, EnginePolicyChoice, RuleStep, SimulatePolicy, StandingRule, TargetSpec, ValidationResult } from '../../agentic/contract.ts';
import { chooseEnginePolicy, type EnginePolicySnapshot } from './engine-policy.ts';
import { gradeSession, realizePolicy, type GradeInput, type RealizedPolicy, type RealizeInput, type SessionGrade } from './realize.ts';
import { checkRisk } from './risk.ts';
import { ruleStep, validateRule } from './rules.ts';
import { simulatePolicy } from './simulate.ts';
import { buildTarget, sameSpec, specOfPot, worstCaseSauceShare } from './targets.ts';
import { evaluateProposal, type ProposalEvaluation, type ValidationContext, type ValidationDeps, type ValidationEvaluatedCall, type ValidationSnapshot, validateProposal } from './validate.ts';

export interface EarnPolicyEngine {
  readonly simulate: SimulatePolicy;
  readonly checkRisk: CheckRisk;
  readonly ruleStep: RuleStep;
  readonly buildTarget: BuildTarget;
  specOfPot: typeof specOfPot;
  sameSpec: typeof sameSpec;
  worstCaseSauceShare: typeof worstCaseSauceShare;
  /** The engine's preferred action (briefing advice, engine-only decider, baseline). */
  enginePolicy(snap: EnginePolicySnapshot): EnginePolicyChoice;
  /** evaluate_target: buildTarget → mandate → simulate (7 d, seed) → risk; the validator's numbers. */
  evaluateTarget(snap: ValidationSnapshot, target: TargetSpec, rule: StandingRule | null, seedHex: string): ProposalEvaluation;
  validateProposal(snap: ValidationSnapshot, decision: AgentDecision, ctx: ValidationContext): ValidationResult;
  realizePolicy(input: Omit<RealizeInput, 'deps'>): RealizedPolicy;
  gradeSession(input: Omit<GradeInput, 'deps'>): SessionGrade;
}

/** Adapter from the session loop's ValidateInput shape (src/agentic/tools/types.ts) to a ValidationContext. */
export function validationContextOf(
  input: { evaluations: ReadonlyArray<ValidationEvaluatedCall>; outputs: Readonly<Record<string, string>> },
  opts: { turnoverTodayUsd: number; autonomyCapUsd: number; policy?: ValidationContext['policy']; contractIds?: readonly string[] },
): ValidationContext {
  const citedOutputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.outputs)) if (k !== 'B') citedOutputs[k] = v;
  const ctx: ValidationContext = {
    evaluatedCalls: input.evaluations.map((e) => ({ id: e.id, target: e.target, rule: e.rule, seed: e.seed })),
    citedOutputs,
    briefingJson: input.outputs.B ?? '',
    turnoverTodayUsd: opts.turnoverTodayUsd,
    autonomyCapUsd: opts.autonomyCapUsd,
  };
  if (opts.policy) ctx.policy = opts.policy;
  if (opts.contractIds) ctx.contractIds = opts.contractIds;
  return ctx;
}

/** Optional overrides (tests: a cheaper simulator; the defaults are the real implementations). */
export interface EarnPolicyEngineOverrides {
  simulate?: SimulatePolicy;
}

export function createEarnPolicyEngine(overrides: EarnPolicyEngineOverrides = {}): EarnPolicyEngine {
  const sim = overrides.simulate ?? simulatePolicy;
  const deps: ValidationDeps = {
    simulate: sim,
    checkRisk,
    buildTarget,
    validateRule: (rule) => validateRule(rule).errors,
  };
  const realizeDeps = { ruleStep, buildTarget };
  return {
    simulate: sim,
    checkRisk,
    ruleStep,
    buildTarget,
    specOfPot,
    sameSpec,
    worstCaseSauceShare,
    enginePolicy: (snap) => chooseEnginePolicy(snap, deps),
    evaluateTarget: (snap, target, rule, seedHex) => evaluateProposal(snap, target, rule, seedHex, deps),
    validateProposal: (snap, decision, ctx) => validateProposal(snap, decision, ctx, deps),
    realizePolicy: (input) => realizePolicy({ ...input, deps: realizeDeps }),
    gradeSession: (input) => gradeSession({ ...input, deps: realizeDeps }),
  };
}

export { buildTarget, chooseEnginePolicy, evaluateProposal, gradeSession, realizePolicy, sameSpec, specOfPot, validateProposal, worstCaseSauceShare };
export { policyGateDryRun, type PolicyGateDryRun } from './validate.ts';
