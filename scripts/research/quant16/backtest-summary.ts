// realized vs simulated (model D, fee ×1) per rule over the 77 rolling 7-day DEV windows; rank agreement
import { readFileSync, readdirSync } from 'node:fs';
import { BT_RULES } from './backtest.ts';
import { cvar, fmt, mean, sd, VALIDATE_START, DAY } from './lib.ts';
const recs = readdirSync('data/cache/quant16').filter((f) => f.startsWith('backtest-')).flatMap((f) => readFileSync('data/cache/quant16/' + f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))).sort((a, b) => a.k - b.k);
console.log('windows', recs.length, 'mean runtime (8 rules, 7 d)', fmt(mean(recs.map((r) => r.ms)) / 1000, 2), 's');
console.log('rule | realized mean $ | realized sd | realized CVaR5 | realized rc/wk | sim mean $ | sim CVaR5 (mean) | sim rc/wk | real−sim mean | TUNE real/sim | VAL real/sim');
for (const r of BT_RULES) {
  const xs = recs.map((x) => x[r.name]);
  const e = xs.map((x: any) => x.excess);
  const tune = recs.filter((x) => x.start + 7 * DAY <= VALIDATE_START).map((x) => x[r.name]);
  const val = recs.filter((x) => x.start >= VALIDATE_START).map((x) => x[r.name]);
  console.log(`${r.name} | ${fmt(mean(e))} | ${fmt(sd(e))} | ${fmt(cvar(e))} | ${fmt(mean(xs.map((x: any) => x.rc)), 1)} | ${fmt(mean(xs.map((x: any) => x.simMean)))} | ${fmt(mean(xs.map((x: any) => x.simCvar)))} | ${fmt(mean(xs.map((x: any) => x.simRc)), 1)} | ${fmt(mean(e) - mean(xs.map((x: any) => x.simMean)))} | ${fmt(mean(tune.map((x: any) => x.excess)))}/${fmt(mean(tune.map((x: any) => x.simMean)))} | ${fmt(mean(val.map((x: any) => x.excess)))}/${fmt(mean(val.map((x: any) => x.simMean)))}`);
}
// per-window rank agreement: Spearman between sim mean and realized excess across rules, averaged
const ranks = (a: number[]) => { const idx = a.map((v, i) => [v, i] as const).sort((x, y) => x[0] - y[0]); const r = new Array(a.length); idx.forEach(([, i], k) => (r[i] = k)); return r as number[]; };
const rho = (a: number[], b: number[]) => { const ra = ranks(a), rb = ranks(b); const n = a.length; const ma = mean(ra), mb = mean(rb); let c = 0, va = 0, vb = 0; for (let i = 0; i < n; i++) { c += (ra[i]! - ma) * (rb[i]! - mb); va += (ra[i]! - ma) ** 2; vb += (rb[i]! - mb) ** 2; } return c / Math.sqrt(va * vb); };
const rs = recs.map((x) => rho(BT_RULES.map((r) => x[r.name].simMean), BT_RULES.map((r) => x[r.name].excess)));
console.log('per-window Spearman(sim mean, realized) across the 8 rules: mean', fmt(mean(rs), 2), 'share > 0', fmt(rs.filter((v) => v > 0).length / rs.length, 2));
const agg = rho(BT_RULES.map((r) => mean(recs.map((x) => x[r.name].simMean))), BT_RULES.map((r) => mean(recs.map((x) => x[r.name].excess))));
console.log('Spearman of window-averaged sim mean vs realized mean across rules:', fmt(agg, 2));
