/**
 * Diagnostic: re-run the engine's fee forecast for graded TUNE decisions (the chosen candidate, same
 * market, seed and path set as the stored evaluation) and decompose forecast vs realized fees into
 * volume × volume-weighted time in range × liquidity share. Read-only; TUNE runs only.
 *
 *   npx tsx scripts/diag-graded-decomp.ts [n=300] [runPrefix=tune-main-] [model=tick-buckets] [cal=0.794] [volumes=raw|scaled]
 * The stored tune-main-* runs were made with the 'tick-buckets' liquidity model and feeCalibration 0.794
 * (hashOK checks that the rebuilt market matches); another model re-forecasts the SAME chosen books.
 */
import Database from 'better-sqlite3';
import { loadSwaps } from '../src/data/history.ts';
import { HistoricalDataSource, POOL9_FEE_RATE, POOL9_LP_SHARE, type HistoricalLiquidityModel } from '../src/data/source.ts';
import { targetStateFor } from '../src/engine/candidates.ts';
import { toRawL } from '../src/engine/clmm.ts';
import type { BookState, CostModel, EngineParams, Evaluation } from '../src/engine/contract.ts';
import { pathSetFor } from '../src/engine/evaluate.ts';
import { liquidityLookup, simulateTargets } from '../src/engine/simulate.ts';
import { accrueSwapFees, priceFromSwap, tickInRange, USDC_SCALE, v2TickRange, WHBAR_SCALE } from '../src/engine/valuation.ts';
import type { DecisionGrade } from '../src/grading/grade.ts';
import { hashObject, sha256Hex } from '../src/lib/hash.ts';

const N = Number(process.argv[2] ?? 300);
const prefix = process.argv[3] ?? 'tune-main-';
const H = 86_400;
const k = POOL9_FEE_RATE * POOL9_LP_SHARE;
const db = new Database('data/liquidityos.db', { readonly: true });
const rows = db
  .prepare(`SELECT g.cycle_id, g.json, c.ts, c.s, c.chosen, c.evaluation_json, c.snapshot_json FROM grades g JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id LIKE ?`)
  .all(`${prefix}%`) as Array<{ cycle_id: string; json: string; ts: number; s: number; chosen: string; evaluation_json: string; snapshot_json: string }>;
const pairs = rows.filter((r) => {
  const g = JSON.parse(r.json) as DecisionGrade;
  const ev = JSON.parse(r.evaluation_json) as Evaluation;
  const sc = ev.scores.find((s) => s.candidateId === g.chosenId);
  return !!sc && sc.expectedFeesUsd > 0 && Number.isFinite(g.chosenFeesUsd);
});
pairs.sort((a, b) => sha256Hex(a.cycle_id).localeCompare(sha256Hex(b.cycle_id)));
const sample = pairs.slice(0, N);
const model = (process.argv[4] ?? 'tick-buckets') as HistoricalLiquidityModel;
const cal = Number(process.argv[5] ?? 0.794);
// the stored runs predate the volume rescale: replicate them with raw volumes unless asked otherwise
const scaleVolumes = (process.argv[6] ?? (model === 'tick-buckets' ? 'raw' : 'scaled')) !== 'raw';
const maxT = Math.max(...sample.map((r) => r.ts)) + H + 3600;
const src = new HistoricalDataSource(db as never, { now: maxT, feeCalibration: cal, liquidityModel: model });
src.reload();

type Group = { n: number; Fstored: number; Fsim: number; Vf: number; Vinf: number; Shf: number; Vr: number; Vinr: number; Shr: number; ShrProf: number; Fr: number; FrStored: number; hashOk: number; TIRf: number };
const groups = new Map<string, Group>();
const g0 = (): Group => ({ n: 0, Fstored: 0, Fsim: 0, Vf: 0, Vinf: 0, Shf: 0, Vr: 0, Vinr: 0, Shr: 0, ShrProf: 0, Fr: 0, FrStored: 0, hashOk: 0, TIRf: 0 });
const addTo = (key: string, x: Omit<Group, 'n'>) => {
  const g = groups.get(key) ?? g0();
  g.n++;
  for (const kk of Object.keys(x) as Array<keyof Omit<Group, 'n'>>) g[kk] += x[kk];
  groups.set(key, g);
};

