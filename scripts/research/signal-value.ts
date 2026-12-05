/**
 * Research 09 — how strong would a timing signal have to be, and what can this sample detect?
 * (DEV window only.)   npx tsx scripts/research/signal-value.ts
 *
 * 1. Value of a hypothetical signal with Spearman ρ against the realized 24 h excess: Gaussian-copula
 *    signals s = ρₚ·z(y) + √(1−ρₚ²)·ε (ρₚ = 2 sin(πρ/6)) on the empirical outcome distribution of each period;
 *    mean realized excess of the top-q hours by s, minus the engine transition cost per deploy measured in the
 *    policy simulation (≈ $0.95 for ±5 %, $0.50 for ±20 %). 400 draws.
 * 2. Minimum detectable ρ: 1.96 × the block-bootstrap SE of ρ under the null (signal = shuffled 48 h blocks).
 * 3. The one feature family that was negative in every develop week — the past-24h drift (ret24h, pos24h):
 *    flagged-minus-unflagged mean excess with block-bootstrap CIs, per period.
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
  ranks,
  rng,
  spearman,
  std,
} from './lib.ts';

const rows = loadDataset();
const periods: Array<[string, DataRow[]]> = [
  ['develop', rows.filter((r) => isDevelop(r.h))],
  ['validate', rows.filter((r) => isValidate(r.h))],
];
const COST: Record<string, number> = { '5': 0.95, '20': 0.5 };

/** Inverse standard normal CDF (Acklam). */
function invPhi(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pl) return -invPhi(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

console.log('## 1. Value of a hypothetical timing signal (mean realized excess of the flagged hours, after the per-deploy transition cost)');
for (const w of ['5', '20']) {
  for (const [pn, P] of periods) {
    const y = P.map((r) => r.out[w]!.excess);
    const n = y.length;
    const rk = ranks(y);
    const zy = Array.from(rk, (x) => invPhi((x + 0.5) / n));
    const R = rng(4242);
    const gauss = () => {
      const u1 = Math.max(1e-12, R());
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * R());
    };
    const cells: string[] = [];
    for (const rho of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5]) {
      const rp = 2 * Math.sin((Math.PI * rho) / 6);
      const res: string[] = [];
      for (const q of [0.2, 0.3, 0.5]) {
        let acc = 0;
        const draws = 400;
        for (let d = 0; d < draws; d++) {
          const s = zy.map((z) => rp * z + Math.sqrt(1 - rp * rp) * gauss());
          const idx = s.map((_, i) => i).sort((a, b) => s[b]! - s[a]!).slice(0, Math.floor(q * n));
          acc += mean(idx.map((i) => y[i]!));
        }
        res.push(fmt(acc / draws - COST[w]!, 1));
      }
      cells.push(`ρ=${rho.toFixed(2)}: ${res.join('/')}`);
    }
    console.log(`±${w}% ${pn.padEnd(8)} (all-hours mean ${fmt(mean(y) - COST[w]!, 1)}, sd ${std(y).toFixed(1)}) top 20%/30%/50%: ${cells.join(' | ')}`);
  }
}

