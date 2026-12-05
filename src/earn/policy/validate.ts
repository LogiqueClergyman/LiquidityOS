/**
 * Proposal validation (engine earn-1.1.0, research/17 §3.5; research/13 §5 submit_decision). Deterministic: a pure
 * function of (snapshot, decision, context, injected engine functions). Steps, in order, stopping at the first failing
 * step (its codes are returned):
 *   1 SCHEMA         decision/target/rule shape and enums, ≤ 3 legs, justification ≤ 300 chars, cites strings
 *   2 RULE_INVALID   the rule's pool must be a V2 leg of the target; expiresInH ∈ [6, 72]; deps.validateRule
 *   3 NO_CHANGE      PROPOSE without a rule whose target equals specOfPot(pot) (sameSpec)
 *   4 buildTarget    NOT_REALIZABLE / INSUFFICIENT_FUNDS
 *   5 MANDATE        USD band and SAUCE cap on the target holdings (toward compliance allowed, as the earn engine),
 *                    plus the worst-case SAUCE share (pool-2 V2 leg fully converted at its lower edge) ≤ sauceCap
 *   6 simulate       the target + rule vs HOLD, 7 days, 2,000 paths, with the SAME seed as the cited evaluate_target
 *                    call on the identical target + rule (fallback seed when none: the call is rejected at step 9)
 *   7 risk           CheckRisk → RISK_BUDGET / STRESS; MC_NOISE → re-run at 4,000 paths (same seed) and re-check
 *   8 POLICY         policy-gate actionChecks dry run on the move notional at real-world prices (HBAR at market S,
 *                    SAUCE at R·S, USDC $1) with ctx.turnoverTodayUsd (contract allowlist / slippage are checked at
 *                    execution on the real plan; the dry run passes ctx.contractIds, default none). A notional above
 *                    policy.perActionMaxUsd alone is NOT a rejection: the proposal is accepted with requiresCosign
 *                    (owner approval route; owner decision 2026-12-06) — see policyGateDryRun.
 *   9 NOT_EVALUATED  no cited evaluate_target call with the identical target (legs sorted by pool) + rule
 *  10 CITATION       every cite is 'B' or a known call id; every number in the justification appears at display
 *                    precision in a cited output or the briefing
 *  11 autonomy cap   notional > ctx.autonomyCapUsd (or the per-action cap of step 8) → requiresCosign (still accepted)
 * HOLD is always accepted.
 */
import { AGENT_ENGINE_VERSION, MAX_LEG_FRAC_NAV, WIDTHS_PCT, type AgentDecision, type BuildTarget, type BuildTargetResult, type CheckRisk, type PolicySimResult, type RiskCheck, type SimulatePolicy, type StandingRule, type TargetSpec, type ValidationCode, type ValidationResult } from '../../agentic/contract.ts';
import { canonicalJson, sha256Hex } from '../../lib/hash.ts';
import { actionChecks } from '../../policy/gate.ts';
import { DEFAULT_POLICY, type PolicyConfig } from '../../policy/config.ts';
import { MIN_SWAP_USD } from '../../engine/costs.ts';
import { ASSETS, type AssetAmounts, type MandateCheck, type PoolPosition, type PortfolioMarket, type PortfolioState } from '../contract.ts';
import { mandateCheck, navUsd, positionAmounts } from '../portfolio.ts';
import { type EnginePolicySnapshot, holdRulesOf, snapshotKey, stressLossesOf, targetMandateOk } from './engine-policy.ts';
import { isV2Pool, sameSpec, specOfPot } from './targets.ts';

export const PROPOSAL_VARIANT_ID = 'TARGET';
export const VALIDATION_PATHS = 2000;
export const VALIDATION_RERUN_PATHS = 4000;
export const MAX_JUSTIFICATION_CHARS = 300;
export const RULE_EXPIRY_MIN_H = 6;
export const RULE_EXPIRY_MAX_H = 72;
export const DRY_RUN_SLIPPAGE_BPS = 50;

