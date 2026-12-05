/**
 * Research 09 — do better forecasts of the engine's own inputs (σ₂₄ₕ, volume / in-range fee rate) rank
 * hours better? (DEV window only.)
 *   npx tsx scripts/research/forecast-inputs.ts
 *
 * 1. σ forecasts vs the realized next-24h σ (5-min RV over (h, h+24h]) and vs the 24 h endpoint |r|:
 *    Spearman, QLIKE, mean bias. HAR = OLS of ln σ_fwd on ln rv1h, ln rv4h, ln rv24h, ln rv7d, fitted on
 *    develop only (in-sample there, out-of-sample on validate).
 * 2. Volume / in-range fee forecasts vs realized.
 * 3. Ranking: the structural expected excess proxy F̂·E[TIR | σ̂] + E[IL | σ̂] with each (σ̂, F̂) pair, vs the
 *    realized excess — including LOOK-AHEAD (oracle) inputs as the ceiling.
 * 4. Level: E[r24²] vs E[σ_fwd²] (daily variance ratio) — calibration of the IL level.
 */
import {
  type DataRow,
  blockBootstrapIndices,
  bootCI,
  fmt,
  isDevelop,
  isValidate,
  loadDataset,
  mean,
  pick,
  proxyExcess,
  quantile,
  ridge,
  spearman,
} from './lib.ts';

const rows = loadDataset();
const dev = rows.filter((r) => isDevelop(r.h));
const val = rows.filter((r) => isValidate(r.h));
const periods: Array<[string, DataRow[]]> = [
  ['develop', dev],
  ['validate', val],
];

// ---------------------------------------------------------------- HAR fit on develop
/** σ floor (0.2 %/day) so that an hour without any price move does not produce ln 0. */
const fl = (x: number) => Math.max(x, 0.002);
const harX = (r: DataRow) => [1, Math.log(fl(r.f.rv1h!)), Math.log(fl(r.f.rv4h!)), Math.log(fl(r.f.rv24h!)), Math.log(fl(r.f.rv7d!))];
const harB = ridge(dev.map(harX), dev.map((r) => Math.log(fl(r.oracle.rvFwd!))), 0);
// smearing correction for the log model
const harResid = dev.map((r) => Math.log(fl(r.oracle.rvFwd!)) - harX(r).reduce((s, x, j) => s + x * harB[j]!, 0));
const smear = mean(harResid.map((e) => Math.exp(2 * e))) ** 0.5;
const har = (r: DataRow) => Math.exp(harX(r).reduce((s, x, j) => s + x * harB[j]!, 0)) * smear;
console.log(`HAR (develop OLS) ln σ_fwd = ${harB.map((b) => b.toFixed(3)).join(', ')} on [1, ln rv1h, ln rv4h, ln rv24h, ln rv7d]; smearing ×${smear.toFixed(3)}; n=${dev.length}`);

type Fc = [string, (r: DataRow) => number];
const sigmaFcs: Fc[] = [
  ['rv1h', (r) => fl(r.f.rv1h!)],
  ['rv4h', (r) => fl(r.f.rv4h!)],
  ['rv24h', (r) => fl(r.f.rv24h!)],
  ['rv7d', (r) => fl(r.f.rv7d!)],
  ['ewma12', (r) => fl(r.f.ewma12!)],
  ['ewma48', (r) => fl(r.f.ewma48!)],
  ['ewma288', (r) => fl(r.f.ewma288!)],
  ['engine σ (vol.ts, DEV-only inputs)', (r) => fl(r.f.engSigma!)],
  ['HAR (fit on develop)', har],
];

const qlike = (real: number, fc: number) => {
  const q = (real * real) / (fc * fc);
  return q - Math.log(q) - 1;
};

console.log('\n## 1. σ₂₄ₕ forecasts');
console.log('forecast'.padEnd(36) + '| develop: ρ(σ_fwd) QLIKE  bias σ̂/σ_fwd  ρ(|r24|) | validate: ρ(σ_fwd) QLIKE  bias σ̂/σ_fwd  ρ(|r24|)');
for (const [name, fn] of sigmaFcs) {
  const cells: string[] = [];
  for (const [, P] of periods) {
    const fc = P.map(fn);
    const real = P.map((r) => r.oracle.rvFwd!);
    const ab = P.map((r) => Math.abs(r.r24));
    cells.push(
      `${spearman(fc, real).toFixed(2).padStart(10)} ${mean(P.map((r, i) => qlike(real[i]!, fc[i]!))).toFixed(3).padStart(6)} ${mean(fc.map((x, i) => x / real[i]!)).toFixed(2).padStart(11)} ${spearman(fc, ab).toFixed(2).padStart(10)}`,
    );
  }
  console.log(name.padEnd(36) + '|' + cells.join('  |'));
}
console.log('(oracle) σ_fwd itself'.padEnd(36) + '|' + periods.map(([, P]) => `${'1.00'.padStart(10)} ${'0'.padStart(6)} ${'1.00'.padStart(11)} ${spearman(P.map((r) => r.oracle.rvFwd!), P.map((r) => Math.abs(r.r24))).toFixed(2).padStart(10)}`).join('  |'));

