/**
 * Testnet MIRROR RAIL (decision D2): the paper book on mainnet decides; the testnet hot account
 * copies only the SHAPE of each executed book decision:
 *   - the same % range around the CURRENT TESTNET V2 price (lowerRel = Sa/S, upperRel = Sb/S),
 *   - the same deploy fraction (position value / NAV),
 *   - the same HBAR value share of the whole book.
 * Testnet drift is never a decision input. The rail's size is whatever the hot account holds minus
 * a gas reserve, valued at the testnet V2 pool price St (USDC per HBAR). The testnet V1 pair price
 * differs from V2 (~26%), so V1 is only used for the V1 deposit ratio.
 *
 * Pure:  shapeFromBook, tick helpers, rangeTicks, planMirror, checkPlan (via the policy gate).
 * I/O:   railSnapshot (read-only mirror-node calls), executeMirror (submits transactions).
 *        executeMirror `via: 'agentkit'` makes every transaction a call of a liquidityos-saucerswap Hedera Agent
 *        Kit tool (src/adapters/agentkit: policy + recorder hooks) that still ends in Executor.run; the live
 *        worker uses it by default (src/live/hooks.ts `executeVia`), scripts and tests default to the direct path.
 *
 * The WHBAR contract 0.0.15057 is never called or approved (SaucerSwap advisory); planMirror throws
 * if any id it would touch equals it.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config/env.ts';
import { TESTNET } from '../config/constants.ts';
import { amountsV2, holdingsOf, navUsd, valueV1, valueV2 } from '../engine/clmm.ts';
import type { BookState, CandidateKind } from '../engine/contract.ts';
import { actionChecks, type ActionCheckResult } from '../policy/gate.ts';
import { DEFAULT_POLICY, type PolicyConfig } from '../policy/config.ts';
import type { RailRoute, SaucerSwapRail } from '../venues/saucerswap.ts';
import type { TxOutcome } from './tx.ts';

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

export interface RailShape {
  kind: CandidateKind; // 'HOLD' | 'RESERVE' | 'V1_FULL' | 'V2_RANGE' | 'V2_RANGE_ORDER'
  /** Sa / S of the book's V2 range (V2 kinds only). */
  lowerRel?: number;
  /** Sb / S of the book's V2 range (V2 kinds only). */
  upperRel?: number;
  /** Position value / NAV of the target book (0..1). */
  deployFraction: number;
  /** HBAR value (idle + position + fees) / NAV of the target book (0..1). */
  hbarValueShare: number;
}

function kindFromHint(hint: string | undefined): CandidateKind | undefined {
  if (!hint) return undefined;
  const h = hint.trim().toUpperCase();
  if (h === 'HOLD') return 'HOLD';
  if (h === 'RESERVE') return 'RESERVE';
  if (h.startsWith('V1_FULL')) return 'V1_FULL';
  if (h.startsWith('V2_RO')) return 'V2_RANGE_ORDER';
  if (h.startsWith('V2_')) return 'V2_RANGE';
  return undefined;
}

/**
 * The shape of a target book at the mainnet price S (USD per HBAR).
 * kindHint is the candidate id ('HOLD', 'RESERVE', 'V1_FULL_F100', 'V2_W10_F100', 'V2_RO_SELL_F50', …);
 * without it the kind is inferred from the book (V2 out of range at S → range order).
 */
export function shapeFromBook(target: BookState, S: number, kindHint?: string): RailShape {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S must be a positive finite price, got ${S}`);
  const nav = navUsd(target, S);
  const h = holdingsOf(target, S);
  const hbarValueShare = nav > 0 ? clamp01((h.x * S) / nav) : 0;
  let kind = kindFromHint(kindHint);
  if (!kind) {
    if (target.v2 && target.v2.L > 0) kind = S < target.v2.Sa || S > target.v2.Sb ? 'V2_RANGE_ORDER' : 'V2_RANGE';
    else if (target.v1 && target.v1.L > 0) kind = 'V1_FULL';
    else kind = 'RESERVE';
  }
  const shape: RailShape = { kind, deployFraction: 0, hbarValueShare };
  const v2Val = target.v2 ? valueV2(target.v2, S) : 0;
  const v1Val = target.v1 ? valueV1(target.v1, S) : 0;
  if (target.v2) {
    shape.lowerRel = target.v2.Sa / S;
    shape.upperRel = target.v2.Sb / S;
  }
  if (kind === 'V2_RANGE' || kind === 'V2_RANGE_ORDER') {
    if (!target.v2) throw new Error(`shapeFromBook: kind ${kind} but the target book has no V2 position`);
    shape.deployFraction = nav > 0 ? clamp01(v2Val / nav) : 0;
  } else if (kind === 'V1_FULL') {
    if (!target.v1) throw new Error('shapeFromBook: kind V1_FULL but the target book has no V1 position');
    shape.deployFraction = nav > 0 ? clamp01(v1Val / nav) : 0;
  } else if (kind === 'HOLD') {
    shape.deployFraction = nav > 0 ? clamp01((v1Val + v2Val) / nav) : 0;
  } else {
    shape.deployFraction = 0; // RESERVE
    delete shape.lowerRel;
    delete shape.upperRel;
  }
  return shape;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

// ---------------------------------------------------------------------------------------------
// Testnet tick helpers (token0 = USDC 6 dp, token1 = WHBAR 8 dp)
//   tick price p = token1_raw / token0_raw = 10^(8−6) / S  →  S = USDC per HBAR falls as tick rises.
// ---------------------------------------------------------------------------------------------

const DEC0 = TESTNET.tokens.USDC.decimals;
const DEC1 = TESTNET.tokens.WHBAR.decimals;
const LN_BASE = Math.log(1.0001);
export const TESTNET_TICK_SPACING = 60;

/** Real-valued tick for S (USDC per HBAR). The pool's integer tick is Math.floor of this. */
export function tickForTestnetS(S: number): number {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S must be a positive finite price, got ${S}`);
  return Math.log(10 ** (DEC1 - DEC0) / S) / LN_BASE;
}

