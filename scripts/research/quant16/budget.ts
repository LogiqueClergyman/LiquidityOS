/**
 * research/16 §6 — risk budget calibration on DEV: "worst week vs holding" = −CVaR5 of the 7-day excess vs the mandate
 * benchmark (% of NAV), computed ex ante by the simulate_policy prototype for the farmer (±1% re-centred) and the static
 * ±1% band at deploy fractions 5/10/25/50%, plus a deterministic stress (SAUCE −16.6% vs HBAR over 8 h, HBAR +25% vs USD).
 * For each appetite level (1 / 3 / 6% of NAV) the largest fraction allowed at each daily decision, and the REALIZED
 * 7-day outcome at that fraction (interpolated from the ledger runs at 0 / 10 / 25 / 50%).
 *   npx tsx scripts/research/quant16/budget.ts
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { buildInputs } from './inputs.ts';
import { cvar, fmt, mean, openDb, quantile, rng, sd, VALIDATE_START, DAY } from './lib.ts';
import { makePaths, runRule, type PathSet, type Rule } from './sim.ts';

const load = (pre: string) => {
  const m = new Map<number, any>();
  for (const f of readdirSync('data/cache/quant16').filter((f) => f.startsWith(pre))) for (const l of readFileSync('data/cache/quant16/' + f, 'utf8').trim().split('\n').filter(Boolean)) {
    const r = JSON.parse(l);
    m.set(r.k, r);
  }
  return m;
};
const R10 = load('realizedF10-7d-'), R25 = load('realized-7d-'), R50 = load('realizedF50-7d-');
const ks = [...R25.keys()].sort((a, b) => a - b);
const db = openDb();
const T = 2016;
const FR = [0.05, 0.1, 0.25, 0.5];
const NAV = 2000;
const LEVELS = [0.01, 0.03, 0.06];

/** Realized farmer/static 7-day excess at fraction f (piecewise linear in f through 0, 0.1, 0.25, 0.5). */
function realizedAt(k: number, key: string, f: number): number {
  const xs = [0, 0.1, 0.25, 0.5];
  const ys = [R25.get(k).idle_staked.excess, R10.get(k)[key].excess, R25.get(k)[key].excess, R50.get(k)[key].excess];
  if (f <= 0) return ys[0]!;
  for (let i = 1; i < xs.length; i++) if (f <= xs[i]!) return ys[i - 1]! + ((f - xs[i - 1]!) / (xs[i]! - xs[i - 1]!)) * (ys[i]! - ys[i - 1]!);
  return ys[3]!;
}

function stressPaths(S0: number, R0: number): PathSet {
  const W = T + 1;
  const S = new Float64Array(W), Rr = new Float64Array(W), V = new Float64Array(T);
  for (let t = 0; t <= T; t++) {
    const u = Math.min(1, t / 96); // 8 hours
    Rr[t] = R0 * Math.exp(u * Math.log(1 - 0.166));
    S[t] = S0 * Math.exp(u * Math.log(1.25));
    if (t < T) V[t] = 1500; // ~$430k/day? no: $1.5k per 5 min ≈ $432k/day during the crash hours only
  }
  for (let t = 96; t < T; t++) V[t] = 100; // ≈ $29k/day afterwards (DEV mean)
  return { S, R: Rr, V, T, N: 1 };
}

type Row = { k: number; start: number; sim: Record<string, { B: number[]; D: number[]; meanD: number[]; stress: number[] }>; sigR24: number };
const rows: Row[] = [];
const rules = (f: number): Array<[string, Rule]> => [
  ['farmer_p2_w1', { name: 'farmer', kind: 'recentre', widthPct: 0.01, fraction: f }],
  ['static_p2_w1', { name: 'static1', kind: 'static', widthPct: 0.01, fraction: f }],
];
const t0 = performance.now();
for (const k of ks) {
  const r = R25.get(k);
  const restUsdc = r.nav0 / 2;
  const row: Row = { k, start: r.start, sim: {}, sigR24: 0 };
  // rest of pot depends on f: sleeve = f·NAV from HBAR; rest = USDC NAV/2 + HBAR (NAV/2 − f·NAV)
  const pathsFor = (variant: 'B' | 'D', inp: any) =>
    makePaths(inp, { T, N: 2000, blockLen: 288, stationary: true, rng: rng(5000 + k), ...(variant === 'D' ? { jump: { perStep: 1 / 90 / 288, size: 0.16, negativeOnly: false } } : {}) });
  for (const f of FR) {
    const b = buildInputs(db, r.start, { histDays: 30, sigma: 'ewma3d', restUsdc, restHbar: (r.nav0 / 2 - f * r.nav0) / r.S0, horizonSteps: T });
    row.sigR24 = b.sigmaR24;
    const psB = pathsFor('B', b.inp);
    const psD = pathsFor('D', b.inp);
    const psS = stressPaths(b.inp.S0, b.inp.R0);
    for (const [key, rule] of rules(f)) {
      const e = row.sim[key] ?? { B: [], D: [], meanD: [], stress: [] };
      e.B.push(cvar(runRule(b.inp, psB, rule).excess));
      const rd = runRule(b.inp, psD, rule).excess;
      e.D.push(cvar(rd));
      e.meanD.push(mean(rd));
      e.stress.push(runRule(b.inp, psS, rule).excess[0]!);
      row.sim[key] = e;
    }
  }
  rows.push(row);
}
console.log(`simulated ${rows.length} decision days × ${FR.length} fractions × 2 rules × (B, D, stress) in ${fmt((performance.now() - t0) / 1000, 1)} s`);
writeFileSync('data/cache/quant16/budget.json', JSON.stringify(rows));

