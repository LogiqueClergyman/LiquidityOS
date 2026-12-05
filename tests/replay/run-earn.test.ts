/**
 * Earning replay runner (src/replay/run-earn.ts) on a synthetic four-pool history: report shape, agent ↔ baseline
 * comparability (identical D1 start, identical V2 seeding, identical ledger), data discipline, compaction and the
 * exact rebuild of a stored cycle; plus the earning tuning grid.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { EarnParams } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { initPortfolioLedger, parsePortfolioLedgerState } from '../../src/earn/ledger.ts';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { EARN_BASELINE_NAMES, seedV2State } from '../../src/replay/baselines-earn.ts';
import { rebuildEarnCycle, runCallCount } from '../../src/replay/llm-dev-earn.ts';
import { resultsMarkdownV2 } from '../../src/replay/results-earn-md.ts';
import { assertEarnDataDiscipline, compactEarnEvaluations, earnAgentSeries, readEarnReport, runEarnReplay, type EarnReplayReport } from '../../src/replay/run-earn.ts';
import { EARN_TUNE_CALL_POLICY, earnComboParams, earnComboRunId, earnTuneGrid, rankEarnResults, selectBestEarn, type EarnTuneComboResult } from '../../src/replay/tune-earn.ts';
import { DEV_MIN_DATA_TS, HOLDOUT, HoldoutError, TUNE, VALIDATE } from '../../src/replay/windows.ts';
import { DAY, EARN_SERIES, HOUR, earnHistory, earnSource, type EarnSynth } from '../core/synthetic-earn.ts';

const H0 = 1_790_006_400;
const START = H0 + 2 * DAY;
const END = START + 30 * HOUR;
const SRC = { ...EARN_SERIES, staking: new HistoricalStakingApr(undefined) };
const BASE = { ...DEFAULT_PARAMS, paths: 120, horizonSteps: 48 };
const PARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: BASE };
/** The engine never beats HOLD by this buffer: the agent keeps the D1 pot. */
const HOLD_PARAMS: EarnParams = { ...PARAMS, base: { ...BASE, bufferUsdFloor: 1e9 } };

let hist: EarnSynth;
let holdRep: EarnReplayReport;
let rep: EarnReplayReport;

const window = { name: 'synthetic', start: START, end: END };

beforeAll(async () => {
  hist = earnHistory({ startTs: H0, days: 3.6 });
  holdRep = await runEarnReplay({
    db: hist.db,
    window,
    mode: 'replay-tune',
    params: HOLD_PARAMS,
    provider: new StubProvider(),
    callPolicy: EARN_TUNE_CALL_POLICY,
    runId: 'earn-hold',
    minDataTs: H0,
    sourceOptions: SRC,
    baselineSourceOptions: SRC,
  });
  rep = await runEarnReplay({
    db: hist.db,
    window,
    mode: 'replay-test',
    params: PARAMS,
    provider: new StubProvider(),
    runId: 'earn-main',
    minDataTs: H0,
    sourceOptions: SRC,
    baselineSourceOptions: SRC,
    extra: { marker: 1 },
  });
}, 240_000);