/** S (USDC per HBAR) at a tick. */
export function sForTestnetTick(tick: number): number {
  return 10 ** (DEC1 - DEC0) / Math.exp(tick * LN_BASE);
}

/**
 * Ticks (multiples of `spacing`) for the S band [St·lowerRel, St·upperRel].
 * Higher S ↔ lower tick, so tickLower comes from St·upperRel and tickUpper from St·lowerRel.
 * Two-sided bands are rounded outward (the tick range covers the whole band).
 * One-sided bands (range orders) are kept strictly on their side of the current tick:
 *   band above St (lowerRel ≥ 1) → tickUpper ≤ current tick → HBAR only;
 *   band below St (upperRel ≤ 1) → tickLower >  current tick → USDC only.
 */
export function rangeTicks(St: number, lowerRel: number, upperRel: number, spacing = TESTNET_TICK_SPACING): { tickLower: number; tickUpper: number } {
  if (!(lowerRel > 0) || !(upperRel > lowerRel)) throw new Error(`invalid band: lowerRel=${lowerRel} upperRel=${upperRel}`);
  if (!Number.isInteger(spacing) || spacing <= 0) throw new Error(`invalid tick spacing ${spacing}`);
  const tf = tickForTestnetS(St);
  const tHigh = tickForTestnetS(St * upperRel); // lower tick (higher S)
  const tLow = tickForTestnetS(St * lowerRel); // upper tick (lower S)
  let tickLower = Math.floor(tHigh / spacing) * spacing;
  let tickUpper = Math.ceil(tLow / spacing) * spacing;
  if (lowerRel >= 1) {
    // HBAR-only range above the price: the whole range sits at or below the current tick.
    tickUpper = Math.min(tickUpper, Math.floor(tf / spacing) * spacing);
    if (tickLower >= tickUpper) tickLower = tickUpper - spacing;
  } else if (upperRel <= 1) {
    // USDC-only range below the price: the whole range sits strictly above the current tick.
    tickLower = Math.max(tickLower, (Math.floor(tf / spacing) + 1) * spacing);
    if (tickUpper <= tickLower) tickUpper = tickLower + spacing;
  }
  if (tickLower === tickUpper) tickUpper = tickLower + spacing;
  return { tickLower: tickLower + 0, tickUpper: tickUpper + 0 }; // + 0 normalizes −0
}

/** Share of a V2 position's value held in HBAR at St for a tick range (0..1). */
export function hbarShareOfRange(St: number, tickLower: number, tickUpper: number): number {
  const Sa = sForTestnetTick(tickUpper);
  const Sb = sForTestnetTick(tickLower);
  const a = amountsV2({ Sa, Sb, L: 1 }, St);
  const v = a.x * St + a.y;
  return v > 0 ? (a.x * St) / v : 0;
}

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

export interface RailV2Position {
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  /** USDC (human) collectable on exit (principal at St + uncollected fees when simulated). */
  amount0: number;
  /** HBAR (human) collectable on exit. */
  amount1: number;
}

export interface RailSnapshot {
  /** Testnet V2 pool price, USDC per HBAR. */
  St: number;
  /** Pool tick (slot0). */
  tick: number;
  spacing: number;
  hotHbar: number;
  hotUsdc: number;
  v2: RailV2Position[];
  v1Lp: bigint;
  /** Tokens the V1 LP balance redeems for (human). */
  v1Usdc: number;
  v1Hbar: number;
  /** Testnet V1 pair price (USDC per HBAR); used only for the V1 deposit ratio. */
  S1?: number;
  /** Everything in the hot account (incl. gas HBAR) valued at St. */
  navUsdc: number;
  fetchedAt: number;
}

const USDC_SCALE = 10 ** DEC0;
const HBAR_SCALE = 10 ** DEC1;
const toUsdc = (raw: bigint): number => Number(raw) / USDC_SCALE;
const toHbar = (raw: bigint): number => Number(raw) / HBAR_SCALE;
const usdcRaw = (x: number): bigint => BigInt(Math.max(0, Math.floor(x * USDC_SCALE)));
const hbarRaw = (x: number): bigint => BigInt(Math.max(0, Math.floor(x * HBAR_SCALE)));

