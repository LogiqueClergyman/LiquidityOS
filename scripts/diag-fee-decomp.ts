/**
 * Diagnostic: forecast vs realized V2 fees decomposed into factors, for fresh ±w% $2,000 ranges centred
 * on S at sampled TUNE decision times, on the 24 h after each decision (read-only; TUNE only).
 *
 *   fees = volume × (volume-weighted time in range) × (liquidity share ℓ/(L+ℓ)) × feeRate × lpShare × cal
 *
 * Forecast (engine path set, same code path as evaluate()):   per path Σ_t vol_t · 1[S_{t+1} ∈ range] · ℓ/(L_profile(S_{t+1}) + ℓ)
 * Realized (grading, accrueSwapFees):                          Σ_swaps vin_usd · 1[tick ∈ range] · ℓ/(swap.liquidity + ℓ)
 *
 *   npx tsx scripts/diag-fee-decomp.ts [n=200] [paths=2000] [cal=1] [model=moneyness|effective|tick-buckets] [volumes=scaled|raw]
 *   (pre-fix engine: `… 1 tick-buckets raw`; the fee forecast then has to be divided by 0.794 → see the ratio line)
 */
import Database from 'better-sqlite3';
import { HistoricalDataSource, POOL9_FEE_RATE, POOL9_LP_SHARE, type HistoricalLiquidityModel } from '../src/data/source.ts';
import { POOL9, loadCandles, loadSwaps } from '../src/data/history.ts';
import { liquidityForCapital, toRawL } from '../src/engine/clmm.ts';
import { DEFAULT_PARAMS, pathSetFor } from '../src/engine/evaluate.ts';
import { liquidityLookup, simulateTargets } from '../src/engine/simulate.ts';
import { accrueSwapFees, priceFromSwap, tickInRange, USDC_SCALE, v2TickRange, WHBAR_SCALE } from '../src/engine/valuation.ts';
import { estimateSigma24h } from '../src/engine/vol.ts';
import { sha256Hex } from '../src/lib/hash.ts';
import type { BookState } from '../src/engine/contract.ts';

const N = Number(process.argv[2] ?? 200);
const PATHS = Number(process.argv[3] ?? 2000);
const CAL = Number(process.argv[4] ?? 1);
const MODEL = (process.argv[5] ?? 'moneyness') as HistoricalLiquidityModel;
const SCALE_VOLUMES = (process.argv[6] ?? 'scaled') !== 'raw';
const TUNE_START = 1789171200;
const TUNE_END = 1793750400;
const H = 86_400;
const WIDTHS = [0.05, 0.1, 0.2];
const k = POOL9_FEE_RATE * POOL9_LP_SHARE;

const db = new Database('data/liquidityos.db', { readonly: true });
const src = new HistoricalDataSource(db as never, { now: TUNE_END + H, feeCalibration: CAL, liquidityModel: MODEL });
src.reload();
const params = { ...DEFAULT_PARAMS, paths: PATHS, widths: WIDTHS };

interface Acc {
  Vf: number; // E[Σ vol]
  Vinf: number; // E[Σ vol·1in]
  Shf: number; // E[Σ vol·1in·share]
  Ff: number; // simulateTargets feesMeanUsd
  TIRcf: number; // Σ forecast closes-in-range share (count)
  Vr: number; // Σ realized input USD
  Vc: number; // Σ candle volume
  Vinr: number;
  Shr: number; // Σ vin·1in·share (actual L)
  ShrProf: number; // Σ vin·1in·share (profile L at the realized swap price)
  Fr: number; // realized fees, HBAR at S_end (grading)
  FrSwapPx: number; // realized fees, HBAR at the swap price
  TIRcr: number; // realized closes-in-range share (count, 5-min closes)
  n: number;
}
const acc = new Map<number, Acc>();
for (const w of WIDTHS) acc.set(w, { Vf: 0, Vinf: 0, Shf: 0, Ff: 0, TIRcf: 0, Vr: 0, Vc: 0, Vinr: 0, Shr: 0, ShrProf: 0, Fr: 0, FrSwapPx: 0, TIRcr: 0, n: 0 });
const perDecision: Array<Record<string, number>> = [];

