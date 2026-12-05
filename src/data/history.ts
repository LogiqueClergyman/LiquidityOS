/**
 * Historical market data for the mainnet pools of the registry (config/pools.mainnet.json, src/data/pools.ts),
 * fetched once and cached in SQLite. Every function is resumable (fetch_state keys per pool) and idempotent.
 * - 5-minute candles of any registered pool (SaucerSwap REST, ≤48h per request → 2-day chunks)
 * - every Swap event of a registered V2 pool (mirror node logs, 1-day windows) → `swaps` with the pool key
 * - V2 pool state (price, active liquidity, feeGrowthGlobal) on a time grid via historical eth_call
 * - V1 reserve / LP-supply / farm-staked snapshots on a time grid via historical eth_call → `v1_reserves`
 *
 * The pool-9 entry points keep their original signatures and behaviour: `fetchSwaps(db, from, to)`,
 * `fetchHourlyState(db, from, to)` and `loadSwaps(db, t0, t1)` all mean pool 9. Rate limiting is opt-in
 * (`setPoliteRps` in polite.ts); without it requests go through src/lib/http.ts exactly as before.
 */
import { AbiCoder } from 'ethers';
import { MAINNET, SWAP_TOPIC0 } from '../config/constants.ts';
import { PAIR_V1_ABI, POOL_V2_ABI } from '../abi/index.ts';
import { ContractReader } from '../lib/mirror.ts';
import { getState, setState, type DB } from '../store/db.ts';
import { blockAtCached, politeJson, politeMainnetMirror } from './polite.ts';
import { MASTERCHEF, getPool, longZeroEvm, type PoolMeta } from './pools.ts';
import type { Candle, SwapEvent } from '../types.ts';

const DAY = 86_400;
const coder = AbiCoder.defaultAbiCoder();

export const POOL9 = `v2:${MAINNET.saucer.v2.pool.restId}`; // "v2:9"
export const POOL160 = `v1:${MAINNET.saucer.v1.pair.restId}`; // "v1:160"
export const POOL2 = 'v2:2'; // SAUCE/HBAR 0.30% (0.0.3951117)
export const POOL156 = 'v1:156'; // SAUCE/HBAR V1 (0.0.1461945)

interface RawCandle {
  startTimestampSeconds: number;
  timestampSeconds: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: string;
  liquidityUsd: string;
}

/** REST candle endpoint of a registered pool. */
export function candleBaseUrl(p: PoolMeta): string {
  return `${MAINNET.saucerRest}${p.kind === 'V2' ? '/v2' : ''}/pools/conversionRates/${p.restId}`;
}

/**
 * Fetch 5-minute candles for [fromTs, toTs) in 2-day chunks and upsert them. Works for any registered pool key
 * ('v2:9', 'v1:160', 'v2:2', 'v1:156', …). Returns rows stored. Resumable: a chunk ending > 10 min ago is
 * final and marked `candles:<pool>:<chunkStart>` in fetch_state.
 */
export async function fetchCandles(db: DB, pool: string, fromTs: number, toTs: number, log: (m: string) => void = console.log): Promise<number> {
  const base = candleBaseUrl(getPool(pool));
  const insert = db.prepare(
    `INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd)
     VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool, interval, start_ts) DO UPDATE SET end_ts=excluded.end_ts, open=excluded.open, high=excluded.high,
       low=excluded.low, close=excluded.close, volume_usd=excluded.volume_usd, liquidity_usd=excluded.liquidity_usd`,
  );
  let stored = 0;
  for (let a = fromTs; a < toTs; a += 2 * DAY) {
    const b = Math.min(a + 2 * DAY, toTs);
    const doneKey = `candles:${pool}:${a}`;
    const complete = b <= Date.now() / 1000 - 600; // a chunk ending >10 min ago is final
    if (complete && getState(db, doneKey) === 'done') continue;
    const rows = await politeJson<RawCandle[]>(`${base}?from=${a}&to=${b}&interval=FIVEMIN`);
    db.transaction(() => {
      for (const r of rows) {
        insert.run(pool, r.startTimestampSeconds, r.timestampSeconds, r.open, r.high, r.low, r.close, Number(r.volumeUsd), Number(r.liquidityUsd));
      }
    })();
    stored += rows.length;
    if (complete) setState(db, doneKey, 'done');
    log(`candles ${pool} ${new Date(a * 1000).toISOString().slice(0, 10)} +${rows.length}`);
  }
  return stored;
}

interface RawLog {
  data: string;
  index: number;
  timestamp: string;
  transaction_hash: string;
  block_number: number;
  topics: string[];
}

/** Decode a Uniswap-v3 Swap log (amount0, amount1, sqrtPriceX96, liquidity, tick); orientation = pool token0/token1. */
export function decodeSwapLog(l: RawLog): SwapEvent {
  const [amount0, amount1, sqrtPriceX96, liquidity, tick] = coder.decode(['int256', 'int256', 'uint160', 'uint128', 'int24'], l.data);
  return {
    ts: Number(l.timestamp),
    block: l.block_number,
    amount0: (amount0 as bigint).toString(),
    amount1: (amount1 as bigint).toString(),
    sqrtPriceX96: (sqrtPriceX96 as bigint).toString(),
    liquidity: (liquidity as bigint).toString(),
    tick: Number(tick),
    txHash: l.transaction_hash,
    logIndex: l.index,
  };
}

