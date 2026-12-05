/**
 * EARNING-MODE replay CLI (research/12 §7, §8, §10), wired into scripts/replay.ts. REPLAY, never "profit".
 *
 *   earn tune [--paths 2000] [--jobs 8] [--tag main] [--only i,j] [--collect]
 *       Engine-only grid (24 combos) on TUNE, one child process per combo (scripts/replay-earn-worker.ts); the
 *       earning baselines once on TUNE for the farmer comparison; writes data/replay/tune-earn.json (no freeze).
 *   earn validate [--jobs 3] [--tag main]
 *       The top 3 TUNE combos on VALIDATE (engine only, frozen call policy) — a CHECK; then freezes the TUNE-best
 *       (config/frozen-earn-params.json), whatever VALIDATE says.
 *   earn freeze
 *       (Re)write config/frozen-earn-params.json from data/replay/tune-earn.json (TUNE rank 1).
 *   earn baselines --window tune|validate|holdout [--holdout]
 *       Earning baselines as replay-baseline runs (dashboard). The holdout window needs --holdout.
 *   earn prompt-dev --n 150 --yes / earn ab --n 50 --models a,b --yes
 *       Guarded LLM work on sampled TUNE points of the frozen combo's run: prints the call count and cost first
 *       (llmCostLine), refuses the stub / a missing key, needs --yes.
 *   holdout base --holdout [--force-rerun]   frozen BASE params on the HOLDOUT, engine only
 *   holdout earn --holdout [--force-rerun]   frozen EARNING params on the HOLDOUT, engine only
 *   holdout base|earn --llm --yes --holdout  the same with the configured LLM (guarded as above)
 * HOLDOUT runs need --holdout (explicit acknowledgement) and refuse a configuration that already ran on the
 * HOLDOUT (runs rows) unless --force-rerun.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LlmBudget } from '../src/agent/budget.ts';
import type { EarnDecisionRecord } from '../src/agent/decide-earn.ts';
import { DEFAULT_ANTHROPIC_MODEL } from '../src/agent/llm/anthropic.ts';
import { createFallbackProvider, createProvider, type ProviderEnv } from '../src/agent/llm/factory.ts';
import { StubProvider } from '../src/agent/llm/stub.ts';
import type { LlmProvider } from '../src/agent/llm/types.ts';
import { env as loadEnv, ROOT } from '../src/config/env.ts';
import { DEFAULT_EARN_COSTS } from '../src/earn/costs.ts';
import { EARN_ENGINE_VERSION } from '../src/earn/contract.ts';
import type { EngineParams } from '../src/engine/contract.ts';
import { hashObject } from '../src/lib/hash.ts';
import { loadFrozenEarnParams, FROZEN_EARN_PARAMS_FILE, type FrozenEarnParams } from '../src/live/frozen-earn.ts';
import { EARN_BASELINE_SOURCE_OPTIONS, computeEarnBaselines, earnBaselineTable, type EarnBaselinesRun } from '../src/replay/baselines-earn.ts';
import { confirmGuard, llmProviderGuard, sampleDecisionPoints, type DecisionPoint } from '../src/replay/llm-dev.ts';
import { earnCallEstimate, earnDecisionAt, runCallCount } from '../src/replay/llm-dev-earn.ts';
import { llmCostLine } from '../src/agent/cost.ts';
import { finiteOrNull } from '../src/replay/metrics.ts';
import type { EarnStrategyMetrics } from '../src/replay/metrics-earn.ts';
import { deleteRun, runReplay, type ReplayReport } from '../src/replay/run.ts';
import { readEarnReport, runEarnReplay, type EarnReplayReport } from '../src/replay/run-earn.ts';
import {
  EARN_FROZEN_CALL_POLICY,
  EARN_OBJECTIVE,
  EARN_TUNE_BUFFERS,
  EARN_TUNE_CALL_POLICY,
  EARN_TUNE_HAIRCUTS,
  EARN_TUNE_LAMBDAS,
  EARN_TUNE_P2_WIDTHS,
  EARN_TUNE_SH_FRACTIONS,
  EARN_VALIDATE_TOP,
  earnComboLabel,
  earnComboParams,
  earnComboRunId,
  earnTuneGrid,
  earnValidateRunId,
  rankEarnResults,
  type EarnTuneCombo,
  type EarnTuneComboResult,
} from '../src/replay/tune-earn.ts';
import { DEV_MIN_DATA_TS, HOLDOUT, HOLDOUT_MIN_DATA_TS, TUNE, VALIDATE, iso, minDataTsFor, windowDays, windowsOverlap, type NamedWindow, type ReplayWindow } from '../src/replay/windows.ts';
import { HistoricalPortfolioSource } from '../src/earn/source.ts';
import type { DB } from '../src/store/db.ts';
import { baseFeeCalibration } from './replay-earn-worker.ts';

export const EARN_TUNE_JSON = resolve(ROOT, 'data', 'replay', 'tune-earn.json');
export const FROZEN_EARN_JSON = FROZEN_EARN_PARAMS_FILE;
export const HOLDOUT_BASE_RUN = 'holdout-base-engine-only';
export const HOLDOUT_EARN_RUN = 'holdout-earn-engine-only';
export const HOLDOUT_BASE_LLM_RUN = 'holdout-base-llm';
export const HOLDOUT_EARN_LLM_RUN = 'holdout-earn-llm';

type Flags = Map<string, string | true>;

export interface EarnCliDeps {
  out: (s: string) => void;
  err: (s: string) => void;
  db: () => DB;
  env?: () => ProviderEnv;
  /** The base frozen params (config/frozen-params.json). */
  readBaseFrozen: () => { params: EngineParams; feeCalibration: number; tuneRunId: string; frozenAt: string };
  /** Regenerate REPLAY_RESULTS.md. */
  regenerate: (db: DB) => void;
}

