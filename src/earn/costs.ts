/**
 * EARNING MODE transition costs (research/12 §5 "Costs").
 *   HU family (v2:9, v1:160): the base CostModel via src/engine/costs.ts `transitionCost` (unchanged).
 *   SH family (v2:2, v1:156): measured V2/V1 gas of the base model reused for pool 2 / V1 156, plus
 *     - pool-2 swaps (HBAR↔SAUCE): fee `p2SwapFeeRate` (0.30%) + price impact from EXACT constant-L segment
 *       CLMM swap maths over the pool-2 active-liquidity step profile (uncrowded: the decision step's
 *       crowding multiplier must not make swaps cheaper);
 *     - one-time SAUCE association (proxy: the pot currently holds no SAUCE in any form);
 *     - MasterChef farm deposit / withdraw gas (ASSUMED 0.5 HBAR each until measured on testnet);
 *     - one-time native staking setup (AccountUpdate, 0.01 HBAR).
 * Gas is valued at `hbarUsd`; swap fee + impact (paid in HBAR/SAUCE tokens) at the market price S0.
 */
import { amountsV1, amountsV2 } from '../engine/clmm.ts';
import type { MarketInputs } from '../engine/contract.ts';
import { type CostItem, DEFAULT_COSTS, MIN_SWAP_USD } from '../engine/costs.ts';
import type { EarnCostModel, V1Position, V2Position } from './contract.ts';

export const DEFAULT_EARN_COSTS: EarnCostModel = Object.freeze({
  base: DEFAULT_COSTS,
  p2SwapFeeRate: 0.003,
  hbar: Object.freeze({ associate: 1.07, farmDeposit: 0.5, farmWithdraw: 0.5, stakeSetup: 0.01 }),
}) as EarnCostModel;

export type { CostItem };

// ───────────────────────────── CLMM swap maths over a step profile ─────────────────────────────

/** Preprocessed active-liquidity step profile in the pool's P units (raw L). */
export interface ProfileArrays {
  xs: Float64Array; // ascending breakpoints (P)
  ls: Float64Array; // raw L on [xs[i], xs[i+1]); ls[0] also below xs[0]; ls[last] above xs[last]
}

export function profileArrays(profile: MarketInputs['liquidityProfile']): ProfileArrays {
  if ('constantLraw' in profile) {
    const c = profile.constantLraw;
    if (!(c >= 0) || !Number.isFinite(c)) throw new Error(`constantLraw must be a finite number >= 0, got ${c}`);
    return { xs: Float64Array.of(0), ls: Float64Array.of(c) };
  }
  const n = profile.S.length;
  if (n === 0 || profile.Lraw.length !== n) throw new Error(`liquidityProfile: need equal non-empty S/Lraw arrays (got ${n} / ${profile.Lraw.length})`);
  const xs = Float64Array.from(profile.S);
  const ls = Float64Array.from(profile.Lraw);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(xs[i] as number) || !((ls[i] as number) >= 0)) throw new Error(`liquidityProfile: invalid entry ${i}`);
    if (i > 0 && !((xs[i] as number) > (xs[i - 1] as number))) throw new Error('liquidityProfile: breakpoints must be strictly ascending');
  }
  return { xs, ls };
}

/** Number of breakpoints ≤ P (strict=false) or < P (strict=true). */
function countBelow(xs: Float64Array, P: number, strict: boolean): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const x = xs[mid] as number;
    if (strict ? x < P : x <= P) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Raw active L at P (same semantics as src/engine/simulate.ts liquidityLookup). */
export function profileLAt(pa: ProfileArrays, P: number): number {
  const k = countBelow(pa.xs, P, false);
  return pa.ls[k > 0 ? k - 1 : 0] as number;
}

export interface SwapOutcome {
  ok: boolean;
  /** Quote paid (buy) or received (sell), in quote units, fee included. */
  quote: number;
  /** Fee part (quote units). */
  feeQuote: number;
  /** Fee + impact vs the mid price P0 (quote units, ≥ 0). */
  costQuote: number;
  P1: number;
}

const MAX_SEGMENTS = 100_000;

/**
 * Buy `dx` base tokens (exact output) with quote: price moves UP through constant-L segments.
 * Per segment: Δ(1/√P) = −Δx/L, quote in (before fee) = L·Δ√P; total quote paid = Σ / (1 − fee).
 */
