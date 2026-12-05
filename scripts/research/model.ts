/**
 * Research 09 — combined models and "deploy only when flagged" policies (DEV window only).
 *   npx tsx scripts/research/model.ts
 *
 * A. Ridge regression on z-scored decision-time features → predicted 24 h excess (target winsorized at the
 *    training 2.5/97.5 % for fitting; λ by blocked 5-fold CV with a 24 h embargo inside the training data).
 * B. Threshold rules chosen on the training data: best single condition (coverage ≥ 20 %) and best AND of two
 *    conditions (coverage ≥ 15 %), by training mean excess of the flagged hours.
 * C. Pre-specified rule: deploy only if the past-24h return ≤ 0 (the one feature family that was negative in
 *    every develop week).
 * Evaluations: (1) fit on develop, test on validate; (2) rolling origin: weekly refits on an expanding window
 *    (first origin 2026-10-03, 24 h embargo), pooled out-of-sample predictions 2026-10-03 → 2026-12-03.
 * Policy: one decision per day at a fixed hour (averaged over all 24 offsets), deploy a fresh centred ±w%
 *    position from the current tokens with the engine's own targetStateFor + DEFAULT_COSTS (gas, protocol mint
 *    fee, approval, rebalancing swap fee + impact), exit after 24 h (exit gas), excess vs holding the
 *    decision-time tokens (the engine's objective).
 */
import { holdingsOf } from '../../src/engine/clmm.ts';
import { targetStateFor } from '../../src/engine/candidates.ts';
import type { BookState, Candidate } from '../../src/engine/contract.ts';
import { DEFAULT_COSTS } from '../../src/engine/costs.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { realizedOutcome } from '../../src/engine/valuation.ts';
import {
  type DataRow,
  DAY,
  DECISION_START,
  HORIZON,
  HOUR,
  LAST_DECISION,
  SPLIT,
  blockBootstrapIndices,
  bootCI,
  clusteredMeanCI,
  effectiveN,
  fmt,
  iso,
  isDevelop,
  isValidate,
  loadDataset,
  loadSwaps,
  lower,
  mean,
  openDb,
  pick,
  proxyExcess,
  quantile,
  ridge,
  spearman,
  upper,
} from './lib.ts';

const rows = loadDataset();
const byH = new Map(rows.map((r) => [r.h, r]));

// ---------------------------------------------------------------- feature matrix
const fl = (x: number) => Math.max(x, 0.002);
function featureDefs(w: string): Array<[string, (r: DataRow) => number]> {
  const W = Number(w) / 100;
  return [
    ['ln rv1h', (r) => Math.log(fl(r.f.rv1h!))],
    ['ln rv4h', (r) => Math.log(fl(r.f.rv4h!))],
    ['ln rv24h', (r) => Math.log(fl(r.f.rv24h!))],
    ['ln rv7d', (r) => Math.log(fl(r.f.rv7d!))],
    ['ln engSigma', (r) => Math.log(fl(r.f.engSigma!))],
    ['vrRatio4h7d', (r) => r.f.vrRatio4h7d!],
    ['volvol7d', (r) => r.f.volvol7d!],
    ['VR12_24h', (r) => r.f.VR12_24h!],
    ['VR144_7d', (r) => r.f.VR144_7d!],
    ['maxJump24h', (r) => r.f.maxJump24h!],
    ['ret6h', (r) => r.f.ret6h!],
    ['ret24h', (r) => r.f.ret24h!],
    ['ret7d', (r) => r.f.ret7d!],
    ['pos24h', (r) => r.f.pos24h!],
    ['range24h', (r) => r.f.range24h!],
    ['lnVol24h', (r) => r.f.lnVol24h!],
    ['ln vol1h', (r) => Math.log(r.f.vol1h! + 100)],
    ['volRatio24h7d', (r) => r.f.volRatio24h7d!],
    ['ln meanSize24h', (r) => Math.log(r.f.meanSize24h!)],
    ['smallVolShare24h', (r) => r.f.smallVolShare24h!],
    ['largeVolShare24h', (r) => r.f.largeVolShare24h!],
    ['imbalance24h', (r) => r.f.imbalance24h!],
    ['reversal24h', (r) => r.f.reversal24h!],
    ['lnLchg24h7d', (r) => r.f.lnLchg24h7d!],
    ['ln share', (r) => Math.log(r.f[`share${w}`]!)],
    ['ln fee24h', (r) => Math.log(r.f[`fee24h_${w}`]!)],
    ['proxy(fee24h,rv24h)', (r) => proxyExcess(W, r.f[`fee24h_${w}`]!, fl(r.f.rv24h!))],
    ['weekendFwd', (r) => r.f.weekendFwd!],
    ['sin hour', (r) => Math.sin((2 * Math.PI * r.f.hourUTC!) / 24)],
    ['cos hour', (r) => Math.cos((2 * Math.PI * r.f.hourUTC!) / 24)],
    ['lagExcess', (r) => (Number.isFinite(r.f[`lagExcess${w}`]!) ? r.f[`lagExcess${w}`]! : 0)],
  ];
}
const target = (r: DataRow, w: string) => r.out[w]!.excess;