const numFlag = (flags: Flags, k: string, def: number): number => {
  const v = flags.get(k);
  const n = typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : def;
};
const strFlag = (flags: Flags, k: string, def: string): string => {
  const v = flags.get(k);
  return typeof v === 'string' ? v : def;
};

function writeJson(file: string, x: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(finiteOrNull(x), null, 2) + '\n');
}

function winInfo(w: Pick<ReplayWindow, 'name' | 'start' | 'end'>) {
  return { name: w.name.toUpperCase(), start: w.start, end: w.end, startIso: iso(w.start), endIso: iso(w.end), days: windowDays(w) };
}

const asWindow = (w: NamedWindow): ReplayWindow => ({ name: w.name, start: w.start, end: w.end });

// ───────────────────────────── tune-earn.json ─────────────────────────────

export interface EarnTuneRow {
  rank: number;
  runId: string;
  index: number;
  lambda: number;
  incentiveHaircut: number;
  bufferUsdFloor: number;
  objectiveUsdPerDay: number;
  meanDailyUsd: number;
  cvar5DailyUsd: number;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number | null;
  excessVsFarmerUsd: number | null;
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  costsUsd: number;
  priceEffectUsd: number;
  switches: number;
  deployValueShare: number;
  p2HeldShare: number | null;
  maxDrawdownUsd: number;
  mandateCompliantShare: number;
  cycles: number;
  executed: number;
  runtimeSec: number;
}

export interface EarnValidateRow {
  tuneRank: number;
  runId: string;
  index: number;
  label: string;
  objectiveUsdPerDay: number;
  excessVsHoldUsd: number;
  excessVsUnmanagedUsd: number | null;
  excessVsFarmerUsd: number | null;
  feesUsd: number;
  incentivesUsd: number;
  stakingUsd: number;
  costsUsd: number;
  switches: number;
  deployValueShare: number;
  maxDrawdownUsd: number;
  triggered: number;
  cycles: number;
  runtimeSec: number;
}

export interface EarnTuneJson {
  label: 'REPLAY';
  createdAt: string;
  engineVersion: string;
  window: ReturnType<typeof winInfo>;
  minDataTs: number;
  objective: string;
  grid: { lambdas: number[]; incentiveHaircuts: number[]; bufferUsdFloors: number[]; p2Widths: number[]; shDeployFractions: number[]; includeV156: boolean; combos: number };
  paths: number;
  jobs: number;
  runtimeSec: number;
  callPolicy: string;
  baselines: Record<string, EarnStrategyMetrics>;
  results: EarnTuneRow[];
  bestRunId: string;
  validate?: { window: ReturnType<typeof winInfo>; createdAt: string; runtimeSec: number; rows: EarnValidateRow[]; baselines: Record<string, EarnStrategyMetrics>; note: string };
}

export function readEarnTuneJson(): EarnTuneJson | null {
  return existsSync(EARN_TUNE_JSON) ? (JSON.parse(readFileSync(EARN_TUNE_JSON, 'utf8')) as EarnTuneJson) : null;
}

function farmerOf(b: EarnBaselinesRun | null): EarnStrategyMetrics | null {
  return b?.results.find((r) => r.name === 'farmer_p2_w1')?.metrics ?? null;
}

function tuneRow(r: EarnTuneComboResult, rank: number): EarnTuneRow {
  const m = r.metrics;
  return {
    rank,
    runId: r.runId,
    index: r.combo.index,
    lambda: r.combo.lambda,
    incentiveHaircut: r.combo.incentiveHaircut,
    bufferUsdFloor: r.combo.bufferUsdFloor,
    objectiveUsdPerDay: r.objectiveUsdPerDay,
    meanDailyUsd: m.dailyExcessMeanUsd,
    cvar5DailyUsd: m.dailyExcessCvar5Usd,
    excessVsHoldUsd: m.excessVsHoldUsd,
    excessVsUnmanagedUsd: m.excessVsUnmanagedUsd,
    excessVsFarmerUsd: r.excessVsFarmerUsd,
    feesUsd: m.attribution.feesUsd,
    incentivesUsd: m.attribution.incentivesUsd,
    stakingUsd: m.attribution.stakingUsd,
    costsUsd: m.attribution.costsUsd,
    priceEffectUsd: m.attribution.priceEffectUsd,
    switches: m.switches,
    deployValueShare: r.deployValueShare,
    p2HeldShare: m.pools['v2:2']?.heldShare ?? null,
    maxDrawdownUsd: m.maxDrawdownUsd,
    mandateCompliantShare: m.mandate.compliantShare,
    cycles: r.cycles,
    executed: r.executed,
    runtimeSec: r.runtimeSec,
  };
}

