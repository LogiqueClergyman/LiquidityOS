/**
 * Realized grading (engine earn-1.1.0, research/17 §3.6): the realized excess of an action vs the mandate benchmark
 * on the realized 5-minute path, with the action's standing rule executed by `ruleStep`.
 *
 * realizePolicy: build the target at t (buildTarget on the market at t; HOLD = the pot as is), then walk the 5-minute
 * slots [t + 300k, t + 300(k+1)) of [t, t + H): accrue each slot with src/earn/valuation.ts accrueRealized on the
 * slot's realized data (the V2 pool state carried between slots), and at every rule check time (slot ends aligned to
 * rule.checkSec since t) compute RuleFacts from realized prices (slot-end S/R) and apply ruleStep:
 *   - the out-of-range timer starts at the first check that sees the leg out of range (0 there) and resets in range or
 *     on a re-centre; fires24h = re-centres in the trailing 24 h; expired = t_check ≥ t + expiresInH·3600;
 *   - incentiveUsdPerDay = the leg's realized incentives of the last slot × 288 (USD at slot-end prices), null when the
 *     pool has no incentive stream in the slot;
 *   - runningExcessPctNav = (leg value + leg earnings − leg benchmark value) / NAV0 · 100, the leg benchmark being the
 *     leg's tokens at the start with SAUCE counted as HBAR at R0;
 *   - recentre: exit the leg and mint a band ±rule.widthPct around the slot-end price with the exited value minus the
 *     costs (exit + mint gas, approvals, one in-pair swap: pool 9 base fee + linear impact, pool 2 exact CLMM impact
 *     over the pool-2 profile of the market at t);
 *   - exit: the leg's tokens go idle (pool-2 SAUCE converted to HBAR with the pool-2 swap cost); costs from idle
 *     (USDC first, then HBAR); the rule stops.
 * Without a rule the whole horizon is accrued in one interval (identical result: nothing changes between slots).
 * Benchmark = benchmarkHoldings(pot, S0, R0) (SAUCE counted as HBAR at R0, held, unstaked); excess at the end prices.
 * Components (USD at end prices): fees + incentives + staking − costs + priceEffect = excessUsd (costs = entry + rule
 * costs paid, ≥ 0). The source clock must be ≥ t + H (else LookaheadError).
 */
import { MIN_SWAP_USD, swapFeeAndImpactUsd } from '../../engine/costs.ts';
import { amountsV2, liquidityForCapital } from '../../engine/clmm.ts';
import { LookaheadError } from '../../data/source.ts';
import type { BuildTarget, PolicySimRow, RuleAction, RuleFacts, RuleStep, StandingRule, TargetSpec } from '../../agentic/contract.ts';
import { POOL_FAMILY, type AssetAmounts, type EarnCostModel, type PortfolioMarket, type PortfolioState, type RealizedPortfolioMarket, type V2PoolKey, type V2Position } from '../contract.ts';
import { clmmBuyBaseExactOut, clmmSellBaseExactIn, DEFAULT_EARN_COSTS, profileArrays } from '../costs.ts';
import { addAssets, benchmarkHoldings, clonePortfolio, emptyAssets, navUsd, positionAmounts, valueUsd } from '../portfolio.ts';
import { accrueRealized, type V2SwapState } from '../valuation.ts';
import { realizableBand } from './targets.ts';

export const SLOT_SEC = 300;

export interface RealizeSource {
  /** The source clock (when known): data up to now() may be read. */
  now?(): number;
  realizedBetweenSync(t0: number, t1: number): RealizedPortfolioMarket;
  pricesAtSync(t: number): { S: number; R: number };
  portfolioMarketSync?(t: number): PortfolioMarket;
}

export interface RealizeDeps {
  ruleStep: RuleStep;
  buildTarget: BuildTarget;
}

export interface RealizeInput {
  pot: PortfolioState;
  decision: { decision: 'HOLD' | 'PROPOSE'; target: TargetSpec | null };
  rule: StandingRule | null;
  t: number;
  horizonDays: 1 | 7;
  source: RealizeSource;
  deps: RealizeDeps;
  /** Market at t (buildTarget + re-centre/exit swap costs); default source.portfolioMarketSync(t). */
  market?: PortfolioMarket;
  costs?: EarnCostModel;
}

