/**
 * EARNING MODE engine evaluation (research/12 §4–§6), mirroring src/engine/evaluate.ts:
 *   seed → σ₂₄ₕ(S), σ₂₄ₕ(R) → ONE joint path set → portfolio candidates (HU × SH) → target pots (costs deducted)
 *   → rel = NAV_end(target) − NAV_end(benchmark) per path → score = mean − λ·max(0, −CVaR₅)
 *   → SWITCH only if the best feasible candidate beats 'HOLD+SH_HOLD' by more than the buffer
 *     (buffer = max(floor, mult · paired MC noise of best − hold)).
 * σ targets: S = the base estimator on market.base (unchanged); R = hourly pool-2 returns × √24 when ≥ 24 hourly
 * returns exist (pool 2 is sparse: 76–83 % of 5-minute slots have no R move, and the 5-minute EWMA·√VR(12)
 * estimate is biased low vs the hourly one), else the 5-minute EWMA × √(288 · block VR) fallback.
 * Adjustments (decision step) can only make deploying less attractive: σ multipliers ≥ 1 scale the σ TARGETS of
 * the returns (not the volumes), the haircut scales incentives, crowding scales pool-2 active L, excludePools vetoes.
 * Same inputs + seed + adjustments → bit-identical EarnEvaluation.
 */
import { DEFAULT_PARAMS, distStats, pairedNoise } from '../engine/evaluate.ts';
import type { EngineParams } from '../engine/contract.ts';
import { circularBlockVR } from '../engine/paths.ts';
import { makeRng } from '../engine/prng.ts';
import { estimateSigma24h, ewmaSigma, hourlySigma, HOURS_PER_DAY, MIN_5M_RETURNS, MIN_HOURLY_RETURNS, sigmaSourcesRecord, STEPS_PER_DAY } from '../engine/vol.ts';
import { hashObject, sha256Hex } from '../lib/hash.ts';
import { buildEarnTargets, HOLD_ID } from './candidates.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION, type EarnAdjustments, type EarnCandidateScore, type EarnEvaluation, type EarnParams, type EvaluatePortfolio, type PoolKey, type PortfolioMarket, type PortfolioState } from './contract.ts';
import { DEFAULT_EARN_COSTS, profileArrays } from './costs.ts';
import { generateJointPaths, sigmaPerStepFor, type JointPathSet } from './paths.ts';
import { benchmarkHoldings } from './portfolio.ts';
import { type PartResult, type SimContext, simulateParts } from './simulate.ts';

export const DEFAULT_EARN_PARAMS: EarnParams = Object.freeze({
  base: DEFAULT_PARAMS,
  p2Widths: Object.freeze([0.01, 0.02, 0.05]) as number[],
  shDeployFractions: Object.freeze([0.25, 0.5]) as number[],
  includeV156: true,
  incentiveHaircut: 0,
  stakeIdleHbar: true,
  mandate: DEFAULT_MANDATE,
}) as EarnParams;

/** Adjustment bounds (contract EarnAdjustments). */
export const EARN_ADJUSTMENT_BOUNDS = Object.freeze({
  incentiveHaircut: [0, 0.75],
  rVolMultiplier: [1, 2],
  sVolMultiplier: [1, 2],
  crowdingMultiplier: [1, 3],
} as const);
/** Cap on params.incentiveHaircut + adjustments.incentiveHaircut. */
export const MAX_TOTAL_HAIRCUT = 0.9;

/** seed = sha256(`earn-1.0.0|snapshotHash`). */
export function earnSeed(snapshotHash: string): string {
  return sha256Hex(`${EARN_ENGINE_VERSION}|${snapshotHash}`);
}

/** Default seed when none is given: earnSeed of a hash of the pot and the decision-time inputs. */
export function defaultEarnSeed(pot: PortfolioState, market: PortfolioMarket): string {
  return earnSeed(hashObject({ pot, S: market.base.S, R: market.R, ts: market.ts, n: market.base.returns5m.length }));
}

