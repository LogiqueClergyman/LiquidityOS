/**
 * Diagnostic: composition of the pooled "fees realized / forecast" cross-check over the TUNE runs
 * (chosen candidate per graded decision). Read-only.
 *   npx tsx scripts/diag-fee-pairs.ts [runPrefix=tune-main-]
 */
import Database from 'better-sqlite3';
import type { Evaluation } from '../src/engine/contract.ts';
import type { DecisionGrade } from '../src/grading/grade.ts';

const prefix = process.argv[2] ?? 'tune-main-';
const db = new Database('data/liquidityos.db', { readonly: true });
const rows = db
  .prepare(`SELECT g.run_id, g.json, c.ts, c.s, c.action, c.chosen, c.evaluation_json, c.snapshot_json FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id LIKE ? ORDER BY g.run_id, c.ts`)
  .all(`${prefix}%`) as Array<{ run_id: string; json: string; ts: number; s: number; action: string; chosen: string; evaluation_json: string; snapshot_json: string }>;

type Acc = { n: number; f: number; r: number; tir: number; nTir: number };
const by = new Map<string, Acc>();
const add = (k: string, f: number, r: number, tir?: number) => {
  const a = by.get(k) ?? { n: 0, f: 0, r: 0, tir: 0, nTir: 0 };
  a.n++;
  a.f += f;
  a.r += r;
  if (tir !== undefined && Number.isFinite(tir)) {
    a.tir += tir;
    a.nTir++;
  }
  by.set(k, a);
};
for (const row of rows) {
  const g = JSON.parse(row.json) as DecisionGrade;
  const ev = JSON.parse(row.evaluation_json) as Evaluation;
  const sc = ev.scores.find((s) => s.candidateId === g.chosenId);
  if (!sc || !Number.isFinite(sc.expectedFeesUsd) || !(sc.expectedFeesUsd > 0) || !Number.isFinite(g.chosenFeesUsd)) continue;
  const book = (JSON.parse(row.snapshot_json) as { book?: { v2?: { Sa: number; Sb: number; L: number } } }).book;
  const v2 = sc.targetState?.v2 ?? (g.chosenId === 'HOLD' ? book?.v2 : undefined);
  const where = g.chosenId.startsWith('V2_RO_SELL') ? 'S<Sa' : g.chosenId.startsWith('V2_RO_BUY') ? 'S>Sb' : g.chosenId.startsWith('V2_W') ? 'in' : !v2 ? 'noV2' : row.s < v2.Sa ? 'S<Sa' : row.s > v2.Sb ? 'S>Sb' : 'in';
  const kind = g.chosenId === 'HOLD' ? `HOLD(${where})` : `${g.chosenId.replace(/_F\d+$/, '')}(${where})`;
  add('ALL', sc.expectedFeesUsd, g.chosenFeesUsd, sc.timeInRange);
  add(kind, sc.expectedFeesUsd, g.chosenFeesUsd, sc.timeInRange);
  add(`action=${row.action}`, sc.expectedFeesUsd, g.chosenFeesUsd);
}
const out = [...by.entries()].sort((a, b) => b[1].f - a[1].f);
console.log('key'.padEnd(28), 'n'.padStart(6), 'forecast$'.padStart(10), 'realized$'.padStart(10), 'ratio'.padStart(7), 'meanTIR'.padStart(8));
for (const [k, a] of out) console.log(k.padEnd(28), String(a.n).padStart(6), a.f.toFixed(0).padStart(10), a.r.toFixed(0).padStart(10), (a.r / a.f).toFixed(3).padStart(7), (a.nTir ? a.tir / a.nTir : NaN).toFixed(3).padStart(8));
