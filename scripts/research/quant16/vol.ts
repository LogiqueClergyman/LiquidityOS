/**
 * research/16 §3 — vol_forecasts on DEV data: volatility signature (5 m … 1 d), sparse-data diagnostics for pool 2,
 * and rolling-origin evaluation (QLIKE / MSE / bias) of EWMA, the engine estimator, HAR-RV and GARCH(1,1)-MLE
 * forecasts of the next-24 h and next-7 d variance of S (pool 9) and R (pool 2).
 *   npx tsx scripts/research/quant16/vol.ts
 */
import { estimateSigma24h } from '../../../src/engine/vol.ts';
import { DAY, DEV_END, DEV_START, HOUR, STEP, TUNE_START, VALIDATE_START, ffill, fmt, iso, loadGrid, loadSwaps, mean, openDb } from './lib.ts';
import { fitGarch, garchForecast, harFit, harPredict, type HarRow } from './volmodels.ts';

const db = openDb();
const END = Math.floor(DEV_END / DAY) * DAY; // 2026-12-04 00:00
const series: Record<string, { P: Float64Array; vol: Float64Array; t0: number }> = {};
for (const [k, pool] of [
  ['S', 'v2:9'],
  ['R', 'v2:2'],
] as const) {
  const g = loadGrid(db, pool, DEV_START, END);
  series[k] = { P: ffill(g.P), vol: g.vol, t0: g.t0 };
}

// ───── signature plot & sparsity ─────
console.log('=== Volatility signature (DEV 2026-09-05 → 12-04): annualized σ from RV at sampling Δ, and share of zero returns ===');
const deltas = [1, 3, 6, 12, 24, 48, 288]; // in 5-min steps
for (const k of ['S', 'R']) {
  const P = series[k]!.P;
  const row: string[] = [];
  for (const d of deltas) {
    let rv = 0;
    let z = 0;
    let n = 0;
    for (let i = d; i < P.length; i += d) {
      const r = Math.log((P[i] as number) / (P[i - d] as number));
      rv += r * r;
      if (r === 0) z++;
      n++;
    }
    const perDay = (rv / n) * (288 / d);
    row.push(`Δ=${d * 5}m σ24h ${(Math.sqrt(perDay) * 100).toFixed(2)}% zero ${((z / n) * 100).toFixed(0)}%`);
  }
  console.log(k, row.join(' | '));
}
// trade-time RV for pool 2 (from swap ticks), per day vs hourly RV
{
  const sw = loadSwaps(db, 'v2:2', DEV_START, END);
  const ln = Math.log(1.0001);
  let rvTrade = 0;
  for (let i = 1; i < sw.length; i++) {
    const r = ((sw[i]!.tick - sw[i - 1]!.tick) * ln);
    rvTrade += r * r;
  }
  const days = (END - DEV_START) / DAY;
  let ac1n = 0, ac1d = 0;
  for (let i = 2; i < sw.length; i++) {
    const a = (sw[i]!.tick - sw[i - 1]!.tick), b = (sw[i - 1]!.tick - sw[i - 2]!.tick);
    ac1n += a * b; ac1d += a * a;
  }
  console.log(`R trade-time: ${sw.length} swaps (${(sw.length / days).toFixed(0)}/day), σ24h from Σ trade r² = ${(Math.sqrt(rvTrade / days) * 100).toFixed(2)}%, lag-1 autocorr of trade returns ${(ac1n / ac1d).toFixed(3)}`);
}

// ───── hourly returns ─────
interface H {
  t: number; // hour end
  r: number; // hourly log return ending at t
  rv5: number; // Σ 5-min r² inside the hour
}
function hourly(k: string): H[] {
  const { P, t0 } = series[k]!;
  const out: H[] = [];
  // P[i] = close at end of slot i = t0 + (i+1)·300
  for (let i = 12; i < P.length; i += 12) {
    // closes at slot ends; hour ending at t0 + (i)*300 ... use i-1 index for close at t0 + i·300
    const a = i - 12 - 1 >= 0 ? (P[i - 13] as number) : (P[0] as number);
    const b = P[i - 1] as number;
    let rv5 = 0;
    for (let j = Math.max(1, i - 12); j < i; j++) rv5 += Math.log((P[j] as number) / (P[j - 1] as number)) ** 2;
    out.push({ t: t0 + i * STEP, r: Math.log(b / a), rv5 });
  }
  return out;
}

