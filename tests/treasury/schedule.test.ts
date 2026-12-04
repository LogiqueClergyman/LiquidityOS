import Database from 'better-sqlite3';
import { AccountId, PrivateKey, ScheduleCreateTransaction, Timestamp, TransactionId } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../../src/lib/http.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import {
  buildTopUpSchedule,
  checkTopUpBody,
  classifySchedule,
  confirmExecution,
  decodeSchedulableBody,
  decodeScheduleCreateBytes,
  DEFAULT_NETWORK_EXPIRY_SEC,
  getScheduleRow,
  hashscanSchedule,
  hashscanTransaction,
  insertScheduleRow,
  listPendingSchedules,
  listScheduleRows,
  mirrorTxId,
  reconcileProposal,
  refreshScheduleRows,
  scheduleStatus,
  toTinybar,
  updateScheduleRow,
  type MirrorSchedule,
} from '../../src/treasury/schedule.ts';

const HOT = '0.0.11735398';
const TREASURY = '0.0.11735399';
const NOW_MS = Date.UTC(2026, 11, 5, 12, 0, 0);
const NOW_SEC = NOW_MS / 1000;

const agentKey = PrivateKey.generateECDSA();

function build(over: Partial<Parameters<typeof buildTopUpSchedule>[0]> = {}) {
  return buildTopUpSchedule({
    treasuryId: TREASURY,
    hotId: HOT,
    amountHbar: 50,
    expirySec: 21_600,
    memo: 'lqos:topup:test-action-1',
    adminKey: agentKey.publicKey,
    nowMs: NOW_MS,
    ...over,
  });
}

/** Freeze offline (explicit node + tx id, no client), sign with the agent key, return bytes. */
async function frozenBytes(tx: ScheduleCreateTransaction): Promise<{ bytes: Uint8Array; txId: TransactionId }> {
  const txId = TransactionId.withValidStart(AccountId.fromString(HOT), new Timestamp(NOW_SEC, 123));
  tx.setTransactionId(txId).setNodeAccountIds([new AccountId(3)]).freeze();
  await tx.sign(agentKey);
  return { bytes: tx.toBytes(), txId };
}

function fakeMirror(routes: Record<string, unknown>) {
  const calls: string[] = [];
  return {
    calls,
    async get<T = unknown>(path: string): Promise<T> {
      calls.push(path);
      if (!(path in routes)) throw new HttpError(404, path, 'not found');
      return routes[path] as T;
    },
  };
}

function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

const schedule = (over: Partial<MirrorSchedule> = {}): MirrorSchedule => ({
  schedule_id: '0.0.999001',
  creator_account_id: HOT,
  payer_account_id: HOT,
  consensus_timestamp: `${NOW_SEC - 60}.000000001`,
  executed_timestamp: null,
  expiration_time: `${NOW_SEC + 3600}.000000000`,
  deleted: false,
  wait_for_expiry: false,
  memo: 'lqos:topup:test-action-1',
  ...over,
});