/** Read-only snapshot of the hot account on the testnet rail. */
export async function railSnapshot(rail: SaucerSwapRail): Promise<RailSnapshot> {
  const { state } = await rail.v2Pool();
  const b = await rail.balances();
  const positions = b.v2Serials.length ? await rail.v2Positions() : [];
  const v2: RailV2Position[] = [];
  for (const p of positions) {
    let usdc = p.amount0 + p.tokensOwed0;
    let hbar = p.amount1 + p.tokensOwed1;
    try {
      const sim = await rail.v2SimulateExit(p.serial, p.liquidity); // free eth_call, includes fees
      usdc = sim.usdc;
      hbar = sim.hbar;
    } catch {
      /* fall back to principal + tokensOwed */
    }
    v2.push({ serial: p.serial, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, amount0: toUsdc(usdc), amount1: toHbar(hbar) });
  }
  let v1Usdc = 0;
  let v1Hbar = 0;
  let S1: number | undefined;
  try {
    const pair = await rail.reads.cpPool();
    S1 = pair.priceUsdPerHbar;
    const ts = BigInt(pair.totalSupply);
    if (b.v1Lp > 0n && ts > 0n) {
      v1Usdc = toUsdc((b.v1Lp * BigInt(pair.reserve0)) / ts);
      v1Hbar = toHbar((b.v1Lp * BigInt(pair.reserve1)) / ts);
    }
  } catch (err) {
    if (b.v1Lp > 0n) throw err; // cannot value an existing V1 position
  }
  const St = state.priceUsdPerHbar;
  const hotHbar = toHbar(b.hbarTinybar);
  const hotUsdc = toUsdc(b.usdc);
  const navUsdc = (hotHbar + v1Hbar + v2.reduce((s, p) => s + p.amount1, 0)) * St + hotUsdc + v1Usdc + v2.reduce((s, p) => s + p.amount0, 0);
  const snap: RailSnapshot = { St, tick: state.tick, spacing: state.tickSpacing, hotHbar, hotUsdc, v2, v1Lp: b.v1Lp, v1Usdc, v1Hbar, navUsdc, fetchedAt: Date.now() };
  if (S1 !== undefined) snap.S1 = S1;
  return snap;
}

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

/** Measured testnet costs in HBAR (INTEGRATION_STATUS.md). */
export const RAIL_GAS_HBAR = {
  v2Mint: 1.36,
  v2MintFee: 1.07 * 1.03, // the mint fee is paid with a 3% margin, the excess is refunded
  v2Exit: 1.75,
  v2Burn: 0.13,
  approve: 1.07, // one HTS allowance (USDC, LP token or NFT)
  v1Add: 0.46,
  v1Remove: 4.29,
  swap: 0.26,
} as const;

export type SwapDirection = 'hbar->usdc' | 'usdc->hbar';

export type RailStep =
  | { kind: 'v2-exit'; serial: number; liquidity: bigint; expectedUsdc: number; expectedHbar: number }
  | { kind: 'v2-burn'; serial: number }
  | { kind: 'v1-remove'; lp: bigint; expectedUsdc: number; expectedHbar: number }
  /** amountIn in human units of the input token; minOut is computed at execution time (QuoterV2 × (1 − slippage)). */
  | { kind: 'swap'; direction: SwapDirection; amountIn: number; expectedOut: number }
  /** Intended (maximum) amounts in human units: amount0 = USDC, amount1 = HBAR. */
  | { kind: 'v2-mint'; tickLower: number; tickUpper: number; amount0: number; amount1: number }
  /** USDC fixed; the HBAR side follows the V1 reserves (paid with + slippage, excess refunded). */
  | { kind: 'v1-add'; usdc: number; hbar: number };

export interface RailPlan {
  shape: RailShape;
  steps: RailStep[];
  /** Gate notional: notionalRailUsdc × opts.notionalScale (book USD when the caller passes bookNav / railNav). */
  notionalUsd: number;
  /** Gross rail value moved (exits + swap + deployment), testnet USDC at St. */
  notionalRailUsdc: number;
  /** HBAR deployed (mint/add/swap input) + estimated fees, as the policy gate expects. */
  needsHbar: number;
  /** HBAR the plan itself brings in before deploying: exits + the swap's expected output (the mint is capped by real balances). */
  hbarInflow: number;
  estFeesHbar: number;
  /** Contracts called or approved as a spender (policy-gate allowlist input). */
  contractIds: string[];
  /** HTS tokens approved or referenced (not contract calls; never the WHBAR contract). */
  tokenIds: string[];
  minOutsPositive: boolean;
  slippageBps: number;
  gasReserveHbar: number;
  /** The kept position (matching target ticks / existing V1), if any. */
  kept?: { kind: 'v2'; serial: number } | { kind: 'v1' };
  /** Target after the plan (rail terms at St): deployed value, total HBAR value share. */
  target: { workingUsd: number; deployUsd: number; hbarShare: number; tickLower?: number; tickUpper?: number };
  summary: string;
}

export interface PlanOpts {
  slippageBps: number;
  gasReserveHbar: number;
  /** Swaps / deployments smaller than this (USDC) are skipped. Default 1. */
  dustUsdc?: number;
  /** V2 pool swap fee used to gross up a USDC→HBAR swap. Default 0.003 (testnet pool fee 3000). */
  swapFeeRate?: number;
  /**
   * Multiplier from rail USDC (at the odd testnet price) to the gate's book USD. Pass
   * bookNavUsd / railNavUsdc so the caps apply to the mirrored book action. Default 1.
   */
  notionalScale?: number;
}

