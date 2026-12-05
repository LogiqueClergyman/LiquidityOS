/**
 * Custody split (PRD §6 layer 2; research/02 §7 and §14.4): scheduled treasury → hot top-ups.
 *
 *  - The treasury key is a 2-of-2 KeyList {agent, owner}. The agent proposes a top-up with
 *    ScheduleCreate wrapping a plain HBAR TransferTransaction treasury → hot:
 *      payer = hot (operator), admin key = agent public key (so stale requests can be deleted),
 *      explicit expiry (the network default of 30 min is too short for a human),
 *      waitForExpiry(false) (executes as soon as the owner signs).
 *    The agent signature on the ScheduleCreate counts as 1 of the 2 treasury signatures.
 *  - The owner co-signs with `scripts/cosign.ts` (ScheduleSign, owner key never in the agent process).
 *  - ScheduleSign SUCCESS ≠ transfer SUCCESS: confirm the inner transaction with
 *    `/transactions/{id}?scheduled=true` (`confirmExecution`).
 *
 * Persistence (`schedules`, migration #4): a row is written BEFORE submission (status
 * 'submitting'; scheduled_tx_id is known in advance because it is the ScheduleCreate's own
 * transaction id with the scheduled flag), then 'pending' → 'executed' | 'inner_failed' |
 * 'deleted' | 'expired' (or 'failed' / 'unknown'). created_at, expires_at and executed_at are
 * unix MILLISECONDS (like the other tables' created_at).
 */
import {
  AccountId,
  Hbar,
  ScheduleCreateTransaction,
  ScheduleDeleteTransaction,
  ScheduleId,
  ScheduleSignTransaction,
  Timestamp,
  TransactionId,
  TransactionReceiptQuery,
  TransferTransaction,
  type Client,
  type Key,
  type PrivateKey,
} from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { randomUUID } from 'node:crypto';
import { TESTNET } from '../config/constants.ts';
import { HttpError } from '../lib/http.ts';
import type { MirrorClient } from '../lib/mirror.ts';
import { MAX_SCHEDULE_EXPIRY_SEC } from '../policy/config.ts';
import type { DB } from '../store/db.ts';

type MirrorGet = Pick<MirrorClient, 'get'>;

/** Network default expiry applied when a schedule has no explicit expiration_time. */
export const DEFAULT_NETWORK_EXPIRY_SEC = 1800;
export const SCHEDULE_MEMO_MAX_BYTES = 100;
/** Default transaction valid duration (s) and a settle margin for mirror visibility. */
const TX_VALID_WINDOW_SEC = 180;
const TX_SETTLE_MARGIN_SEC = 120;

export type ScheduleState = 'pending' | 'executed' | 'deleted' | 'expired';
export type ScheduleRowStatus = 'submitting' | 'pending' | 'executed' | 'inner_failed' | 'deleted' | 'expired' | 'failed' | 'unknown';

// ---------------------------------------------------------------------------------------------
// Ids and links
// ---------------------------------------------------------------------------------------------

/** "0.0.x@s.n[?scheduled][/nonce]" (or already "0.0.x-s-n") → mirror path form "0.0.x-s-nnnnnnnnn". */
export function mirrorTxId(txId: string): string {
  const base = txId.trim().replace(/\?scheduled.*$/, '').replace(/\/\d+$/, '');
  const sdk = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(base);
  if (sdk) return `${sdk[1]}-${sdk[2]}-${(sdk[3] ?? '').padStart(9, '0')}`;
  const mir = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(base);
  if (mir) return `${mir[1]}-${mir[2]}-${(mir[3] ?? '').padStart(9, '0')}`;
  throw new Error(`not a transaction id: ${txId}`);
}

export function hashscanSchedule(scheduleId: string): string {
  return `${TESTNET.hashscan}/schedule/${scheduleId}`;
}
export function hashscanTransaction(txId: string): string {
  return `${TESTNET.hashscan}/transaction/${mirrorTxId(txId)}`;
}

const toAccount = (a: string | AccountId): AccountId => (typeof a === 'string' ? AccountId.fromString(a) : a);
const tsToSec = (ts: string | null | undefined): number | undefined => (ts === null || ts === undefined || ts === '' ? undefined : Number(ts));

// ---------------------------------------------------------------------------------------------
// Build (pure, offline)
// ---------------------------------------------------------------------------------------------

export interface TopUpParams {
  treasuryId: string | AccountId;
  hotId: string | AccountId;
  amountHbar: number;
  /** Seconds from `nowMs` until the schedule expires (≤ 62 days). */
  expirySec: number;
  /** Public, ≤ 100 bytes; make it unique per action (e.g. "lqos:topup:<actionId>") for idempotency. */
  memo: string;
  /** Admin key (agent public key) so stale requests can be deleted. */
  adminKey: Key;
  nowMs?: number;
}

