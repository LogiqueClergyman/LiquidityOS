import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { LlmProvider, LlmRequest, LlmResult } from '../../src/agent/llm/types.ts';
import { createApp } from '../../src/api/app.ts';
import { parseLedgerState } from '../../src/book/ledger.ts';
import { replayPreDecision } from '../../src/core/context.ts';
import { AgentLoop, type CompactSnapshot, type CycleSummary, type FullSnapshot, type LoopOptions } from '../../src/core/loop.ts';
import { HistoricalDataSource, LookaheadError, type DataSource } from '../../src/data/source.ts';
import type { EngineParams, Evaluation } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS, ENGINE_VERSION, evaluate } from '../../src/engine/evaluate.ts';
import { verifyReceiptHash, type Receipt, type ReceiptFields } from '../../src/ledger/receipts.ts';
import { hashObject, sha256Hex } from '../../src/lib/hash.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { preDecisionChecks } from '../../src/policy/gate.ts';
import type { DB } from '../../src/store/db.ts';
import { DAY, HOUR, synthHistory, type SynthHistory } from './synthetic.ts';

const H0 = 1_790_006_400; // multiple of 3600
const RUN_START = H0 + 2 * DAY; // 2 days of warm-up history
const RUN_END = RUN_START + 3 * DAY;
const PARAMS: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48 };
/** Buffer 0 → the engine recommends SWITCH whenever any candidate beats HOLD (exercises execution paths). */
const EAGER: EngineParams = { ...PARAMS, bufferUsdFloor: 0, bufferNoiseMult: 0 };

let hist: SynthHistory;

beforeAll(() => {
  hist = synthHistory({
    startTs: H0,
    days: 5.5,
    // calm, high-volume regime: a ±5% range is fee-positive, so the engine keeps / re-centres ranges
    sigma5m: 0.0015,
    volumeUsd: 12_000,
    // a 3-hour sell-off ≈ −7% on day 2 of the run: the ±5% book leaves its range
    shocks: [{ from: RUN_START + 30 * HOUR, to: RUN_START + 33 * HOUR, drift: -0.002 }],
  });
});

function baseOpts(runId: string, over: Partial<LoopOptions> = {}): LoopOptions {
  return {
    db: hist.db,
    source: new HistoricalDataSource(hist.db, { now: RUN_START }),
    runId,
    mode: 'replay-baseline',
    label: 'test',
    params: PARAMS,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: true },
    ...over,
  };
}

interface CycleRow {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  s: number;
  oracle_s: number | null;
  snapshot_hash: string;
  snapshot_json: string;
  evaluation_json: string;
  decision_json: string;
  policy_json: string;
  triggered: number;
  chosen: string;
  action: string;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number;
  rail_json: string | null;
  receipt_seq: number | null;
}

const getJson = async (app: ReturnType<typeof createApp>, path: string): Promise<any> => (await app.request(path)).json();

const cyclesOf = (db: DB, runId: string): CycleRow[] => db.prepare('SELECT * FROM cycles WHERE run_id = ? ORDER BY seq').all(runId) as CycleRow[];

class CountingProvider implements LlmProvider {
  readonly name = 'stub' as const;
  readonly model = 'stub-engine';
  calls = 0;
  private readonly inner = new StubProvider();
  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls += 1;
    return this.inner.complete(req);
  }
}

// ---------------------------------------------------------------------------------------------

