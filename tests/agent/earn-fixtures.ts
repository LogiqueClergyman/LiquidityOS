/**
 * SYNTHETIC earning-mode fixtures for the decision-layer tests. All numbers are made up; no engine, no
 * network. EarnEvaluation objects are built directly (W1's engine is not a dependency of these tests).
 */
import type { Candidate } from '../../src/engine/contract.ts';
import {
  DEFAULT_MANDATE,
  EARN_ENGINE_VERSION,
  type EarnAdjustments,
  type EarnCandidate,
  type EarnCandidateScore,
  type EarnEvaluation,
  type PoolKey,
  type ShCandidate,
} from '../../src/earn/contract.ts';
import type { EarnDecisionContext } from '../../src/agent/prompt-earn.ts';
import { poolsDeployedBy } from '../../src/agent/decide-earn.ts';

export const EARN_TS = 1_764_928_800; // 2025-12-05T10:00:00Z (synthetic)

const HU: Record<string, Candidate> = {
  HOLD: { id: 'HOLD', kind: 'HOLD', deployFraction: 0, description: 'keep the HBAR/USDC part' },
  RESERVE: { id: 'RESERVE', kind: 'RESERVE', deployFraction: 0, description: 'withdraw HBAR/USDC to idle' },
  V2_W5_F100: { id: 'V2_W5_F100', kind: 'V2_RANGE', widthPct: 0.05, deployFraction: 1, description: 'pool 9 +/-5% HBAR/USDC' },
  V2_W2_F50: { id: 'V2_W2_F50', kind: 'V2_RANGE', widthPct: 0.02, deployFraction: 0.5, description: 'pool 9 +/-2% HBAR/USDC' },
  V1_FULL_F100: { id: 'V1_FULL_F100', kind: 'V1_FULL', deployFraction: 1, description: 'V1 pool 160 full range' },
};

const SH: Record<string, ShCandidate> = {
  SH_HOLD: { id: 'SH_HOLD', kind: 'SH_HOLD', deployFraction: 0, description: 'keep SAUCE family' },
  SH_EXIT: { id: 'SH_EXIT', kind: 'SH_EXIT', deployFraction: 0, description: 'exit SAUCE, convert to HBAR' },
  P2_W2_F25: { id: 'P2_W2_F25', kind: 'P2_RANGE', widthPct: 0.02, deployFraction: 0.25, description: 'pool 2 SAUCE/HBAR +/-2%' },
  P2_W5_F25: { id: 'P2_W5_F25', kind: 'P2_RANGE', widthPct: 0.05, deployFraction: 0.25, description: 'pool 2 SAUCE/HBAR +/-5%' },
  V156_F25: { id: 'V156_F25', kind: 'V156_FULL', deployFraction: 0.25, description: 'V1 156 + farm' },
};

interface Spec {
  hu: keyof typeof HU;
  sh: keyof typeof SH;
  score: number;
  feasible?: boolean;
  fees: number;
  inc: number;
  staking: number;
  usdShare: number;
  sauceShare: number;
  pools?: Partial<Record<PoolKey, { timeInRange?: number; pExit?: number; shareOfActiveL?: number }>>;
  reason?: string;
}

export const EARN_SPECS: Spec[] = [
  { hu: 'HOLD', sh: 'SH_HOLD', score: 0.5, fees: 0.8, inc: 0.05, staking: 0.02, usdShare: 0.48, sauceShare: 0 },
  { hu: 'HOLD', sh: 'P2_W2_F25', score: 4.2, fees: 1.1, inc: 4.5, staking: 0.1, usdShare: 0.48, sauceShare: 0.124, pools: { 'v2:2': { timeInRange: 0.71234, pExit: 0.45, shareOfActiveL: 0.04213 } } },
  { hu: 'HOLD', sh: 'P2_W5_F25', score: 3.9, fees: 0.9, inc: 4.0, staking: 0.1, usdShare: 0.48, sauceShare: 0.125, pools: { 'v2:2': { timeInRange: 0.9, pExit: 0.2, shareOfActiveL: 0.0251 } } },
  { hu: 'V2_W2_F50', sh: 'P2_W5_F25', score: 3.1, fees: 1.4, inc: 2.0, staking: 0.05, usdShare: 0.47, sauceShare: 0.125, pools: { 'v2:9': { timeInRange: 0.55 }, 'v2:2': { timeInRange: 0.9 } } },
  { hu: 'V2_W5_F100', sh: 'SH_HOLD', score: 2.6, fees: 2.4, inc: 0.3, staking: 0, usdShare: 0.49, sauceShare: 0, pools: { 'v2:9': { timeInRange: 0.83, pExit: 0.27, shareOfActiveL: 0.0102 } } },
  {
    hu: 'V2_W5_F100',
    sh: 'P2_W2_F25',
    score: 3.0,
    feasible: false,
    reason: 'SAUCE share 31.0% above cap 25% on SaucerSwap pool 2 (0.0.3951117)',
    fees: 2.9,
    inc: 4.6,
    staking: 0,
    usdShare: 0.37,
    sauceShare: 0.31,
  },
  { hu: 'RESERVE', sh: 'SH_HOLD', score: 0.2, fees: 0, inc: 0, staking: 0.3, usdShare: 0.48, sauceShare: 0 },
  { hu: 'HOLD', sh: 'SH_EXIT', score: 0.3, fees: 0.8, inc: 0.05, staking: 0.02, usdShare: 0.48, sauceShare: 0 },
  { hu: 'HOLD', sh: 'V156_F25', score: 1.4, fees: 0.6, inc: 1.0, staking: 0.05, usdShare: 0.48, sauceShare: 0.125, pools: { 'v1:156': { shareOfActiveL: 0.003 } } },
  { hu: 'V1_FULL_F100', sh: 'SH_HOLD', score: 0.9, fees: 1.0, inc: 0.2, staking: 0, usdShare: 0.5, sauceShare: 0 },
  { hu: 'RESERVE', sh: 'P2_W2_F25', score: 2.2, fees: 1.1, inc: 4.5, staking: 0.2, usdShare: 0.48, sauceShare: 0.124 },
];

