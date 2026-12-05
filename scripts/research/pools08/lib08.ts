/**
 * Shared helpers for the pool-universe research scripts (research/08-saucerswap-pools.md). Read-only.
 * (Kept in its own folder: scripts/research/lib.ts belongs to another research track.)
 * - politeJson: fetchJson (retries) plus a global per-host limiter (≤ ~4–5 req/s per host).
 * - cache DB at data/cache/pools08/pools.db (scratch; never data/liquidityos.db).
 */
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbiCoder } from 'ethers';
import { fetchJson, type FetchJsonOptions } from '../../../src/lib/http.ts';
import { MAINNET, TESTNET, SWAP_TOPIC0 } from '../../../src/config/constants.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const CACHE_DIR = resolve(ROOT, 'data/cache/pools08');
export const SCAN_JSON = resolve(ROOT, 'data/cache/pool-scan.json');
mkdirSync(CACHE_DIR, { recursive: true });

export const DAY = 86_400;
/** Holdout boundary: economics use only data at or after this instant. */
export const HOLDOUT_END = Date.UTC(2026, 8, 5) / 1000; // 2026-09-05T00:00:00Z = 1788566400
export const NOW = Math.floor(Date.now() / 1000);

const lastCall = new Map<string, number>();
const MIN_INTERVAL_MS: Record<string, number> = {
  'api.saucerswap.finance': 250,
  'test-api.saucerswap.finance': 250,
  'mainnet-public.mirrornode.hedera.com': Number(process.env.MIRROR_MIN_MS ?? 200),
  'testnet.mirrornode.hedera.com': Number(process.env.MIRROR_MIN_MS ?? 200),
};
let chain: Promise<void> = Promise.resolve();
/** Serialize the limiter decision so concurrent callers respect the per-host interval. */
async function gate(url: string): Promise<void> {
  const host = new URL(url).host;
  const p = chain.then(async () => {
    const min = MIN_INTERVAL_MS[host] ?? 250;
    const now = Date.now();
    const at = Math.max(now, (lastCall.get(host) ?? 0) + min);
    lastCall.set(host, at);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  });
  chain = p.catch(() => undefined);
  await p;
}

export const counters = { requests: 0 };
export async function politeJson<T = unknown>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
  await gate(url);
  counters.requests += 1;
  return fetchJson<T>(url, { timeoutMs: 60_000, retries: 6, ...opts });
}

export const MIRROR = { mainnet: MAINNET.mirror, testnet: TESTNET.mirror } as const;
export const REST = { mainnet: MAINNET.saucerRest, testnet: TESTNET.saucerRest } as const;
export type Net = 'mainnet' | 'testnet';

export async function mirrorGet<T = any>(net: Net, path: string): Promise<T> {
  const url = path.startsWith('http') ? path : `${MIRROR[net]}${path.startsWith('/api') ? '' : '/api/v1'}${path}`;
  return politeJson<T>(url);
}

export async function ethCall(net: Net, to: string, data: string, block?: number): Promise<string> {
  const body: Record<string, unknown> = { to, data, estimate: false, block: block === undefined ? 'latest' : String(block) };
  const r = await politeJson<{ result: string }>(`${MIRROR[net]}/api/v1/contracts/call`, { method: 'POST', body });
  return r.result;
}

