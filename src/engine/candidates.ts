/**
 * Candidate generation and target states. Every non-HOLD candidate starts from the book's total holdings
 * (positions exited, uncollected fees moved to idle), deploys a fraction of the deployable NAV
 * (NAV − reserveFloorUsd) into one position, keeps the rest idle, and pays transition costs from idle
 * USDC first, then idle HBAR.
 */
import { holdingsOf, liquidityForCapital, liquidityV1ForCapital, navUsd, valueV1, valueV2 } from './clmm.ts';
import type { BookState, Candidate, CostModel, EngineParams } from './contract.ts';
import { type CostItem, DEFAULT_COSTS, transitionCost } from './costs.ts';

/** Range orders start this far beyond S so the position is strictly single-sided after tick rounding. */
export const RANGE_ORDER_GAP = 0.001;
/** Range orders need at least this much (USD) of the token on the needed side. */
export const MIN_RANGE_ORDER_TOKEN_USD = 1;
/** Deploy candidates with less capital than this are infeasible. */
export const MIN_DEPLOY_USD = 1;
/** When costs would not fit in the idle remainder, the deployed capital is reduced to leave cost × this margin idle. */
export const COST_MARGIN = 1.02;

export interface TargetResult {
  /** The book right after executing the candidate (costs deducted). Unchanged book if infeasible. */
  state: BookState;
  costUsd: number;
  costItems: CostItem[];
  feasible: boolean;
  reason?: string;
  /** USD value placed into the new position at S. */
  deployedUsd: number;
  /** Rebalancing swap notional (0 if none). */
  swapUsd: number;
}

function pctId(f: number): string {
  return String(Math.round(f * 100));
}

function widthId(w: number): string {
  return String(Number((w * 100).toFixed(4)));
}

function fmt(n: number, dp = 2): string {
  return n.toFixed(dp);
}

export function cloneBook(book: BookState): BookState {
  const out: BookState = {
    ts: book.ts,
    hbar: book.hbar,
    usdc: book.usdc,
    feesHbar: book.feesHbar,
    feesUsdc: book.feesUsdc,
    costsUsd: book.costsUsd,
  };
  if (book.v2) out.v2 = { ...book.v2 };
  if (book.v1) out.v1 = { ...book.v1 };
  return out;
}

function hasPosition(book: BookState): boolean {
  return (book.v2 !== undefined && book.v2.L > 0) || (book.v1 !== undefined && book.v1.L > 0);
}

function positionsValue(book: BookState, S: number): number {
  let v = 0;
  if (book.v2 && book.v2.L > 0) v += valueV2(book.v2, S);
  if (book.v1 && book.v1.L > 0) v += valueV1(book.v1, S);
  return v;
}

export function describeBook(book: BookState, S: number): string {
  const parts: string[] = [];
  if (book.v2 && book.v2.L > 0) {
    const where = S <= book.v2.Sa ? 'below range, all HBAR' : S >= book.v2.Sb ? 'above range, all USDC' : 'in range';
    parts.push(`V2 [${fmt(book.v2.Sa, 6)}, ${fmt(book.v2.Sb, 6)}] $${fmt(valueV2(book.v2, S))} (${where})`);
  }
  if (book.v1 && book.v1.L > 0) parts.push(`V1 full range $${fmt(valueV1(book.v1, S))}`);
  parts.push(`idle ${fmt(book.hbar)} HBAR + ${fmt(book.usdc)} USDC`);
  if (book.feesHbar > 0 || book.feesUsdc > 0) parts.push(`fees ${fmt(book.feesHbar, 4)} HBAR + ${fmt(book.feesUsdc, 4)} USDC`);
  return `Keep the current book: ${parts.join('; ')}; NAV $${fmt(navUsd(book, S))}`;
}

function validateParams(params: EngineParams): void {
  for (const f of params.deployFractions) if (!(f > 0 && f <= 1)) throw new Error(`deployFraction must be in (0,1], got ${f}`);
  for (const w of params.widths) if (!(w > 0 && w < 1)) throw new Error(`width must be in (0,1), got ${w}`);
  if (!(params.rangeOrderWidthPct > RANGE_ORDER_GAP && params.rangeOrderWidthPct < 1)) throw new Error(`rangeOrderWidthPct must be in (${RANGE_ORDER_GAP},1), got ${params.rangeOrderWidthPct}`);
}

/**
 * Candidate list: HOLD first, RESERVE (only with an open position), V1_FULL_F{pct}, V2_W{w}_F{pct}
 * (widths × deployFractions), then range orders V2_RO_SELL_F{pct} / V2_RO_BUY_F{pct}.
 */
