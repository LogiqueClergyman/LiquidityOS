/**
 * EARNING MODE candidates and target states (research/12 §5).
 *
 * SH family (pool 2 + V1 156): SH_HOLD, SH_EXIT (only when the pot holds SAUCE or an SH position),
 * P2_W{w}_F{f} (pool-2 V2 band R0·(1 ± w) worth f · NAV), V156_F{f} (V1 156 full range worth f · NAV,
 * staked in the farm when the farm pays). Building an SH target: exit SH positions that do not match, pool all
 * SAUCE (idle + exited + accrued) with the HBAR needed, swap HBAR↔SAUCE on pool 2 to the position's token split
 * (value-preserving at R0; fee + exact impact are costs), mint / add (+ farm stake); leftover SAUCE → HBAR.
 * The SH move is HBAR-funded: its net HBAR flow (released − consumed − SH costs) is `hbarDelta`.
 *
 * HU family: the base engine's candidates on huBookOf(pot) — the list is built ONCE on the unchanged HU book
 * (src/engine/candidates.ts buildCandidates) and each target is the base targetStateFor on the HU book whose
 * idle HBAR is shifted by the SH choice's hbarDelta (HU deploy candidates fund a shortfall with the base
 * rebalancing swap on pool 9; HOLD / RESERVE with a negative idle balance are infeasible). HU targets are
 * cached by (HU id, hbarDelta, staking switch). Earning-mode extras on the HU side: the v1:160 farm (a new
 * or changed V1 160 position is staked when the farm pays: withdraw / deposit gas + LP approval) and the
 * one-time native-staking setup, paid like the base costs (idle USDC first, then idle HBAR).
 *
 * Combination: every SH × HU pair, id `${hu.id}+${sh.id}`; 'HOLD+SH_HOLD' is the unchanged pot (mandate exempt).
 * Feasibility: both sides feasible, no new deployment into an excluded pool, and the mandate rule (§3) on the
 * target's holdings at decision prices: each metric compliant, or already violated and strictly improved.
 */
import { buildCandidates, COST_MARGIN, MIN_DEPLOY_USD, targetStateFor } from '../engine/candidates.ts';
import { amountsV1, amountsV2, liquidityForCapital, liquidityV1ForCapital, navUsd as bookNavUsd } from '../engine/clmm.ts';
import type { BookState, Candidate } from '../engine/contract.ts';
import { sameV2, swapFeeAndImpactUsd } from '../engine/costs.ts';
import type { EarnAdjustments, EarnCandidate, EarnCostModel, EarnParams, Mandate, MandateCheck, PoolKey, PoolPosition, PortfolioMarket, PortfolioState, ShCandidate, V1Position, V2Position } from './contract.ts';
import { type CostItem, type ProfileArrays, type ShSide, shSauceAt, shTransitionCost } from './costs.ts';
import { clonePortfolio, holdingsOf, huBookOf, mandateCheck, mandateCheckAmounts, navUsd, positionAmounts, valueUsd } from './portfolio.ts';
import type { SimPart } from './simulate.ts';

export const HOLD_ID = 'HOLD+SH_HOLD';

function pctId(f: number): string {
  return String(Math.round(f * 100));
}
function widthId(w: number): string {
  return String(Number((w * 100).toFixed(4)));
}
function fmt(n: number, dp = 2): string {
  return n.toFixed(dp);
}
const REL_TOL = 1e-9;
function approxEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= REL_TOL * Math.max(Math.abs(a), Math.abs(b));
}

function findV2(pot: PortfolioState, pool: 'v2:9' | 'v2:2'): V2Position | undefined {
  const p = pot.positions.find((x) => x.pool === pool && x.kind === 'V2' && x.L > 0);
  return p && p.kind === 'V2' ? p : undefined;
}
function findV1(pot: PortfolioState, pool: 'v1:160' | 'v1:156'): V1Position | undefined {
  const p = pot.positions.find((x) => x.pool === pool && x.kind === 'V1' && x.L > 0);
  return p && p.kind === 'V1' ? p : undefined;
}

