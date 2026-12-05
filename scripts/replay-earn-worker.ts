/**
 * Child process of the EARNING-MODE replay grid (spawned by `npx tsx scripts/replay.ts earn tune|validate`): ONE
 * engine-only earning replay of one grid combo on TUNE or VALIDATE. Kept apart from scripts/replay.ts so a worker
 * loads only the runner, the grid and the loop (not the CLI / report writers). REPLAY, never "profit".
 *
 *   npx tsx scripts/replay-earn-worker.ts tune --combo <i> [--tag main] [--paths 2000]
 *   npx tsx scripts/replay-earn-worker.ts validate --combo <i> [--tag main] [--paths 2000] [--keep-full]
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { ROOT } from '../src/config/env.ts';
import { openDb } from '../src/store/db.ts';
import { runEarnReplay } from '../src/replay/run-earn.ts';
import { EARN_FROZEN_CALL_POLICY, EARN_TUNE_CALL_POLICY, earnComboLabel, earnComboParams, earnComboRunId, earnTuneGrid, earnValidateRunId } from '../src/replay/tune-earn.ts';
import { DEV_MIN_DATA_TS, TUNE, VALIDATE } from '../src/replay/windows.ts';

/** The frozen base fee calibration (config/frozen-params.json; 1 when absent). */
export function baseFeeCalibration(): number {
  const f = resolve(ROOT, 'config', 'frozen-params.json');
  if (!existsSync(f)) return 1;
  const j = JSON.parse(readFileSync(f, 'utf8')) as { feeCalibration?: number };
  return typeof j.feeCalibration === 'number' && j.feeCalibration > 0 ? j.feeCalibration : 1;
}

function flag(argv: readonly string[], k: string, def: string): string {
  const i = argv.indexOf(`--${k}`);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v !== undefined && !v.startsWith('--') ? v : def;
}

export async function earnWorker(argv: readonly string[], out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const [kind] = argv;
  if (kind !== 'tune' && kind !== 'validate') {
    out('usage: replay-earn-worker.ts tune|validate --combo <i> [--tag main] [--paths 2000] [--keep-full]');
    return 1;
  }
  const idx = Number(flag(argv, 'combo', '-1'));
  const combo = earnTuneGrid().find((c) => c.index === idx);
  if (!combo) throw new Error(`earn worker: unknown combo ${idx}`);
  const tag = flag(argv, 'tag', 'main');
  const paths = Number(flag(argv, 'paths', '2000'));
  const db = openDb();
  db.pragma('busy_timeout = 60000');
  const tune = kind === 'tune';
  const window = tune ? { name: TUNE.name, start: TUNE.start, end: TUNE.end } : { name: VALIDATE.name, start: VALIDATE.start, end: VALIDATE.end };
  const rep = await runEarnReplay({
    db,
    window,
    mode: tune ? 'replay-tune' : 'replay-test',
    params: earnComboParams(combo, paths),
    provider: new StubProvider(),
    anonymize: true,
    callPolicy: tune ? EARN_TUNE_CALL_POLICY : EARN_FROZEN_CALL_POLICY,
    label: `${tune ? 'EARN TUNE' : 'EARN VALIDATE (check, not a selection)'} ${tag} ${earnComboLabel(combo)}`,
    runId: tune ? earnComboRunId(tag, combo.index) : earnValidateRunId(tag, combo.index),
    replace: true,
    minDataTs: DEV_MIN_DATA_TS,
    feeCalibration: baseFeeCalibration(),
    // TUNE: the farmer / static baselines are computed once by the parent (identical for every combo)
    includeBaselines: !tune,
    compact: tune || !argv.includes('--keep-full'),
    progressEvery: 336,
    log: out,
    extra: { tuneTag: tag, tuneComboIndex: combo.index, combo },
  });
  const m = rep.strategies[rep.agentKey];
  out(
    `done ${earnComboLabel(combo)} on ${window.name}: objective ${rep.objectiveUsdPerDay.toFixed(3)} $/day, vs hold ${m?.excessVsHoldUsd.toFixed(2)}, switches ${m?.switches}, deploy ${(rep.deployValueShare * 100).toFixed(0)}%, ${rep.cycles} cycles, ${rep.runtimeSec.toFixed(0)} s`,
  );
  return 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  earnWorker(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exitCode = 1;
    },
  );
}