/** Clamp adjustments to their bounds; drop undefined / no-op entries; dedupe and sort excludePools. */
export function normalizeEarnAdjustments(adj: EarnAdjustments | undefined): EarnAdjustments {
  const out: EarnAdjustments = {};
  if (!adj) return out;
  const clamp = (v: number | undefined, [lo, hi]: readonly [number, number]): number | undefined => {
    if (v === undefined) return undefined;
    if (!Number.isFinite(v)) throw new Error(`adjustment must be finite, got ${v}`);
    return Math.min(hi, Math.max(lo, v));
  };
  const h = clamp(adj.incentiveHaircut, EARN_ADJUSTMENT_BOUNDS.incentiveHaircut);
  if (h !== undefined && h > 0) out.incentiveHaircut = h;
  const r = clamp(adj.rVolMultiplier, EARN_ADJUSTMENT_BOUNDS.rVolMultiplier);
  if (r !== undefined && r > 1) out.rVolMultiplier = r;
  const s = clamp(adj.sVolMultiplier, EARN_ADJUSTMENT_BOUNDS.sVolMultiplier);
  if (s !== undefined && s > 1) out.sVolMultiplier = s;
  const c = clamp(adj.crowdingMultiplier, EARN_ADJUSTMENT_BOUNDS.crowdingMultiplier);
  if (c !== undefined && c > 1) out.crowdingMultiplier = c;
  if (adj.excludePools && adj.excludePools.length > 0) {
    const valid: PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
    for (const p of adj.excludePools) if (!valid.includes(p)) throw new Error(`excludePools: unknown pool ${String(p)}`);
    out.excludePools = valid.filter((p) => adj.excludePools?.includes(p));
  }
  return out;
}

export interface SigmaREstimate {
  sigma24h: number;
  method: 'hourly' | '5m-vr';
  sources: Record<string, number>;
  notes: string[];
}

/** σ₂₄ₕ of R (SAUCE/HBAR): hourly × √24 when available, else 5-minute EWMA × √(288 · circular block VR). */
export function estimateSigma24hR(market: Pick<PortfolioMarket, 'rReturns5m' | 'rHourlyReturns'>, params: Pick<EngineParams, 'ewmaHalfLifeSteps' | 'blockLen'>): SigmaREstimate {
  const r5 = market.rReturns5m.filter((r) => Number.isFinite(r));
  const rh = (market.rHourlyReturns ?? []).filter((r) => Number.isFinite(r));
  const sources: Record<string, number> = {};
  const notes: string[] = [];
  let fallback: number | undefined;
  if (r5.length >= MIN_5M_RETURNS) {
    const ewma = ewmaSigma(r5, params.ewmaHalfLifeSteps) * Math.sqrt(STEPS_PER_DAY);
    const vr = circularBlockVR(r5, params.blockLen);
    sources.R_ewma5m = ewma;
    sources.R_vrBlock = vr;
    sources.R_ewma5mVR = ewma * Math.sqrt(vr);
    if (ewma > 0) fallback = ewma * Math.sqrt(vr);
  }
  if (rh.length >= MIN_HOURLY_RETURNS) {
    const hourly = hourlySigma(rh) * Math.sqrt(HOURS_PER_DAY);
    sources.R_hourly = hourly;
    if (hourly > 0) {
      notes.push('σ(R) from hourly pool-2 returns (pool 2 is sparse; 5-minute estimates are biased low)');
      return { sigma24h: hourly, method: 'hourly', sources, notes };
    }
  }
  if (fallback === undefined) throw new Error('estimateSigma24hR: insufficient pool-2 data to estimate volatility');
  notes.push(`σ(R) fallback: 5-minute EWMA × √(block VR) (only ${rh.length} hourly R returns)`);
  return { sigma24h: fallback, method: '5m-vr', sources, notes };
}

