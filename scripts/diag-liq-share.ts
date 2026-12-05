/**
 * Diagnostic: why the realized liquidity share ℓ/(L_swap+ℓ) is below the profile's ℓ/(L_profile(S)+ℓ)
 * on the SAME realized path (TUNE only, read-only). Volume-weighted Σ vin·share for several L models,
 * relative to the actual post-swap L of each swap in the 24 h after a decision time t.
 *   profile       = former 'tick-buckets' model (median L per tick bucket, past 24 h)
 *   profileFuture = the same built from the next 24 h (contemporaneous, not available ex ante)
 *   curL          = active L after the last swap before t;  preL = previous swap's L (trivial check)
 *   median24h / vwHarm24h = constant median / volume-weighted harmonic mean of the past 24 h
 *   effective7d   = the new 'effective' model (volume-weighted harmonic mean of the past 7 days)
 *
 *   npx tsx scripts/diag-liq-share.ts [n=200]
 */
import Database from 'better-sqlite3';
import { loadSwaps } from '../src/data/history.ts';
import { HistoricalDataSource, profileFromSwapObservations } from '../src/data/source.ts';
import { liquidityForCapital, toRawL } from '../src/engine/clmm.ts';
import { liquidityLookup } from '../src/engine/simulate.ts';
import { priceFromSwap, USDC_SCALE, WHBAR_SCALE } from '../src/engine/valuation.ts';

const N = Number(process.argv[2] ?? 200);
const TUNE_START = 1789171200;
const TUNE_END = 1793750400;
const H = 86_400;
const db = new Database('data/liquidityos.db', { readonly: true });
const src = new HistoricalDataSource(db as never, { now: TUNE_END + H, liquidityModel: 'tick-buckets' });
src.reload();
const srcEff = new HistoricalDataSource(db as never, { now: TUNE_END + H, liquidityModel: 'effective' });
srcEff.reload();

type Model = 'actual' | 'profile' | 'profileFuture' | 'curL' | 'preL' | 'median24h' | 'vwHarm24h' | 'effective7d';
const models: Model[] = ['actual', 'profile', 'profileFuture', 'curL', 'preL', 'median24h', 'vwHarm24h', 'effective7d'];
const hourBins = [0, 1, 3, 6, 12, 24];
const acc: Record<string, Record<Model, number>> = {};
const volAcc: Record<string, number> = {};
const key = (h: number) => {
  for (let i = hourBins.length - 2; i >= 0; i--) if (h >= hourBins[i]!) return `${hourBins[i]}-${hourBins[i + 1]}h`;
  return '?';
};
const add = (k: string, m: Record<Model, number>, v: number) => {
  acc[k] ??= Object.fromEntries(models.map((x) => [x, 0])) as Record<Model, number>;
  for (const x of models) acc[k]![x] += m[x];
  volAcc[k] = (volAcc[k] ?? 0) + v;
};
// liquidity relative ratios
let sizeRows: Array<{ vin: number; ratio: number }> = [];

const step = Math.floor((TUNE_END - H - TUNE_START) / N / 3600) * 3600;
for (let i = 0; i < N; i++) {
  const t = TUNE_START + i * step + 3600 * (i % 7);
  const S0 = src.priceAtSync(t);
  const lraw = toRawL(liquidityForCapital(S0, S0 * 0.95, S0 * 1.05, 2000).L);
  const prof = src.profileAt(t);
  const effP = srcEff.profileAt(t);
  const eff = 'constantLraw' in effP ? effP.constantLraw : NaN;
  const look = liquidityLookup(prof);
  const past = loadSwaps(db as never, t - H, t);
  const fut = loadSwaps(db as never, t, t + H);
  const futProf = profileFromSwapObservations(fut.map((s) => ({ tick: s.tick, liquidity: Number(s.liquidity) })));
  const lookF = futProf ? liquidityLookup(futProf) : look;
  const curL = past.length ? Number(past[past.length - 1]!.liquidity) : look(S0);
  const pastL = past.map((s) => Number(s.liquidity)).sort((a, b) => a - b);
  const med24 = pastL.length ? pastL[pastL.length >> 1]! : curL;
  let num = 0;
  let den = 0;
  for (const s of past) {
    const a0 = Number(s.amount0);
    const a1 = Number(s.amount1);
    const vin = a0 > 0 ? a0 / USDC_SCALE : (a1 / WHBAR_SCALE) * priceFromSwap(s);
    num += vin;
    den += vin / Number(s.liquidity);
  }
  const vwHarm = den > 0 ? num / den : curL;
  let prevL = curL;
  for (const s of fut) {
    const a0 = Number(s.amount0);
    const a1 = Number(s.amount1);
    const Ssw = priceFromSwap(s);
    const vin = a0 > 0 ? a0 / USDC_SCALE : (a1 / WHBAR_SCALE) * Ssw;
    const L = Number(s.liquidity);
    const sh = (x: number) => vin * (lraw / (Math.max(0, x) + lraw));
    const rec = { actual: sh(L), profile: sh(look(Ssw)), profileFuture: sh(lookF(Ssw)), curL: sh(curL), preL: sh(prevL), median24h: sh(med24), vwHarm24h: sh(vwHarm), effective7d: sh(eff) };
    add(key((s.ts - t) / 3600), rec, vin);
    add('ALL', rec, vin);
    sizeRows.push({ vin, ratio: L / look(Ssw) });
    prevL = L;
  }
}
console.log(`n=${N} TUNE decision times; Σ vin·ℓ/(L+ℓ) per L model, as a ratio actual/model (1 = model unbiased)`);
console.log('bin'.padEnd(8), ...models.map((m) => m.padStart(13)));
for (const [k, a] of Object.entries(acc)) console.log(k.padEnd(8), ...models.map((m) => (a.actual / a[m]).toFixed(3).padStart(13)));
// size buckets: L_actual / L_profile by swap size
sizeRows = sizeRows.sort((a, b) => a.vin - b.vin);
const qs = [0, 0.5, 0.9, 0.99, 1];
const tot = sizeRows.reduce((a, r) => a + r.vin, 0);
console.log('\nL_actual/L_profile by swap size (volume-weighted mean of the ratio; volume share):');
for (let j = 0; j + 1 < qs.length; j++) {
  const sl = sizeRows.slice(Math.floor(qs[j]! * sizeRows.length), Math.floor(qs[j + 1]! * sizeRows.length));
  const v = sl.reduce((a, r) => a + r.vin, 0);
  const rr = sl.reduce((a, r) => a + r.vin * r.ratio, 0) / v;
  const med = [...sl].sort((a, b) => a.ratio - b.ratio)[sl.length >> 1]?.ratio ?? NaN;
  console.log(`  size q${qs[j]}–q${qs[j + 1]}: max vin $${sl[sl.length - 1]?.vin.toFixed(0)}, vol share ${(v / tot).toFixed(3)}, vw mean ratio ${rr.toFixed(3)}, median ratio ${med.toFixed(3)}`);
}