describe('runEarnReplay: report', () => {
  it('stores an earning replay report with the agent and every earning baseline', () => {
    const r = readEarnReport(hist.db, 'earn-main');
    expect(r?.kind).toBe('earn-replay-report');
    expect(r?.label).toBe('REPLAY');
    expect(r?.agentKey).toBe('earn_agent_engine_only');
    expect(Object.keys(rep.strategies).sort()).toEqual(['earn_agent_engine_only', ...EARN_BASELINE_NAMES].sort());
    expect(rep.marker).toBe(1);
    expect(rep.minDataTs).toBe(H0);
    expect(rep.cycles).toBeGreaterThanOrEqual(30);
    expect(rep.graded).toBeGreaterThan(0);
    expect(rep.callPolicy.driftTolerance).toBe(0.05);
    const run = hist.db.prepare('SELECT status, window_start, window_end, params_json FROM runs WHERE id = ?').get('earn-main') as { status: string; window_start: number; window_end: number; params_json: string };
    expect(run).toMatchObject({ status: 'done', window_start: START, window_end: END });
    expect(JSON.parse(run.params_json).earning.enabled).toBe(true);
  });

  it('agent and baselines share the benchmarks: hold and unmanaged agree to the cent', () => {
    expect(rep.holdConsistencyUsd).toBeLessThan(1e-6);
    expect(rep.unmanagedConsistencyUsd).toBeLessThan(1e-6);
    const a = rep.strategies[rep.agentKey]!;
    expect(a.finalHoldNavUsd).toBeCloseTo(rep.strategies.hold!.finalNavUsd, 6);
  });

  it('attribution identity: Δnav = Δhold + fees + incentives + staking − costs + price effect; per-pool split sums up', () => {
    const at = rep.strategies[rep.agentKey]!.attribution;
    expect(at.navChangeUsd).toBeCloseTo(at.holdChangeUsd + at.feesUsd + at.incentivesUsd + at.stakingUsd - at.costsUsd + at.priceEffectUsd, 6);
    const pools = Object.values(at.feesByPoolUsd).reduce((x: number, v) => x + (v ?? 0), 0);
    expect(pools).toBeCloseTo(at.feesUsd, 6);
  });

  it('call-policy counts and the switch log', () => {
    expect(rep.triggered).toBe(rep.stubDecisionSteps);
    expect(rep.triggered + rep.untriggered).toBe(rep.cycles);
    expect(Object.values(rep.triggerReasons).reduce((a, b) => a + (b ?? 0), 0)).toBeGreaterThanOrEqual(rep.triggered);
    expect(rep.switchLog.length).toBe(rep.executed);
    expect(runCallCount(hist.db, 'earn-main')?.calls).toBe(rep.triggered);
    // every evaluated cycle records the hysteresis drift flag (the onset reference of the next cycle)
    const flags = hist.db.prepare(`SELECT json_extract(decision_json, '$.trigger.mandateDrift') AS d FROM cycles WHERE run_id = 'earn-main'`).all() as Array<{ d: number | null }>;
    expect(flags.every((f) => f.d === 0 || f.d === 1)).toBe(true);
  });
});

describe('agent ↔ baseline comparability (fix d: identical V2 seeding)', () => {
  it('the first mark seeds the V2 pool states exactly as the baselines do', () => {
    const m = hist.db.prepare('SELECT state_json FROM book_marks WHERE run_id = ? ORDER BY ts LIMIT 1').get('earn-hold') as { state_json: string };
    const led = parsePortfolioLedgerState(JSON.parse(m.state_json));
    const src = earnSource(hist, START, { minDataTs: H0 });
    const p = src.pricesAtSync(START);
    const seeded = seedV2State(initPortfolioLedger(p.S, p.R, START), src, START);
    expect(led.v2State?.['v2:9']).toEqual(seeded.v2State?.['v2:9']);
    expect(led.v2State?.['v2:2']).toEqual(seeded.v2State?.['v2:2']);
    expect(seeded.v2State?.['v2:9']).toBeDefined();
  });

  it('an agent that never switches IS the untouched pot: same NAV, fees, LARI and staking at every mark', () => {
    const a = holdRep.strategies[holdRep.agentKey]!;
    const u = holdRep.strategies.pot_untouched!;
    expect(holdRep.executed).toBe(0);
    expect(a.finalNavUsd).toBeCloseTo(u.finalNavUsd, 7);
    expect(a.attribution.incentivesUsd).toBeCloseTo(u.attribution.incentivesUsd, 7);
    expect(a.attribution.incentivesUsd).toBeGreaterThan(0);
    expect(a.attribution.feesUsd).toBeCloseTo(u.attribution.feesUsd, 7);
    expect(a.attribution.stakingUsd).toBeCloseTo(u.attribution.stakingUsd, 9);
    const da = holdRep.daily.byStrategy[holdRep.agentKey]!;
    const du = holdRep.daily.byStrategy.pot_untouched!;
    expect(da.length).toBe(du.length);
    da.forEach((x, i) => expect(x).toBeCloseTo(du[i] as number, 7));
  });
});

