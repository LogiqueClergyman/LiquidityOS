/**
 * research/16 §6 — deterministic stress weeks for the risk budget, valued with the simulate_policy rule engine:
 *   S1 "trend day": SAUCE −16.6% vs HBAR over 8 h (HBAR +25% vs USD), then flat;
 *   S2 "worst DEV week": R −7% linear over 6 days, then −16.6% over 8 h, HBAR +25% on that day.
 * Compared with the realized worst DEV week at 10 / 25 / 50% (farmer, static ±1%).
 *   npx tsx scripts/research/quant16/stress.ts
 */
import { buildInputs } from './inputs.ts';
import { fmt, openDb, TUNE_START, DAY } from './lib.ts';
import { runRule, type PathSet, type Rule } from './sim.ts';
const db = openDb();
const T = 2016;
function path(S0: number, R0: number, kind: 'S1' | 'S2'): PathSet {
  const S = new Float64Array(T + 1), R = new Float64Array(T + 1), V = new Float64Array(T).fill(100);
  const crashStart = kind === 'S1' ? 0 : 6 * 288;
  for (let t = 0; t <= T; t++) {
    const pre = kind === 'S2' ? Math.min(1, t / crashStart) * Math.log(0.93) : 0;
    const u = Math.max(0, Math.min(1, (t - crashStart) / 96));
    R[t] = R0 * Math.exp(pre + u * Math.log(1 - 0.166));
    S[t] = S0 * Math.exp(u * Math.log(1.25));
    if (t < T && t >= crashStart && t < crashStart + 96) V[t] = 1500;
  }
  return { S, R, V, T, N: 1 };
}
const t = TUNE_START + 10 * DAY; // inputs (LARI, L, costs) from 2026-09-22, the start of the worst realized week
console.log('fraction | rule | S1 trend day: excess $ (% NAV), re-centres | S2 worst week: excess $ (% NAV), re-centres | realized worst week $');
const realizedWorst: Record<string, Record<number, number>> = { farmer: { 0.1: -40.67, 0.25: -79.63, 0.5: -131.16 }, static1: { 0.1: -52.94, 0.25: -131.97, 0.5: -255.76 } };
for (const f of [0.05, 0.1, 0.25, 0.5]) {
  const b = buildInputs(db, t, { histDays: 7, sigma: 'ewma3d', restUsdc: 1000, restHbar: 0, horizonSteps: T });
  const inp = { ...b.inp, restHbar: (1000 - f * 2000) / b.inp.S0 };
  for (const [name, rule] of [['farmer', { name: 'farmer', kind: 'recentre', widthPct: 0.01, fraction: f }], ['static1', { name: 'static1', kind: 'static', widthPct: 0.01, fraction: f }]] as Array<[string, Rule]>) {
    const a = runRule(inp, path(inp.S0, inp.R0, 'S1'), rule), c = runRule(inp, path(inp.S0, inp.R0, 'S2'), rule);
    console.log(`${f} | ${name} | ${fmt(a.excess[0]!)} (${fmt((a.excess[0]! / 2000) * 100, 2)}%), ${fmt(a.recentres, 0)} | ${fmt(c.excess[0]!)} (${fmt((c.excess[0]! / 2000) * 100, 2)}%), ${fmt(c.recentres, 0)} | ${realizedWorst[name]![f] ?? ''}`);
  }
}
