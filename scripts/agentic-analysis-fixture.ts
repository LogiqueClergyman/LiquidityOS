/**
 * Dump a compact real PolicyHistory (agent-mode analysis test fixture) at a decision time from the READ-ONLY DB:
 * 30 days of aligned 5-minute rows (S and R log returns, the four pools' USD volumes), hourly returns and the V2
 * liquidity histograms (trailing 7 days of swaps: post-swap active L_raw, time weights and swap-notional weights).
 *   npx tsx scripts/agentic-analysis-fixture.ts [isoTime=2026-10-15T00:00:00Z] [out=tests/agentic/fixtures/analysis-history-20261015.json]
 * DATA DISCIPLINE: nothing before 2026-09-12 (DEV TUNE start) is read; every loaded row is asserted.
 * Encoding: returns as integers in 1e-9 units, volumes in cents, L bins with 6 significant digits (see the test helper
 * tests/agentic/analysis-fixture.ts, which rebuilds the PolicyHistory).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { getPool, sFromCandleClose } from '../src/data/pools.ts';
import { priceFromSqrtX96, swapInputQuote } from '../src/earn/liquidity.ts';

const FLOOR = 1789171200; // 2026-09-12T00:00:00Z
const STEP = 300;
const DAY = 86_400;
const iso = process.argv[2] ?? '2026-10-15T00:00:00Z';
const t = Math.floor(Date.parse(iso) / 1000);
if (!Number.isFinite(t) || t % STEP !== 0) throw new Error(`bad time ${iso}`);
const out = process.argv[3] ?? `tests/agentic/fixtures/analysis-history-${iso.slice(0, 10).replaceAll('-', '')}.json`;
const from = Math.max(FLOOR, t - 30 * DAY);
if (from < FLOOR) throw new Error('DATA DISCIPLINE');

const db = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
const assertTs = (ts: number, what: string): void => {
  if (!(ts >= FLOOR) || !(ts < t)) throw new Error(`DATA DISCIPLINE: ${what} ts ${ts} outside [${FLOOR}, ${t})`);
};

/** Slots [from, t): close at the slot end (forward-filled), USD volume. */
function grid(pool: string): { P: Float64Array; vol: Float64Array } {
  const meta = getPool(pool);
  const n = (t - from) / STEP;
  const P = new Float64Array(n).fill(NaN);
  const vol = new Float64Array(n);
  const rows = db
    .prepare("SELECT start_ts, close, volume_usd FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ? AND start_ts >= ? AND start_ts < ? ORDER BY start_ts")
    .all(pool, FLOOR, from, t) as Array<{ start_ts: number; close: number | null; volume_usd: number | null }>;
  for (const r of rows) {
    assertTs(r.start_ts, `candle ${pool}`);
    const i = (r.start_ts - from) / STEP;
    if (!Number.isInteger(i)) continue;
    if (r.close !== null && r.close > 0) P[i] = sFromCandleClose(meta, r.close);
    if (r.volume_usd !== null && r.volume_usd > 0) vol[i] = r.volume_usd;
  }
  let last = NaN;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(P[i] as number)) last = P[i] as number;
    else P[i] = last;
  }
  const k = P.findIndex((x) => Number.isFinite(x));
  for (let i = 0; i < k; i++) P[i] = P[k] as number;
  return { P, vol };
}

const g9 = grid('v2:9');
const g2 = grid('v2:2');
const g160 = grid('v1:160');
const g156 = grid('v1:156');
const n = g9.P.length;
const enc = (x: number): number => Math.round(x * 1e9);
const sRet: number[] = [];
const rRet: number[] = [];
const vol: Record<string, number[]> = { 'v2:9': [], 'v1:160': [], 'v2:2': [], 'v1:156': [] };
for (let i = 1; i < n; i++) {
  sRet.push(enc(Math.log((g9.P[i] as number) / (g9.P[i - 1] as number))));
  rRet.push(enc(Math.log((g2.P[i] as number) / (g2.P[i - 1] as number))));
  vol['v2:9']!.push(Math.round((g9.vol[i] as number) * 100));
  vol['v1:160']!.push(Math.round((g160.vol[i] as number) * 100));
  vol['v2:2']!.push(Math.round((g2.vol[i] as number) * 100));
  vol['v1:156']!.push(Math.round((g156.vol[i] as number) * 100));
}

