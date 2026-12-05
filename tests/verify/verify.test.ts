import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import { HistoricalDataSource } from '../../src/data/source.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { createLiveHooks } from '../../src/live/hooks.ts';
import { describeCycle } from '../../src/live/report.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import { formatReport, verifyCycle, verifyReceiptSeq, type VerifyDeps, type VerifyReport } from '../../src/verify/verify.ts';
import { DAY, HOUR, synthHistory, type SynthHistory } from '../core/synthetic.ts';
import { fakeIO, fakeMirror, railSnap } from '../live/fakes.ts';

/**
 * End-to-end, offline: a tiny LIVE-mode AgentLoop on SYNTHETIC history (HistoricalDataSource standing in for
 * the live source), full snapshots, the stub decision step, the real live hooks over a fake LiveIO (receipts
 * and grades go to an in-memory "topic", transactions to an in-memory "mirror"), then `verify`.
 */

const H0 = 1_790_006_400;
const RUN_START = H0 + 2 * DAY;
const TOPIC = '0.0.99';
/** Buffer 0 → the engine recommends SWITCH whenever any candidate beats HOLD (exercises execution). */
const PARAMS: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48, bufferUsdFloor: 0, bufferNoiseMult: 0 };

interface Row {
  id: string;
  seq: number;
  action: string;
  receipt_seq: number | null;
  rail_json: string | null;
  decision_json: string;
  policy_json: string;
  snapshot_json: string;
}

let hist: SynthHistory;
let io: ReturnType<typeof fakeIO>;
let deps: VerifyDeps;
let rows: Row[];

const failed = (r: VerifyReport) => r.checks.filter((c) => c.status === 'FAIL');
const status = (r: VerifyReport, name: string) => r.checks.find((c) => c.name === name)?.status;

beforeAll(async () => {
  hist = synthHistory({ startTs: H0, days: 2.75, sigma5m: 0.0015, volumeUsd: 12_000 });
  const source = new HistoricalDataSource(hist.db, { now: RUN_START });
  io = fakeIO({
    db: hist.db,
    topicId: TOPIC,
    now: () => source.now() + 2,
    oracle: () => ({ priceUsd: source.priceAtSync(source.now()) * 1.001, updatedAt: source.now() - 60 }),
  });
  const hooks = createLiveHooks({ db: hist.db, runId: 'live-v', policy: DEFAULT_POLICY, dryRun: false }, io);
  const loop = AgentLoop.create({
    db: hist.db,
    source,
    runId: 'live-v',
    mode: 'live',
    params: PARAMS,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: false },
    storeFullSnapshot: true,
    hooks,
  });
  await loop.runWindow(RUN_START, RUN_START + 14 * HOUR);
  rows = hist.db.prepare(`SELECT id, seq, action, receipt_seq, rail_json, decision_json, policy_json, snapshot_json FROM cycles WHERE run_id = 'live-v' ORDER BY seq`).all() as Row[];
  deps = { db: hist.db, mirror: fakeMirror(io, TOPIC), topicId: TOPIC, expectedPayer: '0.0.7' };
}, 60_000);