// ---------- cache DB ----------
export function openCache(): Database.Database {
  const db = new Database(resolve(CACHE_DIR, 'pools.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS candles (
      pool TEXT NOT NULL, interval TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume TEXT, volume_usd REAL, liquidity_usd REAL,
      PRIMARY KEY (pool, interval, start_ts));
    CREATE TABLE IF NOT EXISTS swaps (
      pool TEXT NOT NULL, ts REAL NOT NULL, block INTEGER, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
      amount0 TEXT NOT NULL, amount1 TEXT NOT NULL, sqrt_price_x96 TEXT NOT NULL, liquidity TEXT NOT NULL, tick INTEGER NOT NULL,
      PRIMARY KEY (pool, tx_hash, log_index));
    CREATE INDEX IF NOT EXISTS swaps_pool_ts ON swaps(pool, ts);
    CREATE TABLE IF NOT EXISTS done (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `);
  return db;
}

export function isDone(db: Database.Database, key: string): boolean {
  return !!db.prepare('SELECT 1 FROM done WHERE key = ?').get(key);
}
export function markDone(db: Database.Database, key: string): void {
  db.prepare('INSERT OR REPLACE INTO done (key, at) VALUES (?, ?)').run(key, NOW);
}

export interface RawCandle {
  startTimestampSeconds: number;
  timestampSeconds: number;
  open: number;
  high: number;
  low: number;
  close: number;
  avg?: number;
  volume?: string;
  volumeUsd: string;
  liquidity?: string;
  liquidityUsd: string;
}

/** Candle URL for pool key 'v2:ID' or 'v1:ID'. */
export function candleUrl(net: Net, pool: string, from: number, to: number, interval: string): string {
  const [kind, id] = pool.split(':');
  return `${REST[net]}${kind === 'v2' ? '/v2' : ''}/pools/conversionRates/${id}?from=${from}&to=${to}&interval=${interval}`;
}

/** Fetch candles for [from, to) into the cache (chunked by interval limits). */
export async function fetchCandlesCached(db: Database.Database, pool: string, from: number, to: number, interval: 'FIVEMIN' | 'HOUR' | 'DAY', net: Net = 'mainnet', log = (_: string) => {}): Promise<number> {
  const step = interval === 'FIVEMIN' ? 2 * DAY : interval === 'HOUR' ? 30 * DAY : 360 * DAY;
  const ins = db.prepare(`INSERT OR REPLACE INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume, volume_usd, liquidity_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const key = (net === 'mainnet' ? '' : 'testnet:') + pool;
  let n = 0;
  for (let a = from; a < to; a += step) {
    const b = Math.min(a + step, to);
    const doneKey = `candles:${key}:${interval}:${a}:${b}`;
    const final = b <= NOW - 900;
    if (final && isDone(db, doneKey)) continue;
    const rows = await politeJson<RawCandle[]>(candleUrl(net, pool, a, b, interval));
    db.transaction(() => {
      for (const r of rows) ins.run(key, interval, r.startTimestampSeconds, r.timestampSeconds, r.open, r.high, r.low, r.close, r.volume ?? null, Number(r.volumeUsd), Number(r.liquidityUsd));
    })();
    n += rows.length;
    if (final) markDone(db, doneKey);
    log(`candles ${key} ${interval} ${new Date(a * 1000).toISOString().slice(0, 10)} +${rows.length}`);
  }
  return n;
}

export interface CandleRow {
  start_ts: number;
  end_ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: string | null;
  volume_usd: number;
  liquidity_usd: number;
}
export function loadCandles(db: Database.Database, pool: string, interval: string, from: number, to: number): CandleRow[] {
  return db
    .prepare('SELECT * FROM candles WHERE pool = ? AND interval = ? AND start_ts >= ? AND start_ts < ? ORDER BY start_ts')
    .all(pool, interval, from, to) as CandleRow[];
}

// ---------- swap logs ----------
const coder = AbiCoder.defaultAbiCoder();
interface RawLog {
  data: string;
  index: number;
  timestamp: string;
  transaction_hash: string;
  block_number: number;
  topics: string[];
}

/** Fetch V2 Swap logs of one pool contract for [from, to) in 1-day windows, resumable. */
export async function fetchSwapsCached(db: Database.Database, poolKey: string, contractId: string, from: number, to: number, log = (_: string) => {}): Promise<{ swaps: number; pages: number }> {
  const ins = db.prepare(`INSERT OR IGNORE INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let swaps = 0;
  let pages = 0;
  for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) {
    const e = d + DAY;
    const doneKey = `swaps:${poolKey}:${d}`;
    const final = e <= NOW - 900;
    if (final && isDone(db, doneKey)) continue;
    let next: string | null = `/contracts/${contractId}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=gte:${d}.000000000&timestamp=lt:${e}.000000000&order=asc&limit=100`;
    const batch: RawLog[] = [];
    while (next) {
      const page: { logs: RawLog[]; links?: { next?: string | null } } = await mirrorGet('mainnet', next);
      pages += 1;
      batch.push(...page.logs);
      next = page.links?.next ?? null;
    }
    db.transaction(() => {
      for (const l of batch) {
        if ((l.topics[0] ?? '').toLowerCase() !== SWAP_TOPIC0) continue;
        const [a0, a1, sp, liq, tick] = coder.decode(['int256', 'int256', 'uint160', 'uint128', 'int24'], l.data);
        ins.run(poolKey, Number(l.timestamp), l.block_number, l.transaction_hash, l.index, String(a0), String(a1), String(sp), String(liq), Number(tick));
        swaps += 1;
      }
    })();
    if (final) markDone(db, doneKey);
    log(`swaps ${poolKey} ${new Date(d * 1000).toISOString().slice(0, 10)} +${batch.length} (pages so far ${pages})`);
  }
  return { swaps, pages };
}

export interface SwapRow {
  ts: number;
  amount0: string;
  amount1: string;
  sqrt_price_x96: string;
  liquidity: string;
  tick: number;
}

export function loadJson<T>(name: string, fallback: T): T {
  const p = resolve(CACHE_DIR, name);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : fallback;
}
export function saveJson(name: string, v: unknown): void {
  writeFileSync(resolve(CACHE_DIR, name), JSON.stringify(v, null, 2));
}

export const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}
export function mean(a: number[]): number {
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
}
