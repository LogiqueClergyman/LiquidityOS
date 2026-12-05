import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { createApp } from '../../src/api/app.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { decisionAt, sampleDecisionPoints, summarizeDecisions } from '../../src/replay/llm-dev.ts';
import { resultsMarkdown } from '../../src/replay/results-md.ts';
import { agentSeries, readReport, runGrades, runReplay, type ReplayReport } from '../../src/replay/run.ts';
import { compactEvaluations } from '../../scripts/replay.ts';
import { DAY, HOUR, synthHistory, type SynthHistory } from '../core/synthetic.ts';

const H0 = 1_790_006_400;
const START = H0 + 2 * DAY; // 2 days of warm-up history
const END = START + 2 * DAY;
/** Small and eager (buffer 0) so the short run switches and grades quickly. */
const PARAMS: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 48, bufferUsdFloor: 0, bufferNoiseMult: 0, lambda: 0.1 };

let hist: SynthHistory;
let rep: ReplayReport;

beforeAll(async () => {
  hist = synthHistory({
    startTs: H0,
    days: 4.6,
    sigma5m: 0.0015,
    volumeUsd: 12_000,
    shocks: [{ from: START + 20 * HOUR, to: START + 23 * HOUR, drift: -0.002 }],
  });
  rep = await runReplay({
    db: hist.db,
    window: { name: 'synthetic', start: START, end: END },
    mode: 'replay-test',
    params: PARAMS,
    feeCalibration: 0.9,
    provider: new StubProvider(),
    heartbeatSec: 3600,
    label: 'synthetic test',
    runId: 'syn-test',
  });
}, 120_000);