// ───── ex-ante worst week per fraction ─────
console.log('\n=== Ex-ante worst week (−CVaR5 of 7-day excess, % NAV): mean [p10, p90] over decision days ===');
for (const key of ['farmer_p2_w1', 'static_p2_w1']) {
  for (let i = 0; i < FR.length; i++) {
    const B = rows.map((r) => (-r.sim[key]!.B[i]! / NAV) * 100), D = rows.map((r) => (-r.sim[key]!.D[i]! / NAV) * 100), St = rows.map((r) => (-r.sim[key]!.stress[i]! / NAV) * 100);
    const m = rows.map((r) => (r.sim[key]!.meanD[i]! / NAV) * 100);
    const q = (a: number[], p: number) => quantile(Float64Array.from(a).sort(), p);
    const real = ks.map((k) => (realizedAt(k, key, FR[i]!) / NAV) * 100);
    const realS = Float64Array.from(real).sort();
    console.log(`${key} f=${FR[i]}: B ${fmt(mean(B), 2)} [${fmt(q(B, 0.1), 2)}, ${fmt(q(B, 0.9), 2)}] | D(jumps) ${fmt(mean(D), 2)} [${fmt(q(D, 0.1), 2)}, ${fmt(q(D, 0.9), 2)}] | stress ${fmt(mean(St), 2)} | sim mean ${fmt(mean(m), 2)} | realized: mean ${fmt(mean(real), 2)} CVaR5 ${fmt((-cvar(real)), 2)} worst ${fmt(-realS[0]!, 2)}`);
  }
}

// ───── allowed fraction per appetite level and realized consequences ─────
console.log('\n=== Appetite levels: allowed farmer fraction (max f on the grid with ex-ante worst week ≤ level, interpolated), realized outcome at that f ===');
for (const variant of ['B', 'D'] as const) {
  for (const L of LEVELS) {
    for (const withStress of [false, true]) {
      const allowed: number[] = [], realized: number[] = [], breach: number[] = [];
      for (const r of rows) {
        const loss = (i: number) => {
          const c = -r.sim.farmer_p2_w1![variant]![i]! / NAV;
          const s = -r.sim.farmer_p2_w1!.stress[i]! / NAV;
          return withStress ? Math.max(c, s / 2) : c;
        };
        let f = 0;
        let prevF = 0, prevL = 0;
        for (let i = 0; i < FR.length; i++) {
          const li = loss(i);
          if (li <= L) {
            f = FR[i]!;
            prevF = FR[i]!;
            prevL = li;
          } else {
            f = prevF + ((L - prevL) / (li - prevL)) * (FR[i]! - prevF);
            break;
          }
        }
        f = Math.max(0, Math.min(0.5, f));
        allowed.push(f);
        const x = realizedAt(r.k, 'farmer_p2_w1', f);
        realized.push(x);
        breach.push(x < -L * NAV ? 1 : 0);
      }
      const s = Float64Array.from(realized).sort();
      const tune = rows.map((r, i) => (r.start + 7 * DAY <= VALIDATE_START ? i : -1)).filter((i) => i >= 0);
      const val = rows.map((r, i) => (r.start >= VALIDATE_START ? i : -1)).filter((i) => i >= 0);
      console.log(
        `${variant}${withStress ? '+stress/2' : ''} level ${L * 100}%: allowed f mean ${fmt(mean(allowed), 3)} [min ${fmt(Math.min(...allowed), 2)}, max ${fmt(Math.max(...allowed), 2)}] (TUNE ${fmt(mean(tune.map((i) => allowed[i]!)), 3)}, VAL ${fmt(mean(val.map((i) => allowed[i]!)), 3)}) | realized 7d excess mean $${fmt(mean(realized))} (${fmt((mean(realized) / NAV) * 1e4, 0)} bp/wk) sd ${fmt(sd(realized))} CVaR5 ${fmt((cvar(realized) / NAV) * 100, 2)}% worst ${fmt((s[0]! / NAV) * 100, 2)}% | breaches (realized loss > level) ${fmt(mean(breach) * 100, 1)}%`,
      );
    }
  }
}