function comboResultOf(rep: EarnReplayReport, combo: EarnTuneCombo, farmer: EarnStrategyMetrics | null): EarnTuneComboResult | null {
  const m = rep.strategies[rep.agentKey];
  if (!m) return null;
  return {
    combo,
    runId: rep.runId,
    objectiveUsdPerDay: rep.objectiveUsdPerDay ?? Number.NaN,
    metrics: m,
    excessVsFarmerUsd: farmer ? m.finalNavUsd - farmer.finalNavUsd : null,
    deployValueShare: rep.deployValueShare,
    cycles: rep.cycles,
    executed: rep.executed,
    triggered: rep.triggered,
    runtimeSec: rep.runtimeSec,
  };
}

// ───────────────────────────── child processes ─────────────────────────────

function runChild(args: string[], prefix: string, out: (s: string) => void): Promise<number> {
  return new Promise((res) => {
    const script = resolve(dirname(fileURLToPath(import.meta.url)), 'replay-earn-worker.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const relay = (buf: Buffer) => {
      for (const line of buf.toString().split('\n')) if (line.trim()) out(`${prefix} ${line}`);
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('close', (code) => res(code ?? 1));
  });
}

async function pool<T>(items: readonly T[], jobs: number, fn: (x: T) => Promise<number>): Promise<number> {
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, async () => {
      while (next < items.length) {
        const x = items[next++] as T;
        if ((await fn(x)) !== 0) failed += 1;
      }
    }),
  );
  return failed;
}

// ───────────────────────────── earn tune ─────────────────────────────

function earnBaselinesFor(db: DB, w: ReplayWindow, allowHoldout = false): EarnBaselinesRun {
  const src = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, now: w.start, minDataTs: minDataTsFor(w) });
  return computeEarnBaselines({ source: src, start: w.start, end: w.end, allowHoldout });
}

function metricsByName(b: EarnBaselinesRun): Record<string, EarnStrategyMetrics> {
  return Object.fromEntries(b.results.map((r) => [r.name, r.metrics]));
}

async function cmdEarnTune(flags: Flags, d: EarnCliDeps): Promise<number> {
  const { out } = d;
  const started = performance.now();
  const db = d.db();
  const paths = numFlag(flags, 'paths', 2000);
  const jobs = Math.max(1, Math.min(numFlag(flags, 'jobs', 8), 8));
  const tag = strFlag(flags, 'tag', 'main');
  const grid = earnTuneGrid();
  const onlyArg = strFlag(flags, 'only', '');
  const todo = onlyArg ? grid.filter((c) => onlyArg.split(',').map(Number).includes(c.index)) : grid;
  out(`REPLAY earn tune: TUNE ${TUNE.startIso} → ${TUNE.endIso} (${windowDays(TUNE)} d), engine only, ${grid.length} combos (λ × haircut × buffer floor), paths ${paths}, ${jobs} workers, data floor ${iso(DEV_MIN_DATA_TS)}`);
  let failed = 0;
  if (!flags.has('collect')) {
    failed = await pool(todo, jobs, (c) => runChild(['tune', '--combo', String(c.index), '--tag', tag, '--paths', String(paths)], `[e${String(c.index).padStart(2, '0')}]`, out));
    if (failed) out(`${failed} combo worker(s) failed`);
  } else out('--collect: collecting the stored combo runs');

  out('earning baselines on TUNE (farmer comparison) …');
  const bl = earnBaselinesFor(db, asWindow(TUNE));
  const farmer = farmerOf(bl);
  const results: EarnTuneComboResult[] = [];
  for (const c of grid) {
    const rep = readEarnReport(db, earnComboRunId(tag, c.index));
    if (!rep) continue;
    const r = comboResultOf(rep, c, farmer);
    if (r) results.push(r);
  }
  if (results.length === 0) {
    out('no earning tune results');
    return 1;
  }
  const ranked = rankEarnResults(results);
  const best = ranked[0] as EarnTuneComboResult;
  const prev = readEarnTuneJson();
  const tj: EarnTuneJson = {
    label: 'REPLAY',
    createdAt: new Date().toISOString(),
    engineVersion: EARN_ENGINE_VERSION,
    window: winInfo(TUNE),
    minDataTs: DEV_MIN_DATA_TS,
    objective: EARN_OBJECTIVE,
    grid: { lambdas: [...EARN_TUNE_LAMBDAS], incentiveHaircuts: [...EARN_TUNE_HAIRCUTS], bufferUsdFloors: [...EARN_TUNE_BUFFERS], p2Widths: [...EARN_TUNE_P2_WIDTHS], shDeployFractions: [...EARN_TUNE_SH_FRACTIONS], includeV156: true, combos: grid.length },
    paths,
    jobs,
    runtimeSec: flags.has('collect') ? (prev?.runtimeSec ?? (performance.now() - started) / 1000) : (performance.now() - started) / 1000,
    callPolicy: `heartbeat off (${JSON.stringify(EARN_TUNE_CALL_POLICY)}); with the stub a heartbeat never changes a decision`,
    baselines: metricsByName(bl),
    results: ranked.map((r, i) => tuneRow(r, i + 1)),
    bestRunId: best.runId,
  };
  writeJson(EARN_TUNE_JSON, tj);
  out('\nTUNE baselines (REPLAY):');
  for (const l of earnBaselineTable(bl)) out(l);
  out('\nrank  combo                                   objective  mean/day  CVaR5/day  vs hold  vs farmer   fees   incent.  staking  costs  deploy  switches');
  for (const row of tj.results.slice(0, 24)) {
    out(
      `${String(row.rank).padStart(4)}  ${earnComboLabel({ index: row.index, lambda: row.lambda, incentiveHaircut: row.incentiveHaircut, bufferUsdFloor: row.bufferUsdFloor }).padEnd(38)} ${row.objectiveUsdPerDay.toFixed(3).padStart(9)} ${row.meanDailyUsd.toFixed(3).padStart(9)} ${row.cvar5DailyUsd.toFixed(2).padStart(10)} ${row.excessVsHoldUsd.toFixed(2).padStart(8)} ${(row.excessVsFarmerUsd ?? Number.NaN).toFixed(2).padStart(9)} ${row.feesUsd.toFixed(2).padStart(6)} ${row.incentivesUsd.toFixed(2).padStart(8)} ${row.stakingUsd.toFixed(2).padStart(8)} ${row.costsUsd.toFixed(2).padStart(6)} ${(row.deployValueShare * 100).toFixed(0).padStart(5)}% ${String(row.switches).padStart(9)}`,
    );
  }
  out(`\nTUNE-best: ${best.runId} (${earnComboLabel(best.combo)}); wrote ${EARN_TUNE_JSON} in ${((performance.now() - started) / 1000).toFixed(0)} s. Next: earn validate (check), which then freezes the TUNE-best.`);
  return failed ? 1 : 0;
}