console.log('\n## 2. Minimum detectable Spearman ρ (1.96 × null SE from 48 h block-shuffled signals)');
for (const [pn, P] of periods) {
  const y = P.map((r) => r.out['5']!.excess);
  const x = P.map((r) => r.f.rv24h!);
  const R = rng(99);
  const B = 48;
  const nb = Math.ceil(y.length / B);
  const vals: number[] = [];
  for (let k = 0; k < 500; k++) {
    // shuffle 48 h blocks of the feature against the outcome (keeps both autocorrelations, breaks alignment)
    const order = Array.from({ length: nb }, (_, i) => i);
    for (let i = nb - 1; i > 0; i--) {
      const j = Math.floor(R() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const xs: number[] = [];
    for (const b of order) for (let i = b * B; i < Math.min(x.length, (b + 1) * B); i++) xs.push(x[i]!);
    vals.push(spearman(xs, y));
  }
  console.log(`${pn}: null sd of ρ ${std(vals).toFixed(3)} → minimum detectable |ρ| ≈ ${(1.96 * std(vals)).toFixed(2)} (n = ${y.length} h)`);
}

console.log('\n## 3. Past-24h drift (and weekend) as a loss-reducing gate: mean excess (flagged) − mean excess (unflagged), block-bootstrap 95% CI');
const gates: Array<[string, (r: DataRow) => boolean]> = [
  ['ret24h ≤ 0', (r) => r.f.ret24h! <= 0],
  ['pos24h ≤ 0.5', (r) => r.f.pos24h! <= 0.5],
  ['ret24h ≤ 0 AND pos24h ≤ 0.5', (r) => r.f.ret24h! <= 0 && r.f.pos24h! <= 0.5],
  ['weekendFwd ≥ 0.5 (Sat/Sun)', (r) => r.f.weekendFwd! >= 0.5],
];
for (const [gn, g] of gates) {
  for (const w of ['5', '20']) {
    const cells: string[] = [];
    for (const [pn, P] of periods) {
      const y = P.map((r) => r.out[w]!.excess);
      const fl = P.map(g);
      const diff = (idx: ArrayLike<number>) => {
        let a = 0;
        let na = 0;
        let b = 0;
        let nb = 0;
        for (let k = 0; k < idx.length; k++) {
          const i = idx[k]!;
          if (fl[i]) (a += y[i]!), na++;
          else (b += y[i]!), nb++;
        }
        return a / na - b / nb;
      };
      const all = Array.from({ length: P.length }, (_, i) => i);
      const bs = blockBootstrapIndices(P.length, 48, 1000, pn === 'develop' ? 7 : 8);
      const [lo, hi] = bootCI(diff, bs);
      const F = P.filter(g);
      const [flo, fhi] = bootCI((b) => {
        const xs = Array.from(b).filter((i) => fl[i]!);
        return mean(pick(y, Int32Array.from(xs)));
      }, bs);
      cells.push(`${pn}: covers ${((100 * F.length) / P.length).toFixed(0)}%, flagged ${fmt(mean(F.map((r) => r.out[w]!.excess)))} [${fmt(flo)}, ${fmt(fhi)}], diff ${fmt(diff(all))} [${fmt(lo)}, ${fmt(hi)}]`);
    }
    console.log(`${gn.padEnd(28)} ±${w.padEnd(3)} ${cells.join(' | ')}`);
    if (gn.startsWith('weekend')) {
      const parts = periods.map(([pn, P]) => {
        const F = P.filter(g);
        const N = P.filter((r) => !g(r));
        const ratio = (G: DataRow[]) => mean(G.map((r) => r.out[w]!.fees)) / -mean(G.map((r) => r.out[w]!.il));
        return `${pn} fees/|IL| weekend ${ratio(F).toFixed(2)} vs weekday ${ratio(N).toFixed(2)}`;
      });
      console.log(`${''.padEnd(33)}${parts.join(' | ')}`);
    }
  }
}

console.log('\n## 4. Stability: weekly breakdown (weeks from 2026-09-12 00:00 UTC; ±5 %)');
for (const [pn, P] of periods) {
  const wk = new Map<number, DataRow[]>();
  for (const r of P) {
    const k = Math.floor((r.h - 1789171200) / (7 * 86400));
    const a = wk.get(k) ?? [];
    a.push(r);
    wk.set(k, a);
  }
  const W = [...wk.values()];
  console.log(`${pn}: weekly mean excess ±5% ${W.map((G) => fmt(mean(G.map((r) => r.out['5']!.excess)), 1)).join(' ')}`);
  console.log(`${''.padEnd(pn.length)}  weekly fees/|IL| ±5% ${W.map((G) => (mean(G.map((r) => r.out['5']!.fees)) / -mean(G.map((r) => r.out['5']!.il))).toFixed(2)).join(' ')}`);
  console.log(`${''.padEnd(pn.length)}  weekly ρ(ret24h, excess ±5%) ${W.map((G) => fmt(spearman(G.map((r) => r.f.ret24h!), G.map((r) => r.out['5']!.excess)))).join(' ')}`);
  const up = P.filter((r) => r.f.ret24h! > 0);
  const dn = P.filter((r) => r.f.ret24h! <= 0);
  console.log(
    `${''.padEnd(pn.length)}  after ret24h > 0: mean |r24| ${(100 * mean(up.map((r) => Math.abs(r.r24)))).toFixed(2)}%, mean r24 ${(100 * mean(up.map((r) => r.r24))).toFixed(2)}%; after ret24h ≤ 0: mean |r24| ${(100 * mean(dn.map((r) => Math.abs(r.r24)))).toFixed(2)}%, mean r24 ${(100 * mean(dn.map((r) => r.r24))).toFixed(2)}%`,
  );
}
