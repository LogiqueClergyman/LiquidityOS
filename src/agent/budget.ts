/**
 * Hard daily LLM budget with reserve-then-settle, persisted in SQLite (`llm_calls`, migration #3).
 *
 * - `reserve(worstCaseUsd)` atomically checks `spentToday + worstCase <= cap` for the current UTC
 *   day and inserts a `reserved` row; returns a token, or null when the cap would be exceeded
 *   (a `denied` row with actual_usd = 0 is recorded for the audit trail).
 * - `settle(token, actualUsd, meta)` replaces the reservation with the actual cost and call metadata.
 * - Unsettled reservations count at their reserved amount (crash-safe, conservative).
 *
 * Day boundary is UTC (research/05 §5.5). A reservation stays on the day it was made.
 */
import { randomUUID } from 'node:crypto';
import type { DB } from '../store/db.ts';

export type LlmCallStatus =
  | 'reserved' // in flight (or crashed before settle)
  | 'denied' // budget cap would be exceeded; no call made
  | 'ok' // valid decision accepted
  | 'rejected' // model answered but validation rejected it
  | 'refusal'
  | 'truncated' // max_tokens / length
  | 'error'
  | 'timeout';

export interface SettleMeta {
  status: Exclude<LlmCallStatus, 'reserved' | 'denied'>;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latencyMs?: number;
  promptHash?: string;
  outputHash?: string;
  error?: string;
}

export interface ReserveMeta {
  provider?: string;
  model?: string;
  promptHash?: string;
}

export interface LlmBudgetOptions {
  dailyCapUsd: number;
  /** Clock in unix ms (injectable for tests). */
  now?: () => number;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const intOrNull = (v: number | undefined): number | null => (v !== undefined && Number.isFinite(v) ? Math.round(v) : null);

export class LlmBudget {
  readonly dailyCapUsd: number;
  private readonly now: () => number;

  constructor(
    private readonly db: DB,
    opts: LlmBudgetOptions,
  ) {
    if (!Number.isFinite(opts.dailyCapUsd) || opts.dailyCapUsd < 0) throw new Error('LlmBudget: dailyCapUsd must be a finite number >= 0');
    this.dailyCapUsd = opts.dailyCapUsd;
    this.now = opts.now ?? Date.now;
  }

  private spentOn(day: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_usd ELSE COALESCE(actual_usd, reserved_usd) END), 0) AS spent
         FROM llm_calls WHERE day = ?`,
      )
      .get(day) as { spent: number };
    return row.spent;
  }

  /** USD committed today (settled actuals + open reservations). */
  spentToday(): number {
    return this.spentOn(utcDay(this.now()));
  }

  remainingToday(): number {
    return Math.max(0, this.dailyCapUsd - this.spentToday());
  }

  /** Reserve `worstCaseUsd` for one call. Returns a token, or null if it would exceed today's cap. */
  reserve(worstCaseUsd: number, meta: ReserveMeta = {}): string | null {
    if (!Number.isFinite(worstCaseUsd) || worstCaseUsd < 0) return null;
    const ts = this.now();
    const day = utcDay(ts);
    const id = randomUUID();
    const run = this.db.transaction((): string | null => {
      const spent = this.spentOn(day);
      const allowed = spent + worstCaseUsd <= this.dailyCapUsd + 1e-12;
      this.db
        .prepare(
          `INSERT INTO llm_calls (id, day, created_at, provider, model, reserved_usd, actual_usd, status, prompt_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, day, ts, meta.provider ?? null, meta.model ?? null, worstCaseUsd, allowed ? null : 0, allowed ? 'reserved' : 'denied', meta.promptHash ?? null);
      return allowed ? id : null;
    });
    // IMMEDIATE takes the write lock up front so two processes cannot both pass the check.
    return run.immediate();
  }

  /** Replace a reservation with the actual cost. Throws on an unknown or already-settled token. */
  settle(token: string, actualUsd: number, meta: SettleMeta): void {
    const usd = Number.isFinite(actualUsd) && actualUsd > 0 ? actualUsd : 0;
    const res = this.db
      .prepare(
        `UPDATE llm_calls SET actual_usd = ?, status = ?,
           provider = COALESCE(?, provider), model = COALESCE(?, model),
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
           latency_ms = ?, prompt_hash = COALESCE(?, prompt_hash), output_hash = ?, error = ?
         WHERE id = ? AND status = 'reserved'`,
      )
      .run(
        usd,
        meta.status,
        meta.provider ?? null,
        meta.model ?? null,
        intOrNull(meta.inputTokens),
        intOrNull(meta.outputTokens),
        intOrNull(meta.cacheReadTokens),
        intOrNull(meta.cacheWriteTokens),
        intOrNull(meta.latencyMs),
        meta.promptHash ?? null,
        meta.outputHash ?? null,
        meta.error !== undefined ? meta.error.slice(0, 500) : null,
        token,
      );
    if (res.changes !== 1) throw new Error(`LlmBudget.settle: unknown or already settled token ${token}`);
  }

  /** The reserved amount of an open reservation (used when a timed-out call must keep it). */
  reservedUsd(token: string): number | undefined {
    const r = this.db.prepare('SELECT reserved_usd FROM llm_calls WHERE id = ?').get(token) as { reserved_usd: number } | undefined;
    return r?.reserved_usd;
  }
}
