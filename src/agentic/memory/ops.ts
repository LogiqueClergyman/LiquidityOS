/**
 * Validation and application of the agent's memory writes (`submit_decision.memory`, research 15 §5.2).
 * Each failing op is rejected with a reason; rejections never block the decision. Checks:
 *  - evidence ids (D…, N…, R…, H…) exist in the frozen view (visible at t), are not from this session and, when
 *    `visibleIds` is given, were shown to the session;
 *  - enums (kind, tags, confidence, claim metric/op/filters), claim minN ≥ 20 (integer), window 1..500;
 *  - text: `sanitizeText` (src/agent/prompt.ts) and ≤ 240 chars; in anonymized runs a leak denylist (real token /
 *    venue / pool names, '0.0.' ids, ISO dates, years, epoch numbers, epoch timestamps) and the numbers rule (only
 *    numbers from this session's briefing/tool outputs, or integers ≤ 100; ids such as D117/POOL_1 are not numbers);
 *  - no duplicate claim within a 20-session cooldown; active caps 30 notes / 3 hypotheses / 3 rules;
 *  - per-session limits: plan ≤ 1, notes ≤ 2, hypothesis ops ≤ 2, rule retire ≤ 1.
 */
import type { Claim, ClaimMetric, MemoryOps, MemoryTag } from '../contract.ts';
import { sanitizeText } from '../../agent/prompt.ts';
import { sha256Hex } from '../../lib/hash.ts';
import { leakScan } from '../session/anonymize.ts';
import { jcs } from '../session/canonical.ts';
import { HYPOTHESIS_EXPIRY_SESSIONS, MAX_WINDOW, MIN_CLAIM_N, NOTE_EXPIRY_SESSIONS } from './claims.ts';
import { effectiveRuleStatus, retireRule } from './rules.ts';
import type { MemEvent, MemoryStore, MemoryView } from './store.ts';

export const MAX_TEXT = 240;
export const MAX_ACTIVE_NOTES = 30;
export const MAX_ACTIVE_HYPOTHESES = 3;
export const MAX_NOTES_PER_SESSION = 2;
export const MAX_HYP_OPS_PER_SESSION = 2;
export const CLAIM_COOLDOWN_SESSIONS = 20;

const TAGS: readonly MemoryTag[] = ['incentives', 'volatility', 'range', 'costs', 'epoch', 'crowding', 'exits', 'sizing', 'risk', 'timing'];
const METRICS: readonly ClaimMetric[] = ['incentiveRatioChosen', 'feeRatioChosen', 'in90Band', 'executeMeanVsHoldUsd', 'meanRegretUsd', 'ruleNetVsHoldUsd', 'exitRate'];
const FAMILIES = ['POOL_1_RANGE', 'POOL_2_FULL', 'POOL_3_RANGE', 'POOL_4_FULL', 'RESERVE', 'HOLD'];
const NOTE_KINDS = ['LESSON', 'OBSERVATION', 'PROCEDURAL_PROPOSAL'] as const;

export interface OpsCtx {
  sessionSeq: number; // session counter n
  sessionId: string;
  t: number;
  /** Ids shown to this session (briefing + tool outputs); null = any id visible in the view. */
  visibleIds: ReadonlySet<string> | null;
  /** Numbers present in this session's briefing and tool outputs (display precision). */
  sessionNumbers: readonly number[];
  anonymized: boolean;
}

export interface OpsResult {
  accepted: Array<{ op: string; ref: string }>;
  rejected: Array<{ op: string; ref: string | null; reason: string }>;
  /** sha256(jcs([appended event hashes])), null when nothing was appended. */
  writeHash: string | null;
}

// ───────────────────────────────── text checks ─────────────────────────────────

const ID_TOKEN_RE = /\b(?:POOL_\d|TOKEN_[A-C]|[DNHRP]\d+|t\d+|W\d+(?:\.\d+)?)\b/g;
const NUM_RE = /-?\d+(?:\.\d+)?/g;

