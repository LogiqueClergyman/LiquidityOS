/**
 * research/16 — shared helpers. DEV data only: every query is floored at DEV_START (2026-09-05 00:00 UTC) and every
 * loaded row is asserted ≥ DEV_START. The DB is opened read-only (a live worker writes to it).
 */
import Database from 'better-sqlite3';
import { getPool, sFromCandleClose } from '../../../src/data/pools.ts';

export const DEV_START = 1788566400; // 2026-09-05T00:00:00Z — nothing earlier may be read
export const TUNE_START = 1789171200; // 2026-09-12
export const VALIDATE_START = 1793750400; // 2026-11-04
export const DEV_END = 1796421600; // 2026-12-04 21:20 (last complete data used)
export const STEP = 300;
export const HOUR = 3600;
export const DAY = 86400;

if (DEV_START !== Date.UTC(2026, 8, 5) / 1000) throw new Error('DEV_START mismatch');

export function assertDev(ts: number, what: string): void {
  if (!(ts >= DEV_START)) throw new Error(`DATA DISCIPLINE: ${what} ts ${ts} < DEV_START ${DEV_START}`);
}

export function openDb(): Database.Database {
  return new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
}

export interface Grid {
  t0: number; // start of first slot (slot i covers [t0 + i·300, t0 + (i+1)·300); close at its end)
  n: number;
  P: Float64Array; // close price at the END of slot i (NaN if no candle), in the pool's P units
  vol: Float64Array; // USD volume in slot i (0 if none)
}

/** 5-minute candle grid of a pool over [from, to) (slot starts), DEV-floored and asserted. */
export function loadGrid(db: Database.Database, pool: string, from: number, to: number): Grid {
  const f = Math.max(from, DEV_START);
  const rows = db
    .prepare("SELECT start_ts, close, volume_usd FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ? AND start_ts >= ? AND start_ts < ? ORDER BY start_ts")
    .all(pool, DEV_START, f, to) as Array<{ start_ts: number; close: number | null; volume_usd: number | null }>;
  const meta = getPool(pool);
  const t0 = Math.ceil(f / STEP) * STEP;
  const n = Math.floor((to - t0) / STEP);
  const P = new Float64Array(n).fill(NaN);
  const vol = new Float64Array(n);
  for (const r of rows) {
    assertDev(r.start_ts, `candle ${pool}`);
    const i = (r.start_ts - t0) / STEP;
    if (!Number.isInteger(i) || i < 0 || i >= n) continue;
    if (r.close !== null && r.close > 0) P[i] = sFromCandleClose(meta, r.close);
    if (r.volume_usd !== null && r.volume_usd > 0) vol[i] = r.volume_usd;
  }
  return { t0, n, P, vol };
}

/** Forward-fill NaN prices (last observation carried forward); leading NaNs take the first valid price. */
export function ffill(P: Float64Array): Float64Array {
  const out = Float64Array.from(P);
  let last = NaN;
  for (let i = 0; i < out.length; i++) {
    if (Number.isFinite(out[i] as number)) last = out[i] as number;
    else out[i] = last;
  }
  const k = out.findIndex((x) => Number.isFinite(x));
  for (let i = 0; i < k; i++) out[i] = out[k] as number;
  return out;
}

export function logRet(P: Float64Array, stride = 1): Float64Array {
  const n = Math.floor((P.length - 1) / stride);
  const r = new Float64Array(n);
  for (let i = 0; i < n; i++) r[i] = Math.log((P[(i + 1) * stride] as number) / (P[i * stride] as number));
  return r;
}

export interface SwapRow {
  ts: number;
  tick: number;
  liq: number;
  amount0: number;
  amount1: number;
}