function hasSh(pot: PortfolioState): boolean {
  return pot.idle.SAUCE > 0 || pot.accrued.SAUCE > 0 || findV2(pot, 'v2:2') !== undefined || findV1(pot, 'v1:156') !== undefined;
}

function farmPays(streams: PortfolioMarket['v156']['incentives']): boolean {
  return streams.some((s) => Number.isFinite(s.ratePerSec) && s.ratePerSec > 0);
}

function shPositionsUsd(pot: PortfolioState, S: number, R: number): number {
  let v = 0;
  for (const p of pot.positions) if (p.pool === 'v2:2' || p.pool === 'v1:156') v += valueUsd(positionAmounts(p, S, R), S, R);
  return v;
}

function validateEarnParams(params: EarnParams): void {
  for (const w of params.p2Widths) if (!(w > 0 && w < 1)) throw new Error(`p2Width must be in (0,1), got ${w}`);
  for (const f of params.shDeployFractions) if (!(f > 0 && f <= 1)) throw new Error(`shDeployFraction must be in (0,1], got ${f}`);
  if (!(params.incentiveHaircut >= 0 && params.incentiveHaircut <= 0.9)) throw new Error(`incentiveHaircut must be in [0, 0.9], got ${params.incentiveHaircut}`);
}

/** SH-family candidate list: SH_HOLD, SH_EXIT (when the pot holds SAUCE / SH positions), P2_W{w}_F{f}, V156_F{f}. */
export function buildShCandidates(pot: PortfolioState, params: EarnParams, S: number, R: number): ShCandidate[] {
  validateEarnParams(params);
  const nav = navUsd(pot, S, R);
  const shUsd = shPositionsUsd(pot, S, R);
  const sauce = pot.idle.SAUCE + pot.accrued.SAUCE;
  const keepDesc = `Keep the SAUCE family: SH positions $${fmt(shUsd)}, SAUCE tokens ${fmt(sauce, 4)} ($${fmt(sauce * R * S)})`;
  const out: ShCandidate[] = [{ id: 'SH_HOLD', kind: 'SH_HOLD', deployFraction: nav > 0 ? shUsd / nav : 0, description: keepDesc }];
  if (hasSh(pot)) out.push({ id: 'SH_EXIT', kind: 'SH_EXIT', deployFraction: 0, description: 'Exit all SAUCE/HBAR positions and convert ALL SAUCE (idle, exited, accrued) to HBAR on pool 2' });
  for (const w of params.p2Widths) {
    for (const f of params.shDeployFractions) {
      out.push({ id: `P2_W${widthId(w)}_F${pctId(f)}`, kind: 'P2_RANGE', widthPct: w, deployFraction: f, description: `Pool-2 SAUCE/HBAR V2 ±${widthId(w)}% band around R with ${pctId(f)}% of NAV` });
    }
  }
  if (params.includeV156) {
    for (const f of params.shDeployFractions) {
      out.push({ id: `V156_F${pctId(f)}`, kind: 'V156_FULL', deployFraction: f, description: `V1 156 SAUCE/HBAR full range (+ farm stake) with ${pctId(f)}% of NAV` });
    }
  }
  return out;
}

export interface ShPlan {
  sh: ShCandidate;
  feasible: boolean;
  reason?: string;
  v2?: V2Position;
  v1?: V1Position;
  idleSauce: number;
  accruedSauce: number;
  /** HBAR released (+) / consumed (−) by the SH move at R0, net of the SH costs (paid in HBAR). */
  hbarDelta: number;
  costUsd: number;
  costItems: CostItem[];
  swapUsd: number;
  /** USD value of the SH positions after the move (at S0, R0). */
  positionUsd: number;
}

export interface EarnBuildContext {
  costs: EarnCostModel;
  hbarUsd: number;
  adjustments: EarnAdjustments;
  p2Profile: ProfileArrays;
}