/** Leak denylist + numbers rule. Returns the first problem or null. */
export function textProblem(text: string, sessionNumbers: readonly number[]): string | null {
  const leaks = leakScan(text);
  if (leaks.length > 0) return `LEAK_${leaks[0]?.toUpperCase().replace(/\s+/g, '_')}`;
  if (/\b0\.0\./.test(text)) return 'LEAK_LEDGER_ID';
  if (/\b(?:19|20)\d{2}\b/.test(text)) return 'LEAK_YEAR';
  if (/\bepoch\s*(?:#|no\.?|number)?\s*\d+/i.test(text)) return 'LEAK_EPOCH_NUMBER';
  if (/\b\d{9,}\b/.test(text)) return 'LEAK_TIMESTAMP';
  if (/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i.test(text)) return 'LEAK_DATE';
  const stripped = text.replace(ID_TOKEN_RE, ' ');
  for (const m of stripped.match(NUM_RE) ?? []) {
    const x = Number(m);
    if (!Number.isFinite(x)) continue;
    if (Number.isInteger(x) && Math.abs(x) <= 100) continue;
    if (sessionNumbers.some((s) => Math.abs(Math.abs(s) - Math.abs(x)) < 1e-9)) continue;
    return `NUMBER_NOT_FROM_SESSION_${m}`;
  }
  return null;
}

function checkText(raw: unknown, ctx: OpsCtx, required: boolean): { ok: true; text: string | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined || raw === '') return required ? { ok: false, reason: 'TEXT_REQUIRED' } : { ok: true, text: null };
  if (typeof raw !== 'string') return { ok: false, reason: 'TEXT_TYPE' };
  if (raw.length > MAX_TEXT) return { ok: false, reason: 'TEXT_TOO_LONG' };
  const text = sanitizeText(raw, MAX_TEXT);
  if (text === '') return required ? { ok: false, reason: 'TEXT_REQUIRED' } : { ok: true, text: null };
  if (ctx.anonymized) {
    const p = textProblem(text, ctx.sessionNumbers);
    if (p) return { ok: false, reason: p };
  }
  return { ok: true, text };
}

export function claimProblem(c: Claim | null | undefined): string | null {
  if (!c || typeof c !== 'object') return 'CLAIM_MISSING';
  if (!METRICS.includes(c.metric)) return 'CLAIM_METRIC';
  if (c.op !== '>=' && c.op !== '<=') return 'CLAIM_OP';
  if (typeof c.threshold !== 'number' || !Number.isFinite(c.threshold)) return 'CLAIM_THRESHOLD';
  if (!Number.isInteger(c.minN) || c.minN < MIN_CLAIM_N) return 'CLAIM_MIN_N';
  if (!Number.isInteger(c.window) || c.window < 1 || c.window > MAX_WINDOW) return 'CLAIM_WINDOW';
  const f = c.filter;
  if (!f || typeof f !== 'object') return 'CLAIM_FILTER';
  if (f.trigger !== null && (typeof f.trigger !== 'string' || !/^[A-Z0-9_]{1,40}$/i.test(f.trigger))) return 'CLAIM_TRIGGER';
  if (f.family !== null && !FAMILIES.includes(f.family)) return 'CLAIM_FAMILY';
  if (f.incentiveTrend !== null && !['down', 'flat', 'up'].includes(f.incentiveTrend)) return 'CLAIM_INCENTIVE_TREND';
  if (f.volRegime !== null && !['low', 'mid', 'high'].includes(f.volRegime)) return 'CLAIM_VOL_REGIME';
  if (f.epochPhase !== null && !['lt12h', '12to48h', 'gt48h'].includes(f.epochPhase)) return 'CLAIM_EPOCH_PHASE';
  return null;
}

/** Canonical claim (only the schema fields) and its hash. */
export function normalizeClaim(c: Claim): Claim {
  return {
    metric: c.metric,
    filter: { trigger: c.filter.trigger, family: c.filter.family, incentiveTrend: c.filter.incentiveTrend, volRegime: c.filter.volRegime, epochPhase: c.filter.epochPhase },
    op: c.op,
    threshold: c.threshold,
    minN: c.minN,
    window: c.window,
  };
}

export function claimHash(c: Claim): string {
  return sha256Hex(jcs(normalizeClaim(c)));
}

function evidenceProblem(view: MemoryView, ids: unknown, ctx: OpsCtx): string | null {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8) return 'EVIDENCE_COUNT';
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[DNRH][1-9]\d*$/.test(id)) return 'EVIDENCE_ID';
    if (ctx.visibleIds && !ctx.visibleIds.has(id)) return `EVIDENCE_NOT_SHOWN_${id}`;
    let ok = false;
    let fromSession = false;
    if (id.startsWith('D')) {
      const e = view.episodeById.get(id);
      ok = !!e && e.ts <= ctx.t;
      fromSession = !!e && e.sessionId === ctx.sessionId;
    } else if (id.startsWith('N')) {
      const n = view.notes.get(id);
      ok = !!n && n.createdTs <= ctx.t;
      fromSession = !!n && n.sessionN >= ctx.sessionSeq;
    } else if (id.startsWith('R')) {
      const r = view.rules.get(id);
      ok = !!r && r.createdTs <= ctx.t;
      fromSession = !!r && r.sessionN >= ctx.sessionSeq;
    } else {
      const h = view.hypotheses.get(id);
      ok = !!h && h.createdTs <= ctx.t;
      fromSession = !!h && h.sessionN >= ctx.sessionSeq;
    }
    if (!ok) return `EVIDENCE_NOT_VISIBLE_${id}`;
    if (fromSession) return `EVIDENCE_FROM_THIS_SESSION_${id}`;
  }
  return null;
}

