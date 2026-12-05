/**
 * Diagnostic: engine-level forecast quality on TUNE, including candidate selection, for two liquidity
 * models side by side (read-only; writes nothing). At sampled TUNE decision times the engine evaluates a
 * fresh $2,000 book (50/50 idle HBAR/USDC at S) with the given params; every feasible candidate and the
 * engine's best non-HOLD candidate are then valued on the realized 24 h (grading's realizedOutcome).
 *
 * Reports per model: Σ realized / Σ forecast fees (all V2 candidates; the selected best), the factor
 * decomposition is in diag-fee-decomp.ts. Also the relative-PnL calibration (mean percentile, 5–95% band).
 *
 *   npx tsx scripts/diag-engine-forecast.ts [n=150] [paths=1000] [lambda=0] [widths=0.02,0.05,0.1,0.2]
 *     env MODELS="tick-buckets:0.794:raw,moneyness:1"  (model:feeCalibration[:raw] — raw = volumes not rescaled, the pre-fix paths)
 */
import Database from 'better-sqlite3';
import { loadSwaps } from '../src/data/history.ts';
import { HistoricalDataSource, POOL160_FEE_RATE, POOL160_LP_SHARE, POOL9_FEE_RATE, POOL9_LP_SHARE, type HistoricalLiquidityModel } from '../src/data/source.ts';
import { holdingsOf } from '../src/engine/clmm.ts';
import type { BookState } from '../src/engine/contract.ts';
import { DEFAULT_PARAMS, evaluate, pathSetFor } from '../src/engine/evaluate.ts';
import { liquidityLookup } from '../src/engine/simulate.ts';
import { realizedOutcome, swapInputUsd, tickInRange, v2TickRange } from '../src/engine/valuation.ts';
import { toRawL } from '../src/engine/clmm.ts';
import { percentileInQuantiles } from '../src/grading/grade.ts';
import { sha256Hex } from '../src/lib/hash.ts';

const N = Number(process.argv[2] ?? 150);
const PATHS = Number(process.argv[3] ?? 1000);
const LAMBDA = Number(process.argv[4] ?? 0);
const WIDTHS = (process.argv[5] ?? '0.02,0.05,0.1,0.2').split(',').map(Number);
const MODELS = (process.env.MODELS ?? 'tick-buckets:0.794:raw,moneyness:1').split(',').map((s) => {
  const [m, c, raw] = s.split(':');
  return { model: m as HistoricalLiquidityModel, cal: Number(c ?? 1), scaleVolumes: raw !== 'raw' };
});
const TUNE_START = Number(process.env.WIN_START ?? 1789171200);
const TUNE_END = Number(process.env.WIN_END ?? 1793750400);
const H = 86_400;
const db = new Database('data/liquidityos.db', { readonly: true });
const params = { ...DEFAULT_PARAMS, paths: PATHS, lambda: LAMBDA, widths: WIDTHS };