export function clmmBuyBaseExactOut(pa: ProfileArrays, P0: number, dx: number, feeRate: number, lScale: number): SwapOutcome {
  if (!(P0 > 0) || !(dx >= 0) || !(lScale > 0) || !(feeRate >= 0 && feeRate < 1)) throw new Error('clmmBuyBaseExactOut: invalid input');
  if (dx === 0) return { ok: true, quote: 0, feeQuote: 0, costQuote: 0, P1: P0 };
  const { xs, ls } = pa;
  const n = xs.length;
  let P = P0;
  let rem = dx;
  let q = 0;
  for (let it = 0; it < MAX_SEGMENTS; it++) {
    const k = countBelow(xs, P, false);
    const L = (ls[k > 0 ? k - 1 : 0] as number) / lScale;
    const Pu = k === 0 ? (n > 1 ? (xs[1] as number) : Infinity) : k < n ? (xs[k] as number) : Infinity;
    const sP = Math.sqrt(P);
    if (!(L > 0)) {
      if (!Number.isFinite(Pu)) return { ok: false, quote: Infinity, feeQuote: Infinity, costQuote: Infinity, P1: Infinity };
      P = Pu;
      continue;
    }
    const cap = Number.isFinite(Pu) ? L * (1 / sP - 1 / Math.sqrt(Pu)) : L / sP;
    if (rem < cap) {
      const inv1 = 1 / sP - rem / L;
      const s1 = 1 / inv1;
      q += L * (s1 - sP);
      P = s1 * s1;
      rem = 0;
      break;
    }
    if (!Number.isFinite(Pu)) return { ok: false, quote: Infinity, feeQuote: Infinity, costQuote: Infinity, P1: Infinity };
    q += L * (Math.sqrt(Pu) - sP);
    rem -= cap;
    P = Pu;
  }
  if (rem > 0) return { ok: false, quote: Infinity, feeQuote: Infinity, costQuote: Infinity, P1: P };
  const quote = q / (1 - feeRate);
  return { ok: true, quote, feeQuote: quote - q, costQuote: Math.max(0, quote - dx * P0), P1: P };
}

/**
 * Sell `dx` base tokens (exact input) for quote: price moves DOWN. Effective input dx·(1 − fee);
 * per segment Δ(1/√P) = Δx/L, quote out = L·(√P − √P1).
 */
export function clmmSellBaseExactIn(pa: ProfileArrays, P0: number, dx: number, feeRate: number, lScale: number): SwapOutcome {
  if (!(P0 > 0) || !(dx >= 0) || !(lScale > 0) || !(feeRate >= 0 && feeRate < 1)) throw new Error('clmmSellBaseExactIn: invalid input');
  if (dx === 0) return { ok: true, quote: 0, feeQuote: 0, costQuote: 0, P1: P0 };
  const { xs, ls } = pa;
  let P = P0;
  let rem = dx * (1 - feeRate);
  let out = 0;
  for (let it = 0; it < MAX_SEGMENTS; it++) {
    const k = countBelow(xs, P, true); // strictly below: at a boundary we trade in the segment underneath
    const L = (ls[k > 0 ? k - 1 : 0] as number) / lScale;
    const Pl = k >= 2 ? (xs[k - 1] as number) : 0;
    const sP = Math.sqrt(P);
    if (!(L > 0)) {
      if (!(Pl > 0)) return { ok: false, quote: 0, feeQuote: 0, costQuote: Infinity, P1: 0 };
      P = Pl;
      continue;
    }
    const cap = Pl > 0 ? L * (1 / Math.sqrt(Pl) - 1 / sP) : Infinity;
    if (rem < cap) {
      const inv1 = 1 / sP + rem / L;
      const s1 = 1 / inv1;
      out += L * (sP - s1);
      P = s1 * s1;
      rem = 0;
      break;
    }
    out += L * (sP - Math.sqrt(Pl));
    rem -= cap;
    P = Pl;
  }
  if (rem > 0) return { ok: false, quote: 0, feeQuote: 0, costQuote: Infinity, P1: P };
  const feeQuote = dx * feeRate * P0; // fee in base tokens, valued at mid
  return { ok: true, quote: out, feeQuote, costQuote: Math.max(0, dx * P0 - out), P1: P };
}

// ───────────────────────────── SH-family transition cost ─────────────────────────────

/** The SAUCE-family side of a pot: pool-2 / V1-156 positions and the SAUCE held as tokens (idle + accrued). */
export interface ShSide {
  v2?: V2Position; // pool 'v2:2'
  v1?: V1Position; // pool 'v1:156'
  sauce: number;
}

export interface ShCostContext {
  costs: EarnCostModel;
  hbarUsd: number;
  S0: number;
  R0: number;
  p2Profile: ProfileArrays;
  p2LScale: number;
  /** The pot holds no SAUCE in any form now (proxy for "never associated"). */
  needsAssociation: boolean;
}

export interface ShTransitionCost {
  ok: boolean;
  reason?: string;
  usd: number;
  items: CostItem[];
  /** SAUCE bought (> 0) or sold (< 0) on pool 2 (0 if no swap). */
  swapSauce: number;
  /** Swap notional at mid prices (USD). */
  swapUsd: number;
}

const REL_TOL = 1e-9;
function approxEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= REL_TOL * Math.max(Math.abs(a), Math.abs(b));
}

function sameV2Pos(a: V2Position | undefined, b: V2Position | undefined): boolean {
  const x = a && a.L > 0 ? a : undefined;
  const y = b && b.L > 0 ? b : undefined;
  if (!x || !y) return !x && !y;
  return approxEq(x.Pa, y.Pa) && approxEq(x.Pb, y.Pb) && approxEq(x.L, y.L);
}