export interface BuiltTopUp {
  /** Unfrozen ScheduleCreateTransaction (payer = hot, admin = agent, explicit expiry, waitForExpiry = false). */
  tx: ScheduleCreateTransaction;
  /** The scheduled inner transfer (never frozen). */
  inner: TransferTransaction;
  amountTinybar: bigint;
  /** Expiry, unix seconds. */
  expiresAtSec: number;
}

export function toTinybar(amountHbar: number): bigint {
  if (!Number.isFinite(amountHbar) || amountHbar <= 0) throw new Error(`top-up amount must be a positive number of HBAR, got ${amountHbar}`);
  const t = BigInt(Math.round(amountHbar * 1e8));
  if (t <= 0n) throw new Error(`top-up amount ${amountHbar} HBAR rounds to 0 tinybar`);
  return t;
}

export function buildTopUpSchedule(p: TopUpParams): BuiltTopUp {
  const treasury = toAccount(p.treasuryId);
  const hot = toAccount(p.hotId);
  if (treasury.toString() === hot.toString()) throw new Error('treasury and hot must be different accounts');
  const amountTinybar = toTinybar(p.amountHbar);
  if (!Number.isInteger(p.expirySec) || p.expirySec <= 0 || p.expirySec > MAX_SCHEDULE_EXPIRY_SEC) {
    throw new Error(`expirySec must be an integer in (0, ${MAX_SCHEDULE_EXPIRY_SEC}], got ${p.expirySec}`);
  }
  if (!p.memo || Buffer.byteLength(p.memo, 'utf8') > SCHEDULE_MEMO_MAX_BYTES) {
    throw new Error(`schedule memo must be 1..${SCHEDULE_MEMO_MAX_BYTES} bytes`);
  }
  const nowSec = Math.floor((p.nowMs ?? Date.now()) / 1000);
  const expiresAtSec = nowSec + p.expirySec;

  // Do not freeze the inner transaction; ScheduleCreate embeds its body.
  const inner = new TransferTransaction()
    .addHbarTransfer(treasury, Hbar.fromTinybars((-amountTinybar).toString()))
    .addHbarTransfer(hot, Hbar.fromTinybars(amountTinybar.toString()));

  const tx = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner)
    .setPayerAccountId(hot)
    .setAdminKey(p.adminKey)
    .setScheduleMemo(p.memo)
    .setExpirationTime(new Timestamp(expiresAtSec, 0))
    .setWaitForExpiry(false);

  return { tx, inner, amountTinybar, expiresAtSec };
}

// ---------------------------------------------------------------------------------------------
// Decoding (wire bytes and mirror transaction_body) — lets the owner see exactly what they sign
// ---------------------------------------------------------------------------------------------

export interface HbarTransferLine {
  account: string;
  tinybar: bigint;
}

export interface DecodedSchedulable {
  /** Oneof case of the schedulable body, e.g. "cryptoTransfer". */
  kind: string;
  hbarTransfers: HbarTransferLine[];
  tokenTransferLists: number;
  nftTransfers: number;
  memo: string;
}

type LongLike = { toString(): string } | number | null | undefined;
const big = (x: LongLike): bigint => (x === null || x === undefined ? 0n : BigInt(x.toString()));

function accountStr(a: proto.IAccountID | null | undefined): string {
  if (!a) return '?';
  if (a.alias && a.alias.length) return `alias:0x${Buffer.from(a.alias).toString('hex')}`;
  return `${big(a.shardNum)}.${big(a.realmNum)}.${big(a.accountNum)}`;
}

function describeTransfers(ct: proto.ICryptoTransferTransactionBody | null | undefined): Pick<DecodedSchedulable, 'hbarTransfers' | 'tokenTransferLists' | 'nftTransfers'> {
  const hbarTransfers = (ct?.transfers?.accountAmounts ?? []).map((aa) => ({ account: accountStr(aa.accountID), tinybar: big(aa.amount) }));
  const lists = ct?.tokenTransfers ?? [];
  const nftTransfers = lists.reduce((n, l) => n + (l.nftTransfers?.length ?? 0), 0);
  return { hbarTransfers, tokenTransferLists: lists.length, nftTransfers };
}

/** Decode the mirror's `transaction_body` (base64 SchedulableTransactionBody). */
export function decodeSchedulableBody(b64: string): DecodedSchedulable {
  const body = proto.SchedulableTransactionBody.decode(Buffer.from(b64, 'base64'));
  const kind = (body as unknown as { data?: string }).data ?? 'unknown';
  return { kind, memo: body.memo ?? '', ...describeTransfers(body.cryptoTransfer) };
}