for (const { model, cal, scaleVolumes } of MODELS) {
  const src = new HistoricalDataSource(db as never, { now: TUNE_END + H, liquidityModel: model, feeCalibration: cal });
  src.reload();
  type Acc = { n: number; f: number; r: number; fm: number; rm: number; pct: number; nPct: number; within: number };
  const per = new Map<string, Acc>();
  const best: Acc = { n: 0, f: 0, r: 0, fm: 0, rm: 0, pct: 0, nPct: 0, within: 0 };
  const bestBy = new Map<string, Acc>();
  const dec = new Map<string, { Vf: number; Vinf: number; Shf: number; Vr: number; Vinr: number; Shr: number }>();
  const add = (a: Acc, f: number, r: number, fm: number, rm: number, q?: number[]) => {
    a.n++;
    a.f += f;
    a.r += r;
    a.fm += fm;
    a.rm += rm;
    if (q) {
      const p = percentileInQuantiles(rm, q);
      if (Number.isFinite(p)) {
        a.pct += p;
        a.nPct++;
        if (p >= 0.05 && p <= 0.95) a.within++;
      }
    }
  };
  const step = Math.floor((TUNE_END - H - TUNE_START) / N / 300) * 300;
  for (let i = 0; i < N; i++) {
    const t = TUNE_START + i * step;
    const market = src.marketSync(t);
    const S = market.S;
    const book: BookState = { ts: t, hbar: 1000 / S, usdc: 1000, feesHbar: 0, feesUsdc: 0, costsUsd: 0 };
    const ev = evaluate(book, market, params, { seedHex: sha256Hex(`eng|${t}`), scaleVolumes });
    const realized = {
      swaps: loadSwaps(db as never, t, t + H),
      v1VolumesUsd: [] as number[],
      v1PoolLraw: market.v1.poolLraw,
      S_end: src.priceAtSync(t + H),
      feeRate: POOL9_FEE_RATE,
      lpShare: POOL9_LP_SHARE,
      v1FeeRate: POOL160_FEE_RATE,
      v1LpShare: POOL160_LP_SHARE,
    };
    const hold = holdingsOf(book, S);
    let bestSc: (typeof ev.scores)[number] | null = null;
    for (const sc of ev.scores) {
      if (!sc.feasible || !sc.targetState || !sc.targetState.v2) continue;
      const o = realizedOutcome(sc.targetState, hold, realized);
      const a = per.get(sc.candidateId) ?? { n: 0, f: 0, r: 0, fm: 0, rm: 0, pct: 0, nPct: 0, within: 0 };
      add(a, sc.expectedFeesUsd, o.feesUsd, sc.meanRelPnlUsd, o.rel, sc.quantiles);
      per.set(sc.candidateId, a);
      if (!bestSc || sc.score > bestSc.score) bestSc = sc;
    }
    if (bestSc && bestSc.targetState) {
      const o = realizedOutcome(bestSc.targetState, hold, realized);
      add(best, bestSc.expectedFeesUsd, o.feesUsd, bestSc.meanRelPnlUsd, o.rel, bestSc.quantiles);
      const k = `BEST:${bestSc.candidateId}`;
      const a = bestBy.get(k) ?? { n: 0, f: 0, r: 0, fm: 0, rm: 0, pct: 0, nPct: 0, within: 0 };
      add(a, bestSc.expectedFeesUsd, o.feesUsd, bestSc.meanRelPnlUsd, o.rel, bestSc.quantiles);
      bestBy.set(k, a);
      // factor decomposition of the selected candidate (same path set as evaluate)
      const v2 = bestSc.targetState.v2!;
      const ps = pathSetFor(market, params, ev.sigma24h, ev.seed, { scaleVolumes });
      const look = liquidityLookup(market.liquidityProfile);
      const lraw = toRawL(v2.L);
      let Vf = 0, Vinf = 0, Shf = 0;
      for (let p = 0; p < ps.paths; p++) for (let q = 0; q < ps.steps; q++) {
        const Sx = ps.S[p * (ps.steps + 1) + 1 + q]!; const v = ps.vol[p * ps.steps + q]!; Vf += v;
        if (Sx >= v2.Sa && Sx <= v2.Sb) { Vinf += v; Shf += v * lraw / (look(Sx) + lraw); }
      }
      let Vr = 0, Vinr = 0, Shr = 0;
      const rg = v2TickRange(v2);
      for (const sw of realized.swaps) { const v = swapInputUsd(sw); Vr += v; if (tickInRange(sw.tick, rg)) { Vinr += v; Shr += v * lraw / (Number(sw.liquidity) + lraw); } }
      const d = dec.get(bestSc.candidateId) ?? { Vf: 0, Vinf: 0, Shf: 0, Vr: 0, Vinr: 0, Shr: 0 };
      d.Vf += Vf / ps.paths; d.Vinf += Vinf / ps.paths; d.Shf += Shf / ps.paths; d.Vr += Vr; d.Vinr += Vinr; d.Shr += Shr;
      dec.set(bestSc.candidateId, d);
    }
  }
  const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
  console.log(`\n=== model ${model}, feeCalibration ${cal}, volumes ${scaleVolumes ? 'rescaled' : 'raw'}, n=${N}, paths=${PATHS}, λ=${LAMBDA}, widths ${WIDTHS.join('/')}`);
  console.log('candidate'.padEnd(16), 'n'.padStart(4), 'fees f'.padStart(8), 'fees r'.padStart(8), 'r/f'.padStart(6), 'rel f'.padStart(8), 'rel r'.padStart(8), 'meanPct'.padStart(8), 'in5–95'.padStart(7));
  const row = (k: string, a: Acc) =>
    console.log(k.padEnd(16), String(a.n).padStart(4), f(a.f / a.n, 2).padStart(8), f(a.r / a.n, 2).padStart(8), f(a.r / a.f).padStart(6), f(a.fm / a.n, 2).padStart(8), f(a.rm / a.n, 2).padStart(8), f(a.pct / a.nPct).padStart(8), f(a.within / a.nPct).padStart(7));
  for (const [k, a] of [...per.entries()].sort()) if (k.endsWith('F100')) row(k, a);
  row('BEST(selected)', best);
  for (const [k, a] of [...bestBy.entries()].sort()) row(k.replace('BEST:', '  best '), a);
  for (const [k, d] of [...dec.entries()].sort()) console.log(`  decomposition ${k}: volume r/f ${f(d.Vr / d.Vf)}, TIRvw f ${f(d.Vinf / d.Vf)} r ${f(d.Vinr / d.Vr)}, share r/f ${f(d.Shr / d.Vinr / (d.Shf / d.Vinf))}`);
}
