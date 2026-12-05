import { describe, expect, it } from 'vitest';
import type { ExecuteRequest } from '../../src/core/loop.ts';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import type { BookState, CandidateScore, Evaluation, MarketInputs } from '../../src/engine/contract.ts';
import { planMirror, shapeFromBook, type RailPlan } from '../../src/exec/mirror.ts';
import type { DecisionGrade } from '../../src/grading/grade.ts';
import { buildReceipt, type ReceiptFields } from '../../src/ledger/receipts.ts';
import { canonicalJson } from '../../src/lib/hash.ts';
import { buildGradeMessage, createLiveHooks, GRADE_MAX_BYTES, livePreDecision, railNotionalUsd, type LivePreResult } from '../../src/live/hooks.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { setState, type DB } from '../../src/store/db.ts';
import { fakeIO, memDb, RAIL_ST, railSnap, REAL_HBAR_USD } from './fakes.ts';

const S = 0.05; // mainnet book price (USD/HBAR)
const T = 1_796_428_800;

function book(over: Partial<BookState> = {}): BookState {
  return { ts: T, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, ...over };
}

/** A V2 ±10% target book (everything deployed). */
function v2Target(): BookState {
  const p = liquidityForCapital(S, S * 0.9, S * 1.1, 2000);
  return book({ v2: { Sa: S * 0.9, Sb: S * 1.1, L: p.L } });
}

function req(target: BookState, id = 'V2_W10_F100', cycleId = 'live-1:5'): ExecuteRequest {
  const chosen = { candidateId: id, feasible: true, score: 1, targetState: target } as CandidateScore;
  return { cycleId, seq: 5, t: T, S, evaluation: {} as Evaluation, chosen, book: book({ hbar: 20_000, usdc: 1000 }), target };
}

function hooksFor(db: DB, io: ReturnType<typeof fakeIO>, over: { dryRun?: boolean; policy?: ReturnType<typeof policyConfig> } = {}) {
  return createLiveHooks({ db, runId: 'live-1', policy: over.policy ?? DEFAULT_POLICY, dryRun: over.dryRun ?? false }, io);
}

const planRows = (db: DB) => db.prepare(`SELECT * FROM actions WHERE kind = 'mirror_plan'`).all() as Array<{ status: string; params_json: string; decision_id: string }>;

describe('railNotionalUsd: real-world valuation of the rail plan', () => {
  it('values HBAR legs at the oracle price and USDC at $1', () => {
    const plan = {
      steps: [
        { kind: 'v2-exit', serial: 1, liquidity: 5n, expectedUsdc: 10, expectedHbar: 100 },
        { kind: 'v2-burn', serial: 1 },
        { kind: 'swap', direction: 'hbar->usdc', amountIn: 50, expectedOut: 100 },
        { kind: 'v2-mint', tickLower: 0, tickUpper: 60, amount0: 20, amount1: 30 },
      ],
    } as Pick<RailPlan, 'steps'>;
    expect(railNotionalUsd(plan, 0.05)).toBeCloseTo((100 + 50 + 30) * 0.05 + 10 + 20, 12);
    const usdcIn = { steps: [{ kind: 'swap', direction: 'usdc->hbar', amountIn: 40, expectedOut: 18 }] } as Pick<RailPlan, 'steps'>;
    expect(railNotionalUsd(usdcIn, 0.05)).toBe(40);
    expect(() => railNotionalUsd(plan, Number.NaN)).toThrow();
  });

  it('at the rail price it reproduces planMirror’s own notional; at the oracle price it is far smaller', () => {
    const snap = railSnap({ hotHbar: 400, hotUsdc: 50 });
    const plan = planMirror(snap, shapeFromBook(v2Target(), S, 'V2_W10_F100'), { slippageBps: 100, gasReserveHbar: 20 });
    expect(plan.steps.some((s) => s.kind === 'v2-mint')).toBe(true);
    expect(railNotionalUsd(plan, RAIL_ST)).toBeCloseTo(plan.notionalRailUsdc, 6);
    expect(railNotionalUsd(plan, REAL_HBAR_USD)).toBeLessThan(plan.notionalRailUsdc / 2);
  });
});

