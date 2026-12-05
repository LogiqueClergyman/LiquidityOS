/**
 * Research 09 — per-hour dataset of realized 24 h LP outcomes and decision-time features (DEV window only).
 *
 * For every decision hour h (2026-09-12 00:00 → 2026-12-03 21:00 UTC):
 *   OUTCOME (24 h forward, independent of the replay grades): a fresh $2,000 V2 position centred on the
 *   pool price at h with half-width w ∈ {2, 5, 10, 20}% (built by src/book/ledger.ts initialPosition, i.e.
 *   the engine's own targetStateFor), fees accrued per real pool-9 swap in (h, h+24h] exactly as
 *   src/engine/valuation.ts accrueSwapFees, valued at S_end, compared with holding the position's initial
 *   tokens: excess = fees + IL, IL = V_pos(S_end) − V_hold(S_end) ≤ 0. No transition costs here (they are
 *   added in the policy simulation). A sample of (h, w) is cross-checked against realizedOutcome().
 *   FEATURES: computed only from candles ending ≤ h and swaps with ts < h.
 *   ORACLES (look-ahead, upper bounds only): realized next-24h σ (5-min RV), volume, in-range fee rate.
 *
 *   npx tsx scripts/research/build-dataset.ts
 * Output: data/cache/research09/dataset.json (gitignored).
 */
import fs from 'node:fs';
import { initialPosition } from '../../src/book/ledger.ts';
import { holdingsOf, navUsd } from '../../src/engine/clmm.ts';
import { realizedOutcome, v2TickRange } from '../../src/engine/valuation.ts';
import { estimateSigma24h } from '../../src/engine/vol.ts';
import {
  DATASET_PATH,
  DAY,
  DECISION_START,
  DEV_END,
  DEV_START,
  HORIZON,
  HOUR,
  LAST_DECISION,
  STEP,
  assertDev,
  ensureCacheDir,
  iso,
  loadCandles,
  loadSwaps,
  lower,
  openDb,
  quantile,
  upper,
} from './lib.ts';

const WIDTHS = [0.02, 0.05, 0.1, 0.2] as const;
const NAV = 2000;
const FEE_K = 0.0015 * 0.75;
const SMALL_USD = 100;
const LARGE_USD = 1000;

