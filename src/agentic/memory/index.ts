/**
 * Agent memory (research 15): hash-chained event log + caches (store), deterministic fingerprint, read-only tools
 * (reader), briefing digest, validated agent writes (ops), standing-rule registry (rules), claim checking (claims)
 * and owner controls (owner). No LLM calls anywhere in this module.
 *
 * Session flow: `prepareSession` (maintenance → freeze head → view/digest/reader) → tools read the frozen view →
 * commit: `store.appendEpisode(...)`, `registerRule(...)` for an accepted rule, `applyMemoryOps(...)` → grading later
 * appends day-1 and day-7 OUTCOMEs (`store.appendOutcome`, ts = horizon end).
 */
import type { ActiveRule, MemoryReader } from '../contract.ts';
import { maintainClaims } from './claims.ts';
import { renderDigest } from './digest.ts';
import { createMemoryReader } from './reader.ts';
import { activeRules, maintainRules } from './rules.ts';
import { emptyView, type MemoryStore, type MemoryView } from './store.ts';

export * from './store.ts';
export * from './fingerprint.ts';
export * from './claims.ts';
export * from './reader.ts';
export * from './digest.ts';
export * from './ops.ts';
export * from './rules.ts';
export * from './owner.ts';

export type MemoryMode = 'off' | 'read' | 'full';

export interface PreparedMemory {
  head: { seq: number; hash: string };
  view: MemoryView;
  digestJson: string;
  reader: MemoryReader;
  activeRules: ActiveRule[];
  maintenanceEvents: number;
}

export interface PrepareCtx {
  t: number;
  sessionN: number;
  hoursSinceLastSession: number | null;
  fp: Record<string, string> | null;
  lastRejected?: Array<[string, string | null, string]>;
  mode?: MemoryMode;
}

/** Session start: expire / renew / suspend by code (system events at t), freeze the head, render the digest. */
export function prepareSession(store: MemoryStore, ctx: PrepareCtx): PreparedMemory {
  const mode = ctx.mode ?? 'full';
  let k = 0;
  if (mode !== 'off') {
    k += maintainRules(store, ctx.t);
    k += maintainClaims(store, ctx.sessionN, ctx.t);
  }
  const head = store.head();
  const view = mode === 'off' ? emptyView(store.runId, ctx.t) : store.viewAt(ctx.t, head.seq);
  const digestCtx = { t: ctx.t, sessionN: ctx.sessionN, hoursSinceLastSession: ctx.hoursSinceLastSession, ...(ctx.lastRejected ? { lastRejected: ctx.lastRejected } : {}) };
  return {
    head,
    view,
    digestJson: renderDigest(view, digestCtx),
    reader: createMemoryReader(view, { t: ctx.t, sessionN: ctx.sessionN, fp: ctx.fp }),
    activeRules: activeRules(view, ctx.t),
    maintenanceEvents: k,
  };
}
