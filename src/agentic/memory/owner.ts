/**
 * Owner controls (research 15 §5.5 #10, §8.4): add an owner note, pin / unpin, retire (note, hypothesis, rule or the
 * plan), clear by kind or all, and seed notes. Each is an OWNER / CLEAR / SEED event, so history is never rewritten.
 * Owner text passes the same sanitizer and (in anonymized runs) the leak denylist; owner notes never expire.
 */
import type { MemoryTag } from '../contract.ts';
import { sanitizeText } from '../../agent/prompt.ts';
import { leakScan } from '../session/anonymize.ts';
import { MAX_TEXT } from './ops.ts';
import type { ClearScope, MemEvent, MemoryStore, NotePayload } from './store.ts';

export type OwnerResult = { ok: true; event: MemEvent } | { ok: false; reason: string };

function ownerText(raw: string, anonymized: boolean): { ok: true; text: string } | { ok: false; reason: string } {
  if (raw.length > MAX_TEXT) return { ok: false, reason: 'TEXT_TOO_LONG' };
  const text = sanitizeText(raw, MAX_TEXT);
  if (text === '') return { ok: false, reason: 'TEXT_REQUIRED' };
  if (anonymized) {
    const leaks = leakScan(text);
    if (leaks.length > 0) return { ok: false, reason: `LEAK_${(leaks[0] ?? '').toUpperCase().replace(/\s+/g, '_')}` };
  }
  return { ok: true, text };
}

export function addOwnerNote(store: MemoryStore, t: number, text: string, opts: { tags?: MemoryTag[]; anonymized?: boolean; sessionN?: number } = {}): OwnerResult {
  const tx = ownerText(text, opts.anonymized ?? true);
  if (!tx.ok) return tx;
  const view = store.viewAt(t);
  const note: NotePayload = {
    id: store.nextId('N'),
    version: 1,
    kind: 'OWNER',
    tier: 'owner',
    text: tx.text,
    tags: (opts.tags ?? []).slice(0, 4),
    evidence: [],
    claim: null,
    supersedes: null,
    confidence: null,
    sessionN: opts.sessionN ?? view.lastSessionN,
    expiresSession: null,
  };
  return { ok: true, event: store.appendOwner(t, { op: 'note', note }) };
}

export function pinNote(store: MemoryStore, t: number, id: string, pin = true): OwnerResult {
  const n = store.viewAt(t).notes.get(id);
  if (!n || n.state === 'retired') return { ok: false, reason: 'UNKNOWN_OR_RETIRED' };
  if ((n.state === 'pinned') === pin) return { ok: false, reason: pin ? 'ALREADY_PINNED' : 'NOT_PINNED' };
  return { ok: true, event: store.appendOwner(t, pin ? { op: 'pin', id } : { op: 'unpin', id }) };
}

/** Retire a note (N…), close a hypothesis (H…), retire a rule (R…) or drop the plan ('P'). */
export function ownerRetire(store: MemoryStore, t: number, id: string, reason = 'OWNER'): OwnerResult {
  const v = store.viewAt(t);
  const exists =
    (id.startsWith('N') && v.notes.get(id)?.state !== undefined && v.notes.get(id)?.state !== 'retired') ||
    (id.startsWith('H') && v.hypotheses.get(id)?.state === 'open') ||
    (id.startsWith('R') && ['ACTIVE', 'SUSPENDED'].includes(v.rules.get(id)?.status ?? '')) ||
    (id === 'P' && v.plan !== null);
  if (!exists) return { ok: false, reason: 'NOTHING_TO_RETIRE' };
  return { ok: true, event: store.appendOwner(t, { op: 'retire', id, reason: sanitizeText(reason, 60) || 'OWNER' }) };
}

export function ownerClear(store: MemoryStore, t: number, scope: ClearScope): OwnerResult {
  if (!['all', 'notes', 'hypotheses', 'rules', 'plan', 'episodes'].includes(scope)) return { ok: false, reason: 'SCOPE' };
  return { ok: true, event: store.appendClear(t, scope) };
}

/** Seed notes (owner-approved, tier 'seed', provenance in the text's source tag). Forbidden for holdout replays by the caller. */
export function seedNotes(store: MemoryStore, t: number, notes: Array<{ text: string; tags?: MemoryTag[] }>, opts: { anonymized?: boolean } = {}): OwnerResult[] {
  return notes.map((s) => {
    const tx = ownerText(s.text, opts.anonymized ?? true);
    if (!tx.ok) return tx;
    const note: NotePayload = {
      id: store.nextId('N'),
      version: 1,
      kind: 'OWNER',
      tier: 'seed',
      text: tx.text,
      tags: (s.tags ?? []).slice(0, 4),
      evidence: [],
      claim: null,
      supersedes: null,
      confidence: null,
      sessionN: 0,
      expiresSession: null,
    };
    return { ok: true, event: store.appendSeed(t, note) } as OwnerResult;
  });
}
