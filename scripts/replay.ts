/**
 * 90-day walk-forward REPLAY (PRD §3 "Replay scope", §5, D7, D8). Results are REPLAY (simulated on
 * historical mainnet data with the live agent loop), never "profit".
 *
 *   npx tsx scripts/replay.ts tune [--paths 2000] [--jobs 8] [--tag main]
 *       Engine-only grid search on TUNE (days 8–60), one child process per combo; fee-calibration scalar
 *       from TUNE; writes data/replay/tune.json and config/frozen-params.json.
 *   npx tsx scripts/replay.ts test [--paths 2000]
 *       Engine-only run on TEST (day 61 → end) with the frozen params (+ baselines). Writes REPLAY_RESULTS.md.
 *   npx tsx scripts/replay.ts test --llm [--yes] [--cap 20] [--replace]
 *       The full agent (configured provider) on TEST. Refuses the stub / a missing key; prints the call
 *       count and cost estimate and needs --yes.
 *   npx tsx scripts/replay.ts baselines [--window test|tune]
 *       Static baselines as their own runs (mode replay-baseline) for the dashboard.
 *   npx tsx scripts/replay.ts prompt-dev --n 150 [--yes]
 *       Sampled TUNE decision points through decide() with the configured provider (guarded).
 *   npx tsx scripts/replay.ts ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5 [--yes]
 *       D8 model A/B on the same points (guarded).
 *   npx tsx scripts/replay.ts report <runId>
 *       Print a run's report and regenerate REPLAY_RESULTS.md.
 *   npx tsx scripts/replay.ts earn <tune|validate|freeze|baselines|prompt-dev|ab> …
 *   npx tsx scripts/replay.ts holdout <base|earn> --holdout [--llm --yes] [--force-rerun]
 *       EARNING MODE and the HOLDOUT (research/12): see scripts/replay-earn.ts.
 *
 * Data floors (research/12 §10): base TUNE / TEST runs read nothing before 2026-09-05 (minDataTs), so the June
 * backfill of the cache (the HOLDOUT) never reaches a development run; TEST ends at 2026-12-04 21:00 UTC.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LlmBudget } from '../src/agent/budget.ts';
import type { DecisionRecord } from '../src/agent/decide.ts';
import { createFallbackProvider, createProvider, type ProviderEnv } from '../src/agent/llm/factory.ts';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { env as loadEnv, ROOT } from '../src/config/env.ts';
import { HistoricalDataSource } from '../src/data/source.ts';
import type { EngineParams } from '../src/engine/contract.ts';
import { ENGINE_VERSION } from '../src/engine/evaluate.ts';
import { openDb, type DB } from '../src/store/db.ts';
import { computeBaselines } from '../src/replay/baselines.ts';
import { confirmGuard, decisionAt, estimateCost, formatEstimate, llmProviderGuard, sampleDecisionPoints, summarizeDecisions, type DecisionPoint } from '../src/replay/llm-dev.ts';
import { feeRatio, finiteOrNull } from '../src/replay/metrics.ts';
import { formatStrategyTable } from '../src/replay/results-md.ts';
import { deleteRun, readReport, runGrades, runReplay, v1PoolLrawLookup, type ReplayReport } from '../src/replay/run.ts';
import {
  comboLabel,
  comboParams,
  comboRunId,
  decideFeeCalibration,
  feeCalibrationScan,
  rankResults,
  tuneGrid,
  type FeeCalibrationDecision,
  type FeeCalibrationScan,
  type TuneComboResult,
} from '../src/replay/tune.ts';
import { DEV_MIN_DATA_TS, iso, replayWindows, windowByName, windowDays, type ReplayWindow } from '../src/replay/windows.ts';
import { EARN_HELP, FROZEN_EARN_JSON, readEarnTuneJson, runEarnCli } from './replay-earn.ts';
import { formatEarnStrategyTable, writeResultsMdV2, type FrozenEarnLike } from '../src/replay/results-earn-md.ts';
import { readEarnReport } from '../src/replay/run-earn.ts';

export const TUNE_JSON = resolve(ROOT, 'data', 'replay', 'tune.json');
export const FROZEN_JSON = resolve(ROOT, 'config', 'frozen-params.json');
export const RESULTS_MD = resolve(ROOT, 'REPLAY_RESULTS.md');
export const TEST_ENGINE_RUN = 'test-engine-only';
export const TEST_LLM_RUN = 'test-agent-llm';

export interface FrozenParams {
  version: 1;
  label: 'REPLAY';
  engineVersion: string;
  frozenAt: string;
  tuneWindow: { start: number; end: number; startIso: string; endIso: string; days: number };
  params: EngineParams;
  feeCalibration: number;
  feeCalibrationDecision: FeeCalibrationDecision;
  combo: { index: number; lambda: number; bufferUsdFloor: number; widths: number[] };
  objectiveUsdPerDay: number;
  objective: string;
  tuneRunId: string;
  tuneTag: string;
  tunePaths: number;
  note: string;
}

export interface TuneJson {
  label: 'REPLAY';
  createdAt: string;
  engineVersion: string;
  window: { start: number; end: number; startIso: string; endIso: string; days: number };
  objective: string;
  grid: { lambdas: number[]; buffers: number[]; widthSets: number[][]; combos: number };
  paths: number;
  jobs: number;
  runtimeSec: number;
  feeCalibration: { scan: FeeCalibrationScan; decision: FeeCalibrationDecision; gradeCrossCheck: number | null; gradeCrossCheckAll?: { ratio: number; n: number; forecastUsd: number; realizedUsd: number } };
  results: Array<{ rank: number; runId: string; index: number; lambda: number; bufferUsdFloor: number; widths: number[]; objectiveUsdPerDay: number; meanDailyUsd: number; cvar5DailyUsd: number; excessVsHoldUsd: number; excessVsUnmanagedUsd: number | null; feesUsd: number; costsUsd: number; switches: number; timeInRangeShare: number; maxDrawdownUsd: number; runtimeSec: number; feesRealizedOverForecast: number | null }>;
  bestRunId: string;
}

export interface CliDeps {
  /** Provider settings (default: the validated .env). */
  env?: () => ProviderEnv & { LLM_DAILY_BUDGET_USD?: number };
  db?: () => DB;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