/** Claim hashes used by notes/hypotheses created within the cooldown. */
function recentClaimHashes(view: MemoryView, sessionN: number): Set<string> {
  const s = new Set<string>();
  for (const n of view.notes.values()) if (n.claim && n.sessionN > sessionN - CLAIM_COOLDOWN_SESSIONS) s.add(claimHash(n.claim));
  for (const h of view.hypotheses.values()) if (h.sessionN > sessionN - CLAIM_COOLDOWN_SESSIONS) s.add(claimHash(h.claim));
  return s;
}

// ───────────────────────────────── apply ─────────────────────────────────

export function applyMemoryOps(store: MemoryStore, view: MemoryView, ops: MemoryOps | null, ctx: OpsCtx): OpsResult {
  const res: OpsResult = { accepted: [], rejected: [], writeHash: null };
  if (!ops) return res;
  const appended: MemEvent[] = [];
  const reject = (op: string, ref: string | null, reason: string): void => {
    res.rejected.push({ op, ref, reason });
  };
  const usedClaims = recentClaimHashes(view, ctx.sessionSeq);

  // plan (≤ 1)
  if (ops.plan) {
    const tx = checkText(ops.plan.text, ctx, true);
    const r = ops.plan.reviewAfterSessions;
    if (!tx.ok) reject('plan', 'P', tx.reason);
    else if (!Number.isInteger(r) || r < 3 || r > 30) reject('plan', 'P', 'REVIEW_AFTER_RANGE');
    else {
      appended.push(store.appendPlan(ctx.t, ctx.sessionId, { text: tx.text as string, reviewAfterSessions: r, sessionN: ctx.sessionSeq }));
      res.accepted.push({ op: 'plan', ref: 'P' });
    }
  }

  // hypotheses (≤ 2 ops; ≤ 3 open)
  let openCount = [...view.hypotheses.values()].filter((h) => h.state === 'open').length;
  const closed = new Set<string>();
  (ops.hypotheses ?? []).forEach((h, i) => {
    const op = `hypothesis[${i}]`;
    if (i >= MAX_HYP_OPS_PER_SESSION) return reject(op, h?.ref ?? null, 'RATE_LIMIT');
    if (!h || (h.op !== 'open' && h.op !== 'close')) return reject(op, null, 'HYP_OP');
    if (h.op === 'close') {
      const ref = h.ref ?? '';
      const cur = view.hypotheses.get(ref);
      if (!cur || cur.state !== 'open' || closed.has(ref)) return reject(op, h.ref, 'HYP_NOT_OPEN');
      const tx = checkText(h.text, ctx, false);
      if (!tx.ok) return reject(op, ref, tx.reason);
      appended.push(store.closeHypothesis(ctx.t, ctx.sessionId, ref, tx.text ? `AGENT: ${tx.text}` : 'AGENT'));
      closed.add(ref);
      openCount -= 1;
      res.accepted.push({ op, ref });
      return;
    }
    const cp = claimProblem(h.claim);
    if (cp) return reject(op, null, cp);
    const claim = normalizeClaim(h.claim as Claim);
    const ch = claimHash(claim);
    if (usedClaims.has(ch)) return reject(op, null, 'DUPLICATE_CLAIM');
    if (openCount >= MAX_ACTIVE_HYPOTHESES) return reject(op, null, 'HYP_CAP');
    const tx = checkText(h.text, ctx, false);
    if (!tx.ok) return reject(op, null, tx.reason);
    const e = store.appendHypothesis(ctx.t, ctx.sessionId, { claim, text: tx.text, sessionN: ctx.sessionSeq, expiresSession: ctx.sessionSeq + HYPOTHESIS_EXPIRY_SESSIONS });
    appended.push(e);
    usedClaims.add(ch);
    openCount += 1;
    res.accepted.push({ op, ref: e.ref });
  });

  // notes (≤ 2; ≤ 30 active agent notes)
  let activeNotes = [...view.notes.values()].filter((n) => n.tier === 'agent' && n.state !== 'retired').length;
  const superseded = new Set<string>();
  (ops.notes ?? []).forEach((n, i) => {
    const op = `note[${i}]`;
    if (i >= MAX_NOTES_PER_SESSION) return reject(op, null, 'RATE_LIMIT');
    if (!n || !(NOTE_KINDS as readonly string[]).includes(n.kind)) return reject(op, null, 'NOTE_KIND');
    if (!Array.isArray(n.tags) || n.tags.length > 4 || n.tags.some((t) => !TAGS.includes(t)) || new Set(n.tags).size !== n.tags.length) return reject(op, null, 'TAGS');
    if (!['low', 'medium', 'high'].includes(n.confidence)) return reject(op, null, 'CONFIDENCE');
    const ep = evidenceProblem(view, n.evidence, ctx);
    if (ep) return reject(op, null, ep);
    let claim: Claim | null = null;
    if (n.claim !== null && n.claim !== undefined) {
      const cp = claimProblem(n.claim);
      if (cp) return reject(op, null, cp);
      claim = normalizeClaim(n.claim);
      if (usedClaims.has(claimHash(claim))) return reject(op, null, 'DUPLICATE_CLAIM');
    }
    if (n.supersedes !== null && n.supersedes !== undefined) {
      const old = view.notes.get(n.supersedes);
      if (!old || old.state === 'retired' || old.tier !== 'agent' || superseded.has(n.supersedes)) return reject(op, n.supersedes, 'SUPERSEDES_INVALID');
    }
    const freed = n.supersedes ? 1 : 0;
    if (activeNotes - freed >= MAX_ACTIVE_NOTES) return reject(op, null, 'NOTE_CAP');
    const tx = checkText(n.text, ctx, true);
    if (!tx.ok) return reject(op, null, tx.reason);
    const e = store.appendNote(ctx.t, ctx.sessionId, {
      kind: n.kind,
      tier: 'agent',
      text: tx.text as string,
      tags: [...n.tags],
      evidence: [...n.evidence],
      claim,
      supersedes: n.supersedes ?? null,
      confidence: n.confidence,
      sessionN: ctx.sessionSeq,
      expiresSession: ctx.sessionSeq + NOTE_EXPIRY_SESSIONS,
    });
    appended.push(e);
    if (claim) usedClaims.add(claimHash(claim));
    if (n.supersedes) superseded.add(n.supersedes);
    activeNotes += 1 - freed;
    res.accepted.push({ op, ref: e.ref });
  });

  // rule retire (≤ 1)
  if (ops.retireRule) {
    const id = ops.retireRule;
    const r = view.rules.get(id);
    const st = r ? effectiveRuleStatus(r, ctx.t).status : null;
    if (!r || (st !== 'ACTIVE' && st !== 'SUSPENDED')) reject('retireRule', id, 'RULE_NOT_ACTIVE');
    else {
      const before = store.head().seq;
      const out = retireRule(store, id, { t: ctx.t, sessionId: ctx.sessionId, sessionN: ctx.sessionSeq }, 'AGENT');
      if (out.ok) {
        appended.push(...store.events({ minSeq: before + 1 }));
        res.accepted.push({ op: 'retireRule', ref: id });
      } else reject('retireRule', id, out.reason);
    }
  }

  if (appended.length > 0) res.writeHash = sha256Hex(jcs(appended.map((e) => e.hash)));
  return res;
}
