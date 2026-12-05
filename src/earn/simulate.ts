/**
 * EARNING MODE Monte Carlo valuation (research/12 §6) on one joint path set.
 *
 * A candidate's target pot is split into two ADDITIVE parts that are simulated once each and combined by
 * vector addition (common random numbers): the HU part (idle + accrued USDC/HBAR, the v2:9 / v1:160 positions,
 * native staking of idle HBAR) and the SH part (idle + accrued SAUCE, the v2:2 / v1:156 positions). Per path:
 *   value(part) = tokens at (S_T, R_T) + positions at (S_T, R_T) + fees + incentives + staking
 *   rel(candidate) = value(HU part) + value(SH part) − benchmark_T,   benchmark_T = B.USDC + B.HBAR·S_T
 * (B = current holdings with SAUCE counted as HBAR at R0, held, never staked).
 * Per step t (values marked at the step close P_{t+1}, like src/engine/simulate.ts):
 *   V2 fees  in range → vol_t · feeRate · lpShare · ℓ/(L_active(P)+ℓ)   (pool 9 × feeCalibration; pool 2 L × crowding)
 *   LARI     in range → Σ streams rate · 300 · (1 − haircut) · ℓ/(L_active(P)+ℓ), valued at the step's prices
 *   V1 fees  vol_t · feeRate · lpShare · ℓ/(poolLraw + ℓ)
 *   V1 farm  when staked → Σ streams rate · 300 · (1 − haircut) · ourLP/(stakedLP + ourLP),
 *            ourLP = ℓraw · lpSupplyRaw / poolLraw (= ℓraw when the supply is unknown; src/earn/valuation.ts rule)
 *   staking  idle HBAR · apr · 300 / year, valued at S_{t+1}
 * Incentive rates at t are assumed to hold over the horizon (epoch weights are only known at epoch start).
 * V2 positions sharing a band are simulated in ONE pass for all their liquidities (exact, vectorized over ℓ).
 */
import { type LiquidityLookup, liquidityLookup } from '../engine/simulate.ts';
import type { Asset, AssetAmounts, IncentiveStream, PoolKey, PoolPosition, PortfolioMarket } from './contract.ts';
import type { JointPathSet } from './paths.ts';

const STEP_SEC = 300;
const YEAR_SEC = 365 * 86_400;

/** One additive part of a target pot. */
export interface SimPart {
  /** Idle + accrued tokens, valued at the horizon prices. */
  tokens: AssetAmounts;
  /** Idle HBAR that earns native staking (0 when not staked). */
  stakedHbar: number;
  positions: PoolPosition[];
}

export interface PoolSimStats {
  timeInRange?: number;
  pExit?: number;
  shareOfActiveL?: number;
}

export interface PartResult {
  /** Per-path USD value (tokens + positions at the horizon + fees + incentives + staking). */
  value: Float64Array;
  feesMeanUsd: number;
  incentivesMeanUsd: number;
  stakingMeanUsd: number;
  /** Per-path flag: some V2 band of the part was left (null without V2). */
  exits: Uint8Array | null;
  pools: Partial<Record<PoolKey, PoolSimStats>>;
  /** Range orders (P0 outside the band): share of paths reaching the far bound. */
  pFill?: number;
}

/** Market constants the simulation needs (derived once per evaluation). */
export interface SimContext {
  haircut: number; // total incentive haircut in [0, 0.9]
  crowding: number; // pool-2 active-L multiplier ≥ 1
  feeCalibration9: number;
  stakingApr: number;
  market: PortfolioMarket;
}

interface PathCache {
  W: number;
  ST: Float64Array;
  RT: Float64Array;
  sumHbarUsd: Float64Array; // Σ_{t=1..T} S_t
  sumSauceUsd: Float64Array; // Σ_{t=1..T} R_t·S_t
  sum160: Float64Array;
  sum156: Float64Array;
  lact9: Float64Array | null;
  lact2: Float64Array | null;
}

export function checkJointPathSet(ps: JointPathSet): void {
  const W = ps.steps + 1;
  const n = ps.paths * ps.steps;
  if (ps.S.length !== ps.paths * W || ps.R.length !== ps.paths * W || ps.vol9.length !== n || ps.vol160.length !== n || ps.volP2.length !== n || ps.vol156.length !== n) {
    throw new Error('simulateParts: joint path set arrays do not match paths × steps');
  }
  if (ps.paths < 1 || ps.steps < 1) throw new Error('simulateParts: empty path set');
}

