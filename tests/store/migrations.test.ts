import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../src/store/db.ts';

const tables = (db: Database.Database) =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; pk: number; notnull: number }>);
const version = (db: Database.Database) => (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;

describe('migration 6 (incentives, v1_reserves, incentive_snapshots)', () => {
  it('applies on a fresh in-memory DB together with migrations 1–5', () => {
    const db = new Database(':memory:');
    migrate(db);
    expect(version(db)).toBe(7); // 7 = agent memory (src/agentic/memory)
    expect(tables(db)).toEqual(
      expect.arrayContaining(['candles', 'swaps', 'pool_state_hourly', 'fetch_state', 'actions', 'llm_calls', 'receipts', 'schedules', 'runs', 'cycles', 'book_marks', 'grades', 'incentives', 'v1_reserves', 'incentive_snapshots']),
    );
    const inc = columns(db, 'incentives');
    expect(inc.map((c) => c.name)).toEqual(['pool', 'program', 'epoch', 'start_ts', 'end_ts', 'token', 'amount_raw', 'decimals', 'rate_per_sec', 'source', 'quality', 'notes']);
    expect(inc.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)).toEqual(['pool', 'program', 'start_ts', 'token']);
    expect(inc.find((c) => c.name === 'epoch')!.notnull).toBe(0);
    expect(() =>
      db.prepare(`INSERT INTO incentives VALUES ('v2:2','lari',1,0,1,'HBAR','1',8,1,'t','guessed',NULL)`).run(),
    ).toThrow(/CHECK/);
  });

  it('upgrades an existing version-5 database without touching existing tables or rows, and is idempotent', () => {
    const db = new Database(':memory:');
    migrate(db);
    // simulate a DB that stopped at version 5 with data in it
    db.exec('DROP TABLE incentives; DROP TABLE v1_reserves; DROP TABLE incentive_snapshots; UPDATE schema_version SET version = 5;');
    db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, close) VALUES ('v2:9', 'FIVEMIN', 0, 300, 21)`).run();
    db.prepare(`INSERT INTO fetch_state (key, value, updated_at) VALUES ('candles:v2:9:0', 'done', 1)`).run();
    const before = { candles: columns(db, 'candles'), swaps: columns(db, 'swaps'), state: columns(db, 'pool_state_hourly') };
    migrate(db);
    expect(version(db)).toBe(7); // 7 = agent memory (src/agentic/memory)
    expect(tables(db)).toEqual(expect.arrayContaining(['incentives', 'v1_reserves', 'incentive_snapshots']));
    expect({ candles: columns(db, 'candles'), swaps: columns(db, 'swaps'), state: columns(db, 'pool_state_hourly') }).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) n FROM candles').get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT value FROM fetch_state WHERE key = 'candles:v2:9:0'`).get()).toEqual({ value: 'done' });
    migrate(db); // no-op
    expect(version(db)).toBe(7); // 7 = agent memory (src/agentic/memory)
  });
});