// ───────────────────────────── freeze ─────────────────────────────

export function freezeEarn(tj: EarnTuneJson, out: (s: string) => void): Record<string, unknown> {
  const best = tj.results[0];
  if (!best) throw new Error('freezeEarn: no ranked TUNE results');
  const combo: EarnTuneCombo = { index: best.index, lambda: best.lambda, incentiveHaircut: best.incentiveHaircut, bufferUsdFloor: best.bufferUsdFloor };
  const params = earnComboParams(combo, 2000);
  const v = tj.validate?.rows.find((r) => r.index === best.index);
  const frozen = {
    version: 1,
    label: 'REPLAY',
    engineVersion: EARN_ENGINE_VERSION,
    frozenAt: new Date().toISOString(),
    tuneRunId: best.runId,
    note: 'Chosen on TUNE only (engine only, stub decision step, data floor 2026-09-05): the TUNE-best grid combo by the base objective. VALIDATE ran the top 3 as a check and was not used for the choice; the HOLDOUT was not looked at before freezing. HOLDOUT and live runs use these values unchanged (paths 2000).',
    tuneWindow: tj.window,
    dataFloor: { tune: iso(DEV_MIN_DATA_TS), holdout: iso(HOLDOUT_MIN_DATA_TS) },
    params,
    costs: DEFAULT_EARN_COSTS,
    mandate: params.mandate,
    callPolicy: { ...EARN_FROZEN_CALL_POLICY },
    feeCalibration: baseFeeCalibration(),
    rail: { stakeNodeId: 0, sauceSwapVenue: 'v2' },
    chosen: {
      index: best.index,
      lambda: best.lambda,
      bufferUsdFloor: best.bufferUsdFloor,
      incentiveHaircut: best.incentiveHaircut,
      p2Widths: [...EARN_TUNE_P2_WIDTHS],
      shDeployFractions: [...EARN_TUNE_SH_FRACTIONS],
      objectiveUsdPerDay: best.objectiveUsdPerDay,
      objective: tj.objective,
      tune: { excessVsHoldUsd: best.excessVsHoldUsd, excessVsFarmerUsd: best.excessVsFarmerUsd, deployValueShare: best.deployValueShare, switches: best.switches, meanDailyUsd: best.meanDailyUsd, cvar5DailyUsd: best.cvar5DailyUsd },
      ...(v ? { validateCheck: { runId: v.runId, objectiveUsdPerDay: v.objectiveUsdPerDay, excessVsHoldUsd: v.excessVsHoldUsd, excessVsFarmerUsd: v.excessVsFarmerUsd, switches: v.switches } } : {}),
    },
  };
  writeJson(FROZEN_EARN_JSON, frozen);
  // the live worker's loader must accept it
  const loaded = loadFrozenEarnParams(FROZEN_EARN_JSON);
  out(`frozen EARNING params → ${FROZEN_EARN_JSON}: ${earnComboLabel(combo)} (TUNE rank 1, objective ${best.objectiveUsdPerDay.toFixed(3)} $/day); loader OK (driftTolerance ${loaded.callPolicy.driftTolerance ?? 'default'})`);
  return frozen;
}

async function cmdEarnFreeze(d: EarnCliDeps): Promise<number> {
  const tj = readEarnTuneJson();
  if (!tj) {
    d.err(`no ${EARN_TUNE_JSON}: run \`earn tune\` first`);
    return 1;
  }
  freezeEarn(tj, d.out);
  return 0;
}

// ───────────────────────────── earn validate ─────────────────────────────

