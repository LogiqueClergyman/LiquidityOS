import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { LlmProvider, LlmRequest, LlmResult } from '../../src/agent/llm/types.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import type { EarnParams } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { createEarnLiveHooks } from '../../src/live/hooks-earn.ts';
import { describeCycle } from '../../src/live/report.ts';
import { DEFAULT_POLICY } from '../../src/policy/config.ts';
import { formatReport, verifyCycle, verifyReceiptSeq, type VerifyDeps, type VerifyReport } from '../../src/verify/verify.ts';
import { DAY, EARN_SERIES, earnHistory, earnSource, HOUR, type EarnSynth } from '../core/synthetic-earn.ts';
import { fakeMirror } from '../live/fakes.ts';
import { fakeEarnIO, type FakeEarnIO } from '../live/fakes-earn.ts';

/**
 * End-to-end, offline, EARNING MODE: a LIVE-mode AgentLoop with earning on, over a SYNTHETIC four-pool history
 * (HistoricalPortfolioSource standing in for the live source), full snapshots, the real earning live hooks over a fake
 * LiveIO + portfolio rail (receipts and grades to an in-memory topic, transactions to an in-memory mirror), then
 * `verify`; plus a compact replay run verified by rebuilding the market from the history cache.
 */

const H0 = 1_790_006_400;
const RUN_START = H0 + 2 * DAY;
const TOPIC = '0.0.99';
const BASE: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48 };
const EPARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: BASE };

/** Follows the engine like the stub and always requests adjustments (more conservative). */
class AdjustingProvider implements LlmProvider {
  readonly name = 'stub' as const;
  readonly model = 'stub-adjusting';
  private readonly inner = new StubProvider();
  async complete(req: LlmRequest): Promise<LlmResult> {
    const r = await this.inner.complete(req);
    const j = JSON.parse(r.text) as Record<string, unknown>;
    j.adjustments = { incentiveHaircut: 0.3, rVolMultiplier: 1.2, sVolMultiplier: 1, crowdingMultiplier: 1, excludePools: [] };
    j.adjustmentReason = 'Short incentive history: haircut incentives and widen the SAUCE/HBAR volatility.';
    const text = JSON.stringify(j);
    return { ...r, text, parsed: j };
  }
}

interface Row {
  id: string;
  seq: number;
  action: string;
  triggered: number;
  receipt_seq: number | null;
  rail_json: string | null;
  decision_json: string;
  evaluation_json: string;
  policy_json: string;
  snapshot_json: string;
}

let hist: EarnSynth;
const ios: Record<string, FakeEarnIO> = {};

const failed = (r: VerifyReport) => r.checks.filter((c) => c.status === 'FAIL');
const status = (r: VerifyReport, name: string) => r.checks.find((c) => c.name === name)?.status;
const rowsOf = (runId: string): Row[] =>
  hist.db.prepare(`SELECT id, seq, action, triggered, receipt_seq, rail_json, decision_json, evaluation_json, policy_json, snapshot_json FROM cycles WHERE run_id = ? ORDER BY seq`).all(runId) as Row[];
const liveDeps = (runId: string): VerifyDeps => ({ db: hist.db, mirror: fakeMirror(ios[runId]!, TOPIC), topicId: TOPIC, expectedPayer: '0.0.7' });

async function liveRun(runId: string, provider: LlmProvider, hours: number): Promise<void> {
  const psrc = earnSource(hist, RUN_START);
  const io = fakeEarnIO({
    db: hist.db,
    topicId: TOPIC,
    now: () => psrc.now() + 2,
    oracle: () => ({ priceUsd: psrc.base.priceAtSync(psrc.now()) * 1.001, updatedAt: psrc.now() - 60 }),
  });
  ios[runId] = io;
  const hooks = createEarnLiveHooks({ db: hist.db, runId, policy: DEFAULT_POLICY, dryRun: false }, io);
  const loop = AgentLoop.create({
    db: hist.db,
    source: psrc.base,
    runId,
    mode: 'live',
    params: BASE,
    policy: DEFAULT_POLICY,
    decider: { provider, anonymize: false },
    storeFullSnapshot: true,
    hooks,
    earning: { params: EPARAMS, source: psrc },
  });
  await loop.runWindow(RUN_START, RUN_START + hours * HOUR);
}

