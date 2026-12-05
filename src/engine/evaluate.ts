/**
 * One deterministic engine evaluation (PRD §5 "Simulation", "Scoring and switching"):
 *   seed → σ₂₄ₕ → ONE path set (common random numbers) → candidates → target states (costs deducted)
 *   → relative-PnL distribution per candidate → score = mean − λ·max(0, −CVaR₅)
 *   → SWITCH only if the best feasible candidate beats HOLD by more than the buffer.
 * Same inputs + seed → bit-identical Evaluation.
 */
import { sha256Hex, hashObject } from '../lib/hash.ts';
import { buildCandidates, targetStateFor, type TargetResult } from './candidates.ts';
import type { BookState, CandidateScore, CostModel, EngineParams, Evaluation, MarketInputs } from './contract.ts';
import { DEFAULT_COSTS } from './costs.ts';
import { generatePaths, sigmaPerStepForTarget, type PathSet } from './paths.ts';
import { makeRng } from './prng.ts';
import { simulateTargets } from './simulate.ts';
import { estimateSigma24h, sigmaSourcesRecord } from './vol.ts';

export const ENGINE_VERSION = 'engine-1.1.0';

export const DEFAULT_PARAMS: EngineParams = Object.freeze({
  horizonSteps: 288,
  paths: 2000,
  blockLen: 12,
  widths: Object.freeze([0.02, 0.05, 0.1, 0.2]) as number[],
  deployFractions: Object.freeze([0.5, 1]) as number[],
  rangeOrderWidthPct: 0.05,
  lambda: 0.5,
  bufferUsdFloor: 0.5,
  bufferNoiseMult: 3,
  reserveFloorUsd: 0,
  ewmaHalfLifeSteps: 288,
}) as EngineParams;

/** Quantile levels stored per candidate: 0, 0.05, …, 1. */
export const QUANTILE_LEVELS: readonly number[] = Object.freeze(Array.from({ length: 21 }, (_, i) => i / 20));
/** CVaR tail share. */
export const CVAR_ALPHA = 0.05;

export interface EvaluateOptions {
  /** Hex seed for the PRNG. Default: sha256(ENGINE_VERSION | hashObject({book, S, ts, n returns})). */
  seedHex?: string;
  costs?: CostModel;
  /** USD per HBAR used to value gas / fees paid in HBAR (default market.S). */
  hbarUsd?: number;
  /** Rescale bootstrapped volumes with the returns (paths.ts, default true; false = pre-fix behaviour, diagnostics only). */
  scaleVolumes?: boolean;
}

export function defaultSeed(book: BookState, market: MarketInputs): string {
  return sha256Hex(`${ENGINE_VERSION}|${hashObject({ book, S: market.S, ts: market.ts, n: market.returns5m.length })}`);
}

/** Linear-interpolation (type-7) quantile of an ascending-sorted sample. */
export function quantileSorted(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0] as number;
  const h = (n - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(h);
  const hi = Math.min(n - 1, lo + 1);
  const a = sorted[lo] as number;
  return a + (h - lo) * ((sorted[hi] as number) - a);
}

export interface DistStats {
  mean: number;
  cvar5: number;
  quantiles: number[];
}

/** Mean, CVaR₅ (mean of the worst ⌈0.05·N⌉ outcomes) and the 21 stored quantiles. */
export function distStats(rel: Float64Array): DistStats {
  const n = rel.length;
  if (n === 0) return { mean: NaN, cvar5: NaN, quantiles: QUANTILE_LEVELS.map(() => NaN) };
  const sorted = Float64Array.from(rel).sort();
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i] as number;
  const k = Math.max(1, Math.ceil(CVAR_ALPHA * n));
  let tail = 0;
  for (let i = 0; i < k; i++) tail += sorted[i] as number;
  return { mean: sum / n, cvar5: tail / k, quantiles: QUANTILE_LEVELS.map((q) => quantileSorted(sorted, q)) };
}

/** Standard error of the mean of (a − b): sample std / √N (common random numbers → paired). */
export function pairedNoise(a: Float64Array, b: Float64Array): number {
  const n = a.length;
  if (n < 2 || b.length !== n) return 0;
  let m = 0;
  for (let i = 0; i < n; i++) m += (a[i] as number) - (b[i] as number);
  m /= n;
  let v = 0;
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number) - m;
    v += d * d;
  }
  return Math.sqrt(v / (n - 1)) / Math.sqrt(n);
}

function validate(params: EngineParams, market: MarketInputs): void {
  if (!Number.isInteger(params.horizonSteps) || params.horizonSteps < 1) throw new Error(`horizonSteps must be an integer >= 1, got ${params.horizonSteps}`);
  if (!Number.isInteger(params.paths) || params.paths < 2) throw new Error(`paths must be an integer >= 2, got ${params.paths}`);
  if (!(params.lambda >= 0)) throw new Error(`lambda must be >= 0, got ${params.lambda}`);
  if (!(params.bufferUsdFloor >= 0) || !(params.bufferNoiseMult >= 0)) throw new Error('buffer parameters must be >= 0');
  if (!(market.S > 0) || !Number.isFinite(market.S)) throw new Error(`market.S must be a positive price, got ${market.S}`);
  if (!(market.feeRate >= 0) || !(market.lpShare >= 0) || !(market.v1.feeRate >= 0) || !(market.v1.lpShare >= 0) || !(market.v1.poolLraw >= 0)) {
    throw new Error('market fee parameters must be >= 0');
  }
}