function hbarInPositions(side: ShSide, R: number): number {
  let h = 0;
  if (side.v2 && side.v2.L > 0) h += amountsV2({ Sa: side.v2.Pa, Sb: side.v2.Pb, L: side.v2.L }, R).y;
  if (side.v1 && side.v1.L > 0) h += amountsV1({ L: side.v1.L }, R).y;
  return h;
}

/** Target of one SH choice (before the HU side): positions, SAUCE left, HBAR flow and SH costs. */
export function shPlanFor(sh: ShCandidate, pot: PortfolioState, market: PortfolioMarket, ctx: EarnBuildContext): ShPlan {
  const S0 = market.base.S;
  const R0 = market.R;
  const curV2 = findV2(pot, 'v2:2');
  const curV1 = findV1(pot, 'v1:156');
  const from: ShSide = { sauce: pot.idle.SAUCE + pot.accrued.SAUCE };
  if (curV2) from.v2 = curV2;
  if (curV1) from.v1 = curV1;
  const hold: ShPlan = { sh, feasible: true, idleSauce: pot.idle.SAUCE, accruedSauce: pot.accrued.SAUCE, hbarDelta: 0, costUsd: 0, costItems: [], swapUsd: 0, positionUsd: shPositionsUsd(pot, S0, R0) };
  if (curV2) hold.v2 = { ...curV2 };
  if (curV1) hold.v1 = { ...curV1 };
  if (sh.kind === 'SH_HOLD') return hold;
  const infeasible = (reason: string): ShPlan => ({ sh, feasible: false, reason, idleSauce: 0, accruedSauce: 0, hbarDelta: 0, costUsd: 0, costItems: [], swapUsd: 0, positionUsd: 0 });
  const excluded = new Set<PoolKey>(ctx.adjustments.excludePools ?? []);

  const nav = navUsd(pot, S0, R0);
  const to: ShSide = { sauce: 0 };
  let positionUsd = 0;
  if (sh.kind === 'P2_RANGE' || sh.kind === 'V156_FULL') {
    const pool: PoolKey = sh.kind === 'P2_RANGE' ? 'v2:2' : 'v1:156';
    if (excluded.has(pool)) return infeasible(`pool ${pool} excluded this cycle`);
    positionUsd = nav * sh.deployFraction;
    if (positionUsd < MIN_DEPLOY_USD) return infeasible(`position value $${fmt(positionUsd)} < $${MIN_DEPLOY_USD}`);
    const capHbar = positionUsd / S0; // value in quote (HBAR) units
    if (sh.kind === 'P2_RANGE') {
      const w = sh.widthPct;
      if (w === undefined || !(w > 0 && w < 1)) return infeasible(`invalid width ${String(w)}`);
      const Pa = R0 * (1 - w);
      const Pb = R0 * (1 + w);
      to.v2 = { pool: 'v2:2', kind: 'V2', Pa, Pb, L: liquidityForCapital(R0, Pa, Pb, capHbar).L };
    } else {
      let L = liquidityV1ForCapital(R0, capHbar).L;
      if (curV1 && approxEq(curV1.L, L)) L = curV1.L;
      to.v1 = { pool: 'v1:156', kind: 'V1', L, staked: farmPays(market.v156.incentives) };
    }
  } else if (sh.kind !== 'SH_EXIT') {
    return infeasible(`unsupported SH kind ${String(sh.kind)}`);
  }

  const cost = shTransitionCost(from, to, {
    costs: ctx.costs,
    hbarUsd: ctx.hbarUsd,
    S0,
    R0,
    p2Profile: ctx.p2Profile,
    p2LScale: market.p2.lScale,
    needsAssociation: !hasSh(pot),
  });
  if (!cost.ok) return infeasible(cost.reason ?? 'SH transition infeasible');
  const hbarDelta = hbarInPositions(from, R0) - hbarInPositions(to, R0) + (shSauceAt(from, R0) - shSauceAt(to, R0)) * R0 - cost.usd / S0;
  const plan: ShPlan = { sh, feasible: true, idleSauce: 0, accruedSauce: 0, hbarDelta, costUsd: cost.usd, costItems: cost.items, swapUsd: cost.swapUsd, positionUsd };
  if (to.v2) plan.v2 = to.v2;
  if (to.v1) plan.v1 = to.v1;
  return plan;
}

