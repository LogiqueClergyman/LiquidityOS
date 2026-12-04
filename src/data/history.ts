/**
 * Historical market data for the mainnet signal pools, fetched once and cached in SQLite.
 * - 5-minute candles (SaucerSwap REST, ≤48h per request → 2-day chunks)
 * - every Swap event of V2 pool 9 (mirror node logs, 1-day windows, resumable)
 * - hourly pool state incl. feeGrowthGlobal (mirror historical eth_call)
 */
import { AbiCoder } from 'ethers';
import { MAINNET, SWAP_TOPIC0 } from '../config/constants.ts';
import { fetchJson } from '../lib/http.ts';
import { POOL_V2_ABI } from '../abi/index.ts';
import { ContractReader } from '../lib/mirror.ts';
import { getState, setState, type DB } from '../store/db.ts';
import { mirrorFor } from './readers.ts';
import type { Candle, SwapEvent } from '../types.ts';

const DAY = 86_400;
const coder = AbiCoder.defaultAbiCoder();

export const POOL9 = `v2:${MAINNET.saucer.v2.pool.restId}`; // "v2:9"
export const POOL160 = `v1:${MAINNET.saucer.v1.pair.restId}`; // "v1:160"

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

/** Fetch 5-minute candles for [fromTs, toTs) in 2-day chunks and upsert them. Returns rows stored. */
export async function fetchCandles(db: DB, pool: 'v2:9' | 'v1:160', fromTs: number, toTs: number, log = console.log): Promise<number> {
  const [kind, id] = pool.split(':');
  const base = `${MAINNET.saucerRest}${kind === 'v2' ? '/v2' : ''}/pools/conversionRates/${id}`;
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
    const rows = await fetchJson<RawCandle[]>(`${base}?from=${a}&to=${b}&interval=FIVEMIN`);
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

/** Fetch all Swap logs of mainnet V2 pool 9 for one UTC day window [dayStart, dayStart+1d). */
async function fetchSwapDay(db: DB, dayStart: number): Promise<number> {
  const mirror = mirrorFor('mainnet');
  const contract = MAINNET.saucer.v2.pool.id;
  const end = dayStart + DAY;
  const path = `/contracts/${contract}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=gte:${dayStart}.000000000&timestamp=lt:${end}.000000000&order=asc&limit=100`;
  const logs = await mirror.paginate<RawLog>(path, 'logs');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const l of logs) {
      if ((l.topics[0] ?? '').toLowerCase() !== SWAP_TOPIC0) continue;
      const s = decodeSwapLog(l);
      insert.run(POOL9, s.ts, s.block ?? null, s.txHash, s.logIndex, s.amount0, s.amount1, s.sqrtPriceX96, s.liquidity, s.tick);
    }
  })();
  return logs.length;
}

/** Fetch swap logs for whole UTC days in [fromTs, toTs), resumable, with limited concurrency. */
export async function fetchSwaps(db: DB, fromTs: number, toTs: number, concurrency = 4, log = console.log): Promise<number> {
  const days: number[] = [];
  for (let d = Math.floor(fromTs / DAY) * DAY; d < toTs; d += DAY) days.push(d);
  let total = 0;
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      const day = days[i];
      if (day === undefined) return;
      const key = `swaps:${POOL9}:${day}`;
      const complete = day + DAY <= Date.now() / 1000 - 600;
      if (complete && getState(db, key) === 'done') continue;
      const n = await fetchSwapDay(db, day);
      total += n;
      if (complete) setState(db, key, 'done');
      log(`swaps ${POOL9} ${new Date(day * 1000).toISOString().slice(0, 10)} +${n}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return total;
}

/** Hourly pool-9 state (price, active liquidity, feeGrowthGlobal) via historical eth_call. */
export async function fetchHourlyState(db: DB, fromTs: number, toTs: number, log = console.log): Promise<number> {
  const mirror = mirrorFor('mainnet');
  const pool = new ContractReader(mirror, MAINNET.saucer.v2.pool.evm, POOL_V2_ABI);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO pool_state_hourly (pool, ts, block, sqrt_price_x96, tick, liquidity, fee_growth0, fee_growth1)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const have = new Set(
    (db.prepare('SELECT ts FROM pool_state_hourly WHERE pool = ?').all(POOL9) as Array<{ ts: number }>).map((r) => r.ts),
  );
  let n = 0;
  const hours: number[] = [];
  for (let h = Math.ceil(fromTs / 3600) * 3600; h < toTs; h += 3600) if (!have.has(h)) hours.push(h);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const h = hours[cursor++];
      if (h === undefined) return;
      const block = await mirror.blockAt(h);
      const [slot0, liq, fg0, fg1] = await Promise.all([
        pool.call('slot0', [], { block }),
        pool.call('liquidity', [], { block }),
        pool.call('feeGrowthGlobal0X128', [], { block }),
        pool.call('feeGrowthGlobal1X128', [], { block }),
      ]);
      insert.run(POOL9, h, block, String(slot0[0]), Number(slot0[1]), String(liq[0]), String(fg0[0]), String(fg1[0]));
      n += 1;
      if (n % 100 === 0) log(`hourly state ${POOL9} ${n}/${hours.length}`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return n;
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

export function loadSwaps(db: DB, fromTs: number, toTs: number): SwapEvent[] {
  const rows = db
    .prepare(
      `SELECT ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick FROM swaps
       WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts, log_index`,
    )
    .all(POOL9, fromTs, toTs) as Array<Record<string, string | number>>;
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