export const HOLD_ID = 'HOLD+SH_HOLD';
export const BEST_ID = 'HOLD+P2_W2_F25';

function cand(s: Spec): EarnCandidate {
  const hu = HU[s.hu] as Candidate;
  const sh = SH[s.sh] as ShCandidate;
  return { id: `${hu.id}+${sh.id}`, kind: 'PORTFOLIO', hu, sh, deployFraction: hu.deployFraction * 0.5 + sh.deployFraction, description: `${hu.description} + ${sh.description}` };
}

function score(s: Spec): EarnCandidateScore {
  const feasible = s.feasible ?? true;
  const id = `${s.hu}+${s.sh}`;
  const mean = s.score + 0.81234;
  const out: EarnCandidateScore = {
    candidateId: id,
    feasible,
    meanRelPnlUsd: mean,
    cvar5RelPnlUsd: -1.23456 - Math.abs(s.score) / 3,
    p05: -2,
    p50: s.score,
    p95: s.score + 3,
    pExit: s.pools?.['v2:2']?.pExit ?? s.pools?.['v2:9']?.pExit ?? 0,
    expectedFeesUsd: s.fees,
    switchCostUsd: id === HOLD_ID ? 0 : 0.61234,
    score: s.score,
    notes: [],
    components: { feesUsd: s.fees, incentivesUsd: s.inc, stakingUsd: s.staking, priceEffectUsd: mean - s.fees - s.inc - s.staking },
    mandate: { usdShare: s.usdShare, sauceShare: s.sauceShare, ok: feasible, reasons: feasible ? [] : [s.reason ?? 'mandate'] },
  };
  if (!feasible) out.infeasibleReason = s.reason ?? 'infeasible';
  if (s.pools) out.pools = s.pools;
  return out;
}

export function makeEarnEvaluation(overrides: Partial<EarnEvaluation> = {}, scoreOverrides: Record<string, Partial<EarnCandidateScore>> = {}): EarnEvaluation {
  const candidates = EARN_SPECS.map(cand);
  const scores = EARN_SPECS.map((s) => {
    const sc = score(s);
    return { ...sc, ...scoreOverrides[sc.candidateId] };
  });
  return {
    engineVersion: EARN_ENGINE_VERSION,
    seed: 'seed-earn-1',
    ts: EARN_TS,
    sigma24h: 0.0523456,
    sigmaSources: { ewma5m: 0.05, hourly30d: 0.055 },
    confidence: 'medium',
    noiseUsd: 0.4,
    bufferUsd: 0.8,
    candidates,
    scores,
    holdId: HOLD_ID,
    bestId: BEST_ID,
    recommendation: 'SWITCH',
    S: 0.284123,
    pathMethod: 'fhs',
    sigma24hR: 0.0812345,
    R: 0.251234,
    params: {
      base: {
        horizonSteps: 288,
        paths: 2000,
        blockLen: 12,
        widths: [0.02, 0.05, 0.1, 0.2],
        deployFractions: [0.5, 1],
        rangeOrderWidthPct: 0.05,
        lambda: 0.5,
        bufferUsdFloor: 0.5,
        bufferNoiseMult: 2,
        reserveFloorUsd: 25,
        ewmaHalfLifeSteps: 288,
      },
      p2Widths: [0.01, 0.02, 0.05],
      shDeployFractions: [0.25, 0.5],
      includeV156: true,
      incentiveHaircut: 0.2,
      stakeIdleHbar: true,
      mandate: { ...DEFAULT_MANDATE },
    },
    adjustments: {},
    currentMandate: { usdShare: 0.481234, sauceShare: 0, ok: true, reasons: [] },
    ...overrides,
  };
}