beforeAll(async () => {
  hist = earnHistory({ startTs: H0, days: 3.2 });
  await liveRun('live-earn-v', new StubProvider(), 10);
  await liveRun('live-earn-adj', new AdjustingProvider(), 6);
}, 120_000);

describe('verify an EARNING live run (offline, faked mirror)', () => {
  it('published one receipt per cycle and executed at least one decision on the fake portfolio rail', () => {
    const rows = rowsOf('live-earn-v');
    expect(rows.length).toBeGreaterThanOrEqual(10);
    expect(rows.every((r) => r.receipt_seq !== null)).toBe(true);
    const ex = rows.find((r) => r.action === 'EXECUTE' && r.rail_json !== null);
    expect(ex).toBeDefined();
    expect(JSON.parse(ex!.rail_json!).rail.kind).toBe('portfolio');
    expect(ios['live-earn-v']!.pcalls.execute.length).toBeGreaterThan(0);
    expect(describeCycle(hist.db, ex!.id).join('\n')).toMatch(/EARNING MODE[\s\S]*components[\s\S]*pot positions[\s\S]*attribution/);
  });

  it('an executed earning cycle verifies end to end: all PASS', async () => {
    const r = rowsOf('live-earn-v').find((x) => x.action === 'EXECUTE')!;
    const rep = await verifyReceiptSeq(liveDeps('live-earn-v'), r.receipt_seq!);
    expect(failed(rep)).toEqual([]);
    expect(rep.cycleId).toBe(r.id);
    for (const name of ['receipt hash', 'receipt author', 'cycle lookup', 'snapshot hash', 'engine version', 'seed', 'engine scores', 'engine decision', 'evaluation identical', 'candidate set hash', 'adjustments', 'adjusted evaluation', 'receipt scores', 'vetted set', 'policy', 'prompt hash', 'output hash', 'transactions listed']) {
      expect(status(rep, name), name).toBe('PASS');
    }
    const tx = rep.checks.filter((c) => c.name.startsWith('tx '));
    expect(tx.length).toBeGreaterThan(0);
    expect(tx.every((c) => c.status === 'PASS')).toBe(true);
    expect(formatReport(rep)).toMatch(/RESULT: PASS/);
  });

  it('every cycle of both live runs verifies (HOLD, untriggered, adjusted)', async () => {
    for (const runId of ['live-earn-v', 'live-earn-adj']) {
      for (const r of rowsOf(runId)) {
        const rep = await verifyReceiptSeq(liveDeps(runId), r.receipt_seq!);
        expect(failed(rep), `${r.id}: ${JSON.stringify(failed(rep))}`).toEqual([]);
      }
    }
    const adjRows = rowsOf('live-earn-adj').filter((r) => r.triggered === 1);
    expect(adjRows.length).toBeGreaterThan(0);
    const rep = await verifyCycle(liveDeps('live-earn-adj'), adjRows[0]!.id);
    expect(rep.checks.find((c) => c.name === 'adjustments')?.detail).toMatch(/incentiveHaircut/);
    expect(rep.checks.find((c) => c.name === 'adjusted evaluation')?.status).toBe('PASS');
    expect(rep.checks.find((c) => c.name === 'receipt scores')?.detail).toMatch(/adjusted evaluation/);
  });

  it('tampering → FAIL: adjustments in the raw output, the stored adjustments, the adjusted evaluation, the evaluation, the pot', async () => {
    const r = rowsOf('live-earn-adj').find((x) => x.triggered === 1)!;
    const deps = liveDeps('live-earn-adj');
    const orig = { decision: r.decision_json, evaluation: r.evaluation_json, snapshot: r.snapshot_json };
    const setDecision = (d: unknown) => hist.db.prepare('UPDATE cycles SET decision_json = ? WHERE id = ?').run(JSON.stringify(d), r.id);
    const restore = () => hist.db.prepare('UPDATE cycles SET decision_json = ?, evaluation_json = ?, snapshot_json = ? WHERE id = ?').run(orig.decision, orig.evaluation, orig.snapshot, r.id);
    try {
      // 1. the raw model output now asks for a different haircut
      const d1 = JSON.parse(orig.decision);
      d1.rawText = d1.rawText.replace('"incentiveHaircut":0.3', '"incentiveHaircut":0.5');
      expect(d1.rawText).toContain('"incentiveHaircut":0.5');
      setDecision(d1);
      let rep = await verifyCycle(deps, r.id);
      expect(status(rep, 'output hash')).toBe('FAIL');
      expect(status(rep, 'adjustments')).toBe('FAIL');
      expect(rep.pass).toBe(false);

      // 2. only the stored (normalized) adjustments changed
      const d2 = JSON.parse(orig.decision);
      d2.adjustments = { incentiveHaircut: 0.1 };
      setDecision(d2);
      rep = await verifyCycle(deps, r.id);
      expect(status(rep, 'adjustments')).toBe('FAIL');
      expect(status(rep, 'output hash')).toBe('PASS');

      // 3. the stored adjusted evaluation was edited
      const d3 = JSON.parse(orig.decision);
      d3.adjustedEvaluation.scores[0].score += 1;
      setDecision(d3);
      rep = await verifyCycle(deps, r.id);
      expect(status(rep, 'adjusted evaluation')).toBe('FAIL');
      restore();

      // 4. the stored evaluation was edited
      const ev = JSON.parse(orig.evaluation);
      ev.scores[1].score += 0.5;
      hist.db.prepare('UPDATE cycles SET evaluation_json = ? WHERE id = ?').run(JSON.stringify(ev), r.id);
      rep = await verifyCycle(deps, r.id);
      expect(status(rep, 'engine scores')).toBe('FAIL');
      expect(status(rep, 'evaluation identical')).toBe('FAIL');
      restore();

      // 5. the pot in the snapshot was edited
      const snap = JSON.parse(orig.snapshot);
      snap.pot.idle.USDC += 1;
      hist.db.prepare('UPDATE cycles SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(snap), r.id);
      rep = await verifyCycle(deps, r.id);
      expect(status(rep, 'snapshot hash')).toBe('FAIL');
      expect(status(rep, 'engine scores')).toBe('FAIL');
    } finally {
      restore();
    }
    expect((await verifyCycle(deps, r.id)).pass).toBe(true);
  });
});

describe('verify an EARNING replay run (compact snapshots rebuilt from the history cache)', () => {
  it('all PASS with the source options of the run; a rebuild with other options fails the snapshot check', async () => {
    const psrc = earnSource(hist, RUN_START);
    const loop = AgentLoop.create({
      db: hist.db,
      source: psrc.base,
      runId: 'replay-earn-v',
      mode: 'replay-test',
      params: BASE,
      policy: DEFAULT_POLICY,
      decider: { provider: new StubProvider(), anonymize: true },
      earning: { params: EPARAMS, source: psrc },
    });
    await loop.runWindow(RUN_START, RUN_START + 4 * HOUR);
    const rows = rowsOf('replay-earn-v');
    expect(JSON.parse(rows[0]!.snapshot_json)).toHaveProperty('marketHash');
    const opts = { ...EARN_SERIES, staking: new HistoricalStakingApr(undefined) };
    for (const r of rows) {
      const rep = await verifyCycle({ db: hist.db, earnSourceOptions: opts }, r.id);
      expect(failed(rep), r.id).toEqual([]);
      expect(status(rep, 'snapshot hash')).toBe('PASS');
      expect(status(rep, 'policy')).toBe('PASS');
    }
    const bad = await verifyCycle({ db: hist.db, earnSourceOptions: { ...opts, hourlySteps: 24 } }, rows[0]!.id);
    expect(status(bad, 'snapshot hash')).toBe('FAIL');
  });
});