export type ValidationSnapshot = EnginePolicySnapshot;

/** One successful evaluate_target call (structurally a subset of src/agentic/tools/types.ts EvaluatedCall). */
export interface ValidationEvaluatedCall {
  id: string; // 't<n>'
  target: TargetSpec;
  rule: StandingRule | null;
  seed: string;
}

export interface ValidationContext {
  evaluatedCalls: ValidationEvaluatedCall[];
  /** Model-visible outputs by call id ('t<n>'), canonical JSON strings at display precision. */
  citedOutputs: Record<string, string>;
  /** The briefing as rendered to the model (canonical JSON). */
  briefingJson: string;
  turnoverTodayUsd: number;
  autonomyCapUsd: number;
  policy?: PolicyConfig;
  contractIds?: readonly string[];
}

export interface ValidationDeps {
  simulate: SimulatePolicy;
  checkRisk: CheckRisk;
  buildTarget: BuildTarget;
  /** Extra rule checks (e.g. A1a's rule module); returns problems (empty = valid). */
  validateRule?: (rule: StandingRule) => string[];
}

// ───────────────────────────── schema ─────────────────────────────

const CHECK_SEC = [300, 3600];
const DELAY_SEC = [0, 1800, 3600];
const THRESHOLD_PCT = [0, 0.5, 1];
const MAX_FIRES = [1, 2, 3, 4, 6];
const POOLS = ['v2:9', 'v2:2', 'v1:160', 'v1:156'];

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function finiteOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'number' && Number.isFinite(v));
}

/** Shape and enum problems of a target spec (SCHEMA). */
export function targetSchemaProblems(t: unknown): string[] {
  if (!isObj(t) || !Array.isArray(t.legs)) return ['target.legs must be an array'];
  const out: string[] = [];
  if (t.legs.length > 3) out.push('at most 3 legs');
  const seen = new Set<string>();
  t.legs.forEach((leg: unknown, i: number) => {
    if (!isObj(leg)) {
      out.push(`legs[${i}] must be an object`);
      return;
    }
    const pool = leg.pool;
    if (typeof pool !== 'string' || !POOLS.includes(pool)) {
      out.push(`legs[${i}].pool invalid`);
      return;
    }
    if (seen.has(pool)) out.push(`duplicate pool ${pool}`);
    seen.add(pool);
    if (!(typeof leg.fracNav === 'number' && leg.fracNav > 0 && leg.fracNav <= MAX_LEG_FRAC_NAV)) out.push(`legs[${i}].fracNav must be in (0, ${MAX_LEG_FRAC_NAV}]`);
    if (pool.startsWith('v2:')) {
      if (typeof leg.widthPct !== 'number' || !(WIDTHS_PCT as readonly number[]).includes(leg.widthPct)) out.push(`legs[${i}].widthPct must be one of ${WIDTHS_PCT.join('/')}`);
    } else if (leg.widthPct !== null) out.push(`legs[${i}].widthPct must be null for V1 pools`);
  });
  return out;
}

/** Shape and enum problems of a standing rule (SCHEMA). */
export function ruleSchemaProblems(r: unknown): string[] {
  if (!isObj(r)) return ['rule must be an object or null'];
  const out: string[] = [];
  if (r.pool !== 'v2:9' && r.pool !== 'v2:2') out.push('rule.pool must be a V2 pool');
  if (r.kind !== 'static' && r.kind !== 'recentre') out.push('rule.kind invalid');
  if (typeof r.widthPct !== 'number' || !(WIDTHS_PCT as readonly number[]).includes(r.widthPct)) out.push('rule.widthPct invalid');
  if (!CHECK_SEC.includes(r.checkSec as number)) out.push('rule.checkSec invalid');
  if (!DELAY_SEC.includes(r.delaySec as number)) out.push('rule.delaySec invalid');
  if (!THRESHOLD_PCT.includes(r.thresholdPct as number)) out.push('rule.thresholdPct invalid');
  if (!MAX_FIRES.includes(r.maxFiresPer24h as number)) out.push('rule.maxFiresPer24h invalid');
  for (const k of ['minIncentiveUsdPerDay', 'exitIfIncentiveBelowUsdPerDay', 'stopLossPctNav'] as const) if (!finiteOrNull(r[k])) out.push(`rule.${k} must be a number or null`);
  if (typeof r.expiresInH !== 'number' || !Number.isFinite(r.expiresInH)) out.push('rule.expiresInH must be a number');
  return out;
}