function buildCache(ps: JointPathSet): PathCache {
  const { paths, steps } = ps;
  const W = steps + 1;
  const ST = new Float64Array(paths);
  const RT = new Float64Array(paths);
  const sumHbarUsd = new Float64Array(paths);
  const sumSauceUsd = new Float64Array(paths);
  const sum160 = new Float64Array(paths);
  const sum156 = new Float64Array(paths);
  for (let p = 0; p < paths; p++) {
    const b = p * W;
    let sh = 0;
    let ss = 0;
    for (let t = 1; t <= steps; t++) {
      const s = ps.S[b + t] as number;
      sh += s;
      ss += s * (ps.R[b + t] as number);
    }
    ST[p] = ps.S[b + steps] as number;
    RT[p] = ps.R[b + steps] as number;
    sumHbarUsd[p] = sh;
    sumSauceUsd[p] = ss;
    const vb = p * steps;
    let a = 0;
    let c = 0;
    for (let t = 0; t < steps; t++) {
      a += ps.vol160[vb + t] as number;
      c += ps.vol156[vb + t] as number;
    }
    sum160[p] = a;
    sum156[p] = c;
  }
  return { W, ST, RT, sumHbarUsd, sumSauceUsd, sum160, sum156, lact9: null, lact2: null };
}

function lactFor(prices: Float64Array, ps: JointPathSet, W: number, lookup: LiquidityLookup, mult: number): Float64Array {
  const { paths, steps } = ps;
  const out = new Float64Array(paths * steps);
  for (let p = 0; p < paths; p++) {
    const b = p * W + 1;
    const vb = p * steps;
    for (let t = 0; t < steps; t++) out[vb + t] = lookup(prices[b + t] as number) * mult;
  }
  return out;
}

/** Whole-pool reward rate per asset (units per second). */
function ratesByAsset(streams: readonly IncentiveStream[]): Record<Asset, number> {
  const r: Record<Asset, number> = { USDC: 0, HBAR: 0, SAUCE: 0 };
  for (const s of streams) if (Number.isFinite(s.ratePerSec) && s.ratePerSec > 0) r[s.asset] += s.ratePerSec;
  return r;
}

/** Σ over steps of the USD value of a constant per-second reward (per path). */
function rewardSumUsd(rates: Record<Asset, number>, cache: PathCache, p: number, steps: number): number {
  return STEP_SEC * (rates.USDC * steps + rates.HBAR * (cache.sumHbarUsd[p] as number) + rates.SAUCE * (cache.sumSauceUsd[p] as number));
}

function v2ValueQuote(Pa: number, Pb: number, L: number, P: number): number {
  const sa = Math.sqrt(Pa);
  const sb = Math.sqrt(Pb);
  if (P <= Pa) return L * (1 / sa - 1 / sb) * P;
  if (P >= Pb) return L * (sb - sa);
  const s = Math.sqrt(P);
  return L * (2 * s - sa - P / sb);
}

interface GroupMember {
  part: number;
  lraw: number;
}

interface V2Group {
  pool: 'v2:9' | 'v2:2';
  Pa: number;
  Pb: number;
  members: GroupMember[];
}

interface V2GroupResult {
  fees: Float64Array; // members × paths (USD)
  incs: Float64Array; // members × paths (USD)
  exits: Uint8Array; // paths
  timeInRange: number;
  pExit: number;
  pFill?: number;
}