interface Fitted {
  predict: (r: DataRow) => number;
  lambda: number;
  coefs: Array<[string, number]>;
}

function fitRidgeFixed(train: DataRow[], w: string, lambda: number): Fitted {
  const defs = featureDefs(w);
  const raw = train.map((r) => defs.map(([, f]) => f(r)));
  const mu = defs.map((_, j) => mean(raw.map((x) => x[j]!)));
  const sd = defs.map((_, j) => Math.sqrt(mean(raw.map((x) => (x[j]! - mu[j]!) ** 2))) || 1);
  const y = train.map((r) => target(r, w));
  const lo = quantile(y, 0.025);
  const hi = quantile(y, 0.975);
  const yw = y.map((v) => Math.min(hi, Math.max(lo, v)));
  const X = raw.map((x) => [1, ...x.map((v, j) => (v - mu[j]!) / sd[j]!)]);
  const b = ridge(X, yw, lambda);
  return {
    lambda,
    coefs: defs.map(([n], j) => [n, b[j + 1]!]),
    predict: (r) => b[0]! + defs.reduce((s, [, f], j) => s + b[j + 1]! * ((f(r) - mu[j]!) / sd[j]!), 0),
  };
}

const LAMBDAS = [1, 10, 100, 1000, 10000, 100000];
/** λ by blocked 5-fold CV inside `train` (24 h embargo around each fold), criterion: pooled Spearman. */
function fitRidge(train: DataRow[], w: string): Fitted {
  const n = train.length;
  let best = { lam: LAMBDAS[LAMBDAS.length - 1]!, score: -Infinity };
  for (const lam of LAMBDAS) {
    const preds: number[] = [];
    const ys: number[] = [];
    for (let k = 0; k < 5; k++) {
      const a = Math.floor((k * n) / 5);
      const b = Math.floor(((k + 1) * n) / 5);
      const tA = train[a]!.h;
      const tB = train[b - 1]!.h;
      const tr = train.filter((r) => r.h + HORIZON <= tA || r.h >= tB + HORIZON);
      if (tr.length < 100) continue;
      const m = fitRidgeFixed(tr, w, lam);
      for (let i = a; i < b; i++) {
        preds.push(m.predict(train[i]!));
        ys.push(target(train[i]!, w));
      }
    }
    const s = spearman(preds, ys);
    if (s > best.score) best = { lam, score: s };
  }
  return fitRidgeFixed(train, w, best.lam);
}

