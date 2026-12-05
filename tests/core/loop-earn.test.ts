import { beforeAll, describe, expect, it } from 'vitest';
import { adjustmentsFromRawOutput } from '../../src/agent/decide-earn.ts';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { LlmProvider, LlmRequest, LlmResult } from '../../src/agent/llm/types.ts';
import { AgentLoop, isEarningRun, writeEarnMark, type CycleSummary, type EarnExecuteRequest, type ExecuteRequest, type ExecuteResult, type LoopOptions } from '../../src/core/loop.ts';
import type { EarnCompactSnapshot, EarnFullSnapshot, EarnGradeJson } from '../../src/core/loop-earn.ts';
import { HistoricalDataSource } from '../../src/data/source.ts';
import { EARN_ENGINE_VERSION, type EarnEvaluation, type EarnParams } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../../src/earn/costs.ts';
import { DEFAULT_EARN_PARAMS, earnSeed, evaluatePortfolio } from '../../src/earn/evaluate.ts';
import { advancePortfolioLedger, parsePortfolioLedgerState } from '../../src/earn/ledger.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS, ENGINE_VERSION } from '../../src/engine/evaluate.ts';
import { verifyReceiptHash } from '../../src/ledger/receipts.ts';
import { hashObject } from '../../src/lib/hash.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import { DAY, EARN_SERIES, earnHistory, earnSource, HOUR, type EarnSynth } from './synthetic-earn.ts';

const H0 = 1_790_006_400; // multiple of 3600
const RUN_START = H0 + 2 * DAY; // 2 days of warm-up (1 day of 5-min returns + 2 days of hourly returns)
const RUN_END = RUN_START + 30 * HOUR;
const BASE: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48 };
const EPARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: BASE };

let hist: EarnSynth;

beforeAll(() => {
  // pool-9 drift from day 3: the ±5% start range is left during the run (OUT_OF_RANGE / early cycles)
  hist = earnHistory({ startTs: H0, days: 4.5, sDrift: { from: RUN_START + 6 * HOUR, perDay: -0.12 } });
});

interface CycleRow {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  s: number;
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
}

const cyclesOf = (db: DB, runId: string): CycleRow[] => db.prepare('SELECT * FROM cycles WHERE run_id = ? ORDER BY seq').all(runId) as CycleRow[];

function earnOpts(runId: string, over: Partial<LoopOptions> = {}, now = RUN_START): LoopOptions {
  const src = earnSource(hist, now);
  return {
    db: hist.db,
    source: src.base,
    runId,
    mode: 'replay-tune',
    label: 'earning test',
    params: BASE,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: true },
    earning: { params: EPARAMS, source: src },
    ...over,
  };
}

/** Counts calls; follows the engine (stub). */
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

/** Follows the engine like the stub but always requests bounded adjustments (more conservative). */
class AdjustingProvider implements LlmProvider {
  readonly name = 'stub' as const;
  readonly model = 'stub-adjusting';
  calls = 0;
  private readonly inner = new StubProvider();
  constructor(private readonly adj: Record<string, unknown>) {}
  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls += 1;
    const r = await this.inner.complete(req);
    const j = JSON.parse(r.text) as Record<string, unknown>;
    j.adjustments = { incentiveHaircut: 0, rVolMultiplier: 1, sVolMultiplier: 1, crowdingMultiplier: 1, excludePools: [], ...this.adj };
    j.adjustmentReason = 'Incentive history is short; haircut the incentive forecast.';
    const text = JSON.stringify(j);
    return { ...r, text, parsed: j };
  }
}

