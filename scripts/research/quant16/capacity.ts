/**
 * research/16 §5 — capacity: our LARI/fee share ℓ/(L+ℓ) vs position size given competitors' active liquidity read from
 * pool-2 swaps (post-swap active L, time-weighted between swaps), per DEV week; marginal incentive per extra $1,000;
 * the size where marginal (LARI + fees − LVR − costs) falls below a marginal risk charge.
 *   npx tsx scripts/research/quant16/capacity.ts
 */
import { lvrCentred, vPerL } from './closed.ts';
import { DAY, DEV_END, DEV_START, TUNE_START, ffill, fmt, loadGrid, loadIncentives, loadSwaps, openDb, quantile } from './lib.ts';

const db = openDb();
const END = Math.floor(DEV_END / DAY) * DAY;
const SAUCE = '0.0.731861';
const sizes = [250, 500, 1000, 2000, 5000, 10000, 25000];
const w = 0.01;

console.log('=== Pool-2 active L at the current tick (post-swap L, time-weighted) and LARI, per DEV week ===');
console.log('week | L p10 / p50 / p90 (raw, e14) | tw-mean L | LARI pool $/day | ' + sizes.map((v) => `$${v}`).join(' | ') + '  (LARI $/day at ±1%, in range 100%)');
const rows: Array<{ wk: number; Ls: number[]; dts: number[]; lariUsd: number; R: number; S: number; volUsdDay: number; sig: number }> = [];
for (let a = TUNE_START - 7 * DAY; a + 7 * DAY <= END; a += 7 * DAY) {
  const b = a + 7 * DAY;
  const sw = loadSwaps(db, 'v2:2', a, b);
  const Ls: number[] = [], dts: number[] = [];
  for (let i = 0; i < sw.length; i++) {
    const end = i + 1 < sw.length ? sw[i + 1]!.ts : b;
    if (sw[i]!.liq > 0) {
      Ls.push(sw[i]!.liq);
      dts.push(end - sw[i]!.ts);
    }
  }
  const gR = loadGrid(db, 'v2:2', a, b), gS = loadGrid(db, 'v2:9', a, b);
  const PR = ffill(gR.P), PS = ffill(gS.P);
  const R = PR.reduce((s, x) => s + x, 0) / PR.length, S = PS.reduce((s, x) => s + x, 0) / PS.length;
  const volUsdDay = gR.vol.reduce((s, x) => s + x, 0) / 7;
  let rv = 0;
  for (let i = 12; i < PR.length; i += 12) rv += Math.log(PR[i]! / PR[i - 12]!) ** 2;
  const sig = Math.sqrt(rv / 7);
  const inc = loadIncentives(db, 'v2:2', a, b).filter((x) => x.program === 'lari');
  let sauce = 0, hbar = 0, tot = 0;
  for (const x of inc) {
    const ov = Math.max(0, Math.min(b, x.end) - Math.max(a, x.start));
    if (x.token === SAUCE) sauce += x.rate * ov;
    else hbar += x.rate * ov;
    tot = 1;
  }
  const lariUsd = ((sauce * R * S + hbar * S) / 7) * (tot ? 1 : 0);
  rows.push({ wk: a, Ls, dts, lariUsd, R, S, volUsdDay, sig });
  const sorted = Float64Array.from(Ls).sort();
  const W = dts.reduce((s, x) => s + x, 0);
  const twL = Ls.reduce((s, L, i) => s + L * dts[i]!, 0) / W;
  const shareAt = (V: number) => {
    const Lh = V / S / vPerL(R, R * (1 - w), R * (1 + w));
    const l = Lh * 1e7;
    return Ls.reduce((s, L, i) => s + (dts[i]! * l) / (L + l), 0) / W;
  };
  console.log(`${new Date(a * 1000).toISOString().slice(0, 10)} | ${fmt(quantile(sorted, 0.1) / 1e14, 1)} / ${fmt(quantile(sorted, 0.5) / 1e14, 1)} / ${fmt(quantile(sorted, 0.9) / 1e14, 1)} | ${fmt(twL / 1e14, 1)} | ${fmt(lariUsd, 0)} | ${sizes.map((v) => `${fmt(lariUsd * shareAt(v), 2)} (${fmt(shareAt(v) * 100, 0)}%)`).join(' | ')}`);
}

console.log('\n=== Marginal economics per extra $1,000 (pooled DEV weeks; ±1% farmer; $/day) ===');
console.log('size | LARI $/day | marginal LARI per +$1k | fees $/day | marginal fees | LVR $/day | re-centre cost $/day | net $/day | marginal net per +$1k | net bp/day');
for (const V of sizes) {
  let lari = 0, fee = 0, lvr = 0, cost = 0, mL = 0, mF = 0, mLvr = 0, mC = 0;
  for (const r of rows) {
    const W = r.dts.reduce((s, x) => s + x, 0);
    const lOf = (v: number) => (v / r.S / vPerL(r.R, r.R * (1 - w), r.R * (1 + w))) * 1e7;
    const shareAt = (v: number) => r.Ls.reduce((s, L, i) => s + (r.dts[i]! * lOf(v)) / (L + lOf(v)), 0) / W;
    const recDay = 1.0; // empirical farmer re-centres per day at ±1% (realized 7.1/week)
    const costAt = (v: number) => recDay * (6.7 * r.S + 0.5 * v * 0.003 + 0.5 * v * (((0.5 * v) / r.S / r.R) * Math.sqrt(r.R)) / (r.Ls.reduce((s, L, i) => s + L * r.dts[i]!, 0) / W / 1e7));
    const one = (v: number) => ({ lari: r.lariUsd * shareAt(v), fee: r.volUsdDay * 0.003 * (5 / 6) * shareAt(v) * 0.7, lvr: r.sig * r.sig * lvrCentred(w) * v, cost: costAt(v) });
    const x = one(V), y = one(V + 1000);
    lari += x.lari; fee += x.fee; lvr += x.lvr; cost += x.cost;
    mL += y.lari - x.lari; mF += y.fee - x.fee; mLvr += y.lvr - x.lvr; mC += y.cost - x.cost;
  }
  const n = rows.length;
  const net = (lari + fee - lvr - cost) / n;
  console.log(`$${V} | ${fmt(lari / n)} | ${fmt(mL / n)} | ${fmt(fee / n)} | ${fmt(mF / n)} | ${fmt(lvr / n)} | ${fmt(cost / n)} | ${fmt(net)} | ${fmt((mL + mF - mLvr - mC) / n)} | ${fmt((net / V) * 1e4, 1)}`);
}
const st = db.prepare("SELECT count(*) n FROM pool_state_hourly WHERE pool = 'v2:2' AND ts >= ?").get(DEV_START) as { n: number };
console.log(`\npool_state_hourly rows for v2:2 on DEV: ${st.n}`);