describe('buildTopUpSchedule (offline)', () => {
  it('wraps an unfrozen treasury → hot HBAR transfer', () => {
    const { inner, amountTinybar } = build();
    expect(amountTinybar).toBe(5_000_000_000n);
    expect(inner.isFrozen()).toBe(false);
    expect(inner.hbarTransfers.get(TREASURY)?.toTinybars().toString()).toBe('-5000000000');
    expect(inner.hbarTransfers.get(HOT)?.toTinybars().toString()).toBe('5000000000');
    expect(inner.hbarTransfers.size).toBe(2);
  });

  it('sets payer = hot, admin key = agent, explicit expiry, waitForExpiry = false, memo', () => {
    const { tx, expiresAtSec } = build();
    expect(tx.payerAccountId?.toString()).toBe(HOT);
    expect(tx.adminKey?.toString()).toBe(agentKey.publicKey.toString());
    expect(expiresAtSec).toBe(NOW_SEC + 21_600);
    expect(tx.expirationTime?.seconds.toNumber()).toBe(NOW_SEC + 21_600);
    expect(tx.expirationTime?.nanos.toNumber()).toBe(0);
    expect(tx.waitForExpiry).toBe(false);
    expect(tx.getScheduleMemo).toBe('lqos:topup:test-action-1');
  });

  it('wire bytes (frozen + agent-signed offline) carry the same body and the agent signature', async () => {
    const { tx } = build();
    const { bytes, txId } = await frozenBytes(tx);
    const d = decodeScheduleCreateBytes(bytes);
    expect(d.transactionId).toBe(txId.toString());
    expect(d.payer).toBe(HOT);
    expect(d.adminKeyHex).toBe(agentKey.publicKey.toStringRaw());
    expect(d.expirationSec).toBe(NOW_SEC + 21_600);
    expect(d.waitForExpiry).toBe(false);
    expect(d.memo).toBe('lqos:topup:test-action-1');
    expect(d.inner.kind).toBe('cryptoTransfer');
    expect(d.inner.tokenTransferLists).toBe(0);
    expect(d.inner.hbarTransfers.map((t) => [t.account, t.tinybar])).toEqual(
      expect.arrayContaining([
        [TREASURY, -5_000_000_000n],
        [HOT, 5_000_000_000n],
      ]),
    );
    expect(d.signerPubKeysHex).toEqual([agentKey.publicKey.toStringRaw()]);
    // The SDK-computed scheduled tx id is the create id with the scheduled flag.
    expect(txId.clone().setScheduled(true).toString()).toBe(`${txId.toString()}?scheduled`);
  });

  it('validates inputs', () => {
    expect(() => build({ amountHbar: 0 })).toThrow();
    expect(() => build({ amountHbar: -5 })).toThrow();
    expect(() => build({ amountHbar: Number.NaN })).toThrow();
    expect(() => build({ amountHbar: 1e-9 })).toThrow(/0 tinybar/);
    expect(() => build({ expirySec: 0 })).toThrow();
    expect(() => build({ expirySec: 5_356_801 })).toThrow();
    expect(() => build({ expirySec: 1.5 })).toThrow();
    expect(() => build({ memo: '' })).toThrow();
    expect(() => build({ memo: 'x'.repeat(101) })).toThrow();
    expect(() => build({ hotId: TREASURY })).toThrow(/different/);
    expect(toTinybar(0.1)).toBe(10_000_000n);
  });
});

describe('decodeSchedulableBody / checkTopUpBody (mirror transaction_body)', () => {
  /** Re-encode the scheduled body from the wire bytes exactly as the mirror serves it. */
  async function mirrorBody(over: Partial<Parameters<typeof buildTopUpSchedule>[0]> = {}): Promise<string> {
    const { bytes } = await frozenBytes(build(over).tx);
    const list = proto.TransactionList.decode(bytes);
    const signed = proto.SignedTransaction.decode(list.transactionList[0]!.signedTransactionBytes!);
    const body = proto.TransactionBody.decode(signed.bodyBytes!);
    return Buffer.from(proto.SchedulableTransactionBody.encode(body.scheduleCreate!.scheduledTransactionBody!).finish()).toString('base64');
  }

  it('decodes a top-up and accepts it', async () => {
    const d = decodeSchedulableBody(await mirrorBody());
    expect(d.kind).toBe('cryptoTransfer');
    const c = checkTopUpBody(d, { treasuryId: TREASURY, hotId: HOT });
    expect(c).toEqual({ ok: true, problems: [], amountTinybar: 5_000_000_000n });
    expect(checkTopUpBody(d, { treasuryId: TREASURY, hotId: HOT, maxHbar: 49 }).ok).toBe(false);
  });

  it('refuses a transfer to any other account', async () => {
    const d = decodeSchedulableBody(await mirrorBody({ hotId: '0.0.666' }));
    const c = checkTopUpBody(d, { treasuryId: TREASURY, hotId: HOT });
    expect(c.ok).toBe(false);
    expect(c.problems.join(' ')).toMatch(/credit to 0\.0\.666/);
  });

  it('refuses non-transfer bodies', () => {
    const b64 = Buffer.from(proto.SchedulableTransactionBody.encode({ consensusSubmitMessage: { message: new Uint8Array([1, 2, 3]) } }).finish()).toString('base64');
    const d = decodeSchedulableBody(b64);
    expect(d.kind).toBe('consensusSubmitMessage');
    expect(checkTopUpBody(d, { treasuryId: TREASURY, hotId: HOT }).ok).toBe(false);
  });
});