describe('verify <hcs-seq> (offline, faked mirror)', () => {
  it('the run published one receipt per cycle and executed at least one decision on the fake rail', () => {
    expect(rows.length).toBeGreaterThanOrEqual(15);
    expect(rows.every((r) => r.receipt_seq !== null)).toBe(true);
    expect(rows.some((r) => r.action === 'EXECUTE' && r.rail_json !== null)).toBe(true);
    expect(io.calls.grades.length).toBeGreaterThan(0);
  });

  it('an executed cycle verifies end to end: all PASS', async () => {
    const r = rows.find((x) => x.action === 'EXECUTE')!;
    const rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(failed(rep)).toEqual([]);
    expect(rep.pass).toBe(true);
    expect(rep.cycleId).toBe(r.id);
    for (const name of ['receipt hash', 'receipt author', 'cycle lookup', 'receipt = stored decision', 'snapshot hash', 'seed', 'engine scores', 'engine decision', 'evaluation identical', 'candidate set hash', 'vetted set', 'policy', 'prompt hash', 'output hash', 'transactions listed']) {
      expect(status(rep, name), name).toBe('PASS');
    }
    const txChecks = rep.checks.filter((c) => c.name.startsWith('tx '));
    expect(txChecks.length).toBeGreaterThan(0);
    expect(txChecks.every((c) => c.status === 'PASS')).toBe(true);
    expect(rep.checks.find((c) => c.name === 'LLM call')).toMatchObject({ status: 'INFO', detail: expect.stringMatching(/not re-run/) });
    expect(formatReport(rep)).toMatch(/RESULT: PASS/);
  });

  it('HOLD, untriggered and executor-rejected cycles verify too', async () => {
    const sample = [
      rows.find((x) => x.action === 'HOLD' && JSON.parse(x.decision_json).source === 'untriggered'),
      rows.find((x) => x.action === 'HOLD' && JSON.parse(x.decision_json).source === 'stub'),
      rows.find((x) => JSON.parse(x.policy_json).blockedBy === 'executor-rejected' || JSON.parse(x.policy_json).blockedBy === 'policy'),
      rows[0],
    ].filter((x): x is Row => !!x);
    expect(sample.length).toBeGreaterThanOrEqual(2);
    for (const r of sample) {
      const rep = await verifyReceiptSeq(deps, r.receipt_seq!);
      expect(failed(rep), r.id).toEqual([]);
    }
  });

  it('executor-rejected (caps) and needs-cosign (top-up) cycles verify, incl. the ScheduleCreate tx', async () => {
    for (const [runId, policy, snap, expected] of [
      ['live-rej', policyConfig({ perActionMaxUsd: 5 }), railSnap(), 'executor-rejected'],
      ['live-cos', DEFAULT_POLICY, railSnap({ hotHbar: 18, hotUsdc: 3 }), 'needs-cosign'],
    ] as const) {
      const source = new HistoricalDataSource(hist.db, { now: RUN_START });
      const fio = fakeIO({ db: hist.db, topicId: TOPIC, snap, now: () => source.now() + 2, oracle: () => ({ priceUsd: source.priceAtSync(source.now()), updatedAt: source.now() - 60 }) });
      const loop = AgentLoop.create({
        db: hist.db,
        source,
        runId,
        mode: 'live',
        params: PARAMS,
        policy,
        decider: { provider: new StubProvider(), anonymize: false },
        storeFullSnapshot: true,
        hooks: createLiveHooks({ db: hist.db, runId, policy, dryRun: false }, fio),
      });
      await loop.runWindow(RUN_START, RUN_START + 2 * HOUR);
      const c = (hist.db.prepare(`SELECT id, receipt_seq, policy_json FROM cycles WHERE run_id = ? ORDER BY seq`).all(runId) as Array<{ id: string; receipt_seq: number; policy_json: string }>).find(
        (x) => JSON.parse(x.policy_json).blockedBy === expected,
      )!;
      expect(c, runId).toBeDefined();
      const rep = await verifyReceiptSeq({ db: hist.db, mirror: fakeMirror(fio, TOPIC), topicId: TOPIC, expectedPayer: '0.0.7' }, c.receipt_seq);
      expect(failed(rep), runId).toEqual([]);
      if (expected === 'executor-rejected') expect(rep.receipt!.policy).toMatch(/^REJECT:PER_ACTION_CAP/);
      else {
        expect(rep.receipt!.txIds).toHaveLength(1); // the ScheduleCreate
        expect(rep.checks.filter((x) => x.name.startsWith('tx ')).map((x) => x.status)).toEqual(['PASS']);
      }
    }
  });

  it('a grade message points to its receipt, which is then verified', async () => {
    const gradeSeq = [...io.messages.entries()].find(([, m]) => JSON.parse(m.json).type === 'grade')![0];
    const rep = await verifyReceiptSeq(deps, gradeSeq);
    expect(rep.target).toMatch(/\(grade\)/);
    expect(rep.checks[0]).toMatchObject({ name: 'message', status: 'INFO' });
    expect(failed(rep)).toEqual([]);
  });

  it('tampering with the stored snapshot, the model output or the HCS message is detected', async () => {
    const r = rows.find((x) => x.action === 'EXECUTE')!;
    const db = hist.db;

    // 1. Snapshot: change the book.
    const snap = JSON.parse(r.snapshot_json);
    snap.book.usdc += 1;
    db.prepare('UPDATE cycles SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(snap), r.id);
    let rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(status(rep, 'snapshot hash')).toBe('FAIL');
    expect(status(rep, 'engine scores')).toBe('FAIL'); // not re-run on an unverified snapshot
    expect(rep.pass).toBe(false);
    db.prepare('UPDATE cycles SET snapshot_json = ? WHERE id = ?').run(r.snapshot_json, r.id);

    // 2. Model output.
    const d = JSON.parse(r.decision_json);
    d.rawText = `${d.rawText} `;
    db.prepare('UPDATE cycles SET decision_json = ? WHERE id = ?').run(JSON.stringify(d), r.id);
    rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(status(rep, 'output hash')).toBe('FAIL');
    expect(status(rep, 'prompt hash')).toBe('PASS');
    expect(rep.pass).toBe(false);
    db.prepare('UPDATE cycles SET decision_json = ? WHERE id = ?').run(r.decision_json, r.id);

    // 3. Stored gate inputs (e.g. pretending the oracle agreed).
    const p = JSON.parse(r.policy_json);
    p.pre.inputs.hotHbar = 1;
    db.prepare('UPDATE cycles SET policy_json = ? WHERE id = ?').run(JSON.stringify(p), r.id);
    rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(status(rep, 'policy')).toBe('FAIL');
    db.prepare('UPDATE cycles SET policy_json = ? WHERE id = ?').run(r.policy_json, r.id);

    // 4. The HCS message itself.
    const msg = io.messages.get(r.receipt_seq!)!;
    const orig = msg.json;
    msg.json = orig.replace(/"chosen":"[^"]+"/, '"chosen":"RESERVE"');
    rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(status(rep, 'receipt hash')).toBe('FAIL');
    msg.json = orig;

    // 5. A transaction that failed on the mirror while the cycle recorded success.
    const tx = JSON.parse(msg.json).txIds[0] as string;
    io.txs.set(tx, 'CONTRACT_REVERT_EXECUTED');
    rep = await verifyReceiptSeq(deps, r.receipt_seq!);
    expect(status(rep, `tx ${tx}`)).toBe('FAIL');
    io.txs.set(tx, 'SUCCESS');

    expect((await verifyReceiptSeq(deps, r.receipt_seq!)).pass).toBe(true); // restored
  });

  it('the worker console summary shows decision, policy, rail plan / valuation and receipt of a cycle', () => {
    const r = rows.find((x) => x.action === 'EXECUTE')!;
    const text = describeCycle(hist.db, r.id).join('\n');
    expect(text).toMatch(/engine: σ24h .* recommendation SWITCH/);
    expect(text).toMatch(/decision: EXECUTE /);
    expect(text).toMatch(/policy: PASS/);
    expect(text).toMatch(/rail \(LIVE TESTNET mirror\): executed/);
    expect(text).toMatch(/plan: V2_RANGE|plan: V1_FULL|plan: RESERVE|plan: V2_RANGE_ORDER/);
    expect(text).toMatch(/notional: \$[\d.]+ real-world \(HBAR @ Chainlink/);
    expect(text).toMatch(/execution: executed/);
    expect(text).toMatch(/receipt: policy PASS, \d+ tx id\(s\).*HCS seq \d+/);
    expect(text).toMatch(/book \(MAINNET SHADOW, PAPER\): NAV \$/);
  });

  it('verify --cycle on a replay run rebuilds the compact snapshot from the history cache', async () => {
    const source = new HistoricalDataSource(hist.db, { now: RUN_START, feeCalibration: 0.8 });
    const loop = AgentLoop.create({ db: hist.db, source, runId: 'replay-v', mode: 'replay-test', params: PARAMS, policy: DEFAULT_POLICY, decider: { provider: new StubProvider(), anonymize: true } });
    await loop.runWindow(RUN_START, RUN_START + 4 * HOUR);
    const rr = hist.db.prepare(`SELECT id, action FROM cycles WHERE run_id = 'replay-v' ORDER BY seq`).all() as Array<{ id: string; action: string }>;
    const pick = [rr[0]!, rr.find((x) => x.action === 'EXECUTE') ?? rr[1]!];
    for (const c of pick) {
      const rep = await verifyCycle({ db: hist.db }, c.id);
      expect(failed(rep), c.id).toEqual([]);
      expect(rep.checks.find((x) => x.name === 'snapshot hash')!.detail).toMatch(/rebuilt from the history cache/);
    }
    expect((await verifyCycle({ db: hist.db }, 'nope:1')).pass).toBe(false);
  });
});
