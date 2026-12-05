/**
 * Fixtures for the agent session runtime tests (A3): a synthetic SessionSnapshot with distinctive price levels and
 * timestamps (so leak tests can search for them), fake injected tool implementations (REAL keys in their outputs, to
 * exercise the anonymizer), a fake memory reader and a configurable fake validator. Every number is synthetic.
 */
import { liquidityForCapital, liquidityV1ForCapital } from '../../src/engine/clmm.ts';
import { makeRng } from '../../src/engine/prng.ts';
import { DEFAULT_MANDATE, type PortfolioMarket, type PortfolioState } from '../../src/earn/contract.ts';
import {
  AGENT_ENGINE_VERSION,
  RISK_BUDGETS,
  type MemoryReader,
  type SessionSnapshot,
  type StandingRule,
  type TargetSpec,
  type ValidationResult,
} from '../../src/agentic/contract.ts';
import type { ImplResult, ToolImpls, ValidateInput } from '../../src/agentic/tools/types.ts';
import { jcs } from '../../src/agentic/session/canonical.ts';

export const FIX_S = 0.0873; // USD per HBAR (distinctive level, must never reach the model)
export const FIX_R = 0.1371; // HBAR per SAUCE
export const FIX_T = 1_792_022_400; // 2026-10-15T… (must never reach the model)
export const FIX_EPOCH = 4242;

function series(seed: string, n: number, sigma: number): number[] {
  const rng = makeRng(seed);
  return Array.from({ length: n }, () => sigma * rng.normal());
}

function market(): PortfolioMarket {
  const n = 2016;
  return {
    ts: FIX_T,
    base: {
      ts: FIX_T,
      S: FIX_S,
      returns5m: series('11'.repeat(16), n, 0.0015),
      volumes5mUsd: Array.from({ length: n }, () => 2000),
      hourlyReturns: series('22'.repeat(16), 720, 0.006),
      liquidityProfile: { constantLraw: 2e14 },
      feeRate: 0.0015,
      lpShare: 0.75,
      v1: { volumes5mUsd: Array.from({ length: n }, () => 50), poolLraw: 1e13, feeRate: 0.003, lpShare: 5 / 6 },
    },
    R: FIX_R,
    rReturns5m: series('33'.repeat(16), n, 0.001),
    rHourlyReturns: series('44'.repeat(16), 720, 0.004),
    p9Incentives: [],
    v160: { incentives: [], lpSupplyRaw: 6e12, stakedLpRaw: 5.5e12 },
    p2: {
      pool: 'v2:2',
      P: FIX_R,
      volumes5mUsd: Array.from({ length: n }, () => 300),
      liquidityProfile: { constantLraw: 6e14 },
      feeRate: 0.003,
      lpShare: 5 / 6,
      tickSpacing: 60,
      lScale: 1e7,
      incentives: [{ program: 'lari', asset: 'SAUCE', ratePerSec: 0.12, quality: 'exact', epoch: FIX_EPOCH }],
    },
    v156: {
      pool: 'v1:156',
      P: FIX_R,
      volumes5mUsd: Array.from({ length: n }, () => 30),
      poolLraw: 1.3e14,
      feeRate: 0.003,
      lpShare: 5 / 6,
      lScale: 1e7,
      incentives: [],
      lpSupplyRaw: 1.2e14,
      stakedLpRaw: 1.1e14,
    },
    stakingAprHbar: 0.0185,
  };
}

function pot(): PortfolioState {
  const pa = FIX_R * (1 - 0.012);
  const pb = FIX_R * (1 + 0.012);
  const v2 = liquidityForCapital(FIX_R, pa, pb, 500 / FIX_S); // $500 in HBAR units
  const v1 = liquidityV1ForCapital(FIX_S, 300);
  return {
    ts: FIX_T,
    idle: { USDC: 640, HBAR: 4000, SAUCE: 1200 },
    positions: [
      { pool: 'v2:2', kind: 'V2', Pa: pa, Pb: pb, L: v2.L },
      { pool: 'v1:160', kind: 'V1', L: v1.L, staked: true },
    ],
    accrued: { USDC: 1.5, HBAR: 12, SAUCE: 30 },
    costsUsd: 3.2,
    stakeIdleHbar: true,
  };
}