/** Fetch all Swap logs of a registered V2 pool for one UTC day window [dayStart, dayStart+1d). */
async function fetchSwapDay(db: DB, pool: PoolMeta, dayStart: number): Promise<number> {
  const end = dayStart + DAY;
  const path = `/contracts/${pool.contractId}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=gte:${dayStart}.000000000&timestamp=lt:${end}.000000000&order=asc&limit=100`;
  const logs = await politeMainnetMirror().paginate<RawLog>(path, 'logs');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const l of logs) {
      if ((l.topics[0] ?? '').toLowerCase() !== SWAP_TOPIC0) continue;
      const s = decodeSwapLog(l);
      insert.run(pool.key, s.ts, s.block ?? null, s.txHash, s.logIndex, s.amount0, s.amount1, s.sqrtPriceX96, s.liquidity, s.tick);
    }
  })();
  return logs.length;
}

export interface FetchSwapsOptions {
  concurrency?: number;
  log?: (m: string) => void;
}

/**
 * Fetch swap logs of a registered V2 pool for whole UTC days in [fromTs, toTs), resumable per pool
 * (`swaps:<pool>:<day>`), with limited concurrency. Rows go to `swaps` with pool = the registry key.
 */
export async function fetchSwapsForPool(db: DB, poolKey: string, fromTs: number, toTs: number, opts: FetchSwapsOptions = {}): Promise<number> {
  const pool = getPool(poolKey);
  if (pool.kind !== 'V2') throw new Error(`fetchSwapsForPool: ${poolKey} is not a V2 pool (V1 history = candles + v1_reserves)`);
  const log = opts.log ?? console.log;
  const days: number[] = [];
  for (let d = Math.floor(fromTs / DAY) * DAY; d < toTs; d += DAY) days.push(d);
  let total = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      const day = days[i];
      if (day === undefined) return;
      const key = `swaps:${pool.key}:${day}`;
      const complete = day + DAY <= Date.now() / 1000 - 600;
      if (complete && getState(db, key) === 'done') continue;
      const n = await fetchSwapDay(db, pool, day);
      total += n;
      if (complete) setState(db, key, 'done');
      log(`swaps ${pool.key} ${new Date(day * 1000).toISOString().slice(0, 10)} +${n}`);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  return total;
}

/** Pool-9 swap logs (original entry point; unchanged behaviour). */
export async function fetchSwaps(db: DB, fromTs: number, toTs: number, concurrency = 4, log = console.log): Promise<number> {
  return fetchSwapsForPool(db, POOL9, fromTs, toTs, { concurrency, log });
}

export interface FetchStateOptions {
  /** Grid step in seconds (samples at multiples of stepSec). Default 3600 (hourly). */
  stepSec?: number;
  concurrency?: number;
  log?: (m: string) => void;
}

/**
 * V2 pool state (sqrtPrice, tick, active liquidity, feeGrowthGlobal0/1) at grid times via historical eth_call at
 * the block at or before each grid time → `pool_state_hourly` (ts = grid time; with stepSec > 3600 the table
 * holds a sparser grid). Resumable: grid times already stored are skipped. 5 requests per sample.
 */
export async function fetchPoolStateV2(db: DB, poolKey: string, fromTs: number, toTs: number, opts: FetchStateOptions = {}): Promise<number> {
  const p = getPool(poolKey);
  if (p.kind !== 'V2') throw new Error(`fetchPoolStateV2: ${poolKey} is not V2`);
  const step = opts.stepSec ?? 3600;
  const log = opts.log ?? console.log;
  const mirror = politeMainnetMirror();
  const pool = new ContractReader(mirror, p.evm, POOL_V2_ABI);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const have = new Set((db.prepare('SELECT ts FROM pool_state_hourly WHERE pool = ?').all(p.key) as Array<{ ts: number }>).map((r) => r.ts));
  const grid: number[] = [];
  for (let h = Math.ceil(fromTs / step) * step; h < toTs; h += step) if (!have.has(h)) grid.push(h);
  let n = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const h = grid[cursor++];
      if (h === undefined) return;
      const block = await blockAtCached(h);
      const [slot0, liq, fg0, fg1] = await Promise.all([
        pool.call('slot0', [], { block }),
        pool.call('liquidity', [], { block }),
        pool.call('feeGrowthGlobal0X128', [], { block }),
        pool.call('feeGrowthGlobal1X128', [], { block }),
      ]);
      insert.run(p.key, h, block, String(slot0[0]), Number(slot0[1]), String(liq[0]), String(fg0[0]), String(fg1[0]));
      n += 1;
      if (n % 100 === 0) log(`pool state ${p.key} ${n}/${grid.length}`);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  return n;
}