const FORBIDDEN = TESTNET.whbarContractForbidden;
const NPM = TESTNET.saucer.v2.positionManager;
const ROUTER_V2 = TESTNET.saucer.v2.swapRouter;
const QUOTER = TESTNET.saucer.v2.quoterV2;
const ROUTER_V1 = TESTNET.saucer.v1.router;
const USDC_ID = TESTNET.tokens.USDC.id;
const WHBAR_TOKEN_ID = TESTNET.tokens.WHBAR.id;
const LP_NFT = TESTNET.saucer.v2.lpNft;
const V1_LP = TESTNET.saucer.v1.lpToken;

const fmt = (x: number, d = 4): string => (Number.isFinite(x) ? x.toFixed(d) : String(x));

/** Estimated HBAR fees of one step. */
export function stepFeeHbar(step: RailStep): number {
  const g = RAIL_GAS_HBAR;
  switch (step.kind) {
    case 'v2-exit':
      return g.v2Exit;
    case 'v2-burn':
      return g.v2Burn + g.approve; // NFT allowance to the position manager
    case 'v1-remove':
      return g.v1Remove + g.approve; // LP allowance to the V1 router
    case 'swap':
      return g.swap + (step.direction === 'usdc->hbar' ? g.approve : 0);
    case 'v2-mint':
      return g.v2Mint + g.v2MintFee + (step.amount0 > 0 ? g.approve : 0);
    case 'v1-add':
      return g.v1Add + g.approve;
  }
}

/**
 * Pure plan that moves the rail toward `shape`:
 *   1. exit + burn every V2 position whose ticks differ from the target ticks (a match is kept);
 *   2. remove V1 liquidity unless the target is V1 (an existing V1 position is kept for V1 targets);
 *   3. one rebalancing V2 swap toward the target HBAR value share (skipped below dust);
 *   4. mint the V2 range / add V1 liquidity.
 * Working capital = rail NAV at St − (gas reserve + estimated fees) × St.
 */