export interface RealizedPolicy {
  t: number;
  horizonDays: number;
  navStartUsd: number;
  navEndUsd: number;
  benchEndUsd: number;
  excessUsd: number;
  excessPctNav: number;
  components: { fees: number; incentives: number; staking: number; costs: number; priceEffect: number };
  entryCostUsd: number;
  recentres: number;
  exits: number;
  exitReason: string | null;
  /** Rule fire / exit times. */
  events: Array<{ t: number; kind: 'recentre' | 'exit'; reason?: string; costUsd: number }>;
  endState: PortfolioState;
  warnings: string[];
}

// ───────────────────────────── leg operations ─────────────────────────────

function findV2(state: PortfolioState, pool: V2PoolKey): V2Position | undefined {
  const p = state.positions.find((x) => x.pool === pool && x.kind === 'V2' && x.L > 0);
  return p && p.kind === 'V2' ? p : undefined;
}

function payFromIdle(state: PortfolioState, usd: number, S: number): void {
  if (usd <= 0) return;
  if (state.idle.USDC >= usd) state.idle.USDC -= usd;
  else {
    const need = (usd - state.idle.USDC) / S;
    state.idle.USDC = 0;
    state.idle.HBAR = Math.max(0, state.idle.HBAR - need);
  }
  state.costsUsd += usd;
}

interface LegCostCtx {
  costs: EarnCostModel;
  market: PortfolioMarket;
}

/** In-pair swap cost (fee + impact, USD at mid) for `dBase` base tokens (> 0 buy, < 0 sell) at price P in a pool pair. */
function inPairSwapCostUsd(pool: V2PoolKey, dBase: number, P: number, S: number, ctx: LegCostCtx): number {
  if (pool === 'v2:9') {
    const usd = Math.abs(dBase) * S;
    if (usd <= MIN_SWAP_USD) return 0;
    return ctx.costs.base.hbar.swap * S + swapFeeAndImpactUsd(usd, ctx.costs.base);
  }
  const usd = Math.abs(dBase) * P * S;
  if (usd <= MIN_SWAP_USD) return 0;
  const pa = profileArrays(ctx.market.p2.liquidityProfile);
  const sw = dBase > 0 ? clmmBuyBaseExactOut(pa, P, dBase, ctx.costs.p2SwapFeeRate, ctx.market.p2.lScale) : clmmSellBaseExactIn(pa, P, -dBase, ctx.costs.p2SwapFeeRate, ctx.market.p2.lScale);
  const impact = sw.ok ? sw.costQuote * S : usd * 0.05; // profile cannot fill: 5% penalty
  return ctx.costs.base.hbar.swap * S + impact + (dBase < 0 ? ctx.costs.base.hbar.approve * S : 0);
}

/** Re-centre a V2 leg at the current price P (pool units) with the exited value minus the costs. Returns the cost. */
export function recentreLeg(state: PortfolioState, pool: V2PoolKey, widthPct: number, prices: { S: number; R: number }, ctx: LegCostCtx): number {
  const leg = findV2(state, pool);
  if (!leg) return 0;
  const { S, R } = prices;
  const P = POOL_FAMILY[pool] === 'HU' ? S : R;
  const band = realizableBand(pool, P, widthPct);
  if (typeof band === 'string') return 0;
  const quoteUsd = pool === 'v2:9' ? 1 : S;
  const oldAmt = amountsV2({ Sa: leg.Pa, Sb: leg.Pb, L: leg.L }, P);
  const valueQuote = oldAmt.x * P + oldAmt.y;
  const g = ctx.costs.base.hbar;
  let gasHbar = g.v2Exit + g.v2Mint + g.v2MintFee;
  const probe = liquidityForCapital(P, band.Pa, band.Pb, valueQuote);
  const nonHbarIsQuote = pool === 'v2:9'; // pool 9: approval when the position holds USDC (quote); pool 2: when it holds SAUCE (base)
  if ((nonHbarIsQuote ? probe.y : probe.x) > 0) gasHbar += g.approve;
  const swapCost = inPairSwapCostUsd(pool, probe.x - oldAmt.x, P, S, ctx);
  const costUsd = gasHbar * S + swapCost;
  const capQuote = Math.max(0, valueQuote - costUsd / quoteUsd);
  const L = liquidityForCapital(P, band.Pa, band.Pb, capQuote).L;
  state.positions = state.positions.map((p) => (p === leg ? { pool, kind: 'V2', Pa: band.Pa, Pb: band.Pb, L } : p));
  state.costsUsd += costUsd;
  return costUsd;
}