export const ENGINE_RULE: StandingRule = {
  pool: 'v2:2',
  kind: 'recentre',
  widthPct: 1.2,
  checkSec: 300,
  delaySec: 0,
  thresholdPct: 0,
  minIncentiveUsdPerDay: null,
  exitIfIncentiveBelowUsdPerDay: 2,
  stopLossPctNav: null,
  maxFiresPer24h: 2,
  expiresInH: 48,
};

export const ENGINE_TARGET: TargetSpec = { legs: [{ pool: 'v2:2', widthPct: 1.2, fracNav: 0.25 }] };

export function makeSnapshot(over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  const n = 8640;
  const vol = (base: number, seed: string): number[] => series(seed, n, 0.2).map((x) => base * Math.exp(x));
  return {
    v: 1,
    engineVersion: AGENT_ENGINE_VERSION,
    sessionId: 'run-test:S7',
    runId: 'run-test',
    seq: 7,
    t: FIX_T,
    mode: 'replay',
    trigger: ['EPOCH_CHANGE', 'HEARTBEAT'],
    pot: pot(),
    market: market(),
    history: {
      stepSec: 300,
      endTs: FIX_T,
      sRet: series('55'.repeat(16), n, 0.0015),
      rRet: series('66'.repeat(16), n, 0.001),
      vol: { 'v2:9': vol(2000, '77'.repeat(16)), 'v1:160': vol(50, '88'.repeat(16)), 'v2:2': vol(300, '99'.repeat(16)), 'v1:156': vol(30, 'aa'.repeat(16)) },
      hourlyS: series('bb'.repeat(16), 720, 0.006),
      hourlyR: series('cc'.repeat(16), 720, 0.004),
      liquidity: {
        'v2:9': { lraw: [1e14, 2e14, 3e14], timeWeights: [1, 2, 1], notionalWeights: [1, 1, 1] },
        'v2:2': { lraw: [4e14, 6e14, 9e14], timeWeights: [1, 3, 1], notionalWeights: [2, 1, 1] },
      },
      containsJump: false,
    },
    incentives: {
      epoch: FIX_EPOCH,
      hoursToEpoch: 37.5,
      usdPerDayPer1k: { 'v2:2': 4.237, 'v1:156': 0.81 },
      trend: { 'v2:2': [1.21, 1.08, 1], 'v1:156': [1, 1, 1] },
    },
    mandate: { ...DEFAULT_MANDATE },
    risk: RISK_BUDGETS.balanced,
    engine: {
      id: 'v2:2_W1.2_F25_RECENTRE',
      decision: 'PROPOSE',
      target: ENGINE_TARGET,
      rule: ENGINE_RULE,
      meanPctNav: 0.6512,
      worstWeekPctNav: 1.9031,
      menu: [
        { id: 'HOLD', meanPctNav: 0, p05PctNav: -0.2, worstWeekPctNav: 0.4, costUsd: 0, pass: true },
        { id: 'v2:2_W1.2_F25_RECENTRE', meanPctNav: 0.6512, p05PctNav: -0.91, worstWeekPctNav: 1.9031, costUsd: 0.4213, pass: true },
        { id: 'v2:2_W0.6_F40_RECENTRE', meanPctNav: 0.98, p05PctNav: -1.7, worstWeekPctNav: 3.42, costUsd: 0.55, pass: false },
        { id: 'RESERVE', meanPctNav: -0.2, p05PctNav: -0.2, worstWeekPctNav: 0.1, costUsd: 0.31, pass: true },
      ],
      reason: 'v2:2 recentre beats HOLD by 0.65% NAV (SAUCE incentives up)',
    },
    activeRules: [
      {
        id: 'R3',
        version: 1,
        rule: ENGINE_RULE,
        status: 'ACTIVE',
        createdTs: FIX_T - 9 * 3600,
        expiresTs: FIX_T + 39 * 3600,
        firesTotal: 4,
        fires24h: 1,
        netVsHoldUsd: 4.1,
      },
    ],
    memory: {
      head: '9c1e4a7b2f60d1aa77',
      digestJson: JSON.stringify({ plan: { t: 'Keep POOL_3 near 25% while incentives hold (HBAR leg idle)', age: 9 }, recent: { c: ['id', 'act'], r: [['D6', 'HOLD']] } }),
    },
    stats: { hoursSinceLastSession: 4, sessionsSoFar: 6 },
    ...over,
  };
}

