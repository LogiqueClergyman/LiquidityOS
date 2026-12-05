/**
 * Agent memory store (research 15 §9): an append-only, hash-chained event log per run (`memory_events`) plus caches
 * (`mem_episodes`, `mem_notes`, `mem_rules`) that are a pure function of the log (`rebuild()` reproduces them exactly).
 *
 *   hash = sha256(prev_hash ‖ jcs({runId, seq, ts, kind, actor, sessionId, ref, payload})), genesis prev = 64 × '0'.
 *
 * `viewAt(t, maxSeq?)` reduces the events with seq ≤ maxSeq AND ts ≤ t into an in-memory frozen view: outcomes carry
 * ts = horizon end, so a view at t never sees an outcome that matures after t (no lookahead). Nothing is ever rewritten
 * or deleted; CLEAR is an event that sets a floor for derived state.
 */
import type { Claim, MemoryTag, StandingRule } from '../contract.ts';
import type { DB } from '../../store/db.ts';
import { jcs } from '../session/canonical.ts';
import { sha256Hex } from '../../lib/hash.ts';

/** Two rule specs are the same rule when they differ at most in their expiry (a renewal). */
export function sameRuleSpec(a: StandingRule, b: StandingRule): boolean {
  const { expiresInH: _a, ...ra } = a;
  const { expiresInH: _b, ...rb } = b;
  return jcs(ra) === jcs(rb);
}

export const GENESIS_HASH = '0'.repeat(64);

export const MEM_KINDS = ['EPISODE', 'OUTCOME', 'NOTE', 'NOTE_RETIRE', 'HYPOTHESIS', 'HYPOTHESIS_CLOSE', 'PLAN', 'RULE', 'RULE_STATE', 'RULE_FIRE', 'OWNER', 'SEED', 'CLEAR'] as const;
export type MemKind = (typeof MEM_KINDS)[number];
export type MemActor = 'system' | 'agent' | 'rule' | 'owner';

