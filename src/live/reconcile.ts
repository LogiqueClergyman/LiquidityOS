/**
 * Startup safety for the live worker (PRD §6 "State machine", layer 3):
 *   - reconcile every open `actions` row (proposed / submitting / pending / unknown) from the mirror node
 *     BEFORE any new action: never blindly retried, never resubmitted with a new id;
 *   - assert the hot account has no WHBAR allowance (the WHBAR contract 0.0.15057 must never be
 *     approved, and the WHBAR token 0.0.15058 is never approved to anyone);
 *   - helpers the pre-decision hook uses (open actions count, last rail action time).
 *
 * Only `get` of the mirror client is used, so tests pass a fake.
 */
import { TESTNET } from '../config/constants.ts';
import { HttpError } from '../lib/http.ts';
import type { MirrorClient } from '../lib/mirror.ts';
import type { DB } from '../store/db.ts';

export type MirrorGet = Pick<MirrorClient, 'get'>;

/** Kind of the bookkeeping row the execute hook writes per rail plan (carries notionalUsd for turnover). */
export const PLAN_ACTION_KIND = 'mirror_plan';
/** Statuses of an action that has not reached a final, known outcome. */
export const OPEN_ACTION_STATUSES = ['proposed', 'submitting', 'pending', 'unknown'] as const;
/** Transaction valid duration (s) + a margin for mirror visibility. */
export const TX_VALID_WINDOW_SEC = 180;
export const TX_SETTLE_MARGIN_SEC = 120;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const is404 = (e: unknown): boolean => e instanceof HttpError && e.status === 404;

/** "0.0.x@s.n" → "0.0.x-s-nnnnnnnnn" (mirror path form); mirror-form ids pass through. */
export function mirrorTxIdOf(txId: string): string {
  const base = txId.trim().replace(/\?scheduled.*$/, '').replace(/\/\d+$/, '');
  const sdk = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(base);
  if (sdk) return `${sdk[1]}-${sdk[2]}-${(sdk[3] ?? '').padStart(9, '0')}`;
  const mir = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(base);
  if (mir) return `${mir[1]}-${mir[2]}-${(mir[3] ?? '').padStart(9, '0')}`;
  throw new Error(`not a transaction id: ${txId}`);
}

/** Valid-start seconds of a transaction id (either form), or NaN. */
export function validStartSec(txId: string): number {
  const m = /^\d+\.\d+\.\d+[@-](\d+)[.-]\d+/.exec(txId.trim());
  return m ? Number(m[1]) : Number.NaN;
}

interface MirrorTx {
  result: string;
  consensus_timestamp: string;
  charged_tx_fee?: number;
  scheduled?: boolean;
  nonce?: number;
}

