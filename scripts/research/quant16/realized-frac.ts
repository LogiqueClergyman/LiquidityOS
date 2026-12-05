// realized 7-day excess vs hold at deploy fractions 10/25/50% (farmer, static ±1/±2%), DEV rolling windows
import { readFileSync, readdirSync } from 'node:fs';
import { mean, sd, cvar, fmt, quantile, VALIDATE_START } from './lib.ts';
const load = (pre: string) => {
  const m = new Map<number, any>();
  for (const f of readdirSync('data/cache/quant16').filter((f) => f.startsWith(pre))) for (const l of readFileSync('data/cache/quant16/' + f, 'utf8').trim().split('\n').filter(Boolean)) { const r = JSON.parse(l); m.set(r.k, r); }
  return [...m.values()].sort((a, b) => a.k - b.k);
};
const sets: Array<[number, any[]]> = [[0.1, load('realizedF10-7d-')], [0.25, load('realized-7d-')], [0.5, load('realizedF50-7d-')]];
console.log('fraction | strategy | n | mean $ | sd | CVaR5 $ (% NAV) | worst $ (% NAV) | P(<0) | inc $ | fees $ | costs $ | price $ | rc | worst running excess $');
for (const [f, recs] of sets) for (const name of ['farmer_p2_w1', 'static_p2_w1', 'static_p2_w2']) {
  const xs = recs.map((r) => r[name]); const e = xs.map((x: any) => x.excess); const nav = recs[0].nav0;
  const s = Float64Array.from(e).sort();
  console.log(`${f} | ${name} | ${e.length} | ${fmt(mean(e))} | ${fmt(sd(e))} | ${fmt(cvar(e))} (${fmt(cvar(e) / nav * 100, 2)}%) | ${fmt(s[0]!)} (${fmt(s[0]! / nav * 100, 2)}%) | ${fmt(e.filter((x: number) => x < 0).length / e.length, 2)} | ${fmt(mean(xs.map((x: any) => x.inc)))} | ${fmt(mean(xs.map((x: any) => x.fees)))} | ${fmt(mean(xs.map((x: any) => x.costs)))} | ${fmt(mean(xs.map((x: any) => x.price)))} | ${fmt(mean(xs.map((x: any) => x.recenters)), 1)} | ${fmt(Math.min(...xs.map((x: any) => x.minExcess)))}`);
}