// ───── forecasting experiment ─────
const ORIGIN_START = TUNE_START; // first forecast origin (7 days of history)
const HORIZONS = [24, 168]; // hours

interface Fc {
  name: string;
  f: (hist: H[], hIdx: number, H: number, ctx: Ctx) => number; // variance forecast over next H hours
}
interface Ctx {
  k: string;
  t: number;
  garch?: { omega: number; alpha: number; beta: number; h1: number };
  har?: Record<number, number[]>;
}

const ewmaVar = (hist: H[], hIdx: number, halfLifeH: number): number => {
  const lam = 0.5 ** (1 / halfLifeH);
  let num = 0, den = 0, w = 1;
  for (let i = hIdx - 1; i >= 0 && w > 1e-6; i--) {
    num += w * hist[i]!.r ** 2;
    den += w;
    w *= lam;
  }
  return num / den;
};
const rvSum = (hist: H[], from: number, to: number): number => {
  let s = 0;
  for (let i = Math.max(0, from); i < to; i++) s += hist[i]!.r ** 2;
  return s;
};

function harRow(hist: H[], i: number): number[] {
  // log RV components ending at hour i (exclusive): 24 h, 7 d (per-day scaled), 1 h-scaled 4 h
  const d = rvSum(hist, i - 24, i);
  const w = rvSum(hist, i - 168, i) / 7;
  const q = (rvSum(hist, i - 4, i) * 24) / 4;
  return [Math.log(Math.max(d, FLOOR)), Math.log(Math.max(w, FLOOR)), Math.log(Math.max(q, FLOOR))];
}
const FLOOR = 1e-5; // per-day variance floor for the log-HAR components (σ₂₄ₕ ≈ 0.3%)
function harRowLevel(hist: H[], i: number): number[] {
  return [rvSum(hist, i - 24, i), rvSum(hist, i - 168, i) / 7, (rvSum(hist, i - 4, i) * 24) / 4];
}

const forecasters: Fc[] = [
  { name: 'EWMA hl 1d (hourly r²)', f: (h, i, Hh) => ewmaVar(h, i, 24) * Hh },
  { name: 'EWMA hl 3d (hourly r²)', f: (h, i, Hh) => ewmaVar(h, i, 72) * Hh },
  { name: 'EWMA hl 7d (hourly r²)', f: (h, i, Hh) => ewmaVar(h, i, 168) * Hh },
  { name: 'RiskMetrics λ=0.94/day → hl 11.2d', f: (h, i, Hh) => ewmaVar(h, i, 24 * (Math.log(0.5) / Math.log(0.94))) * Hh },
  { name: 'rv 7d (flat)', f: (h, i, Hh) => (rvSum(h, i - 168, i) / 168) * Hh },
  {
    name: 'engine σ (vol.ts: EWMA5m·√VR + hourly, 7d)',
    f: (_h, _i, Hh, ctx) => {
      const { P, t0 } = series[ctx.k]!;
      const e = (ctx.t - t0) / STEP; // slots before t
      const r5: number[] = [];
      for (let j = Math.max(1, e - 2016); j < e; j++) r5.push(Math.log((P[j] as number) / (P[j - 1] as number)));
      const rh: number[] = [];
      for (let j = Math.max(12, e - 2016); j + 12 <= e; j += 12) rh.push(Math.log((P[j + 11] as number) / (P[j - 1] as number)));
      const s = estimateSigma24h({ returns5m: r5, hourlyReturns: rh }, { ewmaHalfLifeSteps: 288 }).sigma24h;
      return s * s * (Hh / 24);
    },
  },
  {
    name: 'HAR-RV (log; 4h,24h,7d; expanding OLS)',
    f: (h, i, Hh, ctx) => {
      const beta = ctx.har?.[Hh];
      if (!beta) return NaN;
      return harPredict(beta, harRow(h, i)) * (Hh / 24);
    },
  },
  {
    name: 'HAR-RV levels (Corsi; 4h,24h,7d; expanding OLS)',
    f: (h, i, Hh, ctx) => {
      const beta = ctx.har?.[Hh + 1000];
      if (!beta) return NaN;
      const x = harRowLevel(h, i);
      const yh = beta[0]! + x.reduce((a, xi, j) => a + xi * beta[j + 1]!, 0);
      return Math.max(yh, 0.25 * x[1]!) * (Hh / 24);
    },
  },
  {
    name: 'GARCH(1,1) MLE (hourly, var-target)',
    f: (_h, _i, Hh, ctx) => (ctx.garch ? garchForecast(ctx.garch, Hh) : NaN),
  },
];

