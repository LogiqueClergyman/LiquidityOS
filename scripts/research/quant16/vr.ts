/**
 * research/16 — variance-ratio profile of S and R on DEV: VR(q) = Var(q-hour overlapping sums) / (q·Var(1 h)),
 * demeaned, per period and per 2-week block (stability), plus the same VR for paths from the circular block bootstrap
 * with block lengths 1 h / 4 h / 12 h / 24 h (what each block length reproduces).
 *   npx tsx scripts/research/quant16/vr.ts
 */
import { DAY, DEV_END, DEV_START, TUNE_START, VALIDATE_START, ffill, fmt, loadGrid, openDb, rng } from './lib.ts';

const db = openDb();
const END = Math.floor(DEV_END / DAY) * DAY;
const qs = [1, 2, 4, 8, 12, 24, 48, 72, 168];

function hourlyReturns(pool: string, from: number, to: number): Float64Array {
  const g = loadGrid(db, pool, from, to);
  const P = ffill(g.P);
  const n = Math.floor(P.length / 12);
  const r = new Float64Array(n - 1);
  for (let i = 1; i < n; i++) r[i - 1] = Math.log((P[i * 12 + 11] as number) / (P[(i - 1) * 12 + 11] as number));
  return r;
}

export function vr(r: ArrayLike<number>, q: number): number {
  const n = r.length;
  let mu = 0;
  for (let i = 0; i < n; i++) mu += r[i] as number;
  mu /= n;
  let v1 = 0;
  for (let i = 0; i < n; i++) v1 += ((r[i] as number) - mu) ** 2;
  v1 /= n;
  let s = 0;
  for (let i = 0; i < q; i++) s += (r[i] as number) - mu;
  let vq = s * s;
  let m = 1;
  for (let i = q; i < n; i++) {
    s += (r[i] as number) - (r[i - q] as number);
    vq += s * s;
    m++;
  }
  return vq / m / (q * v1);
}

for (const [k, pool] of [
  ['S', 'v2:9'],
  ['R', 'v2:2'],
] as const) {
  console.log(`\n=== ${k} (${pool}) hourly-return variance ratios VR(q) ===`);
  console.log(`period | ${qs.map((q) => `q=${q}h`).join(' | ')}`);
  for (const [name, a, b] of [
    ['ALL DEV', DEV_START, END],
    ['TUNE(+warmup)', DEV_START, VALIDATE_START],
    ['VALIDATE', VALIDATE_START, END],
  ] as const) {
    const r = hourlyReturns(pool, a, b);
    console.log(`${name} | ${qs.map((q) => fmt(vr(r, q), 2)).join(' | ')}`);
  }
  // 2-week blocks: VR(24) and VR(168 not possible) → VR(24), VR(72)
  const parts: string[] = [];
  for (let a = DEV_START; a + 14 * DAY <= END; a += 14 * DAY) {
    const r = hourlyReturns(pool, a, a + 14 * DAY);
    parts.push(`${new Date(a * 1000).toISOString().slice(5, 10)}: VR24 ${fmt(vr(r, 24), 2)} VR72 ${fmt(vr(r, 72), 2)}`);
  }
  console.log('2-week blocks:', parts.join(' | '));
  // 5-min level: VR of 5-min returns at 12 (1 h) and 288 (1 d)
  const g = loadGrid(db, pool, DEV_START, END);
  const P = ffill(g.P);
  const r5 = new Float64Array(P.length - 1);
  for (let i = 1; i < P.length; i++) r5[i - 1] = Math.log((P[i] as number) / (P[i - 1] as number));
  console.log(`5-min: VR(12) ${fmt(vr(r5, 12), 2)}  VR(288) ${fmt(vr(r5, 288), 2)}  VR(2016) ${fmt(vr(r5, 2016), 2)}`);

  // Bootstrap reproduction: circular blocks of b 5-min steps drawn from a 30-day history window ending at VALIDATE_START
  // and from a 7-day window: VR of the simulated hourly returns.
  for (const histDays of [7, 30]) {
    const hEnd = VALIDATE_START;
    const hs = loadGrid(db, pool, hEnd - histDays * DAY, hEnd);
    const Ph = ffill(hs.P);
    const rh = new Float64Array(Ph.length - 1);
    for (let i = 1; i < Ph.length; i++) rh[i - 1] = Math.log((Ph[i] as number) / (Ph[i - 1] as number));
    const rowStr: string[] = [];
    for (const b of [12, 48, 144, 288]) {
      const R = rng(7 + b);
      const steps = 2016 * 6; // 6 weeks per path to estimate VR
      const paths = 200;
      const hours = new Float64Array((paths * steps) / 12);
      let hi = 0;
      const vr24: number[] = [];
      const v7: number[] = [];
      for (let p = 0; p < paths; p++) {
        let t = 0;
        const hr = new Float64Array(steps / 12);
        let acc = 0;
        while (t < steps) {
          let j = R.int(rh.length);
          for (let kk = 0; kk < b && t < steps; kk++, t++) {
            acc += rh[j] as number;
            if ((t + 1) % 12 === 0) {
              hr[(t + 1) / 12 - 1] = acc;
              acc = 0;
            }
            j = j + 1 === rh.length ? 0 : j + 1;
          }
        }
        hours.set(hr, hi);
        hi += hr.length;
        vr24.push(vr(hr, 24));
        v7.push(vr(hr, 168));
      }
      rowStr.push(`b=${b * 5}m: VR24 ${fmt(vr24.reduce((a, x) => a + x, 0) / paths, 2)} VR168 ${fmt(v7.reduce((a, x) => a + x, 0) / paths, 2)}`);
    }
    const rH = new Float64Array(Math.floor(rh.length / 12));
    for (let i = 0; i < rH.length; i++) {
      let s = 0;
      for (let j = 0; j < 12; j++) s += rh[i * 12 + j] as number;
      rH[i] = s;
    }
    console.log(`bootstrap from ${histDays}d history ending ${new Date(hEnd * 1000).toISOString().slice(0, 10)} (history VR24 ${fmt(vr(rH, 24), 2)}): ${rowStr.join(' | ')}`);
  }
}
void TUNE_START;