// ---------------------------------------------------------------- threshold rules
interface Cond {
  name: string;
  f: (r: DataRow) => number;
  thr: number;
  dir: 1 | -1; // 1: x ≥ thr, −1: x ≤ thr
}
const holds = (c: Cond, r: DataRow) => (c.dir === 1 ? c.f(r) >= c.thr : c.f(r) <= c.thr);
interface Rule {
  conds: Cond[];
  trainMean: number;
  trainCoverage: number;
  label: string;
}
function fitRules(train: DataRow[], w: string): { single: Rule; pair: Rule } {
  const defs = featureDefs(w).filter(([n]) => n !== 'sin hour' && n !== 'cos hour');
  const conds: Cond[] = [];
  for (const [name, f] of defs) {
    const xs = train.map(f);
    for (const q of [0.2, 0.4, 0.5, 0.6, 0.8]) {
      const thr = quantile(xs, q);
      conds.push({ name, f, thr, dir: 1 }, { name, f, thr, dir: -1 });
    }
  }
  const y = train.map((r) => target(r, w));
  const masks = conds.map((c) => train.map((r) => holds(c, r)));
  const n = train.length;
  let single: Rule | undefined;
  for (let i = 0; i < conds.length; i++) {
    let s = 0;
    let k = 0;
    for (let t = 0; t < n; t++) if (masks[i]![t]) (s += y[t]!), k++;
    if (k < 0.2 * n) continue;
    if (!single || s / k > single.trainMean) single = { conds: [conds[i]!], trainMean: s / k, trainCoverage: k / n, label: '' };
  }
  let pair: Rule | undefined;
  for (let i = 0; i < conds.length; i++) {
    for (let j = i + 1; j < conds.length; j++) {
      if (conds[i]!.name === conds[j]!.name) continue;
      let s = 0;
      let k = 0;
      const mi = masks[i]!;
      const mj = masks[j]!;
      for (let t = 0; t < n; t++) if (mi[t] && mj[t]) (s += y[t]!), k++;
      if (k < 0.15 * n) continue;
      if (!pair || s / k > pair.trainMean) pair = { conds: [conds[i]!, conds[j]!], trainMean: s / k, trainCoverage: k / n, label: '' };
    }
  }
  const lab = (r: Rule) => r.conds.map((c) => `${c.name} ${c.dir === 1 ? '≥' : '≤'} ${c.thr.toPrecision(3)}`).join(' AND ');
  single!.label = lab(single!);
  pair!.label = lab(pair!);
  return { single: single!, pair: pair! };
}
const ruleFlag = (rule: Rule, r: DataRow) => rule.conds.every((c) => holds(c, r));
const preRule = (r: DataRow) => r.f.ret24h! <= 0;

// ---------------------------------------------------------------- policy simulation with engine costs
const db = openDb();
const sw = loadSwaps(db);
db.close();
const priceBefore = (t: number) => sw.S[lower(sw.ts, t) - 1]!;

interface PolicyResult {
  /** One entry per (offset, decision day): k = day index since `from`, x = excess vs hold that day (USD). */
  entries: Array<{ o: number; k: number; x: number }>;
  deployed: number;
  days: number;
  costs: number;
}