/** SAUCE (base) amount of an SH side at R (positions + tokens). */
export function shSauceAt(side: ShSide, R: number): number {
  let s = side.sauce;
  if (side.v2 && side.v2.L > 0) s += amountsV2({ Sa: side.v2.Pa, Sb: side.v2.Pb, L: side.v2.L }, R).x;
  if (side.v1 && side.v1.L > 0) s += amountsV1({ L: side.v1.L }, R).x;
  return s;
}

/**
 * Cost of moving the SAUCE family from `from` to `to` (`to` before costs). Items:
 *   pool-2 V2 exit (v2Exit) / mint (v2Mint + v2MintFee + SAUCE approval) when the band changes;
 *   V1 156 add (v1Add + SAUCE approval) / remove (v1Remove + LP approval) when L changes;
 *   farm withdraw before any change of a staked LP, farm deposit (+ LP approval) for a newly staked LP;
 *   one pool-2 swap for the SAUCE difference (gas + fee + exact impact; SAUCE approval when selling);
 *   SAUCE association when the pot holds no SAUCE and the target will.
 */
export function shTransitionCost(from: ShSide, to: ShSide, ctx: ShCostContext): ShTransitionCost {
  const { costs, hbarUsd, S0, R0 } = ctx;
  const items: CostItem[] = [];
  const gas = (label: string, hbar: number) => items.push({ label, hbar, usd: hbar * hbarUsd });

  let touchesSauce = false;
  if (!sameV2Pos(from.v2, to.v2)) {
    if (from.v2 && from.v2.L > 0) gas('pool-2 V2 exit (decrease + collect + unwrap)', costs.base.hbar.v2Exit);
    if (to.v2 && to.v2.L > 0) {
      gas('pool-2 V2 mint', costs.base.hbar.v2Mint);
      gas('pool-2 V2 protocol mint fee', costs.base.hbar.v2MintFee);
      if (amountsV2({ Sa: to.v2.Pa, Sb: to.v2.Pb, L: to.v2.L }, R0).x > 0) {
        gas('SAUCE approval (V2 mint)', costs.base.hbar.approve);
        touchesSauce = true;
      }
    }
  }

  const l1From = from.v1 && from.v1.L > 0 ? from.v1.L : 0;
  const l1To = to.v1 && to.v1.L > 0 ? to.v1.L : 0;
  const stakedFrom = l1From > 0 && from.v1?.staked === true;
  const stakedTo = l1To > 0 && to.v1?.staked === true;
  const lChanges = !approxEq(l1From, l1To);
  if (stakedFrom && (lChanges || !stakedTo)) gas('V1 156 farm withdraw (assumed gas)', costs.hbar.farmWithdraw);
  if (lChanges) {
    if (l1To > l1From) {
      gas('V1 156 add liquidity', costs.base.hbar.v1Add);
      gas('SAUCE approval (V1 add)', costs.base.hbar.approve);
      touchesSauce = true;
    } else {
      gas('V1 156 remove liquidity', costs.base.hbar.v1Remove);
      gas('LP-token approval (V1 remove)', costs.base.hbar.approve);
    }
  }
  if (stakedTo && (lChanges || !stakedFrom)) {
    gas('V1 156 farm deposit (assumed gas)', costs.hbar.farmDeposit);
    gas('LP-token approval (farm deposit)', costs.base.hbar.approve);
  }

  const dSauce = shSauceAt(to, R0) - shSauceAt(from, R0);
  let swapUsd = Math.abs(dSauce) * R0 * S0;
  let swapSauce = 0;
  if (swapUsd > MIN_SWAP_USD) {
    swapSauce = dSauce;
    const sw = dSauce > 0 ? clmmBuyBaseExactOut(ctx.p2Profile, R0, dSauce, costs.p2SwapFeeRate, ctx.p2LScale) : clmmSellBaseExactIn(ctx.p2Profile, R0, -dSauce, costs.p2SwapFeeRate, ctx.p2LScale);
    if (!sw.ok) return { ok: false, reason: 'pool-2 liquidity profile cannot fill the SAUCE swap', usd: Infinity, items, swapSauce, swapUsd };
    const usd = costs.base.hbar.swap * hbarUsd + sw.costQuote * S0;
    items.push({ label: `pool-2 swap ($${swapUsd.toFixed(2)} ${dSauce > 0 ? 'HBAR→SAUCE' : 'SAUCE→HBAR'}, fee + impact ${((sw.costQuote / (Math.abs(dSauce) * R0)) * 1e4).toFixed(1)} bp)`, hbar: costs.base.hbar.swap, usd });
    if (dSauce < 0) gas('SAUCE approval (swap)', costs.base.hbar.approve);
    touchesSauce = true;
  } else {
    swapUsd = 0;
  }
  if (ctx.needsAssociation && touchesSauce) gas('SAUCE token association (one-time)', costs.hbar.associate);

  const usd = items.reduce((a, it) => a + it.usd, 0);
  return { ok: true, usd, items, swapSauce, swapUsd };
}
