/**
 * AGENT MODE target construction (engine earn-1.1.0, research/17 §3.1): TargetSpec → the pot right after execution.
 *
 * Semantics (src/agentic/contract.ts TargetSpec):
 *   - ≤ 3 legs, ≤ 1 per pool; V2 legs: widthPct ∈ WIDTHS_PCT, band P·(1 ± w/100) centred on the current pool price
 *     (S for v2:9, R for v2:2), ticks rounded OUTWARD to the pool tick spacing (src/data/pools.ts tickFromS/sFromTick);
 *     V1 legs: widthPct null, full range, staked in the farm when the farm pays; fracNav ∈ (0, MAX_LEG_FRAC_NAV].
 *   - Leg value = fracNav · NAV (NAV of the current pot at decision prices, before costs).
 *   - An existing V2 position with the same band (±1 tick on both edges) and size (±2%) is kept untouched; an existing
 *     V1 position of the same size (±2%) keeps its LP (only the farm stake follows the farm). Everything else is exited.
 *   - Tokens: idle + exited positions. `accrued` (uncollected fees, LARI receivables) is NOT spendable and is kept as is.
 *   - Minimal swaps at mid prices: ONE pool-2 swap for the net SAUCE need (buy with HBAR; leftover SAUCE → HBAR), then
 *     ONE pool-9 swap for the net HBAR/USDC shortfall. Fee + impact are costs (pool 2: exact CLMM impact over the
 *     pool-2 profile; pool 9: base fee + linear impact), as in src/engine/costs.ts and src/earn/costs.ts.
 *   - All costs (gas at hbarUsd = opts.hbarUsd ?? S, fee + impact at mid) are paid from idle USDC first, then idle HBAR
 *     at S (src/engine/candidates.ts deductCosts semantics). INSUFFICIENT_FUNDS when the legs + costs cannot be funded.
 *   - Remaining idle HBAR stays natively staked when pot.stakeIdleHbar (the flag is kept).
 */
import { amountsV1, amountsV2, liquidityForCapital, liquidityV1ForCapital } from '../../engine/clmm.ts';
import { MIN_DEPLOY_USD } from '../../engine/candidates.ts';
import { MIN_SWAP_USD, swapFeeAndImpactUsd } from '../../engine/costs.ts';
import { getPool, sFromTick, tickFromS } from '../../data/pools.ts';
import { MAX_LEG_FRAC_NAV, WIDTHS_PCT, type BuildTarget, type BuildTargetOptions, type BuildTargetResult, type TargetLeg, type TargetSpec, type WidthPct } from '../../agentic/contract.ts';
import { POOL_FAMILY, type AssetAmounts, type EarnCostModel, type IncentiveStream, type PoolKey, type PoolPosition, type PortfolioMarket, type PortfolioState, type V1Position, type V2PoolKey, type V2Position } from '../contract.ts';
import { clmmBuyBaseExactOut, clmmSellBaseExactIn, type CostItem, DEFAULT_EARN_COSTS, type ProfileArrays, profileArrays } from '../costs.ts';
import { holdingsOf, navUsd, positionAmounts, valueUsd } from '../portfolio.ts';

export const KEEP_SIZE_TOL = 0.02;
export const KEEP_TICK_TOL = 1;
const V2_POOLS: readonly V2PoolKey[] = ['v2:9', 'v2:2'];
const ALL_POOLS: readonly PoolKey[] = ['v2:9', 'v2:2', 'v1:160', 'v1:156'];

export function isV2Pool(pool: PoolKey): pool is V2PoolKey {
  return pool === 'v2:9' || pool === 'v2:2';
}

/** Current price of a pool in its own P units. */
export function poolPrice(pool: PoolKey, market: PortfolioMarket): number {
  return POOL_FAMILY[pool] === 'HU' ? market.base.S : market.R;
}

/** USD per unit of the pool's quote token (pool 9 / 160: USDC; pool 2 / 156: HBAR). */
function quoteUsd(pool: PoolKey, market: PortfolioMarket): number {
  return POOL_FAMILY[pool] === 'HU' ? 1 : market.base.S;
}

function farmPays(streams: readonly IncentiveStream[]): boolean {
  return streams.some((s) => Number.isFinite(s.ratePerSec) && s.ratePerSec > 0);
}