describe('AgentLoop: 3 days of hourly cycles on synthetic history (stub = engine-only)', () => {
  let loop: AgentLoop;
  let summaries: CycleSummary[];
  let rows: CycleRow[];

  beforeAll(async () => {
    loop = AgentLoop.create(baseOpts('main'));
    summaries = await loop.runWindow(RUN_START, RUN_END);
    loop.finish();
    rows = cyclesOf(hist.db, 'main');
  });

  it('writes runs / cycles / book_marks / grades with parseable JSON', () => {
    const run = hist.db.prepare('SELECT * FROM runs WHERE id = ?').get('main') as Record<string, unknown>;
    expect(run).toMatchObject({ mode: 'replay-baseline', status: 'done', window_start: RUN_START, window_end: rows.at(-1)!.ts });
    const params = JSON.parse(run.params_json as string);
    expect(params).toMatchObject({ engineVersion: ENGINE_VERSION, provider: 'stub', model: 'stub-engine', bookStartUsd: 2000, anonymize: true, cycleSec: 3600 });
    expect(params.engine.paths).toBe(200);
    expect(params.policy.cooldownSec).toBe(DEFAULT_POLICY.cooldownSec);
    const report = JSON.parse(run.report_json as string);
    expect(report.cycles).toBe(rows.length);
    expect(report.final.navUsd).toBeCloseTo(rows.at(-1)!.nav_usd, 6);

    expect(rows.length).toBeGreaterThanOrEqual(73); // hourly grid, both ends inclusive (+ early cycles)
    expect(rows.length).toBe(summaries.length);
    rows.forEach((r, i) => {
      expect(r.seq).toBe(i + 1);
      expect(r.id).toBe(`main:${i + 1}`);
      const snap = JSON.parse(r.snapshot_json) as CompactSnapshot;
      expect(snap).toMatchObject({ ref: 'historical', engineVersion: ENGINE_VERSION, t: r.ts });
      expect(snap.book).toBeDefined();
      const ev = JSON.parse(r.evaluation_json) as Evaluation;
      expect(ev.scores.length).toBeGreaterThan(5);
      const d = JSON.parse(r.decision_json);
      expect(['stub', 'untriggered']).toContain(d.source);
      const p = JSON.parse(r.policy_json);
      expect(p).toMatchObject({ inputs: 'synthetic-replay', pre: { pass: expect.any(Boolean) } });
      expect(r.rail_json).toBeNull();
      expect(r.receipt_seq).toBeNull();
      if (r.action === 'HOLD') expect(r.chosen).toBe('HOLD');
    });
    // Scheduled cycles sit on the hourly grid; early ones (out-of-range checks) in between.
    const sched = summaries.filter((s) => s.kind === 'scheduled');
    expect(sched.every((s) => (s.ts - RUN_START) % 3600 === 0)).toBe(true);
    expect(sched).toHaveLength(73);

    const marks = hist.db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts').all('main') as Array<Record<string, number | string | null>>;
    expect(marks).toHaveLength(rows.length);
    marks.forEach((m, i) => {
      const st = parseLedgerState(JSON.parse(m.state_json as string));
      expect(st.lastTs).toBe(m.ts);
      expect(m.nav_usd).toBeCloseTo(rows[i]!.nav_usd, 9);
    });

    // Grades: every cycle whose 4-hour horizon ended by RUN_END.
    const grades = hist.db.prepare('SELECT * FROM grades WHERE run_id = ?').all('main') as Array<Record<string, unknown>>;
    const matured = rows.filter((r) => r.ts + 48 * 300 <= RUN_END);
    expect(grades).toHaveLength(matured.length);
    for (const g of grades) {
      const j = JSON.parse(g.json as string);
      expect(j.perCandidate.HOLD).toBeTypeOf('number');
      expect(j.path.swaps).toBeGreaterThan(0);
      expect(g.regret_usd as number).toBeGreaterThanOrEqual(0);
      expect(g.graded_at as number).toBeGreaterThanOrEqual(g.horizon_end as number);
      expect(g.unmanaged_realized_usd).toBeTypeOf('number');
    }
  });

  it('starts the book at $2,000 in a ±5% range and keeps both benchmarks on the same path', () => {
    const first = rows[0]!;
    expect(first.hold_nav_usd).toBeCloseTo(2000, 6);
    expect(first.unmanaged_nav_usd).toBeCloseTo(2000, 6);
    const st = parseLedgerState(JSON.parse((hist.db.prepare('SELECT state_json FROM book_marks WHERE run_id = ? ORDER BY ts LIMIT 1').get('main') as { state_json: string }).state_json));
    expect(st.unmanaged.v2!.Sa).toBeCloseTo(first.s * 0.95, 12);
    // The unmanaged book never changes shape; its NAV is the hold NAV ± LVR + fees.
    const last = parseLedgerState(JSON.parse((hist.db.prepare('SELECT state_json FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get('main') as { state_json: string }).state_json));
    expect(last.unmanaged.v2).toEqual(st.unmanaged.v2);
    expect(last.unmanaged.feesUsdc + last.unmanaged.feesHbar).toBeGreaterThan(0);
    expect(last.holdTokens).toEqual(st.holdTokens);
  });

  it('the snapshot hash commits to the full snapshot: market rebuilt from history reproduces hash and scores', () => {
    for (const r of [rows[0]!, rows[17]!, rows.at(-1)!]) {
      const compact = JSON.parse(r.snapshot_json) as CompactSnapshot;
      const src = new HistoricalDataSource(hist.db, { now: r.ts });
      const market = src.marketSync(r.ts);
      expect(hashObject(market)).toBe(compact.marketHash);
      const full: FullSnapshot = { engineVersion: compact.engineVersion, t: r.ts, book: compact.book, market, params: compact.params, costs: compact.costs, hbarUsd: compact.hbarUsd };
      expect(hashObject(full)).toBe(r.snapshot_hash);
      const ev = evaluate(full.book, market, full.params, { seedHex: sha256Hex(`${ENGINE_VERSION}|${r.snapshot_hash}`), costs: full.costs, hbarUsd: full.hbarUsd });
      expect(JSON.stringify(ev)).toBe(r.evaluation_json);
    }
  });

  it('stores a valid receipt with every cycle', () => {
    for (const r of rows) {
      const receipt = JSON.parse(r.decision_json).receipt as Receipt;
      expect(verifyReceiptHash(receipt)).toBe(true);
      expect(receipt).toMatchObject({ cycle: r.seq, ts: r.ts, snapshotHash: r.snapshot_hash, chosen: r.chosen, engineVersion: ENGINE_VERSION });
      expect(receipt.bookNavUsd!).toBeCloseTo(r.nav_usd, 2);
      expect(receipt.seed).toBe(sha256Hex(`${ENGINE_VERSION}|${r.snapshot_hash}`));
    }
  });

  it('the dashboard API reads the shapes written by the loop', async () => {
    const app = createApp(hist.db, { controlToken: null, llmDailyBudgetUsd: null, now: () => RUN_END * 1000 });
    const list = await getJson(app, '/api/cycles?run=main&limit=1000');
    expect(list.total).toBe(rows.length);
    const graded = list.items.filter((c: { grade: unknown }) => c.grade !== null);
    expect(graded.length).toBeGreaterThan(50);
    expect(list.items[0]).toMatchObject({ policy: { status: expect.stringMatching(/PASS|REJECT/) }, decision: { source: expect.any(String) }, engine: { holdId: 'HOLD' } });
    const detail = await getJson(app, `/api/cycles/${encodeURIComponent(rows[2]!.id)}`);
    expect(detail.snapshot.book).toBeDefined();
    expect(detail.grade.json.perCandidate.HOLD).toBeTypeOf('number');
    const hold = detail.counterfactual.find((x: { id: string }) => x.id === 'HOLD');
    expect(hold.realizedUsd).toBeTypeOf('number');
    expect(detail.counterfactual.filter((x: { realizedUsd: unknown }) => typeof x.realizedUsd === 'number').length).toBeGreaterThan(5);
    expect(detail.policy.checks.length).toBeGreaterThan(0);
    const marks = await getJson(app, '/api/marks?run=main');
    expect(marks.total).toBe(rows.length);
    expect(marks.points[0].navUsd).toBeCloseTo(rows[0]!.nav_usd, 9);
    expect(marks.points[0].holdNavUsd).toBeCloseTo(2000, 6);
    const run = await getJson(app, '/api/runs/main');
    expect(run.run).toMatchObject({ bookStartUsd: 2000, labels: ['REPLAY'] });
    expect(run.run.policyLimits.source).toBe('run');
    const grades = await getJson(app, '/api/grades?run=main');
    expect(grades.calibration.n).toBeGreaterThan(50);
  });
});

describe('AgentLoop: snapshots, triggers, policy', () => {
  it('reproduces the scores from a stored FULL snapshot alone', async () => {
    const loop = AgentLoop.create(baseOpts('full', { storeFullSnapshot: true }));
    await loop.runWindow(RUN_START, RUN_START + 6 * HOUR);
    const rows = cyclesOf(hist.db, 'full');
    expect(rows.length).toBeGreaterThanOrEqual(7);
    for (const r of rows) {
      const snap = JSON.parse(r.snapshot_json) as FullSnapshot;
      expect(hashObject(snap)).toBe(r.snapshot_hash);
      const ev = evaluate(snap.book, snap.market, snap.params, { seedHex: sha256Hex(`${ENGINE_VERSION}|${r.snapshot_hash}`), costs: snap.costs, hbarUsd: snap.hbarUsd });
      expect(JSON.stringify(ev.scores)).toBe(JSON.stringify((JSON.parse(r.evaluation_json) as Evaluation).scores));
    }
  });

  it('calls the provider only on triggered cycles', async () => {
    const provider = new CountingProvider();
    const loop = AgentLoop.create(baseOpts('trig', { decider: { provider, anonymize: true }, llmTriggers: { heartbeatSec: 6 * HOUR } }));
    const s = await loop.runWindow(RUN_START, RUN_START + 2 * DAY);
    const rows = cyclesOf(hist.db, 'trig');
    const triggered = rows.filter((r) => r.triggered === 1);
    const quiet = rows.filter((r) => r.triggered === 0);
    expect(provider.calls).toBe(triggered.length);
    expect(quiet.length).toBeGreaterThan(10);
    for (const r of quiet) {
      const d = JSON.parse(r.decision_json);
      expect(d).toMatchObject({ source: 'untriggered', promptHash: '', output: { action: 'HOLD' } });
      expect(d.trigger.triggered).toBe(false);
      expect(r.action).toBe('HOLD');
    }
    for (const r of triggered) expect(JSON.parse(r.decision_json).trigger.reasons.length).toBeGreaterThan(0);
    // The sell-off pushes the book out of range: out-of-range triggers (and an early cycle) appear.
    expect(s.some((c) => c.triggers.includes('OUT_OF_RANGE'))).toBe(true);
    expect(s.some((c) => c.kind === 'early' && c.earlyReason === 'OUT_OF_RANGE')).toBe(true);
  });

  it('policy rejection (cooldown) turns an EXECUTE into a HOLD and leaves the book unchanged', async () => {
    const loop = AgentLoop.create(baseOpts('cool', { params: EAGER, policy: policyConfig({ cooldownSec: 30 * DAY }) }));
    await loop.runWindow(RUN_START, RUN_START + 2 * DAY);
    const rows = cyclesOf(hist.db, 'cool');
    const executed = rows.filter((r) => r.action === 'EXECUTE');
    expect(executed).toHaveLength(1); // the first switch; everything after is inside the cooldown
    const blocked = rows.filter((r) => JSON.parse(r.decision_json).output.action === 'EXECUTE' && r.action === 'HOLD');
    expect(blocked.length).toBeGreaterThan(0);
    for (const r of blocked) {
      const p = JSON.parse(r.policy_json);
      expect(p).toMatchObject({ blockedExecute: true, blockedBy: 'policy', pass: false });
      expect(p.policy).toMatch(/^REJECT:.*COOLDOWN/);
      expect(r.chosen).toBe('HOLD');
      expect(JSON.parse(r.decision_json).receipt.policy).toBe(p.policy);
    }
    // After the switch, the book's shape never changes again.
    const marks = hist.db.prepare('SELECT ts, state_json FROM book_marks WHERE run_id = ? AND ts >= ? ORDER BY ts').all('cool', executed[0]!.ts) as Array<{ state_json: string }>;
    const shapes = new Set(marks.map((m) => JSON.stringify(parseLedgerState(JSON.parse(m.state_json)).book.v2 ?? null)));
    expect(shapes.size).toBe(1);
  });

  it('a failing live-style gate (paused) blocks every EXECUTE; the book stays the unmanaged position', async () => {
    const loop = AgentLoop.create(
      baseOpts('paused', {
        params: EAGER,
        hooks: {
          preDecision: async ({ t, market, lastActionTs, policy }) =>
            preDecisionChecks({ now: t, snapshotTs: t, mirrorLagSec: 1, oracle: { priceUsd: market.S, updatedAt: t }, poolS: market.S, paused: true, lastActionTs, hotHbar: 500 }, policy),
        },
      }),
    );
    await loop.runWindow(RUN_START, RUN_START + DAY);
    const rows = cyclesOf(hist.db, 'paused');
    expect(rows.every((r) => r.action === 'HOLD')).toBe(true);
    expect(rows.some((r) => JSON.parse(r.decision_json).output.action === 'EXECUTE')).toBe(true);
    for (const r of rows) {
      expect(JSON.parse(r.policy_json)).toMatchObject({ inputs: 'hook', policy: 'REJECT:PAUSED' });
      expect(r.nav_usd).toBeCloseTo(r.unmanaged_nav_usd, 9);
    }
  });

  it('executor rejection / failure: the book switches only on "executed"', async () => {
    let n = 0;
    const loop = AgentLoop.create(
      baseOpts('exec', {
        params: EAGER,
        hooks: {
          execute: async () => {
            n += 1;
            if (n === 1) return { status: 'rejected', txIds: [], policy: 'REJECT:PER_ACTION_CAP', reasons: ['PER_ACTION_CAP: 2000 USD > 600 USD'] };
            if (n === 2) return { status: 'failed', txIds: ['0.0.5@1790000000.000000001'], rail: { error: 'CONTRACT_REVERT_EXECUTED' } };
            return { status: 'executed', txIds: ['0.0.5@1790000001.000000002', '0.0.5@1790000002.000000003'] };
          },
        },
      }),
    );
    await loop.runWindow(RUN_START, RUN_START + DAY);
    const rows = cyclesOf(hist.db, 'exec').filter((r) => r.rail_json !== null);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const [rej, fail, ok] = rows as [CycleRow, CycleRow, CycleRow];
    expect(rej.action).toBe('HOLD');
    expect(JSON.parse(rej.policy_json)).toMatchObject({ policy: 'REJECT:PER_ACTION_CAP', blockedBy: 'executor-rejected', action: { pass: false } });
    expect(JSON.parse(rej.rail_json!)).toMatchObject({ status: 'rejected', mode: 'mirror', txs: [] });
    expect(fail.action).toBe('HOLD');
    expect(JSON.parse(fail.policy_json)).toMatchObject({ policy: 'PASS', blockedBy: 'failed' });
    expect(JSON.parse(fail.decision_json).receipt.txIds).toEqual(['0.0.5@1790000000.000000001']);
    expect(ok.action).toBe('EXECUTE');
    expect(JSON.parse(ok.rail_json!).txs).toHaveLength(2);
    expect(ok.chosen).not.toBe('HOLD');
  });

  it('hook failures never lose a cycle: throwing executor → failed HOLD; throwing gate → fail-closed HOLD', async () => {
    const a = AgentLoop.create(
      baseOpts('execthrow', {
        params: EAGER,
        hooks: {
          execute: async () => {
            throw new Error('boom after submit');
          },
        },
      }),
    );
    await a.runWindow(RUN_START, RUN_START + 12 * HOUR);
    const ra = cyclesOf(hist.db, 'execthrow');
    const tried = ra.filter((r) => JSON.parse(r.decision_json).output.action === 'EXECUTE');
    expect(tried.length).toBeGreaterThan(0);
    expect(ra.every((r) => r.action === 'HOLD')).toBe(true);
    for (const r of tried) {
      expect(JSON.parse(r.policy_json)).toMatchObject({ blockedBy: 'failed', blockedExecute: true });
      expect(JSON.parse(r.rail_json!)).toMatchObject({ status: 'failed', rail: { error: 'boom after submit' } });
    }

    const b = AgentLoop.create(
      baseOpts('gatethrow', {
        params: EAGER,
        hooks: {
          preDecision: async () => {
            throw new Error('oracle down');
          },
        },
      }),
    );
    await b.runWindow(RUN_START, RUN_START + 6 * HOUR);
    const rb = cyclesOf(hist.db, 'gatethrow');
    expect(rb.length).toBeGreaterThanOrEqual(7);
    for (const r of rb) {
      expect(r.action).toBe('HOLD');
      expect(JSON.parse(r.policy_json)).toMatchObject({ policy: 'REJECT:INVALID_INPUT', anomalies: ['INVALID_INPUT'] });
      expect(JSON.parse(r.decision_json).trigger.reasons).toContain('ANOMALY');
    }
  });

  it('a cycle that throws (data source outage) leaves no trace and is retried at the next step', async () => {
    const inner = new HistoricalDataSource(hist.db, { now: RUN_START });
    let fail = false;
    const flaky: DataSource = {
      now: () => inner.now(),
      market: (t) => inner.market(t),
      swapsBetween: async (x, y) => {
        if (fail) {
          fail = false;
          throw new Error('mirror 503');
        }
        return inner.swapsBetween(x, y);
      },
      priceAt: (t) => inner.priceAt(t),
      v1VolumesBetween: (x, y) => inner.v1VolumesBetween(x, y),
    };
    const loop = AgentLoop.create(baseOpts('retry', { source: flaky, clock: inner }));
    expect((await loop.stepTo(RUN_START))?.seq).toBe(1);
    fail = true;
    await expect(loop.stepTo(RUN_START + HOUR)).rejects.toThrow(/mirror 503/);
    expect(cyclesOf(hist.db, 'retry')).toHaveLength(1);
    const c = await loop.stepTo(RUN_START + HOUR + 300);
    expect(c).toMatchObject({ seq: 2, ts: RUN_START + HOUR + 300, kind: 'scheduled' });
    expect((await loop.stepTo(RUN_START + 2 * HOUR))?.seq).toBe(3); // back on the hourly grid
  });

  it('records a data-failure cycle (stale candles) as a HOLD anomaly without an engine run', async () => {
    const gapStart = H0 + 2 * DAY + 5 * HOUR;
    const gapped = synthHistory({ startTs: H0, days: 2.5, gaps: [{ from: gapStart, to: gapStart + 3 * HOUR }] });
    const loop = AgentLoop.create({ ...baseOpts('gap'), db: gapped.db, source: new HistoricalDataSource(gapped.db, { now: RUN_START }) });
    await loop.runWindow(RUN_START, RUN_START + 10 * HOUR);
    const rows = cyclesOf(gapped.db, 'gap');
    const bad = rows.filter((r) => JSON.parse(r.decision_json).source === 'no-evaluation');
    expect(bad.length).toBeGreaterThan(0);
    for (const r of bad) {
      expect(r.action).toBe('HOLD');
      expect(r.triggered).toBe(0);
      expect(JSON.parse(r.policy_json)).toMatchObject({ inputs: 'data-failure', anomalies: ['STALE_DATA'] });
      expect(JSON.parse(r.evaluation_json).error).toMatch(/StaleDataError/);
      expect(hashObject(JSON.parse(r.snapshot_json))).toBe(r.snapshot_hash);
    }
    // The cycle after the gap is a normal one again.
    expect(JSON.parse(rows.at(-1)!.decision_json).source).not.toBe('no-evaluation');
  });
});

describe('AgentLoop: no lookahead, determinism, resume', () => {
  it('never reads data after the replay clock', async () => {
    const inner = new HistoricalDataSource(hist.db, { now: RUN_START });
    const violations: string[] = [];
    const check = (what: string, t: number) => {
      if (t > inner.now()) violations.push(`${what}(${t}) > now ${inner.now()}`);
    };
    const guarded: DataSource = {
      now: () => inner.now(),
      market: async (t) => (check('market', t), inner.market(t)),
      swapsBetween: async (a, b) => (check('swapsBetween', b), inner.swapsBetween(a, b)),
      priceAt: async (t) => (check('priceAt', t), inner.priceAt(t)),
      v1VolumesBetween: async (a, b) => (check('v1VolumesBetween', b), inner.v1VolumesBetween(a, b)),
    };
    const loop = AgentLoop.create(baseOpts('nolook', { source: guarded, clock: inner, params: EAGER }));
    let err: unknown;
    try {
      await loop.runWindow(RUN_START, RUN_START + 30 * HOUR);
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(err instanceof LookaheadError).toBe(false);
    expect(violations).toEqual([]);
    expect((hist.db.prepare('SELECT COUNT(*) AS n FROM grades WHERE run_id = ?').get('nolook') as { n: number }).n).toBeGreaterThan(20);
  });

  it('resume from the DB continues the sequence and matches an uninterrupted run exactly', async () => {
    const mid = RUN_START + 20 * HOUR;
    const end = RUN_START + 40 * HOUR;
    const common = (runId: string) => baseOpts(runId, { params: EAGER, policy: policyConfig({ cooldownSec: 2 * HOUR }), llmTriggers: { heartbeatSec: 3 * HOUR } });

    const a = AgentLoop.create(common('uninterrupted'));
    await a.runWindow(RUN_START, end);

    const b1 = AgentLoop.create(common('resumed'));
    await b1.runWindow(RUN_START, mid);
    const seqAtCut = b1.cycleCount;
    const { db, runId: _r, mode: _m, ...rest } = common('resumed');
    const b2 = AgentLoop.resume(db, 'resumed', { ...rest, source: new HistoricalDataSource(hist.db, { now: mid }) });
    expect(b2.cycleCount).toBe(seqAtCut);
    expect(b2.ledgerState()).toEqual(b1.ledgerState());
    await b2.runWindow(mid + 300, end);
    expect(b2.cycleCount).toBeGreaterThan(seqAtCut);

    const strip = (r: CycleRow) => {
      const { id: _id, run_id: _run, ...x } = r;
      return x;
    };
    const ra = cyclesOf(hist.db, 'uninterrupted');
    const rb = cyclesOf(hist.db, 'resumed');
    expect(rb.map((r) => r.seq)).toEqual(rb.map((_, i) => i + 1));
    expect(rb.map(strip)).toEqual(ra.map(strip));
    expect(ra.some((r) => r.action === 'EXECUTE')).toBe(true);
    const grades = (run: string) =>
      (hist.db.prepare('SELECT * FROM grades WHERE run_id = ? ORDER BY cycle_id').all(run) as Array<Record<string, unknown>>).map(({ cycle_id: _c, run_id: _r2, ...g }) => g);
    expect(grades('resumed')).toEqual(grades('uninterrupted'));
    const marks = (run: string) => (hist.db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts').all(run) as Array<Record<string, unknown>>).map(({ run_id: _r3, ...m }) => m);
    expect(marks('resumed')).toEqual(marks('uninterrupted'));

    expect(() => AgentLoop.create(common('resumed'))).toThrow(/already exists/);
    expect(() => AgentLoop.resume(db, 'nope', rest)).toThrow(/not found/);
  });
});

describe('AgentLoop: live mode with hooks (historical data standing in for the live source)', () => {
  it('requires a real pre-decision hook', () => {
    expect(() => AgentLoop.create(baseOpts('live-nohook', { mode: 'live' }))).toThrow(/preDecision/);
  });

  it('mirrors executions, publishes receipts and grades, and feeds /api/state', async () => {
    const receipts: ReceiptFields[] = [];
    const gradesPublished: Array<{ id: string; receiptSeq?: number }> = [];
    let tx = 0;
    const loop = AgentLoop.create(
      baseOpts('live-1', {
        mode: 'live',
        params: EAGER,
        decider: { provider: new StubProvider(), anonymize: false },
        hooks: {
          preDecision: async ({ t, market, lastActionTs, policy }) => replayPreDecision(t, market, lastActionTs, policy),
          execute: async ({ target }) => {
            expect(target.costsUsd).toBeGreaterThan(0);
            tx += 1;
            return { status: 'executed', txIds: [`0.0.7@${1790000000 + tx}.000000001`], rail: { note: 'fake testnet mirror' } };
          },
          publishReceipt: async (fields) => {
            receipts.push(fields);
            return { sequence: receipts.length };
          },
          publishGrade: async (_g, c) => {
            gradesPublished.push(c);
          },
        },
      }),
    );
    await loop.runWindow(RUN_START, RUN_START + 30 * HOUR);
    const rows = cyclesOf(hist.db, 'live-1');
    expect(receipts).toHaveLength(rows.length);
    expect(rows.map((r) => r.receipt_seq)).toEqual(rows.map((_, i) => i + 1));
    expect(gradesPublished.length).toBeGreaterThan(10);
    expect(gradesPublished[0]).toMatchObject({ id: 'live-1:1', receiptSeq: 1 });
    expect(rows.every((r) => hashObject(JSON.parse(r.snapshot_json)) === r.snapshot_hash)).toBe(true); // full snapshots by default live
    const exec = rows.filter((r) => r.action === 'EXECUTE');
    expect(exec.length).toBeGreaterThan(0);
    expect(receipts.find((f) => f.cycle === exec[0]!.seq)!.txIds).toHaveLength(1);

    const app = createApp(hist.db, { controlToken: null, llmDailyBudgetUsd: null, now: () => (RUN_START + 30 * HOUR) * 1000 });
    const state = await getJson(app, '/api/state');
    expect(state.run).toMatchObject({ id: 'live-1', mode: 'live', bookStartUsd: 2000, model: 'stub-engine', provider: 'stub', engineVersion: ENGINE_VERSION });
    expect(state.nav).toMatchObject({ source: 'mark', label: 'MAINNET SHADOW (PAPER)', startUsd: 2000 });
    expect(state.nav.navUsd).toBeCloseTo(rows.at(-1)!.nav_usd, 9);
    expect(state.nav.feesUsd).toBeGreaterThan(0);
    expect(state.position.kind).toMatch(/V2|V1|IDLE/);
    expect(state.decision).toMatchObject({ cycleId: rows.at(-1)!.id, source: expect.stringMatching(/stub|untriggered/) });
    expect(state.candidates.length).toBeGreaterThan(5);
    expect(state.latestCycle.receiptSeq).toBe(rows.length);
    expect(state.stats.executed).toBe(exec.length);
    const detail = await getJson(app, `/api/cycles/${encodeURIComponent(exec[0]!.id)}`);
    expect(detail.rail.txs).toHaveLength(1);
    expect(detail.rail.txs[0].url).toMatch(/^https:\/\/hashscan\.io\/testnet\/transaction\//);
  });
});
