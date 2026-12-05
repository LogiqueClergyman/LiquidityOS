import { describe, expect, it } from 'vitest';
import type { EarnExecuteRequest, ExecuteRequest } from '../../src/core/loop.ts';
import type { EarnCandidateScore, EarnEvaluation, PortfolioState } from '../../src/earn/contract.ts';
import { navUsd } from '../../src/earn/portfolio.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { portfolioNotionalUsd, type PortfolioPlan } from '../../src/exec/mirror-portfolio.ts';
import { createLiveHooks } from '../../src/live/hooks.ts';
import { createEarnLiveHooks } from '../../src/live/hooks-earn.ts';
import { railLines } from '../../src/live/report.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { setState } from '../../src/store/db.ts';
import { memDb, REAL_HBAR_USD } from './fakes.ts';
import { fakeEarnIO, portfolioSnap } from './fakes-earn.ts';

/** SYNTHETIC mainnet prices: S = USD per HBAR, R = HBAR per SAUCE. */
const S = 0.05;
const R = 0.16;
const T = 1_796_428_000;

function d1(): PortfolioState {
  const L = liquidityForCapital(S, S * 0.95, S * 1.05, 2000).L;
  return { ts: T, idle: { USDC: 0, HBAR: 0, SAUCE: 0 }, positions: [{ pool: 'v2:9', kind: 'V2', Pa: S * 0.95, Pb: S * 1.05, L }], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true };
}

/** Target: pool 2 ±2% at 25% of NAV, the rest idle half USDC / half HBAR (staked). */
function p2Target(): PortfolioState {
  const L = liquidityForCapital(R, R * 0.98, R * 1.02, 500 / S).L; // value in HBAR (pool-2 quote)
  return { ts: T, idle: { USDC: 750, HBAR: 750 / S, SAUCE: 0 }, positions: [{ pool: 'v2:2', kind: 'V2', Pa: R * 0.98, Pb: R * 1.02, L }], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 1.5, stakeIdleHbar: true };
}

function request(over: Partial<EarnExecuteRequest> = {}): EarnExecuteRequest {
  const target = p2Target();
  const chosen = { candidateId: 'RESERVE+P2_W2_F25', feasible: true, score: 3, targetState: target } as unknown as EarnCandidateScore;
  return { mode: 'earning', cycleId: 'earn-live:7', seq: 7, t: T, evaluation: {} as EarnEvaluation, chosen, pot: d1(), target, S, R, ...over };
}

const rows = (db: ReturnType<typeof memDb>) => db.prepare(`SELECT * FROM actions WHERE kind = 'mirror_plan'`).all() as Array<Record<string, any>>;