// ───────────────────────────────── fake implementations ─────────────────────────────────

const sameRule = (a: StandingRule | null, b: StandingRule | null): boolean => jcs(a) === jcs(b);
const sameTarget = (a: TargetSpec | null, b: TargetSpec | null): boolean => jcs(a) === jcs(b);

export interface FakeImplOptions {
  /** Validation results returned in order (overrides the default rule-based validator). */
  validations?: ValidationResult[];
  /** Pad evaluate_target outputs to force truncation. */
  bigOutput?: boolean;
  /** quick_check throws (INTERNAL). */
  quickCheckThrows?: boolean;
}

export interface FakeImpls extends ToolImpls {
  validateCalls: ValidateInput[];
  evalSeeds: string[];
}

export function fakeImpls(opts: FakeImplOptions = {}): FakeImpls {
  const validateCalls: ValidateInput[] = [];
  const evalSeeds: string[] = [];
  const queue = opts.validations ? [...opts.validations] : null;
  const memory: MemoryReader = {
    decisions: (q) => ({ c: ['id', 'ageH', 'act'], r: [['D6', 4, 'HOLD'], ['D5', 8, 'PROPOSE']], q }),
    decision: (id, detail) => ({ id, detail, outcome: { realVsHoldUsd: 2.214 } }),
    stats: (q) => ({ c: ['group', 'n', 'value'], r: [['all', 30, 0.8412]], q }),
    notes: (q) => ({ c: ['id', 'kind', 'text'], r: [['N2', 'LESSON', 'wider POOL_3 band after falling incentives']], q }),
  };
  const impls: FakeImpls = {
    validateCalls,
    evalSeeds,
    evaluateTarget(_snap, target, rule, seed): ImplResult {
      evalSeeds.push(seed);
      const frac = target.legs.reduce((s, l) => s + l.fracNav, 0);
      const ww = 0.4 + frac * 7.2;
      const pass = ww <= 3;
      const data: Record<string, unknown> = {
        pass,
        failCodes: pass ? [] : ['RISK_BUDGET'],
        meanPctNav: 0.3 + frac * 1.37 + parseInt(seed.slice(0, 4), 16) / 1e7,
        p05PctNav: -frac * 3.1,
        worstWeekPctNav: ww,
        limitWorstWeekPctNav: 3,
        stressPctNav: frac * 9.4,
        costUsd: 0.42 + frac,
        mandate: { usdShare: 0.4612, sauceShare: 0.1823, ok: true },
        components: { feesUsd: 1.2345, lariUsd: 3.456, stakingUsd: 0.12, costsUsd: -0.42 },
        legs: target.legs.map((l) => ({ pool: l.pool, widthPct: l.widthPct, fracNav: l.fracNav })),
        rule: rule ? { pool: rule.pool, kind: rule.kind } : null,
      };
      if (opts.bigOutput) data.paths = Array.from({ length: 900 }, (_, i) => i * 1.5);
      return { ok: true, data };
    },
    simulatePolicy(_snap, req, seed): ImplResult {
      return {
        ok: true,
        data: {
          seed: seed.slice(0, 8),
          rows: [{ id: 'HOLD', meanPctNav: 0, cvar5PctNav: -0.4 }, ...req.variants.map((v, i) => ({ id: v.id, meanPctNav: 0.5 + i / 10, cvar5PctNav: -1.9 - i, pool: v.target.legs[0]?.pool ?? null }))],
          notes: ['history contains no HBAR jump'],
        },
      };
    },
    quickCheck(_snap, req): ImplResult {
      if (opts.quickCheckThrows) throw new Error('boom v2:2');
      if (req.fracNav > 0.4) return { ok: false, err: 'NOT_REALIZABLE', hint: 'position too large for v2:2 at this width' };
      return { ok: true, data: { pool: req.pool, perDayBp: { lari: 74.1, fees: 44.6, lvr: 53.6, net: 28.3 }, recentresPerDay: { empirical30d: 0.94, gbm: 2.06 } } };
    },
    volForecasts: (_s, req) => ({ ok: true, data: { series: req.series, sigma24hPct: { S: 3.99, R: 1.39 } } }),
    backtestRule: (_s, req) => ({ ok: true, data: { rules: req.rules.map((r) => ({ id: r.id, excessUsd: 16.64 })), caveats: ['one realized path'] } }),
    capacity: (_s, req) => ({ ok: true, data: { pool: req.pool, curve: { c: ['positionUsd', 'netUsdDay'], r: [[250, 0.98], [500, 2.32]] } } }),
    inspectPool: (_s, req) => ({ ok: true, data: { pool: req.pool, view: req.view, rows: { c: ['dPct', 'lIdx'], r: [[-1.2, 0.8], [0, 1], [1.2, 1.3]] } } }),
    memory,
    validateProposal(input: ValidateInput): ValidationResult {
      validateCalls.push(input);
      if (queue) {
        const next = queue.shift();
        if (!next) throw new Error('fake validator: no result left');
        return next;
      }
      const d = input.decision;
      if (d.decision === 'HOLD') return { accepted: true, codes: [], forModel: {} };
      const ev = input.evaluations.find((e) => sameTarget(e.target, d.target) && sameRule(e.rule, d.rule) && d.cites.includes(e.id));
      if (!ev) return { accepted: false, codes: ['NOT_EVALUATED'], forModel: { hint: 'cite a passing evaluate_target with the identical target and rule' } };
      const data = ev.data as { pass: boolean; worstWeekPctNav: number };
      if (!data.pass) return { accepted: false, codes: ['RISK_BUDGET'], forModel: { worstWeekPctNav: data.worstWeekPctNav, limit: 3, sauceShare: 0.18 } };
      return { accepted: true, codes: [], forModel: {}, costUsd: 0.67 };
    },
  };
  return impls;
}