/** Hourly pool-9 state (original entry point; unchanged behaviour). */
export async function fetchHourlyState(db: DB, fromTs: number, toTs: number, log = console.log): Promise<number> {
  return fetchPoolStateV2(db, POOL9, fromTs, toTs, { stepSec: 3600, concurrency: 4, log });
}

const ERC20_FACADE_ABI = ['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)'] as const;

/**
 * V1 pair snapshots at grid times (default daily): reserves (getReserves), LP token total supply and the LP
 * balance held by the MasterChef (= staked in the pair's farm, when the pair has one), all read at the block at
 * or before the grid time (historical eth_call; HTS token facade for the LP token) → `v1_reserves`.
 * Exact pool liquidity: L_raw = √(reserve0·reserve1). Resumable (stored grid times are skipped).
 */
export async function fetchV1Snapshots(db: DB, poolKey: string, fromTs: number, toTs: number, opts: FetchStateOptions = {}): Promise<number> {
  const p = getPool(poolKey);
  if (p.kind !== 'V1' || !p.lpToken) throw new Error(`fetchV1Snapshots: ${poolKey} is not a V1 pair`);
  const step = opts.stepSec ?? DAY;
  const log = opts.log ?? console.log;
  const mirror = politeMainnetMirror();
  const pair = new ContractReader(mirror, p.evm, PAIR_V1_ABI);
  const lp = new ContractReader(mirror, longZeroEvm(p.lpToken), ERC20_FACADE_ABI);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO v1_reserves (pool, ts, block, reserve0, reserve1, lp_supply, farm_staked) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const have = new Set((db.prepare('SELECT ts FROM v1_reserves WHERE pool = ?').all(p.key) as Array<{ ts: number }>).map((r) => r.ts));
  const grid: number[] = [];
  for (let t = Math.ceil(fromTs / step) * step; t < toTs; t += step) if (!have.has(t)) grid.push(t);
  let n = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const t = grid[cursor++];
      if (t === undefined) return;
      const block = await blockAtCached(t);
      const [res, sup, staked] = await Promise.all([
        pair.call('getReserves', [], { block }),
        lp.call('totalSupply', [], { block }),
        p.farmPid === undefined ? Promise.resolve(undefined) : lp.call('balanceOf', [MASTERCHEF.evm], { block }),
      ]);
      insert.run(p.key, t, block, String(res[0]), String(res[1]), String(sup[0]), staked ? String(staked[0]) : null);
      n += 1;
      if (n % 30 === 0) log(`v1 snapshots ${p.key} ${n}/${grid.length}`);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 2 }, worker));
  log(`v1 snapshots ${p.key} +${n}`);
  return n;
}

export interface V1Snapshot {
  ts: number;
  block: number;
  reserve0: string;
  reserve1: string;
  lpSupply: string | null;
  farmStaked: string | null;
}

export function loadV1Snapshots(db: DB, poolKey: string, fromTs: number, toTs: number): V1Snapshot[] {
  const rows = db
    .prepare('SELECT ts, block, reserve0, reserve1, lp_supply, farm_staked FROM v1_reserves WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts')
    .all(poolKey, fromTs, toTs) as Array<{ ts: number; block: number; reserve0: string; reserve1: string; lp_supply: string | null; farm_staked: string | null }>;
  return rows.map((r) => ({ ts: r.ts, block: r.block, reserve0: r.reserve0, reserve1: r.reserve1, lpSupply: r.lp_supply, farmStaked: r.farm_staked }));
}

export function loadCandles(db: DB, pool: string, fromTs: number, toTs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd FROM candles
       WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ? AND start_ts < ? ORDER BY start_ts`,
    )
    .all(pool, fromTs, toTs) as Array<Record<string, number>>;
  return rows.map((r) => ({
    startTs: r.start_ts!,
    endTs: r.end_ts!,
    open: r.open!,
    high: r.high!,
    low: r.low!,
    close: r.close!,
    volumeUsd: r.volume_usd!,
    liquidityUsd: r.liquidity_usd!,
  }));
}

/** Swaps of any pool key stored in `swaps`, in [fromTs, toTs), ordered by (ts, log_index). */
export function loadSwapsForPool(db: DB, poolKey: string, fromTs: number, toTs: number): SwapEvent[] {
  const rows = db
    .prepare(
      `SELECT ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick FROM swaps
       WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts, log_index`,
    )
    .all(poolKey, fromTs, toTs) as Array<Record<string, string | number>>;
  return rows.map((r) => ({
    ts: Number(r.ts),
    block: Number(r.block),
    txHash: String(r.tx_hash),
    logIndex: Number(r.log_index),
    amount0: String(r.amount0),
    amount1: String(r.amount1),
    sqrtPriceX96: String(r.sqrt_price_x96),
    liquidity: String(r.liquidity),
    tick: Number(r.tick),
  }));
}

/** Pool-9 swaps (original entry point; unchanged behaviour). */
export function loadSwaps(db: DB, fromTs: number, toTs: number): SwapEvent[] {
  return loadSwapsForPool(db, POOL9, fromTs, toTs);
}