describe('AgentLoop EARNING path: 30 hourly cycles on a synthetic four-pool history (stub)', () => {
  let summaries: CycleSummary[];
  let rows: CycleRow[];

  beforeAll(async () => {
    const loop = AgentLoop.create(earnOpts('earn-main'));
    expect(loop.isEarning).toBe(true);
    summaries = await loop.runWindow(RUN_START, RUN_END);
    loop.finish();
    rows = cyclesOf(hist.db, 'earn-main');
  });

  it('writes runs / cycles / book_marks / grades with parseable JSON and the earning version', () => {
    const run = hist.db.prepare('SELECT * FROM runs WHERE id = ?').get('earn-main') as Record<string, unknown>;
    expect(run).toMatchObject({ mode: 'replay-tune', status: 'done', window_start: RUN_START });
    const params = JSON.parse(run.params_json as string);
    expect(params.earning).toMatchObject({ enabled: true, mandate: DEFAULT_EARN_PARAMS.mandate, costs: DEFAULT_EARN_COSTS });
    expect(params.earning.params.base.paths).toBe(200);
    expect(params.engineVersion).toBe(EARN_ENGINE_VERSION);
    expect(params.callPolicy).toMatchObject({ heartbeatSec: 21_600, onEpochChange: true });
    expect(isEarningRun(hist.db, 'earn-main')).toBe(true);

    expect(rows.length).toBeGreaterThanOrEqual(31);
    expect(summaries.length).toBe(rows.length);
    for (const r of rows) {
      const snap = JSON.parse(r.snapshot_json) as EarnCompactSnapshot;
      expect(snap).toMatchObject({ ref: 'historical', engineVersion: EARN_ENGINE_VERSION, t: r.ts });
      expect(snap.marketHash).toMatch(/^[0-9a-f]{64}$/);
      expect(snap.summary.R).toBeGreaterThan(0);
      expect(snap.pot.positions.length).toBeGreaterThanOrEqual(0);
      const ev = JSON.parse(r.evaluation_json) as EarnEvaluation;
      expect(ev.engineVersion).toBe(EARN_ENGINE_VERSION);
      expect(ev.holdId).toBe('HOLD+SH_HOLD');
      const d = JSON.parse(r.decision_json);
      expect(d.mode).toBe('earning');
      expect(d.receipt.engineVersion).toBe(EARN_ENGINE_VERSION);
      expect(verifyReceiptHash(d.receipt)).toBe(true);
      expect(d.receipt.candidateSetHash).toBe(hashObject(ev.candidates));
      expect(d.receipt.seed).toBe(earnSeed(r.snapshot_hash));
      JSON.parse(r.policy_json);
    }
    const marks = hist.db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts').all('earn-main') as Array<Record<string, unknown>>;
    expect(marks.length).toBe(rows.length);
    for (const m of marks) {
      const raw = JSON.parse(m.state_json as string);
      const led = parsePortfolioLedgerState(raw);
      expect(led.lastTs).toBe(m.ts);
      expect(raw.mark.R).toBeGreaterThan(0);
      expect(raw.mark.mandate).toHaveProperty('usdShare');
      expect(m.nav_usd).toBeGreaterThan(1900);
    }
    const grades = hist.db.prepare('SELECT * FROM grades WHERE run_id = ?').all('earn-main') as Array<Record<string, unknown>>;
    expect(grades.length).toBeGreaterThan(10);
    for (const g of grades) {
      const j = JSON.parse(g.json as string) as EarnGradeJson;
      expect(j.engineVersion).toBe(EARN_ENGINE_VERSION);
      expect(j.horizonSec).toBe(48 * 300);
      expect(j.path.R0).toBeGreaterThan(0);
      expect(j.perCandidate[j.chosenId]).toBeCloseTo(g.chosen_realized_usd as number, 9);
      expect(typeof j.unmanagedRel).toBe('number');
    }
    const report = JSON.parse(run.report_json as string);
    expect(report.earning.engineVersion).toBe(EARN_ENGINE_VERSION);
    expect(report.earning.final.navUsd).toBeCloseTo(rows.at(-1)!.nav_usd, 6);
    expect(report.calibration.fees).toBeDefined();
  });

  it('acts (executes engine switches) and records the call-policy reasons', () => {
    expect(rows.some((r) => r.action === 'EXECUTE')).toBe(true);
    const trig = rows.filter((r) => r.triggered === 1).map((r) => JSON.parse(r.decision_json).trigger);
    expect(trig.length).toBeGreaterThan(0);
    for (const t of trig) {
      expect(t.reasons.length).toBeGreaterThan(0);
      expect(typeof t.incentiveEpoch).toBe('number');
    }
    expect(summaries.every((c) => c.earning && c.earning.R > 0)).toBe(true);
  });

  it('starts identical to the base agent and reports the same benchmarks on the same path', async () => {
    const base = AgentLoop.create({
      db: hist.db,
      source: new HistoricalDataSource(hist.db, { ...EARN_SERIES, now: RUN_START }),
      runId: 'base-same-path',
      mode: 'replay-baseline',
      params: BASE,
      policy: DEFAULT_POLICY,
      decider: { provider: new StubProvider(), anonymize: true },
    });
    await base.runWindow(RUN_START, RUN_START + 6 * HOUR);
    const b = hist.db.prepare('SELECT ts, hold_nav_usd, unmanaged_nav_usd FROM book_marks WHERE run_id = ? ORDER BY ts').all('base-same-path') as Array<Record<string, number>>;
    const e = hist.db.prepare('SELECT ts, hold_nav_usd, unmanaged_nav_usd, state_json FROM book_marks WHERE run_id = ? ORDER BY ts').all('earn-main') as Array<Record<string, any>>;
    const first = parsePortfolioLedgerState(JSON.parse(e[0]!.state_json));
    expect(first.initialNavUsd).toBeCloseTo(2000, 6);
    expect(first.base.book.v2).toBeDefined();
    for (const m of b) {
      const x = e.find((r) => r.ts === m.ts);
      if (!x) continue;
      expect(x.hold_nav_usd).toBeCloseTo(m.hold_nav_usd!, 9);
      expect(x.unmanaged_nav_usd).toBeCloseTo(m.unmanaged_nav_usd!, 9);
    }
    expect(b.length).toBeGreaterThan(3);
  });

  it('the snapshot hash commits to the full snapshot: market rebuilt from history reproduces the hash and the evaluation', () => {
    for (const r of [rows[0]!, rows[7]!]) {
      const snap = JSON.parse(r.snapshot_json) as EarnCompactSnapshot;
      const market = earnSource(hist, r.ts).portfolioMarketSync(r.ts);
      expect(hashObject(market)).toBe(snap.marketHash);
      const full: EarnFullSnapshot = { engineVersion: EARN_ENGINE_VERSION, t: r.ts, pot: snap.pot, market, params: snap.params, costs: snap.costs, hbarUsd: snap.hbarUsd };
      expect(hashObject(full)).toBe(r.snapshot_hash);
      const ev = evaluatePortfolio(full.pot, full.market, full.params, { seedHex: earnSeed(r.snapshot_hash), costs: full.costs, hbarUsd: full.hbarUsd });
      expect(JSON.stringify(ev)).toBe(r.evaluation_json);
    }
  });
});