export function planMirror(snap: RailSnapshot, shape: RailShape, opts: PlanOpts): RailPlan {
  const { slippageBps, gasReserveHbar } = opts;
  const dust = opts.dustUsdc ?? 1;
  const feeRate = opts.swapFeeRate ?? 0.003;
  const St = snap.St;
  if (!(St > 0) || !Number.isFinite(St)) throw new Error(`invalid St ${St}`);
  const spacing = snap.spacing || TESTNET_TICK_SPACING;

  const base: RailPlan = {
    shape,
    steps: [],
    notionalUsd: 0,
    needsHbar: 0,
    hbarInflow: 0,
    notionalRailUsdc: 0,
    estFeesHbar: 0,
    contractIds: [],
    tokenIds: [],
    minOutsPositive: true,
    slippageBps,
    gasReserveHbar,
    target: { workingUsd: 0, deployUsd: 0, hbarShare: 0 },
    summary: '',
  };
  if (shape.kind === 'HOLD') {
    base.summary = 'HOLD: no rail action';
    return base;
  }

  const isV2 = shape.kind === 'V2_RANGE' || shape.kind === 'V2_RANGE_ORDER';
  const isV1 = shape.kind === 'V1_FULL';
  let ticks: { tickLower: number; tickUpper: number } | undefined;
  if (isV2) {
    if (shape.lowerRel === undefined || shape.upperRel === undefined) throw new Error(`shape ${shape.kind} needs lowerRel/upperRel`);
    ticks = rangeTicks(St, shape.lowerRel, shape.upperRel, spacing);
  }

  const steps: RailStep[] = [];
  let freeHbar = snap.hotHbar; // tokens available after exits (before reserve)
  let freeUsdc = snap.hotUsdc;
  let withdrawnUsd = 0;
  let hbarFreed = 0;
  let kept: RailPlan['kept'];
  let keptHbar = 0;
  let keptUsdc = 0;

  // 1. V2 positions
  for (const p of snap.v2) {
    const matches = ticks !== undefined && !kept && p.tickLower === ticks.tickLower && p.tickUpper === ticks.tickUpper && p.liquidity > 0n;
    if (matches) {
      kept = { kind: 'v2', serial: p.serial };
      keptHbar += p.amount1;
      keptUsdc += p.amount0;
      continue;
    }
    steps.push({ kind: 'v2-exit', serial: p.serial, liquidity: p.liquidity, expectedUsdc: p.amount0, expectedHbar: p.amount1 });
    steps.push({ kind: 'v2-burn', serial: p.serial });
    freeHbar += p.amount1;
    freeUsdc += p.amount0;
    hbarFreed += p.amount1;
    withdrawnUsd += p.amount1 * St + p.amount0;
  }

  // 2. V1
  if (snap.v1Lp > 0n) {
    if (isV1) {
      kept = { kind: 'v1' };
      keptHbar += snap.v1Hbar;
      keptUsdc += snap.v1Usdc;
    } else {
      steps.push({ kind: 'v1-remove', lp: snap.v1Lp, expectedUsdc: snap.v1Usdc, expectedHbar: snap.v1Hbar });
      freeHbar += snap.v1Hbar;
      freeUsdc += snap.v1Usdc;
      hbarFreed += snap.v1Hbar;
      withdrawnUsd += snap.v1Hbar * St + snap.v1Usdc;
    }
  }

  // Position composition (HBAR value share of the deployed value).
  let hPos = 0;
  const S1 = snap.S1 && snap.S1 > 0 ? snap.S1 : St;
  if (ticks) hPos = hbarShareOfRange(St, ticks.tickLower, ticks.tickUpper);
  if (isV1) hPos = St / S1 / (1 + St / S1);

  const willDeploy = (isV2 || isV1) && !kept;
  // Fees reserved up front: exits already planned + (a possible swap) + the deployment.
  const exitFees = steps.reduce((s, st) => s + stepFeeHbar(st), 0);
  const deployFeeGuess = willDeploy ? (isV2 ? stepFeeHbar({ kind: 'v2-mint', tickLower: 0, tickUpper: 1, amount0: 1, amount1: 1 }) : stepFeeHbar({ kind: 'v1-add', usdc: 1, hbar: 1 })) : 0;
  const swapFeeGuess = RAIL_GAS_HBAR.swap + RAIL_GAS_HBAR.approve;
  const reserveHbar = gasReserveHbar + exitFees + swapFeeGuess + deployFeeGuess;

  const totalHbar = freeHbar + keptHbar;
  const totalUsdc = freeUsdc + keptUsdc;
  const workingUsd = Math.max(0, (totalHbar - reserveHbar) * St + totalUsdc);
  const spendHbar = freeHbar - reserveHbar; // may be negative (hot below reserve)

  let deployUsd = 0;
  if (kept) {
    deployUsd = keptHbar * St + keptUsdc;
    hPos = deployUsd > 0 ? (keptHbar * St) / deployUsd : 0;
  } else if (willDeploy) {
    deployUsd = clamp01(shape.deployFraction) * workingUsd;
    if (shape.kind === 'V2_RANGE_ORDER') {
      // A range order holds one token only; it can never use more than the working capital.
      deployUsd = Math.min(deployUsd, workingUsd);
    }
  }
  if (willDeploy && deployUsd < dust) deployUsd = 0;

  const idleUsd = Math.max(0, workingUsd - deployUsd);
  const idleHbarUsd = Math.min(idleUsd, Math.max(0, clamp01(shape.hbarValueShare) * workingUsd - deployUsd * hPos));
  const posHbar = willDeploy ? (deployUsd * hPos) / St : 0;
  const posUsdc = willDeploy ? deployUsd * (1 - hPos) : 0;
  const targetFreeHbar = posHbar + idleHbarUsd / St; // excluding the reserve
  const deltaHbar = targetFreeHbar - spendHbar;

  // 3. Rebalancing swap
  let swapUsd = 0;
  if (Math.abs(deltaHbar) * St >= dust) {
    if (deltaHbar > 0) {
      const amountIn = Math.min(Math.max(0, freeUsdc), (deltaHbar * St) / (1 - feeRate));
      if (amountIn >= dust) {
        steps.push({ kind: 'swap', direction: 'usdc->hbar', amountIn, expectedOut: (amountIn * (1 - feeRate)) / St });
        swapUsd = amountIn;
      }
    } else {
      const amountIn = Math.min(Math.max(0, spendHbar), -deltaHbar);
      if (amountIn * St >= dust) {
        steps.push({ kind: 'swap', direction: 'hbar->usdc', amountIn, expectedOut: amountIn * St * (1 - feeRate) });
        swapUsd = amountIn * St;
      }
    }
  }

  // 4. Deployment
  if (willDeploy && deployUsd > 0) {
    if (ticks) steps.push({ kind: 'v2-mint', tickLower: ticks.tickLower, tickUpper: ticks.tickUpper, amount0: posUsdc, amount1: posHbar });
    else steps.push({ kind: 'v1-add', usdc: posUsdc, hbar: posUsdc / S1 });
  }

  // Ids, fees, notional, min-outs.
  const contractIds = new Set<string>();
  const tokenIds = new Set<string>();
  let deployedHbar = 0;
  let minOutsPositive = slippageBps >= 0 && slippageBps < 10_000;
  for (const st of steps) {
    switch (st.kind) {
      case 'v2-exit':
        contractIds.add(NPM);
        if (st.liquidity > 0n && !(st.expectedUsdc + st.expectedHbar > 0)) minOutsPositive = false;
        break;
      case 'v2-burn':
        contractIds.add(NPM);
        tokenIds.add(LP_NFT);
        break;
      case 'v1-remove':
        contractIds.add(ROUTER_V1);
        tokenIds.add(V1_LP);
        if (!(st.lp > 0n) || !(st.expectedUsdc > 0 && st.expectedHbar > 0)) minOutsPositive = false;
        break;
      case 'swap':
        contractIds.add(ROUTER_V2);
        contractIds.add(QUOTER);
        tokenIds.add(USDC_ID);
        tokenIds.add(WHBAR_TOKEN_ID); // path token only; never approved
        if (!(st.amountIn > 0) || !(st.expectedOut > 0)) minOutsPositive = false;
        if (st.direction === 'hbar->usdc') deployedHbar += st.amountIn;
        break;
      case 'v2-mint':
        contractIds.add(NPM);
        tokenIds.add(USDC_ID);
        tokenIds.add(WHBAR_TOKEN_ID);
        deployedHbar += st.amount1;
        break;
      case 'v1-add':
        contractIds.add(ROUTER_V1);
        tokenIds.add(USDC_ID);
        deployedHbar += st.hbar * (1 + slippageBps / 10_000);
        break;
    }
  }
  for (const id of [...contractIds, ...tokenIds]) {
    if (id === FORBIDDEN) throw new Error(`planMirror: forbidden WHBAR contract ${FORBIDDEN} in plan`);
  }
  const estFeesHbar = steps.reduce((s, st) => s + stepFeeHbar(st), 0);
  const notionalRailUsdc = withdrawnUsd + swapUsd + (willDeploy ? deployUsd : 0);
  const notionalUsd = notionalRailUsdc * (opts.notionalScale ?? 1);
  const swapStep = steps.find((x) => x.kind === 'swap');
  const swapHbarIn = swapStep && swapStep.kind === 'swap' && swapStep.direction === 'usdc->hbar' ? swapStep.expectedOut : 0;
  const hbarAfter = posHbar + idleHbarUsd / St + (kept ? keptHbar : 0);
  const target: RailPlan['target'] = { workingUsd, deployUsd, hbarShare: workingUsd > 0 ? (hbarAfter * St) / workingUsd : 0 };
  if (ticks) {
    target.tickLower = ticks.tickLower;
    target.tickUpper = ticks.tickUpper;
  }

  const parts = steps.map((st) => {
    switch (st.kind) {
      case 'v2-exit':
        return `exit V2 #${st.serial} (~${fmt(st.expectedUsdc, 2)} USDC + ${fmt(st.expectedHbar, 2)} HBAR)`;
      case 'v2-burn':
        return `burn #${st.serial}`;
      case 'v1-remove':
        return `remove V1 LP ${st.lp}`;
      case 'swap':
        return st.direction === 'hbar->usdc' ? `swap ${fmt(st.amountIn, 2)} HBAR→USDC` : `swap ${fmt(st.amountIn, 2)} USDC→HBAR`;
      case 'v2-mint':
        return `mint V2 [${st.tickLower},${st.tickUpper}] ≤${fmt(st.amount0, 2)} USDC + ≤${fmt(st.amount1, 2)} HBAR`;
      case 'v1-add':
        return `add V1 ${fmt(st.usdc, 2)} USDC + ~${fmt(st.hbar, 2)} HBAR`;
    }
  });
  const head = `${shape.kind} @St=${fmt(St, 6)}: working $${fmt(workingUsd, 2)}, deploy $${fmt(deployUsd, 2)}, HBAR share → ${fmt(target.hbarShare * 100, 1)}%`;
  const summary = `${head}${kept ? ` (kept ${kept.kind === 'v2' ? `V2 #${kept.serial}` : 'V1'})` : ''}; ${parts.length ? parts.join(' → ') : 'no steps'}`;

  return {
    shape,
    steps,
    notionalUsd,
    notionalRailUsdc,
    needsHbar: deployedHbar + estFeesHbar,
    hbarInflow: hbarFreed + Math.max(0, swapHbarIn),
    estFeesHbar,
    contractIds: [...contractIds],
    tokenIds: [...tokenIds],
    minOutsPositive,
    slippageBps,
    gasReserveHbar,
    ...(kept ? { kept } : {}),
    target,
    summary,
  };
}

