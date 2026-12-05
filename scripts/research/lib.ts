/**
 * Shared helpers for the timing-signal research (research/09-timing-signals.md).
 *
 * DATA DISCIPLINE: only the DEV window 2026-09-05 00:00 UTC → 2026-12-04 21:55:10 UTC is ever read.
 * Every query filters on it and every loaded row is asserted to lie inside it. The database is opened
 * read-only (a background history fetch and the live worker write to it).
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { initialPosition } from '../../src/book/ledger.ts';
import { holdingsOf, navUsd } from '../../src/engine/clmm.ts';

export const DB_PATH = 'data/liquidityos.db';
/** 2026-09-05 00:00:00 UTC — nothing earlier may be read (holdout). */
export const DEV_START = 1788566400;
/** 2026-12-04 21:55:10 UTC. */
export const DEV_END = 1796421310;
/** First decision hour (7 days of warm-up): 2026-09-12 00:00 UTC. */
export const DECISION_START = 1789171200;
/** Develop / validate split: 2026-11-04 00:00 UTC. */
export const SPLIT = 1793750400;
export const HOUR = 3600;
export const DAY = 86400;
export const STEP = 300;
export const HORIZON = DAY;
/** Last decision hour whose 24 h outcome ends inside DEV (2026-12-03 21:00 UTC). */
export const LAST_DECISION = Math.floor((DEV_END - HORIZON) / HOUR) * HOUR;

export const CACHE_DIR = 'data/cache/research09';
export const DATASET_PATH = path.join(CACHE_DIR, 'dataset.json');

export function assertDev(ts: number, what = 'row'): void {
  if (!(ts >= DEV_START) || !(ts <= DEV_END)) throw new Error(`DATA DISCIPLINE: ${what} ts=${ts} is outside the DEV window [${DEV_START}, ${DEV_END}]`);
}

export function openDb(): Database.Database {
  return new Database(DB_PATH, { readonly: true, fileMustExist: true });
}

export interface CandleRow {
  start: number;
  end: number;
  close: number;
  high: number;
  low: number;
  volumeUsd: number;
}

/** 5-minute candles of a pool inside DEV (start_ts ≥ DEV_START, end_ts ≤ DEV_END), ordered. */
export function loadCandles(db: Database.Database, pool: string): CandleRow[] {
  const rows = db
    .prepare(
      `SELECT start_ts s, end_ts e, open o, high h, low l, close c, volume_usd v FROM candles
       WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ? AND end_ts <= ? ORDER BY start_ts`,
    )
    .all(pool, DEV_START, DEV_END) as Array<{ s: number; e: number; o: number; h: number; l: number; c: number; v: number }>;
  return rows.map((r) => {
    assertDev(r.s, 'candle start');
    assertDev(r.e, 'candle end');
    return { start: r.s, end: r.e, close: r.c, high: r.h, low: r.l, volumeUsd: r.v };
  });
}

/** Pool-9 swaps inside DEV as typed arrays (ordered by ts). Prices S in USD per HBAR. */
export interface SwapArrays {
  n: number;
  ts: Float64Array;
  a0: Float64Array; // raw USDC (6 dp), + = into pool
  a1: Float64Array; // raw WHBAR (8 dp)
  L: Float64Array; // active raw liquidity at the swap
  tick: Float64Array;
  S: Float64Array; // price after the swap
  usd: Float64Array; // USD value of the input leg
  /** The original string rows (for cross-checks with src/engine/valuation.ts). */
  raw: Array<{ ts: number; amount0: string; amount1: string; sqrtPriceX96: string; liquidity: string; tick: number }>;
}

const Q96 = 2 ** 96;