export function decisionSchemaProblems(d: AgentDecision): string[] {
  const out: string[] = [];
  if (d.decision !== 'HOLD' && d.decision !== 'PROPOSE') out.push('decision must be HOLD or PROPOSE');
  if (typeof d.justification !== 'string' || d.justification.length > MAX_JUSTIFICATION_CHARS) out.push(`justification must be a string ≤ ${MAX_JUSTIFICATION_CHARS} chars`);
  if (!Array.isArray(d.cites) || d.cites.some((c) => typeof c !== 'string')) out.push('cites must be an array of strings');
  if (d.confidence !== 'low' && d.confidence !== 'medium' && d.confidence !== 'high') out.push('confidence invalid');
  if (d.decision === 'PROPOSE') {
    if (d.target === null || d.target === undefined) out.push('PROPOSE needs a target');
    else out.push(...targetSchemaProblems(d.target));
  }
  if (d.rule !== null && d.rule !== undefined) out.push(...ruleSchemaProblems(d.rule));
  return out;
}

// ───────────────────────────── identity of an evaluation ─────────────────────────────

/** Canonical key of (target, rule): legs sorted by pool; identical args ⇔ identical key. */
export function proposalKey(target: TargetSpec, rule: StandingRule | null): string {
  const legs = [...target.legs].sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0)).map((l) => ({ pool: l.pool, widthPct: l.widthPct, fracNav: l.fracNav }));
  return canonicalJson({ legs, rule });
}

export function findEvaluation(decision: AgentDecision, ctx: ValidationContext): ValidationEvaluatedCall | undefined {
  if (!decision.target) return undefined;
  const key = proposalKey(decision.target, decision.rule);
  const cited = new Set(decision.cites);
  return ctx.evaluatedCalls.find((c) => cited.has(c.id) && proposalKey(c.target, c.rule) === key);
}

/** Seed when no evaluation matches (the proposal is then rejected NOT_EVALUATED anyway). */
export function fallbackSeed(snap: ValidationSnapshot, target: TargetSpec, rule: StandingRule | null): string {
  return sha256Hex(`${AGENT_ENGINE_VERSION}|validate|${snapshotKey(snap)}|${proposalKey(target, rule)}`);
}

// ───────────────────────────── citations ─────────────────────────────

export interface ExtractedNumber {
  text: string;
  value: number;
  decimals: number;
  percent: boolean;
}

const NUM_IN_TEXT = /(?<![A-Za-z0-9_.])[-+−]?\$?\d+(?:,\d{3})*(?:\.\d+)?%?(?![A-Za-z0-9_])/g;
const NUM_IN_JSON = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g;

/** Numbers written in a free text (identifiers like POOL_2 or t3 excluded). */
export function extractNumbers(text: string): ExtractedNumber[] {
  const out: ExtractedNumber[] = [];
  for (const m of text.matchAll(NUM_IN_TEXT)) {
    const raw = m[0];
    const clean = raw.replace(/[$,%+]/g, '').replace('−', '-');
    const value = Number(clean);
    if (!Number.isFinite(value)) continue;
    const dot = clean.indexOf('.');
    out.push({ text: raw, value, decimals: dot >= 0 ? clean.length - dot - 1 : 0, percent: raw.endsWith('%') });
  }
  return out;
}

function decimalsOf(n: number): number {
  const s = String(n);
  if (s.includes('e')) return 0;
  const dot = s.indexOf('.');
  return dot >= 0 ? s.length - dot - 1 : 0;
}