/**
 * Policy gate for a rail plan. HBAR the plan itself brings in before deploying (`hbarInflow`:
 * exits + the swap's expected output) counts toward the HBAR available for the top-up check.
 */
export function checkPlan(plan: RailPlan, policy: PolicyConfig, turnoverTodayUsd: number, hotHbar: number): ActionCheckResult {
  return actionChecks(
    {
      notionalUsd: plan.notionalUsd,
      turnoverTodayUsd,
      contractIds: plan.contractIds,
      minOutsPositive: plan.minOutsPositive,
      slippageBps: plan.slippageBps,
      needsHbar: plan.needsHbar,
      hotHbar: hotHbar + plan.hbarInflow,
    },
    policy,
  );
}

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

export const EVIDENCE_FILE = resolve(ROOT, 'data', 'evidence.jsonl');

/** Append one transaction to data/evidence.jsonl (same row format as scripts/smoke-exec.ts). */
export function appendEvidence(step: string, o: TxOutcome, extra: Record<string, unknown> = {}, file = EVIDENCE_FILE): void {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const row = { at: new Date().toISOString(), step, status: o.status, txId: o.txId, hashscan: o.hashscan, gasUsed: o.gasUsed, feeHbar: o.feeTinybar ? o.feeTinybar / 1e8 : undefined, ...extra };
  appendFileSync(file, `${JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
}

export interface StepOutcome {
  step: string;
  txId: string;
  hashscan: string;
  gasUsed?: number;
  feeHbar?: number;
  status: string;
  error?: string;
}

export interface MirrorExecution {
  status: 'executed' | 'partial' | 'failed';
  /** Submission path: 'direct' (Executor.run) or 'agentkit' (liquidityos-saucerswap plugin tools → Executor). */
  via?: string;
  txIds: string[];
  outcomes: StepOutcome[];
  after: RailSnapshot | null;
}

export interface ExecOpts {
  /** Evidence step name for a tx (default `mirror_<kind>`, e.g. mirror_v2_mint). */
  stepName?: (txKind: string) => string;
  /** Extra fields added to every evidence row. */
  evidenceExtra?: Record<string, unknown>;
  /** Evidence file (tests / dry runs). */
  evidenceFile?: string;
  /** Log a line per tx to the console. */
  log?: (line: string) => void;
  /**
   * Submission path. 'agentkit': every transaction is a liquidityos-saucerswap Agent Kit tool call (policy + recorder
   * hooks, ExecutorStrategy → the same Executor.run: persisted intent, pre-generated tx id, signed bytes).
   * 'direct': Executor.run straight from the rail. Default: the rail as given (direct unless it carries a route).
   */
  via?: 'direct' | 'agentkit';
  /** Route for via 'agentkit' (default: an AgentKitRoute over rail.exec with `policy`). */
  agentKit?: RailRoute;
  /** Policy for the default Agent Kit route (default DEFAULT_POLICY). */
  policy?: PolicyConfig;
}

class StepFailed extends Error {}

/** Wait until the mirror node shows an allowance ≥ amount (avoids a duplicate approval inside the rail). */
async function waitAllowance(rail: SaucerSwapRail, tokenId: string, spender: string, amount: bigint, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await rail.tokenAllowance(tokenId, spender)) >= amount) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/**
 * Execute a plan sequentially; stop at the first failure. Pool and balances are re-read right
 * before each swap / mint / add, and min-outs and amounts come from that fresh state.
 */
export async function executeMirror(railIn: SaucerSwapRail, plan: RailPlan, decisionId: string, opts: ExecOpts = {}): Promise<MirrorExecution> {
  let rail = railIn;
  if (opts.via === 'direct') rail = railIn.via(undefined);
  else if (opts.via === 'agentkit') {
    let route = opts.agentKit;
    if (!route) {
      // Loaded on demand so read-only users of this module (verify, API) do not load the Agent Kit.
      const { AgentKitRoute } = await import('../adapters/agentkit/route.ts');
      route = new AgentKitRoute({ exec: railIn.exec, hotId: railIn.hotId, hotEvm: railIn.hotEvm, policy: opts.policy ?? DEFAULT_POLICY });
    }
    rail = railIn.via(route);
  }
  const via = rail.routeName;
  const name = opts.stepName ?? ((k: string) => `mirror_${k}`);
  const log = opts.log ?? (() => {});
  const outcomes: StepOutcome[] = [];
  const txIds: string[] = [];
  const slip = BigInt(Math.max(0, Math.min(9_999, Math.round(plan.slippageBps))));
  let failed = false;

  const record = (kind: string, o: TxOutcome, extra: Record<string, unknown> = {}): void => {
    const step = name(kind);
    appendEvidence(step, o, { decisionId, txKind: kind, ...extra, ...(via !== 'direct' ? { via } : {}), ...(opts.evidenceExtra ?? {}) }, opts.evidenceFile);
    const so: StepOutcome = { step, txId: o.txId, hashscan: o.hashscan, status: o.status };
    if (o.gasUsed !== undefined) so.gasUsed = o.gasUsed;
    if (o.feeTinybar !== undefined) so.feeHbar = o.feeTinybar / 1e8;
    if (o.status !== 'SUCCESS' && o.errorMessage) so.error = o.errorMessage;
    outcomes.push(so);
    txIds.push(o.txId);
    log(`  ${o.status.padEnd(10)} ${step.padEnd(26)} gas=${o.gasUsed ?? '-'} fee=${o.feeTinybar ? (o.feeTinybar / 1e8).toFixed(4) : '-'} HBAR  ${o.hashscan}`);
    if (o.status !== 'SUCCESS') throw new StepFailed(`${step} failed: ${o.status} ${o.errorMessage ?? ''}`);
  };
  const approve = async (tokenId: string, spender: string, amount: bigint): Promise<void> => {
    const o = await rail.ensureAllowance(tokenId, spender, amount, decisionId);
    if (o) {
      record('approve', o, { tokenId, spender, amount });
      await waitAllowance(rail, tokenId, spender, amount);
    }
  };
  /** HBAR fees still ahead from step index i (kept out of amounts so the reserve survives). */
  const feesFrom = (i: number): number => plan.steps.slice(i).reduce((s, st) => s + stepFeeHbar(st), 0);

  for (let i = 0; i < plan.steps.length && !failed; i++) {
    const st = plan.steps[i]!;
    try {
      switch (st.kind) {
        case 'v2-exit': {
          const x = await rail.v2Exit(st.serial, st.liquidity, decisionId, Number(slip));
          record('v2_exit', x.outcome, { serial: st.serial, liquidity: st.liquidity, expected: x.expected });
          break;
        }
        case 'v2-burn': {
          const o = await rail.v2Burn(st.serial, decisionId); // NFT allowance is submitted inside (recorded in the DB)
          record('v2_burn', o, { serial: st.serial });
          break;
        }
        case 'v1-remove': {
          const b = await rail.balances();
          const lp = b.v1Lp < st.lp ? b.v1Lp : st.lp;
          if (lp <= 0n) throw new StepFailed('v1-remove: no V1 LP balance');
          const o = await rail.v1Remove(lp, Number(slip), decisionId); // LP allowance submitted inside
          record('v1_remove', o, { lp });
          break;
        }
        case 'swap': {
          const b = await rail.balances();
          await rail.v2Pool(); // fresh pool read right before the swap (quote below is fresh too)
          const reserve = plan.gasReserveHbar + feesFrom(i);
          if (st.direction === 'hbar->usdc') {
            const avail = toHbar(b.hbarTinybar) - reserve;
            const amountIn = hbarRaw(Math.min(st.amountIn, avail));
            if (amountIn <= 0n) throw new StepFailed(`swap: no spendable HBAR above the reserve (${fmt(reserve, 2)} HBAR)`);
            const quote = await rail.v2QuoteExactIn(TESTNET.tokens.WHBAR.evm, TESTNET.tokens.USDC.evm, amountIn);
            const minOut = (quote * (10_000n - slip)) / 10_000n;
            if (minOut <= 0n) throw new StepFailed('swap: quoted minOut is 0');
            const o = await rail.v2SwapHbarForUsdc(amountIn, minOut, decisionId, Number(slip));
            record('v2_swap_hbar_usdc', o, { hbarIn: amountIn, quotedUsdc: quote, minOut });
          } else {
            const amountIn = usdcRaw(Math.min(st.amountIn, toUsdc(b.usdc)));
            if (amountIn <= 0n) throw new StepFailed('swap: no USDC to swap');
            const quote = await rail.v2QuoteExactIn(TESTNET.tokens.USDC.evm, TESTNET.tokens.WHBAR.evm, amountIn);
            const minOut = (quote * (10_000n - slip)) / 10_000n;
            if (minOut <= 0n) throw new StepFailed('swap: quoted minOut is 0');
            await approve(USDC_ID, ROUTER_V2, amountIn);
            const o = await rail.v2SwapUsdcForHbar(amountIn, minOut, decisionId, Number(slip));
            record('v2_swap_usdc_hbar', o, { usdcIn: amountIn, quotedHbar: quote, minOut });
          }
          break;
        }
        case 'v2-mint': {
          const b = await rail.balances();
          const { state, pool } = await rail.v2Pool();
          const reserve = plan.gasReserveHbar + feesFrom(i);
          // Allow +0.5% over the plan so the ratio-limited mint deploys ≈ the intended value.
          const a0 = Math.min(st.amount0 * 1.005, toUsdc(b.usdc));
          const a1 = Math.min(st.amount1 * 1.005, Math.max(0, toHbar(b.hbarTinybar) - reserve));
          const q = rail.quote(pool, st.tickLower, st.tickUpper, usdcRaw(a0), hbarRaw(a1), Number(slip));
          if (q.liquidity === '0' || (q.amount0Desired === 0n && q.amount1Desired === 0n)) {
            throw new StepFailed(`v2-mint: zero liquidity at tick ${state.tick} for [${st.tickLower},${st.tickUpper}] with ${fmt(a0, 2)} USDC / ${fmt(a1, 2)} HBAR`);
          }
          await approve(USDC_ID, NPM, q.amount0Desired);
          const m = await rail.v2Mint(q, decisionId, { slippageBps: Number(slip) });
          record('v2_mint', m.outcome, { tick: state.tick, tickLower: q.tickLower, tickUpper: q.tickUpper, serial: m.serial, liquidity: m.liquidity, amount0: m.amount0, amount1: m.amount1 });
          break;
        }
        case 'v1-add': {
          const b = await rail.balances();
          const pair = await rail.reads.cpPool();
          const reserve = plan.gasReserveHbar + feesFrom(i);
          const availHbar = Math.max(0, toHbar(b.hbarTinybar) - reserve);
          const S1 = pair.priceUsdPerHbar;
          const pay = 1 + Number(slip) / 10_000;
          const usdc = Math.min(st.usdc, toUsdc(b.usdc), (availHbar / pay) * S1);
          const amt = usdcRaw(usdc);
          if (amt <= 0n) throw new StepFailed('v1-add: nothing to add');
          await approve(USDC_ID, ROUTER_V1, amt);
          const o = await rail.v1Add(amt, Number(slip), decisionId);
          record('v1_add', o, { usdc: amt, S1 });
          break;
        }
      }
    } catch (err) {
      failed = true;
      if (!(err instanceof StepFailed)) {
        // Thrown before a tx outcome existed (e.g. a read or an approval that threw).
        // An Agent Kit tool error may carry the id of a submitted transaction whose outcome is unknown: keep it on
        // the step for the operator (its actions row stays 'unknown' until reconciled), but, like the direct path,
        // do not list it among the executed txIds.
        const unknownTx = (err as { transactionId?: unknown } | null)?.transactionId;
        const txId = typeof unknownTx === 'string' ? unknownTx : '';
        outcomes.push({ step: name(st.kind.replace('-', '_')), txId, hashscan: '', status: 'ERROR', error: err instanceof Error ? err.message : String(err) });
      } else if (!outcomes.length || outcomes[outcomes.length - 1]!.status === 'SUCCESS') {
        outcomes.push({ step: name(st.kind.replace('-', '_')), txId: '', hashscan: '', status: 'ERROR', error: err.message });
      }
      log(`  ERROR      ${st.kind}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let after: RailSnapshot | null = null;
  try {
    after = await railSnapshot(rail);
  } catch {
    after = null;
  }
  const anySuccess = outcomes.some((o) => o.status === 'SUCCESS');
  const status: MirrorExecution['status'] = !failed ? 'executed' : anySuccess ? 'partial' : 'failed';
  return { status, via, txIds, outcomes, after };
}