function validate(pot: PortfolioState, market: PortfolioMarket, params: EarnParams): void {
  const b = params.base;
  if (!Number.isInteger(b.horizonSteps) || b.horizonSteps < 1) throw new Error(`horizonSteps must be an integer >= 1, got ${b.horizonSteps}`);
  if (!Number.isInteger(b.paths) || b.paths < 2) throw new Error(`paths must be an integer >= 2, got ${b.paths}`);
  if (!Number.isInteger(b.blockLen) || b.blockLen < 1) throw new Error(`blockLen must be an integer >= 1, got ${b.blockLen}`);
  if (!(b.lambda >= 0)) throw new Error(`lambda must be >= 0, got ${b.lambda}`);
  if (!(b.bufferUsdFloor >= 0) || !(b.bufferNoiseMult >= 0)) throw new Error('buffer parameters must be >= 0');
  const pos = (v: number, what: string) => {
    if (!(v > 0) || !Number.isFinite(v)) throw new Error(`${what} must be a positive price, got ${v}`);
  };
  pos(market.base.S, 'market.base.S');
  pos(market.R, 'market.R');
  pos(market.p2.P, 'market.p2.P');
  pos(market.v156.P, 'market.v156.P');
  const n = market.base.returns5m.length;
  for (const [what, len] of [
    ['rReturns5m', market.rReturns5m.length],
    ['p2.volumes5mUsd', market.p2.volumes5mUsd.length],
    ['v156.volumes5mUsd', market.v156.volumes5mUsd.length],
  ] as const) {
    if (len !== n) throw new Error(`${what} must be aligned with base.returns5m (length ${len} vs ${n})`);
  }
  const nonNeg = [market.base.feeRate, market.base.lpShare, market.base.v1.feeRate, market.base.v1.lpShare, market.base.v1.poolLraw, market.p2.feeRate, market.p2.lpShare, market.v156.feeRate, market.v156.lpShare, market.v156.poolLraw, market.stakingAprHbar];
  if (!nonNeg.every((v) => v >= 0 && Number.isFinite(v))) throw new Error('market fee / liquidity / staking parameters must be finite and >= 0');
  if (!(market.p2.lScale > 0) || !(market.v156.lScale > 0)) throw new Error('lScale must be > 0');
  for (const a of ['USDC', 'HBAR', 'SAUCE'] as const) {
    if (!(pot.idle[a] >= 0) || !(pot.accrued[a] >= 0)) throw new Error(`pot ${a} amounts must be finite and >= 0`);
  }
  if (!(params.mandate.usdBand >= 0) || !(params.mandate.sauceCap >= 0)) throw new Error('mandate band / cap must be >= 0');
}

function copyParams(p: EarnParams): EarnParams {
  return {
    ...p,
    base: { ...p.base, widths: [...p.base.widths], deployFractions: [...p.base.deployFractions] },
    p2Widths: [...p.p2Widths],
    shDeployFractions: [...p.shDeployFractions],
    mandate: { ...p.mandate },
  };
}