export function loadSwaps(db: Database.Database): SwapArrays {
  const rows = db
    .prepare(
      `SELECT ts, amount0, amount1, sqrt_price_x96 sp, liquidity, tick FROM swaps
       WHERE pool = 'v2:9' AND ts >= ? AND ts <= ? ORDER BY ts, log_index`,
    )
    .all(DEV_START, DEV_END) as Array<{ ts: number; amount0: string; amount1: string; sp: string; liquidity: string; tick: number }>;
  const n = rows.length;
  const out: SwapArrays = {
    n,
    ts: new Float64Array(n),
    a0: new Float64Array(n),
    a1: new Float64Array(n),
    L: new Float64Array(n),
    tick: new Float64Array(n),
    S: new Float64Array(n),
    usd: new Float64Array(n),
    raw: new Array(n),
  };
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    assertDev(r.ts, 'swap');
    const sp = Number(BigInt(r.sp)) / Q96;
    const S = 100 / (sp * sp);
    const a0 = Number(r.amount0);
    const a1 = Number(r.amount1);
    out.ts[i] = r.ts;
    out.a0[i] = a0;
    out.a1[i] = a1;
    out.L[i] = Number(r.liquidity);
    out.tick[i] = r.tick;
    out.S[i] = S;
    out.usd[i] = a0 > 0 ? a0 / 1e6 : a1 > 0 ? (a1 / 1e8) * S : 0;
    out.raw[i] = { ts: r.ts, amount0: r.amount0, amount1: r.amount1, sqrtPriceX96: r.sp, liquidity: r.liquidity, tick: r.tick };
  }
  return out;
}

/** First index i with xs[i] > x (xs ascending). */
export function upper(xs: Float64Array | number[], x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((xs[m] as number) <= x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** First index i with xs[i] >= x (xs ascending). */
export function lower(xs: Float64Array | number[], x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((xs[m] as number) < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

// ---------------------------------------------------------------- statistics

export const mean = (xs: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i] as number;
  return s / xs.length;
};

export function std(xs: ArrayLike<number>): number {
  const m = mean(xs);
  let v = 0;
  for (let i = 0; i < xs.length; i++) v += ((xs[i] as number) - m) ** 2;
  return Math.sqrt(v / Math.max(1, xs.length - 1));
}

export function quantile(xs: ArrayLike<number>, q: number): number {
  const s = Float64Array.from(xs as ArrayLike<number>).sort();
  if (s.length === 0) return NaN;
  const h = (s.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(s.length - 1, lo + 1);
  return (s[lo] as number) + (h - lo) * ((s[hi] as number) - (s[lo] as number));
}

/** Average ranks (ties averaged), 0-based. */
export function ranks(xs: ArrayLike<number>): Float64Array {
  const n = xs.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => (xs[a] as number) - (xs[b] as number));
  const r = new Float64Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && (xs[idx[j + 1]!] as number) === (xs[idx[i]!] as number)) j++;
    const avg = (i + j) / 2;
    for (let k = i; k <= j; k++) r[idx[k]!] = avg;
    i = j + 1;
  }
  return r;
}

export function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  const ma = mean(a);
  const mb = mean(b);
  let c = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] as number) - ma;
    const db = (b[i] as number) - mb;
    c += da * db;
    va += da * da;
    vb += db * db;
  }
  return va > 0 && vb > 0 ? c / Math.sqrt(va * vb) : NaN;
}

