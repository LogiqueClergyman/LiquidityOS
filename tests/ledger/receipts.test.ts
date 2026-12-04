import Database from 'better-sqlite3';
import { AccountId, Client, PrivateKey, Timestamp, TransactionId } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildReceipt,
  buildReceiptSubmitTx,
  computeDecisionHash,
  fetchReceipt,
  publishReceipt,
  RECEIPT_MAX_BYTES,
  ReceiptTooLargeError,
  roundReceiptNumber,
  verifyReceiptHash,
  type Receipt,
  type ReceiptFields,
} from '../../src/ledger/receipts.ts';
import { canonicalJson, sha256Hex } from '../../src/lib/hash.ts';
import { HttpError } from '../../src/lib/http.ts';
import { migrate } from '../../src/store/db.ts';

const H = (s: string) => sha256Hex(s);

const fields = (over: Partial<ReceiptFields> = {}): ReceiptFields => ({
  ts: 1_796_421_379,
  cycle: 42,
  snapshotHash: H('snapshot'),
  engineVersion: 'engine-0.1.0',
  seed: H('engine-0.1.0|snapshot'),
  candidateSetHash: H('candidates'),
  chosen: 'V2_W5_F100',
  scoreChosen: 1.234567891,
  scoreHold: 0,
  policy: 'PASS',
  txIds: ['0.0.11735398@1796421387.053986241', '0.0.11735398@1796421394.827730898'],
  model: 'claude-sonnet-5-5',
  promptHash: H('prompt'),
  outputHash: H('output'),
  bookNavUsd: 2001.123456,
  ...over,
});

/** Fake mirror: path → response (or HttpError 404). */
function fakeMirror(routes: Record<string, unknown>) {
  return {
    async get<T = unknown>(path: string): Promise<T> {
      if (!(path in routes)) throw new HttpError(404, path, 'not found');
      return routes[path] as T;
    },
  };
}

