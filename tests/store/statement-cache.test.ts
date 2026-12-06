import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { statementCacheSize, withStatementCache } from '../../src/store/db.ts';

function mk(max?: number) {
  const db = withStatementCache(new Database(':memory:'), max);
  db.exec('CREATE TABLE t (a INTEGER, b TEXT)');
  db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(1, 'x');
  db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(2, 'y');
  return db;
}

describe('withStatementCache', () => {
  it('returns the same statement for the same SQL text', () => {
    const db = mk();
    const s1 = db.prepare('SELECT a FROM t ORDER BY a');
    const s2 = db.prepare('SELECT a FROM t ORDER BY a');
    expect(s1).toBe(s2);
    expect(statementCacheSize(db)).toBe(2);
  });

  it("resets raw / pluck / expand / safeIntegers on a hit so a caller's mode never leaks", () => {
    const db = mk();
    const sql = 'SELECT a, b FROM t ORDER BY a';
    expect(db.prepare(sql).raw(true).all()).toEqual([[1, 'x'], [2, 'y']]);
    expect(db.prepare(sql).all()).toEqual([{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
    expect(db.prepare(sql).pluck(true).all()).toEqual([1, 2]);
    expect(db.prepare(sql).get()).toEqual({ a: 1, b: 'x' });
    expect(typeof (db.prepare(sql).safeIntegers(true).get() as { a: unknown }).a).toBe('bigint');
    expect(typeof (db.prepare(sql).get() as { a: unknown }).a).toBe('number');
  });

  it('never shares a busy statement (open iterator): the nested caller gets a fresh one', () => {
    const db = mk();
    const sql = 'SELECT a FROM t ORDER BY a';
    const outer = db.prepare(sql);
    const seen: number[] = [];
    for (const r of outer.iterate() as IterableIterator<{ a: number }>) {
      const inner = db.prepare(sql);
      expect(inner).not.toBe(outer);
      seen.push(r.a, (inner.all() as Array<{ a: number }>).length);
    }
    expect(seen).toEqual([1, 2, 2, 2]);
    expect(db.prepare(sql)).toBe(outer);
  });

  it('works for write statements and is LRU-bounded', () => {
    const db = mk(3);
    for (let i = 0; i < 10; i += 1) db.prepare(`SELECT ${i} AS v`).get();
    expect(statementCacheSize(db)).toBe(3);
    db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(3, 'z');
    expect((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n).toBe(3);
  });

  it('is idempotent and keeps transactions working', () => {
    const db = withStatementCache(mk());
    const ins = () => db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(9, 'q');
    db.transaction(() => {
      ins();
      ins();
    })();
    expect((db.prepare('SELECT COUNT(*) AS n FROM t WHERE a = 9').get() as { n: number }).n).toBe(2);
  });
});