const step = Math.floor((TUNE_END - H - TUNE_START) / N / 3600) * 3600;
for (let i = 0; i < N; i++) {
  const t = TUNE_START + i * step + 3600 * (i % 7); // spread over hours of day
  const market = src.marketSync(t);
  const S0 = market.S;
  const sig = estimateSigma24h(market, params);
  const ps = pathSetFor(market, params, sig.sigma24h, sha256Hex(`diag|${t}`), { scaleVolumes: SCALE_VOLUMES });
  const lookup = liquidityLookup(market.liquidityProfile);
  const swaps = loadSwaps(db as never, t, t + H);
  const Send = src.priceAtSync(t + H);
  const candles = loadCandles(db as never, POOL9, t, t + H).filter((c) => c.endTs <= t + H);
  const candleVol = candles.reduce((a, c) => a + (Number.isFinite(c.volumeUsd) ? c.volumeUsd : 0), 0);
  // realized 5-min closes (last swap of each bucket) for the count TIR
  const lastOfBucket: number[] = [];
  for (let j = 0; j < swaps.length; j++) {
    const b = Math.floor((swaps[j]!.ts - t) / 300);
    const nb = j + 1 < swaps.length ? Math.floor((swaps[j + 1]!.ts - t) / 300) : -1;
    if (nb !== b) lastOfBucket.push(j);
  }
  const rec: Record<string, number> = { t, S0, sigma: sig.sigma24h, Send, swaps: swaps.length, candleVol };
  for (const w of WIDTHS) {
    const a = acc.get(w)!;
    const Sa = S0 * (1 - w);
    const Sb = S0 * (1 + w);
    const L = liquidityForCapital(S0, Sa, Sb, 2000).L;
    const lraw = toRawL(L);
    // forecast factors
    let Vf = 0;
    let Vinf = 0;
    let Shf = 0;
    let inC = 0;
    const W = ps.steps + 1;
    for (let p = 0; p < ps.paths; p++) {
      for (let s = 0; s < ps.steps; s++) {
        const S = ps.S[p * W + 1 + s]!;
        const v = ps.vol[p * ps.steps + s]!;
        Vf += v;
        if (S >= Sa && S <= Sb) {
          Vinf += v;
          Shf += v * (lraw / (lookup(S) + lraw));
          inC++;
        }
      }
    }
    Vf /= ps.paths;
    Vinf /= ps.paths;
    Shf /= ps.paths;
    const book: BookState = { ts: t, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, v2: { Sa, Sb, L } };
    const sim = simulateTargets(book, market, [book], ps)[0]!;
    // realized factors
    const range = v2TickRange({ Sa, Sb });
    let Vr = 0;
    let Vinr = 0;
    let Shr = 0;
    let ShrProf = 0;
    let FrSwapPx = 0;
    for (const sw of swaps) {
      const a0 = Number(sw.amount0);
      const a1 = Number(sw.amount1);
      const Ssw = priceFromSwap(sw);
      const vin = a0 > 0 ? a0 / USDC_SCALE : a1 > 0 ? (a1 / WHBAR_SCALE) * Ssw : 0;
      Vr += vin;
      if (tickInRange(sw.tick, range)) {
        Vinr += vin;
        const sh = lraw / (Math.max(0, Number(sw.liquidity)) + lraw);
        Shr += vin * sh;
        ShrProf += vin * (lraw / (lookup(Ssw) + lraw));
        FrSwapPx += vin * sh * k;
      }
    }
    const accd = accrueSwapFees(book, swaps, POOL9_FEE_RATE, POOL9_LP_SHARE);
    const Fr = accd.feesHbar * Send + accd.feesUsdc;
    let inR = 0;
    for (const j of lastOfBucket) if (tickInRange(swaps[j]!.tick, range)) inR++;
    a.Vf += Vf;
    a.Vinf += Vinf;
    a.Shf += Shf;
    a.Ff += sim.feesMeanUsd;
    a.TIRcf += sim.timeInRange;
    a.Vr += Vr;
    a.Vc += candleVol;
    a.Vinr += Vinr;
    a.Shr += Shr;
    a.ShrProf += ShrProf;
    a.Fr += Fr;
    a.FrSwapPx += FrSwapPx;
    a.TIRcr += lastOfBucket.length ? inR / lastOfBucket.length : 0;
    a.n++;
    rec[`Ff${w}`] = sim.feesMeanUsd;
    rec[`Fr${w}`] = Fr;
    rec[`chk${w}`] = sim.feesMeanUsd / (Shf * k * CAL);
  }
  perDecision.push(rec);
}

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
console.log(`n=${N} decisions (TUNE), paths=${PATHS}, feeCalibration=${CAL}, liquidity model ${MODEL}, volumes ${SCALE_VOLUMES ? 'rescaled' : 'raw'}`);
for (const w of WIDTHS) {
  const a = acc.get(w)!;
  const tirF = a.Vinf / a.Vf;
  const tirR = a.Vinr / a.Vr;
  const shF = a.Shf / a.Vinf;
  const shR = a.Shr / a.Vinr;
  const shRP = a.ShrProf / a.Vinr;
  console.log(`\n±${w * 100}%`);
  console.log(`  volume/decision     forecast ${f(a.Vf / a.n, 0)}  realized(swaps) ${f(a.Vr / a.n, 0)}  candles ${f(a.Vc / a.n, 0)}   ratio r/f ${f(a.Vr / a.Vf)}`);
  console.log(`  TIR (vol-weighted)  forecast ${f(tirF)}  realized ${f(tirR)}   ratio ${f(tirR / tirF)}`);
  console.log(`  TIR (closes)        forecast ${f(a.TIRcf / a.n)}  realized ${f(a.TIRcr / a.n)}`);
  console.log(`  share ℓ/(L+ℓ) ×1e4  forecast ${f(shF * 1e4, 3)}  realized ${f(shR * 1e4, 3)}  profile@realized-path ${f(shRP * 1e4, 3)}   ratio r/f ${f(shR / shF)}  (actual/profile on same path ${f(shR / shRP)})`);
  console.log(`  fees/decision       forecast ${f(a.Ff / a.n, 2)}  realized ${f(a.Fr / a.n, 2)} (swap-px ${f(a.FrSwapPx / a.n, 2)})   ratio r/f ${f(a.Fr / a.Ff)}`);
  console.log(`  product check: ${f((a.Vr / a.Vf) * (tirR / tirF) * (shR / shF) / CAL)} vs fees(swap-px)/forecast ${f(a.FrSwapPx / a.Ff)}`);
}
const chk = perDecision.map((r) => r['chk0.05'] as number);
console.log(`\nsanity simulateTargets / manual (should be 1): min ${f(Math.min(...chk), 6)} max ${f(Math.max(...chk), 6)}`);
if (process.env.DIAG_JSON) console.log(JSON.stringify(perDecision));