export interface MemEvent {
  runId: string;
  seq: number;
  ts: number;
  kind: MemKind;
  actor: MemActor;
  sessionId: string | null;
  ref: string;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

// ───────────────────────────────────────── payloads ─────────────────────────────────────────

export interface Forecast {
  mean: number;
  p05: number;
  p95: number;
}

export type EpisodeKind = 'SESSION' | 'RULE' | 'AUTO';
export type EpisodeAction = 'HOLD' | 'PROPOSE' | 'RECENTRE' | 'EXIT';
export type Confidence = 'low' | 'medium' | 'high';

export interface EpisodeInput {
  kind: EpisodeKind;
  ts: number;
  cycleId: string;
  sessionId: string | null;
  sessionN: number | null;
  ruleId: string | null;
  trigger: string[];
  /** Situation fingerprint buckets (fingerprint.ts). */
  fp: Record<string, string>;
  engineChoice: string;
  action: EpisodeAction;
  chosen: string;
  family: string;
  accepted: boolean;
  end: string | null;
  confidence: Confidence | null;
  fcst1: Forecast | null;
  fcst7: Forecast | null;
  pExit: number | null;
  fcstInc7: number | null;
  fcstFee7: number | null;
  engine7Mean: number | null;
  justification: string | null;
  /** Horizon ends (default ts + 1 d / ts + 7 d). */
  h1End?: number;
  h7End?: number;
}

export interface EpisodePayload extends Omit<EpisodeInput, 'ts' | 'h1End' | 'h7End'> {
  id: string;
  h1End: number;
  h7End: number;
}

export interface OutcomeInput {
  id: string; // D<n>
  day: 1 | 7;
  realUsd: number; // realized excess vs HOLD
  regretUsd: number; // best in hindsight − chosen (≥ 0)
  pct: number | null; // forecast percentile of the realized value (0..1)
  devVsEngineUsd: number | null; // realized(chosen) − realized(engine choice)
  best: string | null;
  exited: boolean | null;
  incRatio: number | null; // realized / forecast incentive income
  feeRatio: number | null; // realized / forecast fee income
}

export type NoteKind = 'LESSON' | 'OBSERVATION' | 'PROCEDURAL_PROPOSAL' | 'OWNER';
export type NoteTier = 'agent' | 'owner' | 'seed';

export interface NotePayload {
  id: string;
  version: number;
  kind: NoteKind;
  tier: NoteTier;
  text: string;
  tags: MemoryTag[];
  evidence: string[];
  claim: Claim | null;
  supersedes: string | null;
  confidence: Confidence | null;
  sessionN: number;
  expiresSession: number | null;
}

export interface HypothesisPayload {
  id: string;
  claim: Claim;
  text: string | null;
  sessionN: number;
  expiresSession: number;
}

export interface PlanPayload {
  text: string;
  reviewAfterSessions: number;
  sessionN: number;
}

export interface RulePayload {
  id: string;
  version: number;
  rule: StandingRule;
  createdTs: number;
  expiresTs: number;
  sessionN: number;
}

export type RuleStatus = 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'RETIRED';

export interface RuleStatePayload {
  id: string;
  version: number;
  status: RuleStatus;
  reason: string;
}

export interface RuleFirePayload {
  id: string;
  version: number;
  netVsHoldUsd: number | null;
  regretUsd: number | null;
  bufferUsd: number | null;
}

export type OwnerOp = { op: 'note'; note: NotePayload } | { op: 'pin'; id: string } | { op: 'unpin'; id: string } | { op: 'retire'; id: string; reason: string };

export type ClearScope = 'all' | 'notes' | 'hypotheses' | 'rules' | 'plan' | 'episodes';

// ───────────────────────────────────────── view ─────────────────────────────────────────

export interface EpisodeView extends EpisodePayload {
  seq: number;
  ts: number;
  out1: OutcomeInput | null;
  out7: OutcomeInput | null;
}

export interface NoteView extends NotePayload {
  seq: number;
  createdTs: number;
  state: 'active' | 'pinned' | 'retired';
  retiredReason: string | null;
}

export interface HypothesisView extends HypothesisPayload {
  seq: number;
  createdTs: number;
  state: 'open' | 'closed';
  closeReason: string | null;
}

export interface RuleFireView {
  t: number;
  netVsHoldUsd: number | null;
  regretUsd: number | null;
  bufferUsd: number | null;
}

export interface RuleView extends RulePayload {
  seq: number;
  status: RuleStatus;
  statusReason: string | null;
  fires: RuleFireView[];
}

export interface MemoryView {
  runId: string;
  t: number;
  /** Head of the chain prefix the view was built from (seq 0 / genesis when empty). */
  head: { seq: number; hash: string };
  episodes: EpisodeView[]; // seq order
  episodeById: Map<string, EpisodeView>;
  notes: Map<string, NoteView>; // latest version per id, insertion (seq) order
  hypotheses: Map<string, HypothesisView>;
  rules: Map<string, RuleView>; // latest version per id
  plan: (PlanPayload & { ts: number; seq: number }) | null;
  /** Every plan ever set (oldest → newest), for mem_notes PLAN_HISTORY. */
  plans: Array<PlanPayload & { ts: number; seq: number }>;
  /** Highest session counter seen (episodes / notes / plans), 0 when none. */
  lastSessionN: number;
}

// ───────────────────────────────────────── reducer (pure) ─────────────────────────────────────────

export function emptyView(runId: string, t: number): MemoryView {
  return { runId, t, head: { seq: 0, hash: GENESIS_HASH }, episodes: [], episodeById: new Map(), notes: new Map(), hypotheses: new Map(), rules: new Map(), plan: null, plans: [], lastSessionN: 0 };
}

function noteFrom(p: NotePayload, e: MemEvent, prev: NoteView | undefined): NoteView {
  return {
    ...p,
    seq: e.seq,
    createdTs: prev && prev.id === p.id ? prev.createdTs : e.ts,
    state: prev && prev.id === p.id && prev.state === 'pinned' ? 'pinned' : 'active',
    retiredReason: null,
  };
}

/** Apply one event to a view (mutates). Same semantics as the SQL cache maintenance in `applyToCache`. */
export function applyToView(v: MemoryView, e: MemEvent): void {
  v.head = { seq: e.seq, hash: e.hash };
  const p = e.payload;
  switch (e.kind) {
    case 'EPISODE': {
      const ep = { ...(p as unknown as EpisodePayload), seq: e.seq, ts: e.ts, out1: null, out7: null } as EpisodeView;
      v.episodes.push(ep);
      v.episodeById.set(ep.id, ep);
      if (ep.sessionN !== null) v.lastSessionN = Math.max(v.lastSessionN, ep.sessionN);
      break;
    }
    case 'OUTCOME': {
      const o = p as unknown as OutcomeInput;
      const ep = v.episodeById.get(o.id);
      if (ep) {
        if (o.day === 1) ep.out1 = o;
        else ep.out7 = o;
        // A rule fire's day-1 outcome becomes the fire's result (auto-suspend reads it): net = realized excess vs HOLD.
        if (o.day === 1 && ep.kind === 'RULE' && ep.ruleId) {
          const r = v.rules.get(ep.ruleId);
          const f = r?.fires.find((x) => x.t === ep.ts);
          if (f) {
            f.netVsHoldUsd = o.realUsd;
            f.regretUsd = o.regretUsd;
          }
        }
      }
      break;
    }
    case 'NOTE':
    case 'SEED': {
      const n = p as unknown as NotePayload;
      v.notes.set(n.id, noteFrom(n, e, v.notes.get(n.id)));
      if (n.supersedes) retireNote(v, n.supersedes, 'SUPERSEDED');
      v.lastSessionN = Math.max(v.lastSessionN, n.sessionN);
      break;
    }
    case 'NOTE_RETIRE':
      retireNote(v, String(p.id), String(p.reason));
      break;
    case 'HYPOTHESIS': {
      const h = p as unknown as HypothesisPayload;
      v.hypotheses.set(h.id, { ...h, seq: e.seq, createdTs: e.ts, state: 'open', closeReason: null });
      v.lastSessionN = Math.max(v.lastSessionN, h.sessionN);
      break;
    }
    case 'HYPOTHESIS_CLOSE':
      closeHypothesis(v, String(p.id), String(p.reason));
      break;
    case 'PLAN': {
      const pl = p as unknown as PlanPayload;
      v.plan = { ...pl, ts: e.ts, seq: e.seq };
      v.plans.push(v.plan);
      v.lastSessionN = Math.max(v.lastSessionN, pl.sessionN);
      break;
    }
    case 'RULE': {
      const r = p as unknown as RulePayload;
      const prev = v.rules.get(r.id);
      // A renewal (identical spec apart from the expiry) keeps the fire history, so results keep counting and an
      // auto-suspended rule cannot be revived just by renewing it (effectiveRuleStatus re-derives SUSPENDED from the fires).
      // Only a live renewal carries history (previous version ACTIVE/SUSPENDED and not yet expired): a suspension
      // therefore lasts until the rule expires (≤ 72 h cool-down); after that the same rule may be tried afresh.
      const live = prev !== undefined && (prev.status === 'ACTIVE' || prev.status === 'SUSPENDED') && e.ts < prev.expiresTs;
      const fires = live && prev && sameRuleSpec(prev.rule, r.rule) ? prev.fires.map((f) => ({ ...f })) : [];
      if (prev && (prev.status === 'ACTIVE' || prev.status === 'SUSPENDED')) {
        prev.status = 'RETIRED';
        prev.statusReason = 'REPLACED';
      }
      v.rules.set(r.id, { ...r, seq: e.seq, status: 'ACTIVE', statusReason: null, fires });
      break;
    }
    case 'RULE_STATE': {
      const s = p as unknown as RuleStatePayload;
      const r = v.rules.get(s.id);
      if (r && r.version === s.version) {
        r.status = s.status;
        r.statusReason = s.reason;
      }
      break;
    }
    case 'RULE_FIRE': {
      const f = p as unknown as RuleFirePayload;
      const r = v.rules.get(f.id);
      if (r && r.version === f.version) r.fires.push({ t: e.ts, netVsHoldUsd: f.netVsHoldUsd, regretUsd: f.regretUsd, bufferUsd: f.bufferUsd });
      break;
    }
    case 'OWNER': {
      const o = p as unknown as OwnerOp;
      if (o.op === 'note') {
        v.notes.set(o.note.id, noteFrom(o.note, e, v.notes.get(o.note.id)));
      } else if (o.op === 'pin' || o.op === 'unpin') {
        const n = v.notes.get(o.id);
        if (n && n.state !== 'retired') n.state = o.op === 'pin' ? 'pinned' : 'active';
      } else if (o.op === 'retire') {
        if (o.id.startsWith('N')) retireNote(v, o.id, o.reason);
        else if (o.id.startsWith('H')) closeHypothesis(v, o.id, o.reason);
        else if (o.id.startsWith('R')) {
          const r = v.rules.get(o.id);
          if (r && r.status !== 'RETIRED' && r.status !== 'EXPIRED') {
            r.status = 'RETIRED';
            r.statusReason = o.reason;
          }
        } else if (o.id === 'P') v.plan = null;
      }
      break;
    }
    case 'CLEAR': {
      const scope = String(p.scope) as ClearScope;
      const all = scope === 'all';
      if (all || scope === 'notes') for (const n of v.notes.values()) if (n.state !== 'retired') ((n.state = 'retired'), (n.retiredReason = 'CLEAR'));
      if (all || scope === 'hypotheses') for (const h of v.hypotheses.values()) if (h.state === 'open') ((h.state = 'closed'), (h.closeReason = 'CLEAR'));
      if (all || scope === 'rules')
        for (const r of v.rules.values()) if (r.status === 'ACTIVE' || r.status === 'SUSPENDED') ((r.status = 'RETIRED'), (r.statusReason = 'CLEAR'));
      if (all || scope === 'plan') v.plan = null;
      if (all || scope === 'episodes') {
        v.episodes = [];
        v.episodeById = new Map();
      }
      break;
    }
  }
}

function retireNote(v: MemoryView, id: string, reason: string): void {
  const n = v.notes.get(id);
  if (n && n.state !== 'retired') {
    n.state = 'retired';
    n.retiredReason = reason;
  }
}

function closeHypothesis(v: MemoryView, id: string, reason: string): void {
  const h = v.hypotheses.get(id);
  if (h && h.state === 'open') {
    h.state = 'closed';
    h.closeReason = reason;
  }
}

/** Pure: events (seq order) → view at t (events with ts > t are skipped). */
export function reduceEvents(runId: string, events: readonly MemEvent[], t: number): MemoryView {
  const v = emptyView(runId, t);
  for (const e of events) {
    if (e.ts > t) continue;
    applyToView(v, e);
  }
  // the head identifies the chain prefix, independent of the ts filter
  const last = events[events.length - 1];
  if (last) v.head = { seq: last.seq, hash: last.hash };
  return v;
}

// ───────────────────────────────────────── hashing ─────────────────────────────────────────

export function eventBody(e: Omit<MemEvent, 'prevHash' | 'hash'>): Record<string, unknown> {
  return { runId: e.runId, seq: e.seq, ts: e.ts, kind: e.kind, actor: e.actor, sessionId: e.sessionId, ref: e.ref, payload: e.payload };
}

export function eventHash(prevHash: string, e: Omit<MemEvent, 'prevHash' | 'hash'>): string {
  return sha256Hex(prevHash + jcs(eventBody(e)));
}

// ───────────────────────────────────────── store ─────────────────────────────────────────

interface EventRow {
  run_id: string;
  seq: number;
  ts: number;
  kind: string;
  actor: string;
  session_id: string | null;
  ref: string;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

function rowToEvent(r: EventRow): MemEvent {
  return {
    runId: r.run_id,
    seq: r.seq,
    ts: r.ts,
    kind: r.kind as MemKind,
    actor: r.actor as MemActor,
    sessionId: r.session_id,
    ref: r.ref,
    payload: JSON.parse(r.payload_json) as Record<string, unknown>,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

export interface AppendInput {
  ts: number;
  kind: MemKind;
  actor: MemActor;
  sessionId: string | null;
  ref: string;
  payload: Record<string, unknown>;
}

const DAY = 86_400;

export class MemoryStore {
  readonly db: DB;
  readonly runId: string;

  constructor(db: DB, runId: string) {
    this.db = db;
    this.runId = runId;
  }

  head(): { seq: number; hash: string } {
    const r = this.db.prepare('SELECT seq, hash FROM memory_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(this.runId) as { seq: number; hash: string } | undefined;
    return r ? { seq: r.seq, hash: r.hash } : { seq: 0, hash: GENESIS_HASH };
  }

  /** Append one event (and update the caches) atomically. Payloads are canonicalized (jcs) before hashing. */
  append(input: AppendInput): MemEvent {
    if (!(MEM_KINDS as readonly string[]).includes(input.kind)) throw new Error(`memory: unknown kind ${input.kind}`);
    if (!Number.isInteger(input.ts)) throw new Error('memory: ts must be an integer (unix s)');
    const run = this.db.transaction((): MemEvent => {
      const h = this.head();
      const payload = JSON.parse(jcs(input.payload)) as Record<string, unknown>;
      const body = { runId: this.runId, seq: h.seq + 1, ts: input.ts, kind: input.kind, actor: input.actor, sessionId: input.sessionId, ref: input.ref, payload };
      const hash = eventHash(h.hash, body);
      const e: MemEvent = { ...body, prevHash: h.hash, hash };
      this.db
        .prepare('INSERT INTO memory_events (run_id, seq, ts, kind, actor, session_id, ref, payload_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(this.runId, e.seq, e.ts, e.kind, e.actor, e.sessionId, e.ref, jcs(payload), e.prevHash, e.hash);
      applyToCache(this.db, e);
      return e;
    });
    return run();
  }

  events(opts: { maxSeq?: number; minSeq?: number } = {}): MemEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM memory_events WHERE run_id = ? AND seq >= ? AND seq <= ? ORDER BY seq')
      .all(this.runId, opts.minSeq ?? 0, opts.maxSeq ?? Number.MAX_SAFE_INTEGER) as EventRow[];
    return rows.map(rowToEvent);
  }

  /** Frozen view at t over the chain prefix seq ≤ maxSeq (default: current head). */
  viewAt(t: number, maxSeq?: number): MemoryView {
    return reduceEvents(this.runId, this.events({ maxSeq: maxSeq ?? this.head().seq }), t);
  }

  /** Recompute every hash; checks prev links, seq continuity and canonical payload bytes. */
  verifyChain(): { ok: true; n: number; head: string } | { ok: false; seq: number; reason: string } {
    const rows = this.db.prepare('SELECT * FROM memory_events WHERE run_id = ? ORDER BY seq').all(this.runId) as EventRow[];
    let prev = GENESIS_HASH;
    let expectSeq = 1;
    for (const r of rows) {
      if (r.seq !== expectSeq) return { ok: false, seq: r.seq, reason: 'SEQ_GAP' };
      if (r.prev_hash !== prev) return { ok: false, seq: r.seq, reason: 'PREV_MISMATCH' };
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(r.payload_json) as Record<string, unknown>;
      } catch {
        return { ok: false, seq: r.seq, reason: 'PAYLOAD_JSON' };
      }
      if (jcs(payload) !== r.payload_json) return { ok: false, seq: r.seq, reason: 'NOT_CANONICAL' };
      const h = eventHash(prev, { runId: r.run_id, seq: r.seq, ts: r.ts, kind: r.kind as MemKind, actor: r.actor as MemActor, sessionId: r.session_id, ref: r.ref, payload });
      if (h !== r.hash) return { ok: false, seq: r.seq, reason: 'HASH_MISMATCH' };
      prev = r.hash;
      expectSeq += 1;
    }
    return { ok: true, n: rows.length, head: prev };
  }

  /** Drop and rebuild this run's caches from the event log. */
  rebuild(): void {
    this.db.transaction(() => {
      for (const tbl of ['mem_episodes', 'mem_notes', 'mem_rules']) this.db.prepare(`DELETE FROM ${tbl} WHERE run_id = ?`).run(this.runId);
      for (const e of this.events()) applyToCache(this.db, e);
    })();
  }

  /** Next numeric id for a ref prefix (D, N, H, R, C) — max over refs and payload ids of the log + 1. */
  nextId(prefix: 'D' | 'N' | 'H' | 'R' | 'C'): string {
    const r = this.db
      .prepare(`SELECT MAX(CAST(SUBSTR(ref, 2) AS INTEGER)) AS m FROM memory_events WHERE run_id = ? AND ref GLOB ?`)
      .get(this.runId, `${prefix}[0-9]*`) as { m: number | null };
    return `${prefix}${(r.m ?? 0) + 1}`;
  }

  // ─────────────────────────────── typed appends ───────────────────────────────

  appendEpisode(input: EpisodeInput): MemEvent {
    const id = this.nextId('D');
    const { ts, h1End, h7End, ...rest } = input;
    const payload: EpisodePayload = { ...rest, id, h1End: h1End ?? ts + DAY, h7End: h7End ?? ts + 7 * DAY };
    return this.append({ ts, kind: 'EPISODE', actor: input.kind === 'RULE' ? 'rule' : 'system', sessionId: input.sessionId, ref: id, payload: payload as unknown as Record<string, unknown> });
  }

  /** OUTCOME of day 1 or 7; ts = that horizon end (never visible before it matures). */
  appendOutcome(o: OutcomeInput): MemEvent {
    const r = this.db.prepare('SELECT payload_json FROM memory_events WHERE run_id = ? AND kind = ? AND ref = ?').get(this.runId, 'EPISODE', o.id) as { payload_json: string } | undefined;
    if (!r) throw new Error(`memory: unknown episode ${o.id}`);
    const ep = JSON.parse(r.payload_json) as EpisodePayload;
    const ts = o.day === 1 ? ep.h1End : ep.h7End;
    return this.append({ ts, kind: 'OUTCOME', actor: 'system', sessionId: null, ref: o.id, payload: o as unknown as Record<string, unknown> });
  }

  appendNote(ts: number, sessionId: string | null, note: Omit<NotePayload, 'id' | 'version'> & { id?: string; version?: number }, actor: MemActor = 'agent'): MemEvent {
    const payload: NotePayload = { ...note, id: note.id ?? this.nextId('N'), version: note.version ?? 1 };
    return this.append({ ts, kind: 'NOTE', actor, sessionId, ref: payload.id, payload: payload as unknown as Record<string, unknown> });
  }

  retireNote(ts: number, sessionId: string | null, id: string, reason: string, actor: MemActor = 'agent'): MemEvent {
    return this.append({ ts, kind: 'NOTE_RETIRE', actor, sessionId, ref: id, payload: { id, reason } });
  }

  appendHypothesis(ts: number, sessionId: string | null, h: Omit<HypothesisPayload, 'id'>): MemEvent {
    const id = this.nextId('H');
    return this.append({ ts, kind: 'HYPOTHESIS', actor: 'agent', sessionId, ref: id, payload: { ...h, id } as unknown as Record<string, unknown> });
  }

  closeHypothesis(ts: number, sessionId: string | null, id: string, reason: string, actor: MemActor = 'agent'): MemEvent {
    return this.append({ ts, kind: 'HYPOTHESIS_CLOSE', actor, sessionId, ref: id, payload: { id, reason } });
  }

  appendPlan(ts: number, sessionId: string | null, plan: PlanPayload): MemEvent {
    return this.append({ ts, kind: 'PLAN', actor: 'agent', sessionId, ref: 'P', payload: plan as unknown as Record<string, unknown> });
  }

  appendRule(ts: number, sessionId: string | null, r: RulePayload): MemEvent {
    return this.append({ ts, kind: 'RULE', actor: 'agent', sessionId, ref: r.id, payload: r as unknown as Record<string, unknown> });
  }

  appendRuleState(ts: number, sessionId: string | null, s: RuleStatePayload, actor: MemActor = 'system'): MemEvent {
    return this.append({ ts, kind: 'RULE_STATE', actor, sessionId, ref: s.id, payload: s as unknown as Record<string, unknown> });
  }

  appendRuleFire(ts: number, f: RuleFirePayload): MemEvent {
    return this.append({ ts, kind: 'RULE_FIRE', actor: 'rule', sessionId: null, ref: f.id, payload: f as unknown as Record<string, unknown> });
  }

  appendOwner(ts: number, op: OwnerOp): MemEvent {
    const ref = op.op === 'note' ? op.note.id : op.id;
    return this.append({ ts, kind: 'OWNER', actor: 'owner', sessionId: null, ref, payload: op as unknown as Record<string, unknown> });
  }

  appendSeed(ts: number, note: NotePayload): MemEvent {
    return this.append({ ts, kind: 'SEED', actor: 'owner', sessionId: null, ref: note.id, payload: note as unknown as Record<string, unknown> });
  }

  appendClear(ts: number, scope: ClearScope, actor: MemActor = 'owner'): MemEvent {
    return this.append({ ts, kind: 'CLEAR', actor, sessionId: null, ref: this.nextId('C'), payload: { scope } });
  }
}

// ───────────────────────────────────────── caches ─────────────────────────────────────────

const b = (x: boolean | null | undefined): number | null => (x === null || x === undefined ? null : x ? 1 : 0);

function upsertNoteRow(db: DB, runId: string, n: NotePayload, kind: string, tier: string, e: MemEvent, ownerState: string): void {
  const prevCreated = db.prepare('SELECT created_ts, owner_state FROM mem_notes WHERE run_id = ? AND id = ? ORDER BY version DESC LIMIT 1').get(runId, n.id) as
    | { created_ts: number; owner_state: string }
    | undefined;
  const state = prevCreated && prevCreated.owner_state === 'pinned' ? 'pinned' : ownerState;
  db.prepare(
    `INSERT OR REPLACE INTO mem_notes (run_id, id, version, kind, tier, text, tags_json, claim_json, evidence_json, confidence, created_session, created_ts, expires_session, supersedes, owner_state, event_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    n.id,
    n.version,
    kind,
    tier,
    n.text,
    jcs(n.tags),
    n.claim ? jcs(n.claim) : null,
    jcs(n.evidence),
    n.confidence,
    n.sessionN,
    prevCreated ? prevCreated.created_ts : e.ts,
    n.expiresSession,
    n.supersedes,
    state,
    e.seq,
  );
}

function setNoteState(db: DB, runId: string, id: string, from: string[], to: string): void {
  const r = db.prepare('SELECT version, owner_state FROM mem_notes WHERE run_id = ? AND id = ? ORDER BY version DESC LIMIT 1').get(runId, id) as { version: number; owner_state: string } | undefined;
  if (r && from.includes(r.owner_state)) db.prepare('UPDATE mem_notes SET owner_state = ? WHERE run_id = ? AND id = ? AND version = ?').run(to, runId, id, r.version);
}

function setRuleStatus(db: DB, runId: string, id: string, version: number | null, from: string[], to: string, reason: string): void {
  const r = db.prepare('SELECT version, status FROM mem_rules WHERE run_id = ? AND id = ? ORDER BY version DESC LIMIT 1').get(runId, id) as { version: number; status: string } | undefined;
  if (!r || (version !== null && r.version !== version) || !from.includes(r.status)) return;
  db.prepare('UPDATE mem_rules SET status = ?, suspended_reason = ? WHERE run_id = ? AND id = ? AND version = ?').run(to, reason, runId, id, r.version);
}

/** Cache maintenance for one event (must mirror `applyToView`). */
export function applyToCache(db: DB, e: MemEvent): void {
  const run = e.runId;
  const p = e.payload;
  switch (e.kind) {
    case 'EPISODE': {
      const ep = p as unknown as EpisodePayload;
      db.prepare(
        `INSERT OR REPLACE INTO mem_episodes (run_id, id, seq, ts, kind, cycle_id, session_id, session_n, rule_id, trigger_json, fp_json, engine_choice, action, chosen, family, accepted, end_code, confidence,
          fcst1_mean, fcst1_p05, fcst1_p95, fcst7_mean, fcst7_p05, fcst7_p95, fcst_pexit, fcst_inc7, fcst_fee7, engine7_mean, justification, h1_end, h7_end)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run,
        ep.id,
        e.seq,
        e.ts,
        ep.kind,
        ep.cycleId,
        ep.sessionId,
        ep.sessionN,
        ep.ruleId,
        jcs(ep.trigger),
        jcs(ep.fp),
        ep.engineChoice,
        ep.action,
        ep.chosen,
        ep.family,
        ep.accepted ? 1 : 0,
        ep.end,
        ep.confidence,
        ep.fcst1?.mean ?? null,
        ep.fcst1?.p05 ?? null,
        ep.fcst1?.p95 ?? null,
        ep.fcst7?.mean ?? null,
        ep.fcst7?.p05 ?? null,
        ep.fcst7?.p95 ?? null,
        ep.pExit,
        ep.fcstInc7,
        ep.fcstFee7,
        ep.engine7Mean,
        ep.justification,
        ep.h1End,
        ep.h7End,
      );
      break;
    }
    case 'OUTCOME': {
      const o = p as unknown as OutcomeInput;
      if (o.day === 1) {
        db.prepare('UPDATE mem_episodes SET matured1 = 1, real1 = ?, regret1 = ?, pct1 = ? WHERE run_id = ? AND id = ?').run(o.realUsd, o.regretUsd, o.pct, run, o.id);
        // rule fire results (cache of the view logic above): add the fire's day-1 net to its rule
        const epRow = db.prepare("SELECT kind, rule_id FROM mem_episodes WHERE run_id = ? AND id = ?").get(run, o.id) as { kind: string; rule_id: string | null } | undefined;
        if (epRow && epRow.kind === 'RULE' && epRow.rule_id) {
          db.prepare(
            'UPDATE mem_rules SET net_vs_hold_usd = COALESCE(net_vs_hold_usd, 0) + ? WHERE run_id = ? AND id = ? AND version = (SELECT MAX(version) FROM mem_rules WHERE run_id = ? AND id = ?)',
          ).run(o.realUsd, run, epRow.rule_id, run, epRow.rule_id);
        }
      }
      else
        db.prepare(
          'UPDATE mem_episodes SET matured7 = 1, real7 = ?, regret7 = ?, pct7 = ?, dev_vs_engine7 = ?, best7 = ?, exited7 = ?, inc_ratio7 = ?, fee_ratio7 = ? WHERE run_id = ? AND id = ?',
        ).run(o.realUsd, o.regretUsd, o.pct, o.devVsEngineUsd, o.best, b(o.exited), o.incRatio, o.feeRatio, run, o.id);
      break;
    }
    case 'NOTE':
    case 'SEED': {
      const n = p as unknown as NotePayload;
      upsertNoteRow(db, run, n, n.kind, n.tier, e, 'active');
      if (n.supersedes) setNoteState(db, run, n.supersedes, ['active', 'pinned'], 'retired');
      break;
    }
    case 'NOTE_RETIRE':
      setNoteState(db, run, String(p.id), ['active', 'pinned'], 'retired');
      break;
    case 'HYPOTHESIS': {
      const h = p as unknown as HypothesisPayload;
      upsertNoteRow(
        db,
        run,
        { id: h.id, version: 1, kind: 'OBSERVATION', tier: 'agent', text: h.text ?? '', tags: [], evidence: [], claim: h.claim, supersedes: null, confidence: null, sessionN: h.sessionN, expiresSession: h.expiresSession },
        'HYPOTHESIS',
        'agent',
        e,
        'active',
      );
      break;
    }
    case 'HYPOTHESIS_CLOSE':
      setNoteState(db, run, String(p.id), ['active'], 'retired');
      break;
    case 'PLAN':
      break; // derived from the log only
    case 'RULE': {
      const r = p as unknown as RulePayload;
      // renewal with an identical spec carries fires/results over (same rule as the view logic)
      const prevRow = db
        .prepare('SELECT spec_json, status, expires_ts, fires_total, last_fire_ts, net_vs_hold_usd FROM mem_rules WHERE run_id = ? AND id = ? ORDER BY version DESC LIMIT 1')
        .get(run, r.id) as { spec_json: string; status: string; expires_ts: number; fires_total: number; last_fire_ts: number | null; net_vs_hold_usd: number | null } | undefined;
      const liveRow = prevRow && (prevRow.status === 'ACTIVE' || prevRow.status === 'SUSPENDED') && e.ts < prevRow.expires_ts;
      const carry = liveRow && prevRow && sameRuleSpec(JSON.parse(prevRow.spec_json) as StandingRule, r.rule) ? prevRow : undefined;
      setRuleStatus(db, run, r.id, null, ['ACTIVE', 'SUSPENDED'], 'RETIRED', 'REPLACED');
      db.prepare(
        `INSERT OR REPLACE INTO mem_rules (run_id, id, version, status, spec_json, created_session, created_ts, expires_ts, fires_total, last_fire_ts, net_vs_hold_usd, suspended_reason, event_seq)
         VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(run, r.id, r.version, jcs(r.rule), r.sessionN, r.createdTs, r.expiresTs, carry?.fires_total ?? 0, carry?.last_fire_ts ?? null, carry?.net_vs_hold_usd ?? null, e.seq);
      break;
    }
    case 'RULE_STATE': {
      const s = p as unknown as RuleStatePayload;
      db.prepare('UPDATE mem_rules SET status = ?, suspended_reason = ? WHERE run_id = ? AND id = ? AND version = ?').run(s.status, s.reason, run, s.id, s.version);
      break;
    }
    case 'RULE_FIRE': {
      const f = p as unknown as RuleFirePayload;
      db.prepare(
        'UPDATE mem_rules SET fires_total = fires_total + 1, last_fire_ts = ?, net_vs_hold_usd = CASE WHEN ? IS NULL THEN net_vs_hold_usd ELSE COALESCE(net_vs_hold_usd, 0) + ? END WHERE run_id = ? AND id = ? AND version = ?',
      ).run(e.ts, f.netVsHoldUsd, f.netVsHoldUsd, run, f.id, f.version);
      break;
    }
    case 'OWNER': {
      const o = p as unknown as OwnerOp;
      if (o.op === 'note') upsertNoteRow(db, run, o.note, o.note.kind, o.note.tier, e, 'active');
      else if (o.op === 'pin') setNoteState(db, run, o.id, ['active'], 'pinned');
      else if (o.op === 'unpin') setNoteState(db, run, o.id, ['pinned'], 'active');
      else if (o.op === 'retire') {
        if (o.id.startsWith('N')) setNoteState(db, run, o.id, ['active', 'pinned'], 'retired');
        else if (o.id.startsWith('H')) setNoteState(db, run, o.id, ['active'], 'retired');
        else if (o.id.startsWith('R')) setRuleStatus(db, run, o.id, null, ['ACTIVE', 'SUSPENDED'], 'RETIRED', o.reason);
      }
      break;
    }
    case 'CLEAR': {
      const scope = String(p.scope) as ClearScope;
      const all = scope === 'all';
      if (all || scope === 'notes') db.prepare("UPDATE mem_notes SET owner_state = 'retired' WHERE run_id = ? AND kind <> 'HYPOTHESIS' AND owner_state <> 'retired'").run(run);
      if (all || scope === 'hypotheses') db.prepare("UPDATE mem_notes SET owner_state = 'retired' WHERE run_id = ? AND kind = 'HYPOTHESIS' AND owner_state <> 'retired'").run(run);
      if (all || scope === 'rules') db.prepare("UPDATE mem_rules SET status = 'RETIRED', suspended_reason = 'CLEAR' WHERE run_id = ? AND status IN ('ACTIVE','SUSPENDED')").run(run);
      if (all || scope === 'episodes') db.prepare('DELETE FROM mem_episodes WHERE run_id = ?').run(run);
      break;
    }
  }
}
