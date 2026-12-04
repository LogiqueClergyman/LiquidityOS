/**
 * Monte Carlo valuation of target books on one shared path set (common random numbers).
 *
 * Relative PnL per path (PRD §5 "Objective", research/04 §3.8):
 *   rel = NAV_end(target) + fees accrued over the horizon − holdEnd,
 *   holdEnd = x0·S_T + y0 with (x0, y0) = holdingsOf(book, S0) held unchanged ("hold tokens").
 * Transition costs are already deducted from the target's tokens, so they are inside rel.
 *
 * Fees (research/04 §2.3), with the range marked at each step's close S_{t+1}:
 *   V2: in range (Sa ≤ S ≤ Sb) → vol_t · feeRate · lpShare · ℓraw / (L_active(S) + ℓraw) · feeCalibration
 *   V1: v1vol_t · v1.feeRate · v1.lpShare · ℓraw / (v1.poolLraw + ℓraw)   (always active)
 * Fees are accumulated in USD at the step they are earned (simplification: the token mix of fees is
 * not tracked inside the simulation).
 */
import { holdingsOf, toRawL } from './clmm.ts';
import type { BookState, MarketInputs } from './contract.ts';
import type { PathSet } from './paths.ts';

export interface SimTargetResult {
  /** Relative PnL (USD) per path vs holding the book's current tokens. */
  rel: Float64Array;
  /** Mean fees (USD) earned over the horizon (V2 + V1). */
  feesMeanUsd: number;
  /** Share of paths whose step closes leave [Sa, Sb] at least once (0 without V2). */
  pExit: number;
  /** Mean share of steps (closes) inside [Sa, Sb] (0 without V2). */
  timeInRange: number;
  /** Only when S0 is outside [Sa, Sb] (range order): share of paths whose closes reach the far bound. */
  pFill?: number;
}

export interface SimulateOptions {
  /** Overrides market.feeCalibration (V2 fee scalar). */
  feeCalibration?: number;
}

/** Active-liquidity lookup S → L_raw (step function, flat outside; or constant). */
export type LiquidityLookup = (S: number) => number;

/**
 * Step lookup on `MarketInputs.liquidityProfile`: `Lraw[i]` for S in [S[i], S[i+1]), the last entry for
 * S ≥ S[last], `Lraw[0]` for S < S[0] (flat extension). Binary search.
 */
export function liquidityLookup(profile: MarketInputs['liquidityProfile']): LiquidityLookup {
  if ('constantLraw' in profile) {
    const c = profile.constantLraw;
    if (!(c >= 0) || !Number.isFinite(c)) throw new Error(`constantLraw must be a finite number >= 0, got ${c}`);
    return () => c;
  }
  const n = profile.S.length;
  if (n === 0 || profile.Lraw.length !== n) throw new Error(`liquidityProfile: need equal non-empty S/Lraw arrays (got ${n} / ${profile.Lraw.length})`);
  const xs = Float64Array.from(profile.S);
  const ls = Float64Array.from(profile.Lraw);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(xs[i] as number) || !((ls[i] as number) >= 0)) throw new Error(`liquidityProfile: invalid entry ${i}`);
    if (i > 0 && !((xs[i] as number) > (xs[i - 1] as number))) throw new Error('liquidityProfile: S must be strictly ascending');
  }
  return (S: number): number => {
    // largest i with xs[i] <= S (0 if none)
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((xs[mid] as number) <= S) lo = mid + 1;
      else hi = mid;
    }
    return ls[lo > 0 ? lo - 1 : 0] as number;
  };
}

interface PathCache {
  W: number;
  ST: Float64Array; // S at the horizon per path
  minS: Float64Array; // min over closes t = 1..T
  maxS: Float64Array; // max over closes t = 1..T
  v1Sum: Float64Array; // Σ_t v1vol per path
  lact: Float64Array | null; // L_active(S_{t+1}) per (path, step), lazily
}

function buildCache(ps: PathSet): PathCache {
  const { paths, steps } = ps;
  const W = steps + 1;
  const ST = new Float64Array(paths);
  const minS = new Float64Array(paths);
  const maxS = new Float64Array(paths);
  const v1Sum = new Float64Array(paths);
  for (let p = 0; p < paths; p++) {
    const b = p * W;
    let mn = Infinity;
    let mx = -Infinity;
    for (let t = 1; t <= steps; t++) {
      const s = ps.S[b + t] as number;
      if (s < mn) mn = s;
      if (s > mx) mx = s;
    }
    ST[p] = ps.S[b + steps] as number;
    minS[p] = mn;
    maxS[p] = mx;
    const vb = p * steps;
    let v = 0;
    for (let t = 0; t < steps; t++) v += ps.v1vol[vb + t] as number;
    v1Sum[p] = v;
  }
  return { W, ST, minS, maxS, v1Sum, lact: null };
}

