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
  // 7: AGENT MODE sessions + memory (research 15 §9.1, src/agentic/memory). Additive only (new tables).
  //    memory_events is the append-only, hash-chained source of truth (hash = sha256(prev_hash ‖ jcs(event)));
  //    mem_episodes / mem_notes / mem_rules are caches rebuilt from it (MemoryStore.rebuild reproduces them exactly).
  `
  CREATE TABLE IF NOT EXISTS llm_sessions (
    id TEXT PRIMARY KEY,                 -- '<run_id>:S<n>'
    run_id TEXT NOT NULL, n INTEGER NOT NULL, cycle_id TEXT NOT NULL,
    ts INTEGER NOT NULL,                 -- loop/decision time (unix s)
    model TEXT NOT NULL,
    prompt_version TEXT NOT NULL,        -- sha256(system prompt + tool defs + schema)
    memory_mode TEXT NOT NULL CHECK (memory_mode IN ('off','read','full')),
    mem_head_seq INTEGER NOT NULL, mem_head_hash TEXT NOT NULL,
    digest_hash TEXT NOT NULL, briefing_hash TEXT NOT NULL, transcript_hash TEXT NOT NULL,
    mem_write_hash TEXT,                 -- NULL when the session appended no memory events
    steps INTEGER NOT NULL, mem_calls INTEGER NOT NULL,
    status TEXT NOT NULL,                -- SessionEnd ('ACCEPTED' | 'HOLD' | 'HOLD_REJECTED' | ...)
    usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
    UNIQUE (run_id, n)
  );
  CREATE TABLE IF NOT EXISTS session_steps (
    session_id TEXT NOT NULL, idx INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('briefing','model','tool_result','terminal','validation')),
    tool TEXT, tool_use_id TEXT,
    args_json TEXT,                      -- canonical tool input
    content_json TEXT NOT NULL,          -- canonical block(s) exactly as sent/received
    content_hash TEXT NOT NULL,
    deterministic INTEGER NOT NULL,      -- 1 => verify must reproduce content_json from args
    PRIMARY KEY (session_id, idx)
  );
  CREATE TABLE IF NOT EXISTS memory_events (
    run_id TEXT NOT NULL, seq INTEGER NOT NULL,   -- seq 1.. per run
    ts INTEGER NOT NULL,                 -- when the fact became true: decision ts | horizon end (OUTCOME) | owner/agent time
    kind TEXT NOT NULL CHECK (kind IN ('EPISODE','OUTCOME','NOTE','NOTE_RETIRE','HYPOTHESIS','HYPOTHESIS_CLOSE',
                                       'PLAN','RULE','RULE_STATE','RULE_FIRE','OWNER','SEED','CLEAR')),
    actor TEXT NOT NULL CHECK (actor IN ('system','agent','rule','owner')),
    session_id TEXT, ref TEXT NOT NULL,  -- D117 | N12 | H9 | R3 | P | O2 | C1 | S1
    payload_json TEXT NOT NULL,          -- canonical JSON (jcs)
    prev_hash TEXT NOT NULL, hash TEXT NOT NULL,  -- genesis prev_hash = 64 x '0'
    PRIMARY KEY (run_id, seq)
  );
  CREATE INDEX IF NOT EXISTS memory_events_ref ON memory_events(run_id, ref);
  CREATE INDEX IF NOT EXISTS memory_events_kind_ts ON memory_events(run_id, kind, ts);
  CREATE TABLE IF NOT EXISTS mem_episodes (
    run_id TEXT NOT NULL, id TEXT NOT NULL,       -- D<n>
    seq INTEGER NOT NULL, ts INTEGER NOT NULL,    -- EPISODE event seq / decision time
    kind TEXT NOT NULL,                  -- SESSION | RULE | AUTO
    cycle_id TEXT NOT NULL, session_id TEXT, session_n INTEGER, rule_id TEXT,
    trigger_json TEXT NOT NULL, fp_json TEXT NOT NULL,  -- trigger list / situation fingerprint (buckets)
    engine_choice TEXT NOT NULL,         -- engine policy id at the decision (real keys)
    action TEXT NOT NULL,                -- HOLD | PROPOSE | RECENTRE | EXIT
    chosen TEXT NOT NULL,                -- chosen policy/target id (real keys)
    family TEXT NOT NULL,                -- HOLD | RESERVE | V2 | V1 | MIX
    accepted INTEGER NOT NULL,           -- 1 = executed as chosen
    end_code TEXT,                       -- SessionEnd
    confidence TEXT,
    fcst1_mean REAL, fcst1_p05 REAL, fcst1_p95 REAL,   -- forecast day-1 excess vs HOLD (USD): mean / 5% / 95%
    fcst7_mean REAL, fcst7_p05 REAL, fcst7_p95 REAL,   -- forecast day-7 excess vs HOLD (USD)
    fcst_pexit REAL,                     -- forecast probability of leaving the range within 7 d
    fcst_inc7 REAL, fcst_fee7 REAL,      -- forecast 7-d incentive / fee income of the chosen target (USD)
    engine7_mean REAL,                   -- forecast day-7 excess of the engine's own choice (USD)
    justification TEXT,                  -- agent text (unverified; never shown as fact)
    h1_end INTEGER NOT NULL, h7_end INTEGER NOT NULL,  -- horizon ends (decision ts + 1 d / + 7 d)
    matured1 INTEGER NOT NULL DEFAULT 0, matured7 INTEGER NOT NULL DEFAULT 0,
    real1 REAL, regret1 REAL, pct1 REAL, -- day 1: realized excess vs HOLD (USD), regret vs best in hindsight (>= 0), forecast percentile (0..1)
    real7 REAL, regret7 REAL, pct7 REAL, -- day 7: same
    dev_vs_engine7 REAL,                 -- day 7: realized(chosen) - realized(engine choice), USD
    best7 TEXT,                          -- day 7: best-in-hindsight id
    exited7 INTEGER,                     -- day 7: price left the chosen range (1/0/NULL)
    inc_ratio7 REAL, fee_ratio7 REAL,    -- day 7: realized / forecast incentive and fee income
    PRIMARY KEY (run_id, id)
  );
  CREATE INDEX IF NOT EXISTS mem_episodes_ts ON mem_episodes(run_id, ts);
  CREATE TABLE IF NOT EXISTS mem_notes (
    run_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,  -- N<n> (notes) | H<n> (hypotheses)
    kind TEXT NOT NULL,                  -- LESSON | OBSERVATION | PROCEDURAL_PROPOSAL | OWNER | HYPOTHESIS
    tier TEXT NOT NULL,                  -- agent | owner | seed
    text TEXT NOT NULL, tags_json TEXT NOT NULL,
    claim_json TEXT, evidence_json TEXT NOT NULL, confidence TEXT,
    created_session INTEGER NOT NULL, created_ts INTEGER NOT NULL, expires_session INTEGER,
    supersedes TEXT, owner_state TEXT NOT NULL DEFAULT 'active',   -- active | pinned | retired
    event_seq INTEGER NOT NULL,
    PRIMARY KEY (run_id, id, version)
  );
  CREATE TABLE IF NOT EXISTS mem_rules (
    run_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,  -- R<n>
    status TEXT NOT NULL,                -- ACTIVE | SUSPENDED | EXPIRED | RETIRED (stored transitions; expiry/auto-suspend also computed at read time)
    spec_json TEXT NOT NULL, created_session INTEGER NOT NULL, created_ts INTEGER NOT NULL, expires_ts INTEGER NOT NULL,
    fires_total INTEGER NOT NULL DEFAULT 0, last_fire_ts INTEGER, net_vs_hold_usd REAL, suspended_reason TEXT,
    event_seq INTEGER NOT NULL,
    PRIMARY KEY (run_id, id, version)
  );
  `,
];