/** Exit a V2 leg: tokens idle (pool-2 SAUCE → HBAR), costs from idle. Returns the cost. */
export function exitLeg(state: PortfolioState, pool: V2PoolKey, prices: { S: number; R: number }, ctx: LegCostCtx): number {
  const leg = findV2(state, pool);
  if (!leg) return 0;
  const { S, R } = prices;
  const amt = positionAmounts(leg, S, R);
  state.positions = state.positions.filter((p) => p !== leg);
  state.idle = addAssets(state.idle, amt);
  let costUsd = ctx.costs.base.hbar.v2Exit * S;
  if (pool === 'v2:2' && amt.SAUCE * R * S > MIN_SWAP_USD) {
    costUsd += inPairSwapCostUsd('v2:2', -amt.SAUCE, R, S, ctx);
    state.idle.HBAR += amt.SAUCE * R;
    state.idle.SAUCE -= amt.SAUCE;
  }
  payFromIdle(state, costUsd, S);
  return costUsd;
}

// ───────────────────────────── realizePolicy ─────────────────────────────

function assertClock(source: RealizeSource, tEnd: number, what: string): void {
  if (source.now && source.now() < tEnd - 1e-9) throw new LookaheadError(what, tEnd, source.now());
}

function legBenchmark(leg: V2Position, S: number, R: number): AssetAmounts {
  const a = positionAmounts(leg, S, R);
  return { USDC: a.USDC, HBAR: a.HBAR + a.SAUCE * R, SAUCE: 0 };
}

