/**
 * Research 09 — outcome summary, oracle ceilings and univariate feature screens (DEV window only).
 *   npx tsx scripts/research/univariate.ts [--reps 500]
 * Needs data/cache/research09/dataset.json (scripts/research/build-dataset.ts).
 *
 * Periods: develop = decisions 2026-09-12 00:00 → 2026-11-03 00:00 (outcomes end ≤ 11-04, 24 h embargo),
 *          validate = decisions 2026-11-04 00:00 → 2026-12-03 21:00.
 * CIs: moving-block bootstrap over hourly rows, 48 h blocks (outcomes overlap 24 h); means also get
 * day-clustered CIs. Quintiles are formed within each period.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CACHE_DIR,
  type DataRow,
  blockBootstrapIndices,
  bootCI,
  clusteredMeanCI,
  effectiveN,
  expectedIL,
  fmt,
  isDevelop,
  isValidate,
  loadDataset,
  mean,
  pick,
  proxyExcess,
  quantile,
  spearman,
  std,
} from './lib.ts';

const argReps = process.argv.indexOf('--reps');
const REPS = argReps > 0 ? Number(process.argv[argReps + 1]) : 500;
const BLOCK = 48;

const rows = loadDataset();
const dev = rows.filter((r) => isDevelop(r.h));
const val = rows.filter((r) => isValidate(r.h));
const periods: Array<[string, DataRow[]]> = [
  ['develop', dev],
  ['validate', val],
];
console.log(`rows: ${rows.length}; develop ${dev.length} h, validate ${val.length} h; bootstrap ${REPS} reps, ${BLOCK} h blocks\n`);

// ------------------------------------------------------------------ 1. outcome summary
console.log('## 1. Realized 24 h excess vs holding the position\'s initial tokens, fresh centred $2,000 position, no costs (USD)');
console.log('period    width  n     n_eff  mean excess [day-clustered 95% CI]   mean fees  mean IL   sd excess  P(excess>0)  P(exit)  mean TIR');
for (const [name, P] of periods) {
  for (const w of ['2', '5', '10', '20']) {
    const ex = P.map((r) => r.out[w]!.excess);
    const ci = clusteredMeanCI(ex, P.map((r) => r.h));
    console.log(
      `${name.padEnd(9)} ±${w.padEnd(4)} ${String(P.length).padEnd(5)} ${effectiveN(ex).toFixed(0).padStart(5)}  ${fmt(ci.mean).padStart(7)} [${fmt(ci.lo)}, ${fmt(ci.hi)}]`.padEnd(70) +
        `${fmt(mean(P.map((r) => r.out[w]!.fees))).padStart(8)} ${fmt(mean(P.map((r) => r.out[w]!.il))).padStart(8)} ${std(ex).toFixed(2).padStart(9)}  ${((100 * ex.filter((x) => x > 0).length) / ex.length).toFixed(0).padStart(9)}%  ${((100 * P.filter((r) => r.out[w]!.exited).length) / P.length).toFixed(0).padStart(5)}%  ${mean(P.map((r) => r.out[w]!.tir)).toFixed(2)}`,
    );
  }
}
for (const [name, P] of periods) {
  const days = P.length / 24;
  const S0 = P[0]!.S0;
  const S1 = P[P.length - 1]!.S0;
  console.log(`${name}: HBAR ${S0.toFixed(4)} → ${S1.toFixed(4)} USD (${((S1 / S0 - 1) * 100).toFixed(1)}%) over ${days.toFixed(1)} d; mean |r24| ${(100 * mean(P.map((r) => Math.abs(r.r24)))).toFixed(2)}%, mean realized next-24h σ ${(100 * mean(P.map((r) => r.oracle.rvFwd!))).toFixed(2)}%, mean next-24h volume $${(mean(P.map((r) => r.oracle.volFwd!)) / 1e6).toFixed(2)}M`);
}

// variance decomposition and persistence
console.log('\nVariance decomposition of excess = fees + IL (pooled develop+validate):');
for (const w of ['5', '20']) {
  const all = [...dev, ...val];
  const fe = all.map((r) => r.out[w]!.fees);
  const il = all.map((r) => r.out[w]!.il);
  const ex = all.map((r) => r.out[w]!.excess);
  console.log(`  ±${w}%: sd(excess) ${std(ex).toFixed(2)}, sd(fees) ${std(fe).toFixed(2)}, sd(IL) ${std(il).toFixed(2)}, spearman(fees, excess) ${spearman(fe, ex).toFixed(2)}, spearman(IL, excess) ${spearman(il, ex).toFixed(2)}`);
}

// seasonality of the inputs (trailing 1 h volume / σ at each hour; develop only)
{
  const byHour = Array.from({ length: 24 }, () => ({ v: [] as number[], s: [] as number[] }));
  const wk = { we: { v: [] as number[], s: [] as number[] }, wd: { v: [] as number[], s: [] as number[] } };
  for (const r of dev) {
    const hh = (r.f.hourUTC! + 23) % 24; // the trailing hour [h−1, h)
    byHour[hh]!.v.push(r.f.vol1h!);
    byHour[hh]!.s.push(r.f.rv1h!);
    const d = new Date((r.h - 3600) * 1000).getUTCDay();
    const g = d === 0 || d === 6 ? wk.we : wk.wd;
    g.v.push(r.f.vol1h!);
    g.s.push(r.f.rv1h!);
  }
  const hv = byHour.map((b) => mean(b.v));
  const hs = byHour.map((b) => mean(b.s));
  const am = (xs: number[]) => xs.indexOf(Math.max(...xs));
  const an = (xs: number[]) => xs.indexOf(Math.min(...xs));
  console.log(
    `\nSeasonality (develop, trailing 1 h): volume by UTC hour max/min ${(Math.max(...hv) / Math.min(...hv)).toFixed(2)} (peak ${am(hv)}h, trough ${an(hv)}h), 1 h σ max/min ${(Math.max(...hs) / Math.min(...hs)).toFixed(2)} (peak ${am(hs)}h, trough ${an(hs)}h); weekend/weekday volume ${(mean(wk.we.v) / mean(wk.wd.v)).toFixed(2)}, σ ${(mean(wk.we.s) / mean(wk.wd.s)).toFixed(2)}. A 24 h position spans every hour once, so only the weekend share of the window can matter.`,
  );
  console.log(`  hourly volume profile ($k/h): ${hv.map((x) => (x / 1000).toFixed(0)).join(' ')}`);
  console.log(`  hourly 1 h σ profile (% daily-scaled): ${hs.map((x) => (100 * x).toFixed(1)).join(' ')}`);
}

// ------------------------------------------------------------------ 2. oracle ceilings (look-ahead)
console.log('\n## 2. Oracle ceilings — Spearman ρ of realized excess with LOOK-AHEAD quantities (not usable; upper bounds)');
const oracleFeats: Array<[string, (r: DataRow, w: string) => number]> = [
  ['realized next-24h σ (5-min RV)', (r) => r.oracle.rvFwd!],
  ['realized next-24h volume', (r) => r.oracle.volFwd!],
  ['realized next-24h in-range fee rate', (r, w) => r.oracle[`feeInRangeFwd${w}`]!],
  ['proxy E[excess] with realized σ + realized fee rate', (r, w) => proxyExcess(Number(w) / 100, r.oracle[`feeInRangeFwd${w}`]!, r.oracle.rvFwd!)],
  ['proxy with realized σ + trailing 24 h fee rate', (r, w) => proxyExcess(Number(w) / 100, r.f[`fee24h_${w}`]!, r.oracle.rvFwd!)],
  ['|realized 24 h log return| (endpoint)', (r) => Math.abs(r.r24)],
];
console.log('feature'.padEnd(52) + 'ρ ±5% dev  ρ ±5% val  ρ ±20% dev  ρ ±20% val');
for (const [name, fn] of oracleFeats) {
  const cells: string[] = [];
  for (const w of ['5', '20']) for (const [, P] of periods) cells.push(spearman(P.map((r) => fn(r, w)), P.map((r) => r.out[w]!.excess)).toFixed(2).padStart(10));
  console.log(name.padEnd(52) + cells.join(' '));
}
// how noisy is the endpoint IL even with the realized σ?
for (const w of [0.05, 0.2]) {
  const all = [...dev, ...val];
  const expIL = all.map((r) => expectedIL(w, r.oracle.rvFwd!));
  const realIL = all.map((r) => r.out[String(w * 100)]!.il);
  console.log(`  ±${w * 100}%: E[IL | realized σ] vs realized IL: spearman ${spearman(expIL, realIL).toFixed(2)}, mean E[IL] ${fmt(mean(expIL))} vs realized ${fmt(mean(realIL))}`);
}

// ------------------------------------------------------------------ 3. univariate screens
type FeatFn = (r: DataRow) => number;
const F = (k: string): FeatFn => (r) => r.f[k]!;
const features: Array<[string, FeatFn, string]> = [
  ['rv1h', F('rv1h'), 'vol'],
  ['rv4h', F('rv4h'), 'vol'],
  ['rv24h', F('rv24h'), 'vol'],
  ['rv7d', F('rv7d'), 'vol'],
  ['ewma12', F('ewma12'), 'vol'],
  ['ewma288', F('ewma288'), 'vol'],
  ['engSigma', F('engSigma'), 'vol'],
  ['vrRatio1h24h', F('vrRatio1h24h'), 'vol'],
  ['vrRatio4h7d', F('vrRatio4h7d'), 'vol'],
  ['vrRatio24h7d', F('vrRatio24h7d'), 'vol'],
  ['volvol24h', F('volvol24h'), 'vol'],
  ['volvol7d', F('volvol7d'), 'vol'],
  ['engVR(12)', F('engVR'), 'autocorr'],
  ['VR12_24h', F('VR12_24h'), 'autocorr'],
  ['VR48_7d', F('VR48_7d'), 'autocorr'],
  ['VR144_7d', F('VR144_7d'), 'autocorr'],
  ['maxJump24h', F('maxJump24h'), 'jumps'],
  ['jumpShare24h', F('jumpShare24h'), 'jumps'],
  ['ret1h', F('ret1h'), 'trend'],
  ['ret6h', F('ret6h'), 'trend'],
  ['ret24h', F('ret24h'), 'trend'],
  ['ret7d', F('ret7d'), 'trend'],
  ['absRet6h', F('absRet6h'), 'trend'],
  ['absRet24h', F('absRet24h'), 'trend'],
  ['trendZ24h', F('trendZ24h'), 'trend'],
  ['range24h', F('range24h'), 'range'],
  ['pos24h', F('pos24h'), 'range'],
  ['distExtreme24h', F('distExtreme24h'), 'range'],
  ['vol1h', F('vol1h'), 'volume'],
  ['lnVol24h', F('lnVol24h'), 'volume'],
  ['vol7d', F('vol7d'), 'volume'],
  ['volRatio1h24h', F('volRatio1h24h'), 'volume'],
  ['volRatio24h7d', F('volRatio24h7d'), 'volume'],
  ['n24h', F('n24h'), 'flow'],
  ['meanSize24h', F('meanSize24h'), 'flow'],
  ['medSize24h', F('medSize24h'), 'flow'],
  ['smallShare24h', F('smallShare24h'), 'flow'],
  ['smallVolShare24h', F('smallVolShare24h'), 'flow'],
  ['largeVolShare24h', F('largeVolShare24h'), 'flow'],
  ['imbalance24h', F('imbalance24h'), 'flow'],
  ['absImbalance24h', F('absImbalance24h'), 'flow'],
  ['reversal24h', F('reversal24h'), 'flow'],
  ['ticksPer1k24h', F('ticksPer1k24h'), 'flow'],
  ['lnL24h', F('lnL24h'), 'liquidity'],
  ['lnLchg24h7d', F('lnLchg24h7d'), 'liquidity'],
  ['lnLchg1h7d', F('lnLchg1h7d'), 'liquidity'],
  ['share(w)', (r) => NaN, 'liquidity'], // filled per width below
  ['fee24h(w)', (r) => NaN, 'fee yield'],
  ['fee7d(w)', (r) => NaN, 'fee yield'],
  ['volPerVar24h', F('volPerVar24h'), 'fee/LVR'],
  ['volPerVar7d', F('volPerVar7d'), 'fee/LVR'],
  ['fee24h(w)/rv24h²', (r) => NaN, 'fee/LVR'],
  ['proxy(fee24h, rv24h)', (r) => NaN, 'fee/LVR'],
  ['proxy(fee7d, rv7d)', (r) => NaN, 'fee/LVR'],
  ['proxy(fee24h, engSigma)', (r) => NaN, 'fee/LVR'],
  ['hourUTC', F('hourUTC'), 'calendar'],
  ['weekendFwd', F('weekendFwd'), 'calendar'],
  ['lagExcess(w)', (r) => NaN, 'persistence'],
  ['lagAbsR24', F('lagAbsR24'), 'persistence'],
];
function featFor(name: string, fn: FeatFn, w: string): FeatFn {
  const W = Number(w) / 100;
  switch (name) {
    case 'share(w)':
      return (r) => r.f[`share${w}`]!;
    case 'fee24h(w)':
      return (r) => r.f[`fee24h_${w}`]!;
    case 'fee7d(w)':
      return (r) => r.f[`fee7d_${w}`]!;
    case 'fee24h(w)/rv24h²':
      return (r) => r.f[`fee24h_${w}`]! / r.f.rv24h! ** 2;
    case 'proxy(fee24h, rv24h)':
      return (r) => proxyExcess(W, r.f[`fee24h_${w}`]!, r.f.rv24h!);
    case 'proxy(fee7d, rv7d)':
      return (r) => proxyExcess(W, r.f[`fee7d_${w}`]!, r.f.rv7d!);
    case 'proxy(fee24h, engSigma)':
      return (r) => proxyExcess(W, r.f[`fee24h_${w}`]!, r.f.engSigma!);
    case 'lagExcess(w)':
      return (r) => r.f[`lagExcess${w}`]!;
    default:
      return fn;
  }
}

const boots = new Map<string, Int32Array[]>();
for (const [name, P] of periods) boots.set(name, blockBootstrapIndices(P.length, BLOCK, REPS, name === 'develop' ? 11 : 22));

interface Res {
  rho: number;
  lo: number;
  hi: number;
  q5q1: number;
  qlo: number;
  qhi: number;
  rhoFees: number;
  rhoIL: number;
}
function screen(P: DataRow[], bs: Int32Array[], fx: number[], w: string): Res {
  const y = P.map((r) => r.out[w]!.excess);
  const ok = fx.map((x, i) => Number.isFinite(x) && Number.isFinite(y[i]!));
  const idxOk = ok.map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
  const xs = idxOk.map((i) => fx[i]!);
  const ys = idxOk.map((i) => y[i]!);
  const rho = spearman(xs, ys);
  const [lo, hi] = bootCI((b) => {
    const bb = Int32Array.from(b).filter((i) => ok[i]!);
    return spearman(pick(fx, bb), pick(y, bb));
  }, bs);
  const q20 = quantile(xs, 0.2);
  const q80 = quantile(xs, 0.8);
  const grp = fx.map((x) => (!Number.isFinite(x) ? 0 : x >= q80 ? 1 : x <= q20 ? -1 : 0));
  const spread = (b: ArrayLike<number>) => {
    let st = 0;
    let nt = 0;
    let sb = 0;
    let nb = 0;
    for (let k = 0; k < b.length; k++) {
      const i = b[k]!;
      if (grp[i] === 1) {
        st += y[i]!;
        nt++;
      } else if (grp[i] === -1) {
        sb += y[i]!;
        nb++;
      }
    }
    return st / nt - sb / nb;
  };
  const q5q1 = spread(Array.from({ length: P.length }, (_, i) => i));
  const [qlo, qhi] = bootCI((b) => spread(b), bs);
  const rhoFees = spearman(xs, idxOk.map((i) => P[i]!.out[w]!.fees));
  const rhoIL = spearman(xs, idxOk.map((i) => P[i]!.out[w]!.il));
  return { rho, lo, hi, q5q1, qlo, qhi, rhoFees, rhoIL };
}

const results: Record<string, Record<string, Record<string, Res>>> = {};
for (const w of ['5', '20']) {
  console.log(`\n## 3. Univariate screens, ±${w}% (outcome = realized 24 h excess; ρ = Spearman with block-bootstrap 95% CI; Q5−Q1 = top-minus-bottom quintile mean excess, USD)`);
  console.log('feature              group        | develop ρ [CI]          Q5−Q1 [CI]               ρ(fees) ρ(IL) | validate ρ [CI]         Q5−Q1 [CI]               ρ(fees) ρ(IL) | rep');
  let sigDev = 0;
  let sigVal = 0;
  let rep = 0;
  for (const [name, fn0, group] of features) {
    const fn = featFor(name, fn0, w);
    const line: string[] = [`${name.padEnd(20)} ${group.padEnd(12)} |`];
    const rs: Record<string, Res> = {};
    for (const [pname, P] of periods) {
      const res = screen(P, boots.get(pname)!, P.map(fn), w);
      rs[pname] = res;
      line.push(
        `${fmt(res.rho).padStart(6)} [${fmt(res.lo)}, ${fmt(res.hi)}]`.padEnd(24) +
          `${fmt(res.q5q1).padStart(7)} [${fmt(res.qlo, 1)}, ${fmt(res.qhi, 1)}]`.padEnd(25) +
          `${fmt(res.rhoFees).padStart(6)} ${fmt(res.rhoIL).padStart(5)} |`,
      );
    }
    const d = rs.develop!;
    const v = rs.validate!;
    const sd = d.lo > 0 || d.hi < 0;
    const sv = v.lo > 0 || v.hi < 0;
    if (sd) sigDev++;
    if (sv) sigVal++;
    const replicates = sd && sv && Math.sign(d.rho) === Math.sign(v.rho);
    if (replicates) rep++;
    line.push(replicates ? ' YES' : sd || sv ? (sd ? ' dev' : ' val') : '');
    results[w] ??= {};
    results[w]![name] = rs;
    console.log(line.join(' '));
  }
  console.log(`±${w}%: ${features.length} features; CI excludes 0 in develop: ${sigDev}, in validate: ${sigVal}, both with the same sign: ${rep}`);
}

// ------------------------------------------------------------------ markdown table for research/09
{
  const c = (r: Res) => `${fmt(r.rho)} [${fmt(r.lo)}, ${fmt(r.hi)}]`;
  const q = (r: Res) => `${fmt(r.q5q1, 1)} [${fmt(r.qlo, 1)}, ${fmt(r.qhi, 1)}]`;
  const sig = (r: Res) => r.lo > 0 || r.hi < 0;
  const lines = [
    '| Feature | Group | ±5% ρ develop | ±5% ρ validate | ±5% Q5−Q1 develop | ±5% Q5−Q1 validate | ±20% ρ develop | ±20% ρ validate | ±20% Q5−Q1 develop | ±20% Q5−Q1 validate |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const [name, , group] of features) {
    const a = results['5']![name]!;
    const b = results['20']![name]!;
    const cell = (r: Res, s2: string) => (sig(r) ? `**${s2}**` : s2);
    lines.push(
      `| ${name} | ${group} | ${cell(a.develop!, c(a.develop!))} | ${cell(a.validate!, c(a.validate!))} | ${q(a.develop!)} | ${q(a.validate!)} | ${cell(b.develop!, c(b.develop!))} | ${cell(b.validate!, c(b.validate!))} | ${q(b.develop!)} | ${q(b.validate!)} |`,
    );
  }
  const out = path.join(CACHE_DIR, 'univariate-table.md');
  fs.writeFileSync(out, lines.join('\n') + '\n');
  console.log(`\nmarkdown table written to ${out}`);
}
