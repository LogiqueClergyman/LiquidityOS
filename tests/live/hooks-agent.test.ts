/**
 * Agent-mode live hooks (src/live/hooks-agent.ts) on SYNTHETIC fakes: executed / rejected / needs-cosign (owner
 * approval, top-up) / dry-run, the real-world notional valuation, approval consumption, v2 receipts and the live
 * grading source. No network.
 */
import { describe, expect, it } from 'vitest';
import type { AgentDecision, TargetSpec } from '../../src/agentic/contract.ts';
import type { EarnExecuteRequest } from '../../src/core/loop.ts';
import type { AgentExecuteRequest } from '../../src/core/loop-agent.ts';
import type { EarnCandidateScore, EarnEvaluation, PortfolioState } from '../../src/earn/contract.ts';
import { navUsd } from '../../src/earn/portfolio.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { portfolioNotionalUsd, type PortfolioPlan } from '../../src/exec/mirror-portfolio.ts';
import { buildReceiptV2, verifyReceiptV2Hash, type ReceiptV2Fields } from '../../src/ledger/receipts-v2.ts';
import { canonicalJson } from '../../src/lib/hash.ts';
import { LookaheadError } from '../../src/data/source.ts';
import {
  agentActionLabel,
  agentNotionalUsd,
  APPROVAL_PREFIX,
  approvalKey,
  approvedPolicy,
  createAgentLiveHooks,
  findApproval,
  LiveGradeSource,
  type AgentLiveIO,
} from '../../src/live/hooks-agent.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { getState, setState, type DB } from '../../src/store/db.ts';
import { insertScheduleRow } from '../../src/treasury/schedule.ts';
import { earnHistory } from '../core/synthetic-earn.ts';
import { memDb, REAL_HBAR_USD } from './fakes.ts';
import { fakeEarnIO, portfolioSnap, type FakeEarnIO } from './fakes-earn.ts';

/** SYNTHETIC mainnet prices: S = USD per HBAR, R = HBAR per SAUCE. */
const S = 0.05;
const R = 0.16;
const T = 1_796_428_000;

function d1(): PortfolioState {
  const L = liquidityForCapital(S, S * 0.95, S * 1.05, 2000).L;
  return { ts: T, idle: { USDC: 0, HBAR: 0, SAUCE: 0 }, positions: [{ pool: 'v2:9', kind: 'V2', Pa: S * 0.95, Pb: S * 1.05, L }], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true };
}

function p2Target(): PortfolioState {
  const L = liquidityForCapital(R, R * 0.98, R * 1.02, 500 / S).L;
  return { ts: T, idle: { USDC: 750, HBAR: 750 / S, SAUCE: 0 }, positions: [{ pool: 'v2:2', kind: 'V2', Pa: R * 0.98, Pb: R * 1.02, L }], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 1.5, stakeIdleHbar: true };
}

const SPEC: TargetSpec = { legs: [{ pool: 'v2:2', widthPct: 2.4, fracNav: 0.25 }] };

function sessionReq(over: Partial<AgentExecuteRequest> = {}): AgentExecuteRequest {
  const decision: AgentDecision = { decision: 'PROPOSE', target: SPEC, rule: null, justification: 'synthetic', cites: [], confidence: 'medium', memory: null };
  return { mode: 'agent', decider: 'agent', kind: 'session', cycleId: 'agent-live:7', seq: 7, t: T, decision, validation: null, pot: d1(), target: p2Target(), costUsd: 1.5, notionalUsd: 520, S, R, requiresCosign: false, ...over };
}

function fireReq(over: Partial<AgentExecuteRequest> = {}): AgentExecuteRequest {
  return sessionReq({ kind: 'rule-fire', cycleId: 'agent-live:9', seq: 9, decision: { ruleId: 'R1', version: 2, action: 'recentre', reason: null, spec: SPEC, keep: [] }, ...over });
}

type AgentIO = FakeEarnIO & AgentLiveIO & { v2: string[] };

function agentIO(o: Parameters<typeof fakeEarnIO>[0] = {}): AgentIO {
  const io = fakeEarnIO(o);
  const v2: string[] = [];
  let seq = 100;
  return Object.assign(io, {
    v2,
    async publishReceiptV2(json: string) {
      v2.push(json);
      seq += 1;
      return { status: 'published', sequence: seq, txId: `0.0.7@${T}.000000${seq}` };
    },
  });
}

