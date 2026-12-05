import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../src/lib/http.ts';
import { acquireLock, LockHeldError } from '../../src/live/lock.ts';
import { findWhbarAllowances, lastRailActionTs, mirrorTxIdOf, openActionCount, reconcileActions, validStartSec } from '../../src/live/reconcile.ts';
import type { DB } from '../../src/store/db.ts';
import { memDb } from './fakes.ts';

const NOW = 1_796_500_000;

function mirror(routes: Record<string, unknown>) {
  const seen: string[] = [];
  return {
    seen,
    async get<T = unknown>(path: string): Promise<T> {
      seen.push(path);
      if (!(path in routes)) throw new HttpError(404, path, 'not found');
      return routes[path] as T;
    },
  };
}

function action(db: DB, id: string, status: string, txId: string | null, kind = 'v2_mint', decisionId: string | null = 'live-1:4', createdSec = NOW - 1000): void {
  db.prepare(`INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, status) VALUES (?, ?, ?, ?, ?, 'v2', '{}', ?, ?)`).run(
    id,
    createdSec * 1000,
    createdSec * 1000,
    decisionId,
    kind,
    txId,
    status,
  );
}
const statusOf = (db: DB, id: string) => (db.prepare('SELECT status FROM actions WHERE id = ?').get(id) as { status: string }).status;

describe('tx id helpers', () => {
  it('converts and parses transaction ids', () => {
    expect(mirrorTxIdOf('0.0.7@1796421387.53986241')).toBe('0.0.7-1796421387-053986241');
    expect(mirrorTxIdOf('0.0.7-1796421387-053986241')).toBe('0.0.7-1796421387-053986241');
    expect(validStartSec('0.0.7@1796421387.000000001')).toBe(1796421387);
    expect(validStartSec('junk')).toBeNaN();
  });
});

describe('reconcileActions', () => {
  it('resolves every open action from the mirror and never leaves a stale one open', async () => {
    const db = memDb();
    action(db, 'never', 'proposed', null);
    action(db, 'ok', 'submitting', `0.0.7@${NOW - 900}.000000001`);
    action(db, 'rev', 'pending', `0.0.7@${NOW - 900}.000000002`);
    action(db, 'lost', 'unknown', `0.0.7@${NOW - 900}.000000003`);
    action(db, 'fresh', 'submitting', `0.0.7@${NOW - 10}.000000004`, 'approve', 'live-1:5', NOW - 10);
    action(db, 'plan', 'proposed', null, 'mirror_plan');
    action(db, 'done', 'confirmed', `0.0.7@${NOW - 900}.000000005`);
    const m = mirror({
      [`/transactions/0.0.7-${NOW - 900}-000000001?nonce=0`]: { transactions: [{ result: 'SUCCESS', consensus_timestamp: '1.1', charged_tx_fee: 123 }] },
      [`/transactions/0.0.7-${NOW - 900}-000000002?nonce=0`]: { transactions: [{ result: 'CONTRACT_REVERT_EXECUTED', consensus_timestamp: '1.2' }] },
    });

    const ro = await reconcileActions(db, m, { nowSec: () => NOW, readOnly: true, waitForWindow: false });
    expect(ro.map((r) => [r.id, r.to])).toEqual([
      ['never', 'failed'],
      ['ok', 'confirmed'],
      ['rev', 'failed'],
      ['lost', 'failed'],
      ['plan', 'unknown'],
      ['fresh', 'submitting'], // ordered by created_at
    ]);
    expect(statusOf(db, 'ok')).toBe('submitting'); // read-only wrote nothing
    expect(openActionCount(db)).toBe(5);

    await reconcileActions(db, m, { nowSec: () => NOW, waitForWindow: false });
    expect(['never', 'ok', 'rev', 'lost', 'fresh', 'plan', 'done'].map((id) => statusOf(db, id))).toEqual(['failed', 'confirmed', 'failed', 'failed', 'submitting', 'unknown', 'confirmed']);
    expect((db.prepare(`SELECT fee_tinybar FROM actions WHERE id = 'ok'`).get() as { fee_tinybar: number }).fee_tinybar).toBe(123);
    expect(openActionCount(db)).toBe(1); // the transaction still inside its valid window (plan rows never count)
    expect(m.seen.every((p) => p.startsWith('/transactions/'))).toBe(true);
  });

  it('lastRailActionTs: latest submitted rail tx of this run only', () => {
    const db = memDb();
    action(db, 'a', 'confirmed', '0.0.7@1.1', 'v2_mint', 'live-1:2', NOW - 500);
    action(db, 'b', 'failed', '0.0.7@1.2', 'v2_exit', 'live-1:3', NOW - 300);
    action(db, 'c', 'confirmed', '0.0.7@1.3', 'v2_exit', 'live-10:3', NOW - 100);
    action(db, 'd', 'confirmed', null, 'mirror_plan', 'live-1:3', NOW - 50);
    expect(lastRailActionTs(db, 'live-1')).toBe(NOW - 300);
    expect(lastRailActionTs(db, 'nope')).toBeNull();
  });
});