export interface DecodedScheduleCreate {
  transactionId: string;
  payer: string | undefined;
  adminKeyHex: string | undefined;
  expirationSec: number | undefined;
  waitForExpiry: boolean;
  memo: string;
  inner: DecodedSchedulable;
  /** Raw public keys (hex) that signed the ScheduleCreate. */
  signerPubKeysHex: string[];
}

/** Decode a frozen ScheduleCreateTransaction's bytes (first node's copy) — wire-level truth. */
export function decodeScheduleCreateBytes(bytes: Uint8Array): DecodedScheduleCreate {
  const list = proto.TransactionList.decode(bytes);
  const first = list.transactionList[0];
  if (!first?.signedTransactionBytes) throw new Error('no signed transaction in bytes');
  const signed = proto.SignedTransaction.decode(first.signedTransactionBytes);
  if (!signed.bodyBytes) throw new Error('signed transaction has no body');
  const body = proto.TransactionBody.decode(signed.bodyBytes);
  const sc = body.scheduleCreate;
  if (!sc) throw new Error('not a ScheduleCreate transaction');
  const tid = body.transactionID;
  const transactionId = tid?.accountID && tid.transactionValidStart
    ? `${accountStr(tid.accountID)}@${big(tid.transactionValidStart.seconds)}.${String(tid.transactionValidStart.nanos ?? 0).padStart(9, '0')}`
    : '?';
  const k = sc.adminKey;
  const keyBytes = k?.ECDSASecp256k1 ?? k?.ed25519 ?? null;
  const inner = sc.scheduledTransactionBody;
  return {
    transactionId,
    payer: sc.payerAccountID ? accountStr(sc.payerAccountID) : undefined,
    adminKeyHex: keyBytes ? Buffer.from(keyBytes).toString('hex') : undefined,
    expirationSec: sc.expirationTime ? Number(big(sc.expirationTime.seconds)) : undefined,
    waitForExpiry: sc.waitForExpiry === true,
    memo: sc.memo ?? '',
    inner: {
      kind: inner ? ((proto.SchedulableTransactionBody.create(inner) as unknown as { data?: string }).data ?? 'unknown') : 'none',
      memo: inner?.memo ?? '',
      ...describeTransfers(inner?.cryptoTransfer),
    },
    signerPubKeysHex: (signed.sigMap?.sigPair ?? []).map((sp) => Buffer.from(sp.pubKeyPrefix ?? new Uint8Array()).toString('hex')),
  };
}

export interface TopUpBodyCheck {
  ok: boolean;
  problems: string[];
  amountTinybar: bigint;
}

/**
 * Is this schedulable body a plain HBAR transfer treasury → hot and nothing else?
 * (The owner co-signs blind otherwise; cosign refuses anything else unless forced.)
 */
export function checkTopUpBody(d: DecodedSchedulable, expect: { treasuryId: string; hotId: string; maxHbar?: number }): TopUpBodyCheck {
  const problems: string[] = [];
  if (d.kind !== 'cryptoTransfer') problems.push(`inner transaction is ${d.kind}, not cryptoTransfer`);
  if (d.tokenTransferLists > 0 || d.nftTransfers > 0) problems.push('inner transaction moves tokens or NFTs');
  let credit = 0n;
  let debit = 0n;
  for (const t of d.hbarTransfers) {
    if (t.tinybar < 0n) {
      if (t.account !== expect.treasuryId) problems.push(`debit from ${t.account} (expected only the treasury ${expect.treasuryId})`);
      debit += -t.tinybar;
    } else if (t.tinybar > 0n) {
      if (t.account !== expect.hotId) problems.push(`credit to ${t.account} (expected only the hot account ${expect.hotId})`);
      credit += t.tinybar;
    }
  }
  if (credit !== debit) problems.push(`transfers do not balance (credit ${credit}, debit ${debit})`);
  if (credit === 0n) problems.push('no HBAR is transferred');
  if (expect.maxHbar !== undefined && credit > toTinybar(expect.maxHbar)) problems.push(`amount ${Number(credit) / 1e8} HBAR exceeds the limit ${expect.maxHbar} HBAR`);
  return { ok: problems.length === 0, problems, amountTinybar: credit };
}

// ---------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------

export interface ScheduleRow {
  id: string;
  created_at: number | null;
  schedule_id: string | null;
  scheduled_tx_id: string | null;
  amount_hbar: number | null;
  expires_at: number | null;
  status: ScheduleRowStatus | null;
  executed_at: number | null;
  reason: string | null;
}