interface HuTarget {
  feasible: boolean;
  reason?: string;
  book: BookState;
  v1Staked: boolean;
  stakeIdleHbar: boolean;
  costUsd: number;
  costItems: CostItem[];
  deployedUsd: number;
  swapUsd: number;
  part: number; // index into huParts (−1 if infeasible)
}

export interface EarnTarget {
  feasible: boolean;
  reason?: string;
  /** Pot right after executing the candidate (costs deducted); the unchanged pot when infeasible. */
  state: PortfolioState;
  costUsd: number;
  costItems: CostItem[];
  deployedUsd: number;
  swapUsd: number;
  mandate: MandateCheck;
  /** Set when the target violates the mandate but is feasible because it moves toward compliance. */
  mandateNote?: string;
  huPart: number;
  shPart: number;
}

export interface EarnTargetSet {
  candidates: EarnCandidate[];
  targets: EarnTarget[]; // same order as candidates
  shPlans: ShPlan[];
  huCandidates: Candidate[];
  /** Distinct additive parts to simulate. */
  huParts: SimPart[];
  shParts: SimPart[];
  currentMandate: MandateCheck;
  /** Distinct HU targets computed (cache size). */
  huTargetsComputed: number;
}

/** Mandate deviation per metric: distance outside the USD band, excess over the SAUCE cap. */
function deviations(c: MandateCheck, m: Mandate): { usd: number; sauce: number } {
  return { usd: Math.max(0, Math.abs(c.usdShare - m.usdTarget) - m.usdBand), sauce: Math.max(0, c.sauceShare - m.sauceCap) };
}

const MANDATE_EPS = 1e-9;

/**
 * Mandate feasibility of a target (§3): every metric compliant, or a metric violated now that the target strictly
 * improves (while the other metric does not break). Returns the failing reasons.
 */
export function mandateFeasible(current: MandateCheck, target: MandateCheck, m: Mandate): { ok: boolean; reasons: string[]; towardCompliance: boolean } {
  const dc = deviations(current, m);
  const dt = deviations(target, m);
  const reasons: string[] = [];
  let toward = false;
  for (const k of ['usd', 'sauce'] as const) {
    if (dt[k] <= MANDATE_EPS) continue;
    if (dc[k] > MANDATE_EPS && dt[k] < dc[k] - MANDATE_EPS) {
      toward = true;
      continue;
    }
    const r = target.reasons.find((x) => (k === 'usd' ? x.startsWith('USD') : x.startsWith('SAUCE')));
    reasons.push(`mandate: ${r ?? k}${dc[k] > MANDATE_EPS ? ' (does not move toward compliance)' : ''}`);
  }
  return { ok: reasons.length === 0, reasons, towardCompliance: toward && reasons.length === 0 };
}

function huPositions(book: BookState, v1Staked: boolean): PoolPosition[] {
  const out: PoolPosition[] = [];
  if (book.v2 && book.v2.L > 0) out.push({ pool: 'v2:9', kind: 'V2', Pa: book.v2.Sa, Pb: book.v2.Sb, L: book.v2.L });
  if (book.v1 && book.v1.L > 0) out.push({ pool: 'v1:160', kind: 'V1', L: book.v1.L, staked: v1Staked });
  return out;
}

function shPositions(plan: ShPlan): PoolPosition[] {
  const out: PoolPosition[] = [];
  if (plan.v2 && plan.v2.L > 0) out.push({ ...plan.v2 });
  if (plan.v1 && plan.v1.L > 0) out.push({ ...plan.v1 });
  return out;
}

