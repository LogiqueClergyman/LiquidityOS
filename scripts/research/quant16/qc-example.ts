/**
 * research/16 §2 — quick_check worked example on DEV pool 2 and the empirical re-centre rate of a τ-reset (farmer) rule
 * from 5-minute closes vs the GBM renewal rate σ²/(ab) and the realized ledger counts.
 *   npx tsx scripts/research/quant16/qc-example.ts
 */
import { buildInputs } from './inputs.ts';
import { bandLogs, expectedExitTime, lvrCentred, vPerL } from './closed.ts';
import { DAY, DEV_END, DEV_START, ffill, fmt, loadGrid, openDb, TUNE_START, VALIDATE_START } from './lib.ts';
const db = openDb();
// 1) τ-reset re-centre counts on 5-min closes (farmer rule, centre at the close that triggered)
const END = Math.floor(DEV_END / DAY) * DAY;
const P = ffill(loadGrid(db, 'v2:2', TUNE_START, END).P);
let rv1h = 0; for (let i = 12; i < P.length; i += 12) rv1h += Math.log(P[i]! / P[i - 12]!) ** 2;
const days = P.length / 288, s1 = Math.sqrt(rv1h / days);
console.log('τ-reset re-centres per day on 5-min closes (TUNE+VALIDATE) vs GBM renewal 1/E[τ] (σ1h) vs realized ledger (backtest.ts)');
for (const [w, realized] of [[0.005, 16.4 / 7], [0.01, 7.1 / 7], [0.02, 2.7 / 7], [0.05, NaN]] as const) {
  let c = P[0]!, n = 0;
  for (let i = 1; i < P.length; i++) if (P[i]! < c * (1 - w) || P[i]! > c * (1 + w)) { c = P[i]!; n++; }
  const { a, b } = bandLogs(w);
  console.log(`±${w * 100}%: closes ${fmt(n / days, 2)}/day | GBM ${fmt(1 / expectedExitTime(a, b, s1), 2)}/day (σ24h ${fmt(s1 * 100, 2)}%) | ledger ${fmt(realized, 2)}/day`);
}
// 2) quick_check example at two decision times
for (const t of [TUNE_START + 30 * DAY, VALIDATE_START + 20 * DAY]) {
  const b = buildInputs(db, t, { histDays: 30, sigma: 'ewma3d', restUsdc: 1000, restHbar: 0, horizonSteps: 2016 });
  const { S0, R0 } = b.inp;
  const w = 0.01, V = 500;
  const L = V / S0 / vPerL(R0, R0 * (1 - w), R0 * (1 + w));
  const share = b.inp.share(L * 1e7), fshare = b.inp.shareFee(L * 1e7);
  // trailing 7-day mean pool-2 volume
  const g = loadGrid(db, 'v2:2', Math.max(DEV_START, t - 7 * DAY), t);
  const volDay = g.vol.reduce((s, x) => s + x, 0) / 7;
  const sig = b.sigmaR24;
  const lvr = sig * sig * lvrCentred(w);
  const inc = (b.lariUsdPerDayPool * share) / V;
  const fee = (volDay * 0.003 * (5 / 6) * fshare * 0.7) / V;
  // re-centre cost ≈ gas (≈6.7 HBAR) + 0.3% on half the position + impact
  const rcCost = 6.7 * S0 + 0.5 * V * 0.003;
  // empirical τ-reset rate on the trailing 30 days of closes
  const Pt = ffill(loadGrid(db, 'v2:2', Math.max(DEV_START, t - 30 * DAY), t).P);
  let c = Pt[0]!, n = 0;
  for (let i = 1; i < Pt.length; i++) if (Pt[i]! < c * (1 - w) || Pt[i]! > c * (1 + w)) { c = Pt[i]!; n++; }
  const rcDay = n / (Pt.length / 288);
  const { a, b: bb } = bandLogs(w);
  const rcGbm = 1 / expectedExitTime(a, bb, sig);
  const cost = (rcDay * rcCost) / V;
  const net = inc + fee - lvr - cost;
  const breakEvenPoolLari = ((lvr + cost - fee) * V) / share;
  console.log(`\n${new Date(t * 1000).toISOString().slice(0, 10)} pool-2 ±1% $${V}: σ24h(R) ${fmt(sig * 100, 2)}% | share LARI ${fmt(share * 100, 2)}% fees ${fmt(fshare * 100, 2)}% | per unit value per day (bp): LARI ${fmt(inc * 1e4, 1)}, fees(×0.7) ${fmt(fee * 1e4, 1)}, LVR ${fmt(lvr * 1e4, 1)}, re-centre costs ${fmt(cost * 1e4, 1)} (${fmt(rcDay, 2)}/day empirical vs ${fmt(rcGbm, 2)} GBM) → net ${fmt(net * 1e4, 1)} bp/day ($${fmt(net * V * 7)}/wk) | break-even pool LARI $${fmt(breakEvenPoolLari, 0)}/day vs current $${fmt(b.lariUsdPerDayPool, 0)}/day (${fmt((b.lariUsdPerDayPool / breakEvenPoolLari), 1)}× cover)`);
}