/** Engine says HOLD: no candidate beats HOLD by more than the 0.8 buffer. */
export function makeEarnHoldEvaluation(): EarnEvaluation {
  const ev = makeEarnEvaluation({ recommendation: 'HOLD' });
  for (const s of ev.scores) if (s.candidateId !== HOLD_ID && s.score > 1.2) s.score = s.candidateId === BEST_ID ? 1.2 : 1.0;
  return ev;
}

/**
 * Fake "engine re-score" with the same paths: score −= haircut·incentives; R-vol multiplier penalizes
 * SAUCE-family deployments; excluded pools become infeasible; best/recommendation recomputed.
 */
export function fakeReevaluate(original: EarnEvaluation): (adj: EarnAdjustments) => EarnEvaluation {
  return (adj) => {
    const ev = structuredClone(original);
    ev.adjustments = structuredClone(adj);
    const excluded = new Set(adj.excludePools ?? []);
    for (const s of ev.scores) {
      const c = ev.candidates.find((x) => x.id === s.candidateId) as EarnCandidate;
      const inc = s.components?.incentivesUsd ?? 0;
      let d = (adj.incentiveHaircut ?? 0) * inc;
      if (c.sh.kind === 'P2_RANGE' || c.sh.kind === 'V156_FULL') d += ((adj.rVolMultiplier ?? 1) - 1) * 2;
      d += ((adj.crowdingMultiplier ?? 1) - 1) * (c.sh.kind === 'P2_RANGE' ? 1 : 0);
      s.score -= d;
      s.meanRelPnlUsd -= d;
      if (poolsDeployedBy(c).some((p) => excluded.has(p))) {
        s.feasible = false;
        s.infeasibleReason = 'excluded pool';
      }
    }
    const feasible = ev.scores.filter((s) => s.feasible);
    const best = feasible.reduce((a, b) => (b.score > a.score ? b : a));
    ev.bestId = best.candidateId;
    const hold = ev.scores.find((s) => s.candidateId === ev.holdId)?.score ?? 0;
    ev.recommendation = best.candidateId !== ev.holdId && best.score - hold > ev.bufferUsd ? 'SWITCH' : 'HOLD';
    return ev;
  };
}

export function makeEarnContext(overrides: Partial<EarnDecisionContext> = {}): EarnDecisionContext {
  return {
    cycle: 42,
    trigger: 'SWITCH+EPOCH_CHANGE',
    market: { S: 0.284123, R: 0.251234, oracleS: 0.2839, dataAgeSec: 38, volume24hUsd: { 'v2:9': 1_430_000, 'v1:160': 52_000, 'v2:2': 610_000, 'v1:156': 31_000 } },
    pot: {
      navUsd: 2000.456,
      currentCandidateId: 'V2_W5_F100+SH_HOLD',
      idleUsd: 12.3,
      stakingIdle: true,
      positions: [{ pool: 'v2:9', valueUsd: 1988.15, inRange: true, distToRangeEdgePct: 0.018 }],
    },
    incentives: {
      epoch: 57,
      nextEpochStartTs: EARN_TS + 30 * 3600,
      quality: 'exact',
      p2LariHistory: [
        { epoch: 54, saucePerDay: 41000, hbarPerDay: 9000 },
        { epoch: 55, saucePerDay: 40000, hbarPerDay: 9500 },
        { epoch: 56, saucePerDay: 36000, hbarPerDay: 9500 },
        { epoch: 57, saucePerDay: 30000, hbarPerDay: 8000 },
      ],
      notes: ['LARI weights for SaucerSwap pool 2 (0.0.3951117, v2:2) reset at epoch start on 2025-12-06'],
    },
    policyFlags: { cooldownActive: false, paused: false },
    policyLimits: { maxDivergenceBps: 50, cooldownMin: 60, maxDataAgeSec: 120 },
    engineFlags: ['SAUCE_INCENTIVE_DROP'],
    recentDecisions: [
      { ts: EARN_TS - 3 * 3600, action: 'HOLD', candidateId: HOLD_ID, note: 'HBAR range fine on 2025-12-05' },
      { ts: EARN_TS - 30 * 3600, action: 'EXECUTE', candidateId: 'V2_W5_F100+P2_W5_F25', note: 'entered SAUCE pool 2 range, exited V156' },
    ],
    ...overrides,
  };
}

/** Wire-form earning decision (what a model emits). */
export function earnWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'EXECUTE',
    candidateId: BEST_ID,
    justification: 'HOLD+P2_W2_F25 has the best score 4.2 USD, beating HOLD by 3.7 USD, above the 0.8 USD buffer.',
    riskNotes: [],
    anomalyFlags: [],
    citedFigures: [
      { name: `${BEST_ID}.score`, value: 4.2 },
      { name: `${BEST_ID}.dHoldUsd`, value: 3.7 },
      { name: 'engine.bufferUsd', value: 0.8 },
    ],
    adjustments: null,
    adjustmentReason: '',
    ...over,
  };
}

export function adjWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { incentiveHaircut: 0, rVolMultiplier: 1, sVolMultiplier: 1, crowdingMultiplier: 1, excludePools: [], ...over };
}