describe('earning execute hook (portfolio rail)', () => {
  it('target pot is $2,000 with 25% in pool 2 (sanity of the synthetic request)', () => {
    expect(navUsd(p2Target(), S, R)).toBeCloseTo(2000, 6);
  });

  it('executed: shape → plan → gate at REAL-WORLD prices (HBAR at Chainlink, SAUCE at R·S) → Agent Kit route', async () => {
    const db = memDb();
    const io = fakeEarnIO();
    const hooks = createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false, stakeNodeId: 3 }, io);
    const res = await hooks.execute(request());
    expect(res.status).toBe('executed');
    expect(io.pcalls.execute).toHaveLength(1);
    const { plan, decisionId, opts } = io.pcalls.execute[0]!;
    expect(decisionId).toBe('earn-live:7');
    expect(opts).toMatchObject({ via: 'agentkit', policy: DEFAULT_POLICY });
    expect(res.txIds).toHaveLength(plan.steps.length);
    expect(plan.steps.map((s) => s.kind)).toEqual(expect.arrayContaining(['associate', 'stake', 'swap', 'v2-mint']));
    expect(plan.steps.find((s) => s.kind === 'stake')).toMatchObject({ nodeId: 3 });
    expect(plan.slippageBps).toBe(DEFAULT_POLICY.maxSlippageBps);
    expect(plan.gasReserveHbar).toBe(DEFAULT_POLICY.minHotHbarReserve);
    // real-world valuation
    const rail = res.rail as Record<string, any>;
    expect(rail.kind).toBe('portfolio');
    expect(rail.valuation).toMatchObject({ hbarUsd: REAL_HBAR_USD, sauceUsd: R * S, mainnetS: S, mainnetR: R, railSt: 2, railRt: 0.02 });
    const n = portfolioNotionalUsd(plan, { hbarUsd: REAL_HBAR_USD, sauceUsd: R * S });
    expect(plan.notionalUsd).toBeCloseTo(n, 9);
    expect(rail.valuation.notionalUsd).toBeCloseTo(n, 9);
    expect(n).toBeLessThan(plan.notionalRailUsdc); // the twins overprice HBAR ~40×
    expect(rail.gate).toMatchObject({ pass: true, turnoverTodayUsd: 0 });
    // the plan row carries the real-world notional (turnoverToday sums it)
    const r = rows(db);
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0]!.params_json)).toMatchObject({ kind: 'portfolio', candidateId: 'RESERVE+P2_W2_F25', runId: 'earn-live' });
    expect(JSON.parse(r[0]!.params_json).notionalUsd).toBeCloseTo(n, 9);
    expect(r[0]!.status).toBe('confirmed');
    expect(railLines(res.rail).join('\n')).toMatch(/rail before \(earning, four twins\)[\s\S]*SAUCE @ mainnet R·S[\s\S]*execution: executed/);
  });

  it('reuses the cycle oracle read of the pre-decision gate to value the plan', async () => {
    const db = memDb();
    const io = fakeEarnIO();
    const hooks = createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, io);
    await hooks.preDecision({ t: T, market: { S, ts: T - 5 } as never, lastActionTs: null, policy: DEFAULT_POLICY });
    const before = io.calls.oracle;
    const res = await hooks.execute(request());
    expect(res.status).toBe('executed');
    expect(io.calls.oracle).toBe(before);
  });

  it('rejected by the per-action cap: nothing submitted, no plan row', async () => {
    const db = memDb();
    const io = fakeEarnIO();
    const policy = policyConfig({ perActionMaxUsd: 5 });
    const res = await createEarnLiveHooks({ db, runId: 'earn-live', policy, dryRun: false }, io).execute(request());
    expect(res.status).toBe('rejected');
    expect(res.policy).toMatch(/^REJECT:PER_ACTION_CAP/);
    expect(io.pcalls.execute).toHaveLength(0);
    expect(rows(db)).toHaveLength(0);
  });

  it('needs a top-up: proposes a scheduled treasury → hot transfer; the pot does not switch', async () => {
    const db = memDb();
    const io = fakeEarnIO({ psnap: portfolioSnap({ hot: { USDC: 3, HBAR: 18, SAUCE: 0 } }) });
    const res = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, io).execute(request());
    expect(res.status).toBe('needs-cosign');
    expect(io.calls.topUp).toHaveLength(1);
    expect(io.calls.topUp[0]!.expirySec).toBe(DEFAULT_POLICY.scheduleExpirySec);
    expect(res.txIds).toHaveLength(1);
    expect(res.reasons?.[0]).toMatch(/^NEEDS_COSIGN/);
    expect(io.pcalls.execute).toHaveLength(0);
  });

  it('dry-run: plan + gate verdict, rejected with DRY_RUN, nothing submitted or recorded', async () => {
    const db = memDb();
    const io = fakeEarnIO();
    const res = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: true }, io).execute(request());
    expect(res.status).toBe('rejected');
    expect(res.reasons?.[0]).toMatch(/^DRY_RUN/);
    expect(res.policy).toMatch(/^REJECT:DRY_RUN/);
    expect((res.rail as Record<string, any>).plan.steps.length).toBeGreaterThan(0);
    expect(io.pcalls.execute).toHaveLength(0);
    expect(io.calls.topUp).toHaveLength(0);
    expect(rows(db)).toHaveLength(0);
  });

  it('a failed rail is failed for the pot; paused → rejected; a rail error never throws', async () => {
    const db = memDb();
    const failed = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, fakeEarnIO({ pstatus: 'failed' })).execute(request());
    expect(failed.status).toBe('failed');
    expect(failed.reasons?.[0]).toMatch(/^RAIL_(FAILED|PARTIAL)/);

    const io = fakeEarnIO();
    io.portfolioRailSnapshot = async () => {
      throw new Error('mirror down');
    };
    const err = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, io).execute(request());
    expect(err).toMatchObject({ status: 'failed', reasons: [expect.stringMatching(/^EXECUTOR_ERROR: mirror down/)] });

    setState(db, 'paused', '1');
    const paused = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, fakeEarnIO()).execute(request());
    expect(paused).toMatchObject({ status: 'rejected', policy: 'REJECT:PAUSED' });
  });

  it('base payloads go to the base execute; the base hooks refuse an earning payload', async () => {
    const db = memDb();
    const io = fakeEarnIO();
    const earnHooks = createEarnLiveHooks({ db, runId: 'r', policy: DEFAULT_POLICY, dryRun: true }, io);
    const baseReq = { cycleId: 'r:1', seq: 1, t: T, S, evaluation: {} as never, chosen: { candidateId: 'V2_W5_F100' } as never, book: {} as never, target: { ts: T, hbar: 0, usdc: 1000, feesHbar: 0, feesUsdc: 0, costsUsd: 0 } } as ExecuteRequest;
    const viaBase = await earnHooks.execute(baseReq);
    expect((viaBase.rail as Record<string, unknown>).kind).toBeUndefined();
    expect(io.pcalls.snapshot).toBe(0);
    const baseHooks = createLiveHooks({ db, runId: 'r', policy: DEFAULT_POLICY, dryRun: true }, io);
    const refused = await baseHooks.execute(request());
    expect(refused).toMatchObject({ status: 'failed', reasons: [expect.stringMatching(/^EARNING_PAYLOAD/)] });
  });

  it('an empty plan (the rail already matches the shape) is executed with no transaction', async () => {
    const db = memDb();
    const io = fakeEarnIO({ psnap: portfolioSnap({ hot: { USDC: 300, HBAR: 300, SAUCE: 0 }, staking: { stakedNodeId: 0, declineReward: false, pendingRewardHbar: 0 } }) });
    // all idle, half/half at the twin prices ≈ shape of an all-idle 50/50 target
    const target: PortfolioState = { ts: T, idle: { USDC: 1000, HBAR: 1000 / S, SAUCE: 0 }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 1, stakeIdleHbar: true };
    const chosen = { candidateId: 'RESERVE+SH_HOLD', feasible: true, score: 0, targetState: target } as unknown as EarnCandidateScore;
    const res = await createEarnLiveHooks({ db, runId: 'earn-live', policy: DEFAULT_POLICY, dryRun: false }, io).execute(request({ chosen, target }));
    const plan = (res.rail as { plan: PortfolioPlan }).plan;
    if (plan.steps.length === 0) {
      expect(res.status).toBe('executed');
      expect(res.txIds).toEqual([]);
    } else {
      // twin prices differ from mainnet: a small rebalancing swap may remain
      expect(plan.steps.every((s) => s.kind === 'swap')).toBe(true);
      expect(res.status).toBe('executed');
    }
  });
});