export function loadSwaps(db: Database.Database, pool: string, from: number, to: number): SwapRow[] {
  const f = Math.max(from, DEV_START);
  const rows = db
    .prepare('SELECT ts, tick, liquidity, amount0, amount1 FROM swaps WHERE pool = ? AND ts >= ? AND ts >= ? AND ts < ? ORDER BY ts, log_index')
    .all(pool, DEV_START, f, to) as Array<{ ts: number; tick: number; liquidity: string; amount0: string; amount1: string }>;
  return rows.map((r) => {
    assertDev(r.ts, `swap ${pool}`);
    return { ts: r.ts, tick: r.tick, liq: Number(r.liquidity), amount0: Number(r.amount0), amount1: Number(r.amount1) };
  });
}

export interface IncRow {
  pool: string;
  program: string;
  epoch: number | null;
  start: number;
  end: number;
  token: string;
  rate: number;
  quality: string;
}

/** Incentive rows overlapping [from, to) and in force after DEV_START (end > DEV_START): only rates that applied to DEV time. */
export function loadIncentives(db: Database.Database, pool: string, from: number, to: number): IncRow[] {
  const rows = db
    .prepare('SELECT pool, program, epoch, start_ts, end_ts, token, rate_per_sec, quality FROM incentives WHERE pool = ? AND end_ts > ? AND start_ts < ? AND end_ts > ? ORDER BY start_ts')
    .all(pool, DEV_START, to, from) as Array<{ pool: string; program: string; epoch: number | null; start_ts: number; end_ts: number; token: string; rate_per_sec: number; quality: string }>;
  return rows.map((r) => ({ pool: r.pool, program: r.program, epoch: r.epoch, start: r.start_ts, end: r.end_ts, token: r.token, rate: r.rate_per_sec, quality: r.quality }));
}

// ─────────────── statistics ───────────────

export function mean(a: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] as number;
  return a.length ? s / a.length : NaN;
}
export function sd(a: ArrayLike<number>): number {
  const m = mean(a);
  let v = 0;
  for (let i = 0; i < a.length; i++) v += ((a[i] as number) - m) ** 2;
  return Math.sqrt(v / Math.max(1, a.length - 1));
}
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const h = (n - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(n - 1, lo + 1);
  return (sorted[lo] as number) + (h - lo) * ((sorted[hi] as number) - (sorted[lo] as number));
}
/** CVaR at level a: mean of the worst ⌈a·n⌉ outcomes (lower tail). */
export function cvar(x: ArrayLike<number>, a = 0.05): number {
  const s = Float64Array.from(x as ArrayLike<number>).sort();
  const k = Math.max(1, Math.ceil(a * s.length));
  let m = 0;
  for (let i = 0; i < k; i++) m += s[i] as number;
  return m / k;
}
export function fmt(x: number, d = 2): string {
  return Number.isFinite(x) ? x.toFixed(d) : 'n/a';
}
export function iso(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf, |err| < 1.5e-7). */
export function Phi(x: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** xoshiro128** seeded by splitmix32 (deterministic). */
export function rng(seed: number) {
  let s = seed >>> 0;
  const sm = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = sm(), b = sm(), c = sm(), d = sm();
  const next = () => {
    const r = Math.imul(((Math.imul(b, 5) << 7) | (Math.imul(b, 5) >>> 25)) >>> 0, 9) >>> 0;
    const t = (b << 9) >>> 0;
    c ^= a; d ^= b; b ^= c; a ^= d; c ^= t;
    d = ((d << 11) | (d >>> 21)) >>> 0;
    return r;
  };
  let spare: number | null = null;
  return {
    u: () => (next() + 0.5) / 4294967296,
    int: (n: number) => Math.floor(((next() + 0.5) / 4294967296) * n),
    normal: () => {
      if (spare !== null) {
        const v = spare;
        spare = null;
        return v;
      }
      let u = 0, v = 0, q = 0;
      do {
        u = 2 * ((next() + 0.5) / 4294967296) - 1;
        v = 2 * ((next() + 0.5) / 4294967296) - 1;
        q = u * u + v * v;
      } while (q >= 1 || q === 0);
      const f = Math.sqrt((-2 * Math.log(q)) / q);
      spare = v * f;
      return u * f;
    },
  };
}
export type Rng = ReturnType<typeof rng>;