describe('findWhbarAllowances', () => {
  const base = (tok: unknown[], crypto: unknown[]) =>
    mirror({
      '/accounts/0.0.7/allowances/tokens?limit=100': { allowances: tok, links: { next: null } },
      '/accounts/0.0.7/allowances/crypto?limit=100': { allowances: crypto, links: { next: null } },
    });

  it('accepts ordinary allowances and flags any WHBAR one', async () => {
    expect(await findWhbarAllowances(base([{ token_id: '0.0.5449', spender: '0.0.1308184', amount: 5 }], []), '0.0.7')).toEqual([]);
    expect(await findWhbarAllowances(base([{ token_id: '0.0.15058', spender: '0.0.1414040', amount: 0, amount_granted: 0 }], []), '0.0.7')).toEqual([]); // spent / revoked
    expect(await findWhbarAllowances(base([{ token_id: '0.0.5449', spender: '0.0.15057', amount: 1 }], []), '0.0.7')).toHaveLength(1);
    expect(await findWhbarAllowances(base([{ token_id: '0.0.15058', spender: '0.0.1414040', amount: 10 }], []), '0.0.7')).toHaveLength(1);
    expect(await findWhbarAllowances(base([], [{ spender: '0.0.15057', amount: 100 }]), '0.0.7')).toHaveLength(1);
  });

  it('follows pagination', async () => {
    const m = mirror({
      '/accounts/0.0.7/allowances/tokens?limit=100': { allowances: [], links: { next: '/api/v1/accounts/0.0.7/allowances/tokens?limit=100&token.id=gt:0.0.1' } },
      '/api/v1/accounts/0.0.7/allowances/tokens?limit=100&token.id=gt:0.0.1': { allowances: [{ token_id: '0.0.9', spender: '0.0.15057', amount: 1 }], links: { next: null } },
      '/accounts/0.0.7/allowances/crypto?limit=100': { allowances: [] },
    });
    expect(await findWhbarAllowances(m, '0.0.7')).toHaveLength(1);
  });
});

describe('single-instance lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lqos-lock-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a second live holder, replaces a stale pidfile, releases only its own file', () => {
    const file = join(dir, 'worker.pid');
    const release = acquireLock(file);
    expect(readFileSync(file, 'utf8').trim()).toBe(String(process.pid));
    expect(() => acquireLock(file, process.pid + 1_000_000)).toThrow(LockHeldError); // the holder (this process) is alive
    release();
    release(); // idempotent
    writeFileSync(file, '999999999\n'); // stale: no such process
    const r2 = acquireLock(file);
    expect(readFileSync(file, 'utf8').trim()).toBe(String(process.pid));
    r2();
  });
});
