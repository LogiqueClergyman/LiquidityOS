/**
 * research/16 §1.6 — calibration of the simulate_policy prototype against REALIZED rolling 7-day outcomes (DEV):
 * for each daily window start t, simulate the farmer (±1% re-centred, 25% of NAV) and the static ±1% / ±2% holds
 * with inputs known at t, and locate the realized outcome (src/earn ledger, realized.ts) in the simulated
 * distribution (PIT). Variants differ in history length, block scheme, σ targets and a jump overlay.
 *   npx tsx scripts/research/quant16/calib.ts [variant ...]
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { buildInputs, type SigmaMethod } from './inputs.ts';
import { DAY, VALIDATE_START, cvar, fmt, mean, openDb, quantile, rng, sd } from './lib.ts';
import { makePaths, runRule, type Rule } from './sim.ts';

interface Variant {
  name: string;
  histDays: number;
  blockLen: number;
  stationary: boolean;
  sigma: SigmaMethod;
  rMult?: number;
  jump?: { perDay: number; size: number; negativeOnly: boolean };
  N?: number;
  volMult?: number;
}
const VARIANTS: Variant[] = [
  { name: 'A_engine7d_b1h', histDays: 7, blockLen: 12, stationary: false, sigma: 'rv7d' },
  { name: 'B_30d_sb1d_ewma3d', histDays: 30, blockLen: 288, stationary: true, sigma: 'ewma3d' },
  { name: 'C_30d_sb1d_ewma3d_x1.4', histDays: 30, blockLen: 288, stationary: true, sigma: 'ewma3d', rMult: 1.4 },
  { name: 'D_30d_sb1d_ewma3d_jump', histDays: 30, blockLen: 288, stationary: true, sigma: 'ewma3d', jump: { perDay: 1 / 90, size: 0.16, negativeOnly: false } },
  { name: 'E_7d_sb4h_blend', histDays: 7, blockLen: 48, stationary: true, sigma: 'blend' },
  { name: 'F_D+fee0.7', histDays: 30, blockLen: 288, stationary: true, sigma: 'ewma3d', jump: { perDay: 1 / 90, size: 0.16, negativeOnly: false }, volMult: 0.7 },
];
const want = process.argv.slice(2);
const variants = want.length ? VARIANTS.filter((v) => want.includes(v.name)) : VARIANTS;

const files = readdirSync('data/cache/quant16').filter((f) => f.startsWith('realized-7d-'));
const byK = new Map<number, any>();
for (const f of files) for (const l of readFileSync('data/cache/quant16/' + f, 'utf8').trim().split('\n').filter(Boolean)) {
  const r = JSON.parse(l);
  byK.set(r.k, r);
}
const recs = [...byK.values()].sort((a, b) => a.k - b.k);
const db = openDb();
const T = 7 * 288;
const rules: Array<{ key: string; rule: Rule }> = [
  { key: 'farmer_p2_w1', rule: { name: 'farmer', kind: 'recentre', widthPct: 0.01, fraction: 0.25 } },
  { key: 'static_p2_w1', rule: { name: 'static1', kind: 'static', widthPct: 0.01, fraction: 0.25 } },
  { key: 'static_p2_w2', rule: { name: 'static2', kind: 'static', widthPct: 0.02, fraction: 0.25 } },
];

const out: Record<string, unknown[]> = {};
for (const v of variants) {
  const rows: any[] = [];
  let simMs = 0, genMs = 0;
  for (const r of recs) {
    const S0 = r.S0;
    const restUsdc = r.nav0 / 2;
    const restHbar = r.nav0 / 4 / S0; // 50/50 pot, 25% of NAV moved into the sleeve from HBAR
    const b = buildInputs(db, r.start, { histDays: v.histDays, sigma: v.sigma, rMult: v.rMult, restUsdc, restHbar, horizonSteps: T });
    if (v.volMult) b.inp.kVol *= v.volMult;
    const t0 = performance.now();
    const ps = makePaths(b.inp, { T, N: v.N ?? 2000, blockLen: v.blockLen, stationary: v.stationary, rng: rng(1000 + r.k), ...(v.jump ? { jump: { perStep: v.jump.perDay / 288, size: v.jump.size, negativeOnly: v.jump.negativeOnly } } : {}) });
    const t1 = performance.now();
    genMs += t1 - t0;
    const row: any = { k: r.k, start: r.start, sigR24: b.sigmaR24, sigS24: b.sigmaS24, lariPoolUsdDay: b.lariUsdPerDayPool };
    for (const { key, rule } of rules) {
      const offset = r[key].staking - r.idle_staked.costs;
      const res = runRule(b.inp, ps, rule, offset);
      const ex = res.excess;
      const s = Float64Array.from(ex).sort();
      const real = r[key].excess;
      let below = 0;
      for (const x of ex) if (x <= real) below++;
      row[key] = {
        pit: below / ex.length,
        real,
        mean: mean(ex),
        sd: sd(ex),
        p05: quantile(s, 0.05),
        p95: quantile(s, 0.95),
        cvar5: cvar(ex),
        pLoss: ex.filter((x) => x < 0).length / ex.length,
        fees: res.fees,
        lari: res.lari,
        costs: res.costs,
        rc: res.recentres,
        tir: res.timeInRange,
        realFees: r[key].fees,
        realInc: r[key].inc,
        realCosts: r[key].costs,
        realRc: r[key].recenters,
      };
    }
    simMs += performance.now() - t1;
    rows.push(row);
  }
  out[v.name] = rows;
  console.log(`\n=== ${v.name}: ${rows.length} windows; per window: paths ${fmt(genMs / rows.length, 0)} ms, 3 rules ${fmt(simMs / rows.length, 0)} ms ===`);
  for (const { key } of rules) {
    for (const [lab, f] of [
      ['ALL', (x: any) => true],
      ['TUNE', (x: any) => x.start + 7 * DAY <= VALIDATE_START],
      ['VAL', (x: any) => x.start >= VALIDATE_START],
    ] as const) {
      const xs = rows.filter(f).map((x) => x[key]);
      if (!xs.length) continue;
      const pits = xs.map((x: any) => x.pit);
      const cov90 = xs.filter((x: any) => x.real >= x.p05 && x.real <= x.p95).length / xs.length;
      const brk5 = xs.filter((x: any) => x.real < x.p05).length / xs.length;
      const dec = new Array(10).fill(0);
      for (const p of pits) dec[Math.min(9, Math.floor(p * 10))]++;
      console.log(
        `${key.padEnd(13)} ${lab.padEnd(4)} n=${xs.length} meanPIT ${fmt(mean(pits), 2)} cov90 ${fmt(cov90, 2)} <p5 ${fmt(brk5, 2)} | real mean ${fmt(mean(xs.map((x: any) => x.real)))} sd ${fmt(sd(xs.map((x: any) => x.real)))} | sim mean ${fmt(mean(xs.map((x: any) => x.mean)))} sd ${fmt(mean(xs.map((x: any) => x.sd)))} CVaR5 ${fmt(mean(xs.map((x: any) => x.cvar5)))} | fees ${fmt(mean(xs.map((x: any) => x.fees)))}/${fmt(mean(xs.map((x: any) => x.realFees)))} lari ${fmt(mean(xs.map((x: any) => x.lari)))}/${fmt(mean(xs.map((x: any) => x.realInc)))} costs ${fmt(mean(xs.map((x: any) => x.costs)))}/${fmt(mean(xs.map((x: any) => x.realCosts)))} rc ${fmt(mean(xs.map((x: any) => x.rc)), 1)}/${fmt(mean(xs.map((x: any) => x.realRc)), 1)} | PIT deciles ${dec.join(',')}`,
      );
    }
  }
}
writeFileSync(`data/cache/quant16/calib-${variants.map((v) => v.name[0]).join('')}.json`, JSON.stringify(out));