describe('buildReceipt', () => {
  it('produces canonical JSON with sorted keys and the PRD §7 fields', () => {
    const { receipt, json, bytes } = buildReceipt(fields());
    expect(json).toBe(canonicalJson(receipt));
    expect(Object.keys(JSON.parse(json))).toEqual([...Object.keys(receipt)].sort());
    expect(Object.keys(receipt).sort()).toEqual(
      ['bookNavUsd', 'candidateSetHash', 'chosen', 'cycle', 'decisionHash', 'engineVersion', 'model', 'outputHash', 'policy', 'promptHash', 'scoreChosen', 'scoreHold', 'seed', 'snapshotHash', 'ts', 'txIds', 'v'].sort(),
    );
    expect(receipt.v).toBe(1);
    expect(bytes).toBe(Buffer.byteLength(json, 'utf8'));
    expect(bytes).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
    expect(json).not.toMatch(/\s/);
  });

  it('decisionHash = sha256(canonical JSON without decisionHash)', () => {
    const { receipt } = buildReceipt(fields());
    const { decisionHash, ...body } = receipt;
    expect(decisionHash).toBe(sha256Hex(canonicalJson(body)));
    expect(computeDecisionHash(receipt)).toBe(decisionHash);
    expect(decisionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash and JSON are stable under key order', () => {
    const f = fields();
    const reversed = Object.fromEntries(Object.entries(f).reverse()) as unknown as ReceiptFields;
    const a = buildReceipt(f);
    const b = buildReceipt(reversed);
    expect(b.json).toBe(a.json);
    expect(b.receipt.decisionHash).toBe(a.receipt.decisionHash);
    // And any field change changes the hash.
    expect(buildReceipt(fields({ cycle: 43 })).receipt.decisionHash).not.toBe(a.receipt.decisionHash);
  });

  it('rounds non-integer numbers to 6 significant digits; non-finite → null', () => {
    const { receipt } = buildReceipt(fields({ scoreChosen: 1.234567891, scoreHold: -0.000123456789, bookNavUsd: 2001.123456 }));
    expect(receipt.scoreChosen).toBe(1.23457);
    expect(receipt.scoreHold).toBe(-0.000123457);
    expect(receipt.bookNavUsd).toBe(2001.12);
    expect(buildReceipt(fields({ scoreChosen: Number.NEGATIVE_INFINITY, bookNavUsd: Number.NaN })).receipt).toMatchObject({ scoreChosen: null, bookNavUsd: null });
    expect(roundReceiptNumber(-0)).toBe(0);
    expect(roundReceiptNumber(1_796_421_379)).toBe(1_796_421_379);
    // Idempotent: verify can re-apply the rule to recomputed engine scores.
    expect(roundReceiptNumber(roundReceiptNumber(Math.PI))).toBe(roundReceiptNumber(Math.PI));
  });

  it('a HOLD / rejection receipt without LLM call or transactions is valid', () => {
    const r = buildReceipt(fields({ chosen: 'HOLD', policy: 'REJECT:COOLDOWN,LOW_GAS', txIds: [], model: '', promptHash: '', outputHash: '', scoreChosen: 0 }));
    expect(r.receipt.policy).toBe('REJECT:COOLDOWN,LOW_GAS');
    expect(verifyReceiptHash(r.receipt)).toBe(true);
  });

  it('enforces the 1000-byte limit (throws when transaction ids do not fit)', () => {
    const many = Array.from({ length: 12 }, (_, i) => `0.0.11735398@17964213${String(i).padStart(2, '0')}.053986241`);
    expect(() => buildReceipt(fields({ txIds: many }))).toThrow(ReceiptTooLargeError);
    const fit = buildReceipt(fields({ txIds: many.slice(0, 7) }));
    expect(fit.bytes).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
  });

  it('shortens a long REJECT reason to fit instead of failing', () => {
    const long = `REJECT:${'X'.repeat(230)}`;
    const txIds = Array.from({ length: 7 }, (_, i) => `0.0.11735398@17964213${i}0.053986241`);
    const r = buildReceipt(fields({ policy: long, txIds }));
    expect(r.bytes).toBeLessThanOrEqual(RECEIPT_MAX_BYTES);
    expect(r.receipt.policy.startsWith('REJECT:XXX')).toBe(true);
    expect(r.receipt.policy.endsWith('~')).toBe(true);
    expect(verifyReceiptHash(r.receipt)).toBe(true);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const r = buildReceipt(fields({ chosen: 'é'.repeat(64) }));
    expect(r.bytes).toBe(Buffer.byteLength(r.json, 'utf8'));
    expect(r.bytes).toBeGreaterThan(r.json.length);
  });

  it('rejects invalid fields', () => {
    expect(() => buildReceipt(fields({ policy: 'OK' }))).toThrow();
    expect(() => buildReceipt(fields({ ts: 1.5 }))).toThrow();
    expect(() => buildReceipt(fields({ ts: 1_796_421_379_000 }))).toThrow(); // milliseconds, not seconds
    expect(() => buildReceipt(fields({ cycle: -1 }))).toThrow();
    expect(() => buildReceipt(fields({ txIds: ['x'.repeat(65)] }))).toThrow();
  });
});

describe('verifyReceiptHash', () => {
  it('accepts an untouched receipt (also after a JSON round trip)', () => {
    const { receipt, json } = buildReceipt(fields());
    expect(verifyReceiptHash(receipt)).toBe(true);
    expect(verifyReceiptHash(JSON.parse(json) as Receipt)).toBe(true);
  });

  it('detects tampering with any field or with the hash', () => {
    const { receipt } = buildReceipt(fields());
    expect(verifyReceiptHash({ ...receipt, scoreChosen: 9.99 })).toBe(false);
    expect(verifyReceiptHash({ ...receipt, chosen: 'V2_W2_F100' })).toBe(false);
    expect(verifyReceiptHash({ ...receipt, txIds: [...receipt.txIds, '0.0.1@1.1'] })).toBe(false);
    expect(verifyReceiptHash({ ...receipt, extra: 1 } as unknown as Receipt)).toBe(false);
    expect(verifyReceiptHash({ ...receipt, decisionHash: H('forged') })).toBe(false);
    expect(verifyReceiptHash({ ...receipt, decisionHash: 'not-a-hash' })).toBe(false);
  });
});

describe('fetchReceipt (offline mirror)', () => {
  const topic = '0.0.11735401';
  const msg = (json: string, extra: Record<string, unknown> = {}) => ({
    consensus_timestamp: '1796421400.123456789',
    message: Buffer.from(json, 'utf8').toString('base64'),
    payer_account_id: '0.0.11735398',
    running_hash: 'abc',
    sequence_number: 7,
    topic_id: topic,
    chunk_info: { number: 1, total: 1 },
    ...extra,
  });

  it('decodes base64, schema-checks and verifies the hash; returns payer and consensus time', async () => {
    const { json, receipt } = buildReceipt(fields());
    const mirror = fakeMirror({ [`/topics/${topic}/messages/7`]: msg(json) });
    const r = await fetchReceipt(mirror, topic, 7);
    expect(r.receipt).toEqual(receipt);
    expect(r.json).toBe(json);
    expect(r.payer).toBe('0.0.11735398');
    expect(r.consensusTs).toBe('1796421400.123456789');
    expect(r.sequenceNumber).toBe(7);
    expect(r.hashValid).toBe(true);
    expect(r.canonical).toBe(true);
  });

  it('flags a tampered message', async () => {
    const { receipt } = buildReceipt(fields());
    const tampered = canonicalJson({ ...receipt, scoreChosen: 99 });
    const r = await fetchReceipt(fakeMirror({ [`/topics/${topic}/messages/8`]: msg(tampered, { sequence_number: 8 }) }), topic, 8);
    expect(r.hashValid).toBe(false);
  });

  it('flags non-canonical serialization', async () => {
    const { receipt } = buildReceipt(fields());
    const pretty = JSON.stringify(receipt, null, 1);
    const r = await fetchReceipt(fakeMirror({ [`/topics/${topic}/messages/9`]: msg(pretty) }), topic, 9);
    expect(r.hashValid).toBe(true);
    expect(r.canonical).toBe(false);
  });

  it('rejects multi-chunk, non-JSON and non-receipt messages', async () => {
    const { json } = buildReceipt(fields());
    await expect(fetchReceipt(fakeMirror({ [`/topics/${topic}/messages/1`]: msg(json, { chunk_info: { number: 1, total: 2 } }) }), topic, 1)).rejects.toThrow(/single-chunk/);
    await expect(fetchReceipt(fakeMirror({ [`/topics/${topic}/messages/2`]: msg('hello') }), topic, 2)).rejects.toThrow(/not JSON/);
    await expect(fetchReceipt(fakeMirror({ [`/topics/${topic}/messages/3`]: msg('{"v":2}') }), topic, 3)).rejects.toThrow(/not a v1 decision receipt/);
  });
});

describe('publishReceipt pre-submission validation (no network)', () => {
  const client = Client.forTestnet(); // no operator, never used for a request
  afterAll(() => client.close());

  it('refuses oversize, tampered or non-canonical receipts before touching the network', async () => {
    const { receipt, json } = buildReceipt(fields());
    await expect(publishReceipt(client, '0.0.11735401', 'x'.repeat(RECEIPT_MAX_BYTES + 1))).rejects.toThrow(ReceiptTooLargeError);
    await expect(publishReceipt(client, '0.0.11735401', canonicalJson({ ...receipt, cycle: 1 }))).rejects.toThrow(/decisionHash/);
    await expect(publishReceipt(client, '0.0.11735401', JSON.stringify(receipt, null, 1))).rejects.toThrow(/canonical/);
    await expect(publishReceipt(client, '0.0.11735401', '{}')).rejects.toThrow(/not a valid v1 receipt/);
    // A valid receipt still needs an operator (hot account) to pay and sign.
    await expect(publishReceipt(client, '0.0.11735401', json)).rejects.toThrow(/operator/);
  });
});

describe('buildReceiptSubmitTx (offline wire check)', () => {
  it('one chunk, exact canonical bytes, pre-set tx id, signed by the submit key', async () => {
    const agentKey = PrivateKey.generateECDSA();
    const { json } = buildReceipt(fields());
    const txId = TransactionId.withValidStart(AccountId.fromString('0.0.11735398'), new Timestamp(1_796_421_379, 7));
    const tx = buildReceiptSubmitTx('0.0.11735401', json, txId);
    tx.setNodeAccountIds([new AccountId(3)]).freeze();
    await tx.sign(agentKey);
    const list = proto.TransactionList.decode(tx.toBytes());
    expect(list.transactionList).toHaveLength(1); // one node × one chunk
    const signed = proto.SignedTransaction.decode(list.transactionList[0]!.signedTransactionBytes!);
    const body = proto.TransactionBody.decode(signed.bodyBytes!);
    const sub = body.consensusSubmitMessage!;
    expect(Buffer.from(sub.message!).toString('utf8')).toBe(json);
    expect(sub.topicID?.topicNum?.toString()).toBe('11735401');
    expect(sub.chunkInfo?.total).toBe(1);
    expect(body.transactionID?.transactionValidStart?.seconds?.toString()).toBe('1796421379');
    expect(body.transactionFee?.toString()).toBe('100000000'); // 1 HBAR cap
    expect(Buffer.from(signed.sigMap!.sigPair![0]!.pubKeyPrefix!).toString('hex')).toBe(agentKey.publicKey.toStringRaw());
  });

  it('maxChunks = 1 refuses to chunk an oversized message at freeze', () => {
    const txId = TransactionId.withValidStart(AccountId.fromString('0.0.11735398'), new Timestamp(1_796_421_379, 7));
    const tx = buildReceiptSubmitTx('0.0.11735401', 'x'.repeat(1025), txId);
    expect(() => tx.setNodeAccountIds([new AccountId(3)]).freeze()).toThrow(/too long for 1 chunks/);
  });
});

describe('migration #4', () => {
  it('creates receipts and schedules tables', () => {
    const db = new Database(':memory:');
    migrate(db);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; notnull: number }>).map((c) => c.name);
    expect(cols('receipts')).toEqual(['id', 'created_at', 'cycle', 'decision_id', 'topic_id', 'sequence', 'tx_id', 'json', 'decision_hash', 'status']);
    expect(cols('schedules')).toEqual(['id', 'created_at', 'schedule_id', 'scheduled_tx_id', 'amount_hbar', 'expires_at', 'status', 'executed_at', 'reason']);
    const v = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(v.version).toBeGreaterThanOrEqual(4);
  });
});