describe('execute hook', () => {
  it('executed: plan at real-world notional passes the gate, the rail runs, a turnover row is written', async () => {
    const db = memDb();
    const io = fakeIO();
    const res = await hooksFor(db, io).execute(req(v2Target()));
    expect(res.status).toBe('executed');
    expect(io.calls.execute).toHaveLength(1);
    expect(io.calls.topUp).toHaveLength(0);
    const plan = io.calls.execute[0]!;
    expect(res.txIds).toHaveLength(plan.steps.length);
    expect(plan.notionalUsd).toBeCloseTo(railNotionalUsd(plan, REAL_HBAR_USD), 9);
    expect(plan.notionalUsd).toBeLessThan(plan.notionalRailUsdc);
    expect(plan.slippageBps).toBe(DEFAULT_POLICY.maxSlippageBps);
    expect(plan.gasReserveHbar).toBeGreaterThanOrEqual(DEFAULT_POLICY.minHotHbarReserve);
    const rail = res.rail as Record<string, any>;
    expect(rail.valuation).toMatchObject({ hbarUsd: REAL_HBAR_USD, railSt: RAIL_ST });
    expect(rail.plan.notionalScale).toBeCloseTo(plan.notionalUsd / plan.notionalRailUsdc, 12);
    expect(rail.gate.pass).toBe(true);
    expect(rail.execution.status).toBe('executed');
    expect(() => JSON.stringify(rail)).not.toThrow(); // bigint-free
    const rows = planRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('confirmed');
    expect(JSON.parse(rows[0]!.params_json).notionalUsd).toBeCloseTo(plan.notionalUsd, 9);
  });

  it('routes the rail through the Agent Kit plugin by default (executeVia), with the gate policy; direct on request', async () => {
    const seen: Array<{ via?: string; policy?: unknown }> = [];
    const wrap = (io: ReturnType<typeof fakeIO>) => {
      const orig = io.executeMirror.bind(io);
      io.executeMirror = async (plan, id, o) => {
        seen.push({ ...(o ?? {}) });
        return orig(plan, id);
      };
      return io;
    };
    const io = wrap(fakeIO());
    const res = await hooksFor(memDb(), io).execute(req(v2Target()));
    expect(res.status).toBe('executed');
    expect(seen[0]).toEqual({ via: 'agentkit', policy: DEFAULT_POLICY });
    expect((res.rail as any).execution.via).toBe('agentkit');
    const io2 = wrap(fakeIO());
    await createLiveHooks({ db: memDb(), runId: 'live-1', policy: DEFAULT_POLICY, dryRun: false, executeVia: 'direct' }, io2).execute(req(v2Target()));
    expect(seen[1]?.via).toBe('direct');
  });

  it('partial execution counts as failed for the book and reports the rail state', async () => {
    const db = memDb();
    const io = fakeIO({ execStatus: 'partial' });
    const res = await hooksFor(db, io).execute(req(v2Target()));
    expect(res.status).toBe('failed');
    expect(res.reasons?.[0]).toMatch(/^RAIL_PARTIAL/);
    expect(res.txIds.length).toBeGreaterThan(0);
    expect((res.rail as any).execution.status).toBe('partial');
    expect(planRows(db)[0]!.status).toBe('partial'); // still counts toward turnover
  });

  it('rejected by the per-action cap and by the daily turnover cap (from earlier plan rows): nothing submitted', async () => {
    const db = memDb();
    const io = fakeIO();
    const tight = policyConfig({ perActionMaxUsd: 5 });
    const r1 = await hooksFor(db, io, { policy: tight }).execute(req(v2Target()));
    expect(r1.status).toBe('rejected');
    expect(r1.policy).toMatch(/^REJECT:.*PER_ACTION_CAP/);
    expect(r1.reasons!.some((r) => r.startsWith('PER_ACTION_CAP'))).toBe(true);

    // Turnover: an executed plan earlier today counts.
    const day = policyConfig({ dailyTurnoverMaxUsd: 600 });
    const h = hooksFor(db, io, { policy: day });
    const ok = await h.execute(req(v2Target(), 'V2_W10_F100', 'live-1:6'));
    expect(ok.status).toBe('executed');
    const r2 = await h.execute(req(v2Target(), 'V2_W10_F100', 'live-1:7'));
    expect(r2.status).toBe('rejected');
    expect(r2.reasons!.some((r) => r.startsWith('DAILY_TURNOVER_CAP'))).toBe(true);
    expect(io.calls.execute).toHaveLength(1);
    expect(io.calls.topUp).toHaveLength(0);
  });

  it('needs a top-up: proposes a scheduled treasury → hot transfer with the policy expiry; the book does not switch', async () => {
    const db = memDb();
    // Hot HBAR below the gas reserve and only a little USDC: the plan cannot leave the reserve intact.
    const io = fakeIO({ snap: railSnap({ hotHbar: 18, hotUsdc: 3 }) });
    const res = await hooksFor(db, io).execute(req(v2Target()));
    expect(res.status).toBe('needs-cosign');
    expect(io.calls.topUp).toHaveLength(1);
    const t = io.calls.topUp[0]!;
    expect(t.amountHbar).toBeGreaterThan(0);
    expect(t.expirySec).toBe(DEFAULT_POLICY.scheduleExpirySec);
    expect(t.memo).toBe('lqos:topup:live-1:5');
    expect(io.calls.execute).toHaveLength(0);
    expect(res.txIds).toHaveLength(1); // the ScheduleCreate
    expect(res.reasons![0]).toMatch(/npm run cosign -- 0\.0\.424242/);
    expect((res.rail as any).topUp.cosign).toBe('npm run cosign -- 0.0.424242');
    expect(planRows(db)).toHaveLength(0);

    // A pending, unexpired top-up is reused instead of proposing another one.
    db.prepare(`INSERT INTO schedules (id, created_at, schedule_id, scheduled_tx_id, amount_hbar, expires_at, status) VALUES ('s1', ?, '0.0.555', 'x', 3, ?, 'pending')`).run(Date.now(), (T + 3600) * 1000);
    const again = await hooksFor(db, io).execute(req(v2Target(), 'V2_W10_F100', 'live-1:6'));
    expect(again.status).toBe('needs-cosign');
    expect(io.calls.topUp).toHaveLength(1);
    expect(again.reasons![0]).toMatch(/npm run cosign -- 0\.0\.555/);
  });

  it('dry-run: plan + gate verdict, status rejected with DRY_RUN, nothing submitted or recorded', async () => {
    const db = memDb();
    const io = fakeIO();
    const res = await hooksFor(db, io, { dryRun: true }).execute(req(v2Target()));
    expect(res.status).toBe('rejected');
    expect(res.policy).toBe('REJECT:DRY_RUN');
    expect(res.reasons![0]).toMatch(/^DRY_RUN/);
    expect((res.rail as any).plan.summary).toMatch(/V2_RANGE/);
    expect((res.rail as any).gate.pass).toBe(true);
    expect(io.calls.execute).toHaveLength(0);
    expect(io.calls.topUp).toHaveLength(0);
    expect(planRows(db)).toHaveLength(0);
    // dry-run + a needed top-up: reported, not proposed
    const low = fakeIO({ snap: railSnap({ hotHbar: 18, hotUsdc: 3 }) });
    const r2 = await hooksFor(db, low, { dryRun: true }).execute(req(v2Target()));
    expect(r2.reasons!.some((r) => r.startsWith('TOPUP_NEEDED'))).toBe(true);
    expect(low.calls.topUp).toHaveLength(0);
  });

  it('paused right before execution, empty rail and executor errors', async () => {
    const db = memDb();
    const io = fakeIO();
    setState(db, 'paused', '1');
    expect((await hooksFor(db, io).execute(req(v2Target()))).status).toBe('rejected');
    setState(db, 'paused', '0');

    const empty = fakeIO({ snap: railSnap({ hotHbar: 10, hotUsdc: 0 }) });
    const r = await hooksFor(db, empty).execute(req(v2Target()));
    expect(r.status).toBe('failed');
    expect(r.reasons![0]).toMatch(/^RAIL_NO_CAPITAL/);

    const broken = fakeIO();
    broken.railSnapshot = async () => {
      throw new Error('mirror 503');
    };
    const b = await hooksFor(db, broken).execute(req(v2Target()));
    expect(b).toMatchObject({ status: 'failed', txIds: [] });
    expect(b.reasons![0]).toMatch(/EXECUTOR_ERROR: mirror 503/);
  });
});