// ---------------------------------------------------------------- volume / fee forecasts
console.log('\n## 2. Volume and in-range fee-rate forecasts (next 24 h)');
const volX = (r: DataRow) => [1, Math.log(r.f.vol1h! * 24 + 1), Math.log(r.f.vol4h! * 6 + 1), Math.log(r.f.vol24h!), Math.log(r.f.vol7d!)];
const volB = ridge(dev.map(volX), dev.map((r) => Math.log(r.oracle.volFwd!)), 0);
const volHar = (r: DataRow) => Math.exp(volX(r).reduce((s, x, j) => s + x * volB[j]!, 0));
const volFcs: Fc[] = [
  ['24 × vol1h', (r) => 24 * r.f.vol1h!],
  ['vol24h', (r) => r.f.vol24h!],
  ['vol7d (per day)', (r) => r.f.vol7d!],
  ['HAR-volume (fit on develop)', volHar],
];
console.log('forecast'.padEnd(30) + '| develop: ρ  median ratio fc/real | validate: ρ  median ratio fc/real');
for (const [name, fn] of volFcs) {
  const c = periods.map(([, P]) => {
    const fc = P.map(fn);
    const real = P.map((r) => r.oracle.volFwd!);
    return `${spearman(fc, real).toFixed(2).padStart(6)} ${quantile(fc.map((x, i) => x / real[i]!), 0.5).toFixed(2).padStart(10)}`;
  });
  console.log(name.padEnd(30) + '|' + c.join('              |'));
}
for (const w of ['5', '20']) {
  for (const [name, key] of [
    [`fee24h_${w} (trailing 24 h in-range fee rate)`, `fee24h_${w}`],
    [`fee7d_${w}`, `fee7d_${w}`],
  ] as const) {
    const c = periods.map(([, P]) => {
      const fc = P.map((r) => r.f[key]!);
      const real = P.map((r) => r.oracle[`feeInRangeFwd${w}`]!);
      return `${spearman(fc, real).toFixed(2).padStart(6)} ${quantile(fc.map((x, i) => x / real[i]!), 0.5).toFixed(2).padStart(10)}`;
    });
    console.log(name.padEnd(30) + '|' + c.join('              |'));
  }
}

// ---------------------------------------------------------------- ranking with structural proxies
console.log('\n## 3. Ranking hours by the structural proxy E[excess] = F̂·E[TIR|σ̂] + E[IL|σ̂] (Spearman with realized excess, block-bootstrap 95% CI)');
const boots = new Map(periods.map(([n, P]) => [n, blockBootstrapIndices(P.length, 48, 500, n === 'develop' ? 31 : 32)]));
const sigmaChoices: Fc[] = [
  ['rv24h', (r) => fl(r.f.rv24h!)],
  ['rv7d', (r) => fl(r.f.rv7d!)],
  ['engine σ', (r) => fl(r.f.engSigma!)],
  ['HAR', har],
  ['ORACLE σ_fwd', (r) => fl(r.oracle.rvFwd!)],
  ['ORACLE |r24|·√(π/2)', (r) => Math.max(1e-4, Math.abs(r.r24) * Math.sqrt(Math.PI / 2))],
];
for (const w of ['5', '20']) {
  const W = Number(w) / 100;
  const feeChoices: Array<[string, (r: DataRow) => number]> = [
    ['fee24h', (r) => r.f[`fee24h_${w}`]!],
    ['fee7d', (r) => r.f[`fee7d_${w}`]!],
    ['HAR-vol scaled', (r) => r.f[`fee24h_${w}`]! * (volHar(r) / r.f.vol24h!)],
    ['ORACLE fee', (r) => r.oracle[`feeInRangeFwd${w}`]!],
  ];
  console.log(`±${w}%: σ̂ \\ F̂ → ${feeChoices.map((f) => f[0]).join(' | ')}   (each cell: develop ρ [CI] / validate ρ [CI])`);
  for (const [sn, sf] of sigmaChoices) {
    const cells: string[] = [];
    for (const [, ff] of feeChoices) {
      const c = periods.map(([pn, P]) => {
        const x = P.map((r) => proxyExcess(W, ff(r), sf(r)));
        const y = P.map((r) => r.out[w]!.excess);
        const [lo, hi] = bootCI((b) => spearman(pick(x, b), pick(y, b)), boots.get(pn)!);
        return `${fmt(spearman(x, y))} [${fmt(lo)},${fmt(hi)}]`;
      });
      cells.push(c.join(' / '));
    }
    console.log(`  ${sn.padEnd(22)} ${cells.join(' | ')}`);
  }
}

// ---------------------------------------------------------------- level calibration
console.log('\n## 4. IL level: is the 24 h endpoint variance larger than the 5-min path variance?');
for (const [pn, P] of periods) {
  const r2 = mean(P.map((r) => r.r24 * r.r24));
  const rv2 = mean(P.map((r) => r.oracle.rvFwd! ** 2));
  const eng2 = mean(P.map((r) => r.f.engSigma! ** 2));
  // non-overlapping daily returns at hour 0 only
  const daily = P.filter((r) => new Date(r.h * 1000).getUTCHours() === 0);
  const r2d = mean(daily.map((r) => r.r24 * r.r24));
  const rv2d = mean(daily.map((r) => r.oracle.rvFwd! ** 2));
  console.log(
    `${pn}: mean r24² / mean σ_fwd² = ${(r2 / rv2).toFixed(2)} (all hours), ${(r2d / rv2d).toFixed(2)} (${daily.length} non-overlapping 00:00 UTC days); mean r24² / mean engine σ² = ${(r2 / eng2).toFixed(2)}; √ mean r24² = ${(100 * Math.sqrt(r2)).toFixed(2)}% vs √ mean σ_fwd² = ${(100 * Math.sqrt(rv2)).toFixed(2)}% vs √ mean engine σ² = ${(100 * Math.sqrt(eng2)).toFixed(2)}%`,
  );
}