const planRows = (db: DB) => db.prepare(`SELECT * FROM actions WHERE kind = 'mirror_plan'`).all() as Array<Record<string, any>>;
const hooksFor = (db: DB, io: AgentIO, over: Partial<Parameters<typeof createAgentLiveHooks>[0]> = {}) => createAgentLiveHooks({ db, runId: 'agent-live', policy: DEFAULT_POLICY, dryRun: false, ...over }, io);

describe('agent execute hook (portfolio rail)', () => {
  it('sanity: the synthetic target pot is $2,000 with 25% in pool 2', () => {
    expect(navUsd(p2Target(), S, R)).toBeCloseTo(2000, 6);
  });

  it('executed: shape → plan → gate at REAL-WORLD prices → Agent Kit route; the rail records the agent action', async () => {
    const db = memDb();
    const io = agentIO();
    const res = await hooksFor(db, io, { stakeNodeId: 3 }).execute(sessionReq());
    expect(res.status).toBe('executed');
    expect(io.pcalls.execute).toHaveLength(1);
    const { plan, decisionId, opts } = io.pcalls.execute[0]!;
    expect(decisionId).toBe('agent-live:7');
    expect(opts).toMatchObject({ via: 'agentkit', policy: DEFAULT_POLICY });
    expect(res.txIds).toHaveLength(plan.steps.length);
    const rail = res.rail as Record<string, any>;
    expect(rail.kind).toBe('portfolio');
    expect(rail.agent).toMatchObject({ kind: 'session', decider: 'agent', label: 'v2:2/W2.4/F25', requiresCosign: false, loopNotionalUsd: 520 });
    expect(rail.valuation).toMatchObject({ hbarUsd: REAL_HBAR_USD, sauceUsd: R * S, mainnetS: S, mainnetR: R });
    const r = planRows(db);
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0]!.params_json)).toMatchObject({ kind: 'portfolio', agent: 'session', decider: 'agent', candidateId: 'v2:2/W2.4/F25', runId: 'agent-live' });
    expect(r[0]!.status).toBe('confirmed');
  });

  it('notional valuation: HBAR at Chainlink, SAUCE at mainnet R·S, USDC at $1 (not the testnet twin prices)', async () => {
    const db = memDb();
    const io = agentIO();
    const res = await hooksFor(db, io).execute(sessionReq());
    const plan = io.pcalls.execute[0]!.plan;
    const n = agentNotionalUsd(plan, { priceUsd: REAL_HBAR_USD, updatedAt: 0 }, S, R);
    expect(n).toBeCloseTo(portfolioNotionalUsd(plan, { hbarUsd: REAL_HBAR_USD, sauceUsd: R * S }), 9);
    expect(plan.notionalUsd).toBeCloseTo(n, 9);
    expect((res.rail as Record<string, any>).valuation.notionalUsd).toBeCloseTo(n, 9);
    expect(n).toBeLessThan(plan.notionalRailUsdc); // the twins overprice HBAR ~40×
    expect(JSON.parse(planRows(db)[0]!.params_json).notionalUsd).toBeCloseTo(n, 9);
  });

  it('reuses the cycle oracle read of the pre-decision gate', async () => {
    const db = memDb();
    const io = agentIO();
    const hooks = hooksFor(db, io);
    await hooks.preDecision({ t: T, market: { S, ts: T - 5 } as never, lastActionTs: null, policy: DEFAULT_POLICY });
    const before = io.calls.oracle;
    expect((await hooks.execute(sessionReq())).status).toBe('executed');
    expect(io.calls.oracle).toBe(before);
  });

  it('rejected by another executor reason (daily turnover): nothing submitted, no approval or top-up proposed', async () => {
    const db = memDb();
    const io = agentIO();
    const res = await hooksFor(db, io, { policy: policyConfig({ dailyTurnoverMaxUsd: 10 }) }).execute(sessionReq({ requiresCosign: true }));
    expect(res.status).toBe('rejected');
    expect(res.policy).toMatch(/^REJECT:DAILY_TURNOVER_CAP/);
    expect(io.pcalls.execute).toHaveLength(0);
    expect(io.calls.topUp).toHaveLength(0);
    expect(planRows(db)).toHaveLength(0);
  });

  it('needs-cosign (above the autonomy cap): an owner-approval schedule is proposed; the pot does not switch', async () => {
    const db = memDb();
    const io = agentIO();
    const req = sessionReq({ requiresCosign: true });
    const res = await hooksFor(db, io).execute(req);
    expect(res.status).toBe('needs-cosign');
    expect(io.pcalls.execute).toHaveLength(0);
    expect(io.calls.topUp).toHaveLength(1);
    const key = approvalKey(req);
    expect(io.calls.topUp[0]).toMatchObject({ amountHbar: 1, memo: `${APPROVAL_PREFIX}${key}`, expirySec: DEFAULT_POLICY.scheduleExpirySec });
    expect(io.calls.topUp[0]!.reason).toMatch(new RegExp(`^${APPROVAL_PREFIX}${key} .*notional=\\d+\\.\\d\\d`));
    expect(res.reasons?.[0]).toMatch(/^NEEDS_COSIGN: .*npm run cosign -- 0\.0\.424242/);
    expect((res.rail as Record<string, any>).topUp.cosign).toBe('npm run cosign -- 0.0.424242');
    expect(res.txIds).toHaveLength(1);
  });

  it('the per-action cap of the executor routes to co-sign (not a rejection)', async () => {
    const db = memDb();
    const io = agentIO();
    const res = await hooksFor(db, io, { policy: policyConfig({ perActionMaxUsd: 5 }) }).execute(sessionReq());
    expect(res.status).toBe('needs-cosign');
    expect(io.calls.topUp[0]!.memo).toMatch(new RegExp(`^${APPROVAL_PREFIX}`));
  });

  it('a pending approval is reused; once co-signed (executed) it is consumed by the next proposal of the same decision', async () => {
    const db = memDb();
    const io = agentIO();
    const req = sessionReq({ requiresCosign: true });
    const key = approvalKey(req);
    const nowMs = io.nowSec() * 1000;
    insertScheduleRow(db, { id: 'row-1', schedule_id: '0.0.555', amount_hbar: 1, expires_at: nowMs + 3_600_000, status: 'pending', reason: `${APPROVAL_PREFIX}${key} cycle x notional=700.00` });
    const pending = await hooksFor(db, io).execute(req);
    expect(pending.status).toBe('needs-cosign');
    expect(pending.reasons?.[0]).toMatch(/approval 0\.0\.555 .* pending/);
    expect(io.calls.topUp).toHaveLength(0);

    // the owner co-signs: the schedule executes
    db.prepare(`UPDATE schedules SET status = 'executed', executed_at = ? WHERE id = 'row-1'`).run(nowMs - 60_000);
    expect(findApproval(db, key, io.nowSec()).granted?.id).toBe('row-1');
    const ok = await hooksFor(db, io).execute(req);
    expect(ok.status).toBe('executed');
    expect(ok.policy).toBe('COSIGN');
    const execPolicy = io.pcalls.execute[0]!.opts!.policy!;
    expect(execPolicy.perActionMaxUsd).toBeGreaterThanOrEqual(io.pcalls.execute[0]!.plan.notionalUsd);
    expect((ok.rail as Record<string, any>).approval).toMatchObject({ granted: true, scheduleId: '0.0.555', key });
    expect(getState(db, 'agent_approval_used:row-1')).toBe('agent-live:7');

    // consumed: the next one needs a new approval
    const again = await hooksFor(db, io).execute(req);
    expect(again.status).toBe('needs-cosign');
    expect(io.calls.topUp).toHaveLength(1);
  });

  describe('OWNER_SIGNING=auto (testnet)', () => {
    /** Fake IO whose proposeTopUp co-signs at creation (like the network IO with an owner key) and records the row. */
    function autoIO(db: DB, o: Parameters<typeof fakeEarnIO>[0] = {}, inner = 'SUCCESS'): AgentIO & { cosigned: string[]; topUpTxIds: string[] } {
      const io = agentIO(o) as AgentIO & { cosigned: string[]; topUpTxIds: string[] };
      const base = io.proposeTopUp.bind(io);
      io.cosigned = [];
      io.topUpTxIds = [];
      io.proposeTopUp = async (req) => {
        const p = await base(req);
        io.topUpTxIds.push(p.txId);
        const rowId = `auto-${io.calls.topUp.length}`;
        insertScheduleRow(db, { id: rowId, schedule_id: p.scheduleId, scheduled_tx_id: p.scheduledTxId, amount_hbar: req.amountHbar, expires_at: (io.nowSec() + req.expirySec) * 1000, status: inner === 'SUCCESS' ? 'executed' : 'inner_failed', executed_at: inner === 'SUCCESS' ? io.nowSec() * 1000 : null, reason: req.reason });
        return { ...p, rowId, autoCosigned: { status: inner, executedAtMs: inner === 'SUCCESS' ? io.nowSec() * 1000 : null } };
      };
      io.cosignSchedule = async (row) => {
        io.cosigned.push(row.scheduleId);
        db.prepare(`UPDATE schedules SET status = 'executed', executed_at = ? WHERE id = ?`).run(io.nowSec() * 1000, row.rowId);
        return { status: inner, signTxId: `0.0.7@${T}.000000999`, executedAtMs: io.nowSec() * 1000 };
      };
      return io;
    }

    it('above the cap: the approval executes at creation and the action runs in the same cycle as COSIGN:AUTO', async () => {
      const db = memDb();
      const io = autoIO(db);
      const req = sessionReq({ requiresCosign: true });
      const res = await hooksFor(db, io, { ownerSigning: 'auto' }).execute(req);
      expect(res.status).toBe('executed');
      expect(res.policy).toBe('COSIGN:AUTO');
      expect(io.calls.topUp).toHaveLength(1);
      expect(io.calls.topUp[0]!.memo).toBe(`${APPROVAL_PREFIX}${approvalKey(req)}`);
      expect(io.pcalls.execute).toHaveLength(1);
      expect(io.pcalls.execute[0]!.opts!.policy!.perActionMaxUsd).toBeGreaterThanOrEqual(io.pcalls.execute[0]!.plan.notionalUsd);
      const rail = res.rail as Record<string, any>;
      expect(rail.ownerSigning).toBe('auto');
      expect(rail.approval).toMatchObject({ granted: true, auto: true, proposed: true, scheduleId: '0.0.424242', rowId: 'auto-1' });
      expect(getState(db, 'agent_approval_used:auto-1')).toBe('agent-live:7');
      // the approval's ScheduleCreate leads the action's tx record (receipt txIds), then the rail transactions
      expect(res.txIds[0]).toBe(io.topUpTxIds[0]);
      expect(res.txIds.length).toBeGreaterThan(1);
    });

    it('a failed inner transfer fails the action (no execution, AUTO_COSIGN_FAILED)', async () => {
      const db = memDb();
      const io = autoIO(db, {}, 'INSUFFICIENT_PAYER_BALANCE');
      const res = await hooksFor(db, io, { ownerSigning: 'auto' }).execute(sessionReq({ requiresCosign: true }));
      expect(res.status).toBe('failed');
      expect(res.reasons?.[0]).toMatch(/^AUTO_COSIGN_FAILED: .*INSUFFICIENT_PAYER_BALANCE/);
      expect(io.pcalls.execute).toHaveLength(0);
    });

    it('a pending approval (e.g. from a manual run) is co-signed automatically and used', async () => {
      const db = memDb();
      const io = autoIO(db);
      const req = sessionReq({ requiresCosign: true });
      const nowMs = io.nowSec() * 1000;
      insertScheduleRow(db, { id: 'row-p', schedule_id: '0.0.556', scheduled_tx_id: `0.0.7@${T}.000000001?scheduled`, amount_hbar: 1, expires_at: nowMs + 3_600_000, status: 'pending', reason: `${APPROVAL_PREFIX}${approvalKey(req)} cycle x notional=700.00` });
      const res = await hooksFor(db, io, { ownerSigning: 'auto' }).execute(req);
      expect(res.status).toBe('executed');
      expect(res.policy).toBe('COSIGN:AUTO');
      expect(io.cosigned).toEqual(['0.0.556']);
      expect(io.calls.topUp).toHaveLength(0);
      expect(getState(db, 'agent_approval_used:row-p')).toBe('agent-live:7');
    });

    it('a top-up only: proposed, co-signed at creation, then the plan executes in the same cycle', async () => {
      const db = memDb();
      const io = autoIO(db, { psnap: portfolioSnap({ hot: { USDC: 3, HBAR: 18, SAUCE: 0 } }) });
      const res = await hooksFor(db, io, { ownerSigning: 'auto' }).execute(sessionReq());
      expect(res.status).toBe('executed');
      expect(res.policy).toBeUndefined(); // a top-up alone is not an above-cap approval
      expect(io.calls.topUp[0]!.memo).toMatch(/^lqos:topup:agent-live:7/);
      expect(io.pcalls.execute).toHaveLength(1);
      expect((res.rail as Record<string, any>).topUp).toMatchObject({ auto: true });
    });

    it('manual mode is unchanged: needs-cosign, nothing executed, policy stays COSIGN after a manual co-sign', async () => {
      const db = memDb();
      const io = autoIO(db);
      const res = await hooksFor(db, io).execute(sessionReq({ requiresCosign: true }));
      expect(res.status).toBe('needs-cosign');
      expect(io.pcalls.execute).toHaveLength(0);
    });
  });

  it('an approval of another decision, an expired approval or a much larger notional does not count', async () => {
    const db = memDb();
    const io = agentIO();
    const req = sessionReq({ requiresCosign: true });
    const nowMs = io.nowSec() * 1000;
    insertScheduleRow(db, { id: 'other', status: 'executed', executed_at: nowMs - 60_000, reason: `${APPROVAL_PREFIX}ffffffffffffffff cycle y notional=900.00` });
    insertScheduleRow(db, { id: 'old', status: 'executed', executed_at: nowMs - 3 * 86_400_000, reason: `${APPROVAL_PREFIX}${approvalKey(req)} cycle z notional=900.00` });
    insertScheduleRow(db, { id: 'small', status: 'executed', executed_at: nowMs - 60_000, reason: `${APPROVAL_PREFIX}${approvalKey(req)} cycle w notional=1.00` });
    const res = await hooksFor(db, io).execute(req);
    expect(res.status).toBe('needs-cosign');
    expect(io.pcalls.execute).toHaveLength(0);
  });

  it('needs a top-up only (hot HBAR short): proposes the top-up; the pot does not switch', async () => {
    const db = memDb();
    const io = agentIO({ psnap: portfolioSnap({ hot: { USDC: 3, HBAR: 18, SAUCE: 0 } }) });
    const res = await hooksFor(db, io).execute(sessionReq());
    expect(res.status).toBe('needs-cosign');
    expect(io.calls.topUp).toHaveLength(1);
    expect(io.calls.topUp[0]!.memo).toMatch(/^lqos:topup:agent-live:7/);
    expect(io.calls.topUp[0]!.amountHbar).toBeGreaterThan(1);
    expect(io.pcalls.execute).toHaveLength(0);
  });

  it('dry-run: plan + gate verdict + co-sign note, rejected with DRY_RUN, nothing submitted or recorded', async () => {
    const db = memDb();
    const io = agentIO();
    const res = await hooksFor(db, io, { dryRun: true }).execute(sessionReq({ requiresCosign: true }));
    expect(res.status).toBe('rejected');
    expect(res.reasons?.[0]).toMatch(/^DRY_RUN/);
    expect(res.reasons?.some((r) => r.startsWith('COSIGN_NEEDED'))).toBe(true);
    expect(res.policy).toMatch(/^REJECT:DRY_RUN/);
    expect((res.rail as { plan: PortfolioPlan }).plan.steps.length).toBeGreaterThan(0);
    expect(io.pcalls.execute).toHaveLength(0);
    expect(io.calls.topUp).toHaveLength(0);
    expect(planRows(db)).toHaveLength(0);
  });

  it('rule fires: label and approval key by rule id / version / action; failures and pause as the earning hook', async () => {
    const f = fireReq();
    expect(agentActionLabel(f)).toBe('R1:recentre');
    expect(approvalKey(f)).toBe(approvalKey(fireReq({ decision: { ruleId: 'R1', version: 2, action: 'recentre', reason: null, spec: { legs: [] }, keep: ['v1:156'] } })));
    expect(approvalKey(f)).not.toBe(approvalKey(fireReq({ decision: { ruleId: 'R1', version: 3, action: 'recentre', reason: null, spec: SPEC, keep: [] } })));
    const db = memDb();
    const ok = await hooksFor(db, agentIO()).execute(f);
    expect(ok.status).toBe('executed');
    expect((ok.rail as Record<string, any>).agent).toMatchObject({ kind: 'rule-fire', label: 'R1:recentre' });
    const failed = await hooksFor(db, agentIO({ pstatus: 'failed' })).execute(f);
    expect(failed.status).toBe('failed');
    const io = agentIO();
    io.portfolioRailSnapshot = async () => {
      throw new Error('mirror down');
    };
    expect(await hooksFor(db, io).execute(f)).toMatchObject({ status: 'failed', reasons: [expect.stringMatching(/^EXECUTOR_ERROR: mirror down/)] });
    setState(db, 'paused', '1');
    expect(await hooksFor(db, agentIO()).execute(f)).toMatchObject({ status: 'rejected', policy: 'REJECT:PAUSED' });
  });

  it('an earning payload still goes to the earning execute', async () => {
    const db = memDb();
    const io = agentIO();
    const target = p2Target();
    const chosen = { candidateId: 'RESERVE+P2_W2_F25', feasible: true, score: 3, targetState: target } as unknown as EarnCandidateScore;
    const earnReq: EarnExecuteRequest = { mode: 'earning', cycleId: 'e:1', seq: 1, t: T, evaluation: {} as EarnEvaluation, chosen, pot: d1(), target, S, R };
    const res = await hooksFor(db, io).execute(earnReq);
    expect(res.status).toBe('executed');
    expect((res.rail as Record<string, any>).agent).toBeUndefined();
  });

  it('approvedPolicy raises only the per-action cap', () => {
    const p = approvedPolicy(DEFAULT_POLICY, 1234.5);
    expect(p.perActionMaxUsd).toBeGreaterThan(1234.5);
    expect(p.dailyTurnoverMaxUsd).toBe(DEFAULT_POLICY.dailyTurnoverMaxUsd);
    expect(approvedPolicy(DEFAULT_POLICY, 1).perActionMaxUsd).toBe(DEFAULT_POLICY.perActionMaxUsd);
  });
});