describe('AgentLoop EARNING path: call policy, adjustments, execution hook, resume', () => {
  it('untriggered cycles never call the provider (counting fake)', async () => {
    const provider = new CountingProvider();
    const loop = AgentLoop.create(earnOpts('earn-count', { decider: { provider, anonymize: true } }));
    const s = await loop.runWindow(RUN_START, RUN_START + 20 * HOUR);
    const rows = cyclesOf(hist.db, 'earn-count');
    const triggered = rows.filter((r) => r.triggered === 1);
    const quiet = rows.filter((r) => r.triggered === 0);
    expect(provider.calls).toBe(triggered.length);
    expect(quiet.length).toBeGreaterThan(3);
    for (const r of quiet) {
      const d = JSON.parse(r.decision_json);
      expect(d).toMatchObject({ source: 'untriggered', mode: 'earning', promptHash: '', provider: 'none', output: { action: 'HOLD', candidateId: 'HOLD+SH_HOLD' } });
      expect(d.trigger.triggered).toBe(false);
      expect(r.action).toBe('HOLD');
    }
    expect(s.filter((c) => c.decisionSource === 'untriggered').length).toBe(quiet.length);
  });

  it('a provider returning adjustments: reevaluate runs with the same seed and the adjusted evaluation is persisted', async () => {
    const provider = new AdjustingProvider({ incentiveHaircut: 0.5, crowdingMultiplier: 2 });
    const loop = AgentLoop.create(earnOpts('earn-adj', { decider: { provider, anonymize: true } }));
    await loop.runWindow(RUN_START, RUN_START + 8 * HOUR);
    const rows = cyclesOf(hist.db, 'earn-adj').filter((r) => r.triggered === 1);
    expect(rows.length).toBeGreaterThan(0);
    expect(provider.calls).toBe(rows.length);
    for (const r of rows) {
      const d = JSON.parse(r.decision_json);
      expect(d.adjustments).toEqual({ incentiveHaircut: 0.5, crowdingMultiplier: 2 });
      expect(adjustmentsFromRawOutput(d.rawText)).toEqual(d.adjustments);
      expect(d.adjustedEvaluation).not.toBeNull();
      expect(d.adjustedEvaluation.adjustments).toEqual(d.adjustments);
      expect(d.adjustedEvaluationHash).toBe(hashObject(d.adjustedEvaluation));
      // re-run from the snapshot: the same seed and inputs give the stored adjusted evaluation
      const snap = JSON.parse(r.snapshot_json) as EarnCompactSnapshot;
      const market = earnSource(hist, r.ts).portfolioMarketSync(r.ts);
      const adj = evaluatePortfolio(snap.pot, market, snap.params, { seedHex: earnSeed(r.snapshot_hash), costs: snap.costs, hbarUsd: snap.hbarUsd, adjustments: d.adjustments });
      expect(JSON.stringify(adj)).toBe(JSON.stringify(d.adjustedEvaluation));
      // the receipt scores come from the evaluation the decision was validated on (the adjusted one)
      const hold = adj.scores.find((s) => s.candidateId === adj.holdId)!.score;
      expect(d.receipt.scoreHold).toBeCloseTo(hold, 4);
      if (r.action === 'EXECUTE') {
        const sc = adj.scores.find((s) => s.candidateId === r.chosen)!;
        expect(sc.feasible).toBe(true);
        expect(sc.score - hold).toBeGreaterThan(adj.bufferUsd);
      }
    }
  });

  it('hooks.execute gets the earning payload; the pot switches only on "executed"', async () => {
    const payloads: Array<ExecuteRequest | EarnExecuteRequest> = [];
    let status: ExecuteResult['status'] = 'rejected';
    const execute = async (x: ExecuteRequest | EarnExecuteRequest): Promise<ExecuteResult> => {
      payloads.push(x);
      return status === 'executed' ? { status, txIds: ['0.0.7@1.1'], rail: { kind: 'fake' } } : { status, txIds: [], policy: 'REJECT:PER_ACTION_CAP' };
    };
    const rejLoop = AgentLoop.create(earnOpts('earn-rej', { hooks: { execute } }));
    await rejLoop.runWindow(RUN_START, RUN_START + 3 * HOUR);
    const rej = cyclesOf(hist.db, 'earn-rej');
    expect(payloads.length).toBeGreaterThan(0);
    const p = payloads[0] as EarnExecuteRequest;
    expect(p.mode).toBe('earning');
    expect(p.S).toBeGreaterThan(0);
    expect(p.R).toBeGreaterThan(0);
    expect(p.target).toEqual(p.chosen.targetState);
    expect(p.pot.positions.some((x) => x.pool === 'v2:9')).toBe(true);
    for (const r of rej) {
      expect(r.action).toBe('HOLD');
      if (JSON.parse(r.decision_json).output.action === 'EXECUTE') {
        expect(JSON.parse(r.policy_json)).toMatchObject({ blockedExecute: true, blockedBy: 'executor-rejected' });
        expect(JSON.parse(r.rail_json!)).toMatchObject({ status: 'rejected', mode: 'mirror' });
      }
    }
    const lastPot = parsePortfolioLedgerState(JSON.parse((hist.db.prepare(`SELECT state_json FROM book_marks WHERE run_id = 'earn-rej' ORDER BY ts DESC LIMIT 1`).get() as { state_json: string }).state_json));
    expect(lastPot.switches).toBe(0);

    status = 'executed';
    payloads.length = 0;
    const exLoop = AgentLoop.create(earnOpts('earn-exec', { hooks: { execute } }));
    await exLoop.runWindow(RUN_START, RUN_START + 3 * HOUR);
    const ex = cyclesOf(hist.db, 'earn-exec').filter((r) => r.action === 'EXECUTE');
    expect(ex.length).toBe(payloads.length);
    expect(ex.length).toBeGreaterThan(0);
    expect(JSON.parse(ex[0]!.decision_json).receipt.txIds).toEqual(['0.0.7@1.1']);
    expect(exLoop.portfolioLedgerState()!.switches).toBe(ex.length);
  });

  it('resume continues the sequence and matches an uninterrupted run exactly', async () => {
    const mid = RUN_START + 10 * HOUR;
    const end = RUN_START + 20 * HOUR;
    const common = (runId: string, now = RUN_START) => earnOpts(runId, { policy: policyConfig({ cooldownSec: 2 * HOUR }), callPolicy: { heartbeatSec: 3 * HOUR } }, now);
    const a = AgentLoop.create(common('earn-uninterrupted'));
    await a.runWindow(RUN_START, end);

    const b1 = AgentLoop.create(common('earn-resumed'));
    await b1.runWindow(RUN_START, mid);
    const seqAtCut = b1.cycleCount;
    const { db, runId: _r, mode: _m, ...rest } = common('earn-resumed', mid);
    const b2 = AgentLoop.resume(db, 'earn-resumed', rest);
    expect(b2.cycleCount).toBe(seqAtCut);
    expect(b2.portfolioLedgerState()).toEqual(b1.portfolioLedgerState());
    await b2.runWindow(mid + 300, end);
    expect(b2.cycleCount).toBeGreaterThan(seqAtCut);

    const strip = (r: CycleRow) => {
      const { id: _id, run_id: _run, ...x } = r;
      return x;
    };
    const ra = cyclesOf(hist.db, 'earn-uninterrupted');
    const rb = cyclesOf(hist.db, 'earn-resumed');
    expect(rb.map(strip)).toEqual(ra.map(strip));
    expect(ra.some((r) => r.action === 'EXECUTE')).toBe(true);
    const marks = (run: string) => (hist.db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts').all(run) as Array<Record<string, unknown>>).map(({ run_id: _r3, ...m }) => m);
    expect(marks('earn-resumed')).toEqual(marks('earn-uninterrupted'));
    const grades = (run: string) =>
      (hist.db.prepare('SELECT * FROM grades WHERE run_id = ? ORDER BY cycle_id').all(run) as Array<Record<string, unknown>>).map(({ cycle_id: _c, run_id: _r2, ...g }) => g);
    expect(grades('earn-resumed')).toEqual(grades('earn-uninterrupted'));

    // a run is base or earning for its whole life
    expect(() => AgentLoop.resume(db, 'earn-resumed', { ...rest, earning: undefined })).toThrow(/EARNING run/);
    expect(() => AgentLoop.resume(db, 'base-same-path', rest)).toThrow(/BASE run/);
  });

  it('writeEarnMark: a final mark at the window end after advancing the pot', async () => {
    const opts = earnOpts('earn-final');
    const src = opts.earning!.source;
    const loop = AgentLoop.create(opts);
    await loop.runWindow(RUN_START, RUN_START + 2 * HOUR);
    const end = RUN_START + 2 * HOUR + 1800;
    (src as unknown as { setNow(t: number): void }).setNow(end);
    const led = await advancePortfolioLedger(loop.portfolioLedgerState()!, src, end);
    const p = await src.pricesAt(end);
    const m = writeEarnMark(hist.db, 'earn-final', led, p.S, p.R, end);
    const row = hist.db.prepare('SELECT * FROM book_marks WHERE run_id = ? AND ts = ?').get('earn-final', end) as Record<string, any>;
    expect(row.nav_usd).toBeCloseTo(m.navUsd, 9);
    expect(JSON.parse(row.state_json).mark.R).toBe(p.R);
  });
});

describe('AgentLoop EARNING path: stale pool-2 data', () => {
  it('records a data-failure cycle as a HOLD anomaly without an engine run (and it verifies)', async () => {
    const h = earnHistory({ startTs: H0, days: 3 });
    const gapFrom = RUN_START + 2 * HOUR;
    const gapTo = RUN_START + 12 * HOUR;
    h.db.prepare(`DELETE FROM swaps WHERE pool = 'v2:2' AND ts >= ? AND ts < ?`).run(gapFrom, gapTo);
    h.db.prepare(`DELETE FROM candles WHERE pool IN ('v2:2', 'v1:156') AND start_ts >= ? AND start_ts < ?`).run(gapFrom, gapTo);
    h.db.prepare(`DELETE FROM pool_state_hourly WHERE pool = 'v2:2' AND ts >= ? AND ts < ?`).run(gapFrom, gapTo);
    const src = earnSource(h, RUN_START);
    const loop = AgentLoop.create({
      db: h.db,
      source: src.base,
      runId: 'earn-gap',
      mode: 'replay-tune',
      params: BASE,
      policy: DEFAULT_POLICY,
      decider: { provider: new StubProvider(), anonymize: true },
      earning: { params: EPARAMS, source: src },
    });
    const s = await loop.runWindow(RUN_START, RUN_START + 11 * HOUR);
    const fail = s.filter((c) => c.dataError);
    expect(fail.length).toBeGreaterThan(0);
    for (const c of fail) {
      expect(c).toMatchObject({ action: 'HOLD', chosen: 'HOLD+SH_HOLD', decisionSource: 'no-evaluation', recommendation: null });
      expect(c.anomalies).toContain('STALE_DATA');
      expect(c.dataError).toMatch(/PoolStaleData|stale/i);
    }
    const { verifyCycle } = await import('../../src/verify/verify.ts');
    const rep = await verifyCycle({ db: h.db, earnSourceOptions: { ...EARN_SERIES, staking: new (await import('../../src/earn/staking.ts')).HistoricalStakingApr(undefined) } }, fail[0]!.id);
    expect(rep.checks.filter((c) => c.status === 'FAIL')).toEqual([]);
    expect(rep.checks.find((c) => c.name === 'engine scores')?.status).toBe('SKIP');
  });
});

describe('AgentLoop BASE path with the earning code present', () => {
  it('a base run records no earning keys and the legacy triggers; with callPolicy the stub decisions are unchanged', async () => {
    const mk = (runId: string, over: Partial<LoopOptions> = {}): LoopOptions => ({
      db: hist.db,
      source: new HistoricalDataSource(hist.db, { ...EARN_SERIES, now: RUN_START }),
      runId,
      mode: 'replay-baseline',
      params: { ...BASE, bufferUsdFloor: 0, bufferNoiseMult: 0 },
      policy: DEFAULT_POLICY,
      decider: { provider: new StubProvider(), anonymize: true },
      ...over,
    });
    const legacy = AgentLoop.create(mk('base-legacy'));
    expect(legacy.isEarning).toBe(false);
    await legacy.runWindow(RUN_START, RUN_START + 12 * HOUR);
    const provider = new CountingProvider();
    const cp = AgentLoop.create(mk('base-callpolicy', { callPolicy: {}, decider: { provider, anonymize: true } }));
    await cp.runWindow(RUN_START, RUN_START + 12 * HOUR);

    const params = JSON.parse((hist.db.prepare('SELECT params_json FROM runs WHERE id = ?').get('base-legacy') as { params_json: string }).params_json);
    expect(params.engineVersion).toBe(ENGINE_VERSION);
    expect(params).not.toHaveProperty('earning');
    expect(params).not.toHaveProperty('callPolicy');
    expect(isEarningRun(hist.db, 'base-legacy')).toBe(false);
    const cpParams = JSON.parse((hist.db.prepare('SELECT params_json FROM runs WHERE id = ?').get('base-callpolicy') as { params_json: string }).params_json);
    expect(cpParams.callPolicy).toMatchObject({ heartbeatSec: 21_600 });
    expect(cpParams).not.toHaveProperty('earning');

    const a = cyclesOf(hist.db, 'base-legacy');
    const b = cyclesOf(hist.db, 'base-callpolicy');
    expect(b.map((r) => [r.ts, r.chosen, r.action, r.nav_usd, r.snapshot_hash])).toEqual(a.map((r) => [r.ts, r.chosen, r.action, r.nav_usd, r.snapshot_hash]));
    expect(provider.calls).toBe(b.filter((r) => r.triggered === 1).length);
    for (const r of a) expect(JSON.parse(r.decision_json)).not.toHaveProperty('mode');
  });
});