export function spearman(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return pearson(ranks(a), ranks(b));
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Moving-block bootstrap index sets for a time-ordered series of length n (hourly rows):
 * blocks of `block` consecutive rows, start chosen uniformly, concatenated to length n.
 */
export function blockBootstrapIndices(n: number, block: number, reps: number, seed = 12345): Int32Array[] {
  const r = rng(seed);
  const out: Int32Array[] = [];
  const b = Math.min(block, n);
  for (let k = 0; k < reps; k++) {
    const idx = new Int32Array(n);
    let p = 0;
    while (p < n) {
      const s = Math.floor(r() * (n - b + 1));
      for (let j = 0; j < b && p < n; j++) idx[p++] = s + j;
    }
    out.push(idx);
  }
  return out;
}

export function pick(xs: ArrayLike<number>, idx: Int32Array): Float64Array {
  const o = new Float64Array(idx.length);
  for (let i = 0; i < idx.length; i++) o[i] = xs[idx[i]!] as number;
  return o;
}

/** Percentile CI of a statistic over bootstrap replicates. */
export function bootCI(stat: (idx: Int32Array) => number, boots: Int32Array[], alpha = 0.05): [number, number] {
  const vals: number[] = [];
  for (const b of boots) {
    const v = stat(b);
    if (Number.isFinite(v)) vals.push(v);
  }
  return [quantile(vals, alpha / 2), quantile(vals, 1 - alpha / 2)];
}

/** Effective sample size of a series' mean: n / (1 + 2 Σ_{k=1..K} ρ_k), Bartlett-weighted, K = maxLag. */
export function effectiveN(xs: ArrayLike<number>, maxLag = 48): number {
  const n = xs.length;
  const m = mean(xs);
  let v0 = 0;
  for (let i = 0; i < n; i++) v0 += ((xs[i] as number) - m) ** 2;
  if (!(v0 > 0)) return n;
  let s = 0;
  for (let k = 1; k <= Math.min(maxLag, n - 1); k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += ((xs[i] as number) - m) * ((xs[i - k] as number) - m);
    s += (1 - k / (maxLag + 1)) * (c / v0);
  }
  return n / Math.max(1, 1 + 2 * s);
}

/** Day-clustered standard error of a mean: rows grouped by UTC decision day. */
export function clusteredMeanCI(xs: ArrayLike<number>, ts: ArrayLike<number>): { mean: number; lo: number; hi: number; days: number } {
  const byDay = new Map<number, number[]>();
  for (let i = 0; i < xs.length; i++) {
    const d = Math.floor((ts[i] as number) / DAY);
    const a = byDay.get(d) ?? [];
    a.push(xs[i] as number);
    byDay.set(d, a);
  }
  const m = mean(xs);
  const n = xs.length;
  const G = byDay.size;
  let v = 0;
  for (const a of byDay.values()) {
    let s = 0;
    for (const x of a) s += x - m;
    v += s * s;
  }
  const se = Math.sqrt((G / Math.max(1, G - 1)) * v) / n;
  return { mean: m, lo: m - 1.96 * se, hi: m + 1.96 * se, days: G };
}

// ---------------------------------------------------------------- linear algebra (ridge)

/** Solve (XᵀX + λI)β = Xᵀy for standardized X (no penalty on the intercept column 0). */
export function ridge(X: number[][], y: number[], lambda: number): number[] {
  const p = X[0]!.length;
  const A: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const b = new Array<number>(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    const xi = X[i]!;
    for (let j = 0; j < p; j++) {
      b[j]! += xi[j]! * y[i]!;
      for (let k = 0; k < p; k++) A[j]![k]! += xi[j]! * xi[k]!;
    }
  }
  for (let j = 1; j < p; j++) A[j]![j]! += lambda;
  // Gaussian elimination with partial pivoting
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < p; c++) {
    let piv = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const d = M[c]![c]!;
    if (Math.abs(d) < 1e-12) continue;
    for (let r = 0; r < p; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / d;
      if (f === 0) continue;
      for (let k = c; k <= p; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => (Math.abs(row[i]!) < 1e-12 ? 0 : row[p]! / row[i]!));
}

export function fmt(x: number, d = 2): string {
  if (!Number.isFinite(x)) return 'n/a';
  return (x >= 0 ? '+' : '') + x.toFixed(d);
}

export function iso(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(':00.000Z', 'Z');
}

export function ensureCacheDir(): void {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// ---------------------------------------------------------------- dataset (built by build-dataset.ts)

export interface OutcomeRow {
  excess: number;
  fees: number;
  il: number;
  tir: number;
  exited: boolean;
}
export interface DataRow {
  h: number;
  S0: number;
  r24: number;
  out: Record<string, OutcomeRow>;
  oracle: Record<string, number>;
  f: Record<string, number>;
}

export function loadDataset(): DataRow[] {
  if (!fs.existsSync(DATASET_PATH)) throw new Error(`${DATASET_PATH} missing: run npx tsx scripts/research/build-dataset.ts first`);
  const d = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8')) as { devStart: number; devEnd: number; rows: DataRow[] };
  if (d.devStart !== DEV_START || d.devEnd !== DEV_END) throw new Error('dataset was built for a different window');
  for (const r of d.rows) {
    assertDev(r.h - 7 * DAY, 'dataset feature window');
    assertDev(r.h + HORIZON, 'dataset outcome window');
  }
  return d.rows;
}

/** Develop: decisions whose 24 h outcome ends by the split (24 h embargo before validate). */
export const isDevelop = (h: number): boolean => h >= DECISION_START && h + HORIZON <= SPLIT;
export const isValidate = (h: number): boolean => h >= SPLIT && h <= LAST_DECISION;

// ---------------------------------------------------------------- structural proxy: E[fees] − E[IL] for a centred ±w position

/** Relative IL f_w(ρ) = (V_pos(ρ·S0) − V_hold(ρ·S0)) / NAV of a fresh centred ±w position (≤ 0). */
export function relIL(w: number, ratio: number): number {
  const S0 = 0.05;
  const book = initialPosition(S0, 0, 2000, w);
  const hold = holdingsOf(book, S0);
  const S = S0 * ratio;
  return (navUsd(book, S) - (hold.x * S + hold.y)) / 2000;
}

// Gauss–Hermite (probabilists') nodes via a fine trapezoid on N(0,1) — simple and accurate enough here
const GH_Z: number[] = [];
const GH_W: number[] = [];
{
  const n = 161;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const z = -8 + (16 * i) / (n - 1);
    const w = Math.exp(-0.5 * z * z);
    GH_Z.push(z);
    GH_W.push(w);
    s += w;
  }
  for (let i = 0; i < n; i++) GH_W[i] = GH_W[i]! / s;
}
const ilCache = new Map<string, number>();
/** E[IL] in USD on a $2,000 ±w position when the 24 h log return is N(−σ²/2, σ²). */
export function expectedIL(w: number, sigma: number): number {
  const key = `${w}|${sigma.toFixed(5)}`;
  const c = ilCache.get(key);
  if (c !== undefined) return c;
  let e = 0;
  for (let i = 0; i < GH_Z.length; i++) e += GH_W[i]! * relIL(w, Math.exp(-0.5 * sigma * sigma + sigma * GH_Z[i]!));
  ilCache.set(key, e * 2000);
  return e * 2000;
}

const tirTables = new Map<number, { sig: number[]; tir: number[] }>();
/** Expected share of 24 h in range [ln(1−w), ln(1+w)] for a driftless Brownian log price with daily σ (deterministic MC, interpolated). */
export function expectedTIR(w: number, sigma: number): number {
  let t = tirTables.get(w);
  if (!t) {
    const sig: number[] = [];
    const tir: number[] = [];
    const lo = Math.log(1 - w);
    const hi = Math.log(1 + w);
    const steps = 96;
    const paths = 3000;
    for (let g = 0; g < 60; g++) {
      const s = 0.004 * Math.pow(1.08, g);
      const r = rng(1000 + g);
      let inside = 0;
      const sd = s / Math.sqrt(steps);
      for (let p = 0; p < paths; p++) {
        let x = 0;
        for (let k = 0; k < steps; k++) {
          // Box–Muller
          const u1 = Math.max(1e-12, r());
          const u2 = r();
          x += sd * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
          if (x >= lo && x < hi) inside++;
        }
      }
      sig.push(s);
      tir.push(inside / (paths * steps));
    }
    t = { sig, tir };
    tirTables.set(w, t);
  }
  const { sig, tir } = t;
  if (sigma <= sig[0]!) return tir[0]!;
  if (sigma >= sig[sig.length - 1]!) return tir[tir.length - 1]!;
  const j = upper(sig, sigma);
  const a = sig[j - 1]!;
  const b = sig[j]!;
  return tir[j - 1]! + ((sigma - a) / (b - a)) * (tir[j]! - tir[j - 1]!);
}

/** Structural expected 24 h excess of a centred ±w position: in-range fee rate × E[time in range] + E[IL]. */
export function proxyExcess(w: number, feeInRangePerDay: number, sigma: number): number {
  return feeInRangePerDay * expectedTIR(w, sigma) + expectedIL(w, sigma);
}