function qlike(rv: number, f: number): number {
  const x = rv / f;
  return x - Math.log(x) - 1;
}

for (const k of ['S', 'R']) {
  const hist = hourly(k);
  const tIdx = (t: number) => hist.findIndex((x) => x.t >= t);
  const results: Record<string, Record<number, { per: Array<{ t: number; f: number; rv: number; r2: number }> }>> = {};
  for (const fc of forecasters) results[fc.name] = { 24: { per: [] }, 168: { per: [] } };
  let lastFit = -Infinity;
  let garchP: Ctx['garch'];
  let harB: Record<number, number[]> = {};
  const i0 = tIdx(ORIGIN_START);
  for (let i = i0; i < hist.length; i++) {
    const t = hist[i - 1]!.t; // origin = end of hour i-1 (data < t+ε); forecast hours i..i+H-1
    const origin = hist[i]!.t - HOUR;
    // refit daily at 00:00 on data before the origin
    if (origin - lastFit >= DAY && origin % DAY === 0) {
      lastFit = origin;
      const train = hist.slice(0, i).map((x) => x.r);
      garchP = fitGarch(train);
      harB = {};
      for (const Hh of HORIZONS) {
        const rows: HarRow[] = [];
        const rowsL: HarRow[] = [];
        for (let j = 168; j + Hh <= i; j += 1) {
          rows.push({ x: harRow(hist, j), y: Math.log(Math.max(rvSum(hist, j, j + Hh) * (24 / Hh), FLOOR)) });
          rowsL.push({ x: harRowLevel(hist, j), y: rvSum(hist, j, j + Hh) * (24 / Hh) });
        }
        if (rows.length >= 48) {
          harB[Hh] = harFit(rows);
          harB[Hh + 1000] = harFit(rowsL);
        }
      }
    }
    if (origin % HOUR !== 0) continue;
    // GARCH filtered variance h_{i} given data up to i-1
    let g: Ctx['garch'];
    if (garchP) {
      // filter through all data up to i-1 with the fitted params
      const mu = 0;
      let h = garchP.omega / Math.max(1e-9, 1 - garchP.alpha - garchP.beta);
      for (let j = 0; j < i; j++) h = garchP.omega + garchP.alpha * (hist[j]!.r - mu) ** 2 + garchP.beta * h;
      g = { ...garchP, h1: h };
    }
    for (const Hh of HORIZONS) {
      if (i + Hh > hist.length) continue;
      const rv = rvSum(hist, i, i + Hh);
      let r = 0;
      for (let j = i; j < i + Hh; j++) r += hist[j]!.r;
      for (const fc of forecasters) {
        const f = fc.f(hist, i, Hh, { k, t: origin, garch: g, har: harB });
        if (Number.isFinite(f) && f > 0) results[fc.name]![Hh]!.per.push({ t: origin, f, rv, r2: r * r });
      }
    }
    void t;
  }
  for (const Hh of HORIZONS) {
    console.log(`\n=== ${k}: forecasts of next-${Hh}h variance (hourly origins; realized proxy = Σ hourly r²; endpoint = r²) ===`);
    console.log('forecaster | period | n | QLIKE(RV) | QLIKE(r²)* | RMSE(σ) % | mean σ̂/σ_RV | mean r²/RV | ρ(σ̂, σ_RV)');
    for (const fc of forecasters) {
      const per = results[fc.name]![Hh]!.per;
      for (const [name, a, b] of [
        ['TUNE', TUNE_START, VALIDATE_START],
        ['VALIDATE', VALIDATE_START, END],
        ['ALL', TUNE_START, END],
      ] as const) {
        const xs = per.filter((x) => x.t >= a && x.t + Hh * HOUR <= b + (name === 'TUNE' ? Hh * HOUR : 0) && x.t < b);
        if (!xs.length) continue;
        const ql = mean(xs.map((x) => qlike(x.rv, x.f)));
        const ql2 = mean(xs.map((x) => (x.r2 / x.f) - Math.log(Math.max(x.r2, 1e-12) / x.f) - 1));
        const rmse = Math.sqrt(mean(xs.map((x) => (Math.sqrt(x.f) - Math.sqrt(x.rv)) ** 2)));
        const ratio = mean(xs.map((x) => Math.sqrt(x.f))) / mean(xs.map((x) => Math.sqrt(x.rv)));
        const end = mean(xs.map((x) => x.r2)) / mean(xs.map((x) => x.rv));
        const sf = xs.map((x) => Math.sqrt(x.f)), sr = xs.map((x) => Math.sqrt(x.rv));
        const mf = mean(sf), mr = mean(sr);
        let c = 0, vf = 0, vr = 0;
        for (let j = 0; j < xs.length; j++) { c += (sf[j]! - mf) * (sr[j]! - mr); vf += (sf[j]! - mf) ** 2; vr += (sr[j]! - mr) ** 2; }
        console.log(`${fc.name} | ${name} | ${xs.length} | ${fmt(ql, 3)} | ${fmt(ql2, 2)} | ${fmt(rmse * 100, 2)} | ${fmt(ratio, 2)} | ${fmt(end, 2)} | ${fmt(c / Math.sqrt(vf * vr), 2)}`);
      }
    }
    // blends
    for (const [label, names] of [
      ['blend EWMA3d+HAR', ['EWMA hl 3d (hourly r²)', 'HAR-RV (log; 4h,24h,7d; expanding OLS)']],
      ['blend EWMA3d+HAR+GARCH', ['EWMA hl 3d (hourly r²)', 'HAR-RV (log; 4h,24h,7d; expanding OLS)', 'GARCH(1,1) MLE (hourly, var-target)']],
      ['blend EWMA1d+EWMA7d', ['EWMA hl 1d (hourly r²)', 'EWMA hl 7d (hourly r²)']],
      ['blend EWMA3d+HARlev', ['EWMA hl 3d (hourly r²)', 'HAR-RV levels (Corsi; 4h,24h,7d; expanding OLS)']],
      ['blend EWMA3d+rv7d+GARCH', ['EWMA hl 3d (hourly r²)', 'rv 7d (flat)', 'GARCH(1,1) MLE (hourly, var-target)']],
    ] as const) {
      const lists = names.map((n) => results[n]![Hh]!.per);
      const byT = new Map<number, { f: number[]; rv: number; r2: number }>();
      lists.forEach((l) => l.forEach((x) => { const e = byT.get(x.t) ?? { f: [], rv: x.rv, r2: x.r2 }; e.f.push(x.f); byT.set(x.t, e); }));
      for (const [name, a, b] of [['TUNE', TUNE_START, VALIDATE_START], ['VALIDATE', VALIDATE_START, END], ['ALL', TUNE_START, END]] as const) {
        const xs = [...byT.entries()].filter(([t, e]) => t >= a && t < b && e.f.length === names.length).map(([, e]) => ({ f: mean(e.f), rv: e.rv }));
        if (!xs.length) continue;
        const ql = mean(xs.map((x) => qlike(x.rv, x.f)));
        const ratio = mean(xs.map((x) => Math.sqrt(x.f))) / mean(xs.map((x) => Math.sqrt(x.rv)));
        console.log(`${label} | ${name} | ${xs.length} | ${fmt(ql, 3)} | | | ${fmt(ratio, 2)} | |`);
      }
    }
  }
  if (garchP) console.log(`${k} GARCH last fit: ω=${garchP.omega.toExponential(3)} α=${garchP.alpha.toFixed(3)} β=${garchP.beta.toFixed(3)} persistence ${(garchP.alpha + garchP.beta).toFixed(4)} half-life ${(Math.log(0.5) / Math.log(garchP.alpha + garchP.beta)).toFixed(1)} h`);
  if (harB[24]) console.log(`${k} HAR(24h) last fit β = [${harB[24].map((x) => x.toFixed(3)).join(', ')}] (const, ln rv24h, ln rv7d/day, ln rv4h·6)`);
  if (harB[168]) console.log(`${k} HAR(7d) last fit β = [${harB[168].map((x) => x.toFixed(3)).join(', ')}]`);
}
void iso;