export function realizePolicy(input: RealizeInput): RealizedPolicy {
  const { pot, decision, rule, t, horizonDays, source, deps } = input;
  const H = horizonDays * 86_400;
  const tEnd = t + H;
  assertClock(source, tEnd, 'realizePolicy');
  const costs = input.costs ?? DEFAULT_EARN_COSTS;
  const p0 = source.pricesAtSync(t);
  const S0 = p0.S;
  const R0 = p0.R;
  const nav0 = navUsd(pot, S0, R0);
  const bench = benchmarkHoldings(pot, S0, R0);
  const needMarket = decision.decision === 'PROPOSE' || rule !== null;
  const market = needMarket ? (input.market ?? source.portfolioMarketSync?.(t)) : input.market;
  if (needMarket && !market) throw new Error('realizePolicy: a market at t is required (input.market or source.portfolioMarketSync)');
  const warnings: string[] = [];

  let state: PortfolioState;
  let entryCostUsd = 0;
  if (decision.decision === 'PROPOSE') {
    if (!decision.target) throw new Error('realizePolicy: PROPOSE without a target');
    const b = deps.buildTarget(pot, decision.target, market as PortfolioMarket, { hbarUsd: (market as PortfolioMarket).base.S });
    if (!b.ok) throw new Error(`realizePolicy: target not buildable at t (${b.code}: ${b.reason})`);
    state = clonePortfolio(b.state);
    entryCostUsd = b.costUsd;
  } else {
    state = clonePortfolio(pot);
  }
  const costs0 = state.costsUsd - entryCostUsd;
  const ctx: LegCostCtx | undefined = market ? { costs, market } : undefined;

  const earnedFees = { v: emptyAssets() };
  const earnedInc = { v: emptyAssets() };
  let stakingHbar = 0;
  let carried: Partial<Record<V2PoolKey, V2SwapState>> = {};
  let last: RealizedPortfolioMarket | undefined;
  const events: RealizedPolicy['events'] = [];
  let recentres = 0;
  let exits = 0;
  let exitReason: string | null = null;

  const accrue = (t0: number, t1: number) => {
    const rm = source.realizedBetweenSync(t0, t1);
    const acc = accrueRealized(state, rm, { v2StateAtT0: carried });
    state = acc.pot;
    earnedFees.v = addAssets(earnedFees.v, acc.earned.fees);
    earnedInc.v = addAssets(earnedInc.v, acc.earned.incentives);
    stakingHbar += acc.earned.stakingHbar;
    carried = { ...carried, ...acc.lastV2State };
    for (const w of acc.warnings) if (!warnings.includes(w)) warnings.push(w);
    last = rm;
    return { rm, acc };
  };

  const leg0 = rule ? findV2(state, rule.pool) : undefined;
  if (!rule || !leg0) {
    accrue(t, tEnd);
  } else {
    const legBench = legBenchmark(leg0, S0, R0);
    let legEarned = emptyAssets();
    let active = true;
    let outSince: number | null = null;
    const fires: number[] = [];
    const expiresTs = t + rule.expiresInH * 3600;
    const nSlots = Math.round(H / SLOT_SEC);
    for (let k = 0; k < nSlots; k++) {
      const t0 = t + k * SLOT_SEC;
      const t1 = t0 + SLOT_SEC;
      const { rm, acc } = accrue(t0, t1);
      if (!active) continue;
      const bp = acc.byPool[rule.pool];
      if (bp) legEarned = addAssets(addAssets(legEarned, bp.fees), bp.incentives);
      if ((t1 - t) % rule.checkSec !== 0) continue;
      const leg = findV2(state, rule.pool);
      if (!leg) {
        active = false;
        continue;
      }
      const S = rm.S_end;
      const R = rm.R_end;
      const P = POOL_FAMILY[rule.pool] === 'HU' ? S : R;
      const inRange = P >= leg.Pa && P <= leg.Pb;
      const beyondPct = P < leg.Pa ? ((leg.Pa - P) / P) * 100 : P > leg.Pb ? ((P - leg.Pb) / P) * 100 : 0;
      if (inRange) outSince = null;
      else if (outSince === null) outSince = t1;
      while (fires.length > 0 && (fires[0] as number) <= t1 - 86_400) fires.shift();
      const hasInc = (rm.incentives[rule.pool] ?? []).some((s) => s.startTs < t1 && s.endTs > t0 && s.ratePerSec > 0);
      const incentiveUsdPerDay = hasInc ? valueUsd(bp?.incentives ?? emptyAssets(), S, R) * (86_400 / SLOT_SEC) : null;
      const legValue = valueUsd(positionAmounts(leg, S, R), S, R) + valueUsd(legEarned, S, R);
      const runningExcessPctNav = nav0 > 0 ? ((legValue - valueUsd(legBench, S, R)) / nav0) * 100 : null;
      const facts: RuleFacts = { t: t1, outOfRangeSec: outSince === null ? 0 : t1 - outSince, beyondPct: inRange ? 0 : beyondPct, incentiveUsdPerDay, runningExcessPctNav, fires24h: fires.length, expired: t1 >= expiresTs };
      const action: RuleAction = deps.ruleStep(rule, facts);
      if (action.kind === 'recentre') {
        const c = recentreLeg(state, rule.pool, rule.widthPct, { S, R }, ctx as LegCostCtx);
        fires.push(t1);
        outSince = null;
        recentres++;
        events.push({ t: t1, kind: 'recentre', costUsd: c });
      } else if (action.kind === 'exit') {
        const c = exitLeg(state, rule.pool, { S, R }, ctx as LegCostCtx);
        exits++;
        exitReason = action.reason;
        events.push({ t: t1, kind: 'exit', reason: action.reason, costUsd: c });
        active = false;
      }
    }
  }

  const rmEnd = last as RealizedPortfolioMarket;
  const S1 = rmEnd.S_end;
  const R1 = rmEnd.R_end;
  const navEnd = navUsd(state, S1, R1);
  const benchEnd = valueUsd(bench, S1, R1);
  const excessUsd = navEnd - benchEnd;
  const fees = valueUsd(earnedFees.v, S1, R1);
  const incentives = valueUsd(earnedInc.v, S1, R1);
  const staking = stakingHbar * S1;
  const costsPaid = state.costsUsd - costs0;
  return {
    t,
    horizonDays,
    navStartUsd: nav0,
    navEndUsd: navEnd,
    benchEndUsd: benchEnd,
    excessUsd,
    excessPctNav: nav0 > 0 ? (excessUsd / nav0) * 100 : 0,
    components: { fees, incentives, staking, costs: costsPaid, priceEffect: excessUsd - fees - incentives - staking + costsPaid },
    entryCostUsd,
    recentres,
    exits,
    exitReason,
    events,
    endState: state,
    warnings,
  };
}

