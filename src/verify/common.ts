/**
 * Shared pieces of `verify` (base: ./verify.ts, earning: ./verify-earn.ts): check list, deps, stored row shapes and
 * small helpers. No I/O.
 */
import type { EarnPolicyEngine } from '../earn/policy/index.ts';
import type { HistoricalPortfolioOptions } from '../earn/source.ts';
import type { Receipt } from '../ledger/receipts.ts';
import type { MirrorGet } from '../live/reconcile.ts';
import type { DB } from '../store/db.ts';

export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'INFO';

export interface VerifyCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface VerifyDeps {
  /** DB with cycles / receipts / runs (the API's store). */
  db: DB;
  /** Testnet mirror (topic messages, transactions). Required for `verifyReceiptSeq` and tx checks. */
  mirror?: MirrorGet;
  topicId?: string;
  /** Expected HCS payer (the hot account, whose key is the topic submit key). */
  expectedPayer?: string;
  /** History cache for compact replay snapshots (default: db). */
  historyDb?: DB;
  /**
   * Earning compact replay snapshots: options of the HistoricalPortfolioSource that rebuilds market(t) (series
   * lengths, staking history, liquidity model). Default: the code defaults (what the replay harness uses); the
   * stored summary's feeCalibration is always applied.
   */
  earnSourceOptions?: HistoricalPortfolioOptions;
  /**
   * Agent-mode cycles (earn-1.1.0): the policy engine of the run (default createEarnPolicyEngine(); tests and research
   * runs that used another simulator pass the same one so the engine policy and the tool outputs recompute exactly).
   */
  agentEngine?: EarnPolicyEngine;
}

export interface CycleRow {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  s: number;
  snapshot_hash: string;
  snapshot_json: string;
  evaluation_json: string;
  decision_json: string | null;
  policy_json: string | null;
  rail_json: string | null;
  chosen: string;
  action: string;
  nav_usd: number;
  receipt_seq: number | null;
}

export interface StoredDecision {
  source?: string;
  provider?: string;
  model?: string;
  promptHash?: string;
  outputHash?: string;
  rawText?: string;
  prompt?: { system?: string; user?: string };
  output?: { action?: string; candidateId?: string; anomalyFlags?: string[]; citedFigures?: Record<string, number>; justification?: string; riskNotes?: string[] };
  receipt?: Receipt;
  /** Earning records. */
  mode?: string;
  adjustments?: unknown;
  adjustedEvaluation?: unknown;
  adjustedEvaluationHash?: string | null;
  candidateAliases?: Record<string, string>;
}

export class Checks {
  readonly list: VerifyCheck[] = [];
  add(name: string, status: CheckStatus, detail: string): void {
    this.list.push({ name, status, detail });
  }
  ok(name: string, cond: boolean, pass: string, fail: string): boolean {
    this.add(name, cond ? 'PASS' : 'FAIL', cond ? pass : fail);
    return cond;
  }
}

export const short = (h: string | undefined | null, n = 12): string => (h ? `${h.slice(0, n)}…` : '∅');
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const parse = <T>(s: string | null | undefined): T | null => {
  if (typeof s !== 'string') return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
};
/** Same encoding as the stored evaluation (NaN / ±Infinity → null). */
export const viaJson = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
export const sameNum = (a: number | null | undefined, b: number | null | undefined): boolean => (a ?? null) === (b ?? null);