function simulateGroup(g: V2Group, ps: JointPathSet, cache: PathCache, ctx: SimContext, lookups: { l9: () => Float64Array; l2: () => Float64Array }): V2GroupResult {
  const { paths, steps } = ps;
  const W = cache.W;
  const m = ctx.market;
  const isP9 = g.pool === 'v2:9';
  const prices = isP9 ? ps.S : ps.R;
  const vol = isP9 ? ps.vol9 : ps.volP2;
  const lact = isP9 ? lookups.l9() : lookups.l2();
  const kFee = isP9 ? m.base.feeRate * m.base.lpShare * ctx.feeCalibration9 : m.p2.feeRate * m.p2.lpShare;
  const rates = ratesByAsset(isP9 ? m.p9Incentives : m.p2.incentives);
  const keep = STEP_SEC * (1 - ctx.haircut);
  const cU = rates.USDC * keep;
  const cH = rates.HBAR * keep;
  const cS = rates.SAUCE * keep;
  const hasInc = cU > 0 || cH > 0 || cS > 0;
  const K = g.members.length;
  const ls = Float64Array.from(g.members.map((x) => x.lraw));
  const fees = new Float64Array(K * paths);
  const incs = new Float64Array(K * paths);
  const exits = new Uint8Array(paths);
  const fAcc = new Float64Array(K);
  const iAcc = new Float64Array(K);
  const { Pa, Pb } = g;
  const P0 = prices[0] as number;
  const startsBelow = P0 < Pa;
  const startsAbove = P0 > Pb;
  let inRangeSteps = 0;
  let exitCount = 0;
  let fills = 0;
  for (let p = 0; p < paths; p++) {
    const b = p * W + 1;
    const vb = p * steps;
    fAcc.fill(0);
    iAcc.fill(0);
    let mn = Infinity;
    let mx = -Infinity;
    let inR = 0;
    for (let t = 0; t < steps; t++) {
      const P = prices[b + t] as number;
      if (P < mn) mn = P;
      if (P > mx) mx = P;
      if (P >= Pa && P <= Pb) {
        inR++;
        const la = lact[vb + t] as number;
        const v = vol[vb + t] as number;
        let u = 0;
        if (hasInc) {
          const S = ps.S[b + t] as number;
          u = cU + cH * S + cS * S * (ps.R[b + t] as number);
        }
        for (let k = 0; k < K; k++) {
          const s = 1 / (la + (ls[k] as number));
          fAcc[k] = (fAcc[k] as number) + v * s;
          iAcc[k] = (iAcc[k] as number) + u * s;
        }
      }
    }
    for (let k = 0; k < K; k++) {
      const l = ls[k] as number;
      fees[k * paths + p] = (fAcc[k] as number) * kFee * l;
      incs[k * paths + p] = (iAcc[k] as number) * l;
    }
    inRangeSteps += inR;
    if (mn < Pa || mx > Pb) {
      exits[p] = 1;
      exitCount++;
    }
    if (startsBelow ? mx >= Pb : startsAbove ? mn <= Pa : false) fills++;
  }
  const res: V2GroupResult = { fees, incs, exits, timeInRange: inRangeSteps / (paths * steps), pExit: exitCount / paths };
  if (startsBelow || startsAbove) res.pFill = fills / paths;
  return res;
}

function lScaleOf(pool: PoolKey, m: PortfolioMarket): number {
  if (pool === 'v2:2') return m.p2.lScale;
  if (pool === 'v1:156') return m.v156.lScale;
  return 1e7; // v2:9, v1:160 (RAW_L_SCALE)
}

/**
 * Value distribution of each part on the joint path set. Parts are independent; identical bands are
 * batched. Deterministic (no randomness here).
 */
