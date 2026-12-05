// pool-2 candle volume_usd vs swap notional (HBAR leg × S) on DEV
import { openDb, DEV_START, loadGrid, loadSwaps, ffill, DAY, fmt } from './lib.ts';
const db = openDb();
const a = DEV_START, b = DEV_START + 90 * DAY;
const g = loadGrid(db, 'v2:2', a, b);
const gs = ffill(loadGrid(db, 'v2:9', a, b).P);
let cv = 0; for (const v of g.vol) cv += v;
const sw = loadSwaps(db, 'v2:2', a, b);
let sv = 0, sin = 0;
for (const s of sw) {
  const i = Math.min(gs.length - 1, Math.max(0, Math.floor((s.ts - g.t0) / 300)));
  const S = gs[i]!;
  sv += Math.abs(s.amount1) / 1e8 * S;              // HBAR leg (8 dp), USD
  if (s.amount1 > 0) sin += s.amount1 / 1e8 * S; else sin += (s.amount0 / 1e6) * (Math.abs(s.amount1) / Math.max(1, Math.abs(s.amount0))) * 0; // input-side only when HBAR in
}
// input notional: amount positive side; SAUCE (6dp) in when amount0>0 → value via price at swap = |amount1|/amount0... approximate with HBAR leg
console.log('candle volume_usd sum', fmt(cv, 0), ' swap |HBAR leg| USD sum', fmt(sv, 0), ' ratio', fmt(cv / sv, 3), ' swaps', sw.length);