/** Model-facing (aliased) forms used in scripted calls. */
export const MODEL_RULE = {
  pool: 'POOL_3',
  kind: 'recentre',
  widthPct: 1.2,
  checkSec: 300,
  delaySec: 0,
  thresholdPct: 0,
  minIncentiveUsdPerDay: 0,
  exitIfIncentiveBelowUsdPerDay: 2,
  stopLossPctNav: 0,
  maxFiresPer24h: 2,
  expiresInH: 48,
};

export function modelTarget(frac = 0.25): { legs: Array<{ pool: string; widthPct: number | null; fracNav: number }>; idleUsdShare: number | null } {
  return { legs: [{ pool: 'POOL_3', widthPct: 1.2, fracNav: frac }], idleUsdShare: null };
}

export function proposeInput(frac: number, cites: string[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    decision: 'PROPOSE',
    target: modelTarget(frac),
    rule: MODEL_RULE,
    justification: 'mean 0.64 vs HOLD 0, worst week 2.2 within 3 (t1)',
    cites,
    confidence: 'medium',
    memory: null,
    ...over,
  };
}

export const HOLD_INPUT = { decision: 'HOLD', target: null, rule: null, justification: 'no option beats HOLD after costs (B)', cites: ['B'], confidence: 'medium', memory: null };