/**
 * True when some number of the haystack, rounded to the written number's decimals, equals it in magnitude
 * (sign-insensitive: "a loss of 1.2" cites −1.2). A written percentage also matches a haystack fraction × 100.
 */
export function appearsAtDisplayPrecision(n: number | ExtractedNumber, haystackJson: string): boolean {
  const target = typeof n === 'number' ? { value: n, decimals: decimalsOf(n), percent: false } : n;
  const want = Math.abs(target.value);
  const f = 10 ** target.decimals;
  const eq = (h: number) => Math.abs(Math.round(Math.abs(h) * f) / f - want) <= 1e-9 * Math.max(1, want);
  for (const m of haystackJson.matchAll(NUM_IN_JSON)) {
    const h = Number(m[0]);
    if (!Number.isFinite(h)) continue;
    if (eq(h)) return true;
    if (target.percent && eq(h * 100)) return true;
  }
  return false;
}

// ───────────────────────────── move notional ─────────────────────────────

function sameLivePos(a: PoolPosition, b: PoolPosition): boolean {
  return a.pool === b.pool && a.kind === b.kind && a.L === b.L && (a.kind !== 'V2' || (b.kind === 'V2' && a.Pa === b.Pa && a.Pb === b.Pb));
}

/**
 * Notional of the move pot → state (as src/exec/mirror-portfolio.ts portfolioNotionalUsd counts a plan): exited and
 * minted/added position values + swap inputs, at prices { USDC 1, HBAR hbarUsd, SAUCE sauceUsd }. Token amounts at the
 * decision prices (S, R) of `market`. The pool-9 swap is inferred from the USDC balance (costs paid from USDC first).
 */
export function moveNotionalUsd(pot: PortfolioState, state: PortfolioState, costUsd: number, market: PortfolioMarket, prices: { hbarUsd: number; sauceUsd: number }): number {
  const S = market.base.S;
  const R = market.R;
  const px: AssetAmounts = { USDC: 1, HBAR: prices.hbarUsd, SAUCE: prices.sauceUsd };
  const val = (x: AssetAmounts) => ASSETS.reduce((s, a) => s + x[a] * px[a], 0);
  const avail: AssetAmounts = { ...pot.idle };
  const used: AssetAmounts = { ...state.idle };
  let usd = 0;
  const live0 = pot.positions.filter((p) => p.L > 0);
  const live1 = state.positions.filter((p) => p.L > 0);
  for (const p of live0) {
    if (live1.some((q) => sameLivePos(p, q))) continue;
    const a = positionAmounts(p, S, R);
    usd += val(a);
    for (const k of ASSETS) avail[k] += a[k];
  }
  for (const q of live1) {
    if (live0.some((p) => sameLivePos(p, q))) continue;
    const a = positionAmounts(q, S, R);
    usd += val(a);
    for (const k of ASSETS) used[k] += a[k];
  }
  const dSauce = used.SAUCE - avail.SAUCE;
  if (Math.abs(dSauce) * R * S > MIN_SWAP_USD) usd += dSauce > 0 ? dSauce * R * prices.hbarUsd : -dSauce * prices.sauceUsd;
  const usdcCost = state.idle.USDC > 0 ? costUsd : 0;
  const dUsdc = used.USDC + usdcCost - avail.USDC; // > 0: USDC bought with HBAR
  if (Math.abs(dUsdc) > MIN_SWAP_USD) usd += dUsdc > 0 ? (dUsdc / S) * prices.hbarUsd : -dUsdc;
  return usd;
}

// ───────────────────────────── policy gate dry run (shared with the engine decider and rule fires) ─────────────────────────────

export interface PolicyGateDryRun {
  /** False only for reasons other than the per-action cap (daily turnover, invalid input, …). */
  pass: boolean;
  /** Every reason of the gate (the per-action cap included). */
  reasons: string[];
  notionalUsd: number;
  /** The per-action cap is exceeded: execution needs the owner's co-sign (not a rejection). */
  requiresCosign: boolean;
}

