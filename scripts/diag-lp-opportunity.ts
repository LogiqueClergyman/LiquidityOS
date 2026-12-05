/**
 * Diagnostic: did any LP candidate pay over the next 24 h, and could the engine have known?
 * For each graded cycle of a replay run, compares every candidate's forecast mean relative PnL
 * (vs holding the book's tokens at decision time, after costs) with its realized value on the
 * same 24 h path. Read-only.
 *   npx tsx scripts/diag-lp-opportunity.ts <runId> [<runId> ...]
 */
import Database from 'better-sqlite3';

const runs = process.argv.slice(2);
if (runs.length === 0) runs.push('tune-main-c00', 'test-engine-only');
const db = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });

interface Score { candidateId: string; feasible: boolean; meanRelPnlUsd: number | null; score: number | null }
const IDS = ['V1_FULL_F100', 'V2_W2_F100', 'V2_W5_F100', 'V2_W10_F100', 'V2_W20_F100', 'V2_W20_F50', 'V2_RO_BUY_F100', 'V2_RO_SELL_F100'];

function corr(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let c = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] as number) - ma, db_ = (b[i] as number) - mb;
    c += da * db_; va += da * da; vb += db_ * db_;
  }
  return c / Math.sqrt(va * vb);
}
const f = (x: number, d = 2) => (x >= 0 ? '+' : '') + x.toFixed(d);

for (const run of runs) {
  const rows = db
    .prepare(`SELECT c.evaluation_json e, g.json j FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ? ORDER BY c.ts`)
    .all(run) as Array<{ e: string; j: string }>;
  console.log(`\n== ${run}: ${rows.length} graded hours (24 h outcomes vs holding the book's tokens, after costs, USD on a $2,000 book)`);
  console.log('candidate          fcst mean  real mean  real>0   fcst>0  corr(f,r)  real mean | top-10% fcst hours');
  for (const id of IDS) {
    const fc: number[] = [];
    const re: number[] = [];
    for (const r of rows) {
      const ev = JSON.parse(r.e) as { scores: Score[] };
      const g = JSON.parse(r.j) as { perCandidate: Record<string, number> };
      const s = ev.scores.find((x) => x.candidateId === id);
      const real = g.perCandidate[id];
      if (!s || !s.feasible || s.meanRelPnlUsd === null || real === undefined || real === null) continue;
      fc.push(s.meanRelPnlUsd);
      re.push(real);
    }
    if (fc.length < 10) continue;
    const n = fc.length;
    const idx = fc.map((_, i) => i).sort((a, b) => (fc[b] as number) - (fc[a] as number)).slice(0, Math.max(1, Math.floor(n / 10)));
    const topReal = idx.reduce((s, i) => s + (re[i] as number), 0) / idx.length;
    const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    console.log(
      `${id.padEnd(17)} ${f(mean(fc)).padStart(9)} ${f(mean(re)).padStart(10)} ${(((100 * re.filter((x) => x > 0).length) / n).toFixed(0) + '%').padStart(7)} ${(((100 * fc.filter((x) => x > 0).length) / n).toFixed(0) + '%').padStart(8)} ${corr(fc, re).toFixed(2).padStart(10)} ${f(topReal).padStart(10)}`,
    );
  }
}