export function insertScheduleRow(db: DB, row: Partial<ScheduleRow> & { id: string }): void {
  db.prepare(
    `INSERT INTO schedules (id, created_at, schedule_id, scheduled_tx_id, amount_hbar, expires_at, status, executed_at, reason)
     VALUES (@id, @created_at, @schedule_id, @scheduled_tx_id, @amount_hbar, @expires_at, @status, @executed_at, @reason)`,
  ).run({
    id: row.id,
    created_at: row.created_at ?? Date.now(),
    schedule_id: row.schedule_id ?? null,
    scheduled_tx_id: row.scheduled_tx_id ?? null,
    amount_hbar: row.amount_hbar ?? null,
    expires_at: row.expires_at ?? null,
    status: row.status ?? 'submitting',
    executed_at: row.executed_at ?? null,
    reason: row.reason ?? null,
  });
}

const UPDATABLE = ['schedule_id', 'scheduled_tx_id', 'amount_hbar', 'expires_at', 'status', 'executed_at', 'reason'] as const;

export function updateScheduleRow(db: DB, id: string, fields: Partial<Omit<ScheduleRow, 'id' | 'created_at'>>): void {
  const keys = UPDATABLE.filter((k) => fields[k] !== undefined);
  if (!keys.length) return;
  const params: Record<string, unknown> = { id };
  for (const k of keys) params[k] = fields[k];
  db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run(params);
}

export function getScheduleRow(db: DB, idOrScheduleId: string): ScheduleRow | undefined {
  return db.prepare('SELECT * FROM schedules WHERE id = ? OR schedule_id = ? ORDER BY created_at DESC LIMIT 1').get(idOrScheduleId, idOrScheduleId) as ScheduleRow | undefined;
}

export function listScheduleRows(db: DB, statuses?: readonly ScheduleRowStatus[]): ScheduleRow[] {
  if (!statuses?.length) return db.prepare('SELECT * FROM schedules ORDER BY created_at DESC').all() as ScheduleRow[];
  return db.prepare(`SELECT * FROM schedules WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at DESC`).all(...statuses) as ScheduleRow[];
}

// ---------------------------------------------------------------------------------------------
// Propose / delete (network; agent client)
// ---------------------------------------------------------------------------------------------

export interface ProposeTopUpArgs {
  /** Agent client: operator = hot, operator key = agent key. */
  client: Client;
  agentKey: PrivateKey;
  treasuryId: string | AccountId;
  hotId: string | AccountId;
  amountHbar: number;
  expirySec: number;
  memo: string;
  /** Persist in `schedules` (row written before submission). */
  db?: DB;
  /** Free-text reason stored in the row (e.g. the action that needs the funds). */
  reason?: string;
  /** Row id (e.g. the action id); default random UUID. */
  rowId?: string;
  nowMs?: number;
  /** Max fee for the ScheduleCreate in HBAR (default 5; observed ≈ 0.215). */
  maxFeeHbar?: number;
  /**
   * OWNER_SIGNING=auto (testnet only): the owner key also signs the ScheduleCreate. Signatures on the create apply to the
   * scheduled transfer, which then has both treasury signatures and executes at creation (waitForExpiry false). An
   * IDENTICAL_SCHEDULE_ALREADY_CREATED answer is co-signed with a ScheduleSign instead. The inner transfer is confirmed
   * with a receipt query of the scheduled transaction id and the row is marked executed.
   */
  ownerKey?: PrivateKey;
}

/** Result of an automatic owner co-sign (OWNER_SIGNING=auto). */
export interface AutoCosignResult {
  /** Inner transfer status: 'SUCCESS' when the treasury → hot transfer executed. */
  status: string;
  /** ScheduleSign tx id when the existing (identical) schedule had to be co-signed separately. */
  signTxId?: string;
  executedAtMs: number | null;
  error?: string;
}

/** Receipt status of the scheduled (inner) transaction, read from the network (no mirror lag). */
async function innerReceiptStatus(client: Client, scheduledTxId: string): Promise<string> {
  const rc = await new TransactionReceiptQuery().setTransactionId(TransactionId.fromString(scheduledTxId)).execute(client);
  return rc.status.toString();
}

/**
 * Owner co-sign of an existing schedule (OWNER_SIGNING=auto): ScheduleSign paid by the client operator (hot) and signed
 * by the owner key, then the inner transfer's receipt. Updates the `schedules` row when db/rowId are given.
 */