/**
 * actionChecks dry run of the move pot → state at real-world prices with the per-action cap turned into a co-sign
 * requirement (PER_ACTION_CAP reasons do not fail the dry run; they set requiresCosign).
 */
export function policyGateDryRun(
  pot: PortfolioState,
  state: PortfolioState,
  costUsd: number,
  market: PortfolioMarket,
  ctx: { turnoverTodayUsd: number; policy?: PolicyConfig; contractIds?: readonly string[] },
): PolicyGateDryRun {
  const S = market.base.S;
  const notionalUsd = moveNotionalUsd(pot, state, costUsd, market, { hbarUsd: S, sauceUsd: market.R * S });
  const gate = actionChecks({ notionalUsd, turnoverTodayUsd: ctx.turnoverTodayUsd, contractIds: ctx.contractIds ?? [], minOutsPositive: true, slippageBps: DRY_RUN_SLIPPAGE_BPS, needsHbar: 0 }, ctx.policy ?? DEFAULT_POLICY);
  const cap = gate.reasons.filter((r) => r.startsWith('PER_ACTION_CAP'));
  const other = gate.reasons.filter((r) => !r.startsWith('PER_ACTION_CAP'));
  return { pass: other.length === 0, reasons: gate.reasons, notionalUsd, requiresCosign: cap.length > 0 };
}

// ───────────────────────────── core evaluation (shared with evaluate_target) ─────────────────────────────

export interface ProposalEvaluation {
  build: BuildTargetResult;
  mandate?: MandateCheck & { worstSauceShare: number };
  mandateReasons?: string[];
  sim?: PolicySimResult;
  risk?: RiskCheck;
  rerun?: boolean;
  /** Failing codes among NOT_REALIZABLE / INSUFFICIENT_FUNDS / MANDATE / RISK_BUDGET / STRESS / MC_NOISE (first failing step). */
  failCodes: ValidationCode[];
}

/**
 * buildTarget → mandate → simulate (7 d, target + rule vs HOLD, `seedHex`) → risk (MC_NOISE re-run at 4,000 paths).
 * This is the evaluate_target computation; the validator calls it with the cited call's seed so the numbers match.
 * Stops at the first failing step (later fields absent).
 */
export function evaluateProposal(snap: ValidationSnapshot, target: TargetSpec, rule: StandingRule | null, seedHex: string, deps: Pick<ValidationDeps, 'simulate' | 'checkRisk' | 'buildTarget'>): ProposalEvaluation {
  const S = snap.market.base.S;
  const R = snap.market.R;
  const build = deps.buildTarget(snap.pot, target, snap.market, { hbarUsd: S });
  if (!build.ok) return { build, failCodes: [build.code] };
  const m = targetMandateOk(snap.pot, build.state, snap);
  const mc = mandateCheck(build.state, S, R, snap.mandate);
  const mandate = { ...mc, ok: m.ok, reasons: m.reasons, worstSauceShare: m.worstSauce };
  if (!m.ok) return { build, mandate, mandateReasons: m.reasons, failCodes: ['MANDATE'] };
  const simSnap = { pot: snap.pot, market: snap.market, history: snap.history, incentives: snap.incentives, t: snap.t };
  const variant = { id: PROPOSAL_VARIANT_ID, start: build.state, entryCostUsd: build.costUsd, rules: rule ? [rule] : [] };
  const nav = navUsd(snap.pot, S, R);
  const holdRules = holdRulesOf(snap);
  let sim = deps.simulate(simSnap, { horizonDays: 7, variants: [variant], paths: VALIDATION_PATHS, seedHex, holdRules });
  let row = sim.rows.find((r) => r.id === PROPOSAL_VARIANT_ID);
  if (!row) throw new Error('evaluateProposal: simulator returned no row for the proposal');
  let risk = deps.checkRisk(row, stressLossesOf(sim, PROPOSAL_VARIANT_ID), snap.risk, nav);
  let rerun = false;
  if (risk.codes.includes('MC_NOISE')) {
    sim = deps.simulate(simSnap, { horizonDays: 7, variants: [variant], paths: VALIDATION_RERUN_PATHS, seedHex, holdRules });
    row = sim.rows.find((r) => r.id === PROPOSAL_VARIANT_ID);
    if (!row) throw new Error('evaluateProposal: simulator returned no row for the proposal (re-run)');
    risk = deps.checkRisk(row, stressLossesOf(sim, PROPOSAL_VARIANT_ID), snap.risk, nav);
    rerun = true;
  }
  const failCodes: ValidationCode[] = risk.pass && risk.codes.length === 0 ? [] : risk.codes.length > 0 ? [...risk.codes] : ['RISK_BUDGET'];
  return { build, mandate, sim, risk, rerun, failCodes };
}

