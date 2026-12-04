/**
 * HCS decision receipts (PRD §7, research/02 §8 and §14.5).
 *
 * Rules:
 *  - canonical JSON (keys sorted recursively, no whitespace) — `canonicalJson` from lib/hash;
 *  - decisionHash = sha256(canonical JSON of the receipt WITHOUT decisionHash);
 *  - ≤ 1000 UTF-8 bytes so it is exactly one HCS chunk (submit uses maxChunks = 1);
 *  - one receipt every cycle, including HOLD and policy rejections;
 *  - only the agent key (topic submit key) can publish.
 *
 * Number normalization (always applied, so `verify` can reproduce it): non-integer numbers are
 * rounded to 6 significant digits (`roundReceiptNumber`); non-finite numbers become null.
 * If a receipt is still too large, the policy reason text is shortened (marked with "~");
 * if that is not enough, `buildReceipt` throws `ReceiptTooLargeError`.
 */
import { Hbar, TopicId, TopicMessageSubmitTransaction, TransactionId, type Client, type PrivateKey } from '@hiero-ledger/sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import { HttpError } from '../lib/http.ts';
import type { MirrorClient } from '../lib/mirror.ts';
import type { DB } from '../store/db.ts';

export const RECEIPT_VERSION = 1 as const;
export const RECEIPT_MAX_BYTES = 1000;
/** Significant digits kept for non-integer numbers in a receipt. */
export const RECEIPT_SIG_DIGITS = 6;

/** Field caps applied before hashing (deterministic, independent of the total size). */
const CAP = { chosen: 64, model: 64, engineVersion: 64, policy: 240, hash: 128, txId: 64 } as const;

export interface Receipt {
  v: 1;
  /** Decision time, unix seconds. */
  ts: number;
  cycle: number;
  snapshotHash: string;
  engineVersion: string;
  seed: string;
  candidateSetHash: string;
  /** Chosen candidate id (the HOLD id on HOLD / rejection). */
  chosen: string;
  scoreChosen: number | null;
  scoreHold: number | null;
  /** "PASS" or "REJECT:<codes>" (see policy/gate.ts formatPolicy). */
  policy: string;
  /** Transactions executed for this decision (SDK "0.0.x@s.n" or mirror "0.0.x-s-n" form). */
  txIds: string[];
  model: string;
  promptHash: string;
  outputHash: string;
  bookNavUsd: number | null;
  decisionHash: string;
}

/** Inputs to `buildReceipt` (v and decisionHash are computed). Scores/NAV may be any number. */
export interface ReceiptFields {
  ts: number;
  cycle: number;
  snapshotHash: string;
  engineVersion: string;
  seed: string;
  candidateSetHash: string;
  chosen: string;
  scoreChosen: number | null;
  scoreHold: number | null;
  policy: string;
  txIds: readonly string[];
  model: string;
  promptHash: string;
  outputHash: string;
  bookNavUsd: number | null;
}

export interface BuiltReceipt {
  receipt: Receipt;
  /** Canonical JSON, exactly what is submitted to HCS. */
  json: string;
  /** UTF-8 byte length of `json` (≤ RECEIPT_MAX_BYTES). */
  bytes: number;
}

export class ReceiptTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`receipt is ${bytes} bytes (UTF-8), above the ${RECEIPT_MAX_BYTES}-byte single-chunk limit`);
  }
}

/** Unix seconds (a millisecond value would exceed the bound and is rejected). */
const unixSeconds = z.number().int().nonnegative().max(99_999_999_999);
const hashStr = z.string().max(CAP.hash);
const num = z.number().nullable();

/** Strict schema of a published v1 receipt (used when reading receipts back from the mirror). */
export const ReceiptSchema = z.strictObject({
  v: z.literal(1),
  ts: unixSeconds,
  cycle: z.number().int().nonnegative(),
  snapshotHash: hashStr,
  engineVersion: z.string().max(CAP.engineVersion),
  seed: hashStr,
  candidateSetHash: hashStr,
  chosen: z.string().max(CAP.chosen),
  scoreChosen: num,
  scoreHold: num,
  policy: z.string().regex(/^(PASS|REJECT:.*)$/s, 'policy must be "PASS" or "REJECT:<reason>"').max(CAP.policy),
  txIds: z.array(z.string().max(CAP.txId)),
  model: z.string().max(CAP.model),
  promptHash: hashStr,
  outputHash: hashStr,
  bookNavUsd: num,
  decisionHash: z.string().regex(/^[0-9a-f]{64}$/),
});