export function poolHasFarm(pool: PoolKey, market: PortfolioMarket): boolean {
  if (pool === 'v1:156') return farmPays(market.v156.incentives);
  if (pool === 'v1:160') return farmPays(market.v160.incentives);
  return false;
}

// ───────────────────────────── realizable bands ─────────────────────────────

export interface RealizedBand {
  Pa: number;
  Pb: number;
  tickLower: number;
  tickUpper: number;
  spacing: number;
}

/**
 * Band P·(1 ± w/100) with both ticks rounded outward to the pool spacing (whatever the pool orientation).
 * Returns a reason string when not realizable (rounding moves an edge by more than one spacing, degenerate band,
 * or the current price outside the realized band).
 */
export function realizableBand(pool: V2PoolKey, P: number, widthPct: number): RealizedBand | string {
  if (!(P > 0) || !Number.isFinite(P)) return `invalid price ${P} for ${pool}`;
  if (!(widthPct > 0 && widthPct < 100)) return `invalid width ${widthPct}`;
  const meta = getPool(pool);
  const spacing = meta.tickSpacing ?? 0;
  if (!(spacing > 0)) return `pool ${pool} has no tick spacing`;
  const w = widthPct / 100;
  const ta = tickFromS(meta, P * (1 - w));
  const tb = tickFromS(meta, P * (1 + w));
  const lo = Math.min(ta, tb);
  const hi = Math.max(ta, tb);
  const snap = (t: number) => (Math.abs(t - Math.round(t)) < 1e-9 ? Math.round(t) : t);
  const tickLower = Math.floor(snap(lo) / spacing) * spacing;
  const tickUpper = Math.ceil(snap(hi) / spacing) * spacing;
  if (lo - tickLower > spacing + 1e-9 || tickUpper - hi > spacing + 1e-9) return `rounding moves a band edge by more than one tick spacing (${spacing})`;
  if (!(tickUpper - tickLower >= spacing)) return `band narrower than one tick spacing (${spacing})`;
  const pa = sFromTick(meta, tickLower);
  const pb = sFromTick(meta, tickUpper);
  const Pa = Math.min(pa, pb);
  const Pb = Math.max(pa, pb);
  const tP = tickFromS(meta, P);
  if (!(tP >= tickLower && tP < tickUpper)) return 'current price outside the realized band';
  return { Pa, Pb, tickLower, tickUpper, spacing };
}