function policySim(flag: (r: DataRow) => boolean, w: string, from: number, to: number): PolicyResult {
  const W = Number(w) / 100;
  const cand: Candidate = { id: `V2_W${w}_F100`, kind: 'V2_RANGE', widthPct: W, deployFraction: 1, description: 'research policy' };
  const params = { ...DEFAULT_PARAMS, reserveFloorUsd: 0 };
  const entries: PolicyResult['entries'] = [];
  let deployed = 0;
  let days = 0;
  let costs = 0;
  for (let o = 0; o < 24; o++) {
    let t = from + o * HOUR;
    // start: $2,000 as idle tokens split 50/50 by value at the first decision
    const S0 = priceBefore(t);
    let book: BookState = { ts: t, hbar: 1000 / S0, usdc: 1000, feesHbar: 0, feesUsdc: 0, costsUsd: 0 };
    for (let k = 0; t <= to; t += DAY, k++) {
      const r = byH.get(t);
      if (!r) continue;
      days++;
      if (!flag(r)) {
        entries.push({ o, k, x: 0 });
        continue;
      }
      const S = priceBefore(t);
      const hold = holdingsOf(book, S);
      const tr = targetStateFor(cand, book, S, params, DEFAULT_COSTS, S);
      if (!tr.feasible) throw new Error(`infeasible ${tr.reason}`);
      const i0 = upper(sw.ts, t);
      const i1 = upper(sw.ts, t + HORIZON);
      const Send = sw.S[i1 - 1]!;
      const out = realizedOutcome(tr.state, hold, {
        swaps: sw.raw.slice(i0, i1),
        v1VolumesUsd: [],
        v1PoolLraw: 0,
        S_end: Send,
        feeRate: 0.0015,
        lpShare: 0.75,
        v1FeeRate: 0.003,
        v1LpShare: 5 / 6,
      });
      const exitUsd = DEFAULT_COSTS.hbar.v2Exit * Send;
      const end = holdingsOf(out.endState, Send);
      book = { ts: t + DAY, hbar: end.x - DEFAULT_COSTS.hbar.v2Exit, usdc: end.y, feesHbar: 0, feesUsdc: 0, costsUsd: out.endState.costsUsd + exitUsd };
      entries.push({ o, k, x: out.rel - exitUsd });
      costs += tr.costUsd + exitUsd;
      deployed++;
    }
  }
  return { entries, deployed, days, costs };
}

function summarizePolicy(name: string, p: PolicyResult): string {
  // mean over the 24 offsets for each decision-day index k, then a CI over k (adjacent k overlap → n_eff)
  const K = Math.max(...p.entries.map((e) => e.k)) + 1;
  const dayMeans: number[] = [];
  for (let k = 0; k < K; k++) {
    const xs = p.entries.filter((e) => e.k === k).map((e) => e.x);
    if (xs.length) dayMeans.push(mean(xs));
  }
  const m = mean(p.entries.map((e) => e.x));
  const sd = Math.sqrt(mean(dayMeans.map((x) => (x - mean(dayMeans)) ** 2)));
  const se = sd / Math.sqrt(Math.max(1, effectiveN(dayMeans, 3) - 1));
  const nDays = p.days / 24;
  return `${name.padEnd(46)} deploy ${((100 * p.deployed) / p.days).toFixed(0).padStart(3)}% of days | mean excess/day ${fmt(m).padStart(7)} [${fmt(m - 1.96 * se)}, ${fmt(m + 1.96 * se)}] | total over ${nDays.toFixed(1)} d ${fmt(m * nDays).padStart(8)} | costs/deploy $${(p.costs / Math.max(1, p.deployed)).toFixed(2)}`;
}

function flaggedStats(P: DataRow[], flag: (r: DataRow) => boolean, w: string): string {
  const F = P.filter(flag);
  const N = P.filter((r) => !flag(r));
  if (F.length === 0) return 'flags 0 hours';
  const c = clusteredMeanCI(F.map((r) => target(r, w)), F.map((r) => r.h));
  const cn = N.length ? mean(N.map((r) => target(r, w))) : NaN;
  return `flags ${((100 * F.length) / P.length).toFixed(0)}% of hours; flagged mean excess ${fmt(c.mean)} [${fmt(c.lo)}, ${fmt(c.hi)}] (day-clustered, ${c.days} d), P(>0) ${((100 * F.filter((r) => target(r, w) > 0).length) / F.length).toFixed(0)}%; unflagged ${fmt(cn)}`;
}

// ---------------------------------------------------------------- 1. develop → validate
const dev = rows.filter((r) => isDevelop(r.h));
const val = rows.filter((r) => isValidate(r.h));
const bootVal = blockBootstrapIndices(val.length, 48, 1000, 77);