const FieldsSchema = z.object({
  ts: unixSeconds,
  cycle: z.number().int().nonnegative(),
  snapshotHash: z.string(),
  engineVersion: z.string(),
  seed: z.string(),
  candidateSetHash: z.string(),
  chosen: z.string(),
  scoreChosen: z.number().nullable(),
  scoreHold: z.number().nullable(),
  policy: z.string().regex(/^(PASS|REJECT:.*)$/s, 'policy must be "PASS" or "REJECT:<reason>"'),
  txIds: z.array(z.string()),
  model: z.string(),
  promptHash: z.string(),
  outputHash: z.string(),
  bookNavUsd: z.number().nullable(),
});

// ---------------------------------------------------------------------------------------------
// Build / hash / verify
// ---------------------------------------------------------------------------------------------

/** Round to RECEIPT_SIG_DIGITS significant digits; integers unchanged; non-finite → null; −0 → 0. */
export function roundReceiptNumber(x: number | null | undefined): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  if (Number.isInteger(x)) return x === 0 ? 0 : x;
  const r = Number(x.toPrecision(RECEIPT_SIG_DIGITS));
  return r === 0 ? 0 : r;
}

const utf8Len = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Truncate to at most `max` UTF-16 units without splitting a surrogate pair. */
function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** sha256 of the canonical JSON of the receipt without `decisionHash`. */
export function computeDecisionHash(receipt: Omit<Receipt, 'decisionHash'> | Record<string, unknown>): string {
  const { decisionHash: _omit, ...body } = receipt as Record<string, unknown>;
  return sha256Hex(canonicalJson(body));
}

function assemble(body: Omit<Receipt, 'decisionHash'>): BuiltReceipt {
  const decisionHash = computeDecisionHash(body);
  const receipt: Receipt = { ...body, decisionHash };
  const json = canonicalJson(receipt);
  return { receipt, json, bytes: utf8Len(json) };
}

/**
 * Build a receipt: validate, normalize numbers, cap string fields, hash, serialize.
 * Throws on invalid fields or when the result cannot fit in RECEIPT_MAX_BYTES.
 */
export function buildReceipt(fields: ReceiptFields): BuiltReceipt {
  const f = FieldsSchema.parse({
    ...fields,
    // Non-finite scores/NAV (e.g. an infeasible candidate) become null rather than failing the cycle's receipt.
    scoreChosen: roundReceiptNumber(fields.scoreChosen),
    scoreHold: roundReceiptNumber(fields.scoreHold),
    bookNavUsd: roundReceiptNumber(fields.bookNavUsd),
    txIds: [...fields.txIds],
  });
  for (const id of f.txIds) if (id.length > CAP.txId) throw new Error(`receipt txId too long: ${id.slice(0, 80)}`);
  const body: Omit<Receipt, 'decisionHash'> = {
    v: RECEIPT_VERSION,
    ts: f.ts,
    cycle: f.cycle,
    snapshotHash: cap(f.snapshotHash, CAP.hash),
    engineVersion: cap(f.engineVersion, CAP.engineVersion),
    seed: cap(f.seed, CAP.hash),
    candidateSetHash: cap(f.candidateSetHash, CAP.hash),
    chosen: cap(f.chosen, CAP.chosen),
    scoreChosen: roundReceiptNumber(f.scoreChosen),
    scoreHold: roundReceiptNumber(f.scoreHold),
    policy: cap(f.policy, CAP.policy),
    txIds: f.txIds,
    model: cap(f.model, CAP.model),
    promptHash: cap(f.promptHash, CAP.hash),
    outputHash: cap(f.outputHash, CAP.hash),
    bookNavUsd: roundReceiptNumber(f.bookNavUsd),
  };

  let built = assemble(body);
  // Too large: shorten the free-text part of a REJECT policy ("REJECT:" prefix is kept).
  const prefix = 'REJECT:';
  for (let i = 0; i < 8 && built.bytes > RECEIPT_MAX_BYTES && body.policy.startsWith(prefix) && body.policy.length > prefix.length + 1; i += 1) {
    const excess = built.bytes - RECEIPT_MAX_BYTES;
    const keep = Math.max(prefix.length, body.policy.length - excess - 1);
    body.policy = `${cap(body.policy.replace(/~$/, ''), keep)}~`;
    built = assemble(body);
  }
  if (built.bytes > RECEIPT_MAX_BYTES) throw new ReceiptTooLargeError(built.bytes);
  return built;
}

/** True when `decisionHash` matches the canonical hash of the other fields. */
export function verifyReceiptHash(receipt: Receipt | Record<string, unknown>): boolean {
  const claimed = (receipt as Record<string, unknown>).decisionHash;
  if (typeof claimed !== 'string' || !/^[0-9a-f]{64}$/.test(claimed)) return false;
  return computeDecisionHash(receipt) === claimed;
}