function bandTicks(pool: V2PoolKey, Pa: number, Pb: number): { lo: number; hi: number } {
  const meta = getPool(pool);
  const a = tickFromS(meta, Pa);
  const b = tickFromS(meta, Pb);
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

// ───────────────────────────── spec checks ─────────────────────────────

/** Structural validity of a spec (shape, enums, bounds). Returns reasons (empty = valid). */
export function specProblems(spec: TargetSpec): string[] {
  const out: string[] = [];
  if (!spec || !Array.isArray(spec.legs)) return ['legs must be an array'];
  if (spec.legs.length > 3) out.push(`at most 3 legs (got ${spec.legs.length})`);
  const seen = new Set<string>();
  for (const leg of spec.legs) {
    if (!leg || !ALL_POOLS.includes(leg.pool)) {
      out.push(`unknown pool ${String(leg?.pool)}`);
      continue;
    }
    if (seen.has(leg.pool)) out.push(`duplicate leg for ${leg.pool}`);
    seen.add(leg.pool);
    if (!(typeof leg.fracNav === 'number' && leg.fracNav > 0 && leg.fracNav <= MAX_LEG_FRAC_NAV + 1e-12)) out.push(`${leg.pool}: fracNav must be in (0, ${MAX_LEG_FRAC_NAV}]`);
    if (isV2Pool(leg.pool)) {
      if (leg.widthPct === null || !(WIDTHS_PCT as readonly number[]).includes(leg.widthPct)) out.push(`${leg.pool}: widthPct must be one of ${WIDTHS_PCT.join(', ')}`);
    } else if (leg.widthPct !== null) {
      out.push(`${leg.pool}: V1 legs take widthPct null`);
    }
  }
  const u = spec.idleUsdShare;
  if (u !== undefined && u !== null && !(typeof u === 'number' && Number.isFinite(u) && u >= 0 && u <= 1)) out.push('idleUsdShare must be null or in [0, 1]');
  return out;
}

// ───────────────────────────── build ─────────────────────────────

export interface BuildTargetDeps {
  costs?: EarnCostModel;
}

function findPos(pot: PortfolioState, pool: PoolKey): PoolPosition | undefined {
  return pot.positions.find((p) => p.pool === pool && p.L > 0);
}

function holdsSauce(pot: PortfolioState): boolean {
  return pot.idle.SAUCE > 0 || pot.accrued.SAUCE > 0 || pot.positions.some((p) => p.L > 0 && POOL_FAMILY[p.pool] === 'SH');
}

function addTo(a: AssetAmounts, b: AssetAmounts, sign = 1): void {
  a.USDC += sign * b.USDC;
  a.HBAR += sign * b.HBAR;
  a.SAUCE += sign * b.SAUCE;
}

/** Amounts a (new) position holds, in pot assets. */
function newPosAmounts(pos: PoolPosition, market: PortfolioMarket): AssetAmounts {
  return positionAmounts(pos, market.base.S, market.R);
}

const LABEL: Record<PoolKey, string> = { 'v2:9': 'pool-9', 'v2:2': 'pool-2', 'v1:160': 'V1 160', 'v1:156': 'V1 156' };

/** Build with an explicit cost model (the exported `buildTarget` uses DEFAULT_EARN_COSTS). */
export function buildTargetWith(costs: EarnCostModel, pot: PortfolioState, spec: TargetSpec, market: PortfolioMarket, opts: BuildTargetOptions = {}): BuildTargetResult {
  const problems = specProblems(spec);
  if (problems.length > 0) return { ok: false, code: 'NOT_REALIZABLE', reason: problems.join('; ') };
  const S = market.base.S;
  const R = market.R;
  if (!(S > 0) || !(R > 0)) return { ok: false, code: 'NOT_REALIZABLE', reason: 'invalid market prices' };
  const hbarUsd = opts.hbarUsd ?? S;
  const nav = navUsd(pot, S, R);
  if (!(nav > 0)) return { ok: false, code: 'INSUFFICIENT_FUNDS', reason: 'pot NAV is zero' };

  const items: CostItem[] = [];
  const gas = (label: string, hbar: number) => items.push({ label, hbar, usd: hbar * hbarUsd });
  const kept: PoolKey[] = [];
  const positions: PoolPosition[] = [];
  const bal: AssetAmounts = { ...pot.idle };
  let touchesSauce = false;
  const legByPool = new Map<PoolKey, TargetLeg>(spec.legs.map((l) => [l.pool, l]));

  for (const pool of ALL_POOLS) {
    const cur = findPos(pot, pool);
    const leg = legByPool.get(pool);
    // opts.keep: a listed pool's current position stays exactly as it is (standing-rule fires keep the other legs)
    if (cur && leg && opts.keep?.includes(pool)) {
      kept.push(pool);
      positions.push({ ...cur });
      continue;
    }
    const targetUsd = leg ? leg.fracNav * nav : 0;
    if (leg && targetUsd < MIN_DEPLOY_USD) return { ok: false, code: 'NOT_REALIZABLE', reason: `${pool}: leg value $${targetUsd.toFixed(2)} < $${MIN_DEPLOY_USD}` };
    const P = poolPrice(pool, market);
    const curUsd = cur ? valueUsd(positionAmounts(cur, S, R), S, R) : 0;
    const sizeSame = cur !== undefined && Math.abs(curUsd - targetUsd) <= KEEP_SIZE_TOL * targetUsd;

    if (isV2Pool(pool)) {
      let band: RealizedBand | undefined;
      if (leg) {
        const b = realizableBand(pool, P, leg.widthPct as number);
        if (typeof b === 'string') return { ok: false, code: 'NOT_REALIZABLE', reason: `${pool}: ${b}` };
        band = b;
      }
      if (cur && cur.kind === 'V2' && band && sizeSame) {
        const t = bandTicks(pool, cur.Pa, cur.Pb);
        if (Math.abs(t.lo - band.tickLower) <= KEEP_TICK_TOL + 1e-9 && Math.abs(t.hi - band.tickUpper) <= KEEP_TICK_TOL + 1e-9) {
          kept.push(pool);
          positions.push({ ...cur });
          continue;
        }
      }
      if (cur) {
        gas(`${LABEL[pool]} V2 exit (decrease + collect + unwrap)`, costs.base.hbar.v2Exit);
        addTo(bal, positionAmounts(cur, S, R));
      }
      if (leg && band) {
        const cap = liquidityForCapital(P, band.Pa, band.Pb, targetUsd / quoteUsd(pool, market));
        const pos: V2Position = { pool, kind: 'V2', Pa: band.Pa, Pb: band.Pb, L: cap.L };
        positions.push(pos);
        const amt = newPosAmounts(pos, market);
        addTo(bal, amt, -1);
        gas(`${LABEL[pool]} V2 mint`, costs.base.hbar.v2Mint);
        gas(`${LABEL[pool]} V2 protocol mint fee`, costs.base.hbar.v2MintFee);
        if (pool === 'v2:9' && amt.USDC > 0) gas('USDC approval (V2 mint)', costs.base.hbar.approve);
        if (pool === 'v2:2' && amt.SAUCE > 0) {
          gas('SAUCE approval (V2 mint)', costs.base.hbar.approve);
          touchesSauce = true;
        }
      }
      continue;
    }

    // V1 pools (fungible LP): keep the LP when the size matches; the stake follows the farm.
    const stakeTarget = leg !== undefined && poolHasFarm(pool, market);
    const curV1 = cur && cur.kind === 'V1' ? cur : undefined;
    const curStaked = curV1?.staked === true;
    let L = 0;
    if (leg) L = sizeSame && curV1 ? curV1.L : liquidityV1ForCapital(P, targetUsd / quoteUsd(pool, market)).L;
    const l0 = curV1?.L ?? 0;
    const lChanges = Math.abs(L - l0) > 1e-12 * Math.max(L, l0);
    if (curStaked && (lChanges || !stakeTarget)) gas(`${LABEL[pool]} farm withdraw (assumed gas)`, costs.hbar.farmWithdraw);
    if (lChanges) {
      if (L > l0) {
        gas(`${LABEL[pool]} add liquidity`, costs.base.hbar.v1Add);
        gas(pool === 'v1:160' ? 'USDC approval (V1 add)' : 'SAUCE approval (V1 add)', costs.base.hbar.approve);
        if (pool === 'v1:156') touchesSauce = true;
      } else {
        gas(`${LABEL[pool]} remove liquidity`, costs.base.hbar.v1Remove);
        gas('LP-token approval (V1 remove)', costs.base.hbar.approve);
      }
      const dAmt = { ...amountsV1({ L: Math.abs(L - l0) }, P) };
      const asAssets: AssetAmounts = POOL_FAMILY[pool] === 'HU' ? { USDC: dAmt.y, HBAR: dAmt.x, SAUCE: 0 } : { USDC: 0, HBAR: dAmt.y, SAUCE: dAmt.x };
      addTo(bal, asAssets, L > l0 ? -1 : 1);
    }
    if (stakeTarget && L > 0 && (lChanges || !curStaked)) {
      gas(`${LABEL[pool]} farm deposit (assumed gas)`, costs.hbar.farmDeposit);
      gas('LP-token approval (farm deposit)', costs.base.hbar.approve);
    }
    if (L > 0) {
      const pos: V1Position = { pool: pool as V1Position['pool'], kind: 'V1', L, staked: stakeTarget };
      positions.push(pos);
      if (!lChanges && curV1 && curStaked === stakeTarget) kept.push(pool);
    }
  }

  // One pool-2 swap for the net SAUCE need (buy with HBAR) or the leftover SAUCE (→ HBAR).
  const p2: ProfileArrays = profileArrays(market.p2.liquidityProfile);
  const dSauce = -bal.SAUCE; // > 0: SAUCE to buy
  if (Math.abs(dSauce) * R * S > MIN_SWAP_USD) {
    const sw = dSauce > 0 ? clmmBuyBaseExactOut(p2, R, dSauce, costs.p2SwapFeeRate, market.p2.lScale) : clmmSellBaseExactIn(p2, R, -dSauce, costs.p2SwapFeeRate, market.p2.lScale);
    if (!sw.ok) return { ok: false, code: 'NOT_REALIZABLE', reason: 'pool-2 liquidity profile cannot fill the SAUCE swap' };
    const swapUsd = Math.abs(dSauce) * R * S;
    items.push({
      label: `pool-2 swap ($${swapUsd.toFixed(2)} ${dSauce > 0 ? 'HBAR→SAUCE' : 'SAUCE→HBAR'}, fee + impact ${((sw.costQuote / (Math.abs(dSauce) * R)) * 1e4).toFixed(1)} bp)`,
      hbar: costs.base.hbar.swap,
      usd: costs.base.hbar.swap * hbarUsd + sw.costQuote * S,
    });
    if (dSauce < 0) gas('SAUCE approval (swap)', costs.base.hbar.approve);
    touchesSauce = true;
    bal.HBAR -= dSauce * R; // value-preserving at mid; fee + impact are in the cost items
    bal.SAUCE = 0;
  }
  if (holdsSauce(pot) === false && touchesSauce) gas('SAUCE token association (one-time)', costs.hbar.associate);

  // One pool-9 swap for the HBAR/USDC shortfall.
  const tol = 1e-9 * Math.max(1, nav);
  if (bal.HBAR < -tol / S && bal.USDC < -tol) return { ok: false, code: 'INSUFFICIENT_FUNDS', reason: `legs need $${(-bal.USDC - bal.HBAR * S).toFixed(2)} more than the pot holds` };
  let swap9 = 0;
  if (bal.HBAR < 0) swap9 = -bal.HBAR * S;
  else if (bal.USDC < 0) swap9 = -bal.USDC;
  if (swap9 > MIN_SWAP_USD) {
    const buyHbar = bal.HBAR < 0;
    items.push({ label: `rebalancing swap ($${swap9.toFixed(2)} ${buyHbar ? 'USDC→HBAR' : 'HBAR→USDC'})`, hbar: costs.base.hbar.swap, usd: costs.base.hbar.swap * hbarUsd + swapFeeAndImpactUsd(swap9, costs.base) });
    if (buyHbar) {
      bal.USDC -= swap9;
      bal.HBAR = 0;
    } else {
      bal.HBAR -= swap9 / S;
      bal.USDC = 0;
    }
  }
  if (bal.HBAR < -tol / S || bal.USDC < -tol) return { ok: false, code: 'INSUFFICIENT_FUNDS', reason: `legs need $${(Math.max(0, -bal.USDC) + Math.max(0, -bal.HBAR) * S).toFixed(2)} more than the pot holds` };
  bal.HBAR = Math.max(0, bal.HBAR);
  bal.USDC = Math.max(0, bal.USDC);
  if (bal.SAUCE < 0) bal.SAUCE = 0;

  // Optional idle rebalance (spec.idleUsdShare): ONE pool-9 swap of idle HBAR ↔ USDC toward that USD value share of
  // the whole pot (positions + idle + accrued at mid), limited by the idle balances. Not used by the engine menu.
  const wantU = spec.idleUsdShare;
  if (wantU !== undefined && wantU !== null) {
    const held: AssetAmounts = { ...pot.accrued };
    addTo(held, bal);
    for (const p of positions) addTo(held, newPosAmounts(p, market));
    const navAll = valueUsd(held, S, R);
    if (navAll > 0) {
      const delta = (wantU - held.USDC / navAll) * navAll; // > 0: sell HBAR for USDC
      const amt = delta > 0 ? Math.min(delta, bal.HBAR * S) : Math.min(-delta, bal.USDC);
      if (amt > MIN_SWAP_USD) {
        const sellHbar = delta > 0;
        items.push({ label: `idle rebalance swap toward USD share ${(wantU * 100).toFixed(0)}% ($${amt.toFixed(2)} ${sellHbar ? 'HBAR→USDC' : 'USDC→HBAR'})`, hbar: costs.base.hbar.swap, usd: costs.base.hbar.swap * hbarUsd + swapFeeAndImpactUsd(amt, costs.base) });
        if (sellHbar) {
          bal.HBAR -= amt / S;
          bal.USDC += amt;
        } else {
          bal.USDC -= amt;
          bal.HBAR += amt / S;
        }
      }
    }
  }

  // Pay every cost from idle USDC first, then idle HBAR at S.
  const costUsd = items.reduce((a, it) => a + it.usd, 0);
  if (costUsd > 0) {
    if (bal.USDC >= costUsd) bal.USDC -= costUsd;
    else {
      const need = (costUsd - bal.USDC) / S;
      if (bal.HBAR < need * (1 - 1e-12)) return { ok: false, code: 'INSUFFICIENT_FUNDS', reason: `idle cannot pay the costs $${costUsd.toFixed(2)} after funding the legs` };
      bal.USDC = 0;
      bal.HBAR = Math.max(0, bal.HBAR - need);
    }
  }

  const state: PortfolioState = {
    ts: pot.ts,
    idle: bal,
    positions,
    accrued: { ...pot.accrued },
    costsUsd: pot.costsUsd + costUsd,
    stakeIdleHbar: pot.stakeIdleHbar,
  };
  return { ok: true, state, costUsd, items, kept };
}

/** BuildTarget with the default earning-mode cost model. Pure. */
export const buildTarget: BuildTarget = (pot, spec, market, opts) => buildTargetWith(DEFAULT_EARN_COSTS, pot, spec, market, opts ?? {});

// ───────────────────────────── spec of the current pot, comparison, worst-case SAUCE ─────────────────────────────

function nearestWidth(w: number): WidthPct {
  let best: WidthPct = WIDTHS_PCT[0];
  for (const x of WIDTHS_PCT) if (Math.abs(x - w) < Math.abs(best - w)) best = x;
  return best;
}

/**
 * The TargetSpec that buildTarget would execute as "no change" on this pot (every position kept, no swap), or null
 * when the pot is not expressible that way (> 3 positions, a V2 band not centred on the current price at a
 * WIDTHS_PCT width within ±1 tick, or idle SAUCE worth more than MIN_SWAP_USD, which a spec would convert to HBAR).
 */
export function specOfPot(pot: PortfolioState, market: PortfolioMarket): TargetSpec | null {
  const S = market.base.S;
  const R = market.R;
  const nav = navUsd(pot, S, R);
  if (!(nav > 0)) return null;
  const live = pot.positions.filter((p) => p.L > 0);
  if (live.length > 3) return null;
  if (pot.idle.SAUCE * R * S > MIN_SWAP_USD) return null;
  const legs: TargetLeg[] = [];
  for (const p of live) {
    const fracNav = valueUsd(positionAmounts(p, S, R), S, R) / nav;
    if (p.kind === 'V2') {
      const P = poolPrice(p.pool, market);
      const w = nearestWidth((100 * (p.Pb - p.Pa)) / (p.Pb + p.Pa));
      const band = realizableBand(p.pool, P, w);
      if (typeof band === 'string') return null;
      const t = bandTicks(p.pool, p.Pa, p.Pb);
      if (Math.abs(t.lo - band.tickLower) > KEEP_TICK_TOL + 1e-9 || Math.abs(t.hi - band.tickUpper) > KEEP_TICK_TOL + 1e-9) return null;
      legs.push({ pool: p.pool, widthPct: w, fracNav });
    } else {
      if (p.staked !== poolHasFarm(p.pool, market)) return null;
      legs.push({ pool: p.pool, widthPct: null, fracNav });
    }
  }
  return { legs };
}

/** Same pools, widths and sizes (relative ±2%); order-insensitive. */
export function sameSpec(a: TargetSpec | null, b: TargetSpec | null): boolean {
  if (!a || !b) return false;
  if (a.legs.length !== b.legs.length) return false;
  for (const la of a.legs) {
    const lb = b.legs.find((x) => x.pool === la.pool);
    if (!lb) return false;
    if (la.widthPct !== lb.widthPct) return false;
    if (Math.abs(la.fracNav - lb.fracNav) > KEEP_SIZE_TOL * Math.max(la.fracNav, lb.fracNav)) return false;
  }
  return true;
}

/**
 * Worst-case SAUCE value share: the scenario where R falls to the lower band edge Pa of the SAUCE-family V2 position
 * (the lowest edge if several), so that position is fully converted to SAUCE (x = L·(1/√Pa − 1/√Pb)); every holding
 * (idle, accrued, V1 156 at Pa) is valued at (S, Pa). Without a SAUCE-family V2 position: the plain share at (S, R).
 */
export function worstCaseSauceShare(state: PortfolioState, market: PortfolioMarket): number {
  const S = market.base.S;
  let Rw = market.R;
  for (const p of state.positions) if (p.kind === 'V2' && POOL_FAMILY[p.pool] === 'SH' && p.L > 0) Rw = Math.min(Rw, p.Pa);
  const h = holdingsOf(state, S, Rw);
  const nav = valueUsd(h, S, Rw);
  return nav > 0 ? (Math.max(0, h.SAUCE) * Rw * S) / nav : 0;
}

/** Total value of the positions of a state at decision prices (USD). */
export function positionsUsd(state: PortfolioState, market: PortfolioMarket): number {
  let v = 0;
  for (const p of state.positions) v += valueUsd(positionAmounts(p, market.base.S, market.R), market.base.S, market.R);
  return v;
}

export { V2_POOLS };