const t0 = Date.now();
const db = openDb();
const candles = loadCandles(db, 'v2:9');
const sw = loadSwaps(db);
db.close();
console.log(`loaded ${candles.length} pool-9 candles, ${sw.n} swaps (DEV only) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// ---- regular 5-minute grid (index k ↔ candle starting at DEV_START + 300k, S_k known at its end)
const NK = Math.round((DEV_END - DEV_START) / STEP);
const Sk = new Float64Array(NK).fill(NaN);
const Hk = new Float64Array(NK).fill(NaN); // S high (= 1/low)
const Lk = new Float64Array(NK).fill(NaN); // S low (= 1/high)
let missing = 0;
for (const c of candles) {
  const k = Math.round((c.start - DEV_START) / STEP);
  if (k < 0 || k >= NK) continue;
  if (c.close > 0) Sk[k] = 1 / c.close;
  if (c.low > 0) Hk[k] = 1 / c.low;
  if (c.high > 0) Lk[k] = 1 / c.high;
}
for (let k = 0; k < NK; k++) {
  if (!Number.isFinite(Sk[k]!)) {
    missing++;
    Sk[k] = k > 0 ? Sk[k - 1]! : NaN;
    Hk[k] = Sk[k]!;
    Lk[k] = Sk[k]!;
  }
}
const rk = new Float64Array(NK).fill(NaN); // r_k = ln(S_k / S_{k-1}), period ending at DEV_START + 300(k+1)
for (let k = 1; k < NK; k++) rk[k] = Math.log(Sk[k]! / Sk[k - 1]!);
console.log(`grid: ${NK} slots, ${missing} missing candles forward-filled`);

// cross-check candle close vs swap price at a few grid points
{
  let maxDev = 0;
  for (let k = 2000; k < NK; k += 997) {
    const T = DEV_START + STEP * (k + 1);
    const i = lower(sw.ts, T) - 1;
    if (i < 0) continue;
    maxDev = Math.max(maxDev, Math.abs(Math.log(sw.S[i]! / Sk[k]!)));
  }
  console.log(`candle close vs last swap price before slot end: max |log dev| ${maxDev.toExponential(2)} over sampled slots`);
}

// trade-size distribution (whole DEV, printed for threshold sanity only)
{
  const sizes = Array.from(sw.usd).filter((x) => x > 0);
  console.log(
    `swap input USD quantiles p10 ${quantile(sizes, 0.1).toFixed(1)} p25 ${quantile(sizes, 0.25).toFixed(1)} p50 ${quantile(sizes, 0.5).toFixed(1)} p75 ${quantile(sizes, 0.75).toFixed(1)} p90 ${quantile(sizes, 0.9).toFixed(0)} p99 ${quantile(sizes, 0.99).toFixed(0)}; thresholds small<$${SMALL_USD} large>$${LARGE_USD}`,
  );
  let maxGap = 0;
  for (let i = 1; i < sw.n; i++) maxGap = Math.max(maxGap, sw.ts[i]! - sw.ts[i - 1]!);
  console.log(`max gap between consecutive swaps: ${(maxGap / 60).toFixed(1)} min`);
}

// ---- helpers on the grid
/** Number of candles fully known at decision time h (candles 0..K-1 end ≤ h). */
const Kof = (h: number) => Math.round((h - DEV_START) / STEP);
function sumSq(k0: number, k1: number): { s: number; n: number } {
  // returns r_k for k in [k0, k1)
  let s = 0;
  let n = 0;
  for (let k = Math.max(1, k0); k < k1; k++) {
    const r = rk[k]!;
    if (Number.isFinite(r)) {
      s += r * r;
      n++;
    }
  }
  return { s, n };
}
/** Daily-scaled σ from the 5-min returns r_k, k ∈ [k0, k1). */
function rvDaily(k0: number, k1: number): number {
  const { s, n } = sumSq(k0, k1);
  return n > 0 ? Math.sqrt((s * 288) / n) : NaN;
}
function ewmaDaily(k1: number, halfLife: number, maxN = 2016): number {
  const lam = 0.5 ** (1 / halfLife);
  let num = 0;
  let den = 0;
  let w = 1;
  for (let k = k1 - 1; k >= Math.max(1, k1 - maxN); k--) {
    num += w * rk[k]! * rk[k]!;
    den += w;
    w *= lam;
  }
  return Math.sqrt((num / den) * 288);
}
/** Unbounded variance ratio VR(q) of the returns in [k0, k1). */
function vr(k0: number, k1: number, q: number): number {
  const xs: number[] = [];
  for (let k = Math.max(1, k0); k < k1; k++) xs.push(rk[k]!);
  const n = xs.length;
  if (n < 4 * q) return NaN;
  let mu = 0;
  for (const x of xs) mu += x;
  mu /= n;
  let v1 = 0;
  for (const x of xs) v1 += (x - mu) ** 2;
  v1 /= n;
  let s = 0;
  for (let i = 0; i < q; i++) s += xs[i]!;
  let vq = (s - q * mu) ** 2;
  for (let i = q; i < n; i++) {
    s += xs[i]! - xs[i - q]!;
    vq += (s - q * mu) ** 2;
  }
  vq /= n - q + 1;
  return vq / (q * v1);
}

// ---- outcome of a fresh centred position
interface Outcome {
  excess: number;
  fees: number;
  il: number;
  tir: number; // time-weighted share of the 24 h in range
  exited: boolean;
}
function outcomeAt(h: number, S0: number, w: number, i0: number, i1: number, Send: number): Outcome {
  const book = initialPosition(S0, h, NAV, w);
  const hold = holdingsOf(book, S0);
  const v2 = book.v2!;
  const { tickLower, tickUpper } = v2TickRange(v2);
  const lraw = v2.L * 1e7;
  let fU = 0;
  let fH = 0;
  let inT = 0;
  let exited = false;
  let tPrev = h;
  let tickPrev = Math.log(100 / S0) / Math.log(1.0001);
  for (let i = i0; i < i1; i++) {
    const tk = sw.tick[i]!;
    const tNow = sw.ts[i]!;
    if (tickPrev >= tickLower && tickPrev < tickUpper) inT += tNow - tPrev;
    tPrev = tNow;
    tickPrev = tk;
    if (tk >= tickLower && tk < tickUpper) {
      const share = lraw / (Math.max(0, sw.L[i]!) + lraw);
      const a0 = sw.a0[i]!;
      const a1 = sw.a1[i]!;
      if (a0 > 0) fU += (a0 / 1e6) * FEE_K * share;
      if (a1 > 0) fH += (a1 / 1e8) * FEE_K * share;
    } else exited = true;
  }
  if (tickPrev >= tickLower && tickPrev < tickUpper) inT += h + HORIZON - tPrev;
  if (Send < v2.Sa || Send > v2.Sb) exited = true;
  const end = { ...book, feesHbar: book.feesHbar + fH, feesUsdc: book.feesUsdc + fU };
  const navEnd = navUsd(end, Send);
  const holdEnd = hold.x * Send + hold.y;
  const fees = fH * Send + fU;
  const excess = navEnd - holdEnd;
  return { excess, fees, il: excess - fees, tir: inT / HORIZON, exited };
}

// ---- trailing in-range fee rate of a $2,000 ±w position centred at S_h over swaps [j0, j1) (USD at swap time)
function feeRateInRange(S: number, w: number, j0: number, j1: number): number {
  const book = initialPosition(S, 0, NAV, w);
  const lraw = book.v2!.L * 1e7;
  let f = 0;
  for (let j = j0; j < j1; j++) f += sw.usd[j]! * FEE_K * (lraw / (Math.max(0, sw.L[j]!) + lraw));
  return f;
}

// ---- main loop
interface Row {
  h: number;
  S0: number;
  r24: number;
  out: Record<string, Outcome>;
  oracle: Record<string, number>;
  f: Record<string, number>;
}
const rows: Row[] = [];
const checks: Array<{ h: number; w: number; mine: number; ref: number; feesMine: number; feesRef: number }> = [];
const hours: number[] = [];
for (let h = DECISION_START; h <= LAST_DECISION; h += HOUR) hours.push(h);
const hourlyS = (T: number) => Sk[Kof(T) - 1]!; // S at an hour end T (candle ending at T)

for (const h of hours) {
  assertDev(h - 7 * DAY, 'feature window start');
  assertDev(h + HORIZON, 'outcome window end');
  const K = Kof(h);
  const iNow = lower(sw.ts, h); // swaps [0, iNow) have ts < h
  const S0 = sw.S[iNow - 1]!;
  const i0 = upper(sw.ts, h);
  const i1 = upper(sw.ts, h + HORIZON);
  const Send = sw.S[i1 - 1]!;
  const out: Record<string, Outcome> = {};
  for (const w of WIDTHS) out[String(w * 100)] = outcomeAt(h, S0, w, i0, i1, Send);

  // cross-check against the valuation core on a deterministic sample
  if (rows.length % 97 === 0) {
    for (const w of [0.05, 0.2]) {
      const book = initialPosition(S0, h, NAV, w);
      const hold = holdingsOf(book, S0);
      const ref = realizedOutcome(book, hold, {
        swaps: sw.raw.slice(i0, i1),
        v1VolumesUsd: [],
        v1PoolLraw: 0,
        S_end: Send,
        feeRate: 0.0015,
        lpShare: 0.75,
        v1FeeRate: 0.003,
        v1LpShare: 5 / 6,
      });
      const mine = out[String(w * 100)]!;
      checks.push({ h, w, mine: mine.excess, ref: ref.rel, feesMine: mine.fees, feesRef: ref.feesUsd });
    }
  }

  // ---- oracles (look-ahead; never used as features)
  const oracle: Record<string, number> = {
    rvFwd: rvDaily(K, K + 288),
    volFwd: 0,
    nFwd: i1 - i0,
  };
  for (let i = i0; i < i1; i++) oracle.volFwd! += sw.usd[i]!;
  for (const w of [0.05, 0.2]) oracle[`feeInRangeFwd${w * 100}`] = feeRateInRange(S0, w, i0, i1);

  // ---- features (data < h)
  const f: Record<string, number> = {};
  const r7 = { k0: K - 2016, k1: K };
  f.rv1h = rvDaily(K - 12, K);
  f.rv4h = rvDaily(K - 48, K);
  f.rv24h = rvDaily(K - 288, K);
  f.rv7d = rvDaily(r7.k0, r7.k1);
  f.ewma12 = ewmaDaily(K, 12);
  f.ewma48 = ewmaDaily(K, 48);
  f.ewma288 = ewmaDaily(K, 288);
  // engine σ (src/engine/vol.ts) on DEV-only inputs: 7 d of 5-min returns + hourly returns since DEV_START (≤ 720)
  {
    const r5: number[] = [];
    for (let k = Math.max(1, K - 2016); k < K; k++) r5.push(rk[k]!);
    const hr: number[] = [];
    for (let T = h; T >= DEV_START + 2 * HOUR && hr.length < 720; T -= HOUR) hr.push(Math.log(hourlyS(T) / hourlyS(T - HOUR)));
    hr.reverse();
    const est = estimateSigma24h({ returns5m: r5, hourlyReturns: hr }, { ewmaHalfLifeSteps: 288 });
    f.engSigma = est.sigma24h;
    f.engSigmaVrAdj = est.sources.vrAdj ?? NaN;
    f.engSigmaHourly = est.sources.hourly ?? NaN;
    f.engVR = est.sources.vr ?? NaN;
  }
  // vol-of-vol: std of ln(hourly RV) over the last 7 d; also last 24 h
  {
    const lv: number[] = [];
    for (let j = 1; j <= 168; j++) {
      const v = rvDaily(K - 12 * j, K - 12 * (j - 1));
      lv.push(Math.log(Math.max(v, 1e-6)));
    }
    const sd = (xs: number[]) => {
      const m = xs.reduce((a, b) => a + b, 0) / xs.length;
      return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
    };
    f.volvol7d = sd(lv);
    f.volvol24h = sd(lv.slice(0, 24));
  }
  f.vrRatio1h24h = f.rv1h / f.rv24h;
  f.vrRatio4h7d = f.rv4h / f.rv7d;
  f.vrRatio24h7d = f.rv24h / f.rv7d;
  f.VR12_7d = vr(r7.k0, r7.k1, 12);
  f.VR48_7d = vr(r7.k0, r7.k1, 48);
  f.VR144_7d = vr(r7.k0, r7.k1, 144);
  f.VR12_24h = vr(K - 288, K, 12);
  // trend / drift
  const Sh = Sk[K - 1]!;
  f.ret1h = Math.log(Sh / Sk[K - 13]!);
  f.ret6h = Math.log(Sh / Sk[K - 73]!);
  f.ret24h = Math.log(Sh / Sk[K - 289]!);
  f.ret7d = Math.log(Sh / Sk[Math.max(0, K - 2017)]!);
  f.absRet24h = Math.abs(f.ret24h);
  f.absRet6h = Math.abs(f.ret6h);
  f.trendZ24h = f.absRet24h / f.rv24h; // |24 h return| in units of the 24 h path σ
  // distance from the 24 h high / low
  {
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = K - 288; k < K; k++) {
      hi = Math.max(hi, Hk[k]!);
      lo = Math.min(lo, Lk[k]!);
    }
    f.range24h = Math.log(hi / lo);
    f.pos24h = Math.log(Sh / lo) / Math.log(hi / lo);
    f.distHigh24h = Math.log(hi / Sh) / f.rv24h;
    f.distLow24h = Math.log(Sh / lo) / f.rv24h;
    f.distExtreme24h = Math.min(f.distHigh24h, f.distLow24h);
  }
  // jumps
  {
    let mx = 0;
    let bv = 0;
    let rv = 0;
    for (let k = K - 288; k < K; k++) {
      const r = rk[k]!;
      mx = Math.max(mx, Math.abs(r));
      rv += r * r;
      bv += Math.abs(r) * Math.abs(rk[k - 1]!);
    }
    bv *= Math.PI / 2;
    f.maxJump24h = mx / Math.sqrt(rv / 288);
    f.jumpShare24h = Math.max(0, 1 - bv / rv);
  }
  // volume and flow (swaps with ts < h)
  const jFrom = (T: number) => lower(sw.ts, T);
  const volBetween = (j0: number, j1: number) => {
    let v = 0;
    for (let j = j0; j < j1; j++) v += sw.usd[j]!;
    return v;
  };
  const j1h = jFrom(h - HOUR);
  const j4h = jFrom(h - 4 * HOUR);
  const j24 = jFrom(h - DAY);
  const j7d = jFrom(h - 7 * DAY);
  f.vol1h = volBetween(j1h, iNow);
  f.vol4h = volBetween(j4h, iNow);
  f.vol24h = volBetween(j24, iNow);
  f.vol7d = volBetween(j7d, iNow) / 7;
  f.lnVol24h = Math.log(f.vol24h);
  f.volRatio24h7d = f.vol24h / f.vol7d;
  f.volRatio1h24h = (24 * f.vol1h) / f.vol24h;
  f.n1h = iNow - j1h;
  f.n24h = iNow - j24;
  {
    const sizes: number[] = [];
    let small = 0;
    let smallVol = 0;
    let largeVol = 0;
    let buyHbar = 0; // USDC in
    let sellHbar = 0; // WHBAR in
    let rev = 0;
    let absTick = 0;
    let lSum = 0;
    for (let j = j24; j < iNow; j++) {
      const u = sw.usd[j]!;
      sizes.push(u);
      if (u < SMALL_USD) {
        small++;
        smallVol += u;
      }
      if (u > LARGE_USD) largeVol += u;
      if (sw.a0[j]! > 0) buyHbar += u;
      else sellHbar += u;
      if (j > j24) {
        if (sw.a0[j]! > 0 !== sw.a0[j - 1]! > 0) rev++;
        absTick += Math.abs(sw.tick[j]! - sw.tick[j - 1]!);
      }
      lSum += sw.L[j]!;
    }
    const n = iNow - j24;
    f.meanSize24h = f.vol24h / n;
    f.medSize24h = quantile(sizes, 0.5);
    f.smallShare24h = small / n;
    f.smallVolShare24h = smallVol / f.vol24h;
    f.largeVolShare24h = largeVol / f.vol24h;
    f.imbalance24h = (buyHbar - sellHbar) / f.vol24h;
    f.absImbalance24h = Math.abs(f.imbalance24h);
    f.reversal24h = rev / Math.max(1, n - 1);
    f.ticksPer1k24h = (absTick / f.vol24h) * 1000;
    f.Lmean24h = lSum / n;
  }
  {
    let l1 = 0;
    for (let j = j1h; j < iNow; j++) l1 += sw.L[j]!;
    f.Lmean1h = iNow > j1h ? l1 / (iNow - j1h) : sw.L[iNow - 1]!;
    const l7: number[] = [];
    for (let j = j7d; j < iNow; j += 7) l7.push(sw.L[j]!);
    f.Lmed7d = quantile(l7, 0.5);
    f.Lnow = sw.L[iNow - 1]!;
    f.lnL24h = Math.log(f.Lmean24h);
    f.lnLchg24h7d = Math.log(f.Lmean24h / f.Lmed7d);
    f.lnLchg1h7d = Math.log(f.Lmean1h / f.Lmed7d);
  }
  // our share of active liquidity and trailing in-range fee rates for a $2,000 ±w position at S_h
  for (const w of [0.02, 0.05, 0.1, 0.2]) {
    const lraw = initialPosition(S0, h, NAV, w).v2!.L * 1e7;
    f[`share${w * 100}`] = lraw / (f.Lmean24h + lraw);
    f[`fee24h_${w * 100}`] = feeRateInRange(S0, w, j24, iNow);
    f[`fee7d_${w * 100}`] = feeRateInRange(S0, w, j7d, iNow) / 7;
  }
  // volume per unit variance (fee-to-LVR proxy, dimension USD)
  f.volPerVar24h = f.vol24h / (f.rv24h * f.rv24h);
  f.volPerVar7d = f.vol7d / (f.rv7d * f.rv7d);
  // calendar
  const d = new Date(h * 1000);
  f.hourUTC = d.getUTCHours();
  f.dow = d.getUTCDay();
  {
    // share of the next 24 h falling on Sat/Sun (UTC) — known at h
    let we = 0;
    for (let T = h; T < h + DAY; T += HOUR) {
      const dd = new Date(T * 1000).getUTCDay();
      if (dd === 0 || dd === 6) we++;
    }
    f.weekendFwd = we / 24;
  }
  rows.push({ h, S0, r24: Math.log(Send / S0), out, oracle, f });
}

// lagged outcomes: the outcome of the position opened at h − 24 h is fully known at h
const byH = new Map(rows.map((r) => [r.h, r]));
for (const r of rows) {
  const p = byH.get(r.h - DAY);
  for (const w of ['5', '20']) {
    r.f[`lagExcess${w}`] = p ? p.out[w]!.excess : NaN;
    r.f[`lagFees${w}`] = p ? p.out[w]!.fees : NaN;
  }
  r.f.lagAbsR24 = p ? Math.abs(p.r24) : NaN;
}

let maxErr = 0;
let maxFeeErr = 0;
for (const c of checks) {
  maxErr = Math.max(maxErr, Math.abs(c.mine - c.ref));
  maxFeeErr = Math.max(maxFeeErr, Math.abs(c.feesMine - c.feesRef));
}
console.log(`cross-check vs src/engine/valuation.ts realizedOutcome on ${checks.length} (hour, width) pairs: max |Δexcess| $${maxErr.toExponential(2)}, max |Δfees| $${maxFeeErr.toExponential(2)}`);
if (maxErr > 1e-6) throw new Error('fast outcome loop disagrees with realizedOutcome');

ensureCacheDir();
fs.writeFileSync(DATASET_PATH, JSON.stringify({ built: new Date().toISOString(), devStart: DEV_START, devEnd: DEV_END, rows }));
console.log(`${rows.length} hours ${iso(rows[0]!.h)} → ${iso(rows[rows.length - 1]!.h)} written to ${DATASET_PATH} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