/** The joint path set of an evaluation (exposed for diagnostics and tests). */
export function earnPathSetFor(market: PortfolioMarket, params: EarnParams, sigma: { S: number; R: number; volS?: number; volR?: number }, seedHex: string): JointPathSet {
  const b = market.base;
  const stepS = sigmaPerStepFor(sigma.S, b.returns5m, params.base.blockLen);
  const stepR = sigmaPerStepFor(sigma.R, market.rReturns5m, params.base.blockLen);
  return generateJointPaths({
    S0: b.S,
    R0: market.R,
    sReturns: b.returns5m,
    rReturns: market.rReturns5m,
    vol9: b.volumes5mUsd,
    vol160: b.v1.volumes5mUsd,
    volP2: market.p2.volumes5mUsd,
    vol156: market.v156.volumes5mUsd,
    sigmaPerStepS: stepS,
    sigmaPerStepR: stepR,
    volSigmaPerStepS: sigma.volS === undefined ? stepS : sigmaPerStepFor(sigma.volS, b.returns5m, params.base.blockLen),
    volSigmaPerStepR: sigma.volR === undefined ? stepR : sigmaPerStepFor(sigma.volR, market.rReturns5m, params.base.blockLen),
    steps: params.base.horizonSteps,
    paths: params.base.paths,
    blockLen: params.base.blockLen,
    rng: makeRng(seedHex),
  });
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

export const evaluatePortfolio: EvaluatePortfolio = (pot, market, params, opts = {}) => {
  validate(pot, market, params);
  const S0 = market.base.S;
  const R0 = market.R;
  const seed = opts.seedHex ?? defaultEarnSeed(pot, market);
  const costs = opts.costs ?? DEFAULT_EARN_COSTS;
  const hbarUsd = opts.hbarUsd ?? S0;
  const adj = normalizeEarnAdjustments(opts.adjustments);
  const notes: string[] = [];

  const sigS = estimateSigma24h(market.base, params.base);
  const sigR = estimateSigma24hR(market, params.base);
  const sMult = adj.sVolMultiplier ?? 1;
  const rMult = adj.rVolMultiplier ?? 1;
  const sigma24h = sigS.sigma24h * sMult;
  const sigma24hR = sigR.sigma24h * rMult;
  const ps = earnPathSetFor(market, params, { S: sigma24h, R: sigma24hR, volS: sigS.sigma24h, volR: sigR.sigma24h }, seed);

  const set = buildEarnTargets(pot, market, params, { costs, hbarUsd, adjustments: adj, p2Profile: profileArrays(market.p2.liquidityProfile) });
  const haircut = Math.min(MAX_TOTAL_HAIRCUT, params.incentiveHaircut + (adj.incentiveHaircut ?? 0));
  const simCtx: SimContext = {
    haircut,
    crowding: adj.crowdingMultiplier ?? 1,
    feeCalibration9: market.base.feeCalibration ?? 1,
    stakingApr: market.stakingAprHbar,
    market,
  };
  const B = benchmarkHoldings(pot, S0, R0);
  const simulateSet = (paths: JointPathSet) => {
    const all = simulateParts([...set.huParts, ...set.shParts], simCtx, paths);
    const W = paths.steps + 1;
    const bench = new Float64Array(paths.paths);
    for (let p = 0; p < paths.paths; p++) bench[p] = B.USDC + B.HBAR * (paths.S[p * W + paths.steps] as number);
    return { huRes: all.slice(0, set.huParts.length), shRes: all.slice(set.huParts.length), bench };
  };
  const relOf = (sim: ReturnType<typeof simulateSet>, huPart: number, shPart: number): { rel: Float64Array; anyExit: number } => {
    const hu = sim.huRes[huPart] as PartResult;
    const sh = sim.shRes[shPart] as PartResult;
    const n = sim.bench.length;
    const rel = new Float64Array(n);
    let anyExit = 0;
    for (let p = 0; p < n; p++) {
      rel[p] = (hu.value[p] as number) + (sh.value[p] as number) - (sim.bench[p] as number);
      if ((hu.exits && hu.exits[p]) || (sh.exits && sh.exits[p])) anyExit++;
    }
    return { rel, anyExit };
  };
  const sim = simulateSet(ps);
  const { huRes, shRes } = sim;
  const { paths } = ps;
  // σ multipliers ≥ 1 raise the risk of every position but can raise the time in range of a band that starts
  // out of range (range orders) and shift S–R cross terms: cap each non-HOLD score at its score under the
  // unadjusted σ targets (same seed), so an adjustment never makes a candidate more attractive.
  const unadjusted = sMult > 1 || rMult > 1 ? simulateSet(earnPathSetFor(market, params, { S: sigS.sigma24h, R: sigR.sigma24h }, seed)) : null;

  const rels: Array<Float64Array | null> = [];
  const scores: EarnCandidateScore[] = set.candidates.map((c, i) => {
    const t = set.targets[i] as (typeof set.targets)[number];
    const costItems = t.costItems.map((it) => ({ ...it }));
    if (!t.feasible) {
      rels.push(null);
      const s: EarnCandidateScore = {
        candidateId: c.id,
        feasible: false,
        meanRelPnlUsd: NaN,
        cvar5RelPnlUsd: NaN,
        p05: NaN,
        p50: NaN,
        p95: NaN,
        pExit: 0,
        expectedFeesUsd: 0,
        switchCostUsd: t.costUsd,
        score: -Infinity,
        notes: [`infeasible: ${t.reason ?? 'unknown reason'}`],
        costItems,
        mandate: t.mandate,
      };
      if (t.reason !== undefined) s.infeasibleReason = t.reason;
      return s;
    }
    const hu = huRes[t.huPart] as PartResult;
    const sh = shRes[t.shPart] as PartResult;
    const { rel, anyExit } = relOf(sim, t.huPart, t.shPart);
    const ex1 = hu.exits;
    const ex2 = sh.exits;
    rels.push(rel);
    const st = distStats(rel);
    const q = st.quantiles;
    const fees = hu.feesMeanUsd + sh.feesMeanUsd;
    const incentives = hu.incentivesMeanUsd + sh.incentivesMeanUsd;
    const staking = hu.stakingMeanUsd + sh.stakingMeanUsd;
    const pools = { ...hu.pools, ...sh.pools };
    const tir = Object.values(pools)
      .map((x) => x?.timeInRange)
      .filter((x): x is number => x !== undefined);
    const pExit = ex1 || ex2 ? anyExit / paths : 0;
    const sNotes: string[] = [];
    if (t.deployedUsd > 0 && c.id !== HOLD_ID) sNotes.push(`deploys $${t.deployedUsd.toFixed(2)}`);
    if (t.swapUsd > 0) sNotes.push(`swaps $${t.swapUsd.toFixed(2)}`);
    if (pExit > 0 || tir.length > 0) sNotes.push(`P(exit any V2 band) ${pct(pExit)}`);
    for (const [k, v] of Object.entries(pools)) {
      if (v?.timeInRange !== undefined) sNotes.push(`${k}: time in range ${pct(v.timeInRange)}, P(exit) ${pct(v.pExit ?? 0)}, share of active L ${pct(v.shareOfActiveL ?? 0)}`);
    }
    if (t.mandateNote) sNotes.push(t.mandateNote);
    let sc = st.mean - params.base.lambda * Math.max(0, -st.cvar5);
    if (unadjusted && c.id !== HOLD_ID) {
      const s0 = distStats(relOf(unadjusted, t.huPart, t.shPart).rel);
      const sc0 = s0.mean - params.base.lambda * Math.max(0, -s0.cvar5);
      if (sc0 < sc) {
        sNotes.push(`score capped at the unadjusted-volatility score ${sc0.toFixed(4)} (was ${sc.toFixed(4)})`);
        sc = sc0;
      }
    }
    const score: EarnCandidateScore = {
      candidateId: c.id,
      feasible: true,
      meanRelPnlUsd: st.mean,
      cvar5RelPnlUsd: st.cvar5,
      p05: q[1] as number,
      p50: q[10] as number,
      p95: q[19] as number,
      pExit,
      expectedFeesUsd: fees,
      switchCostUsd: t.costUsd,
      score: sc,
      targetState: t.state,
      notes: sNotes,
      quantiles: q,
      costItems,
      deployedUsd: t.deployedUsd,
      timeInRange: tir.length > 0 ? tir.reduce((a, x) => a + x, 0) / tir.length : 0,
      components: { feesUsd: fees, incentivesUsd: incentives, stakingUsd: staking, priceEffectUsd: st.mean - fees - incentives - staking },
      mandate: t.mandate,
      pools,
    };
    const pFill = hu.pFill ?? sh.pFill;
    if (pFill !== undefined) score.pFill = pFill;
    return score;
  });

  const holdIdx = set.candidates.findIndex((c) => c.id === HOLD_ID);
  if (holdIdx < 0) throw new Error('evaluatePortfolio: candidate list has no HOLD+SH_HOLD');
  let bestIdx = holdIdx;
  scores.forEach((s, i) => {
    if (s.feasible && s.score > (scores[bestIdx] as EarnCandidateScore).score) bestIdx = i;
  });
  const holdRel = rels[holdIdx];
  const bestRel = rels[bestIdx];
  const noiseUsd = bestIdx === holdIdx || !holdRel || !bestRel ? 0 : pairedNoise(bestRel, holdRel);
  const bufferUsd = Math.max(params.base.bufferUsdFloor, params.base.bufferNoiseMult * noiseUsd);
  const edge = (scores[bestIdx] as EarnCandidateScore).score - (scores[holdIdx] as EarnCandidateScore).score;
  const recommendation: EarnEvaluation['recommendation'] = bestIdx !== holdIdx && edge > bufferUsd ? 'SWITCH' : 'HOLD';

  notes.push(...sigS.notes, ...sigR.notes);
  if (ps.method === 'gbm') notes.push('fewer aligned S/R returns than 4 blocks: independent GBM paths with mean volumes (bootstrap unavailable)');
  notes.push('incentive rates at t are assumed to hold over the horizon (epoch weights are known only at epoch start)');
  notes.push('farm deposit/withdraw gas is assumed (0.5 HBAR each) until measured; SAUCE association charged when the pot holds no SAUCE');
  if (haircut > 0) notes.push(`incentive haircut ${pct(haircut)} applied`);
  if (adj.crowdingMultiplier !== undefined) notes.push(`pool-2 active liquidity × ${adj.crowdingMultiplier}`);
  if (sMult > 1 || rMult > 1) notes.push(`volatility targets × S ${sMult}, R ${rMult} (volumes not rescaled by the multipliers)`);
  if (adj.excludePools) notes.push(`excluded pools: ${adj.excludePools.join(', ')}`);
  if (!set.currentMandate.ok) notes.push(`MANDATE_DRIFT: ${set.currentMandate.reasons.join('; ')}`);

  const sigmaSources = { ...sigmaSourcesRecord(sigS.sources), ...sigR.sources };
  let confidence = sigS.confidence;
  if (sigR.method !== 'hourly' && confidence === 'high') confidence = 'medium';

  return {
    engineVersion: EARN_ENGINE_VERSION,
    seed,
    ts: market.ts,
    sigma24h,
    sigmaSources,
    confidence,
    noiseUsd,
    bufferUsd,
    candidates: set.candidates,
    scores,
    holdId: HOLD_ID,
    bestId: (set.candidates[bestIdx] as { id: string }).id,
    recommendation,
    S: S0,
    pathMethod: ps.method,
    notes,
    sigma24hR,
    R: R0,
    params: copyParams(params),
    adjustments: adj,
    currentMandate: set.currentMandate,
  };
};