let instance: DB | undefined;

export function openDb(file = resolve(ROOT, 'data', 'liquidityos.db')): DB {
  if (instance) return instance;
  mkdirSync(resolve(file, '..'), { recursive: true });
  const db = withStatementCache(new Database(file));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  instance = db;
  return db;
}

const STMT_CACHE = Symbol.for('liquidityos.stmtCache');

/** Default bound of the prepared-statement cache (distinct SQL texts; the codebase uses ~60). */
export const STMT_CACHE_MAX = 512;

/**
 * Prepared-statement cache (2026-12-06 replay memory incident). better-sqlite3 13 keeps the native memory of every
 * prepared statement until the database is closed, even after the JS object is garbage-collected: an agent replay
 * prepares ~3,000 statements per simulated day (`db.prepare(sql).get(…)` in hot paths), measured as +110 MB RSS per day
 * in MALLOC_SMALL with a flat JS heap, freed only by close(). With this cache the same 5-day replay stays flat.
 *
 * `db.prepare(sql)` returns one statement per SQL text (LRU-bounded for dynamic SQL). A hit resets the result mode
 * (raw / pluck / expand off) and safe integers (off, the default), so a caller's mode never leaks to the next one; a busy
 * statement (an open iterator) is never shared: that caller gets a fresh, uncached statement. Idempotent.
 */
export function withStatementCache(db: DB, max = STMT_CACHE_MAX): DB {
  const tagged = db as DB & { [STMT_CACHE]?: Map<string, Database.Statement> };
  if (tagged[STMT_CACHE]) return db;
  const prepare = db.prepare.bind(db) as (sql: string) => Database.Statement;
  const cache = new Map<string, Database.Statement>();
  Object.defineProperty(tagged, STMT_CACHE, { value: cache, enumerable: false });
  const cached = (sql: string): Database.Statement => {
    const hit = cache.get(sql);
    if (hit) {
      if (hit.busy) return prepare(sql);
      cache.delete(sql);
      cache.set(sql, hit);
      if (hit.reader) {
        hit.raw(false);
        hit.pluck(false);
        hit.expand(false);
      }
      hit.safeIntegers(false);
      return hit;
    }
    const st = prepare(sql);
    cache.set(sql, st);
    if (cache.size > max) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return st;
  };
  Object.defineProperty(db, 'prepare', { value: cached, writable: true, configurable: true, enumerable: false });
  return db;
}

/** Number of cached statements (tests / diagnostics); null when the DB has no statement cache. */
export function statementCacheSize(db: DB): number | null {
  return (db as DB & { [STMT_CACHE]?: Map<string, unknown> })[STMT_CACHE]?.size ?? null;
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