for (const w of ['5', '20']) {
  console.log(`\n================ ±${w}% — fit on develop (${iso(dev[0]!.h)} → ${iso(dev[dev.length - 1]!.h)}, ${dev.length} h), test on validate (${val.length} h)`);
  const m = fitRidge(dev, w);
  console.log(`ridge λ=${m.lambda} (blocked CV); top coefficients (USD per sd): ${m.coefs
    .slice()
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 8)
    .map(([n, b]) => `${n} ${fmt(b)}`)
    .join(', ')}`);
  const pv = val.map(m.predict);
  const yv = val.map((r) => target(r, w));
  const pd = dev.map(m.predict);
  const [lo, hi] = bootCI((b) => spearman(pick(pv, b), pick(yv, b)), bootVal);
  console.log(`ridge: in-sample ρ(pred, realized) develop ${fmt(spearman(pd, dev.map((r) => target(r, w))))}; validate ρ ${fmt(spearman(pv, yv))} [${fmt(lo)}, ${fmt(hi)}]; mean prediction on validate ${fmt(mean(pv))} vs realized ${fmt(mean(yv))}`);
  const q70 = quantile(pd, 0.7);
  console.log(`  ridge pred > 0:           validate ${flaggedStats(val, (r) => m.predict(r) > 0, w)}`);
  console.log(`  ridge top 30% (dev thr):  validate ${flaggedStats(val, (r) => m.predict(r) >= q70, w)}`);
  const rules = fitRules(dev, w);
  console.log(`rule (single): ${rules.single.label}; develop flagged mean ${fmt(rules.single.trainMean)}, coverage ${(100 * rules.single.trainCoverage).toFixed(0)}%`);
  console.log(`  validate ${flaggedStats(val, (r) => ruleFlag(rules.single, r), w)}`);
  console.log(`rule (pair):   ${rules.pair.label}; develop flagged mean ${fmt(rules.pair.trainMean)}, coverage ${(100 * rules.pair.trainCoverage).toFixed(0)}%`);
  console.log(`  validate ${flaggedStats(val, (r) => ruleFlag(rules.pair, r), w)}`);
  console.log(`pre-specified ret24h ≤ 0: develop ${flaggedStats(dev, preRule, w)}`);
  console.log(`                          validate ${flaggedStats(val, preRule, w)}`);
  console.log(`all hours:                validate ${flaggedStats(val, () => true, w)}`);
  console.log(`ORACLE (realized excess > 0): validate ${flaggedStats(val, (r) => target(r, w) > 0, w)}`);

  console.log(`\nPolicy on validate (one decision per day, averaged over the 24 decision hours; engine transition costs; vs holding the decision-time tokens):`);
  const from = SPLIT;
  const to = LAST_DECISION;
  console.log(summarizePolicy('never deploy (hold)', policySim(() => false, w, from, to)));
  console.log(summarizePolicy(`always deploy ±${w}%`, policySim(() => true, w, from, to)));
  console.log(summarizePolicy('ridge pred > 0', policySim((r) => m.predict(r) > 0, w, from, to)));
  console.log(summarizePolicy('ridge top 30% (develop threshold)', policySim((r) => m.predict(r) >= q70, w, from, to)));
  console.log(summarizePolicy('rule (single, fit on develop)', policySim((r) => ruleFlag(rules.single, r), w, from, to)));
  console.log(summarizePolicy('rule (pair, fit on develop)', policySim((r) => ruleFlag(rules.pair, r), w, from, to)));
  console.log(summarizePolicy('pre-specified ret24h ≤ 0', policySim(preRule, w, from, to)));
  console.log(summarizePolicy('ORACLE (deploy iff realized excess > $2)', policySim((r) => target(r, w) > 2, w, from, to)));
}