// ───────────────────────────── validateProposal ─────────────────────────────

function r2(x: number): number {
  return Math.round(x * 100) / 100;
}

const HINTS: Record<ValidationCode, string> = {
  SCHEMA: 'fix the decision shape (≤ 3 legs, one per pool, widthPct from the enum for V2 and null for V1, fracNav in (0, 0.5])',
  RULE_INVALID: 'the rule must manage a V2 leg of the target and expire in 6..72 h',
  NO_CHANGE: 'the target equals the current pot: submit HOLD instead',
  NOT_REALIZABLE: 'choose a realizable width / size',
  INSUFFICIENT_FUNDS: 'reduce the leg sizes: the pot cannot fund the legs and costs',
  MANDATE: 'keep the USD share inside the band and the worst-case SAUCE share ≤ the cap (smaller pool-2 leg)',
  RISK_BUDGET: 'reduce size or widen the band: the worst week exceeds the budget',
  STRESS: 'reduce size: a stress loss exceeds the budget',
  MC_NOISE: 'the risk check is too close to call: reduce size',
  POLICY: 'the move exceeds a policy cap: reduce the notional',
  NOT_EVALUATED: 'call evaluate_target with the identical target and rule, then cite it',
  CITATION: 'cite only existing call ids or B; every number must appear in a cited output or the briefing',
};

function reject(codes: ValidationCode[], numbers: Record<string, unknown>, extra: Partial<ValidationResult> = {}): ValidationResult {
  return { accepted: false, codes, forModel: { rejected: codes, ...numbers, hint: codes.map((c) => HINTS[c]).join('; ') }, ...extra };
}

