/**
 * Smoke run of the shared agent loop on the REAL mainnet history cache (data/liquidityos.db):
 * hourly cycles over the last N days with the given engine params and the engine-following stub
 * (engine-only baseline). Writes runs/cycles/book_marks/grades rows with mode 'replay-baseline' and
 * label 'smoke', prints a summary, then DELETES those rows (pass --keep to keep them).
 *
 * Usage: npx tsx scripts/loop-smoke.ts [--days 2] [--paths 2000] [--keep]
 */
import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { ROOT } from '../src/config/env.ts';
import { AgentLoop, type CycleSummary } from '../src/core/loop.ts';
import { HistoricalDataSource } from '../src/data/source.ts';
import { DEFAULT_PARAMS } from '../src/engine/evaluate.ts';
import { DEFAULT_POLICY } from '../src/policy/config.ts';
import { migrate } from '../src/store/db.ts';

const arg = (name: string, def: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? Number(process.argv[i + 1]) : Number.NaN;
  return Number.isFinite(v) ? v : def;
};
const days = arg('days', 2);
const paths = arg('paths', DEFAULT_PARAMS.paths);
const keep = process.argv.includes('--keep');

const db = new Database(resolve(ROOT, 'data', 'liquidityos.db'));
db.pragma('journal_mode = WAL');
migrate(db); // no-op at the current schema version

const maxEnd = (db.prepare(`SELECT MAX(end_ts) AS m FROM candles WHERE pool = 'v2:9' AND interval = 'FIVEMIN'`).get() as { m: number }).m;
const end = Math.floor(maxEnd / 3600) * 3600;
const start = end - days * 86_400;
const runId = `smoke-${start}`;
const iso = (t: number) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

function cleanup(): void {
  db.transaction(() => {
    for (const t of ['grades', 'book_marks', 'cycles']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
    db.prepare(`DELETE FROM runs WHERE id = ? AND mode = 'replay-baseline' AND label = 'smoke'`).run(runId);
  })();
}

cleanup(); // a previous aborted smoke run with the same id
const t0 = performance.now();
const source = new HistoricalDataSource(db, { now: start });
source.reload();
const loadMs = performance.now() - t0;
const loop = AgentLoop.create({
  db,
  source,
  runId,
  mode: 'replay-baseline',
  label: 'smoke',
  params: { ...DEFAULT_PARAMS, paths },
  policy: DEFAULT_POLICY,
  decider: { provider: new StubProvider(), anonymize: true },
  hooks: { log: (m) => console.log(m) },
});

console.log(`history loaded in ${(loadMs / 1000).toFixed(1)} s; window ${iso(start)} → ${iso(end)} (${days} d), paths ${paths}, horizon ${DEFAULT_PARAMS.horizonSteps} steps`);
const tRun = performance.now();
let cycles: CycleSummary[] = [];
try {
  cycles = await loop.runWindow(start, end, 300, (c) => {
    if (c.action === 'EXECUTE' || c.kind === 'early' || c.seq % 12 === 1) {
      console.log(
        `#${c.seq} ${iso(c.ts)} ${c.kind} S=${c.S.toFixed(5)} rec=${c.recommendation} best=${c.engineBestId} → ${c.action} ${c.chosen} [${c.policy}] trig=${c.triggers.join('+') || '-'} nav=${c.navUsd.toFixed(2)} vsHold=${c.excessVsHoldUsd.toFixed(2)} vsUnm=${c.excessVsUnmanagedUsd.toFixed(2)} ${c.durationMs.toFixed(0)}ms`,
      );
    }
  });
  const report = loop.finish() as ReturnType<AgentLoop['report']>;
  const runMs = performance.now() - tRun;
  const dur = cycles.map((c) => c.durationMs).sort((a, b) => a - b);
  const med = dur[Math.floor(dur.length / 2)] ?? 0;
  const last = cycles.at(-1);
  console.log('\n== summary ==');
  console.log(`cycles ${cycles.length} (scheduled ${cycles.filter((c) => c.kind === 'scheduled').length}, early ${cycles.filter((c) => c.kind === 'early').length}); total ${(runMs / 1000).toFixed(1)} s incl. checks + grading`);
  console.log(`wall per cycle: mean ${(dur.reduce((a, b) => a + b, 0) / Math.max(1, dur.length)).toFixed(0)} ms, median ${med.toFixed(0)} ms, max ${(dur.at(-1) ?? 0).toFixed(0)} ms`);
  console.log(`engine recommendation: SWITCH ${cycles.filter((c) => c.recommendation === 'SWITCH').length}, HOLD ${cycles.filter((c) => c.recommendation === 'HOLD').length}, no-evaluation ${cycles.filter((c) => c.recommendation === null).length}`);
  console.log(`applied: EXECUTE ${cycles.filter((c) => c.action === 'EXECUTE').length}, HOLD ${cycles.filter((c) => c.action === 'HOLD').length}; blocked ${cycles.filter((c) => c.blockedBy).length}; triggered ${cycles.filter((c) => c.triggered).length}`);
  if (last) {
    console.log(`final ${iso(last.ts)}: NAV $${last.navUsd.toFixed(2)} | hold $${last.holdNavUsd.toFixed(2)} | unmanaged $${last.unmanagedNavUsd.toFixed(2)} | vs hold ${last.excessVsHoldUsd.toFixed(2)} | vs unmanaged ${last.excessVsUnmanagedUsd.toFixed(2)} | fees $${last.feesUsd.toFixed(2)} | costs $${last.costsUsd.toFixed(2)} | inRange ${String(last.inRange)}`);
  }
  console.log(`graded ${report.graded}; time in range ${report.timeInRange === null ? 'n/a' : (report.timeInRange * 100).toFixed(0) + '%'}; max drawdown $${report.maxDrawdownUsd?.toFixed(2)}`);
  if (report.calibration) {
    const c = report.calibration;
    console.log(`calibration: mean regret $${c.meanRegret.toFixed(2)}, within 90% band ${(c.pctWithinForecast90 * 100).toFixed(0)}% (n=${c.nWithForecast}), mean chosen rel ${c.meanChosenRel.toFixed(2)} vs hold rel ${c.meanHoldRel.toFixed(2)}, exit Brier ${c.brierScore.toFixed(3)} (n=${c.nExit})`);
  }
  const ex = cycles.find((c) => c.action === 'EXECUTE') ?? cycles[Math.floor(cycles.length / 2)];
  if (ex) console.log('\nexample cycle summary:\n' + JSON.stringify(ex, null, 2));
} catch (e) {
  loop.fail(e);
  throw e;
} finally {
  if (!keep) {
    cleanup();
    console.log(`\nsmoke rows for ${runId} deleted`);
  }
}