describe('agent v2 receipts', () => {
  const fields: ReceiptV2Fields = {
    ts: T,
    cycle: 7,
    session: 'agent-live:S1',
    snapshotHash: 'a'.repeat(64),
    engineVersion: 'earn-1.1.0',
    promptVersion: 'b'.repeat(64),
    model: 'scripted',
    transcriptHash: 'c'.repeat(64),
    toolRoot: 'd'.repeat(64),
    memHead: 'e'.repeat(64),
    memWrite: null,
    decision: 'HOLD',
    policy: 'PASS',
    txIds: [],
    bookNavUsd: 2000.123456,
  };

  it('live: canonical v2 JSON published on the topic, sequence returned', async () => {
    const io = agentIO();
    const r = await hooksFor(memDb(), io).publishReceiptV2(fields, 'agent-live:7');
    expect(r).toMatchObject({ sequence: 101 });
    expect(io.v2).toHaveLength(1);
    const parsed = JSON.parse(io.v2[0]!);
    expect(parsed.v).toBe(2);
    expect(verifyReceiptV2Hash(parsed)).toBe(true);
    expect(canonicalJson(parsed)).toBe(io.v2[0]);
    expect(io.v2[0]).toBe(buildReceiptV2(fields).json);
  });

  it('dry-run: built, not published', async () => {
    const io = agentIO();
    expect(await hooksFor(memDb(), io, { dryRun: true }).publishReceiptV2(fields, 'agent-live:7')).toBeNull();
    expect(io.v2).toHaveLength(0);
  });
});

describe('LiveGradeSource', () => {
  it('a historical source over the live DB with its clock at now; no lookahead past now', () => {
    const H0 = 1_790_006_400;
    const h = earnHistory({ startTs: H0, days: 4 });
    let now = H0 + 3 * 86_400;
    const src = new LiveGradeSource(h.db, { nowSec: () => now, lookbackSec: 3 * 86_400 });
    expect(src.now()).toBe(now);
    const p = src.pricesAtSync(now - 3600);
    expect(p.S).toBeGreaterThan(0);
    expect(p.R).toBeGreaterThan(0);
    const real = src.realizedBetweenSync(now - 86_400, now - 3600);
    expect(real.t1).toBe(now - 3600);
    expect(() => src.pricesAtSync(now + 600)).toThrow(LookaheadError);
    now += 1800; // within reloadSec: the same source, clock moved
    expect(() => src.pricesAtSync(now - 60)).not.toThrow();
  });
});