describe('compaction and the exact rebuild of a stored cycle', () => {
  it('rebuildEarnCycle re-runs a stored evaluation byte-identically (market from history, stored seed)', () => {
    const c = hist.db.prepare(`SELECT id FROM cycles WHERE run_id = 'earn-main' ORDER BY seq LIMIT 1 OFFSET 3`).get() as { id: string };
    const r = rebuildEarnCycle(hist.db, c.id, { ...SRC, minDataTs: H0 });
    expect(r.identicalToStored).toBe(true);
    expect(() => rebuildEarnCycle(hist.db, c.id, { ...SRC, minDataTs: H0 + 12 * HOUR })).toThrow(/marketHash/);
  });

  it('compacts graded non-EXECUTE cycles only; the agent series is unchanged', () => {
    const before = earnAgentSeries(hist.db, 'earn-main', START, END);
    const n = compactEarnEvaluations(hist.db, 'earn-main', { keepTop: 3, batch: 7 });
    expect(n).toBeGreaterThan(0);
    const rows = hist.db.prepare(`SELECT action, evaluation_json FROM cycles WHERE run_id = 'earn-main'`).all() as Array<{ action: string; evaluation_json: string }>;
    for (const r of rows) {
      const ev = JSON.parse(r.evaluation_json) as { compacted?: string; scores: unknown[]; holdId: string };
      if (r.action === 'EXECUTE') expect(ev.compacted).toBeUndefined();
      if (ev.compacted) {
        expect(ev.scores.length).toBeLessThanOrEqual(5);
        expect(ev.holdId).toBeDefined();
      }
    }
    expect(earnAgentSeries(hist.db, 'earn-main', START, END)).toEqual(before);
    expect(compactEarnEvaluations(hist.db, 'earn-main')).toBe(0); // idempotent
  });
});

describe('REPLAY_RESULTS.md v2', () => {
  it('renders the base and earning sections from the stored reports (REPLAY wording, never "profit")', () => {
    const m = rep.strategies[rep.agentKey]!;
    const row = { rank: 1, runId: 'earn-main', index: 5, lambda: 0.1, incentiveHaircut: 0.25, bufferUsdFloor: 0.5, objectiveUsdPerDay: 0.1, meanDailyUsd: 0.2, cvar5DailyUsd: -1, excessVsHoldUsd: m.excessVsHoldUsd, excessVsUnmanagedUsd: 1, excessVsFarmerUsd: 2, feesUsd: 1, incentivesUsd: 2, stakingUsd: 0.1, costsUsd: 1, priceEffectUsd: -1, switches: 3, deployValueShare: 0.4, p2HeldShare: 0.5, maxDrawdownUsd: 10, mandateCompliantShare: 1, cycles: 30, runtimeSec: 1 };
    const md = resultsMarkdownV2({
      db: hist.db,
      base: { db: hist.db, tune: null, frozen: null, engineOnly: null, llm: null },
      earnTune: {
        createdAt: 'x',
        window: { start: TUNE.start, end: TUNE.end, days: 53 },
        objective: 'obj',
        grid: { lambdas: [0, 0.1], incentiveHaircuts: [0, 0.25], bufferUsdFloors: [0.5], p2Widths: [0.01], shDeployFractions: [0.25], includeV156: true, combos: 4 },
        paths: 2000,
        jobs: 8,
        runtimeSec: 600,
        baselines: { hold: rep.strategies.hold!, farmer_p2_w1: rep.strategies.farmer_p2_w1! },
        results: [row, { ...row, rank: 2, index: 1, objectiveUsdPerDay: -0.5 }],
        bestRunId: 'earn-main',
        validate: { runtimeSec: 1, rows: [{ tuneRank: 1, runId: 'earn-main', index: 5, label: '#5', objectiveUsdPerDay: 0.1, excessVsHoldUsd: 1, excessVsUnmanagedUsd: 2, excessVsFarmerUsd: 3, feesUsd: 1, incentivesUsd: 1, stakingUsd: 0, costsUsd: 1, switches: 1, deployValueShare: 0.3, maxDrawdownUsd: 5, triggered: 4, cycles: 30 }], baselines: { hold: rep.strategies.hold! } },
      },
      frozenEarn: { frozenAt: 'now', tuneRunId: 'earn-main', params: { ...PARAMS, base: { ...PARAMS.base } }, callPolicy: { heartbeatSec: 21600, driftTolerance: 0.05 } },
      runs: { holdoutEarn: 'earn-main' },
    });
    for (const h of ['## Windows', '## Part A — base agent', '## Part B — earning mode', '### Tuning grid', '### Frozen earning parameters and why', '### VALIDATE check', '### HOLDOUT result', '### Attribution', '### Incentive dependence', '### Mandate compliance', '### Calibration', '### Losing cases', '### What is pending: the LLM runs']) expect(md).toContain(h);
    expect(md).toContain('REPLAY');
    expect(md).toMatch(/calls ≈ \$/);
    for (const x of md.matchAll(/profit/gi)) expect(md.slice(Math.max(0, (x.index ?? 0) - 6), x.index)).toMatch(/not\W*$/i);
    expect(md).toContain('Naive farmer');
  });
});

