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
  // 5: agent runs, decision cycles, paper-book ledger and decision grades (live and replay share these)
  `
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,              -- 'live' | 'replay-tune' | 'replay-test' | 'replay-baseline'
    label TEXT,
    created_at INTEGER NOT NULL,
    window_start INTEGER,
    window_end INTEGER,
    params_json TEXT NOT NULL,       -- engine params, policy config, provider/model, book start
    status TEXT NOT NULL,            -- 'running' | 'done' | 'failed'
    report_json TEXT                 -- aggregate metrics when done
  );
  CREATE TABLE IF NOT EXISTS cycles (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts INTEGER NOT NULL,             -- decision time (unix s)
    s REAL NOT NULL,                 -- mainnet USD/HBAR at decision time
    oracle_s REAL,
    snapshot_hash TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,     -- market summary + book state used for the decision
    evaluation_json TEXT NOT NULL,   -- engine Evaluation (candidates, scores, sigma, buffer)
    decision_json TEXT,              -- DecisionRecord (LLM/stub output, validation, hashes, usage)
    policy_json TEXT,                -- policy gate results
    triggered INTEGER NOT NULL,      -- 1 if the decision step ran this cycle
    chosen TEXT NOT NULL,            -- candidate id applied (HOLD id when nothing changed)
    action TEXT NOT NULL,            -- 'HOLD' | 'EXECUTE'
    nav_usd REAL NOT NULL,           -- book NAV after the decision
    hold_nav_usd REAL NOT NULL,      -- benchmark: hold initial tokens
    unmanaged_nav_usd REAL NOT NULL, -- benchmark: initial position untouched
    rail_json TEXT,                  -- testnet execution summary (tx ids) when mirrored
    receipt_seq INTEGER,
    UNIQUE (run_id, seq)
  );
  CREATE INDEX IF NOT EXISTS cycles_run_ts ON cycles(run_id, ts);
  CREATE TABLE IF NOT EXISTS book_marks (
    run_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    s REAL NOT NULL,
    nav_usd REAL NOT NULL,
    hold_nav_usd REAL NOT NULL,
    unmanaged_nav_usd REAL NOT NULL,
    fees_usd REAL NOT NULL,
    costs_usd REAL NOT NULL,
    in_range INTEGER,
    state_json TEXT NOT NULL,
    PRIMARY KEY (run_id, ts)
  );
  CREATE TABLE IF NOT EXISTS grades (
    cycle_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    graded_at INTEGER NOT NULL,
    horizon_end INTEGER NOT NULL,
    chosen TEXT NOT NULL,
    chosen_realized_usd REAL NOT NULL,     -- realized relative PnL of the chosen candidate
    hold_realized_usd REAL NOT NULL,
    unmanaged_realized_usd REAL,
    best_hindsight_id TEXT NOT NULL,
    best_hindsight_usd REAL NOT NULL,
    regret_usd REAL NOT NULL,              -- best_hindsight − chosen (≥ 0)
    forecast_percentile REAL,              -- where the realized outcome fell in the forecast (0..1)
    exited_range INTEGER,                  -- realized: did price leave the chosen range
    forecast_p_exit REAL,
    json TEXT NOT NULL                     -- per-candidate realized values
  );
  CREATE INDEX IF NOT EXISTS grades_run ON grades(run_id);
  `,
  // 6: multi-pool history — liquidity incentives (LARI epochs, V1 farm emissions), V1 reserve/LP snapshots,
  //    raw incentive API snapshots (audit trail). Additive only; see src/data/incentives.ts and pools.ts.
  `
  CREATE TABLE IF NOT EXISTS incentives (
    pool TEXT NOT NULL,              -- registry key, e.g. 'v2:2', 'v1:156'
    program TEXT NOT NULL,           -- 'lari' | 'v1farm'
    epoch INTEGER,                   -- LARI epoch number; NULL for farms
    start_ts INTEGER NOT NULL,       -- [start_ts, end_ts) in unix s
    end_ts INTEGER NOT NULL,
    token TEXT NOT NULL,             -- HTS token id ('0.0.731861') or 'HBAR' (native)
    amount_raw TEXT NOT NULL,        -- whole-pool amount over the interval, raw units (integer string)
    decimals INTEGER NOT NULL,
    rate_per_sec REAL NOT NULL,      -- whole-pool rate, token units per second
    source TEXT NOT NULL,
    quality TEXT NOT NULL CHECK (quality IN ('exact', 'reconstructed', 'assumed')),
    notes TEXT,
    PRIMARY KEY (pool, program, start_ts, token)
  );
  CREATE INDEX IF NOT EXISTS incentives_pool_end ON incentives(pool, end_ts);
  CREATE TABLE IF NOT EXISTS v1_reserves (
    pool TEXT NOT NULL, ts INTEGER NOT NULL, block INTEGER NOT NULL,
    reserve0 TEXT NOT NULL, reserve1 TEXT NOT NULL,
    lp_supply TEXT,                  -- HTS LP token total supply at the block
    farm_staked TEXT,                -- LP held by the MasterChef (= staked in the pair's farm)
    PRIMARY KEY (pool, ts)
  );
  CREATE TABLE IF NOT EXISTS incentive_snapshots (
    source TEXT NOT NULL, hash TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, json TEXT NOT NULL,
    PRIMARY KEY (source, hash)
  );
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