export async function autoCosignSchedule(args: { client: Client; ownerKey: PrivateKey; scheduleId: string; scheduledTxId: string; db?: DB; rowId?: string; maxFeeHbar?: number }): Promise<AutoCosignResult> {
  let signTxId: string | undefined;
  try {
    const tx = new ScheduleSignTransaction().setScheduleId(ScheduleId.fromString(args.scheduleId)).setMaxTransactionFee(new Hbar(args.maxFeeHbar ?? 2)).freezeWith(args.client);
    await tx.sign(args.ownerKey);
    const resp = await tx.execute(args.client);
    signTxId = resp.transactionId.toString();
    await resp.getReceipt(args.client);
  } catch (err) {
    const status = (err as SdkError)?.status?.toString();
    // Already executed (both signatures present) or already signed by the owner: read the inner receipt below.
    if (status !== 'SCHEDULE_ALREADY_EXECUTED' && status !== 'NO_NEW_VALID_SIGNATURES') {
      return { status: status ?? 'UNKNOWN', ...(signTxId ? { signTxId } : {}), executedAtMs: null, error: (err as Error)?.message?.slice(0, 200) ?? String(err) };
    }
  }
  return finishAutoCosign(args.client, args.scheduledTxId, args.db, args.rowId, signTxId);
}

async function finishAutoCosign(client: Client, scheduledTxId: string, db: DB | undefined, rowId: string | undefined, signTxId?: string): Promise<AutoCosignResult> {
  let status: string;
  try {
    status = await innerReceiptStatus(client, scheduledTxId);
  } catch (err) {
    return { status: 'UNKNOWN', ...(signTxId ? { signTxId } : {}), executedAtMs: null, error: `inner receipt: ${((err as Error)?.message ?? String(err)).slice(0, 200)}` };
  }
  const executedAtMs = status === 'SUCCESS' ? Date.now() : null;
  if (db && rowId) {
    try {
      updateScheduleRow(db, rowId, status === 'SUCCESS' ? { status: 'executed', executed_at: executedAtMs } : { status: 'inner_failed' });
    } catch {
      /* the network outcome stands; refreshScheduleRows reconciles the row later */
    }
  }
  return { status, ...(signTxId ? { signTxId } : {}), executedAtMs };
}

export interface ProposeTopUpResult {
  scheduleId: string;
  /** "0.0.hot@s.n?scheduled" — the id the inner transfer will carry. */
  scheduledTxId: string;
  /** The ScheduleCreate transaction id "0.0.hot@s.n". */
  txId: string;
  expiresAtSec: number;
  amountTinybar: bigint;
  /** True when the network answered IDENTICAL_SCHEDULE_ALREADY_CREATED and the existing schedule was returned. */
  identical: boolean;
  rowId?: string;
  hashscan: string;
  /** OWNER_SIGNING=auto: the owner co-sign outcome (inner transfer status). */
  autoCosigned?: AutoCosignResult;
}

export class ScheduleProposalError extends Error {
  constructor(
    readonly txId: string,
    readonly status: string,
    message: string,
  ) {
    super(message);
  }
}

type SdkError = { status?: { toString(): string }; message?: string; transactionReceipt?: { scheduleId?: { toString(): string } | null; scheduledTransactionId?: { toString(): string } | null } };

/**
 * Create the scheduled treasury → hot transfer, signed by the agent key.
 * Throws before submission on invalid input; after submission it throws `ScheduleProposalError`
 * (carrying the tx id, also persisted) when no schedule id can be obtained.
 */