/** The shared path set for an evaluation (exposed for diagnostics and tests). */
export function pathSetFor(market: MarketInputs, params: EngineParams, sigma24h: number, seedHex: string, opts: { scaleVolumes?: boolean } = {}): PathSet {
  const sigmaPerStep = sigmaPerStepForTarget(sigma24h, market.returns5m, params.blockLen);
  return generatePaths({
    ...(opts.scaleVolumes === undefined ? {} : { scaleVolumes: opts.scaleVolumes }),
    S0: market.S,
    returns5m: market.returns5m,
    volumes5mUsd: market.volumes5mUsd,
    v1Volumes5mUsd: market.v1.volumes5mUsd,
    sigmaPerStep,
    steps: params.horizonSteps,
    paths: params.paths,
    blockLen: params.blockLen,
    rng: makeRng(seedHex),
  });
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

export function evaluate(book: BookState, market: MarketInputs, params: EngineParams = DEFAULT_PARAMS, opts: EvaluateOptions = {}): Evaluation {
  validate(params, market);
  const S = market.S;
  const seed = opts.seedHex ?? defaultSeed(book, market);
  const costs = opts.costs ?? DEFAULT_COSTS;
  const hbarUsd = opts.hbarUsd ?? S;

  const sig = estimateSigma24h(market, params);
  const pathSet = pathSetFor(market, params, sig.sigma24h, seed, opts.scaleVolumes === undefined ? {} : { scaleVolumes: opts.scaleVolumes });

  const candidates = buildCandidates(book, S, params);
  const targets: TargetResult[] = candidates.map((c) => targetStateFor(c, book, S, params, costs, hbarUsd));
  const feasibleIdx: number[] = [];
  targets.forEach((t, i) => {
    if (t.feasible) feasibleIdx.push(i);
  });
  const sims = simulateTargets(
    book,
    market,
    feasibleIdx.map((i) => (targets[i] as TargetResult).state),
    pathSet,
  );
  const simByIdx = new Map<number, (typeof sims)[number]>();
  feasibleIdx.forEach((i, k) => simByIdx.set(i, sims[k] as (typeof sims)[number]));

  const scores: CandidateScore[] = candidates.map((c, i) => {
    const t = targets[i] as TargetResult;
    const costItems = t.costItems.map((it) => ({ ...it }));
    const sim = simByIdx.get(i);
    if (!t.feasible || !sim) {
      const s: CandidateScore = {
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
      };
      if (t.reason !== undefined) s.infeasibleReason = t.reason;
      return s;
    }
    const st = distStats(sim.rel);
    const q = st.quantiles;
    const notes: string[] = [];
    if (t.deployedUsd > 0 && c.kind !== 'HOLD') notes.push(`deploys $${t.deployedUsd.toFixed(2)}`);
    if (t.swapUsd > 0) notes.push(`rebalancing swap $${t.swapUsd.toFixed(2)}`);
    if (sim.pExit > 0 || sim.timeInRange > 0) notes.push(`P(exit range) ${pct(sim.pExit)}, time in range ${pct(sim.timeInRange)}`);
    if (sim.pFill !== undefined) notes.push(`range-order fill probability ${pct(sim.pFill)}`);
    const score: CandidateScore = {
      candidateId: c.id,
      feasible: true,
      meanRelPnlUsd: st.mean,
      cvar5RelPnlUsd: st.cvar5,
      p05: q[1] as number,
      p50: q[10] as number,
      p95: q[19] as number,
      pExit: sim.pExit,
      expectedFeesUsd: sim.feesMeanUsd,
      switchCostUsd: t.costUsd,
      score: st.mean - params.lambda * Math.max(0, -st.cvar5),
      targetState: t.state,
      notes,
      quantiles: q,
      costItems,
      deployedUsd: t.deployedUsd,
      timeInRange: sim.timeInRange,
    };
    if (sim.pFill !== undefined) score.pFill = sim.pFill;
    return score;
  });

  const holdIdx = candidates.findIndex((c) => c.kind === 'HOLD');
  if (holdIdx < 0) throw new Error('evaluate: candidate list has no HOLD');
  const holdId = (candidates[holdIdx] as { id: string }).id;
  let bestIdx = holdIdx;
  for (const i of feasibleIdx) {
    if ((scores[i] as CandidateScore).score > (scores[bestIdx] as CandidateScore).score) bestIdx = i;
  }
  const bestId = (candidates[bestIdx] as { id: string }).id;
  const holdSim = simByIdx.get(holdIdx);
  const bestSim = simByIdx.get(bestIdx);
  const noiseUsd = bestIdx === holdIdx || !holdSim || !bestSim ? 0 : pairedNoise(bestSim.rel, holdSim.rel);
  const bufferUsd = Math.max(params.bufferUsdFloor, params.bufferNoiseMult * noiseUsd);
  const edge = (scores[bestIdx] as CandidateScore).score - (scores[holdIdx] as CandidateScore).score;
  const recommendation: Evaluation['recommendation'] = bestIdx !== holdIdx && edge > bufferUsd ? 'SWITCH' : 'HOLD';

  const notes = [...sig.notes];
  if (pathSet.method === 'gbm') notes.push('fewer returns than 4 blocks: GBM paths with mean volumes (bootstrap unavailable)');

  return {
    engineVersion: ENGINE_VERSION,
    seed,
    ts: market.ts,
    sigma24h: sig.sigma24h,
    sigmaSources: sigmaSourcesRecord(sig.sources),
    confidence: sig.confidence,
    noiseUsd,
    bufferUsd,
    candidates,
    scores,
    holdId,
    bestId,
    recommendation,
    S,
    pathMethod: pathSet.method,
    params: { ...params, widths: [...params.widths], deployFractions: [...params.deployFractions] },
    notes,
  };
}