export function buildCandidates(book: BookState, S: number, params: EngineParams): Candidate[] {
  validateParams(params);
  const nav = navUsd(book, S);
  const deployable = Math.max(0, nav - params.reserveFloorUsd);
  const currentFraction = deployable > 0 ? Math.min(1, positionsValue(book, S) / deployable) : 0;
  const out: Candidate[] = [{ id: 'HOLD', kind: 'HOLD', deployFraction: currentFraction, description: describeBook(book, S) }];

  if (hasPosition(book)) {
    out.push({ id: 'RESERVE', kind: 'RESERVE', deployFraction: 0, description: 'Exit all positions and collect fees; hold idle HBAR + USDC' });
  }
  for (const f of params.deployFractions) {
    out.push({ id: `V1_FULL_F${pctId(f)}`, kind: 'V1_FULL', deployFraction: f, description: `V1 full-range LP with ${pctId(f)}% of deployable NAV` });
  }
  for (const w of params.widths) {
    for (const f of params.deployFractions) {
      out.push({
        id: `V2_W${widthId(w)}_F${pctId(f)}`,
        kind: 'V2_RANGE',
        widthPct: w,
        deployFraction: f,
        description: `V2 ±${widthId(w)}% range around S with ${pctId(f)}% of deployable NAV`,
      });
    }
  }
  const ro = params.rangeOrderWidthPct;
  for (const f of params.deployFractions) {
    out.push({
      id: `V2_RO_SELL_F${pctId(f)}`,
      kind: 'V2_RANGE_ORDER',
      side: 'sell-hbar-above',
      widthPct: ro,
      deployFraction: f,
      description: `Range order selling HBAR in [S·${fmt(1 + RANGE_ORDER_GAP, 3)}, S·${fmt(1 + ro, 3)}] with up to ${pctId(f)}% of deployable NAV (HBAR only)`,
    });
  }
  for (const f of params.deployFractions) {
    out.push({
      id: `V2_RO_BUY_F${pctId(f)}`,
      kind: 'V2_RANGE_ORDER',
      side: 'buy-hbar-below',
      widthPct: ro,
      deployFraction: f,
      description: `Range order buying HBAR in [S·${fmt(1 - ro, 3)}, S·${fmt(1 - RANGE_ORDER_GAP, 3)}] with up to ${pctId(f)}% of deployable USDC`,
    });
  }
  return out;
}

interface Built {
  pre: BookState; // target before costs
  deployedUsd: number;
}

type BuildResult = { ok: true; built: Built } | { ok: false; reason: string };

/** Idle tokens left after taking (px, py) out of (X, Y), swapping the shortfall at S (value-preserving). */
function idleAfter(X: number, Y: number, px: number, py: number, S: number): { hbar: number; usdc: number } | null {
  let hx = X - px;
  let hy = Y - py;
  if (hx < 0) {
    hy += hx * S;
    hx = 0;
  }
  if (hy < 0) {
    hx += hy / S;
    hy = 0;
  }
  const tol = 1e-9 * Math.max(1, X * S + Y);
  if (hx * S < -tol || hy < -tol) return null;
  return { hbar: Math.max(0, hx), usdc: Math.max(0, hy) };
}

function buildTarget(c: Candidate, base: BookState, S: number, D: number, params: EngineParams): BuildResult {
  const X = base.hbar;
  const Y = base.usdc;
  if (c.kind === 'RESERVE') return { ok: true, built: { pre: base, deployedUsd: 0 } };

  if (c.kind === 'V1_FULL' || c.kind === 'V2_RANGE') {
    if (D < MIN_DEPLOY_USD) return { ok: false, reason: `deployable capital $${fmt(D)} < $${MIN_DEPLOY_USD}` };
    let pos: { L: number; x: number; y: number };
    const pre: BookState = { ...base };
    if (c.kind === 'V1_FULL') {
      pos = liquidityV1ForCapital(S, D);
      pre.v1 = { L: pos.L };
    } else {
      const w = c.widthPct;
      if (w === undefined || !(w > 0 && w < 1)) return { ok: false, reason: `invalid width ${String(w)}` };
      const Sa = S * (1 - w);
      const Sb = S * (1 + w);
      pos = liquidityForCapital(S, Sa, Sb, D);
      pre.v2 = { Sa, Sb, L: pos.L };
    }
    const idle = idleAfter(X, Y, pos.x, pos.y, S);
    if (!idle) return { ok: false, reason: 'insufficient holdings for the position' };
    pre.hbar = idle.hbar;
    pre.usdc = idle.usdc;
    return { ok: true, built: { pre, deployedUsd: D } };
  }

  if (c.kind === 'V2_RANGE_ORDER') {
    const w = c.widthPct ?? params.rangeOrderWidthPct;
    if (!(w > RANGE_ORDER_GAP && w < 1)) return { ok: false, reason: `invalid range-order width ${w}` };
    const sell = c.side === 'sell-hbar-above';
    const tokenUsd = sell ? X * S : Y;
    if (tokenUsd < MIN_RANGE_ORDER_TOKEN_USD) {
      return { ok: false, reason: sell ? `no HBAR to sell (HBAR value $${fmt(tokenUsd)} < $${MIN_RANGE_ORDER_TOKEN_USD})` : `no USDC to buy with (USDC $${fmt(tokenUsd)} < $${MIN_RANGE_ORDER_TOKEN_USD})` };
    }
    const capital = Math.min(D, tokenUsd);
    if (capital < MIN_DEPLOY_USD) return { ok: false, reason: `deployable capital $${fmt(capital)} < $${MIN_DEPLOY_USD}` };
    const Sa = sell ? S * (1 + RANGE_ORDER_GAP) : S * (1 - w);
    const Sb = sell ? S * (1 + w) : S * (1 - RANGE_ORDER_GAP);
    const pos = liquidityForCapital(S, Sa, Sb, capital);
    const pre: BookState = { ...base, v2: { Sa, Sb, L: pos.L } };
    if (sell) pre.hbar = Math.max(0, X - pos.x);
    else pre.usdc = Math.max(0, Y - pos.y);
    return { ok: true, built: { pre, deployedUsd: capital } };
  }

  return { ok: false, reason: `unsupported candidate kind ${c.kind}` };
}