describe('data discipline', () => {
  it('development windows need a data floor at or after the HOLDOUT end; the HOLDOUT needs allowHoldout', () => {
    expect(() => assertEarnDataDiscipline(TUNE, undefined, false)).toThrow(HoldoutError); // 30-day lookback reaches August
    expect(() => assertEarnDataDiscipline(TUNE, DEV_MIN_DATA_TS, false)).not.toThrow();
    expect(() => assertEarnDataDiscipline(VALIDATE, DEV_MIN_DATA_TS, false)).not.toThrow();
    expect(() => assertEarnDataDiscipline(HOLDOUT, undefined, false)).toThrow(HoldoutError);
    expect(() => assertEarnDataDiscipline(HOLDOUT, undefined, true)).not.toThrow();
  });
});

describe('earning tuning grid', () => {
  it('24 combos: λ × haircut × buffer floor; everything else at the defaults', () => {
    const g = earnTuneGrid();
    expect(g).toHaveLength(24);
    expect(new Set(g.map((c) => `${c.lambda}|${c.incentiveHaircut}|${c.bufferUsdFloor}`)).size).toBe(24);
    const p = earnComboParams({ lambda: 0.25, incentiveHaircut: 0.5, bufferUsdFloor: 2 }, 2000);
    expect(p.base).toMatchObject({ lambda: 0.25, bufferUsdFloor: 2, paths: 2000, horizonSteps: 288, widths: DEFAULT_PARAMS.widths });
    expect(p).toMatchObject({ incentiveHaircut: 0.5, p2Widths: [0.01, 0.02, 0.05], shDeployFractions: [0.25, 0.5], includeV156: true, stakeIdleHbar: true });
    expect(earnComboRunId('main', 7)).toBe('earn-tune-main-c07');
  });

  it('selection: objective, then mean daily excess, then turnover, then index', () => {
    const mk = (index: number, obj: number, mean: number, turnover: number): EarnTuneComboResult =>
      ({ combo: { index, lambda: 0, incentiveHaircut: 0, bufferUsdFloor: 0.5 }, runId: `r${index}`, objectiveUsdPerDay: obj, metrics: { dailyExcessMeanUsd: mean, turnoverUsd: turnover }, excessVsFarmerUsd: null, deployValueShare: 0, cycles: 1, executed: 0, triggered: 0, runtimeSec: 1 }) as unknown as EarnTuneComboResult;
    const rs = [mk(0, 1, 1, 5), mk(1, 2, 0, 5), mk(2, 2, 0.5, 9), mk(3, 2, 0.5, 1), mk(4, Number.NaN, 9, 0)];
    expect(selectBestEarn(rs).combo.index).toBe(3);
    expect(rankEarnResults(rs).map((r) => r.combo.index)).toEqual([3, 2, 1, 0, 4]);
  });
});
