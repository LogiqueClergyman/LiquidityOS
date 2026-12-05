/**
 * Diagnostic: re-run selected TUNE grid combos with the CURRENT engine/data code on a private copy of the
 * history cache (never writes to data/liquidityos.db), then print the pooled fee cross-check, the factor
 * decomposition of the chosen candidates and the band calibration — the same numbers REPLAY_RESULTS.md
 * reports for the stored tune-main-* runs. TUNE only (the copy is used for TUNE windows only).
 *
 *   npx tsx scripts/diag-replay-tune.ts [combos=0,17] [paths=2000] [feeCal=1] [tag=diag]
 *     DIAG_DB=<path> (default: $TMPDIR/liquidityos-diag.db; created from the main DB's history tables)
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { loadSwaps } from '../src/data/history.ts';
import { HistoricalDataSource } from '../src/data/source.ts';
import { targetStateFor } from '../src/engine/candidates.ts';
import { toRawL } from '../src/engine/clmm.ts';
import type { BookState, CostModel, EngineParams, Evaluation } from '../src/engine/contract.ts';
import { pathSetFor } from '../src/engine/evaluate.ts';
import { liquidityLookup } from '../src/engine/simulate.ts';
import { swapInputUsd, tickInRange, v2TickRange } from '../src/engine/valuation.ts';
import type { DecisionGrade } from '../src/grading/grade.ts';
import { feeRatio } from '../src/replay/metrics.ts';
import { candidateForecasts, runGrades, runReplay } from '../src/replay/run.ts';
import { comboParams, tuneGrid } from '../src/replay/tune.ts';
import { replayWindows } from '../src/replay/windows.ts';
import { migrate, type DB } from '../src/store/db.ts';

const combos = (process.argv[2] ?? '0,17').split(',').map(Number);
const paths = Number(process.argv[3] ?? 2000);
const feeCal = Number(process.argv[4] ?? 1);
const tag = process.argv[5] ?? 'diag';
const file = process.env.DIAG_DB ?? resolve(tmpdir(), 'liquidityos-diag.db');

function openCopy(): DB {
  const fresh = !existsSync(file);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  migrate(db);
  if (fresh) {
    db.exec(`ATTACH DATABASE '${resolve('data/liquidityos.db')}' AS src`);
    for (const t of ['candles', 'swaps', 'pool_state_hourly']) db.exec(`INSERT INTO main.${t} SELECT * FROM src.${t}`);
    db.exec('DETACH DATABASE src');
    console.log(`created ${file} from the history tables`);
  }
  return db;
}

const db = openCopy();
const w = replayWindows(db).tune;
for (const idx of combos) {
  const combo = tuneGrid().find((c) => c.index === idx);
  if (!combo) throw new Error(`unknown combo ${idx}`);
  const runId = `${tag}-c${String(idx).padStart(2, '0')}`;
  const t0 = performance.now();
  const rep = await runReplay({
    db,
    window: w,
    mode: 'replay-tune',
    params: comboParams(combo, undefined, paths),
    feeCalibration: feeCal,
    provider: new StubProvider(),
    anonymize: true,
    heartbeatSec: 0,
    runId,
    replace: true,
    includeBaselines: false,
    progressEvery: 336,
    log: (m) => console.log(m),
  });
  const m = rep.strategies[rep.agentKey]!;
  console.log(`\n${runId} (combo #${idx}, paths ${paths}, feeCal ${feeCal}): ${((performance.now() - t0) / 1000).toFixed(0)} s, objective ${rep.objectiveUsdPerDay.toFixed(3)} $/day, vs hold ${m.excessVsHoldUsd.toFixed(2)}, fees ${m.feesUsd.toFixed(2)}, switches ${m.switches}, TIR ${(m.timeInRangeShare * 100).toFixed(0)}%`);
  const { fees } = runGrades(db, runId);
  const fr = feeRatio(fees);
  console.log(`  fees realized/forecast (chosen, pooled) ${fr.ratio.toFixed(3)} over ${fr.n} decisions ($${fr.realizedUsd.toFixed(0)} vs $${fr.forecastUsd.toFixed(0)})`);
  const c = rep.calibration;
  if (c) console.log(`  chosen: inside 5–95% ${(c.pctWithinForecast90 * 100).toFixed(1)}% (n=${c.nWithForecast}); non-trivial ${c.nonTrivial ? `${c.nonTrivial.n}, inside ${(c.nonTrivial.pctWithinForecast90 * 100).toFixed(1)}%` : '0'}`);
  const cf = candidateForecasts(db, runId);
  for (const [id, s] of Object.entries(cf)) if (id.startsWith('V2_') && id.endsWith('F100')) console.log(`  ${id.padEnd(14)} n ${s.n} mean f ${s.meanForecastUsd.toFixed(2)} r ${s.meanRealizedUsd.toFixed(2)} in-band ${(s.withinBandShare * 100).toFixed(0)}% below ${(s.belowP05Share * 100).toFixed(0)}% above ${(s.aboveP95Share * 100).toFixed(0)}% meanPct ${s.meanPercentile?.toFixed(3)} fees r/f ${s.feesRealizedOverForecast?.toFixed(3) ?? 'n/a'} (n ${s.nFees})`);
  // factor decomposition of the chosen V2 books
  const src = new HistoricalDataSource(db, { now: w.end + 2 * 86_400, feeCalibration: feeCal });
  src.reload();
  const rows = db.prepare('SELECT g.json, c.ts, c.evaluation_json, c.snapshot_json FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ?').all(runId) as Array<{ json: string; ts: number; evaluation_json: string; snapshot_json: string }>;
  let Vf = 0, Vinf = 0, Shf = 0, Vr = 0, Vinr = 0, Shr = 0, n = 0;
  for (const r of rows) {
    const g = JSON.parse(r.json) as DecisionGrade;
    const ev = JSON.parse(r.evaluation_json) as Evaluation;
    const sc = ev.scores.find((s) => s.candidateId === g.chosenId);
    if (!sc || !(sc.expectedFeesUsd > 0)) continue;
    const snap = JSON.parse(r.snapshot_json) as { book: BookState; params: EngineParams; costs: CostModel; hbarUsd: number };
    const market = src.marketSync(r.ts);
    const cand = ev.candidates.find((x) => x.id === g.chosenId)!;
    const target = sc.targetState ?? (cand.kind === 'HOLD' ? snap.book : targetStateFor(cand, snap.book, market.S, snap.params, snap.costs, snap.hbarUsd).state);
    const v2 = target.v2;
    if (!v2 || !(v2.L > 0)) continue;
    const ps = pathSetFor(market, snap.params, ev.sigma24h, ev.seed);
    const look = liquidityLookup(market.liquidityProfile);
    const lraw = toRawL(v2.L);
    let a = 0, b = 0, cc = 0;
    for (let p = 0; p < ps.paths; p++) for (let q = 0; q < ps.steps; q++) {
      const S = ps.S[p * (ps.steps + 1) + 1 + q]!;
      const v = ps.vol[p * ps.steps + q]!;
      a += v;
      if (S >= v2.Sa && S <= v2.Sb) { b += v; cc += v * lraw / (look(S) + lraw); }
    }
    Vf += a / ps.paths; Vinf += b / ps.paths; Shf += cc / ps.paths;
    const rg = v2TickRange(v2);
    for (const sw of loadSwaps(db, r.ts, r.ts + 86_400)) {
      const v = swapInputUsd(sw);
      Vr += v;
      if (tickInRange(sw.tick, rg)) { Vinr += v; Shr += v * lraw / (Number(sw.liquidity) + lraw); }
    }
    n++;
  }
  const f3 = (x: number) => x.toFixed(3);
  console.log(`  decomposition over ${n} chosen V2 books: volume r/f ${f3(Vr / Vf)}, TIRvw f ${f3(Vinf / Vf)} r ${f3(Vinr / Vr)} (r/f ${f3(Vinr / Vr / (Vinf / Vf))}), share r/f ${f3(Shr / Vinr / (Shf / Vinf))}, calibration ${feeCal} → product ${f3(((Vr / Vf) * (Vinr / Vr / (Vinf / Vf)) * (Shr / Vinr / (Shf / Vinf))) / feeCal)}`);
}