for (const r of sample) {
  const g = JSON.parse(r.json) as DecisionGrade;
  const ev = JSON.parse(r.evaluation_json) as Evaluation;
  const sc = ev.scores.find((s) => s.candidateId === g.chosenId)!;
  const snap = JSON.parse(r.snapshot_json) as { book: BookState; params: EngineParams; costs: CostModel; hbarUsd: number; marketHash: string };
  const market = src.marketSync(r.ts);
  const hashOk = hashObject(market) === snap.marketHash ? 1 : 0;
  const ps = pathSetFor(market, snap.params, ev.sigma24h, ev.seed, { scaleVolumes });
  const cand = ev.candidates.find((c) => c.id === g.chosenId)!;
  const target = cand.kind === 'HOLD' ? snap.book : targetStateFor(cand, snap.book, market.S, snap.params, snap.costs, snap.hbarUsd).state;
  const sim = simulateTargets(snap.book, market, [target], ps)[0]!;
  const v2 = target.v2;
  if (!v2 || !(v2.L > 0)) continue;
  const lraw = toRawL(v2.L);
  const lookup = liquidityLookup(market.liquidityProfile);
  let Vf = 0;
  let Vinf = 0;
  let Shf = 0;
  const W = ps.steps + 1;
  for (let p = 0; p < ps.paths; p++) {
    for (let s = 0; s < ps.steps; s++) {
      const S = ps.S[p * W + 1 + s]!;
      const v = ps.vol[p * ps.steps + s]!;
      Vf += v;
      if (S >= v2.Sa && S <= v2.Sb) {
        Vinf += v;
        Shf += v * (lraw / (lookup(S) + lraw));
      }
    }
  }
  Vf /= ps.paths;
  Vinf /= ps.paths;
  Shf /= ps.paths;
  const swaps = loadSwaps(db as never, r.ts, r.ts + H);
  const range = v2TickRange(v2);
  let Vr = 0;
  let Vinr = 0;
  let Shr = 0;
  let ShrProf = 0;
  for (const sw of swaps) {
    const a0 = Number(sw.amount0);
    const a1 = Number(sw.amount1);
    const Ssw = priceFromSwap(sw);
    const vin = a0 > 0 ? a0 / USDC_SCALE : a1 > 0 ? (a1 / WHBAR_SCALE) * Ssw : 0;
    Vr += vin;
    if (tickInRange(sw.tick, range)) {
      Vinr += vin;
      Shr += vin * (lraw / (Number(sw.liquidity) + lraw));
      ShrProf += vin * (lraw / (lookup(Ssw) + lraw));
    }
  }
  const Send = src.priceAtSync(r.ts + H);
  const a = accrueSwapFees(target, swaps, POOL9_FEE_RATE, POOL9_LP_SHARE);
  const Fr = (a.feesHbar - target.feesHbar) * Send + (a.feesUsdc - target.feesUsdc);
  const where = r.s < v2.Sa ? 'S<Sa' : r.s > v2.Sb ? 'S>Sb' : 'in';
  const widthPct = Math.round(((v2.Sb - v2.Sa) / (v2.Sb + v2.Sa)) * 100);
  const x = { Fstored: sc.expectedFeesUsd, Fsim: sim.feesMeanUsd, Vf, Vinf, Shf, Vr, Vinr, Shr, ShrProf, Fr, FrStored: g.chosenFeesUsd, hashOk, TIRf: sim.timeInRange };
  addTo('ALL', x);
  addTo(`${g.chosenId === 'HOLD' ? 'HOLD' : 'NEW'} ${where}`, x);
  addTo(`width±${widthPct}% ${where}`, x);
}

const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
console.log(`sample ${sample.length} of ${pairs.length} graded TUNE decisions with a V2 fee forecast (model ${model}, cal ${cal}; Fsim = re-forecast, Fstored = stored forecast)`);
console.log('group'.padEnd(18), 'n'.padStart(5), 'Fstored', 'Fsim/st', 'FrStored', 'Fr/st', ' r/Fst', ' r/Fsim', ' vol r/f', ' TIRvw f', ' TIRvw r', ' sh r/f', ' sh prof/f', ' act/prof', 'hashOK');
for (const [key, g] of [...groups.entries()].sort((a, b) => b[1].Fstored - a[1].Fstored)) {
  const tirF = g.Vinf / g.Vf;
  const tirR = g.Vinr / g.Vr;
  const shF = g.Shf / g.Vinf;
  const shR = g.Shr / g.Vinr;
  const shP = g.ShrProf / g.Vinr;
  console.log(
    key.padEnd(18),
    String(g.n).padStart(5),
    f(g.Fstored / g.n, 2).padStart(7),
    f(g.Fsim / g.Fstored).padStart(7),
    f(g.FrStored / g.n, 2).padStart(8),
    f(g.Fr / g.FrStored).padStart(5),
    f(g.FrStored / g.Fstored).padStart(6),
    f(g.FrStored / g.Fsim).padStart(7),
    f(g.Vr / g.Vf).padStart(8),
    f(tirF).padStart(8),
    f(tirR).padStart(8),
    f(shR / shF).padStart(7),
    f(shP / shF).padStart(10),
    f(shR / shP).padStart(9),
    `${g.hashOk}/${g.n}`,
  );
}
