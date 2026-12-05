/**
 * research/16 — simulate_policy runtime, Monte Carlo noise (seed-to-seed sd of mean / CVaR5 / paired difference) vs
 * path count, and step-size bias (5 / 15 / 30 / 60-minute steps) on representative DEV decision times.
 *   npx tsx scripts/research/quant16/noise.ts
 */
import { buildInputs } from './inputs.ts';
import { cvar, fmt, mean, openDb, rng, sd, DAY, TUNE_START } from './lib.ts';
import { makePaths, runRule, type Rule, type SimInputs } from './sim.ts';

const db = openDb();
const farmer: Rule = { name: 'farmer', kind: 'recentre', widthPct: 0.01, fraction: 0.25 };
const static1: Rule = { name: 'static1', kind: 'static', widthPct: 0.01, fraction: 0.25 };
const farmer2: Rule = { name: 'farmer w2', kind: 'recentre', widthPct: 0.02, fraction: 0.25 };

function aggregate(inp: SimInputs, k: number): SimInputs {
  if (k === 1) return inp;
  const n = Math.floor(inp.rS.length / k);
  const rS = new Float64Array(n), rR = new Float64Array(n), vP2 = new Float64Array(n);
  const off = inp.rS.length - n * k; // keep the newest rows
  for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) {
    rS[i] += inp.rS[off + i * k + j]!; rR[i] += inp.rR[off + i * k + j]!; vP2[i] += inp.vP2[off + i * k + j]!;
  }
  return { ...inp, rS, rR, vP2, stepSec: 300 * k };
}

for (const day of [20, 45, 70]) {
  const t = TUNE_START + day * DAY;
  const S0 = 0.06; // placeholder for sizing; restUsdc/restHbar give a $2,000 pot
  const b0 = buildInputs(db, t, { histDays: 30, sigma: 'ewma3d', restUsdc: 1000, restHbar: 500 / S0, horizonSteps: 2016 });
  const inp = { ...b0.inp, restHbar: 500 / b0.inp.S0 };
  console.log(`\n=== decision ${new Date(t * 1000).toISOString().slice(0, 10)}: σ24h R ${fmt(b0.sigmaR24 * 100, 2)}% S ${fmt(b0.sigmaS24 * 100, 2)}%, history rows ${b0.histRows}, LARI pool $${fmt(b0.lariUsdPerDayPool, 0)}/day ===`);
  // noise vs N
  for (const N of [500, 1000, 2000, 4000]) {
    const m: number[] = [], c: number[] = [], d: number[] = [], dc: number[] = [];
    let tg = 0, tr = 0;
    for (let s = 0; s < 12; s++) {
      const a = performance.now();
      const ps = makePaths(inp, { T: 2016, N, blockLen: 288, stationary: true, rng: rng(77 + s * 7919) });
      const bb = performance.now();
      const r1 = runRule(inp, ps, farmer);
      const r2 = runRule(inp, ps, static1);
      tr += (performance.now() - bb) / 2;
      tg += bb - a;
      m.push(mean(r1.excess)); c.push(cvar(r1.excess));
      const diff = r1.excess.map((x, i) => x - r2.excess[i]!);
      d.push(mean(diff)); dc.push(cvar(r1.excess) - cvar(r2.excess));
    }
    console.log(`N=${N}: paths ${fmt(tg / 12, 0)} ms, per rule ${fmt(tr / 12, 0)} ms | farmer mean ${fmt(mean(m))} (sd ${fmt(sd(m), 2)}) CVaR5 ${fmt(mean(c))} (sd ${fmt(sd(c), 2)}) | farmer−static mean diff sd ${fmt(sd(d), 2)}, CVaR diff sd ${fmt(sd(dc), 2)}`);
  }
  // step size bias (N = 2000, same seed)
  for (const k of [1, 3, 6, 12]) {
    const ik = aggregate(inp, k);
    const T = 2016 / k;
    const a = performance.now();
    const ps = makePaths(ik, { T, N: 2000, blockLen: Math.max(1, Math.round(288 / k)), stationary: true, rng: rng(99) });
    const rs = [farmer, farmer2, static1].map((r) => runRule(ik, ps, { ...r, checkSteps: 1 }));
    const ms = performance.now() - a;
    console.log(`step ${5 * k}m (T=${T}): ${fmt(ms, 0)} ms total | ` + rs.map((r) => `${r.name}: mean ${fmt(mean(r.excess))} CVaR5 ${fmt(cvar(r.excess))} rc ${fmt(r.recentres, 1)} tir ${fmt(r.timeInRange, 2)} fees ${fmt(r.fees)} lari ${fmt(r.lari)} costs ${fmt(r.costs)}`).join(' | '));
  }
}
