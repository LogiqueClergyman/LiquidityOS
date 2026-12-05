/**
 * Network implementation of `LiveIO` (src/live/hooks.ts) for the worker: mainnet + testnet mirror reads,
 * Chainlink HBAR/USD, the SaucerSwap testnet rail, scheduled top-ups and HCS messages.
 *
 * In dry-run mode every submitting method throws before building a transaction (the hooks never call them
 * in dry-run; this is a second fence).
 */
import { TransactionId, type Client, type PrivateKey } from '@hiero-ledger/sdk';
import { randomUUID } from 'node:crypto';
import { TESTNET } from '../config/constants.ts';
import { mirrorFor, readChainlinkHbarUsd } from '../data/readers.ts';
import { AgentKitRoute } from '../adapters/agentkit/route.ts';
import { executeMirror, railSnapshot } from '../exec/mirror.ts';
import { executePortfolioMirror, portfolioRailSnapshot } from '../exec/mirror-portfolio.ts';
import { buildReceiptSubmitTx, publishReceipt, RECEIPT_MAX_BYTES } from '../ledger/receipts.ts';
import { ReceiptV2Schema, verifyReceiptV2Hash } from '../ledger/receipts-v2.ts';
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import type { MirrorClient } from '../lib/mirror.ts';
import { DEFAULT_POLICY, type PolicyConfig } from '../policy/config.ts';
import { getState, type DB } from '../store/db.ts';
import { autoCosignSchedule, proposeTopUp } from '../treasury/schedule.ts';
import type { PortfolioRail } from '../venues/portfolio-rail.ts';
import type { SaucerSwapRail } from '../venues/saucerswap.ts';
import type { ExecuteVia, LiveIO, PublishOutcome } from './hooks.ts';
import type { EarnLiveIO } from './hooks-earn.ts';
import type { AgentLiveIO } from './hooks-agent.ts';
import { GRADE_MAX_BYTES } from './hooks.ts';
import { lookupTx } from './reconcile.ts';