/** Pay `usd` from idle USDC first, then idle HBAR (the base engine's convention). */
function payIdle(book: BookState, usd: number, S: number): boolean {
  if (usd <= 0) return true;
  if (book.usdc >= usd) {
    book.usdc -= usd;
  } else {
    const need = (usd - book.usdc) / S;
    if (book.hbar < need * (1 - 1e-12)) return false;
    book.usdc = 0;
    book.hbar = Math.max(0, book.hbar - need);
  }
  book.costsUsd += usd;
  return true;
}

/** All portfolio candidates with their target pots, mandate checks and the distinct simulation parts. */
export function buildEarnTargets(pot: PortfolioState, market: PortfolioMarket, params: EarnParams, ctx: EarnBuildContext): EarnTargetSet {
  const S0 = market.base.S;
  const R0 = market.R;
  const m = params.mandate;
  const nav = navUsd(pot, S0, R0);
  const currentMandate = mandateCheck(pot, S0, R0, m);
  const excluded = new Set<PoolKey>(ctx.adjustments.excludePools ?? []);
  const shCands = buildShCandidates(pot, params, S0, R0);
  const huBook0 = huBookOf(pot);
  const huCands = buildCandidates(huBook0, S0, params.base);
  const shPlans = shCands.map((sh) => shPlanFor(sh, pot, market, ctx));

  const curV2_9 = findV2(pot, 'v2:9');
  const curV1_160 = findV1(pot, 'v1:160');
  const curL160 = curV1_160?.L ?? 0;
  const farm160 = farmPays(market.v160.incentives);
  const huParts: SimPart[] = [];
  const shParts: SimPart[] = [];
  const huCache = new Map<string, HuTarget>();
  const nav0Tol = 1e-9 * Math.max(1, nav);

  /** One attempt: base target + funding swap (HOLD / RESERVE) + exclusions + earning extras. */
  type Attempt = { ok: true; r: Omit<HuTarget, 'part'>; parts: SimPart } | { ok: false; reason: string; costUsd: number; items: CostItem[]; extrasShort?: number };
  const attempt = (hu: Candidate, book: BookState, stake: boolean, payStakeSetup: boolean): Attempt => {
    const t = targetStateFor(hu, book, S0, params.base, ctx.costs.base, ctx.hbarUsd);
    if (!t.feasible) return { ok: false, reason: t.reason ?? 'HU target infeasible', costUsd: t.costUsd, items: t.costItems };
    const st = t.state;
    const extras: CostItem[] = [];
    let swapUsd = t.swapUsd;
    // HOLD / RESERVE keep their HU allocation: an SH target that needs more HBAR than is idle is funded by the base
    // rebalancing swap (USDC→HBAR on pool 9: gas + fee + linear impact), paid from idle USDC.
    if (st.hbar < 0) {
      const need = -st.hbar;
      const usd = need * S0;
      const cost = ctx.costs.base.hbar.swap * ctx.hbarUsd + swapFeeAndImpactUsd(usd, ctx.costs.base);
      extras.push({ label: `pool-9 swap funding the SAUCE-family HBAR ($${fmt(usd)} USDC→HBAR)`, hbar: ctx.costs.base.hbar.swap, usd: cost });
      if (st.usdc < usd + cost - nav0Tol) {
        return { ok: false, reason: `the SAUCE-family move needs ${fmt(need, 4)} HBAR more than ${hu.id} leaves idle and idle USDC $${fmt(st.usdc)} cannot fund it`, costUsd: t.costUsd + cost, items: [...t.costItems, ...extras] };
      }
      st.usdc = Math.max(0, st.usdc - usd - cost);
      st.hbar = 0;
      st.costsUsd += cost;
      swapUsd += usd;
    }
    if (st.usdc < -nav0Tol) return { ok: false, reason: `${hu.id} leaves negative idle USDC`, costUsd: t.costUsd, items: t.costItems };
    st.usdc = Math.max(0, st.usdc);
    if (excluded.has('v2:9') && st.v2 && st.v2.L > 0 && !sameV2(curV2_9 ? { Sa: curV2_9.Pa, Sb: curV2_9.Pb, L: curV2_9.L } : undefined, st.v2)) {
      return { ok: false, reason: 'pool v2:9 excluded this cycle', costUsd: t.costUsd, items: t.costItems };
    }
    const newL160 = st.v1 && st.v1.L > 0 ? st.v1.L : 0;
    if (excluded.has('v1:160') && newL160 > curL160 && !approxEq(newL160, curL160)) return { ok: false, reason: 'pool v1:160 excluded this cycle', costUsd: t.costUsd, items: t.costItems };
    const extraItems: CostItem[] = [];
    const gas = (label: string, hbar: number) => extraItems.push({ label, hbar, usd: hbar * ctx.hbarUsd });
    let v1Staked = curV1_160?.staked === true && newL160 > 0;
    if (!approxEq(curL160, newL160)) {
      if (curV1_160?.staked === true) gas('V1 160 farm withdraw (assumed gas)', ctx.costs.hbar.farmWithdraw);
      v1Staked = newL160 > 0 && farm160;
      if (v1Staked) {
        gas('V1 160 farm deposit (assumed gas)', ctx.costs.hbar.farmDeposit);
        gas('LP-token approval (farm deposit)', ctx.costs.base.hbar.approve);
      }
    }
    if (payStakeSetup) gas('native staking setup (one-time)', ctx.costs.hbar.stakeSetup);
    const extraUsd = extraItems.reduce((a, it) => a + it.usd, 0);
    extras.push(...extraItems);
    const extrasTotal = extras.reduce((a, it) => a + it.usd, 0);
    if (!payIdle(st, extraUsd, S0)) {
      return { ok: false, reason: `idle cannot pay earning-mode extras $${fmt(extraUsd)}`, costUsd: t.costUsd + extrasTotal, items: [...t.costItems, ...extras], extrasShort: extraUsd };
    }
    return {
      ok: true,
      r: { feasible: true, book: st, v1Staked, stakeIdleHbar: stake, costUsd: t.costUsd + extrasTotal, costItems: [...t.costItems, ...extras], deployedUsd: t.deployedUsd, swapUsd },
      parts: { tokens: { USDC: st.usdc + st.feesUsdc, HBAR: st.hbar + st.feesHbar, SAUCE: 0 }, stakedHbar: stake ? st.hbar : 0, positions: huPositions(st, v1Staked) },
    };
  };

  const huTarget = (hu: Candidate, hbarDelta: number, isHoldCombo: boolean): HuTarget => {
    const stake = isHoldCombo ? pot.stakeIdleHbar : params.stakeIdleHbar;
    const payStakeSetup = !isHoldCombo && stake && !pot.stakeIdleHbar;
    const key = `${hu.id}|${hbarDelta}|${isHoldCombo ? 'H' : 'N'}`;
    const hit = huCache.get(key);
    if (hit) return hit;
    const book: BookState = { ...huBookOf(pot) };
    book.hbar += hbarDelta;
    let a = attempt(hu, book, stake, payStakeSetup);
    if (!a.ok && a.extrasShort !== undefined && (hu.kind === 'V1_FULL' || hu.kind === 'V2_RANGE' || hu.kind === 'V2_RANGE_ORDER')) {
      // The base sizing leaves only its own costs idle: shrink the deployed capital so the extras fit too.
      // Leave (base costs + extras) × COST_MARGIN idle, so the base sizing does not re-expand the deployment.
      const navBook = bookNavUsd(book, S0);
      const deployable = Math.max(0, navBook - params.base.reserveFloorUsd);
      if (deployable > 0) {
        const f = Math.min(hu.deployFraction, (navBook - a.costUsd * COST_MARGIN) / deployable);
        if (f > 0) a = attempt({ ...hu, deployFraction: f }, book, stake, payStakeSetup);
      }
    }
    let r: HuTarget;
    if (a.ok) {
      r = { ...a.r, part: huParts.length };
      huParts.push(a.parts);
    } else {
      r = { feasible: false, reason: a.reason, book, v1Staked: false, stakeIdleHbar: stake, costUsd: a.costUsd, costItems: a.items, deployedUsd: 0, swapUsd: 0, part: -1 };
    }
    huCache.set(key, r);
    return r;
  };

  const shPartOf = shPlans.map((plan) => {
    if (!plan.feasible) return -1;
    shParts.push({ tokens: { USDC: 0, HBAR: 0, SAUCE: plan.idleSauce + plan.accruedSauce }, stakedHbar: 0, positions: shPositions(plan) });
    return shParts.length - 1;
  });

  const candidates: EarnCandidate[] = [];
  const targets: EarnTarget[] = [];
  shPlans.forEach((plan, si) => {
    const sh = plan.sh;
    for (const hu of huCands) {
      const id = `${hu.id}+${sh.id}`;
      const isHold = hu.kind === 'HOLD' && sh.kind === 'SH_HOLD';
      const desc = `${hu.description}; ${sh.description}`;
      const unchanged: EarnTarget = { feasible: false, state: clonePortfolio(pot), costUsd: 0, costItems: [], deployedUsd: 0, swapUsd: 0, mandate: currentMandate, huPart: -1, shPart: -1 };
      if (!plan.feasible) {
        candidates.push({ id, kind: 'PORTFOLIO', hu, sh, deployFraction: sh.deployFraction, description: desc });
        targets.push({ ...unchanged, reason: `SH: ${plan.reason ?? 'infeasible'}` });
        continue;
      }
      const ht = huTarget(hu, plan.hbarDelta, isHold);
      const costItems = [...ht.costItems, ...plan.costItems];
      const costUsd = ht.costUsd + plan.costUsd;
      if (!ht.feasible) {
        candidates.push({ id, kind: 'PORTFOLIO', hu, sh, deployFraction: sh.deployFraction, description: desc });
        targets.push({ ...unchanged, reason: `HU: ${ht.reason ?? 'infeasible'}`, costUsd, costItems });
        continue;
      }
      const b = ht.book;
      const state: PortfolioState = isHold
        ? clonePortfolio(pot)
        : {
            ts: pot.ts,
            idle: { USDC: b.usdc, HBAR: b.hbar, SAUCE: plan.idleSauce },
            positions: [...huPositions(b, ht.v1Staked), ...shPositions(plan)],
            accrued: { USDC: b.feesUsdc, HBAR: b.feesHbar, SAUCE: plan.accruedSauce },
            costsUsd: b.costsUsd + plan.costUsd,
            stakeIdleHbar: ht.stakeIdleHbar,
          };
      const h = holdingsOf(state, S0, R0);
      const mandate = mandateCheckAmounts(h, S0, R0, m);
      let posUsd = 0;
      for (const p of state.positions) posUsd += valueUsd(positionAmounts(p, S0, R0), S0, R0);
      candidates.push({ id, kind: 'PORTFOLIO', hu, sh, deployFraction: nav > 0 ? posUsd / nav : 0, description: desc });
      const tgt: EarnTarget = {
        feasible: true,
        state,
        costUsd,
        costItems,
        deployedUsd: ht.deployedUsd + plan.positionUsd,
        swapUsd: ht.swapUsd + plan.swapUsd,
        mandate,
        huPart: ht.part,
        shPart: shPartOf[si] as number,
      };
      if (!isHold) {
        const mf = mandateFeasible(currentMandate, mandate, m);
        if (!mf.ok) {
          tgt.feasible = false;
          tgt.reason = mf.reasons.join('; ');
        } else if (mf.towardCompliance) {
          tgt.mandateNote = `mandate: moves toward compliance (${mandate.reasons.join('; ')})`;
        }
      }
      targets.push(tgt);
    }
  });
  return { candidates, targets, shPlans, huCandidates: huCands, huParts, shParts, currentMandate, huTargetsComputed: huCache.size };
}
