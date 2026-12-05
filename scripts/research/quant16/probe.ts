import { openDb, DEV_START, loadGrid, loadIncentives, loadSwaps, iso } from './lib.ts';
const db = openDb();
for (const p of ['v2:9', 'v2:2', 'v1:156', 'v1:160']) {
  const r = db.prepare("SELECT count(*) n, min(start_ts) a, max(start_ts) b FROM candles WHERE pool=? AND interval='FIVEMIN' AND start_ts >= ?").get(p, DEV_START) as any;
  console.log(p, 'FIVEMIN', r.n, iso(r.a), iso(r.b));
}
for (const p of ['v2:9', 'v2:2']) {
  const r = db.prepare("SELECT count(*) n, min(ts) a, max(ts) b FROM swaps WHERE pool=? AND ts >= ?").get(p, DEV_START) as any;
  console.log(p, 'swaps', r.n, iso(r.a), iso(r.b));
}
const inc = loadIncentives(db, 'v2:2', DEV_START, 1.8e9);
for (const x of inc) console.log(x.program, x.epoch, iso(x.start), iso(x.end), x.token, x.rate.toFixed(5), x.quality);
const inc9 = loadIncentives(db, 'v2:9', DEV_START, 1.8e9);
console.log('v2:9 rows', inc9.length);
const g = loadGrid(db, 'v2:2', DEV_START, DEV_START + 7 * 86400);
let nan = 0; for (const x of g.P) if (!Number.isFinite(x)) nan++;
console.log('p2 grid first week', g.n, 'nan', nan, g.P.slice(0, 5));
const sw = loadSwaps(db, 'v2:2', DEV_START, DEV_START + 86400);
console.log('p2 swaps day1', sw.length, sw[0]);