const OBJECTIVE = 'mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)), USD/day; daily excess = Δ(NAV − hold) per UTC day';

// ---------------------------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------------------------

/** Flags that never take a value. */
const BOOL_FLAGS = new Set(['yes', 'llm', 'replace', 'collect', 'holdout', 'force-rerun', 'keep-full']);

export function parseArgs(argv: readonly string[]): { cmd: string; pos: string[]; flags: Map<string, string | true> } {
  const [cmd = 'help', ...rest] = argv;
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nxt = rest[i + 1];
      if (!BOOL_FLAGS.has(k) && nxt !== undefined && !nxt.startsWith('--')) {
        flags.set(k, nxt);
        i++;
      } else flags.set(k, true);
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

const numFlag = (flags: Map<string, string | true>, k: string, def: number): number => {
  const v = flags.get(k);
  const n = typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : def;
};
const strFlag = (flags: Map<string, string | true>, k: string, def: string): string => {
  const v = flags.get(k);
  return typeof v === 'string' ? v : def;
};

function openReplayDb(): DB {
  const db = openDb();
  db.pragma('busy_timeout = 60000');
  return db;
}

export function readFrozen(): FrozenParams {
  if (!existsSync(FROZEN_JSON)) throw new Error(`no frozen params (${FROZEN_JSON}): run \`npx tsx scripts/replay.ts tune\` first`);
  return JSON.parse(readFileSync(FROZEN_JSON, 'utf8')) as FrozenParams;
}

function readTuneJson(): TuneJson | null {
  return existsSync(TUNE_JSON) ? (JSON.parse(readFileSync(TUNE_JSON, 'utf8')) as TuneJson) : null;
}

function writeJson(file: string, x: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(finiteOrNull(x), null, 2) + '\n');
}

function winInfo(w: ReplayWindow) {
  return { start: w.start, end: w.end, startIso: iso(w.start), endIso: iso(w.end), days: windowDays(w) };
}

function regenerateResults(db: DB, out: (s: string) => void): void {
  const sens = (db.prepare(`SELECT id FROM runs WHERE id LIKE 'test-sensitivity-c%' ORDER BY id`).all() as Array<{ id: string }>).map((r) => readReport(db, r.id)).filter((r): r is ReplayReport => r !== null);
  const md = writeResultsMdV2({
    db,
    file: RESULTS_MD,
    base: {
      db,
      tune: readTuneJson(),
      frozen: existsSync(FROZEN_JSON) ? readFrozen() : null,
      engineOnly: readReport(db, TEST_ENGINE_RUN),
      llm: readReport(db, TEST_LLM_RUN),
      sensitivity: sens,
    },
    earnTune: readEarnTuneJson(),
    frozenEarn: existsSync(FROZEN_EARN_JSON) ? (JSON.parse(readFileSync(FROZEN_EARN_JSON, 'utf8')) as FrozenEarnLike) : null,
  });
  out(`wrote ${RESULTS_MD} (${md.length} chars)`);
}

// ---------------------------------------------------------------------------------------------
// tune
// ---------------------------------------------------------------------------------------------

