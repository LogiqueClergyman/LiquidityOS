import { readFileSync, readdirSync } from 'node:fs';
import { mean, sd, cvar, fmt, quantile, iso, VALIDATE_START } from './lib.ts';
const files = readdirSync('data/cache/quant16').filter((f) => f.startsWith('realized-7d-'));
const recs = files.flatMap((f) => readFileSync('data/cache/quant16/' + f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))).sort((a, b) => a.k - b.k);
console.log('windows', recs.length, iso(recs[0].start), '→', iso(recs[recs.length - 1].start), 'mean runtime', fmt(mean(recs.map((r) => r.ms)) / 1000, 2), 's');
for (const name of ['idle_staked', 'static_p2_w1', 'static_p2_w2', 'farmer_p2_w1']) {
  for (const [lab, f] of [['ALL', (r: any) => true], ['TUNE', (r: any) => r.end <= VALIDATE_START + 0], ['VAL', (r: any) => r.start >= VALIDATE_START]] as const) {
    const xs = recs.filter(f).map((r) => r[name]);
    if (!xs.length) continue;
    const e = xs.map((x: any) => x.excess);
    const s = Float64Array.from(e).sort();
    console.log(`${name.padEnd(13)} ${lab.padEnd(4)} n=${e.length} mean ${fmt(mean(e))} sd ${fmt(sd(e))} p5 ${fmt(quantile(s, 0.05))} CVaR5 ${fmt(cvar(e))} min ${fmt(s[0])} P(<0) ${fmt(e.filter((x: number) => x < 0).length / e.length, 2)} | fees ${fmt(mean(xs.map((x: any) => x.fees)))} inc ${fmt(mean(xs.map((x: any) => x.inc)))} stk ${fmt(mean(xs.map((x: any) => x.staking)))} costs ${fmt(mean(xs.map((x: any) => x.costs)))} price ${fmt(mean(xs.map((x: any) => x.price)))} rc ${fmt(mean(xs.map((x: any) => x.recenters)), 1)} minExc ${fmt(mean(xs.map((x: any) => x.minExcess)))}`);
  }
}
// R moves
const rr = recs.map((r) => Math.log(r.farmer_p2_w1.R1 / r.R0));
console.log('7d log R move: sd', fmt(sd(rr) * 100, 2), '% mean', fmt(mean(rr) * 100, 2), '%');