// ---------------------------------------------------------------- 1b. robustness of the develop-fit ridge on validate
console.log('\n================ Robustness of the develop-fit ridge on validate');
for (const w of ['5', '20']) {
  const halfT = val[Math.floor(val.length / 2)]!.h;
  const parts: Array<[string, DataRow[]]> = [
    ['validate 1st half', val.filter((r) => r.h < halfT)],
    ['validate 2nd half', val.filter((r) => r.h >= halfT)],
  ];
  const lamLine: string[] = [];
  for (const lam of LAMBDAS) {
    const m = fitRidgeFixed(dev, w, lam);
    lamLine.push(`λ=${lam}: ${fmt(spearman(val.map(m.predict), val.map((r) => target(r, w))))}`);
  }
  const m = fitRidge(dev, w);
  const pv = val.map(m.predict);
  console.log(`±${w}%: validate ρ by λ — ${lamLine.join(', ')}`);
  console.log(
    `  chosen λ=${m.lambda}: ${parts.map(([n, P]) => `${n} ρ ${fmt(spearman(P.map(m.predict), P.map((r) => target(r, w))))}`).join('; ')}; ρ(pred, fees) ${fmt(spearman(pv, val.map((r) => r.out[w]!.fees)))}, ρ(pred, IL) ${fmt(spearman(pv, val.map((r) => r.out[w]!.il)))}, ρ(pred, |r24|) ${fmt(spearman(pv, val.map((r) => Math.abs(r.r24))))}`,
  );
  // drop-one-group importance on validate
  const groups: Record<string, string[]> = {
    trend: ['ret6h', 'ret24h', 'ret7d', 'pos24h'],
    vol: ['ln rv1h', 'ln rv4h', 'ln rv24h', 'ln rv7d', 'ln engSigma', 'vrRatio4h7d', 'volvol7d'],
    fee: ['ln fee24h', 'proxy(fee24h,rv24h)', 'ln share', 'lnLchg24h7d', 'lnVol24h', 'ln vol1h', 'volRatio24h7d'],
  };
  const out: string[] = [];
  for (const [g, names] of Object.entries(groups)) {
    // zero the group's standardized contribution by refitting without it
    const keep = (n: string) => !names.includes(n);
    const defs = featureDefs(w).filter(([n]) => keep(n));
    const raw = dev.map((r) => defs.map(([, f]) => f(r)));
    const mu = defs.map((_, j) => mean(raw.map((x) => x[j]!)));
    const sd = defs.map((_, j) => Math.sqrt(mean(raw.map((x) => (x[j]! - mu[j]!) ** 2))) || 1);
    const y = dev.map((r) => target(r, w));
    const lo = quantile(y, 0.025);
    const hi = quantile(y, 0.975);
    const b = ridge(raw.map((x) => [1, ...x.map((v, j) => (v - mu[j]!) / sd[j]!)]), y.map((v) => Math.min(hi, Math.max(lo, v))), m.lambda);
    const pr = (r: DataRow) => b[0]! + defs.reduce((s2, [, f], j) => s2 + b[j + 1]! * ((f(r) - mu[j]!) / sd[j]!), 0);
    out.push(`without ${g}: ${fmt(spearman(val.map(pr), val.map((r) => target(r, w))))}`);
  }
  console.log(`  validate ρ ${out.join(', ')}`);
}

