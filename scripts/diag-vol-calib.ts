/**
 * Diagnostic: is the engine's 24 h price distribution calibrated on TUNE? For sampled decision times,
 * PIT of the realized S_end within the path set's S_T (should be uniform), coverage of the 5–95% band,
 * and E[(ln(S_end/S0)/σ24h)²] (should be ≈ 1). Also the volume level: realized next-24 h candle volume
 * vs the bootstrap's (7-day mean, raw and rescaled by the FHS factor s = σ_target/σ_sample) by s quintile.
 * Read-only; TUNE only.
 *   npx tsx scripts/diag-vol-calib.ts [n=400]
 */
import Database from 'better-sqlite3';
import { HistoricalDataSource } from '../src/data/source.ts';
import { POOL9, loadCandles } from '../src/data/history.ts';
import { DEFAULT_PARAMS, pathSetFor } from '../src/engine/evaluate.ts';
import { sigmaPerStepForTarget } from '../src/engine/paths.ts';
import { estimateSigma24h } from '../src/engine/vol.ts';
import { sha256Hex } from '../src/lib/hash.ts';

const N = Number(process.argv[2] ?? 400);
const TUNE_START = 1789171200;
const TUNE_END = 1793750400;
const H = 86_400;
const db = new Database('data/liquidityos.db', { readonly: true });
const src = new HistoricalDataSource(db as never, { now: TUNE_END + H });
src.reload();
const params = { ...DEFAULT_PARAMS, paths: 1000 };
const pits: number[] = [];
let z2 = 0;
let z2ewma = 0;
let z2hour = 0;
const absMoves: Array<{ f: number; r: number }> = [];
const volRows: Array<{ s: number; F: number; R: number }> = [];
const step = Math.floor((TUNE_END - H - TUNE_START) / N / 300) * 300;
for (let i = 0; i < N; i++) {
  const t = TUNE_START + i * step;
  const m = src.marketSync(t);
  const sig = estimateSigma24h(m, params);
  const ps = pathSetFor(m, params, sig.sigma24h, sha256Hex(`vol|${t}`));
  const Send = src.priceAtSync(t + H);
  let below = 0;
  let fAbs = 0;
  for (let p = 0; p < ps.paths; p++) {
    const ST = ps.S[p * (ps.steps + 1) + ps.steps]!;
    if (ST < Send) below++;
    fAbs += Math.abs(Math.log(ST / m.S));
  }
  pits.push(below / ps.paths);
  const r = Math.log(Send / m.S);
  z2 += (r / sig.sigma24h) ** 2;
  if (sig.sources.vrAdj) z2ewma += (r / sig.sources.vrAdj) ** 2;
  if (sig.sources.hourly) z2hour += (r / sig.sources.hourly) ** 2;
  absMoves.push({ f: fAbs / ps.paths, r: Math.abs(r) });
  const rr = m.returns5m;
  const mu = rr.reduce((a, b) => a + b, 0) / rr.length;
  const sdS = Math.sqrt(rr.reduce((a, b) => a + (b - mu) ** 2, 0) / rr.length);
  const sFac = sigmaPerStepForTarget(sig.sigma24h, rr, params.blockLen) / sdS;
  const F = (m.volumes5mUsd.reduce((a, b) => a + b, 0) / m.volumes5mUsd.length) * 288;
  const R = loadCandles(db as never, POOL9, t, t + H).reduce((a, c) => a + (c.endTs <= t + H && Number.isFinite(c.volumeUsd) ? c.volumeUsd : 0), 0);
  volRows.push({ s: sFac, F, R });
}
const inBand = pits.filter((p) => p >= 0.05 && p <= 0.95).length / N;
const lo = pits.filter((p) => p < 0.05).length / N;
const hi = pits.filter((p) => p > 0.95).length / N;
const meanPit = pits.reduce((a, b) => a + b, 0) / N;
console.log(`n=${N}: S_T PIT mean ${meanPit.toFixed(3)}; inside 5–95% ${(inBand * 100).toFixed(1)}% (below ${(lo * 100).toFixed(1)}%, above ${(hi * 100).toFixed(1)}%)`);
console.log(`E[z²] blend ${(z2 / N).toFixed(3)}  ewma·√VR ${(z2ewma / N).toFixed(3)}  hourly ${(z2hour / N).toFixed(3)}`);
const mf = absMoves.reduce((a, x) => a + x.f, 0) / N;
const mr = absMoves.reduce((a, x) => a + x.r, 0) / N;
console.log(`mean |24h log move| forecast ${mf.toFixed(4)} realized ${mr.toFixed(4)} ratio ${(mr / mf).toFixed(3)}`);
const dec = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
for (const p of pits) dec[Math.min(9, Math.floor(p * 10))]!++;
console.log('PIT deciles:', dec.map((d) => (d / N).toFixed(2)).join(' '));
const q = [...volRows].sort((a, b) => a.s - b.s);
console.log('volume: realized next-24h / bootstrap mean, by quintile of s = σ_target/σ_sample (raw volumes | rescaled by s)');
for (let i = 0; i < 5; i++) {
  const sl = q.slice(Math.floor((i * q.length) / 5), Math.floor(((i + 1) * q.length) / 5));
  const R = sl.reduce((a, x) => a + x.R, 0);
  console.log(`  s ${sl[0]!.s.toFixed(2)}–${sl[sl.length - 1]!.s.toFixed(2)}: raw ${(R / sl.reduce((a, x) => a + x.F, 0)).toFixed(3)} | rescaled ${(R / sl.reduce((a, x) => a + x.F * x.s, 0)).toFixed(3)}`);
}
