/**
 * SYNTHETIC fakes for the live hooks / verify tests: an in-memory LiveIO (no network) and a fake mirror.
 * Every number here is made up.
 */
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { MirrorExecution, RailPlan, RailSnapshot } from '../../src/exec/mirror.ts';
import type { LiveIO, OracleRead, PublishOutcome, TopUpProposal, TopUpRequest } from '../../src/live/hooks.ts';
import { mirrorTxIdOf } from '../../src/live/reconcile.ts';
import { sha256Hex } from '../../src/lib/hash.ts';
import { HttpError } from '../../src/lib/http.ts';
import { migrate, type DB } from '../../src/store/db.ts';

export function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

/** Testnet-like rail: HBAR ~43× the real price at the testnet V2 pool. */
export const RAIL_ST = 2.15;
export const REAL_HBAR_USD = 0.05;

export function railSnap(over: Partial<RailSnapshot> = {}): RailSnapshot {
  const s: RailSnapshot = {
    St: RAIL_ST,
    tick: Math.floor(Math.log(100 / RAIL_ST) / Math.log(1.0001)),
    spacing: 60,
    hotHbar: 400,
    hotUsdc: 50,
    v2: [],
    v1Lp: 0n,
    v1Usdc: 0,
    v1Hbar: 0,
    navUsdc: 0,
    fetchedAt: 0,
    ...over,
  };
  s.navUsdc = s.hotHbar * s.St + s.hotUsdc;
  return s;
}

export interface FakeIO extends LiveIO {
  calls: { execute: RailPlan[]; topUp: TopUpRequest[]; receipts: string[]; grades: string[]; oracle: number };
  state: { now: number; hot: number; snap: RailSnapshot; oracle: OracleRead | null; lag: number };
}

export interface FakeIOOptions {
  now?: () => number;
  oracle?: () => OracleRead;
  snap?: RailSnapshot;
  execStatus?: MirrorExecution['status'];
  /** Persist receipts like publishReceipt does (receipts row + sequence), for verify tests. */
  db?: DB;
  topicId?: string;
}

/** In-memory LiveIO. Receipts and grades get consecutive sequence numbers (one topic). */
export function fakeIO(o: FakeIOOptions = {}): FakeIO & { messages: Map<number, { json: string; txId: string }>; txs: Map<string, string> } {
  const calls = { execute: [] as RailPlan[], topUp: [] as TopUpRequest[], receipts: [] as string[], grades: [] as string[], oracle: 0 };
  const state = { now: 1_796_428_800, hot: 400, snap: o.snap ?? railSnap(), oracle: { priceUsd: REAL_HBAR_USD, updatedAt: 1_796_428_700 } as OracleRead | null, lag: 2 };
  const messages = new Map<number, { json: string; txId: string }>();
  const txs = new Map<string, string>(); // txId → result
  let seq = 0;
  let txn = 0;
  const now = () => (o.now ? o.now() : state.now);
  const newTx = (result = 'SUCCESS'): string => {
    txn += 1;
    const id = `0.0.7@${Math.floor(now())}.${String(txn).padStart(9, '0')}`;
    txs.set(id, result);
    return id;
  };
  const publish = (json: string, decisionId: string, kind: 'receipt' | 'grade', cycle?: number): PublishOutcome => {
    seq += 1;
    const txId = newTx();
    messages.set(seq, { json, txId });
    if (o.db) {
      const parsed = JSON.parse(json) as { decisionHash?: string; cycle?: number };
      o.db
        .prepare(`INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published')`)
        .run(randomUUID(), Date.now(), cycle ?? parsed.cycle ?? null, decisionId, o.topicId ?? '0.0.99', seq, txId, json, kind === 'receipt' ? (parsed.decisionHash ?? '') : sha256Hex(json));
    }
    return { status: 'published', sequence: seq, txId };
  };
  const io = {
    calls,
    state,
    messages,
    txs,
    nowSec: now,
    async oracle() {
      calls.oracle += 1;
      if (o.oracle) return o.oracle();
      if (!state.oracle) throw new Error('oracle down');
      return state.oracle;
    },
    async mirrorLagSec() {
      return state.lag;
    },
    async hotHbar() {
      return state.hot;
    },
    async railSnapshot() {
      return state.snap;
    },
    async executeMirror(plan: RailPlan, _decisionId: string): Promise<MirrorExecution> {
      calls.execute.push(plan);
      const status = o.execStatus ?? 'executed';
      const ids = plan.steps.map((_s, i) => newTx(status === 'executed' || i === 0 ? 'SUCCESS' : 'CONTRACT_REVERT_EXECUTED'));
      const outcomes = ids.map((txId, i) => ({
        step: `mirror_${plan.steps[i]!.kind.replace('-', '_')}`,
        txId,
        hashscan: `https://hashscan.io/testnet/transaction/${mirrorTxIdOf(txId)}`,
        status: txs.get(txId)!,
        ...(txs.get(txId) === 'SUCCESS' ? {} : { error: 'CONTRACT_REVERT_EXECUTED' }),
      }));
      if (status === 'failed') {
        for (const id of ids) txs.set(id, 'CONTRACT_REVERT_EXECUTED');
        for (const oc of outcomes) {
          oc.status = 'CONTRACT_REVERT_EXECUTED';
        }
      }
      return { status, txIds: ids, outcomes, after: state.snap };
    },
    async proposeTopUp(req: TopUpRequest): Promise<TopUpProposal> {
      calls.topUp.push(req);
      const txId = newTx();
      return { scheduleId: '0.0.424242', txId, scheduledTxId: `${txId}?scheduled`, expiresAtSec: Math.floor(now()) + req.expirySec, identical: false, hashscan: 'https://hashscan.io/testnet/schedule/0.0.424242' };
    },
    async publishReceipt(json: string, decisionId: string) {
      calls.receipts.push(json);
      return publish(json, decisionId, 'receipt');
    },
    async publishGrade(json: string, decisionId: string, cycle: number) {
      calls.grades.push(json);
      return publish(json, decisionId, 'grade', cycle);
    },
  };
  return io;
}

/** Fake testnet mirror serving the fake IO's HCS messages and transaction results. */
export function fakeMirror(io: { messages: Map<number, { json: string; txId: string }>; txs: Map<string, string> }, topicId: string, payer = '0.0.7') {
  return {
    async get<T = unknown>(path: string): Promise<T> {
      const m = new RegExp(`^/topics/${topicId.replace(/\./g, '\\.')}/messages/(\\d+)$`).exec(path);
      if (m) {
        const msg = io.messages.get(Number(m[1]));
        if (!msg) throw new HttpError(404, path, 'not found');
        return { message: Buffer.from(msg.json, 'utf8').toString('base64'), payer_account_id: payer, sequence_number: Number(m[1]), consensus_timestamp: '1796428800.000000001', chunk_info: null } as T;
      }
      const t = /^\/transactions\/([^?]+)\?nonce=0$/.exec(path);
      if (t) {
        for (const [id, result] of io.txs) {
          if (mirrorTxIdOf(id) === t[1]) return { transactions: [{ result, consensus_timestamp: '1796428801.000000002' }] } as T;
        }
        throw new HttpError(404, path, 'not found');
      }
      throw new HttpError(404, path, 'not found');
    },
  };
}