describe('pre-decision hook', () => {
  const market = { ts: T, S, oracleS: S * 1.001 } as MarketInputs;

  it('uses the snapshot oracle read, stores raw inputs and recomputes identically from JSON', async () => {
    const db = memDb();
    const io = fakeIO({ now: () => T + 3 });
    const h = createLiveHooks({ db, runId: 'live-1', policy: DEFAULT_POLICY, dryRun: false, diagnostics: () => ({ ts: T, oracleUpdatedAt: T - 50 }) }, io);
    const pre = (await h.preDecision({ t: T, market, lastActionTs: null, policy: DEFAULT_POLICY })) as LivePreResult;
    expect(pre.pass).toBe(true);
    expect(io.calls.oracle).toBe(0); // the snapshot's own read was used
    expect(pre.inputSources.oracle).toBe('snapshot');
    expect(pre.inputs).toMatchObject({ now: T + 3, snapshotTs: T, mirrorLagSec: 2, poolS: S, paused: false, hotHbar: 400, openActions: 0, oracle: { priceUsd: S * 1.001, updatedAt: T - 50 } });
    const stored = JSON.parse(JSON.stringify(pre)) as LivePreResult;
    const again = livePreDecision(stored.inputs, DEFAULT_POLICY);
    expect(canonicalJson(JSON.parse(JSON.stringify(again)))).toBe(canonicalJson({ pass: stored.pass, reasons: stored.reasons, flags: stored.flags, metrics: stored.metrics }));
  });

  it('fails closed on pause, unknown inputs, cooldown from rail actions and unreconciled actions', async () => {
    const db = memDb();
    const io = fakeIO({ now: () => T + 3 });
    io.state.oracle = null;
    io.mirrorLagSec = async () => {
      throw new Error('mirror down');
    };
    setState(db, 'paused', '1');
    const now = Date.now();
    db.prepare(`INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, status) VALUES ('a1', ?, ?, 'live-1:3', 'v2_mint', 'v2', '{}', '0.0.7@1.1', 'confirmed')`).run((T - 100) * 1000, now);
    db.prepare(`INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, status) VALUES ('a2', ?, ?, 'other:3', 'approve', 'hts', '{}', '0.0.7@2.2', 'unknown')`).run(now, now);
    const h = createLiveHooks({ db, runId: 'live-1', policy: DEFAULT_POLICY, dryRun: false }, io);
    const pre = (await h.preDecision({ t: T, market: { ts: T, S } as MarketInputs, lastActionTs: null, policy: DEFAULT_POLICY })) as LivePreResult;
    expect(pre.pass).toBe(false);
    const codes = pre.reasons.map((r) => r.split(':')[0]);
    expect(codes).toEqual(expect.arrayContaining(['PAUSED', 'MIRROR_LAG', 'ORACLE_UNAVAILABLE', 'COOLDOWN', 'UNRECONCILED_ACTIONS']));
    expect(pre.inputSources.lastActionTs).toEqual({ loop: null, rail: T - 100 }); // another run's action does not set the cooldown
    const stored = JSON.parse(JSON.stringify(pre)) as LivePreResult;
    expect(stored.inputs.mirrorLagSec).toBeNull(); // NaN → null in JSON …
    expect(livePreDecision(stored.inputs, DEFAULT_POLICY).reasons).toEqual(pre.reasons); // … and the gate still agrees
  });
});