function runWorker(args: string[], prefix: string, out: (s: string) => void): Promise<number> {
  return new Promise((res) => {
    const script = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const relay = (buf: Buffer) => {
      for (const line of buf.toString().split('\n')) if (line.trim()) out(`${prefix} ${line}`);
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('close', (code) => res(code ?? 1));
  });
}

async function cmdTune(flags: Map<string, string | true>, out: (s: string) => void): Promise<number> {
  const started = performance.now();
  const db = openReplayDb();
  const w = replayWindows(db);
  const paths = numFlag(flags, 'paths', 2000);
  const jobs = Math.max(1, Math.min(numFlag(flags, 'jobs', availableParallelism()), 16));
  const tag = strFlag(flags, 'tag', 'main');
  out(`REPLAY tune: window ${iso(w.tune.start)} → ${iso(w.tune.end)} (${windowDays(w.tune)} d, days 8–60), engine only, paths ${paths}, ${jobs} parallel workers`);

  const scan = feeCalibrationScan(db, w.tune);
  const decision = decideFeeCalibration(scan);
  out(`fee calibration on TUNE: modeled $${scan.modeledUsd.toFixed(2)} vs per-swap realized $${scan.realizedUsd.toFixed(2)} (±5% $2,000 centred range held ${(scan.horizonSec ?? 86_400) / 3600} h at each of ${scan.hours} hours) → ${decision.reason}`);
  out(`  volume check: swap input volume / candle volume = ${scan.volumeRatio.toFixed(4)}`);
  const feeCal = decision.value;

  const grid = tuneGrid();
  const onlyArg = strFlag(flags, 'only', '');
  const todo = onlyArg ? grid.filter((c) => onlyArg.split(',').map(Number).includes(c.index)) : grid;
  let next = 0;
  let failed = 0;
  const workers = flags.has('collect') ? [] : Array.from({ length: Math.min(jobs, todo.length) }, async () => {
    while (next < todo.length) {
      const c = todo[next++];
      if (!c) break;
      const code = await runWorker(['tune-worker', '--combo', String(c.index), '--tag', tag, '--paths', String(paths), '--fee-cal', String(feeCal)], `[c${String(c.index).padStart(2, '0')}]`, out);
      if (code !== 0) failed++;
    }
  });
  if (!flags.has('collect')) await Promise.all(workers);
  else out('--collect: not running workers, collecting the stored combo runs');
  if (failed) out(`${failed} combo worker(s) failed`);

  const results: TuneComboResult[] = [];
  for (const c of grid) {
    const r = readReport(db, comboRunId(tag, c.index));
    if (!r) continue;
    const m = r.strategies[r.agentKey];
    if (!m) continue;
    results.push({ combo: c, runId: r.runId, objectiveUsdPerDay: r.objectiveUsdPerDay ?? Number.NaN, metrics: m, cycles: r.cycles, executed: r.executed, runtimeSec: r.runtimeSec, feesRealizedOverForecast: r.calibration?.feesRealizedOverForecast ?? null });
  }
  if (results.length === 0) {
    out('no tune results');
    return 1;
  }
  const ranked = rankResults(results);
  const best = ranked[0] as TuneComboResult;
  // Grade-based fee cross-check, pooled over every combo's graded decisions (forecast with the scalar applied).
  const pooled = feeRatio(results.flatMap((r) => runGrades(db, r.runId).fees));
  out(`grade cross-check (all combos, ${pooled.n} decisions with a fee forecast): realized/forecast fees of the chosen candidate = ${pooled.ratio.toFixed(3)}`);
  // Keep full evaluation JSON for the top 5 runs only (the others: compact scores, no target states).
  ranked.slice(5).forEach((r) => compactEvaluations(db, r.runId));

  const frozenParams = comboParams(best.combo, undefined, 2000);
  const tuneJson: TuneJson = {
    label: 'REPLAY',
    createdAt: new Date().toISOString(),
    engineVersion: ENGINE_VERSION,
    window: winInfo(w.tune),
    objective: OBJECTIVE,
    grid: { lambdas: [0, 0.1, 0.25, 0.5], buffers: [0.5, 2, 5], widthSets: [[0.02, 0.05, 0.1, 0.2], [0.05, 0.1, 0.2, 0.3]], combos: grid.length },
    paths,
    jobs,
    // --collect only re-aggregates: keep the grid's own wall time from the previous tune.json.
    runtimeSec: flags.has('collect') ? (readTuneJson()?.runtimeSec ?? (performance.now() - started) / 1000) : (performance.now() - started) / 1000,
    feeCalibration: { scan, decision, gradeCrossCheck: best.feesRealizedOverForecast, gradeCrossCheckAll: { ratio: pooled.ratio, n: pooled.n, forecastUsd: pooled.forecastUsd, realizedUsd: pooled.realizedUsd } },
    results: ranked.map((r, i) => ({
      rank: i + 1,
      runId: r.runId,
      index: r.combo.index,
      lambda: r.combo.lambda,
      bufferUsdFloor: r.combo.bufferUsdFloor,
      widths: r.combo.widths,
      objectiveUsdPerDay: r.objectiveUsdPerDay,
      meanDailyUsd: r.metrics.dailyExcessMeanUsd,
      cvar5DailyUsd: r.metrics.dailyExcessCvar5Usd,
      excessVsHoldUsd: r.metrics.excessVsHoldUsd,
      excessVsUnmanagedUsd: r.metrics.excessVsUnmanagedUsd,
      feesUsd: r.metrics.feesUsd,
      costsUsd: r.metrics.costsUsd,
      switches: r.metrics.switches,
      timeInRangeShare: r.metrics.timeInRangeShare,
      maxDrawdownUsd: r.metrics.maxDrawdownUsd,
      runtimeSec: r.runtimeSec,
      feesRealizedOverForecast: r.feesRealizedOverForecast,
    })),
    bestRunId: best.runId,
  };
  writeJson(TUNE_JSON, tuneJson);
  const frozen: FrozenParams = {
    version: 1,
    label: 'REPLAY',
    engineVersion: ENGINE_VERSION,
    frozenAt: new Date().toISOString(),
    tuneWindow: winInfo(w.tune),
    params: frozenParams,
    feeCalibration: feeCal,
    feeCalibrationDecision: decision,
    combo: { index: best.combo.index, lambda: best.combo.lambda, bufferUsdFloor: best.combo.bufferUsdFloor, widths: best.combo.widths },
    objectiveUsdPerDay: best.objectiveUsdPerDay,
    objective: OBJECTIVE,
    tuneRunId: best.runId,
    tuneTag: tag,
    tunePaths: paths,
    note: 'Chosen on TUNE only (engine only, stub decision step). TEST uses these params unchanged with paths = 2000.',
  };
  writeJson(FROZEN_JSON, frozen);

  out('\nrank  combo                               objective  mean/day  CVaR5/day  vs hold   vs unmanaged  fees    costs  switches  in range');
  for (const [i, r] of ranked.slice(0, 10).entries()) {
    const m = r.metrics;
    out(
      `${String(i + 1).padStart(4)}  ${comboLabel(r.combo).padEnd(34)} ${r.objectiveUsdPerDay.toFixed(3).padStart(9)}  ${m.dailyExcessMeanUsd.toFixed(3).padStart(8)}  ${m.dailyExcessCvar5Usd.toFixed(2).padStart(9)}  ${m.excessVsHoldUsd.toFixed(2).padStart(7)}  ${(m.excessVsUnmanagedUsd ?? Number.NaN).toFixed(2).padStart(12)}  ${m.feesUsd.toFixed(2).padStart(6)}  ${m.costsUsd.toFixed(2).padStart(5)}  ${String(m.switches).padStart(8)}  ${(m.timeInRangeShare * 100).toFixed(0).padStart(7)}%`,
    );
  }
  out(`\nfrozen: ${comboLabel(best.combo)} feeCalibration=${feeCal} → ${FROZEN_JSON}; grid → ${TUNE_JSON}; ${((performance.now() - started) / 1000).toFixed(0)} s`);
  return failed ? 1 : 0;
}

/** Strip per-candidate quantiles, cost items, notes and target states from a finished run's cycles. */
export function compactEvaluations(db: DB, runId: string): void {
  db.prepare(
    `UPDATE cycles SET evaluation_json = json_set(evaluation_json, '$.scores', json((
        SELECT json_group_array(json_remove(value, '$.quantiles', '$.costItems', '$.notes', '$.targetState'))
        FROM json_each(cycles.evaluation_json, '$.scores'))),
       '$.compacted', 1)
     WHERE run_id = ? AND json_valid(evaluation_json) AND json_extract(evaluation_json, '$.scores') IS NOT NULL`,
  ).run(runId);
}

async function cmdTuneWorker(flags: Map<string, string | true>, out: (s: string) => void): Promise<number> {
  const idx = numFlag(flags, 'combo', -1);
  const combo = tuneGrid().find((c) => c.index === idx);
  if (!combo) throw new Error(`tune-worker: unknown combo ${idx}`);
  const tag = strFlag(flags, 'tag', 'main');
  const paths = numFlag(flags, 'paths', 2000);
  const feeCal = numFlag(flags, 'fee-cal', 1);
  const db = openReplayDb();
  const w = replayWindows(db);
  const rep = await runReplay({
    db,
    window: w.tune,
    mode: 'replay-tune',
    params: comboParams(combo, undefined, paths),
    feeCalibration: feeCal,
    provider: new StubProvider(),
    anonymize: true,
    heartbeatSec: 0,
    label: `tune ${tag} ${comboLabel(combo)}`,
    runId: comboRunId(tag, combo.index),
    replace: true,
    minDataTs: DEV_MIN_DATA_TS,
    includeBaselines: false,
    progressEvery: 336,
    log: out,
    extra: { tuneTag: tag, tuneComboIndex: combo.index },
  });
  const m = rep.strategies[rep.agentKey];
  out(`done ${comboLabel(combo)}: objective ${rep.objectiveUsdPerDay.toFixed(3)} $/day, vs hold ${m?.excessVsHoldUsd.toFixed(2)}, switches ${m?.switches}, ${rep.runtimeSec.toFixed(0)} s`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// test
// ---------------------------------------------------------------------------------------------

function promptChars(db: DB, runId: string): { system: number; user: number } {
  const r = db
    .prepare(
      `SELECT AVG(LENGTH(json_extract(decision_json, '$.prompt.system'))) AS s, AVG(LENGTH(json_extract(decision_json, '$.prompt.user'))) AS u
       FROM cycles WHERE run_id = ? AND json_valid(decision_json) AND LENGTH(json_extract(decision_json, '$.prompt.user')) > 0`,
    )
    .get(runId) as { s: number | null; u: number | null };
  return { system: r.s ?? 9000, user: r.u ?? 6000 };
}

async function cmdTest(flags: Map<string, string | true>, deps: Required<Pick<CliDeps, 'out' | 'err'>> & CliDeps): Promise<number> {
  const { out, err } = deps;
  const llm = flags.has('llm');
  const yes = flags.has('yes');
  if (llm) {
    // Guard BEFORE anything else (no DB writes, no spending).
    const e = (deps.env ?? (() => loadEnv()))();
    const g = llmProviderGuard(e, 'test --llm');
    if (!g.ok) {
      err(g.message);
      return 2;
    }
  }
  const frozen = readFrozen();
  const db = (deps.db ?? openReplayDb)();
  const w = replayWindows(db);
  const paths = numFlag(flags, 'paths', 2000);
  const params: EngineParams = { ...frozen.params, paths };
  out(
    flags.has('combo')
      ? `REPLAY test SENSITIVITY: window ${iso(w.test.start)} → ${iso(w.test.end)}, TUNE combo #${strFlag(flags, 'combo', '?')} (not frozen, not selected), feeCalibration=${frozen.feeCalibration} paths=${paths}`
      : `REPLAY test: window ${iso(w.test.start)} → ${iso(w.test.end)} (${windowDays(w.test).toFixed(2)} d, out of sample), frozen params λ=${params.lambda} buf=$${params.bufferUsdFloor} widths=${params.widths.join('/')} feeCalibration=${frozen.feeCalibration} paths=${paths}`,
  );

  if (!llm && flags.has('combo')) {
    // SENSITIVITY: a TUNE grid combo on TEST (never replaces the frozen result, never used for selection).
    const idx = numFlag(flags, 'combo', -1);
    const combo = tuneGrid().find((c) => c.index === idx);
    if (!combo) throw new Error(`test --combo: unknown combo ${idx}`);
    const id = `test-sensitivity-c${String(idx).padStart(2, '0')}`;
    const rep = await runReplay({
      db,
      window: w.test,
      mode: 'replay-test',
      params: comboParams(combo, undefined, paths),
      feeCalibration: frozen.feeCalibration,
      provider: new StubProvider(),
      anonymize: true,
      heartbeatSec: 3600,
      label: `TEST · SENSITIVITY (not frozen, not selected): ${comboLabel(combo)}`,
      runId: id,
      replace: true,
      minDataTs: DEV_MIN_DATA_TS,
      log: out,
      extra: { sensitivity: true, tuneComboIndex: idx },
    });
    // Keep the frozen engine-only run as the dashboard's default replay-test run (newest first).
    db.prepare(`UPDATE runs SET created_at = (SELECT created_at - 1 FROM runs WHERE id = ?) WHERE id = ? AND EXISTS (SELECT 1 FROM runs WHERE id = ?)`).run(TEST_ENGINE_RUN, id, TEST_ENGINE_RUN);
    out(formatStrategyTable(rep));
    regenerateResults(db, out);
    return 0;
  }

  if (!llm) {
    const rep = await runReplay({
      db,
      window: w.test,
      mode: 'replay-test',
      params,
      feeCalibration: frozen.feeCalibration,
      provider: new StubProvider(),
      anonymize: true,
      heartbeatSec: 3600,
      label: 'TEST · engine only (stub decision step)',
      runId: TEST_ENGINE_RUN,
      replace: true,
      minDataTs: DEV_MIN_DATA_TS,
      log: out,
      extra: { frozenFrom: frozen.tuneRunId, frozenAt: frozen.frozenAt },
    });
    out(formatStrategyTable(rep));
    regenerateResults(db, out);
    return 0;
  }

  const e = (deps.env ?? (() => loadEnv()))();
  const ref = readReport(db, TEST_ENGINE_RUN);
  const calls = ref ? ref.triggered : Math.round(windowDays(w.test) * 24 * 1.05);
  const pc = ref ? promptChars(db, TEST_ENGINE_RUN) : { system: 9000, user: 6000 };
  const provider = createProvider(e);
  const est = estimateCost(provider.model, calls, pc.system, pc.user);
  out(formatEstimate(est, `test --llm (${ref ? 'call count from the engine-only TEST run triggers' : 'call count ≈ hourly heartbeat'})`));
  const c = confirmGuard(yes, 'test --llm');
  if (!c.ok) {
    err(c.message);
    return 2;
  }
  if (readReport(db, TEST_LLM_RUN) && !flags.has('replace')) {
    err(`run ${TEST_LLM_RUN} already exists (LLM outputs are stored verbatim and a rerun would differ); pass --replace to overwrite it`);
    return 2;
  }
  const cap = numFlag(flags, 'cap', Math.max(1, Math.ceil((Number.isFinite(est.worstUsd) ? est.worstUsd : 20) * 1.25)));
  out(`LLM budget cap for this run: $${cap}`);
  const rep = await runReplay({
    db,
    window: w.test,
    mode: 'replay-test',
    params,
    feeCalibration: frozen.feeCalibration,
    provider,
    fallbackProvider: createFallbackProvider(e),
    budget: new LlmBudget(db, { dailyCapUsd: cap }),
    anonymize: true,
    heartbeatSec: 3600,
    label: `TEST · full agent (${provider.model})`,
    runId: TEST_LLM_RUN,
    replace: flags.has('replace'),
    minDataTs: DEV_MIN_DATA_TS,
    log: out,
    extra: { frozenFrom: frozen.tuneRunId, frozenAt: frozen.frozenAt },
  });
  out(formatStrategyTable(rep));
  regenerateResults(db, out);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// baselines
// ---------------------------------------------------------------------------------------------

async function cmdBaselines(flags: Map<string, string | true>, out: (s: string) => void): Promise<number> {
  const db = openReplayDb();
  const ws = replayWindows(db);
  const w = windowByName(ws, strFlag(flags, 'window', 'test'));
  const src = new HistoricalDataSource(db, { now: w.start, minDataTs: DEV_MIN_DATA_TS });
  src.reload();
  const t0 = performance.now();
  const res = await computeBaselines({ source: src, start: w.start, end: w.end, v1PoolLrawAt: v1PoolLrawLookup(db) });
  const unm = res.find((r) => r.name === 'unmanaged_w5');
  const unmAt = new Map((unm?.points ?? []).map((p) => [p.ts, p.navUsd]));
  for (const b of res) {
    const runId = `baseline-${w.name}-${b.name}`;
    deleteRun(db, runId);
    const report = finiteOrNull({
      kind: 'replay-baseline-report',
      label: 'REPLAY',
      runId,
      window: w.name,
      windowStart: w.start,
      windowEnd: w.end,
      windowDays: windowDays(w),
      baseline: b.name,
      description: b.description,
      entryCostUsd: b.entryCostUsd,
      strategies: { [b.name]: b.metrics },
    });
    db.transaction(() => {
      db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-baseline', ?, ?, ?, ?, ?, 'done', ?)`).run(
        runId,
        `${w.name.toUpperCase()} · ${b.description}`,
        Date.now(),
        w.start,
        w.end,
        JSON.stringify({ mode: 'replay-baseline', baseline: b.name, description: b.description, bookStartUsd: 2000, engineVersion: ENGINE_VERSION }),
        JSON.stringify(report),
      );
      const ins = db.prepare(`INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const p of b.points) {
        ins.run(runId, p.ts, p.S, p.navUsd, p.holdNavUsd, unmAt.get(p.ts) ?? p.navUsd, p.feesUsd, p.costsUsd, p.inRange === null ? null : p.inRange ? 1 : 0, JSON.stringify({ baseline: b.name, switches: p.switches, turnoverUsd: p.turnoverUsd }));
      }
    })();
    const m = b.metrics;
    out(`${runId.padEnd(40)} vs hold ${m.excessVsHoldUsd.toFixed(2).padStart(8)}  vs unmanaged ${(m.excessVsUnmanagedUsd ?? Number.NaN).toFixed(2).padStart(8)}  fees ${m.feesUsd.toFixed(2).padStart(7)}  costs ${m.costsUsd.toFixed(2).padStart(6)}  switches ${m.switches}  maxDD ${m.maxDrawdownUsd.toFixed(2)}`);
  }
  out(`baselines on ${w.name} (${iso(w.start)} → ${iso(w.end)}) in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// prompt-dev / ab
// ---------------------------------------------------------------------------------------------

async function runDecisions(db: DB, points: DecisionPoint[], providerFor: () => ReturnType<typeof createProvider>, budget: LlmBudget, feeCal: number, out: (s: string) => void): Promise<DecisionRecord[]> {
  const provider = providerFor();
  const recs: DecisionRecord[] = [];
  for (const [i, p] of points.entries()) {
    const rec = await decisionAt(db, p, { provider, budget, feeCalibration: feeCal, anonymize: true });
    recs.push(rec);
    if ((i + 1) % 10 === 0) out(`  ${provider.model}: ${i + 1}/${points.length} (cost so far $${recs.reduce((a, r) => a + r.costUsd, 0).toFixed(3)})`);
  }
  return recs;
}

async function cmdPromptDev(flags: Map<string, string | true>, deps: Required<Pick<CliDeps, 'out' | 'err'>> & CliDeps): Promise<number> {
  const { out, err } = deps;
  const e = (deps.env ?? (() => loadEnv()))();
  const g = llmProviderGuard(e, 'prompt-dev');
  if (!g.ok) {
    err(g.message);
    return 2;
  }
  const n = numFlag(flags, 'n', 150);
  const frozen = readFrozen();
  const db = (deps.db ?? openReplayDb)();
  const runId = strFlag(flags, 'run', frozen.tuneRunId);
  const points = sampleDecisionPoints(db, runId, n, 'prompt-dev');
  const provider = createProvider(e);
  const pc = promptChars(db, runId);
  const est = estimateCost(provider.model, points.length, pc.system, pc.user);
  out(formatEstimate(est, `prompt-dev on ${points.length} sampled TUNE points of ${runId}`));
  const c = confirmGuard(flags.has('yes'), 'prompt-dev');
  if (!c.ok) {
    err(c.message);
    return 2;
  }
  const budget = new LlmBudget(db, { dailyCapUsd: Math.max(1, Math.ceil((Number.isFinite(est.worstUsd) ? est.worstUsd : 10) * 1.25)) });
  const recs = await runDecisions(db, points, () => provider, budget, frozen.feeCalibration, out);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = resolve(ROOT, 'data', 'replay', `prompt-dev-${stamp}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, recs.map((r, i) => JSON.stringify({ point: points[i], record: r })).join('\n') + '\n');
  const summary = summarizeDecisions(provider.model, recs);
  db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-prompt', ?, ?, ?, ?, ?, 'done', ?)`).run(
    `prompt-dev-${stamp}`,
    `prompt-dev · ${provider.model} · ${points.length} TUNE points`,
    Date.now(),
    points[0]?.ts ?? null,
    points.at(-1)?.ts ?? null,
    JSON.stringify({ mode: 'replay-prompt', sourceRun: runId, model: provider.model, n: points.length, file }),
    JSON.stringify(finiteOrNull({ kind: 'replay-prompt-report', label: 'REPLAY', file, ...summary })),
  );
  out(JSON.stringify(finiteOrNull(summary), null, 2));
  out(`stored ${file}`);
  return 0;
}

async function cmdAb(flags: Map<string, string | true>, deps: Required<Pick<CliDeps, 'out' | 'err'>> & CliDeps): Promise<number> {
  const { out, err } = deps;
  const e = (deps.env ?? (() => loadEnv()))();
  const g = llmProviderGuard(e, 'ab');
  if (!g.ok) {
    err(g.message);
    return 2;
  }
  const n = numFlag(flags, 'n', 50);
  const models = strFlag(flags, 'models', 'claude-haiku-5-5,claude-sonnet-5-5').split(',').map((m) => m.trim()).filter(Boolean);
  const frozen = readFrozen();
  const db = (deps.db ?? openReplayDb)();
  const runId = strFlag(flags, 'run', frozen.tuneRunId);
  const points = sampleDecisionPoints(db, runId, n, 'ab');
  const pc = promptChars(db, runId);
  let worst = 0;
  for (const m of models) {
    const est = estimateCost(m, points.length, pc.system, pc.user);
    worst += Number.isFinite(est.worstUsd) ? est.worstUsd : 10;
    out(formatEstimate(est, `ab ${m}`));
  }
  const c = confirmGuard(flags.has('yes'), 'ab');
  if (!c.ok) {
    err(c.message);
    return 2;
  }
  const budget = new LlmBudget(db, { dailyCapUsd: Math.max(1, Math.ceil(worst * 1.25)) });
  const byModel: Record<string, ReturnType<typeof summarizeDecisions>> = {};
  const rows: unknown[] = [];
  for (const m of models) {
    const recs = await runDecisions(db, points, () => createProvider(e, { model: m }), budget, frozen.feeCalibration, out);
    byModel[m] = summarizeDecisions(m, recs);
    recs.forEach((r, i) => rows.push({ model: m, point: points[i], record: r }));
  }
  // Pairwise agreement between the models on the same points.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = resolve(ROOT, 'data', 'replay', `ab-${stamp}.json`);
  writeJson(file, { label: 'REPLAY', createdAt: new Date().toISOString(), sourceRun: runId, n: points.length, models, summary: byModel, rows });
  out(JSON.stringify(finiteOrNull(byModel), null, 2));
  out(`stored ${file}`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------------------------

async function cmdReport(pos: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const db = openReplayDb();
  const id = pos[0] ?? TEST_ENGINE_RUN;
  const er = readEarnReport(db, id);
  if (er) {
    out(formatEarnStrategyTable(er));
    const c = er.calibration;
    if (c) out(`calibration (n=${c.n}): mean regret $${c.meanRegret.toFixed(2)}; fees realized/forecast pooled ${c.fees.pooled.ratio.toFixed(3)}, chosen ${c.fees.chosen.ratio.toFixed(3)}; incentives pooled ${c.incentives.pooled.ratio.toFixed(3)}, chosen ${c.incentives.chosen.ratio.toFixed(3)}`);
    out(`worst days: ${er.worstDays.map((d) => `${d.dateUtc} ${d.excessVsHoldUsd.toFixed(2)}`).join('; ')}`);
    regenerateResults(db, out);
    return 0;
  }
  const r = readReport(db, id);
  if (!r) {
    const row = db.prepare('SELECT report_json FROM runs WHERE id = ?').get(id) as { report_json: string | null } | undefined;
    if (!row) {
      err(`run ${id} not found`);
      return 1;
    }
    out(row.report_json ?? '(no report)');
    return 0;
  }
  out(formatStrategyTable(r));
  if (r.calibration) {
    const c = r.calibration;
    const f = (x: number | null | undefined, d = 2) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : 'n/a');
    const p = (x: number | null | undefined) => (typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : 'n/a');
    out(
      `calibration (n=${c.n}): mean regret $${f(c.meanRegret)}, median $${f(c.medianRegret)}; inside forecast 5–95% band ${p(c.pctWithinForecast90)} (n=${c.nWithForecast}); non-trivial forecasts ${c.nonTrivial ? `${c.nonTrivial.n}, inside band ${p(c.nonTrivial.pctWithinForecast90)}` : '0'}; exit Brier ${f(c.brierScore, 3)} (n=${c.nExit}); fees realized/forecast ${f(c.feesRealizedOverForecast, 3)} (n=${c.nFeePairs})`,
    );
  }
  out(`worst days: ${r.worstDays.map((d) => `day ${d.day} ${d.dateUtc} ${d.excessVsHoldUsd.toFixed(2)}`).join('; ')}`);
  regenerateResults(db, out);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------

const HELP = `REPLAY CLI — npx tsx scripts/replay.ts <tune|test|baselines|prompt-dev|ab|report> [flags]
  tune [--paths 2000] [--jobs 8] [--tag main] [--only i,j] [--collect]   engine-only grid search on TUNE (days 8–60)
  test [--paths 2000]                              engine-only run on TEST with the frozen params
  test --combo <i>                                 SENSITIVITY only: a TUNE grid combo on TEST (never selected)
  test --llm [--yes] [--cap USD] [--replace]       full agent on TEST (guarded: no stub, key required, --yes)
  baselines [--window test|tune]                   static baselines as replay-baseline runs
  prompt-dev --n 150 [--yes]                       sampled TUNE decision points through the configured LLM (guarded)
  ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5 [--yes]   D8 model A/B (guarded)
  report <runId>                                   print a run report, regenerate REPLAY_RESULTS.md
${EARN_HELP}`;

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const { cmd, pos, flags } = parseArgs(argv);
  const d = { ...deps, out, err };
  switch (cmd) {
    case 'tune':
      return cmdTune(flags, out);
    case 'tune-worker':
      return cmdTuneWorker(flags, out);
    case 'test':
      return cmdTest(flags, d);
    case 'baselines':
      return cmdBaselines(flags, out);
    case 'prompt-dev':
      return cmdPromptDev(flags, d);
    case 'ab':
      return cmdAb(flags, d);
    case 'report':
      return cmdReport(pos, out, err);
    case 'earn':
    case 'holdout':
      return runEarnCli(cmd, pos, flags, {
        out,
        err,
        db: deps.db ?? openReplayDb,
        ...(deps.env ? { env: deps.env } : {}),
        readBaseFrozen: () => readFrozen(),
        regenerate: (db) => regenerateResults(db, out),
      });
    default:
      out(HELP);
      return cmd === 'help' || cmd === '--help' ? 0 : 1;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exitCode = 1;
    },
  );
}

export type { ReplayReport };