function activeLiquidity(ps: PathSet, cache: PathCache, lookup: LiquidityLookup): Float64Array {
  if (cache.lact) return cache.lact;
  const { paths, steps } = ps;
  const out = new Float64Array(paths * steps);
  for (let p = 0; p < paths; p++) {
    const b = p * cache.W + 1;
    const vb = p * steps;
    for (let t = 0; t < steps; t++) out[vb + t] = lookup(ps.S[b + t] as number);
  }
  cache.lact = out;
  return out;
}

function checkPathSet(ps: PathSet): void {
  if (ps.S.length !== ps.paths * (ps.steps + 1) || ps.vol.length !== ps.paths * ps.steps || ps.v1vol.length !== ps.paths * ps.steps) {
    throw new Error('simulateTargets: path set arrays do not match paths × steps');
  }
  if (ps.paths < 1 || ps.steps < 1) throw new Error('simulateTargets: empty path set');
}

/**
 * Relative PnL distribution of each target book on the shared path set. `book` is the current book; its
 * holdings at S0 define the hold-tokens baseline.
 */
export function simulateTargets(book: BookState, market: MarketInputs, targets: readonly BookState[], pathSet: PathSet, opts: SimulateOptions = {}): SimTargetResult[] {
  checkPathSet(pathSet);
  const { paths, steps } = pathSet;
  const S0 = pathSet.S[0] as number;
  const hold = holdingsOf(book, S0);
  const cache = buildCache(pathSet);
  const cal = opts.feeCalibration ?? market.feeCalibration ?? 1;
  if (!(cal >= 0) || !Number.isFinite(cal)) throw new Error(`feeCalibration must be >= 0, got ${cal}`);
  let lookup: LiquidityLookup | null = null;

  const out: SimTargetResult[] = [];
  for (const tg of targets) {
    const rel = new Float64Array(paths);
    const idleX = tg.hbar + tg.feesHbar;
    const idleY = tg.usdc + tg.feesUsdc;

    // V2 constants
    const v2 = tg.v2 && tg.v2.L > 0 ? tg.v2 : undefined;
    let Sa = 0;
    let Sb = 0;
    let L2 = 0;
    let sa = 0;
    let sb = 0;
    if (v2) {
      if (!(v2.Sa > 0 && v2.Sa < v2.Sb && Number.isFinite(v2.Sb))) throw new Error(`invalid V2 range [${v2.Sa}, ${v2.Sb}]`);
      Sa = v2.Sa;
      Sb = v2.Sb;
      L2 = v2.L;
      sa = Math.sqrt(Sa);
      sb = Math.sqrt(Sb);
    }
    const l2raw = toRawL(L2);
    const k2 = market.feeRate * market.lpShare * cal * l2raw;
    const lact = v2 ? activeLiquidity(pathSet, cache, (lookup ??= liquidityLookup(market.liquidityProfile))) : null;

    // V1 constants
    const L1 = tg.v1 && tg.v1.L > 0 ? tg.v1.L : 0;
    const l1raw = toRawL(L1);
    const k1 = L1 > 0 ? market.v1.feeRate * market.v1.lpShare * (l1raw / (market.v1.poolLraw + l1raw)) : 0;

    let feeSum = 0;
    let exits = 0;
    let inRangeSteps = 0;
    let fills = 0;
    const startsBelow = v2 !== undefined && S0 < Sa;
    const startsAbove = v2 !== undefined && S0 > Sb;

    for (let p = 0; p < paths; p++) {
      let fees = 0;
      if (v2 && lact) {
        const b = p * cache.W + 1;
        const vb = p * steps;
        let f = 0;
        let inR = 0;
        for (let t = 0; t < steps; t++) {
          const s = pathSet.S[b + t] as number;
          if (s >= Sa && s <= Sb) {
            f += (pathSet.vol[vb + t] as number) / ((lact[vb + t] as number) + l2raw);
            inR++;
          }
        }
        fees += f * k2;
        inRangeSteps += inR;
        const mn = cache.minS[p] as number;
        const mx = cache.maxS[p] as number;
        if (mn < Sa || mx > Sb) exits++;
        if (startsBelow ? mx >= Sb : startsAbove ? mn <= Sa : false) fills++;
      }
      if (L1 > 0) fees += (cache.v1Sum[p] as number) * k1;

      const ST = cache.ST[p] as number;
      let nav = idleX * ST + idleY;
      if (v2) {
        if (ST <= Sa) nav += L2 * (1 / sa - 1 / sb) * ST;
        else if (ST >= Sb) nav += L2 * (sb - sa);
        else {
          const s = Math.sqrt(ST);
          nav += L2 * (2 * s - sa - ST / sb);
        }
      }
      if (L1 > 0) nav += 2 * L1 * Math.sqrt(ST);
      rel[p] = nav + fees - (hold.x * ST + hold.y);
      feeSum += fees;
    }

    const res: SimTargetResult = {
      rel,
      feesMeanUsd: feeSum / paths,
      pExit: v2 ? exits / paths : 0,
      timeInRange: v2 ? inRangeSteps / (paths * steps) : 0,
    };
    if (startsBelow || startsAbove) res.pFill = fills / paths;
    out.push(res);
  }
  return out;
}