describe('receipts and grades', () => {
  const fields: ReceiptFields = {
    ts: T,
    cycle: 3,
    snapshotHash: 'a'.repeat(64),
    engineVersion: 'engine-1.0.0',
    seed: 'b'.repeat(64),
    candidateSetHash: 'c'.repeat(64),
    chosen: 'HOLD',
    scoreChosen: 0,
    scoreHold: 0,
    policy: 'PASS',
    txIds: [],
    model: 'stub-engine',
    promptHash: 'd'.repeat(64),
    outputHash: 'e'.repeat(64),
    bookNavUsd: 2000,
  };

  it('publishReceipt: canonical receipt to HCS live; built but not published in dry-run', async () => {
    const db = memDb();
    const io = fakeIO();
    const live = await hooksFor(db, io).publishReceipt(fields, 'live-1:3');
    expect(live).toEqual({ sequence: 1, txId: expect.any(String) });
    expect(io.calls.receipts[0]).toBe(buildReceipt(fields).json);
    const dry = fakeIO();
    expect(await hooksFor(db, dry, { dryRun: true }).publishReceipt(fields, 'live-1:3')).toBeNull();
    expect(dry.calls.receipts).toHaveLength(0);
  });

  const grade: DecisionGrade = {
    perCandidate: { HOLD: -1.2 },
    chosenId: 'V2_W10_F100',
    chosenRel: -0.123456789,
    holdRel: -1.2,
    unmanagedRel: -2,
    bestHindsightId: 'RESERVE',
    bestHindsightRel: 0.5,
    regret: 0.623456789,
    forecastPercentile: 0.2834,
    exitedRange: false,
    forecastPExit: 0.26,
    hasRange: true,
    chosenFeesUsd: 1.5,
  };

  it('grade message: compact canonical JSON referencing the receipt sequence, ≤ 1000 bytes', () => {
    const g = buildGradeMessage(grade, { seq: 12, receiptSeq: 34 });
    expect(g.json).toBe(canonicalJson(JSON.parse(g.json)));
    expect(g.bytes).toBeLessThanOrEqual(GRADE_MAX_BYTES);
    expect(JSON.parse(g.json)).toEqual({
      v: 1,
      type: 'grade',
      ref: 34,
      cycle: 12,
      chosen: 'V2_W10_F100',
      regretUsd: 0.623457,
      chosenRelUsd: -0.123457,
      holdRelUsd: -1.2,
      bestHindsightId: 'RESERVE',
      forecastPercentile: 0.2834,
      exitedRange: false,
      forecastPExit: 0.26,
    });
    // worst case: long ids, no range, NaN forecast, unknown receipt sequence
    const big = buildGradeMessage({ ...grade, chosenId: 'X'.repeat(500), bestHindsightId: 'Y'.repeat(500), forecastPercentile: Number.NaN, hasRange: false }, { seq: 999_999_999 });
    expect(big.bytes).toBeLessThanOrEqual(GRADE_MAX_BYTES);
    expect(big.message).toMatchObject({ ref: null, forecastPercentile: null, exitedRange: null, forecastPExit: null });
    expect(big.message.chosen).toHaveLength(64);
  });

  it('publishGrade: published with decision id <cycle>:grade; skipped in dry-run', async () => {
    const db = memDb();
    const io = fakeIO();
    await hooksFor(db, io).publishGrade(grade, { id: 'live-1:12', seq: 12, ts: T, receiptSeq: 34 });
    expect(io.calls.grades).toEqual([buildGradeMessage(grade, { seq: 12, receiptSeq: 34 }).json]);
    const dry = fakeIO();
    await hooksFor(db, dry, { dryRun: true }).publishGrade(grade, { id: 'live-1:12', seq: 12, ts: T });
    expect(dry.calls.grades).toHaveLength(0);
  });
});

describe('check hook', () => {
  it('flags oracle divergence / staleness / outage as anomalies', async () => {
    const db = memDb();
    const io = fakeIO({ now: () => T });
    const h = createLiveHooks({ db, runId: 'live-1', policy: DEFAULT_POLICY, dryRun: false, priceAt: async () => S }, io);
    io.state.oracle = { priceUsd: S, updatedAt: T - 10 };
    expect(await h.check!(T, { book: book() })).toEqual({ S, anomalies: [] });
    io.state.oracle = { priceUsd: S * 1.05, updatedAt: T - 99_999 };
    expect((await h.check!(T, { book: book() })).anomalies).toEqual(['ORACLE_STALE', 'ORACLE_DIVERGENCE']);
    io.state.oracle = null;
    expect((await h.check!(T, { book: book() })).anomalies).toEqual(['ORACLE_UNAVAILABLE']);
  });
});