/** Pay `costUsd` from idle USDC first, then idle HBAR (valued at S). Returns false if idle is insufficient. */
function deductCosts(state: BookState, costUsd: number, S: number): boolean {
  if (costUsd <= 0) return true;
  if (state.usdc >= costUsd) {
    state.usdc -= costUsd;
  } else {
    const remUsd = costUsd - state.usdc;
    const needHbar = remUsd / S;
    if (state.hbar < needHbar * (1 - 1e-12)) return false;
    state.usdc = 0;
    state.hbar = Math.max(0, state.hbar - needHbar);
  }
  state.costsUsd += costUsd;
  return true;
}

/**
 * The book right after executing `candidate` at price S, with transition costs deducted.
 * Deployable = (NAV − reserveFloorUsd) · deployFraction; if the idle remainder could not pay the
 * transition costs, the deployed capital is reduced so that cost × COST_MARGIN stays idle.
 */
export function targetStateFor(
  candidate: Candidate,
  book: BookState,
  S: number,
  params: EngineParams,
  costs: CostModel = DEFAULT_COSTS,
  hbarUsd: number = S,
): TargetResult {
  if (candidate.kind === 'HOLD') {
    return { state: cloneBook(book), costUsd: 0, costItems: [], feasible: true, deployedUsd: positionsValue(book, S), swapUsd: 0 };
  }
  const infeasible = (reason: string, costUsd = 0, costItems: CostItem[] = []): TargetResult => ({
    state: cloneBook(book),
    costUsd,
    costItems,
    feasible: false,
    reason,
    deployedUsd: 0,
    swapUsd: 0,
  });

  const h = holdingsOf(book, S);
  const base: BookState = { ts: book.ts, hbar: h.x, usdc: h.y, feesHbar: 0, feesUsdc: 0, costsUsd: book.costsUsd };
  const nav = h.x * S + h.y;
  const D0 = Math.max(0, nav - params.reserveFloorUsd) * candidate.deployFraction;

  let res = buildTarget(candidate, base, S, D0, params);
  if (!res.ok) return infeasible(res.reason);
  let cost = transitionCost(book, res.built.pre, S, costs, hbarUsd);
  const idleUsd = (b: BookState) => b.hbar * S + b.usdc;

  if (idleUsd(res.built.pre) < cost.usd && candidate.kind !== 'RESERVE') {
    const D1 = Math.min(D0, nav - cost.usd * COST_MARGIN);
    if (!(D1 > 0)) return infeasible(`NAV $${fmt(nav)} cannot cover transition costs $${fmt(cost.usd)}`, cost.usd, cost.items);
    res = buildTarget(candidate, base, S, D1, params);
    if (!res.ok) return infeasible(res.reason, cost.usd, cost.items);
    cost = transitionCost(book, res.built.pre, S, costs, hbarUsd);
  }

  const state = cloneBook(res.built.pre);
  if (!deductCosts(state, cost.usd, S)) {
    return infeasible(`idle $${fmt(idleUsd(res.built.pre))} cannot pay transition costs $${fmt(cost.usd)}`, cost.usd, cost.items);
  }
  return { state, costUsd: cost.usd, costItems: cost.items, feasible: true, deployedUsd: res.built.deployedUsd, swapUsd: cost.swapUsd };
}