/** The top-level (nonce 0, not scheduled) transaction for a tx id, or null when the mirror has none. */
export async function lookupTx(mirror: MirrorGet, txId: string): Promise<MirrorTx | null> {
  try {
    const r = await mirror.get<{ transactions?: MirrorTx[] }>(`/transactions/${mirrorTxIdOf(txId)}?nonce=0`);
    const txs = r.transactions ?? [];
    return txs.find((t) => !t.scheduled) ?? txs[0] ?? null;
  } catch (e) {
    if (is404(e)) return null;
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// Action reconciliation
// ---------------------------------------------------------------------------------------------

interface ActionRow {
  id: string;
  created_at: number;
  decision_id: string | null;
  kind: string;
  status: string;
  tx_id: string | null;
}

export interface ReconcileItem {
  id: string;
  kind: string;
  txId: string | null;
  decisionId: string | null;
  from: string;
  /** New status (or the unchanged status when nothing could be decided yet). */
  to: string;
  note: string;
  changed: boolean;
}

export interface ReconcileOptions {
  /** Unix seconds (default: wall clock). */
  nowSec?: () => number;
  /** Report only: compute the outcome but write nothing (dry-run, concurrent worker). */
  readOnly?: boolean;
  /**
   * Wait (polling the mirror) for transactions still inside their valid window instead of leaving them
   * open. Default true; tests pass false.
   */
  waitForWindow?: boolean;
  pollMs?: number;
  log?: (msg: string) => void;
}

/**
 * Bring every open action to a final status from the mirror node:
 *   - 'proposed' without a tx id: the process stopped before signing → never submitted → 'failed';
 *   - with a tx id: the mirror result decides (SUCCESS → 'confirmed', else 'failed'); a tx the mirror does
 *     not know is 'failed' once its valid window (validStart + 180 s) plus a margin has passed (it can no
 *     longer reach consensus), otherwise we wait for the window (or leave it open when waitForWindow=false);
 *   - mirror_plan bookkeeping rows left 'proposed' (crash during a rail execution) become 'unknown': they
 *     keep counting toward today's turnover (conservative) and are not "open" for the gate.
 */
export async function reconcileActions(db: DB, mirror: MirrorGet, opts: ReconcileOptions = {}): Promise<ReconcileItem[]> {
  const now = opts.nowSec ?? (() => Date.now() / 1000);
  const log = opts.log ?? (() => {});
  const statuses = OPEN_ACTION_STATUSES.map((s) => `'${s}'`).join(', ');
  const rows = db.prepare(`SELECT id, created_at, decision_id, kind, status, tx_id FROM actions WHERE status IN (${statuses}) ORDER BY created_at`).all() as ActionRow[];
  const out: ReconcileItem[] = [];
  const write = (id: string, status: string, fields: { error?: string; result_json?: string; fee_tinybar?: number } = {}): void => {
    if (opts.readOnly) return;
    db.prepare('UPDATE actions SET status = ?, updated_at = ?, error = COALESCE(?, error), result_json = COALESCE(?, result_json), fee_tinybar = COALESCE(?, fee_tinybar) WHERE id = ?').run(
      status,
      Date.now(),
      fields.error ?? null,
      fields.result_json ?? null,
      fields.fee_tinybar ?? null,
      id,
    );
  };

  for (const r of rows) {
    const item: ReconcileItem = { id: r.id, kind: r.kind, txId: r.tx_id, decisionId: r.decision_id, from: r.status, to: r.status, note: '', changed: false };
    if (r.kind === PLAN_ACTION_KIND) {
      if (r.status === 'proposed') {
        item.to = 'unknown';
        item.note = 'rail plan interrupted; its child transactions are reconciled individually; kept for turnover';
        item.changed = true;
        write(r.id, 'unknown', { error: item.note });
      } else item.note = 'plan bookkeeping row (no transaction)';
      out.push(item);
      continue;
    }
    if (!r.tx_id) {
      item.to = 'failed';
      item.note = 'never submitted (no transaction id: the process stopped before signing)';
      item.changed = true;
      write(r.id, 'failed', { error: item.note });
      out.push(item);
      continue;
    }
    const vs = validStartSec(r.tx_id);
    const deadline = (Number.isFinite(vs) ? vs : r.created_at / 1000) + TX_VALID_WINDOW_SEC + TX_SETTLE_MARGIN_SEC;
    let tx = await lookupTx(mirror, r.tx_id);
    while (!tx && opts.waitForWindow !== false && now() <= deadline) {
      log(`reconcile: ${r.tx_id} (${r.kind}) not on the mirror yet; waiting for its valid window to close (${Math.ceil(deadline - now())} s)`);
      await sleep(opts.pollMs ?? 5000);
      tx = await lookupTx(mirror, r.tx_id);
    }
    if (tx) {
      item.to = tx.result === 'SUCCESS' ? 'confirmed' : 'failed';
      item.note = `mirror: ${tx.result} at ${tx.consensus_timestamp}`;
      item.changed = true;
      write(r.id, item.to, {
        result_json: JSON.stringify({ reconciled: true, result: tx.result, consensusTs: tx.consensus_timestamp, hashscan: `${TESTNET.hashscan}/transaction/${mirrorTxIdOf(r.tx_id)}` }),
        ...(tx.result === 'SUCCESS' ? {} : { error: `reconciled: ${tx.result}` }),
        ...(typeof tx.charged_tx_fee === 'number' ? { fee_tinybar: tx.charged_tx_fee } : {}),
      });
    } else if (now() > deadline) {
      item.to = 'failed';
      item.note = 'not on the mirror after its valid window: never reached consensus';
      item.changed = true;
      write(r.id, 'failed', { error: `reconciled: ${item.note}` });
    } else {
      item.note = 'still inside its valid window; outcome not known yet (left open)';
    }
    out.push(item);
  }
  return out;
}

/** Actions without a final outcome (the gate blocks new actions while any exists). Plan rows excluded. */
export function openActionCount(db: DB): number {
  const statuses = OPEN_ACTION_STATUSES.map((s) => `'${s}'`).join(', ');
  const r = db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE kind <> ? AND status IN (${statuses})`).get(PLAN_ACTION_KIND) as { n: number };
  return r.n;
}

/** Time (unix s) of the latest submitted rail transaction of this run (any outcome), or null. */
export function lastRailActionTs(db: DB, runId: string): number | null {
  const prefix = `${runId}:`;
  const r = db
    .prepare(`SELECT MAX(created_at) AS m FROM actions WHERE tx_id IS NOT NULL AND kind <> ? AND decision_id IS NOT NULL AND substr(decision_id, 1, ?) = ?`)
    .get(PLAN_ACTION_KIND, prefix.length, prefix) as { m: number | null };
  return r.m === null ? null : Math.floor(r.m / 1000);
}

// ---------------------------------------------------------------------------------------------
// WHBAR allowance assertion
// ---------------------------------------------------------------------------------------------

interface TokenAllowance {
  token_id: string;
  spender: string;
  amount?: number | string;
  amount_granted?: number | string;
}
interface CryptoAllowance {
  spender: string;
  amount?: number | string;
  amount_granted?: number | string;
}

async function collect<T>(mirror: MirrorGet, path: string, key: string, maxPages = 20): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = path;
  for (let i = 0; next && i < maxPages; i++) {
    type Page = Record<string, unknown> & { links?: { next?: string | null } };
    const page: Page = (await mirror.get<Page>(next)) ?? {};
    const items = page[key];
    if (Array.isArray(items)) out.push(...(items as T[]));
    next = page.links?.next ?? null;
  }
  return out;
}

const positive = (x: number | string | undefined): boolean => x !== undefined && Number(x) > 0;

/**
 * Every live WHBAR allowance of the hot account: any token allowance whose spender is the WHBAR
 * contract 0.0.15057 or whose token is WHBAR 0.0.15058, and any HBAR (crypto) allowance to 0.0.15057.
 * The worker aborts when this is non-empty.
 */
export async function findWhbarAllowances(mirror: MirrorGet, hotId: string): Promise<string[]> {
  const forbidden = TESTNET.whbarContractForbidden;
  const whbarToken = TESTNET.tokens.WHBAR.id;
  const problems: string[] = [];
  const tokens = await collect<TokenAllowance>(mirror, `/accounts/${hotId}/allowances/tokens?limit=100`, 'allowances');
  for (const a of tokens) {
    if (!positive(a.amount) && !positive(a.amount_granted)) continue;
    if (a.spender === forbidden || a.token_id === whbarToken) {
      problems.push(`token allowance ${a.token_id} → spender ${a.spender} (amount ${a.amount ?? a.amount_granted})`);
    }
  }
  const crypto = await collect<CryptoAllowance>(mirror, `/accounts/${hotId}/allowances/crypto?limit=100`, 'allowances');
  for (const a of crypto) {
    if (a.spender === forbidden && (positive(a.amount) || positive(a.amount_granted))) problems.push(`HBAR allowance → WHBAR contract ${forbidden} (amount ${a.amount ?? a.amount_granted})`);
  }
  return problems;
}