/** Liquidity histogram of a V2 pool over the trailing 7 days of swaps (≤ 64 log-spaced bins of post-swap active L). */
function histogram(pool: 'v2:9' | 'v2:2'): { lraw: number[]; timeWeights: number[]; notionalWeights: number[]; swaps: number } {
  const meta = getPool(pool);
  const a = Math.max(FLOOR, t - 7 * DAY);
  const rows = db
    .prepare('SELECT ts, sqrt_price_x96, liquidity, amount0, amount1 FROM swaps WHERE pool = ? AND ts >= ? AND ts >= ? AND ts < ? ORDER BY ts, log_index')
    .all(pool, FLOOR, a, t) as Array<{ ts: number; sqrt_price_x96: string; liquidity: string; amount0: string; amount1: string }>;
  const L: number[] = [];
  const dt: number[] = [];
  const notional: number[] = [];
  const S = g9.P[n - 1] as number;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    assertTs(r.ts, `swap ${pool}`);
    const end = i + 1 < rows.length ? rows[i + 1]!.ts : t;
    const liq = Number(r.liquidity);
    if (!(liq > 0)) continue;
    const quote = swapInputQuote(meta, { amount0: r.amount0, amount1: r.amount1, sqrtPriceX96: r.sqrt_price_x96 });
    void priceFromSqrtX96;
    L.push(liq);
    dt.push(Math.max(0, end - r.ts));
    notional.push(quote * (meta.quoteIndex === 0 ? 1 : S)); // USD (quote HBAR valued at the latest S; weights are relative)
  }
  const lo = Math.log(Math.min(...L));
  const hi = Math.log(Math.max(...L));
  const B = 64;
  const width = (hi - lo) / B || 1;
  const tw = new Array<number>(B).fill(0);
  const nw = new Array<number>(B).fill(0);
  const cnt = new Array<number>(B).fill(0);
  const sumLogL = new Array<number>(B).fill(0);
  for (let i = 0; i < L.length; i++) {
    const b = Math.min(B - 1, Math.floor((Math.log(L[i]!) - lo) / width));
    tw[b]! += dt[i]!;
    nw[b]! += notional[i]!;
    cnt[b]! += 1;
    sumLogL[b]! += Math.log(L[i]!);
  }
  const out = { lraw: [] as number[], timeWeights: [] as number[], notionalWeights: [] as number[], swaps: L.length };
  for (let b = 0; b < B; b++) {
    if (cnt[b] === 0) continue;
    out.lraw.push(Number(Math.exp(sumLogL[b]! / cnt[b]!).toPrecision(6)));
    out.timeWeights.push(Math.round(tw[b]!));
    out.notionalWeights.push(Number(nw[b]!.toPrecision(6)));
  }
  return out;
}

const h9 = histogram('v2:9');
const h2 = histogram('v2:2');
// |daily R move| ≥ 10% anywhere in the history (rolling 288-row windows)
let containsJump = false;
{
  let s = 0;
  for (let i = 0; i < rRet.length; i++) {
    s += (rRet[i] as number) / 1e9;
    if (i >= 288) s -= (rRet[i - 288] as number) / 1e9;
    if (i >= 287 && Math.abs(Math.exp(s) - 1) >= 0.1) containsJump = true;
  }
}
mkdirSync(dirname(out), { recursive: true });
const doc = {
  iso,
  t,
  floorTs: FLOOR,
  encoding: { ret: 1e-9, vol: 0.01 },
  endTs: Math.floor(t / STEP) * STEP,
  sRet,
  rRet,
  vol,
  liquidity: { 'v2:9': { lraw: h9.lraw, timeWeights: h9.timeWeights, notionalWeights: h9.notionalWeights }, 'v2:2': { lraw: h2.lraw, timeWeights: h2.timeWeights, notionalWeights: h2.notionalWeights } },
  containsJump,
};
const json = JSON.stringify(doc);
writeFileSync(out, `${json}\n`);
console.log(JSON.stringify({ out, bytes: json.length, rows: sRet.length, from: new Date(from * 1000).toISOString(), swaps9: h9.swaps, swaps2: h2.swaps, bins9: h9.lraw.length, bins2: h2.lraw.length, containsJump }));
db.close();