export function validateProposal(snap: ValidationSnapshot, decision: AgentDecision, ctx: ValidationContext, deps: ValidationDeps): ValidationResult {
  if (decision?.decision === 'HOLD') return { accepted: true, codes: [], forModel: { accepted: true, decision: 'HOLD' } };

  // 1 SCHEMA
  const schema = decisionSchemaProblems(decision);
  if (schema.length > 0) return reject(['SCHEMA'], { problems: schema.slice(0, 5) });
  const target = decision.target as TargetSpec;
  const rule = decision.rule;

  // 2 RULE_INVALID
  if (rule) {
    const problems: string[] = [];
    const leg = target.legs.find((l) => l.pool === rule.pool);
    if (!leg || !isV2Pool(leg.pool)) problems.push(`rule pool ${rule.pool} is not a V2 leg of the target`);
    if (!(rule.expiresInH >= RULE_EXPIRY_MIN_H && rule.expiresInH <= RULE_EXPIRY_MAX_H)) problems.push(`expiresInH ${rule.expiresInH} outside ${RULE_EXPIRY_MIN_H}..${RULE_EXPIRY_MAX_H}`);
    if (deps.validateRule) problems.push(...deps.validateRule(rule));
    if (problems.length > 0) return reject(['RULE_INVALID'], { problems: problems.slice(0, 5) });
  }

  // 3 NO_CHANGE
  if (rule === null && sameSpec(target, specOfPot(snap.pot, snap.market))) return reject(['NO_CHANGE'], {});

  // 4–7 build, mandate, simulate, risk (same seed as the cited evaluation)
  const evaluation = findEvaluation(decision, ctx);
  const seedHex = evaluation?.seed ?? fallbackSeed(snap, target, rule);
  const ev = evaluateProposal(snap, target, rule, seedHex, deps);
  if (!ev.build.ok) return reject(ev.failCodes, { reason: ev.build.reason });
  const build = ev.build;
  if (ev.failCodes.includes('MANDATE')) {
    const m = ev.mandate;
    return reject(['MANDATE'], { usdSharePct: r2((m?.usdShare ?? 0) * 100), sauceSharePct: r2((m?.sauceShare ?? 0) * 100), worstSauceSharePct: r2((m?.worstSauceShare ?? 0) * 100), sauceCapPct: r2(snap.mandate.sauceCap * 100), usdBandPct: [r2((snap.mandate.usdTarget - snap.mandate.usdBand) * 100), r2((snap.mandate.usdTarget + snap.mandate.usdBand) * 100)] }, ev.mandate ? { mandate: ev.mandate } : {});
  }
  const risk = ev.risk as RiskCheck;
  const sim = ev.sim as PolicySimResult;
  const row = sim.rows.find((r) => r.id === PROPOSAL_VARIANT_ID);
  const common: Partial<ValidationResult> = { risk, sim, targetState: build.state, costUsd: build.costUsd };
  if (ev.mandate) common.mandate = ev.mandate;
  if (ev.failCodes.length > 0) {
    return reject(ev.failCodes, { worstWeekPctNav: r2(risk.worstWeekPctNav), limitWorstWeekPctNav: risk.limitWorstWeek, stressPctNav: r2(risk.stressPctNav), limitStressPctNav: risk.limitStress, meanPctNav: r2(row?.excessPctNav.mean ?? 0), paths: sim.paths }, common);
  }

  // 8 POLICY (dry run at real-world prices; the per-action cap routes to co-sign instead of rejecting)
  const gateCtx: Parameters<typeof policyGateDryRun>[4] = { turnoverTodayUsd: ctx.turnoverTodayUsd };
  if (ctx.policy) gateCtx.policy = ctx.policy;
  if (ctx.contractIds) gateCtx.contractIds = ctx.contractIds;
  const gate = policyGateDryRun(snap.pot, build.state, build.costUsd, snap.market, gateCtx);
  const notionalUsd = gate.notionalUsd;
  const policy = { pass: gate.pass, reasons: gate.reasons };
  common.policy = policy;
  if (!gate.pass) return reject(['POLICY'], { notionalUsd: r2(notionalUsd), turnoverTodayUsd: r2(ctx.turnoverTodayUsd), reasons: gate.reasons.map((r) => r.split(':')[0]) }, common);

  // 9 NOT_EVALUATED
  if (!evaluation) return reject(['NOT_EVALUATED'], { cites: decision.cites }, common);

  // 10 CITATION
  const known = new Set<string>([...Object.keys(ctx.citedOutputs), ...ctx.evaluatedCalls.map((c) => c.id)]);
  const badCites = decision.cites.filter((c) => c !== 'B' && !known.has(c));
  const haystacks = [ctx.briefingJson, ...decision.cites.filter((c) => c !== 'B').map((c) => ctx.citedOutputs[c] ?? '')];
  const unmatched = extractNumbers(decision.justification).filter((n) => !haystacks.some((h) => appearsAtDisplayPrecision(n, h)));
  if (badCites.length > 0 || unmatched.length > 0) return reject(['CITATION'], { unknownCites: badCites, unmatchedNumbers: unmatched.map((n) => n.text).slice(0, 8) }, common);

  // 11 autonomy cap
  const requiresCosign = gate.requiresCosign || notionalUsd > ctx.autonomyCapUsd;
  return {
    accepted: true,
    codes: [],
    forModel: { accepted: true, costUsd: r2(build.costUsd), notionalUsd: r2(notionalUsd), meanPctNav: r2(row?.excessPctNav.mean ?? 0), worstWeekPctNav: r2(risk.worstWeekPctNav), requiresCosign },
    ...common,
    requiresCosign,
  };
}