describe('runReplay on a synthetic history', () => {
  it('runs hourly cycles over the window and stores a REPLAY report on the run row', () => {
    expect(rep.kind).toBe('replay-report');
    expect(rep.label).toBe('REPLAY');
    expect(rep.cycles).toBeGreaterThanOrEqual(48);
    expect(rep.feeCalibration).toBe(0.9);
    expect(rep.agentKey).toBe('agent_engine_only');
    const row = hist.db.prepare('SELECT mode, status, window_start, window_end, report_json, params_json FROM runs WHERE id = ?').get('syn-test') as Record<string, unknown>;
    expect(row.mode).toBe('replay-test');
    expect(row.status).toBe('done');
    expect(row.window_start).toBe(START);
    expect(row.window_end).toBe(END);
    expect(readReport(hist.db, 'syn-test')?.runId).toBe('syn-test');
    expect(JSON.parse(String(row.params_json)).storeFullSnapshot).toBe(false);
    // the snapshot of a cycle carries the fee calibration it was decided with
    const snap = JSON.parse((hist.db.prepare('SELECT snapshot_json FROM cycles WHERE run_id = ? LIMIT 1').get('syn-test') as { snapshot_json: string }).snapshot_json);
    expect(snap.marketSummary.feeCalibration).toBe(0.9);
  });

  it('marks the book at the window end and values every strategy on the same timestamps', () => {
    const last = hist.db.prepare('SELECT MAX(ts) AS t FROM book_marks WHERE run_id = ?').get('syn-test') as { t: number };
    expect(last.t).toBe(END);
    expect(Object.keys(rep.strategies).sort()).toEqual(['agent_engine_only', 'hold', 'naive_recenter_w5', 'static_v1_full', 'static_v2_w10', 'static_v2_w5', 'unmanaged_w5']);
    const a = rep.strategies.agent_engine_only;
    const h = rep.strategies.hold;
    // same path, same initial tokens → the same hold value at the end
    expect(a?.finalHoldNavUsd).toBeCloseTo(h?.finalNavUsd as number, 6);
    // the ledger's unmanaged benchmark and the stepped unmanaged baseline agree
    expect(rep.unmanagedConsistencyUsd).toBeLessThan(1e-6);
    expect(a?.excessVsUnmanagedUsd).toBeCloseTo((a?.finalNavUsd as number) - (rep.strategies.unmanaged_w5?.finalNavUsd as number), 6);
    expect(rep.daily.dayStarts).toHaveLength(3); // 16:00 → 00:00, a full day, 00:00 → 16:00
    expect(rep.daily.byStrategy.agent_engine_only?.reduce((x, y) => x + y, 0)).toBeCloseTo(a?.excessVsHoldUsd as number, 6);
  });

  it('grades decisions (including the last horizon from data after the window) and reports calibration', () => {
    expect(rep.graded).toBeGreaterThan(40);
    expect(rep.calibration?.n).toBe(rep.graded);
    const lastCycle = hist.db.prepare('SELECT MAX(ts) AS t FROM cycles WHERE run_id = ?').get('syn-test') as { t: number };
    const graded = hist.db.prepare('SELECT COUNT(*) AS n FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ? AND c.ts = ?').get('syn-test', lastCycle.t) as { n: number };
    expect(graded.n).toBe(1); // horizon 4 h ends inside the synthetic history
    expect(rep.worstDecisions.length).toBeGreaterThan(0);
    expect(rep.worstDecisions[0]?.regretUsd).toBeGreaterThanOrEqual(rep.worstDecisions.at(-1)?.regretUsd as number);
  });

  it('reports forecast quality for every evaluated candidate, chosen or not', () => {
    const cf = rep.candidateForecasts;
    expect(Object.keys(cf).length).toBeGreaterThan(3);
    for (const x of Object.values(cf)) {
      expect(x.n).toBeGreaterThanOrEqual(20);
      expect(x.withinBandShare + x.belowP05Share + x.aboveP95Share).toBeCloseTo(1, 12);
      expect(x.meanErrorUsd).toBeCloseTo(x.meanRealizedUsd - x.meanForecastUsd, 9);
    }
    expect(cf.RESERVE ?? cf.HOLD).toBeTruthy();
    // selection-free fee check on every evaluated V2 range: Σ realized / Σ forecast over all its evaluations
    const w = Object.entries(cf).find(([id]) => /^V2_W[\d.]+_F100$/.test(id))?.[1];
    expect(w?.nFees).toBe(w?.n);
    expect(w?.feesRealizedOverForecast).toBeGreaterThan(0);
    expect(Number.isFinite(w?.feesRealizedOverForecast)).toBe(true);
    expect(cf.RESERVE?.feesRealizedOverForecast ?? null).toBeNull();
    expect(rep.startPrice).toBeGreaterThan(0);
    expect(rep.endPrice).toBeGreaterThan(0);
  });

  it('is served by the API (/api/runs, /api/marks, /api/replay)', async () => {
    const app = createApp(hist.db, { controlToken: null, llmDailyBudgetUsd: null, now: () => END * 1000 });
    const runs = (await (await app.request('/api/runs')).json()) as { runs: Array<{ id: string; mode: string; labels: string[]; hasReport: boolean }> };
    const r = runs.runs.find((x) => x.id === 'syn-test');
    expect(r?.labels).toEqual(['REPLAY']);
    expect(r?.hasReport).toBe(true);
    const marks = (await (await app.request('/api/marks?run=syn-test')).json()) as { points: Array<{ ts: number }> };
    expect(marks.points.at(-1)?.ts).toBe(END);
    const replay = (await (await app.request('/api/replay')).json()) as { runs: Array<{ id: string; report: { strategies?: unknown } | null }> };
    expect(replay.runs.find((x) => x.id === 'syn-test')?.report?.strategies).toBeTruthy();
  });

  it('prompt-dev helpers rebuild a stored decision context and run decide() (stub)', async () => {
    const pts = sampleDecisionPoints(hist.db, 'syn-test', 6, 'seed');
    expect(pts).toHaveLength(6);
    expect(pts).toEqual(sampleDecisionPoints(hist.db, 'syn-test', 6, 'seed')); // deterministic
    const recs = [];
    for (const p of pts) recs.push(await decisionAt(hist.db, p, { provider: new StubProvider(), feeCalibration: 0.9 }));
    const s = summarizeDecisions('stub-engine', recs);
    expect(s.n).toBe(6);
    expect(s.validationFailures).toBe(0);
    expect(s.agreementShare).toBe(1); // the stub follows the engine
    expect(s.costUsd).toBe(0);
  });

  it('compacting a finished run keeps its series, grades and API views working', async () => {
    const before = agentSeries(hist.db, 'syn-test', START, END);
    const g0 = runGrades(hist.db, 'syn-test');
    compactEvaluations(hist.db, 'syn-test');
    const ev = JSON.parse((hist.db.prepare('SELECT evaluation_json FROM cycles WHERE run_id = ? ORDER BY seq LIMIT 1').get('syn-test') as { evaluation_json: string }).evaluation_json);
    expect(ev.compacted).toBe(1);
    expect(ev.scores.length).toBeGreaterThan(5);
    expect(ev.scores.every((s: Record<string, unknown>) => s.quantiles === undefined && s.targetState === undefined && typeof s.score !== 'undefined')).toBe(true);
    const after = agentSeries(hist.db, 'syn-test', START, END);
    expect(after.points.at(-1)?.turnoverUsd).toBeCloseTo(before.points.at(-1)?.turnoverUsd as number, 9);
    expect(runGrades(hist.db, 'syn-test').fees.length).toBe(g0.fees.length);
    const app = createApp(hist.db, { controlToken: null, llmDailyBudgetUsd: null, now: () => END * 1000 });
    const res = await app.request(`/api/cycles/${encodeURIComponent('syn-test:2')}`);
    expect(res.status).toBe(200);
  });

  it('renders REPLAY_RESULTS markdown without calling anything profit', () => {
    const md = resultsMarkdown({ db: hist.db, tune: null, frozen: null, engineOnly: rep, llm: null });
    expect(md).toMatch(/REPLAY/);
    expect(md).toMatch(/Unmanaged ±5%/);
    expect(md).not.toMatch(/profitable/i);
    expect(md.match(/profit/gi)?.length ?? 0).toBe(1); // only "not profit" in the disclaimer
    expect(md).toMatch(/not profit/);
  });
});
