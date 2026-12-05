/**
 * HCS decision receipts v2 — agent mode (research/17 §6). Same rules as v1 (src/ledger/receipts.ts): canonical JSON
 * (keys sorted, no whitespace), decisionHash = sha256(canonical JSON without decisionHash), ≤ 1,000 UTF-8 bytes (one
 * HCS chunk), one receipt per decision cycle (sessions, rule fires and untriggered hourly cycles alike), numbers
 * normalized with `roundReceiptNumber` (6 significant digits, non-finite → null).
 *
 *   { v: 2, ts, cycle, session, snapshotHash, engineVersion, promptVersion, model, transcriptHash, toolRoot,
 *     memHead, memWrite, decision, policy, txIds, bookNavUsd, decisionHash }
 *
 *   session        '<runId>:S<n>' of the session, or null (untriggered cycle / rule fire)
 *   promptVersion / transcriptHash / toolRoot   null without an LLM session (engine decider, rule fire, no trigger)
 *   memHead        memory chain head (hash) at the decision; memWrite = the session's memory write hash or null
 *   decision       'HOLD' | 'PROPOSE:<targetHash>' | 'RULE:<ruleId>:<recentre|exit>:<targetHash>' where targetHash =
 *                  hashObject({ target, rule }) (TargetSpec + rule, real keys) — the executed (or blocked) proposal
 *   policy         'PASS' | 'COSIGN' | 'COSIGN:AUTO' (owner key held by the worker, testnet) | 'REJECT:<codes>'
 *
 * Size control: when the receipt exceeds 1,000 bytes the free-text part of a REJECT policy is shortened first (as v1),
 * then the transaction id list is replaced by one digest entry `#<n>:<sha256(jcs(txIds))[0..32]>`; still too large
 * → ReceiptTooLargeError.
 */
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import { RECEIPT_MAX_BYTES, ReceiptTooLargeError, roundReceiptNumber } from './receipts.ts';

export const RECEIPT_V2_VERSION = 2 as const;

const CAP = { session: 80, engineVersion: 32, model: 64, decision: 120, policy: 200, txId: 64, hash: 64 } as const;

export interface ReceiptV2 {
  v: 2;
  ts: number;
  cycle: number;
  session: string | null;
  snapshotHash: string;
  engineVersion: string;
  promptVersion: string | null;
  model: string;
  transcriptHash: string | null;
  toolRoot: string | null;
  memHead: string;
  memWrite: string | null;
  decision: string;
  policy: string;
  txIds: string[];
  bookNavUsd: number | null;
  decisionHash: string;
}

export type ReceiptV2Fields = Omit<ReceiptV2, 'v' | 'decisionHash' | 'txIds'> & { txIds: readonly string[] };

