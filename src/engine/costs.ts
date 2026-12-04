/**
 * Transition costs between two book states. HBAR gas/fee amounts were measured on Hedera testnet
 * (INTEGRATION_STATUS.md); the rebalancing swap uses pool-9 fee + a linear price-impact model.
 */
import { amountsV2, holdingsOf } from './clmm.ts';
import type { BookState, CostModel, V1Pos, V2Pos } from './contract.ts';

export const DEFAULT_COSTS: CostModel = {
  hbar: { v2Mint: 1.36, v2MintFee: 1.07, v2Exit: 1.74, approve: 1.07, v1Add: 0.46, v1Remove: 4.29, swap: 0.4 },
  swapFeeRate: 0.0015,
  impactBpsPer1kUsd: 2,
};

/** Token-split changes smaller than this (USD) do not trigger a rebalancing swap (float noise). */
export const MIN_SWAP_USD = 0.01;

export interface CostItem {
  label: string;
  hbar?: number;
  usd: number;
}

export interface TransitionCost {
  usd: number;
  items: CostItem[];
  /** Notional of the single rebalancing swap (0 if none). */
  swapUsd: number;
}

const REL_TOL = 1e-9;

function approxEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= REL_TOL * Math.max(Math.abs(a), Math.abs(b));
}

function liveV2(p: V2Pos | undefined): V2Pos | undefined {
  return p && p.L > 0 ? p : undefined;
}

function liveV1L(p: V1Pos | undefined): number {
  return p && p.L > 0 ? p.L : 0;
}

export function sameV2(a: V2Pos | undefined, b: V2Pos | undefined): boolean {
  const x = liveV2(a);
  const y = liveV2(b);
  if (!x || !y) return !x && !y;
  return approxEq(x.Sa, y.Sa) && approxEq(x.Sb, y.Sb) && approxEq(x.L, y.L);
}

/** Swap fee + linear impact (no gas) for a swap of `swapUsd` notional. */
export function swapFeeAndImpactUsd(swapUsd: number, costs: CostModel): number {
  return swapUsd * (costs.swapFeeRate + (costs.impactBpsPer1kUsd / 1e4) * (swapUsd / 1000));
}

/**
 * Cost of moving the book from `from` to `to` at price S (`to` = the target BEFORE costs are deducted).
 * - V2: exit if `from` has a position and `to` has none or a different one; mint (+ protocol mint fee
 *   + one USDC approval if the new position holds USDC) if `to` has a new position.
 * - V1 (fungible LP tokens): add (+ USDC approval) when L grows, remove (+ LP-token approval) when it shrinks.
 * - One rebalancing swap if the total HBAR holding changes: swapUsd = |x_to − x_from|·S,
 *   cost = gas + swapUsd·(fee + impactBpsPer1kUsd/1e4 · swapUsd/1000).
 * HBAR amounts are converted with `hbarUsd` (defaults to S).
 */
export function transitionCost(from: BookState, to: BookState, S: number, costs: CostModel = DEFAULT_COSTS, hbarUsd: number = S): TransitionCost {
  const items: CostItem[] = [];
  const gas = (label: string, hbar: number) => items.push({ label, hbar, usd: hbar * hbarUsd });

  const v2From = liveV2(from.v2);
  const v2To = liveV2(to.v2);
  if (!sameV2(v2From, v2To)) {
    if (v2From) gas('V2 exit (decrease + collect + unwrap)', costs.hbar.v2Exit);
    if (v2To) {
      gas('V2 mint', costs.hbar.v2Mint);
      gas('V2 protocol mint fee', costs.hbar.v2MintFee);
      if (amountsV2(v2To, S).y > 0) gas('USDC approval (V2 mint)', costs.hbar.approve);
    }
  }

  const l1From = liveV1L(from.v1);
  const l1To = liveV1L(to.v1);
  if (!approxEq(l1From, l1To)) {
    if (l1To > l1From) {
      gas('V1 add liquidity', costs.hbar.v1Add);
      gas('USDC approval (V1 add)', costs.hbar.approve);
    } else {
      gas('V1 remove liquidity', costs.hbar.v1Remove);
      gas('LP-token approval (V1 remove)', costs.hbar.approve);
    }
  }

  const xFrom = holdingsOf(from, S).x;
  const xTo = holdingsOf(to, S).x;
  let swapUsd = Math.abs(xTo - xFrom) * S;
  if (swapUsd > MIN_SWAP_USD) {
    const usd = costs.hbar.swap * hbarUsd + swapFeeAndImpactUsd(swapUsd, costs);
    items.push({ label: `rebalancing swap ($${swapUsd.toFixed(2)} ${xTo > xFrom ? 'USDC→HBAR' : 'HBAR→USDC'})`, hbar: costs.hbar.swap, usd });
  } else {
    swapUsd = 0;
  }

  const usd = items.reduce((a, it) => a + it.usd, 0);
  return { usd, items, swapUsd };
}