export async function proposeTopUp(args: ProposeTopUpArgs): Promise<ProposeTopUpResult> {
  const hot = toAccount(args.hotId);
  const built = buildTopUpSchedule({
    treasuryId: args.treasuryId,
    hotId: hot,
    amountHbar: args.amountHbar,
    expirySec: args.expirySec,
    memo: args.memo,
    adminKey: args.agentKey.publicKey,
    ...(args.nowMs !== undefined ? { nowMs: args.nowMs } : {}),
  });
  const txIdObj = TransactionId.generate(hot); // payer of the ScheduleCreate = hot
  const txId = txIdObj.toString();
  const scheduledTxId = txIdObj.clone().setScheduled(true).toString();
  built.tx.setTransactionId(txIdObj).setMaxTransactionFee(new Hbar(args.maxFeeHbar ?? 5));
  built.tx.freezeWith(args.client);
  await built.tx.sign(args.agentKey); // 1 of the 2 treasury signatures (also the hot payer signature)
  if (args.ownerKey) await built.tx.sign(args.ownerKey); // OWNER_SIGNING=auto: 2 of 2 → executes at creation

  const rowId = args.db ? (args.rowId ?? randomUUID()) : undefined;
  if (args.db && rowId) {
    insertScheduleRow(args.db, {
      id: rowId,
      scheduled_tx_id: scheduledTxId,
      amount_hbar: Number(built.amountTinybar) / 1e8,
      expires_at: built.expiresAtSec * 1000,
      status: 'submitting',
      reason: args.reason ?? args.memo,
    });
  }
  const mark = (fields: Partial<Omit<ScheduleRow, 'id' | 'created_at'>>): void => {
    if (!args.db || !rowId) return;
    try {
      updateScheduleRow(args.db, rowId, fields);
    } catch {
      /* never lose the outcome because of a DB problem */
    }
  };

  let scheduleId: string | undefined;
  let finalScheduledTxId = scheduledTxId;
  let identical = false;
  try {
    const resp = await built.tx.execute(args.client);
    const rc = await resp.getReceipt(args.client);
    scheduleId = rc.scheduleId?.toString();
    if (rc.scheduledTransactionId) finalScheduledTxId = rc.scheduledTransactionId.toString();
  } catch (err) {
    const e = err as SdkError;
    const status = e?.status?.toString();
    if (status === 'IDENTICAL_SCHEDULE_ALREADY_CREATED' && e.transactionReceipt?.scheduleId) {
      identical = true;
      scheduleId = e.transactionReceipt.scheduleId.toString();
      const existing = e.transactionReceipt.scheduledTransactionId?.toString();
      if (existing) finalScheduledTxId = existing;
    } else if (status) {
      mark({ status: 'failed', reason: `${status}${args.reason ? ` | ${args.reason}` : ''}` });
      throw new ScheduleProposalError(txId, status, `ScheduleCreate ${txId} failed: ${status}`);
    } else {
      mark({ status: 'unknown', reason: `unknown outcome: ${(e?.message ?? String(err)).slice(0, 200)}` });
      throw new ScheduleProposalError(txId, 'UNKNOWN', `ScheduleCreate ${txId} outcome unknown (reconcile with reconcileProposal): ${e?.message ?? String(err)}`);
    }
  }
  if (!scheduleId) {
    mark({ status: 'unknown', reason: 'receipt carried no schedule id' });
    throw new ScheduleProposalError(txId, 'NO_SCHEDULE_ID', `ScheduleCreate ${txId}: receipt carried no schedule id`);
  }
  mark({ schedule_id: scheduleId, scheduled_tx_id: finalScheduledTxId, status: 'pending' });

  let autoCosigned: AutoCosignResult | undefined;
  if (args.ownerKey) {
    autoCosigned = identical
      ? await autoCosignSchedule({ client: args.client, ownerKey: args.ownerKey, scheduleId, scheduledTxId: finalScheduledTxId, ...(args.db ? { db: args.db } : {}), ...(rowId ? { rowId } : {}) })
      : await finishAutoCosign(args.client, finalScheduledTxId, args.db, rowId);
  }

  const out: ProposeTopUpResult = {
    scheduleId,
    scheduledTxId: finalScheduledTxId,
    txId,
    expiresAtSec: built.expiresAtSec,
    amountTinybar: built.amountTinybar,
    identical,
    hashscan: hashscanSchedule(scheduleId),
  };
  if (rowId) out.rowId = rowId;
  if (autoCosigned) out.autoCosigned = autoCosigned;
  return out;
}

