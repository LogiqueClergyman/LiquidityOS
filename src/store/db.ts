import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config/env.ts';

export type DB = Database.Database;

/** Ordered, append-only migrations. Never edit a shipped migration; add a new one. */
const MIGRATIONS: string[] = [
  // 1: historical market data (mainnet signal pools)
  `
  CREATE TABLE IF NOT EXISTS candles (
    pool TEXT NOT NULL, interval TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume_usd REAL, liquidity_usd REAL,
    PRIMARY KEY (pool, interval, start_ts)
  );
  CREATE TABLE IF NOT EXISTS swaps (
    pool TEXT NOT NULL, ts REAL NOT NULL, block INTEGER, tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL,
    amount0 TEXT NOT NULL, amount1 TEXT NOT NULL, sqrt_price_x96 TEXT NOT NULL, liquidity TEXT NOT NULL, tick INTEGER NOT NULL,
    PRIMARY KEY (pool, tx_hash, log_index)
  );
  CREATE INDEX IF NOT EXISTS swaps_pool_ts ON swaps(pool, ts);
  CREATE TABLE IF NOT EXISTS pool_state_hourly (
    pool TEXT NOT NULL, ts INTEGER NOT NULL, block INTEGER NOT NULL,
    sqrt_price_x96 TEXT NOT NULL, tick INTEGER NOT NULL, liquidity TEXT NOT NULL,
    fee_growth0 TEXT NOT NULL, fee_growth1 TEXT NOT NULL,
    PRIMARY KEY (pool, ts)
  );
  CREATE TABLE IF NOT EXISTS fetch_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `,
  // 2: on-chain actions (intent persisted before submission; never blindly retried)
  `
  CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decision_id TEXT,
    kind TEXT NOT NULL,
    venue TEXT NOT NULL,
    params_json TEXT NOT NULL,
    tx_id TEXT,
    signed_bytes_hex TEXT,
    status TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    gas_used INTEGER,
    fee_tinybar INTEGER
  );
  CREATE INDEX IF NOT EXISTS actions_decision ON actions(decision_id);
  `,
  // 3: LLM calls (daily budget: reserve-then-settle; one row per call attempt, incl. denied ones)
  `
  CREATE TABLE IF NOT EXISTS llm_calls (
    id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    provider TEXT,
    model TEXT,
    reserved_usd REAL NOT NULL,
    actual_usd REAL,
    status TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    latency_ms INTEGER,
    prompt_hash TEXT,
    output_hash TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS llm_calls_day ON llm_calls(day);
  `,
  // 4: HCS decision receipts (one per cycle) and scheduled treasury → hot top-ups (owner co-sign)
  `
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    created_at INTEGER,
    cycle INTEGER,
    decision_id TEXT,
    topic_id TEXT,
    sequence INTEGER,
    tx_id TEXT,
    json TEXT NOT NULL,
    decision_hash TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS receipts_cycle ON receipts(cycle);
  CREATE INDEX IF NOT EXISTS receipts_decision_hash ON receipts(decision_hash);
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    created_at INTEGER,
    schedule_id TEXT,
    scheduled_tx_id TEXT,
    amount_hbar REAL,
    expires_at INTEGER,
    status TEXT,
    executed_at INTEGER,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS schedules_status ON schedules(status);
  `,
];

let instance: DB | undefined;

export function openDb(file = resolve(ROOT, 'data', 'liquidityos.db')): DB {
  if (instance) return instance;
  mkdirSync(resolve(file, '..'), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  instance = db;
  return db;
}

export function migrate(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  for (let i = version; i < MIGRATIONS.length; i += 1) {
    const sql = MIGRATIONS[i];
    if (sql === undefined) continue;
    db.transaction(() => {
      db.exec(sql);
      db.prepare('UPDATE schema_version SET version = ?').run(i + 1);
    })();
    version = i + 1;
  }
}

export function getState(db: DB, key: string): string | undefined {
  const r = db.prepare('SELECT value FROM fetch_state WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value;
}

export function setState(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO fetch_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(
    key,
    value,
    Date.now(),
  );
}