// ---------------------------------------------------------------- 2. rolling origin
const FIRST_ORIGIN = DECISION_START + 21 * DAY; // 2026-10-03
for (const w of ['5', '20']) {
  console.log(`\n================ ±${w}% — rolling origin: weekly refits on an expanding window (24 h embargo), OOS ${iso(FIRST_ORIGIN)} → ${iso(LAST_DECISION)}`);
  const oos: Array<{ r: DataRow; pred: number; predHeavy: number; single: boolean; pair: boolean }> = [];
  const foldRho: string[] = [];
  const labels: string[] = [];
  for (let origin = FIRST_ORIGIN; origin <= LAST_DECISION; origin += 7 * DAY) {
    const train = rows.filter((r) => r.h >= DECISION_START && r.h + HORIZON <= origin);
    const test = rows.filter((r) => r.h >= origin && r.h < origin + 7 * DAY && r.h <= LAST_DECISION);
    if (test.length === 0) continue;
    const m = fitRidge(train, w);
    const mh = fitRidgeFixed(train, w, 10000);
    const rules = fitRules(train, w);
    labels.push(`${iso(origin).slice(5, 10)} λ=${m.lambda} pair[${rules.pair.label}]`);
    for (const r of test) oos.push({ r, pred: m.predict(r), predHeavy: mh.predict(r), single: ruleFlag(rules.single, r), pair: ruleFlag(rules.pair, r) });
    foldRho.push(`${iso(origin).slice(5, 10)} ${fmt(spearman(test.map(m.predict), test.map((r) => target(r, w))))}/${fmt(spearman(test.map(mh.predict), test.map((r) => target(r, w))))}`);
  }
  for (const l of labels) console.log('  ' + l);
  const P = oos.map((o) => o.r);
  const pred = oos.map((o) => o.pred);
  const y = P.map((r) => target(r, w));
  const bs = blockBootstrapIndices(P.length, 48, 1000, 88);
  const [lo, hi] = bootCI((b) => spearman(pick(pred, b), pick(y, b)), bs);
  console.log(`pooled OOS ρ(ridge pred, realized) ${fmt(spearman(pred, y))} [${fmt(lo)}, ${fmt(hi)}] over ${P.length} h`);
  const predH = oos.map((o) => o.predHeavy);
  const [loH, hiH] = bootCI((b) => spearman(pick(predH, b), pick(y, b)), bs);
  console.log(`pooled OOS ρ(heavy ridge λ=10000, realized) ${fmt(spearman(predH, y))} [${fmt(loH)}, ${fmt(hiH)}]`);
  console.log(`per-week OOS ρ (CV-λ / λ=10000): ${foldRho.join('  ')}`);
  const flagOf = new Map(oos.map((o) => [o.r.h, o]));
  console.log(`  ridge pred > 0: ${flaggedStats(P, (r) => flagOf.get(r.h)!.pred > 0, w)}`);
  console.log(`  heavy ridge pred > 0: ${flaggedStats(P, (r) => flagOf.get(r.h)!.predHeavy > 0, w)}`);
  console.log(`  rule (single):  ${flaggedStats(P, (r) => flagOf.get(r.h)!.single, w)}`);
  console.log(`  rule (pair):    ${flaggedStats(P, (r) => flagOf.get(r.h)!.pair, w)}`);
  console.log(`  ret24h ≤ 0:     ${flaggedStats(P, preRule, w)}`);
  console.log(`  all hours:      ${flaggedStats(P, () => true, w)}`);
  const from = FIRST_ORIGIN;
  const to = LAST_DECISION;
  console.log('Policy over the rolling-origin OOS period (engine costs):');
  console.log(summarizePolicy('never deploy (hold)', policySim(() => false, w, from, to)));
  console.log(summarizePolicy(`always deploy ±${w}%`, policySim(() => true, w, from, to)));
  console.log(summarizePolicy('ridge pred > 0 (rolling)', policySim((r) => (flagOf.get(r.h)?.pred ?? -1) > 0, w, from, to)));
  console.log(summarizePolicy('heavy ridge pred > 0 (rolling)', policySim((r) => (flagOf.get(r.h)?.predHeavy ?? -1) > 0, w, from, to)));
  console.log(summarizePolicy('rule single (rolling)', policySim((r) => flagOf.get(r.h)?.single ?? false, w, from, to)));
  console.log(summarizePolicy('rule pair (rolling)', policySim((r) => flagOf.get(r.h)?.pair ?? false, w, from, to)));
  console.log(summarizePolicy('ret24h ≤ 0', policySim(preRule, w, from, to)));
}