// ---------------------------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------------------------

type MirrorGet = Pick<MirrorClient, 'get'>;

export interface PublishOptions {
  /** Persist the attempt in `receipts` (row written BEFORE submission). */
  db?: DB;
  decisionId?: string;
  /** Extra signer when the client operator is not the topic submit key (normally operator = hot = agent key). */
  submitKey?: PrivateKey;
  /** When given, wait for the message on the mirror to read its consensus timestamp (and to reconcile unknown outcomes). */
  mirror?: MirrorGet;
  /** How long to poll the mirror (default 10 s; 0 = single attempt). */
  waitMs?: number;
  /** Max transaction fee in HBAR (default 1; observed ≈ 0.0053). */
  maxFeeHbar?: number;
}

export interface PublishResult {
  /** DB row id when `db` was given. */
  id?: string;
  topicId: string;
  /** SDK form "0.0.x@s.n". */
  txId: string;
  status: 'published' | 'failed' | 'unknown';
  sequenceNumber?: number;
  /** Mirror consensus timestamp "seconds.nanos" (when the mirror was polled successfully). */
  consensusTs?: string;
  error?: string;
}

/** "0.0.x@s.n[?scheduled][/nonce]" → "0.0.x-s-nnnnnnnnn" (mirror path form). */
function mirrorTxId(txId: string): string {
  const base = txId.replace(/\?scheduled.*$/, '').replace(/\/\d+$/, '');
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(base);
  if (!m) return base;
  return `${m[1]}-${m[2]}-${(m[3] ?? '').padStart(9, '0')}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const is404 = (e: unknown): boolean => e instanceof HttpError && e.status === 404;

interface MirrorTopicMessage {
  consensus_timestamp: string;
  message: string;
  payer_account_id: string;
  running_hash?: string;
  sequence_number: number;
  topic_id?: string;
  chunk_info?: { initial_transaction_id?: unknown; number?: number; total?: number } | null;
}

/**
 * The unfrozen HCS submit transaction for a receipt: single chunk (maxChunks = 1, so an oversize
 * message fails at freeze instead of being silently chunked), pre-set transaction id, explicit fee.
 */
export function buildReceiptSubmitTx(topicId: string, json: string, txId: TransactionId, maxFeeHbar = 1): TopicMessageSubmitTransaction {
  return new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId))
    .setMessage(json)
    .setMaxChunks(1)
    .setTransactionId(txId)
    .setMaxTransactionFee(new Hbar(maxFeeHbar));
}

/**
 * Submit a receipt to the topic (single chunk). Validates before submission (throws on an
 * invalid / oversized receipt or a client without operator). After submission it NEVER throws:
 * the outcome, including the pre-generated transaction id, is returned and persisted.
 */
export async function publishReceipt(client: Client, topicId: string, json: string, opts: PublishOptions = {}): Promise<PublishResult> {
  // ---- pre-submission validation (may throw) ----
  const bytes = utf8Len(json);
  if (bytes > RECEIPT_MAX_BYTES) throw new ReceiptTooLargeError(bytes);
  let parsed: Receipt;
  try {
    parsed = ReceiptSchema.parse(JSON.parse(json));
  } catch (e) {
    throw new Error(`refusing to publish: not a valid v1 receipt (${e instanceof Error ? e.message.slice(0, 200) : String(e)})`);
  }
  if (!verifyReceiptHash(parsed)) throw new Error('refusing to publish: decisionHash does not match the receipt');
  if (canonicalJson(parsed) !== json) throw new Error('refusing to publish: receipt JSON is not canonical');
  const operator = client.operatorAccountId;
  if (!operator) throw new Error('publishReceipt: client has no operator (the hot account pays and signs)');

  const topic = TopicId.fromString(topicId);
  const txIdObj = TransactionId.generate(operator);
  const txId = txIdObj.toString();
  const tx = buildReceiptSubmitTx(topic.toString(), json, txIdObj, opts.maxFeeHbar);
  tx.freezeWith(client);
  if (opts.submitKey) await tx.sign(opts.submitKey);

  const id = opts.db ? randomUUID() : undefined;
  if (opts.db && id) {
    opts.db
      .prepare(
        `INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'submitting')`,
      )
      .run(id, Date.now(), parsed.cycle, opts.decisionId ?? null, topic.toString(), txId, json, parsed.decisionHash);
  }

  // ---- submission and after: never throw ----
  const result: PublishResult = { topicId: topic.toString(), txId, status: 'unknown' };
  if (id) result.id = id;
  try {
    const resp = await tx.execute(client);
    const rc = await resp.getReceipt(client);
    result.status = 'published';
    if (rc.topicSequenceNumber != null) result.sequenceNumber = Number(rc.topicSequenceNumber.toString());
  } catch (err) {
    const e = err as { status?: { toString(): string }; message?: string };
    if (e?.status) {
      result.status = 'failed';
      result.error = e.status.toString();
    } else {
      result.status = 'unknown';
      result.error = (e?.message ?? String(err)).slice(0, 300);
    }
  }

  if (opts.mirror) {
    try {
      await reconcileFromMirror(opts.mirror, result, opts.waitMs ?? 10_000);
    } catch (e) {
      result.error = result.error ?? `mirror: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`;
    }
  }

  if (opts.db && id) {
    try {
      opts.db
        .prepare('UPDATE receipts SET status = ?, sequence = ? WHERE id = ?')
        .run(result.status, result.sequenceNumber ?? null, id);
    } catch {
      /* the row already holds the tx id; never throw after submission */
    }
  }
  return result;
}

/** Fill consensusTs (and, for unknown outcomes, status + sequence) from the mirror. */
async function reconcileFromMirror(mirror: MirrorGet, result: PublishResult, waitMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    if (result.status === 'published' && result.sequenceNumber !== undefined) {
      try {
        const m = await mirror.get<MirrorTopicMessage>(`/topics/${result.topicId}/messages/${result.sequenceNumber}`);
        result.consensusTs = m.consensus_timestamp;
        return;
      } catch (e) {
        if (!is404(e)) throw e;
      }
    } else if (result.status === 'unknown') {
      try {
        const r = await mirror.get<{ transactions: Array<{ result: string; consensus_timestamp: string; scheduled?: boolean }> }>(
          `/transactions/${mirrorTxId(result.txId)}?nonce=0`,
        );
        const t = r.transactions.find((x) => !x.scheduled) ?? r.transactions[0];
        if (t) {
          if (t.result !== 'SUCCESS') {
            result.status = 'failed';
            result.error = t.result;
            return;
          }
          result.status = 'published';
          result.consensusTs = t.consensus_timestamp;
          const msgs = await mirror.get<{ messages: MirrorTopicMessage[] }>(`/topics/${result.topicId}/messages?timestamp=${t.consensus_timestamp}`);
          const m = msgs.messages[0];
          if (m) result.sequenceNumber = m.sequence_number;
          return;
        }
      } catch (e) {
        if (!is404(e)) throw e;
      }
    } else {
      return; // failed, or published without a sequence number: nothing to look up
    }
    if (Date.now() >= deadline) return;
    await sleep(1500);
  }
}

// ---------------------------------------------------------------------------------------------
// Fetch (verify path)
// ---------------------------------------------------------------------------------------------

export interface FetchedReceipt {
  receipt: Receipt;
  /** Exact message text as published. */
  json: string;
  topicId: string;
  sequenceNumber: number;
  /** Account that paid for (and, via the submit key, authored) the message — should be the hot account. */
  payer: string;
  consensusTs: string;
  runningHash?: string;
  /** decisionHash matches the content. */
  hashValid: boolean;
  /** The message is the canonical serialization of its content. */
  canonical: boolean;
}

/** Read one receipt from the mirror: /topics/{id}/messages/{seq}, base64-decoded and schema-checked. */
export async function fetchReceipt(mirror: MirrorGet, topicId: string, seq: number): Promise<FetchedReceipt> {
  const m = await mirror.get<MirrorTopicMessage>(`/topics/${topicId}/messages/${seq}`);
  if (m.chunk_info && (m.chunk_info.total ?? 1) > 1) {
    throw new Error(`topic ${topicId} #${seq} is chunk ${m.chunk_info.number ?? '?'}/${m.chunk_info.total}; receipts must be single-chunk`);
  }
  const json = Buffer.from(m.message, 'base64').toString('utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error(`topic ${topicId} #${seq} is not JSON`);
  }
  const parsed = ReceiptSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`topic ${topicId} #${seq} is not a v1 decision receipt: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const out: FetchedReceipt = {
    receipt: parsed.data,
    json,
    topicId: m.topic_id ?? topicId,
    sequenceNumber: m.sequence_number,
    payer: m.payer_account_id,
    consensusTs: m.consensus_timestamp,
    hashValid: verifyReceiptHash(raw as Record<string, unknown>),
    canonical: canonicalJson(raw) === json,
  };
  if (m.running_hash) out.runningHash = m.running_hash;
  return out;
}