/** Delete a pending schedule (admin key = agent key). Returns the receipt status instead of throwing on a status error. */
export async function deleteSchedule(
  client: Client,
  scheduleId: string,
  opts: { adminKey?: PrivateKey; db?: DB; reason?: string; maxFeeHbar?: number } = {},
): Promise<{ txId: string; status: string }> {
  const tx = new ScheduleDeleteTransaction().setScheduleId(ScheduleId.fromString(scheduleId)).setMaxTransactionFee(new Hbar(opts.maxFeeHbar ?? 2));
  tx.freezeWith(client);
  if (opts.adminKey) await tx.sign(opts.adminKey);
  const txId = tx.transactionId?.toString() ?? '?';
  let status = 'UNKNOWN';
  try {
    const rc = await (await tx.execute(client)).getReceipt(client);
    status = rc.status.toString();
  } catch (err) {
    const e = err as SdkError;
    status = e?.status?.toString() ?? 'UNKNOWN';
  }
  if (opts.db) {
    const row = getScheduleRow(opts.db, scheduleId);
    if (row) {
      const map: Record<string, ScheduleRowStatus> = { SUCCESS: 'deleted', SCHEDULE_ALREADY_DELETED: 'deleted', SCHEDULE_ALREADY_EXECUTED: 'executed' };
      const next = map[status];
      if (next) {
        try {
          updateScheduleRow(opts.db, row.id, { status: next, reason: opts.reason ?? row.reason ?? `ScheduleDelete ${status}` });
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { txId, status };
}

// ---------------------------------------------------------------------------------------------
// Mirror reads
// ---------------------------------------------------------------------------------------------

export interface MirrorSchedule {
  schedule_id: string;
  creator_account_id: string;
  payer_account_id: string;
  consensus_timestamp: string;
  executed_timestamp: string | null;
  expiration_time: string | null;
  deleted: boolean;
  wait_for_expiry?: boolean;
  memo?: string;
  admin_key?: { _type: string; key: string } | null;
  signatures?: Array<{ public_key_prefix: string; consensus_timestamp: string; type?: string }>;
  transaction_body?: string;
}

export interface ScheduleClassification {
  state: ScheduleState;
  /** Effective expiry, unix seconds (explicit expiration_time, else consensus + 1800 s). */
  expiresAtSec: number;
  executedAtSec?: number;
}

/** Pure: executed > deleted > expired > pending. */
export function classifySchedule(s: MirrorSchedule, nowSec: number): ScheduleClassification {
  const expiresAtSec = tsToSec(s.expiration_time) ?? (tsToSec(s.consensus_timestamp) ?? 0) + DEFAULT_NETWORK_EXPIRY_SEC;
  const executedAtSec = tsToSec(s.executed_timestamp);
  if (executedAtSec !== undefined) return { state: 'executed', expiresAtSec, executedAtSec };
  if (s.deleted) return { state: 'deleted', expiresAtSec };
  if (nowSec >= expiresAtSec) return { state: 'expired', expiresAtSec };
  return { state: 'pending', expiresAtSec };
}

export function getSchedule(mirror: MirrorGet, scheduleId: string): Promise<MirrorSchedule> {
  return mirror.get<MirrorSchedule>(`/schedules/${scheduleId}`);
}

/** 'pending' | 'executed' | 'deleted' | 'expired' from the mirror's /schedules/{id}. */
export async function scheduleStatus(mirror: MirrorGet, scheduleId: string, nowSec = Date.now() / 1000): Promise<ScheduleState> {
  return classifySchedule(await getSchedule(mirror, scheduleId), nowSec).state;
}

/** Pending schedules created by `accountId` (the hot account), newest first. */
export async function listPendingSchedules(mirror: MirrorGet, accountId: string, nowSec = Date.now() / 1000): Promise<Array<MirrorSchedule & ScheduleClassification>> {
  const r = await mirror.get<{ schedules: MirrorSchedule[] }>(`/schedules?account.id=${accountId}&order=desc&limit=100`);
  return (r.schedules ?? [])
    .map((s) => ({ ...s, ...classifySchedule(s, nowSec) }))
    .filter((s) => s.state === 'pending');
}

export interface ExecutionCheck {
  /** The inner (scheduled) transaction is visible on the mirror. */
  found: boolean;
  /** found && result === 'SUCCESS'. */
  success: boolean;
  result?: string;
  consensusTs?: string;
  transfers?: Array<{ account: string; amount: number }>;
}

interface MirrorTx {
  result: string;
  consensus_timestamp: string;
  scheduled?: boolean;
  name?: string;
  entity_id?: string | null;
  transfers?: Array<{ account: string; amount: number }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const is404 = (e: unknown): boolean => e instanceof HttpError && e.status === 404;

function toCheck(t: MirrorTx | undefined): ExecutionCheck {
  if (!t) return { found: false, success: false };
  const out: ExecutionCheck = { found: true, success: t.result === 'SUCCESS', result: t.result, consensusTs: t.consensus_timestamp };
  if (t.transfers) out.transfers = t.transfers;
  return out;
}

/**
 * Confirm the INNER transfer via /transactions/{id}?scheduled=true (ScheduleSign SUCCESS does not
 * mean the transfer succeeded). Polls up to `timeoutMs` (default: single attempt).
 */
export async function confirmExecution(mirror: MirrorGet, scheduledTxId: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<ExecutionCheck> {
  const deadline = Date.now() + (opts.timeoutMs ?? 0);
  for (;;) {
    try {
      const r = await mirror.get<{ transactions: MirrorTx[] }>(`/transactions/${mirrorTxId(scheduledTxId)}?scheduled=true`);
      const t = (r.transactions ?? []).find((x) => x.scheduled === true);
      if (t) return toCheck(t);
    } catch (e) {
      if (!is404(e)) throw e;
    }
    if (Date.now() >= deadline) return { found: false, success: false };
    await sleep(opts.pollMs ?? 1500);
  }
}

/** Inner execution result located by the schedule's executed_timestamp (no scheduled tx id needed). */
export async function innerExecutionForSchedule(mirror: MirrorGet, scheduleId: string): Promise<ExecutionCheck & { state: ScheduleState }> {
  const s = await getSchedule(mirror, scheduleId);
  const c = classifySchedule(s, Date.now() / 1000);
  if (c.state !== 'executed' || !s.executed_timestamp) return { found: false, success: false, state: c.state };
  try {
    const r = await mirror.get<{ transactions: MirrorTx[] }>(`/transactions?timestamp=${s.executed_timestamp}`);
    return { ...toCheck((r.transactions ?? []).find((x) => x.scheduled === true)), state: c.state };
  } catch (e) {
    if (is404(e)) return { found: false, success: false, state: c.state };
    throw e;
  }
}

/**
 * After an unknown ScheduleCreate outcome: look the create transaction up on the mirror.
 * Accepts the create tx id or the scheduled tx id (same account + valid start).
 */
export async function reconcileProposal(mirror: MirrorGet, txId: string): Promise<{ found: boolean; result?: string; scheduleId?: string }> {
  try {
    const r = await mirror.get<{ transactions: MirrorTx[] }>(`/transactions/${mirrorTxId(txId)}?nonce=0`);
    const t = (r.transactions ?? []).find((x) => !x.scheduled);
    if (!t) return { found: false };
    const out: { found: boolean; result?: string; scheduleId?: string } = { found: true, result: t.result };
    if (t.result === 'SUCCESS' && t.entity_id) out.scheduleId = t.entity_id;
    return out;
  } catch (e) {
    if (is404(e)) return { found: false };
    throw e;
  }
}

/**
 * Bring open `schedules` rows up to date from the mirror (worker / dashboard).
 * 'executed' is only set once the inner transfer is confirmed SUCCESS; a failed inner transfer
 * becomes 'inner_failed'. Rows without a schedule id are reconciled from their create tx id.
 */
export async function refreshScheduleRows(db: DB, mirror: MirrorGet, nowSec = Date.now() / 1000): Promise<Array<{ id: string; scheduleId: string | null; status: ScheduleRowStatus }>> {
  const rows = listScheduleRows(db, ['submitting', 'unknown', 'pending']);
  const out: Array<{ id: string; scheduleId: string | null; status: ScheduleRowStatus }> = [];
  for (const row of rows) {
    let scheduleId = row.schedule_id;
    let status = (row.status ?? 'unknown') as ScheduleRowStatus;
    if (!scheduleId && row.scheduled_tx_id) {
      const rec = await reconcileProposal(mirror, row.scheduled_tx_id);
      if (rec.found && rec.scheduleId) {
        scheduleId = rec.scheduleId;
        status = 'pending';
        updateScheduleRow(db, row.id, { schedule_id: scheduleId, status });
      } else if (rec.found) {
        status = 'failed';
        updateScheduleRow(db, row.id, { status, reason: `ScheduleCreate ${rec.result ?? 'failed'}` });
      } else {
        // Not on the mirror: once the transaction's valid window (validStart + 180 s) plus a margin
        // has passed it can never reach consensus, so the proposal is closed (never resubmitted).
        const validStart = Number(/@(\d+)\./.exec(row.scheduled_tx_id)?.[1]);
        if (Number.isFinite(validStart) && nowSec > validStart + TX_VALID_WINDOW_SEC + TX_SETTLE_MARGIN_SEC) {
          status = 'failed';
          updateScheduleRow(db, row.id, { status, reason: 'ScheduleCreate never reached consensus (not on mirror after its valid window)' });
        }
      }
    }
    if (scheduleId && status === 'pending') {
      const s = await getSchedule(mirror, scheduleId);
      const c = classifySchedule(s, nowSec);
      if (c.state === 'executed') {
        const inner = row.scheduled_tx_id ? await confirmExecution(mirror, row.scheduled_tx_id) : await innerExecutionForSchedule(mirror, scheduleId);
        if (inner.found) {
          status = inner.success ? 'executed' : 'inner_failed';
          const executedAt = c.executedAtSec !== undefined ? Math.round(c.executedAtSec * 1000) : null;
          updateScheduleRow(db, row.id, { status, executed_at: executedAt, ...(inner.success ? {} : { reason: `inner transfer ${inner.result ?? 'failed'}` }) });
        }
      } else if (c.state === 'deleted' || c.state === 'expired') {
        status = c.state;
        updateScheduleRow(db, row.id, { status });
      }
    }
    out.push({ id: row.id, scheduleId, status });
  }
  return out;
}