async function cmdEarnValidate(flags: Flags, d: EarnCliDeps): Promise<number> {
  const { out, err } = d;
  const started = performance.now();
  const tj = readEarnTuneJson();
  if (!tj) {
    err(`no ${EARN_TUNE_JSON}: run \`earn tune\` first`);
    return 1;
  }
  const db = d.db();
  const tag = strFlag(flags, 'tag', 'main');
  const paths = numFlag(flags, 'paths', 2000);
  const top = tj.results.slice(0, EARN_VALIDATE_TOP);
  out(`REPLAY earn validate (CHECK, not a selection): VALIDATE ${VALIDATE.startIso} → ${VALIDATE.endIso}, top ${top.length} TUNE combos ${top.map((r) => `#${r.index}`).join(', ')}, engine only, frozen call policy, data floor ${iso(DEV_MIN_DATA_TS)}`);
  let failed = 0;
  if (!flags.has('collect')) {
    failed = await pool(top, Math.max(1, Math.min(numFlag(flags, 'jobs', EARN_VALIDATE_TOP), 8)), (r) =>
      runChild(['validate', '--combo', String(r.index), '--tag', tag, '--paths', String(paths), ...(flags.has('keep-full') ? ['--keep-full'] : [])], `[v${String(r.index).padStart(2, '0')}]`, out),
    );
    if (failed) out(`${failed} validate worker(s) failed`);
  }
  const rows: EarnValidateRow[] = [];
  let baselines: Record<string, EarnStrategyMetrics> = {};
  for (const r of top) {
    const rep = readEarnReport(db, earnValidateRunId(tag, r.index));
    const m = rep?.strategies[rep.agentKey];
    if (!rep || !m) continue;
    if (Object.keys(baselines).length === 0) baselines = Object.fromEntries(Object.entries(rep.strategies).filter(([k]) => k !== rep.agentKey));
    const farmer = rep.strategies.farmer_p2_w1;
    rows.push({
      tuneRank: r.rank,
      runId: rep.runId,
      index: r.index,
      label: earnComboLabel({ index: r.index, lambda: r.lambda, incentiveHaircut: r.incentiveHaircut, bufferUsdFloor: r.bufferUsdFloor }),
      objectiveUsdPerDay: rep.objectiveUsdPerDay,
      excessVsHoldUsd: m.excessVsHoldUsd,
      excessVsUnmanagedUsd: m.excessVsUnmanagedUsd,
      excessVsFarmerUsd: farmer ? m.finalNavUsd - farmer.finalNavUsd : null,
      feesUsd: m.attribution.feesUsd,
      incentivesUsd: m.attribution.incentivesUsd,
      stakingUsd: m.attribution.stakingUsd,
      costsUsd: m.attribution.costsUsd,
      switches: m.switches,
      deployValueShare: rep.deployValueShare,
      maxDrawdownUsd: m.maxDrawdownUsd,
      triggered: rep.triggered,
      cycles: rep.cycles,
      runtimeSec: rep.runtimeSec,
    });
  }
  tj.validate = {
    window: winInfo(VALIDATE),
    createdAt: new Date().toISOString(),
    runtimeSec: (performance.now() - started) / 1000,
    rows,
    baselines,
    note: 'VALIDATE is a check of the TUNE ranking only; the frozen combo is TUNE rank 1 whatever VALIDATE shows.',
  };
  writeJson(EARN_TUNE_JSON, tj);
  out('\nVALIDATE check (REPLAY):  tune rank  combo                                   objective  vs hold  vs farmer  incentives  switches  deploy');
  for (const r of rows) out(`  ${String(r.tuneRank).padStart(9)}  ${r.label.padEnd(38)} ${r.objectiveUsdPerDay.toFixed(3).padStart(9)} ${r.excessVsHoldUsd.toFixed(2).padStart(8)} ${(r.excessVsFarmerUsd ?? Number.NaN).toFixed(2).padStart(9)} ${r.incentivesUsd.toFixed(2).padStart(10)} ${String(r.switches).padStart(9)} ${(r.deployValueShare * 100).toFixed(0).padStart(5)}%`);
  freezeEarn(tj, out);
  d.regenerate(db);
  return failed ? 1 : 0;
}

// ───────────────────────────── earn baselines ─────────────────────────────

function windowArg(flags: Flags, allowHoldout: boolean): NamedWindow {
  const name = strFlag(flags, 'window', 'validate');
  const w = name === 'tune' ? TUNE : name === 'validate' || name === 'test' ? VALIDATE : name === 'holdout' ? HOLDOUT : null;
  if (!w) throw new Error(`unknown --window ${name} (tune | validate | holdout)`);
  if (w === HOLDOUT && !allowHoldout) throw new Error('the HOLDOUT window needs the explicit acknowledgement --holdout');
  return w;
}

async function cmdEarnBaselines(flags: Flags, d: EarnCliDeps): Promise<number> {
  const { out } = d;
  let w: NamedWindow;
  try {
    w = windowArg(flags, flags.has('holdout'));
  } catch (e) {
    d.err(`refusing earn baselines: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const db = d.db();
  const t0 = performance.now();
  const bl = earnBaselinesFor(db, asWindow(w), w === HOLDOUT);
  for (const b of bl.results) {
    const runId = `earn-baseline-${w.name}-${b.name}`;
    deleteRun(db, runId);
    const report = finiteOrNull({
      kind: 'earn-replay-baseline-report',
      label: 'REPLAY',
      runId,
      window: w.name,
      windowStart: w.start,
      windowEnd: w.end,
      windowDays: windowDays(w),
      minDataTs: minDataTsFor(w),
      baseline: b.name,
      description: b.description,
      entryCostUsd: b.entryCostUsd,
      recenters: b.recenters,
      recentersSkipped: b.recentersSkipped,
      events: b.events.slice(0, 500),
      warnings: b.warnings,
      strategies: { [b.name]: b.metrics },
    });
    db.transaction(() => {
      db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-baseline', ?, ?, ?, ?, ?, 'done', ?)`).run(
        runId,
        `EARN ${w.name.toUpperCase()} · ${b.description}`,
        Date.now(),
        w.start,
        w.end,
        JSON.stringify({ mode: 'replay-baseline', engineVersion: EARN_ENGINE_VERSION, earning: { enabled: true, baseline: b.name }, baseline: b.name, description: b.description, bookStartUsd: 2000, minDataTs: minDataTsFor(w) }),
        JSON.stringify(report),
      );
      const ins = db.prepare(`INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const p of b.points) {
        const held = Object.values(p.inRange) as boolean[];
        const ir = held.length === 0 ? null : held.every(Boolean) ? 1 : 0;
        const fees = Object.values(p.feesUsd).reduce((a: number, x) => a + (x ?? 0), 0);
        ins.run(runId, p.ts, p.S, p.navUsd, p.holdNavUsd, p.unmanagedNavUsd, fees, p.costsUsd, ir, JSON.stringify({ baseline: b.name, R: p.R, switches: p.switches, turnoverUsd: p.turnoverUsd, incentivesUsd: p.incentivesUsd, stakingUsd: p.stakingUsd, usdShare: p.usdShare, sauceShare: p.sauceShare }));
      }
    })();
  }
  out(`REPLAY earning baselines on ${w.name} (${w.startIso} → ${w.endIso}, data floor ${iso(minDataTsFor(w))}) in ${((performance.now() - t0) / 1000).toFixed(1)} s:`);
  for (const l of earnBaselineTable(bl)) out(l);
  d.regenerate(db);
  return 0;
}

// ───────────────────────────── holdout ─────────────────────────────

/** Configuration identity of a run (agent kind + params + provider/model) from runs.params_json. */
export function runConfigKey(paramsJson: string | null): string | null {
  if (!paramsJson) return null;
  try {
    const p = JSON.parse(paramsJson) as { mode?: string; earning?: { enabled?: boolean; params?: unknown; baseline?: string }; engine?: unknown; provider?: string; model?: string };
    if (p.mode === 'replay-baseline') return null;
    if (p.earning?.enabled && p.earning.params !== undefined) return hashObject({ kind: 'earn', params: p.earning.params, provider: p.provider ?? null, model: p.model ?? null });
    if (p.engine !== undefined) return hashObject({ kind: 'base', params: p.engine, provider: p.provider ?? null, model: p.model ?? null });
  } catch {
    /* ignore */
  }
  return null;
}

/** Runs (done or running) that already put this configuration on the HOLDOUT. */
export function holdoutRunsOfConfig(db: DB, key: string): Array<{ id: string; status: string }> {
  const rows = db
    .prepare(`SELECT id, status, params_json, window_start, window_end FROM runs WHERE mode LIKE 'replay%' AND status IN ('done', 'running') AND window_start IS NOT NULL`)
    .all() as Array<{ id: string; status: string; params_json: string | null; window_start: number; window_end: number | null }>;
  return rows.filter((r) => windowsOverlap(r.window_start, r.window_end ?? r.window_start + 1, HOLDOUT.start, HOLDOUT.end) && runConfigKey(r.params_json) === key).map((r) => ({ id: r.id, status: r.status }));
}

function estimateModel(e: ProviderEnv): string {
  return e.LLM_MODEL ?? DEFAULT_ANTHROPIC_MODEL;
}

async function cmdHoldout(pos: string[], flags: Flags, d: EarnCliDeps): Promise<number> {
  const { out, err } = d;
  const which = pos[0];
  if (which !== 'base' && which !== 'earn') {
    err('usage: holdout base|earn --holdout [--llm --yes] [--force-rerun]');
    return 1;
  }
  const llm = flags.has('llm');
  const refuseAck = () => {
    err(`refusing holdout ${which}: the HOLDOUT (${HOLDOUT.startIso} → ${HOLDOUT.endIso}) is run once per frozen configuration; pass --holdout to acknowledge`);
    return 2;
  };
  if (!llm && !flags.has('holdout')) return refuseAck(); // before touching the DB
  const db = d.db();
  const window = asWindow(HOLDOUT);
  const engineRun = which === 'base' ? HOLDOUT_BASE_RUN : HOLDOUT_EARN_RUN;
  let provider: LlmProvider = new StubProvider();
  let e: ProviderEnv | null = null;
  if (llm) {
    // 1. the estimate first (call count = the engine-only HOLDOUT run's decision-step triggers), 2. the guards
    e = (d.env ?? (() => loadEnv()))();
    const est = earnCallEstimate(db, which === 'base' ? 'base' : 'earning', engineRun, [estimateModel(e)], which === 'base' ? windowDays(HOLDOUT) * 24 : (windowDays(HOLDOUT) * 24) / 6, `one call per heartbeat over the ${windowDays(HOLDOUT)}-day HOLDOUT (engine-only run ${engineRun} not found)`);
    out(`holdout ${which} --llm estimate (${est.basis}): ${est.lines.join('; ')}`);
    const g = llmProviderGuard(e, `holdout ${which} --llm`);
    if (!g.ok) {
      err(g.message);
      return 2;
    }
    const c = confirmGuard(flags.has('yes'), `holdout ${which} --llm`);
    if (!c.ok) {
      err(c.message);
      return 2;
    }
    provider = createProvider(e);
  }
  if (!flags.has('holdout')) return refuseAck();
  const runId = llm ? (which === 'base' ? HOLDOUT_BASE_LLM_RUN : HOLDOUT_EARN_LLM_RUN) : engineRun;
  const started = performance.now();
  if (which === 'base') {
    const fz = d.readBaseFrozen();
    const params: EngineParams = { ...fz.params, paths: 2000 };
    const key = hashObject({ kind: 'base', params, provider: provider.name, model: provider.model });
    const prior = holdoutRunsOfConfig(db, key);
    if (prior.length && !flags.has('force-rerun')) {
      err(`refusing: this BASE configuration already ran on the HOLDOUT (${prior.map((p) => `${p.id} [${p.status}]`).join(', ')}); a second run would be a second look. --force-rerun overrides.`);
      return 2;
    }
    out(`REPLAY holdout base: HOLDOUT ${HOLDOUT.startIso} → ${HOLDOUT.endIso} (${windowDays(HOLDOUT)} d, backward holdout), frozen BASE params (λ=${params.lambda} buf=$${params.bufferUsdFloor} widths=${params.widths.join('/')}) from ${fz.tuneRunId}, ${provider.name === 'stub' ? 'engine only' : provider.model}, data floor ${iso(HOLDOUT_MIN_DATA_TS)}`);
    const rep: ReplayReport = await runReplay({
      db,
      window,
      mode: 'replay-test',
      params,
      feeCalibration: fz.feeCalibration,
      provider,
      ...(llm && e ? { fallbackProvider: createFallbackProvider(e), budget: new LlmBudget(db, { dailyCapUsd: numFlag(flags, 'cap', 50) }) } : {}),
      anonymize: true,
      heartbeatSec: 3600,
      label: `HOLDOUT · base agent, ${provider.name === 'stub' ? 'engine only' : provider.model} (frozen ${fz.frozenAt})`,
      runId,
      replace: flags.has('force-rerun'),
      minDataTs: HOLDOUT_MIN_DATA_TS,
      log: out,
      extra: { holdout: true, configKey: key, frozenFrom: fz.tuneRunId, frozenAt: fz.frozenAt },
    });
    const m = rep.strategies[rep.agentKey];
    out(`done ${runId}: vs hold ${m?.excessVsHoldUsd.toFixed(2)}, vs unmanaged ${m?.excessVsUnmanagedUsd?.toFixed(2)}, switches ${m?.switches}, ${rep.cycles} cycles, ${rep.triggered} decision-step calls, ${((performance.now() - started) / 1000).toFixed(0)} s`);
  } else {
    let fz: FrozenEarnParams;
    try {
      fz = loadFrozenEarnParams(FROZEN_EARN_JSON);
    } catch (x) {
      err(String(x instanceof Error ? x.message : x));
      return 1;
    }
    const params = { ...fz.params, base: { ...fz.params.base, paths: 2000 } };
    const key = hashObject({ kind: 'earn', params: { ...params, mandate: fz.mandate }, provider: provider.name, model: provider.model });
    const prior = holdoutRunsOfConfig(db, key);
    if (prior.length && !flags.has('force-rerun')) {
      err(`refusing: this EARNING configuration already ran on the HOLDOUT (${prior.map((p) => `${p.id} [${p.status}]`).join(', ')}); a second run would be a second look. --force-rerun overrides.`);
      return 2;
    }
    out(`REPLAY holdout earn: HOLDOUT ${HOLDOUT.startIso} → ${HOLDOUT.endIso} (${windowDays(HOLDOUT)} d, backward holdout), frozen EARNING params from ${fz.tuneRunId ?? '?'} (λ=${params.base.lambda} haircut=${params.incentiveHaircut} buf=$${params.base.bufferUsdFloor}), ${provider.name === 'stub' ? 'engine only' : provider.model}, data floor ${iso(HOLDOUT_MIN_DATA_TS)}`);
    const rep = await runEarnReplay({
      db,
      window,
      mode: 'replay-test',
      params,
      costs: fz.costs,
      provider,
      ...(llm && e ? { fallbackProvider: createFallbackProvider(e), budget: new LlmBudget(db, { dailyCapUsd: numFlag(flags, 'cap', 50) }) } : {}),
      anonymize: true,
      callPolicy: fz.callPolicy,
      label: `HOLDOUT · earning agent, ${provider.name === 'stub' ? 'engine only' : provider.model} (frozen ${fz.frozenAt ?? '?'})`,
      runId,
      replace: flags.has('force-rerun'),
      minDataTs: HOLDOUT_MIN_DATA_TS,
      allowHoldout: true,
      ...(fz.feeCalibration !== undefined ? { feeCalibration: fz.feeCalibration } : {}),
      includeBaselines: true,
      log: out,
      extra: { holdout: true, configKey: key, frozenFrom: fz.tuneRunId ?? null, frozenAt: fz.frozenAt ?? null },
    });
    const m = rep.strategies[rep.agentKey];
    out(`done ${runId}: vs hold ${m?.excessVsHoldUsd.toFixed(2)}, vs unmanaged ${m?.excessVsUnmanagedUsd?.toFixed(2)}, switches ${m?.switches}, ${rep.cycles} cycles, ${rep.triggered} decision-step calls, ${rep.runtimeSec.toFixed(0)} s`);
  }
  d.regenerate(db);
  return 0;
}

// ───────────────────────────── earn prompt-dev / ab ─────────────────────────────

function frozenTuneRun(db: DB): string | null {
  if (existsSync(FROZEN_EARN_JSON)) {
    try {
      const id = loadFrozenEarnParams(FROZEN_EARN_JSON).tuneRunId;
      if (id && db.prepare('SELECT 1 FROM runs WHERE id = ?').get(id)) return id;
    } catch {
      /* fall through */
    }
  }
  return readEarnTuneJson()?.bestRunId ?? null;
}

async function cmdEarnLlmDev(kind: 'prompt-dev' | 'ab', flags: Flags, d: EarnCliDeps): Promise<number> {
  const { out, err } = d;
  const e = (d.env ?? (() => loadEnv()))();
  const db = d.db();
  const n = numFlag(flags, 'n', kind === 'prompt-dev' ? 150 : 50);
  const models = kind === 'ab' ? strFlag(flags, 'models', 'claude-haiku-5-5,claude-sonnet-5-5').split(',').map((m) => m.trim()).filter(Boolean) : [estimateModel(e)];
  const runId = strFlag(flags, 'run', frozenTuneRun(db) ?? '');
  // 1. estimate first: n sampled points = n calls per model, prompt size measured on the run's triggered cycles
  const ref = runId ? runCallCount(db, runId) : null;
  const lines = models.map((model) => llmCostLine({ mode: 'earning', calls: n, model, ...(ref?.userChars ? { userChars: ref.userChars } : {}) }));
  out(`earn ${kind} estimate (${n} sampled TUNE decision points of ${runId || '(no earning tune run yet)'} per model${ref?.userChars ? `, mean user prompt ${Math.round(ref.userChars)} chars` : ', typical prompt size'}): ${lines.join('; ')}`);
  // 2. guards
  const g = llmProviderGuard(e, `earn ${kind}`);
  if (!g.ok) {
    err(g.message);
    return 2;
  }
  const c = confirmGuard(flags.has('yes'), `earn ${kind}`);
  if (!c.ok) {
    err(c.message);
    return 2;
  }
  if (!runId) {
    err('no earning TUNE run to sample from: run `earn tune` first');
    return 1;
  }
  const points: DecisionPoint[] = sampleDecisionPoints(db, runId, n, `earn-${kind}`);
  const sourceOptions = { minDataTs: DEV_MIN_DATA_TS, feeCalibration: baseFeeCalibration() };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const budget = new LlmBudget(db, { dailyCapUsd: numFlag(flags, 'cap', Math.max(1, Math.ceil(n * models.length * 0.05))) });
  const rows: Array<{ model: string; point: DecisionPoint; record: EarnDecisionRecord }> = [];
  for (const m of models) {
    const provider = createProvider(e, kind === 'ab' ? { model: m } : {});
    for (const [i, p] of points.entries()) {
      const rec = await earnDecisionAt(db, p, { provider, budget, anonymize: true, sourceOptions });
      rows.push({ model: m, point: p, record: rec });
      if ((i + 1) % 10 === 0) out(`  ${m}: ${i + 1}/${points.length}`);
    }
  }
  const file = resolve(ROOT, 'data', 'replay', `earn-${kind}-${stamp}.json`);
  writeJson(file, { label: 'REPLAY', kind: `earn-${kind}`, createdAt: new Date().toISOString(), sourceRun: runId, n: points.length, models, rows });
  out(`stored ${file}`);
  return 0;
}

// ───────────────────────────── dispatch ─────────────────────────────

export const EARN_HELP = `  earn tune [--paths 2000] [--jobs 8] [--tag main] [--only i,j] [--collect]   earning grid (24 combos) on TUNE, engine only
  earn validate [--jobs 3] [--keep-full]           top-3 TUNE combos on VALIDATE (check), then freeze the TUNE-best
  earn freeze                                      rewrite config/frozen-earn-params.json from data/replay/tune-earn.json
  earn baselines --window tune|validate|holdout [--holdout]   earning baselines as replay-baseline runs
  earn prompt-dev --n 150 --yes                    guarded LLM prompt work on sampled TUNE points (estimate first)
  earn ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5 --yes   guarded model A/B (estimate first)
  holdout base|earn --holdout [--force-rerun]      frozen base / earning params on the HOLDOUT, engine only (once)
  holdout base|earn --llm --yes --holdout          the same with the configured LLM (estimate first, guarded)`;

export async function runEarnCli(cmd: string, pos: string[], flags: Flags, d: EarnCliDeps): Promise<number> {
  if (cmd === 'holdout') return cmdHoldout(pos, flags, d);
  const sub = pos[0] ?? 'help';
  const rest = pos.slice(1);
  switch (sub) {
    case 'tune':
      return cmdEarnTune(flags, d);
    case 'validate':
      return cmdEarnValidate(flags, d);
    case 'freeze':
      return cmdEarnFreeze(d);
    case 'baselines':
      return cmdEarnBaselines(flags, d);
    case 'prompt-dev':
      return cmdEarnLlmDev('prompt-dev', flags, d);
    case 'ab':
      return cmdEarnLlmDev('ab', flags, d);
    default:
      void rest;
      d.out(EARN_HELP);
      return sub === 'help' ? 0 : 1;
  }
}