describe('ids and links', () => {
  it('mirrorTxId converts SDK and scheduled forms, padding nanos', () => {
    expect(mirrorTxId('0.0.11735398@1796421379.739414154')).toBe('0.0.11735398-1796421379-739414154');
    expect(mirrorTxId('0.0.11735398@1796421379.5?scheduled')).toBe('0.0.11735398-1796421379-000000005');
    expect(mirrorTxId('0.0.11735398-1796421379-5')).toBe('0.0.11735398-1796421379-000000005');
    expect(() => mirrorTxId('nope')).toThrow();
  });

  it('HashScan links', () => {
    expect(hashscanSchedule('0.0.5')).toBe('https://hashscan.io/testnet/schedule/0.0.5');
    expect(hashscanTransaction('0.0.1@2.3')).toBe('https://hashscan.io/testnet/transaction/0.0.1-2-000000003');
  });
});

describe('scheduleStatus / classifySchedule', () => {
  it('pending before expiry', () => {
    expect(classifySchedule(schedule(), NOW_SEC).state).toBe('pending');
  });
  it('executed wins over everything', () => {
    const c = classifySchedule(schedule({ executed_timestamp: `${NOW_SEC - 5}.000000000`, deleted: true }), NOW_SEC + 99_999);
    expect(c.state).toBe('executed');
    expect(c.executedAtSec).toBe(NOW_SEC - 5);
  });
  it('deleted', () => {
    expect(classifySchedule(schedule({ deleted: true }), NOW_SEC).state).toBe('deleted');
  });
  it('expired at the explicit expiration_time', () => {
    expect(classifySchedule(schedule(), NOW_SEC + 3599).state).toBe('pending');
    expect(classifySchedule(schedule(), NOW_SEC + 3600).state).toBe('expired');
  });
  it('null expiration_time means consensus + 30 min', () => {
    const s = schedule({ expiration_time: null });
    const c = classifySchedule(s, NOW_SEC);
    expect(c.expiresAtSec).toBeCloseTo(NOW_SEC - 60 + DEFAULT_NETWORK_EXPIRY_SEC, 3);
    expect(classifySchedule(s, NOW_SEC - 60 + DEFAULT_NETWORK_EXPIRY_SEC + 1).state).toBe('expired');
  });
  it('reads /schedules/{id} from the mirror', async () => {
    const m = fakeMirror({ '/schedules/0.0.999001': schedule() });
    expect(await scheduleStatus(m, '0.0.999001', NOW_SEC)).toBe('pending');
    expect(m.calls).toEqual(['/schedules/0.0.999001']);
  });
  it('lists only pending schedules of the hot account', async () => {
    const m = fakeMirror({
      [`/schedules?account.id=${HOT}&order=desc&limit=100`]: {
        schedules: [schedule(), schedule({ schedule_id: '0.0.2', deleted: true }), schedule({ schedule_id: '0.0.3', executed_timestamp: '1.0' })],
      },
    });
    const p = await listPendingSchedules(m, HOT, NOW_SEC);
    expect(p.map((s) => s.schedule_id)).toEqual(['0.0.999001']);
  });
});

describe('confirmExecution', () => {
  const sched = '0.0.11735398@1796421379.000000042?scheduled';
  const path = '/transactions/0.0.11735398-1796421379-000000042?scheduled=true';

  it('picks the scheduled inner transaction and reports its result', async () => {
    const m = fakeMirror({
      [path]: {
        transactions: [
          { result: 'SUCCESS', consensus_timestamp: '1.1', scheduled: false, name: 'SCHEDULECREATE' },
          { result: 'SUCCESS', consensus_timestamp: '2.2', scheduled: true, name: 'CRYPTOTRANSFER', transfers: [{ account: HOT, amount: 5e9 }] },
        ],
      },
    });
    const r = await confirmExecution(m, sched);
    expect(r).toMatchObject({ found: true, success: true, result: 'SUCCESS', consensusTs: '2.2' });
    expect(m.calls).toEqual([path]);
  });

  it('a failed inner transfer is not success (ScheduleSign SUCCESS ≠ transfer SUCCESS)', async () => {
    const m = fakeMirror({ [path]: { transactions: [{ result: 'INSUFFICIENT_ACCOUNT_BALANCE', consensus_timestamp: '2.2', scheduled: true }] } });
    expect(await confirmExecution(m, sched)).toMatchObject({ found: true, success: false, result: 'INSUFFICIENT_ACCOUNT_BALANCE' });
  });

  it('not found yet (404) → found: false', async () => {
    expect(await confirmExecution(fakeMirror({}), sched)).toEqual({ found: false, success: false });
  });
});