export interface NetworkIOOptions {
  db: DB;
  client: Client;
  agentKey: PrivateKey;
  hotId: string;
  rail: SaucerSwapRail;
  /** Treasury account for scheduled top-ups (required to propose one). */
  treasuryId?: string;
  /** HCS topic for receipts and grades (required to publish). */
  topicId?: string;
  dryRun: boolean;
  log?: (msg: string) => void;
  /** Extra fields for data/evidence.jsonl rows. */
  evidenceExtra?: Record<string, unknown>;
  /** How long to wait for HCS messages on the mirror (default 10 s). */
  hcsWaitMs?: number;
  /** Default submission path when the caller does not pass one (default 'agentkit'). */
  via?: ExecuteVia;
  /** Policy of the Agent Kit route when the caller does not pass one (default DEFAULT_POLICY). */
  policy?: PolicyConfig;
  /** OWNER_SIGNING=auto (testnet only): the owner key co-signs every proposed schedule at creation. */
  ownerKey?: PrivateKey;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function networkLiveIO(o: NetworkIOOptions): LiveIO {
  const testnetMirror: MirrorClient = mirrorFor('testnet');
  const noSubmit = (what: string): never => {
    throw new Error(`DRY_RUN: refusing to ${what}`);
  };
  return {
    nowSec: () => Date.now() / 1000,
    async oracle() {
      const r = await readChainlinkHbarUsd();
      return { priceUsd: r.priceUsd, updatedAt: r.updatedAt };
    },
    async mirrorLagSec() {
      const [m, t] = await Promise.all([mirrorFor('mainnet').latestBlock(), testnetMirror.latestBlock()]);
      const now = Date.now() / 1000;
      return Math.max(now - m.timestampTo, now - t.timestampTo);
    },
    async hotHbar() {
      const b = await o.rail.balances();
      return Number(b.hbarTinybar) / 1e8;
    },
    railSnapshot: () => railSnapshot(o.rail),
    async executeMirror(plan, decisionId, x = {}) {
      if (o.dryRun) noSubmit('execute a rail plan');
      const via = x.via ?? o.via ?? 'agentkit';
      // Agent Kit route: plugin tools + LiquidityOS policy (incl. the emergency pause, re-read before every
      // transaction) + recorder hooks; submission is still Executor.run.
      const agentKit =
        via === 'agentkit'
          ? new AgentKitRoute({
              exec: o.rail.exec,
              hotId: o.rail.hotId,
              hotEvm: o.rail.hotEvm,
              policy: x.policy ?? o.policy ?? DEFAULT_POLICY,
              isPaused: () => getState(o.db, 'paused') === '1',
            })
          : undefined;
      return executeMirror(o.rail, plan, decisionId, {
        ...(o.log ? { log: o.log } : {}),
        ...(o.evidenceExtra ? { evidenceExtra: o.evidenceExtra } : {}),
        via,
        ...(agentKit ? { agentKit } : {}),
      });
    },
    async proposeTopUp(req) {
      if (o.dryRun) noSubmit('propose a scheduled top-up');
      if (!o.treasuryId) throw new Error('TREASURY_ID is not set: cannot propose a top-up');
      const p = await proposeTopUp({
        client: o.client,
        agentKey: o.agentKey,
        treasuryId: o.treasuryId,
        hotId: o.hotId,
        amountHbar: req.amountHbar,
        expirySec: req.expirySec,
        memo: req.memo,
        db: o.db,
        reason: req.reason,
        ...(o.ownerKey ? { ownerKey: o.ownerKey } : {}),
      });
      return {
        scheduleId: p.scheduleId,
        txId: p.txId,
        scheduledTxId: p.scheduledTxId,
        expiresAtSec: p.expiresAtSec,
        identical: p.identical,
        hashscan: p.hashscan,
        ...(p.rowId ? { rowId: p.rowId } : {}),
        ...(p.autoCosigned ? { autoCosigned: p.autoCosigned } : {}),
      };
    },
    ...(o.ownerKey
      ? {
          async cosignSchedule(row: { scheduleId: string; scheduledTxId: string; rowId: string }) {
            if (o.dryRun) noSubmit('co-sign a schedule');
            return autoCosignSchedule({ client: o.client, ownerKey: o.ownerKey as PrivateKey, scheduleId: row.scheduleId, scheduledTxId: row.scheduledTxId, db: o.db, rowId: row.rowId });
          },
        }
      : {}),
    async publishReceipt(json, decisionId) {
      if (o.dryRun) noSubmit('publish an HCS receipt');
      if (!o.topicId) throw new Error('HCS_TOPIC_ID is not set: cannot publish receipts');
      const r = await publishReceipt(o.client, o.topicId, json, { db: o.db, decisionId, mirror: testnetMirror, waitMs: o.hcsWaitMs ?? 10_000 });
      const out: PublishOutcome = { status: r.status, txId: r.txId };
      if (r.sequenceNumber !== undefined) out.sequence = r.sequenceNumber;
      if (r.error) out.error = r.error;
      return out;
    },
    async publishGrade(json, decisionId, cycle) {
      if (o.dryRun) noSubmit('publish an HCS grade');
      if (!o.topicId) throw new Error('HCS_TOPIC_ID is not set: cannot publish grades');
      return publishGradeMessage(o.client, o.topicId, json, { db: o.db, decisionId, cycle, mirror: testnetMirror, waitMs: o.hcsWaitMs ?? 10_000 });
    },
  };
}

export interface NetworkEarnIOOptions extends NetworkIOOptions {
  /** The earning-mode testnet rail across the four pool twins (built on the same SaucerSwapRail / Executor). */
  portfolioRail: PortfolioRail;
}

/** `LiveIO` + the portfolio rail (earning mode). Dry-run: the portfolio submit throws before building anything. */
export function networkEarnLiveIO(o: NetworkEarnIOOptions): EarnLiveIO {
  const base = networkLiveIO(o);
  return {
    ...base,
    portfolioRailSnapshot: () => portfolioRailSnapshot(o.portfolioRail),
    async executePortfolioMirror(plan, decisionId, x = {}) {
      if (o.dryRun) throw new Error('DRY_RUN: refusing to execute a portfolio rail plan');
      const via = x.via ?? o.via ?? 'agentkit';
      const agentKit =
        via === 'agentkit'
          ? new AgentKitRoute({
              exec: o.rail.exec,
              hotId: o.rail.hotId,
              hotEvm: o.rail.hotEvm,
              policy: x.policy ?? o.policy ?? DEFAULT_POLICY,
              isPaused: () => getState(o.db, 'paused') === '1',
            })
          : undefined;
      return executePortfolioMirror(o.portfolioRail, plan, decisionId, {
        ...(o.log ? { log: o.log } : {}),
        ...(o.evidenceExtra ? { evidenceExtra: o.evidenceExtra } : {}),
        via,
        ...(agentKit ? { agentKit } : {}),
      });
    },
  };
}

interface MirrorTopicMessage {
  consensus_timestamp: string;
  sequence_number: number;
}

/**
 * Submit a compact grade message to the receipts topic (single chunk) and persist it in `receipts`
 * (decision_id `<cycleId>:grade`, decision_hash = sha256 of the message), row written BEFORE submission.
 * Validates before submission (may throw); never throws after it.
 */
export async function publishGradeMessage(
  client: Client,
  topicId: string,
  json: string,
  opts: { db?: DB; decisionId: string; cycle: number; mirror?: Pick<MirrorClient, 'get'>; waitMs?: number },
): Promise<PublishOutcome> {
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > GRADE_MAX_BYTES) throw new Error(`grade message is ${bytes} bytes (> ${GRADE_MAX_BYTES})`);
  const parsed = JSON.parse(json) as { type?: unknown };
  if (parsed.type !== 'grade') throw new Error('refusing to publish: not a grade message');
  const operator = client.operatorAccountId;
  if (!operator) throw new Error('publishGradeMessage: client has no operator');
  const txIdObj = TransactionId.generate(operator);
  const txId = txIdObj.toString();
  const tx = buildReceiptSubmitTx(topicId, json, txIdObj);
  tx.freezeWith(client);
  const id = randomUUID();
  if (opts.db) {
    opts.db
      .prepare(`INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'submitting')`)
      .run(id, Date.now(), opts.cycle, opts.decisionId, topicId, txId, json, sha256Hex(json));
  }
  const out: PublishOutcome = { status: 'unknown', txId };
  try {
    const rc = await (await tx.execute(client)).getReceipt(client);
    out.status = 'published';
    if (rc.topicSequenceNumber != null) out.sequence = Number(rc.topicSequenceNumber.toString());
  } catch (err) {
    const e = err as { status?: { toString(): string }; message?: string };
    if (e?.status) {
      out.status = 'failed';
      out.error = e.status.toString();
    } else out.error = (e?.message ?? String(err)).slice(0, 300);
  }
  if (out.status === 'unknown' && opts.mirror) {
    const deadline = Date.now() + (opts.waitMs ?? 10_000);
    try {
      for (;;) {
        const t = await lookupTx(opts.mirror, txId);
        if (t) {
          if (t.result !== 'SUCCESS') {
            out.status = 'failed';
            out.error = t.result;
          } else {
            out.status = 'published';
            const m = await opts.mirror.get<{ messages: MirrorTopicMessage[] }>(`/topics/${topicId}/messages?timestamp=${t.consensus_timestamp}`);
            const msg = m.messages?.[0];
            if (msg) out.sequence = msg.sequence_number;
          }
          break;
        }
        if (Date.now() >= deadline) break;
        await sleep(1500);
      }
    } catch (e) {
      out.error = out.error ?? `mirror: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`;
    }
  }
  if (opts.db) {
    try {
      opts.db.prepare('UPDATE receipts SET status = ?, sequence = ? WHERE id = ?').run(out.status, out.sequence ?? null, id);
    } catch {
      /* the row holds the tx id */
    }
  }
  return out;
}

