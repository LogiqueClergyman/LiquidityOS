/**
 * Research 09 — the engine's own forecasts (cycles.evaluation_json scores[]) vs realized outcomes
 * (grades.json perCandidate and this study's fresh-position outcomes), DEV window only.
 *   npx tsx scripts/research/engine-forecast.ts
 *
 * Runs: tune-main-c00 (develop, 2026-09-12 → 11-04) and test-engine-only (validate, 11-04 → 12-04). In both
 * the book is idle tokens after the first cycle, so every forecast is "deploy from idle tokens" (costs incl.).
 * Caveat: the stored evaluations used 30 days of hourly returns for σ, which reach before 2026-09-05 for
 * decisions before 2026-10-05; only the stored forecast values are read here, never pre-DEV market data.
 */
import {
  DEV_END,
  DEV_START,
  type DataRow,
  blockBootstrapIndices,
  bootCI,
  fmt,
  isDevelop,
  isValidate,
  loadDataset,
  mean,
  openDb,
  pick,
  spearman,
} from './lib.ts';

interface Score {
  candidateId: string;
  feasible: boolean;
  meanRelPnlUsd: number | null;
  expectedFeesUsd?: number;
}
const rows = loadDataset();
const byH = new Map(rows.map((r) => [r.h, r]));
const db = openDb();

for (const [run, inPeriod, label] of [
  ['tune-main-c00', isDevelop, 'develop'],
  ['test-engine-only', isValidate, 'validate'],
] as const) {
  const recs = db
    .prepare(
      `SELECT c.ts ts, c.evaluation_json e, g.json j FROM grades g JOIN cycles c ON c.id = g.cycle_id
       WHERE g.run_id = ? AND c.ts >= ? AND c.ts <= ? ORDER BY c.ts`,
    )
    .all(run, DEV_START, DEV_END) as Array<{ ts: number; e: string; j: string }>;
  for (const r of recs) if (r.ts < DEV_START || r.ts > DEV_END) throw new Error('DATA DISCIPLINE: cycle outside DEV');
  console.log(`\n== ${run} (${label}): ${recs.length} graded cycles`);
  for (const [cid, w] of [
    ['V2_W5_F100', '5'],
    ['V2_W20_F100', '20'],
  ] as const) {
    const fc: number[] = [];
    const fcFees: number[] = [];
    const sig: number[] = [];
    const realGrade: number[] = [];
    const realMine: number[] = [];
    const feesMine: number[] = [];
    const used: DataRow[] = [];
    for (const r of recs) {
      const d = byH.get(r.ts);
      if (!d || !inPeriod(d.h)) continue;
      const ev = JSON.parse(r.e) as { scores: Score[]; sigma24h: number };
      const g = JSON.parse(r.j) as { perCandidate: Record<string, number> };
      const s = ev.scores.find((x) => x.candidateId === cid);
      const real = g.perCandidate[cid];
      if (!s || !s.feasible || s.meanRelPnlUsd === null || real === undefined) continue;
      fc.push(s.meanRelPnlUsd);
      fcFees.push(s.expectedFeesUsd ?? NaN);
      sig.push(ev.sigma24h);
      realGrade.push(real);
      realMine.push(d.out[w]!.excess);
      feesMine.push(d.out[w]!.fees);
      used.push(d);
    }
    const bs = blockBootstrapIndices(fc.length, 48, 1000, 5);
    const ci = (a: number[], b: number[]) => {
      const [lo, hi] = bootCI((ix) => spearman(pick(a, ix), pick(b, ix)), bs);
      return `${fmt(spearman(a, b))} [${fmt(lo)}, ${fmt(hi)}]`;
    };
    console.log(
      `${cid}: n=${fc.length}; mean forecast ${fmt(mean(fc))}, mean realized (grade, costs incl., vs book tokens) ${fmt(mean(realGrade))}, mean realized (fresh, no costs) ${fmt(mean(realMine))}`,
    );
    console.log(`  ρ(forecast, grade realized) ${ci(fc, realGrade)}; ρ(forecast, fresh realized) ${ci(fc, realMine)}; ρ(grade realized, fresh realized) ${fmt(spearman(realGrade, realMine))}`);
    console.log(`  fee forecast vs realized fees: ρ ${ci(fcFees, feesMine)}, mean ${fmt(mean(fcFees))} vs ${fmt(mean(feesMine))}`);
    console.log(`  stored engine σ vs DEV-only recomputed engine σ: ρ ${fmt(spearman(sig, used.map((d) => d.f.engSigma!)))}, mean ${(100 * mean(sig)).toFixed(2)}% vs ${(100 * mean(used.map((d) => d.f.engSigma!))).toFixed(2)}%; stored σ vs realized next-24h σ: ρ ${fmt(spearman(sig, used.map((d) => d.oracle.rvFwd!)))}`);
    // top-decile forecast hours
    const idx = fc.map((_, i) => i).sort((a, b) => fc[b]! - fc[a]!);
    const top = idx.slice(0, Math.floor(fc.length / 5));
    const bot = idx.slice(-Math.floor(fc.length / 5));
    console.log(`  top-quintile forecast hours: realized fresh ${fmt(mean(top.map((i) => realMine[i]!)))} vs bottom quintile ${fmt(mean(bot.map((i) => realMine[i]!)))}`);
  }
}
db.close();