describe('schedules table', () => {
  it('insert, update, lookup by row id or schedule id', () => {
    const db = memDb();
    insertScheduleRow(db, { id: 'row-1', scheduled_tx_id: '0.0.1@2.000000003?scheduled', amount_hbar: 50, expires_at: (NOW_SEC + 21_600) * 1000, reason: 'mint needs HBAR' });
    expect(getScheduleRow(db, 'row-1')).toMatchObject({ status: 'submitting', amount_hbar: 50, schedule_id: null });
    updateScheduleRow(db, 'row-1', { schedule_id: '0.0.999001', status: 'pending' });
    expect(getScheduleRow(db, '0.0.999001')).toMatchObject({ id: 'row-1', status: 'pending' });
    expect(listScheduleRows(db, ['pending']).map((r) => r.id)).toEqual(['row-1']);
    expect(listScheduleRows(db, ['executed'])).toEqual([]);
  });

  it('refreshScheduleRows: executed only after the inner transfer is confirmed', async () => {
    const db = memDb();
    const createId = '0.0.11735398@1796421379.000000042';
    insertScheduleRow(db, { id: 'r1', schedule_id: '0.0.999001', scheduled_tx_id: `${createId}?scheduled`, amount_hbar: 50, status: 'pending' });
    insertScheduleRow(db, { id: 'r2', schedule_id: '0.0.999002', amount_hbar: 10, status: 'pending' });
    insertScheduleRow(db, { id: 'r3', scheduled_tx_id: '0.0.11735398@1796421390.000000001?scheduled', amount_hbar: 5, status: 'unknown' });
    const m = fakeMirror({
      '/schedules/0.0.999001': schedule({ executed_timestamp: `${NOW_SEC}.5` }),
      '/transactions/0.0.11735398-1796421379-000000042?scheduled=true': { transactions: [{ result: 'SUCCESS', consensus_timestamp: `${NOW_SEC}.5`, scheduled: true }] },
      '/schedules/0.0.999002': schedule({ schedule_id: '0.0.999002', deleted: true }),
      '/transactions/0.0.11735398-1796421390-000000001?nonce=0': { transactions: [{ result: 'SUCCESS', consensus_timestamp: '3.3', entity_id: '0.0.999003', name: 'SCHEDULECREATE' }] },
      '/schedules/0.0.999003': schedule({ schedule_id: '0.0.999003' }),
    });
    const out = await refreshScheduleRows(db, m, NOW_SEC);
    expect(Object.fromEntries(out.map((o) => [o.id, o.status]))).toEqual({ r1: 'executed', r2: 'deleted', r3: 'pending' });
    expect(getScheduleRow(db, 'r1')?.executed_at).toBe(NOW_MS + 500);
    expect(getScheduleRow(db, 'r3')?.schedule_id).toBe('0.0.999003');
  });

  it('a proposal that never reached consensus is closed only after its valid window', async () => {
    const db = memDb();
    const validStart = Math.floor(NOW_SEC) - 100;
    insertScheduleRow(db, { id: 'lost', scheduled_tx_id: `0.0.11735398@${validStart}.000000001?scheduled`, status: 'submitting' });
    expect((await refreshScheduleRows(db, fakeMirror({}), NOW_SEC))[0]?.status).toBe('submitting');
    expect((await refreshScheduleRows(db, fakeMirror({}), validStart + 301))[0]?.status).toBe('failed');
    expect(getScheduleRow(db, 'lost')?.status).toBe('failed');
  });

  it('reconcileProposal finds the schedule id from the create transaction', async () => {
    const m = fakeMirror({ '/transactions/0.0.1-2-000000003?nonce=0': { transactions: [{ result: 'SUCCESS', consensus_timestamp: '2.3', entity_id: '0.0.77' }] } });
    expect(await reconcileProposal(m, '0.0.1@2.000000003?scheduled')).toEqual({ found: true, result: 'SUCCESS', scheduleId: '0.0.77' });
    expect(await reconcileProposal(fakeMirror({}), '0.0.1@2.3')).toEqual({ found: false });
  });
});