/**
 * Submit a v2 (agent-mode) receipt to the receipts topic (single chunk) and persist it in `receipts` (decision_id =
 * the cycle id, decision_hash = receipt.decisionHash), row written BEFORE submission. Validates before submission
 * (strict v2 schema, decisionHash, canonical JSON, ≤ 1,000 bytes; may throw); never throws after it.
 */
export async function publishReceiptV2Message(
  client: Client,
  topicId: string,
  json: string,
  opts: { db?: DB; decisionId: string; mirror?: Pick<MirrorClient, 'get'>; waitMs?: number },
): Promise<PublishOutcome> {
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > RECEIPT_MAX_BYTES) throw new Error(`receipt v2 is ${bytes} bytes (> ${RECEIPT_MAX_BYTES})`);
  const parsed = ReceiptV2Schema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error(`refusing to publish: not a valid v2 receipt (${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 200)})`);
  if (!verifyReceiptV2Hash(parsed.data)) throw new Error('refusing to publish: v2 decisionHash does not match the receipt');
  if (canonicalJson(parsed.data) !== json) throw new Error('refusing to publish: v2 receipt JSON is not canonical');
  const operator = client.operatorAccountId;
  if (!operator) throw new Error('publishReceiptV2Message: client has no operator');
  const txIdObj = TransactionId.generate(operator);
  const txId = txIdObj.toString();
  const tx = buildReceiptSubmitTx(topicId, json, txIdObj);
  tx.freezeWith(client);
  const id = randomUUID();
  if (opts.db) {
    opts.db
      .prepare(`INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'submitting')`)
      .run(id, Date.now(), parsed.data.cycle, opts.decisionId, topicId, txId, json, parsed.data.decisionHash);
  }
  const out: PublishOutcome = { status: 'unknown', txId };
  try {
    const rc = await (await tx.execute(client)).getReceipt(client);
    out.status = 'published';
    if (rc.topicSequenceNumber != null) out.sequence = Number(rc.topicSequenceNumber.toString());
  } catch (err) {
    const e = err as { status?: { toString(): string }; message?: string };
    if (e?.status) {
      out.status = 'failed';
      out.error = e.status.toString();
    } else out.error = (e?.message ?? String(err)).slice(0, 300);
  }
  if (out.status === 'unknown' && opts.mirror) {
    const deadline = Date.now() + (opts.waitMs ?? 10_000);
    try {
      for (;;) {
        const t = await lookupTx(opts.mirror, txId);
        if (t) {
          if (t.result !== 'SUCCESS') {
            out.status = 'failed';
            out.error = t.result;
          } else {
            out.status = 'published';
            const m = await opts.mirror.get<{ messages: MirrorTopicMessage[] }>(`/topics/${topicId}/messages?timestamp=${t.consensus_timestamp}`);
            const msg = m.messages?.[0];
            if (msg) out.sequence = msg.sequence_number;
          }
          break;
        }
        if (Date.now() >= deadline) break;
        await sleep(1500);
      }
    } catch (e) {
      out.error = out.error ?? `mirror: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`;
    }
  }
  if (opts.db) {
    try {
      opts.db.prepare('UPDATE receipts SET status = ?, sequence = ? WHERE id = ?').run(out.status, out.sequence ?? null, id);
    } catch {
      /* the row holds the tx id */
    }
  }
  return out;
}

/** `EarnLiveIO` + v2 receipts (agent mode). Dry-run: the v2 publish throws before building anything. */
export function networkAgentLiveIO(o: NetworkEarnIOOptions): AgentLiveIO {
  const earn = networkEarnLiveIO(o);
  const testnetMirror: MirrorClient = mirrorFor('testnet');
  return {
    ...earn,
    async publishReceiptV2(json, decisionId) {
      if (o.dryRun) throw new Error('DRY_RUN: refusing to publish an HCS receipt');
      if (!o.topicId) throw new Error('HCS_TOPIC_ID is not set: cannot publish receipts');
      return publishReceiptV2Message(o.client, o.topicId, json, { db: o.db, decisionId, mirror: testnetMirror, waitMs: o.hcsWaitMs ?? 10_000 });
    },
  };
}

export const HASHSCAN_TOPIC = (topicId: string): string => `${TESTNET.hashscan}/topic/${topicId}`;