export interface BuiltReceiptV2 {
  receipt: ReceiptV2;
  json: string;
  bytes: number;
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const hexOrNull = hex64.nullable();
const unixSeconds = z.number().int().nonnegative().max(99_999_999_999);

/** Strict schema of a published v2 receipt. */
export const ReceiptV2Schema = z.strictObject({
  v: z.literal(2),
  ts: unixSeconds,
  cycle: z.number().int().nonnegative(),
  session: z.string().max(CAP.session).nullable(),
  snapshotHash: hex64,
  engineVersion: z.string().max(CAP.engineVersion),
  promptVersion: hexOrNull,
  model: z.string().max(CAP.model),
  transcriptHash: hexOrNull,
  toolRoot: hexOrNull,
  memHead: hex64,
  memWrite: hexOrNull,
  decision: z.string().regex(/^(HOLD|PROPOSE:[0-9a-f]{64}|RULE:R\d+:(recentre|exit):[0-9a-f]{64})$/),
  policy: z.string().regex(/^(PASS|COSIGN(?::AUTO)?|REJECT:.*)$/s).max(CAP.policy),
  txIds: z.array(z.string().max(CAP.txId)),
  bookNavUsd: z.number().nullable(),
  decisionHash: hex64,
});

const FieldsSchema = ReceiptV2Schema.omit({ v: true, decisionHash: true, policy: true, txIds: true, decision: true }).extend({
  policy: z.string().regex(/^(PASS|COSIGN(?::AUTO)?|REJECT:.*)$/s),
  txIds: z.array(z.string()),
  decision: z.string(),
});

export function isReceiptV2Fields(x: unknown): x is ReceiptV2Fields {
  return !!x && typeof x === 'object' && 'transcriptHash' in x && 'memHead' in x && 'decision' in x;
}

/** sha256 of the canonical JSON of the receipt without `decisionHash`. */
export function computeDecisionHashV2(receipt: Omit<ReceiptV2, 'decisionHash'> | Record<string, unknown>): string {
  const { decisionHash: _omit, ...body } = receipt as Record<string, unknown>;
  return sha256Hex(canonicalJson(body));
}

function capStr(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function assemble(body: Omit<ReceiptV2, 'decisionHash'>): BuiltReceiptV2 {
  const decisionHash = computeDecisionHashV2(body);
  const receipt: ReceiptV2 = { ...body, decisionHash };
  const json = canonicalJson(receipt);
  return { receipt, json, bytes: Buffer.byteLength(json, 'utf8') };
}

/** Build a v2 receipt: validate, normalize, cap, hash; shrink to ≤ 1,000 bytes (see module doc) or throw. */
export function buildReceiptV2(fields: ReceiptV2Fields): BuiltReceiptV2 {
  const f = FieldsSchema.parse({ ...fields, bookNavUsd: roundReceiptNumber(fields.bookNavUsd), txIds: [...fields.txIds] });
  if (!/^(HOLD|PROPOSE:[0-9a-f]{64}|RULE:R\d+:(recentre|exit):[0-9a-f]{64})$/.test(f.decision)) throw new Error(`receipt v2: invalid decision field ${f.decision.slice(0, 80)}`);
  for (const id of f.txIds) if (id.length > CAP.txId) throw new Error(`receipt v2 txId too long: ${id.slice(0, 80)}`);
  const body: Omit<ReceiptV2, 'decisionHash'> = {
    v: RECEIPT_V2_VERSION,
    ts: f.ts,
    cycle: f.cycle,
    session: f.session === null ? null : capStr(f.session, CAP.session),
    snapshotHash: f.snapshotHash,
    engineVersion: capStr(f.engineVersion, CAP.engineVersion),
    promptVersion: f.promptVersion,
    model: capStr(f.model, CAP.model),
    transcriptHash: f.transcriptHash,
    toolRoot: f.toolRoot,
    memHead: f.memHead,
    memWrite: f.memWrite,
    decision: f.decision,
    policy: capStr(f.policy, CAP.policy),
    txIds: f.txIds,
    bookNavUsd: roundReceiptNumber(f.bookNavUsd),
  };
  let built = assemble(body);
  const prefix = 'REJECT:';
  for (let i = 0; i < 8 && built.bytes > RECEIPT_MAX_BYTES && body.policy.startsWith(prefix) && body.policy.length > prefix.length + 1; i += 1) {
    const excess = built.bytes - RECEIPT_MAX_BYTES;
    const keep = Math.max(prefix.length, body.policy.length - excess - 1);
    body.policy = `${capStr(body.policy.replace(/~$/, ''), keep)}~`;
    built = assemble(body);
  }
  if (built.bytes > RECEIPT_MAX_BYTES && body.txIds.length > 1) {
    body.txIds = [`#${body.txIds.length}:${sha256Hex(canonicalJson(body.txIds)).slice(0, 32)}`];
    built = assemble(body);
  }
  if (built.bytes > RECEIPT_MAX_BYTES) throw new ReceiptTooLargeError(built.bytes);
  return built;
}

/** True when `decisionHash` matches the canonical hash of the other fields. */
export function verifyReceiptV2Hash(receipt: ReceiptV2 | Record<string, unknown>): boolean {
  const claimed = (receipt as Record<string, unknown>).decisionHash;
  if (typeof claimed !== 'string' || !/^[0-9a-f]{64}$/.test(claimed)) return false;
  return computeDecisionHashV2(receipt) === claimed;
}