// ───────────────────────────── gradeSession ─────────────────────────────

export interface GradeInput {
  t: number;
  pot: PortfolioState;
  agent: { decision: RealizeInput['decision']; rule: StandingRule | null; forecast?: Pick<PolicySimRow, 'excessUsd' | 'day1Usd'> };
  engine: { decision: RealizeInput['decision']; rule: StandingRule | null };
  source: RealizeSource;
  deps: RealizeDeps;
  market?: PortfolioMarket;
  costs?: EarnCostModel;
}

export interface HorizonGrade {
  agentRel: number; // realized excess USD
  engineRel: number;
  holdRel: number;
  agentPctNav: number;
  deviationValue: number; // agent − engine
  regret: number; // best(agent, engine, hold) − agent
  forecastPct: number | null;
}

export interface SessionGrade {
  t: number;
  day1: HorizonGrade;
  /** Null when the source clock has not reached t + 7 d. */
  day7: HorizonGrade | null;
  agent: { day1: RealizedPolicy; day7: RealizedPolicy | null };
}

/** Percentile (0..100) of a realized value within simulated quantiles: linear through (p05,5), (p50,50), (p95,95), clamped. */
export function percentileInQuantiles(v: number, q: { p05: number; p50: number; p95: number }): number | null {
  const pts: Array<[number, number]> = [
    [q.p05, 5],
    [q.p50, 50],
    [q.p95, 95],
  ];
  if (!pts.every(([x]) => Number.isFinite(x)) || !(q.p05 <= q.p50 && q.p50 <= q.p95)) return null;
  const seg = v <= q.p50 ? 0 : 1;
  const [x0, y0] = pts[seg] as [number, number];
  const [x1, y1] = pts[seg + 1] as [number, number];
  const y = x1 > x0 ? y0 + ((v - x0) * (y1 - y0)) / (x1 - x0) : v < x0 ? 0 : v > x0 ? 100 : y0;
  return Math.min(100, Math.max(0, y));
}

export function gradeSession(input: GradeInput): SessionGrade {
  const { t, pot, source, deps } = input;
  const base = { pot, t, source, deps, ...(input.market ? { market: input.market } : {}), ...(input.costs ? { costs: input.costs } : {}) };
  const hold = { decision: 'HOLD' as const, target: null };
  const run = (h: 1 | 7) => {
    const agent = realizePolicy({ ...base, horizonDays: h, decision: input.agent.decision, rule: input.agent.rule });
    const engine = realizePolicy({ ...base, horizonDays: h, decision: input.engine.decision, rule: input.engine.rule });
    const holdR = realizePolicy({ ...base, horizonDays: h, decision: hold, rule: null });
    const best = Math.max(agent.excessUsd, engine.excessUsd, holdR.excessUsd);
    const fq = input.agent.forecast ? (h === 1 ? input.agent.forecast.day1Usd : input.agent.forecast.excessUsd) : undefined;
    const g: HorizonGrade = {
      agentRel: agent.excessUsd,
      engineRel: engine.excessUsd,
      holdRel: holdR.excessUsd,
      agentPctNav: agent.excessPctNav,
      deviationValue: agent.excessUsd - engine.excessUsd,
      regret: best - agent.excessUsd,
      forecastPct: fq ? percentileInQuantiles(agent.excessUsd, fq) : null,
    };
    return { g, agent };
  };
  const d1 = run(1);
  const has7 = !source.now || source.now() >= t + 7 * 86_400 - 1e-9;
  const d7 = has7 ? run(7) : null;
  return { t, day1: d1.g, day7: d7 ? d7.g : null, agent: { day1: d1.agent, day7: d7 ? d7.agent : null } };
}