export function simulateParts(parts: readonly SimPart[], ctx: SimContext, ps: JointPathSet): PartResult[] {
  checkJointPathSet(ps);
  const { paths, steps } = ps;
  const m = ctx.market;
  const cache = buildCache(ps);
  let look9: LiquidityLookup | null = null;
  let look2: LiquidityLookup | null = null;
  const lookups = {
    l9: (): Float64Array => (cache.lact9 ??= lactFor(ps.S, ps, cache.W, (look9 ??= liquidityLookup(m.base.liquidityProfile)), 1)),
    l2: (): Float64Array => (cache.lact2 ??= lactFor(ps.R, ps, cache.W, (look2 ??= liquidityLookup(m.p2.liquidityProfile)), ctx.crowding)),
  };

  // Group V2 positions by band.
  const groups = new Map<string, V2Group>();
  const memberOf = new Map<string, { g: V2Group; k: number }>(); // `${part}|${pool}` → group & member index
  parts.forEach((part, i) => {
    for (const pos of part.positions) {
      if (pos.kind !== 'V2' || !(pos.L > 0)) continue;
      if (!(pos.Pa > 0 && pos.Pa < pos.Pb && Number.isFinite(pos.Pb))) throw new Error(`invalid V2 band [${pos.Pa}, ${pos.Pb}] on ${pos.pool}`);
      const key = `${pos.pool}|${pos.Pa}|${pos.Pb}`;
      let g = groups.get(key);
      if (!g) {
        g = { pool: pos.pool, Pa: pos.Pa, Pb: pos.Pb, members: [] };
        groups.set(key, g);
      }
      memberOf.set(`${i}|${pos.pool}`, { g, k: g.members.length });
      g.members.push({ part: i, lraw: pos.L * lScaleOf(pos.pool, m) });
    }
  });
  const groupRes = new Map<V2Group, V2GroupResult>();
  for (const g of groups.values()) groupRes.set(g, simulateGroup(g, ps, cache, ctx, lookups));

  const keep = 1 - ctx.haircut;
  const farm160 = ratesByAsset(m.v160.incentives);
  const farm156 = ratesByAsset(m.v156.incentives);
  const stakeK = (ctx.stakingApr * STEP_SEC) / YEAR_SEC;
  const p2Lact0 = liquidityLookup(m.p2.liquidityProfile)(m.R) * ctx.crowding;
  const p9Lact0 = liquidityLookup(m.base.liquidityProfile)(m.base.S);

  return parts.map((part, i) => {
    const value = new Float64Array(paths);
    const pools: Partial<Record<PoolKey, PoolSimStats>> = {};
    let exits: Uint8Array | null = null;
    let pFill: number | undefined;
    const t = part.tokens;
    // tokens
    for (let p = 0; p < paths; p++) {
      const S = cache.ST[p] as number;
      value[p] = t.USDC + t.HBAR * S + t.SAUCE * S * (cache.RT[p] as number);
    }
    let feeSum = 0;
    let incSum = 0;
    let stakeSum = 0;
    for (const pos of part.positions) {
      if (!(pos.L > 0)) continue;
      const isHU = pos.pool === 'v2:9' || pos.pool === 'v1:160';
      const lraw = pos.L * lScaleOf(pos.pool, m);
      if (pos.kind === 'V2') {
        const mem = memberOf.get(`${i}|${pos.pool}`);
        if (!mem) throw new Error('simulateParts: missing V2 group member');
        const gr = groupRes.get(mem.g) as V2GroupResult;
        const off = mem.k * paths;
        for (let p = 0; p < paths; p++) {
          const S = cache.ST[p] as number;
          const P = isHU ? S : (cache.RT[p] as number);
          const pv = v2ValueQuote(pos.Pa, pos.Pb, pos.L, P) * (isHU ? 1 : S);
          const f = gr.fees[off + p] as number;
          const inc = gr.incs[off + p] as number;
          value[p] = (value[p] as number) + pv + f + inc;
          feeSum += f;
          incSum += inc;
        }
        if (!exits) exits = new Uint8Array(paths);
        for (let p = 0; p < paths; p++) if (gr.exits[p]) exits[p] = 1;
        const la0 = isHU ? p9Lact0 : p2Lact0;
        pools[pos.pool] = { timeInRange: gr.timeInRange, pExit: gr.pExit, shareOfActiveL: lraw / (la0 + lraw) };
        if (gr.pFill !== undefined) pFill = gr.pFill;
      } else {
        const is160 = pos.pool === 'v1:160';
        const poolLraw = is160 ? m.base.v1.poolLraw : m.v156.poolLraw;
        const feeK = is160 ? m.base.v1.feeRate * m.base.v1.lpShare : m.v156.feeRate * m.v156.lpShare;
        const share = lraw / (poolLraw + lraw);
        const sums = is160 ? cache.sum160 : cache.sum156;
        const supply = is160 ? m.v160.lpSupplyRaw : m.v156.lpSupplyRaw;
        const stakedLp = is160 ? m.v160.stakedLpRaw : m.v156.stakedLpRaw;
        const ourLp = supply > 0 && poolLraw > 0 ? (lraw * supply) / poolLraw : lraw;
        const farmShare = pos.staked ? ourLp / (Math.max(0, stakedLp) + ourLp) : 0;
        const rates = is160 ? farm160 : farm156;
        for (let p = 0; p < paths; p++) {
          const S = cache.ST[p] as number;
          const P = isHU ? S : (cache.RT[p] as number);
          const pv = 2 * pos.L * Math.sqrt(P) * (isHU ? 1 : S);
          const f = (sums[p] as number) * feeK * share;
          const inc = farmShare > 0 ? farmShare * keep * rewardSumUsd(rates, cache, p, steps) : 0;
          value[p] = (value[p] as number) + pv + f + inc;
          feeSum += f;
          incSum += inc;
        }
        pools[pos.pool] = { shareOfActiveL: share };
      }
    }
    if (part.stakedHbar > 0 && stakeK > 0) {
      const k = part.stakedHbar * stakeK;
      for (let p = 0; p < paths; p++) {
        const s = k * (cache.sumHbarUsd[p] as number);
        value[p] = (value[p] as number) + s;
        stakeSum += s;
      }
    }
    const res: PartResult = {
      value,
      feesMeanUsd: feeSum / paths,
      incentivesMeanUsd: incSum / paths,
      stakingMeanUsd: stakeSum / paths,
      exits,
      pools,
    };
    if (pFill !== undefined) res.pFill = pFill;
    return res;
  });
}
