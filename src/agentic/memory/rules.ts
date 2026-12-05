/**
 * Memory-side registry of standing rules (research 15 §6; the executor lives elsewhere). Rules are versioned
 * (`R<n>` + version; a new rule on a pool that already has an active rule replaces it as the next version), expire
 * after `expiresInH` (default 48 h, ≤ 72 h) and auto-suspend when the last 5 fires have a mean net vs HOLD < 0, or the
 * last 2 consecutive fires each had regret > 2 × buffer. Effective status is computed from the view at t; maintenance
 * appends the matching RULE_STATE events so the cache follows.
 */
import { DEFAULT_RULE_EXPIRY_H, MAX_ACTIVE_RULES, type ActiveRule, type StandingRule } from '../contract.ts';
import type { MemoryStore, MemoryView, RuleStatus, RuleView } from './store.ts';

export const MAX_RULE_EXPIRY_H = 72;
export const MIN_RULE_EXPIRY_H = 6;

export interface RuleCtx {
  t: number;
  sessionId: string | null;
  sessionN: number;
}

/** Effective status at t (stored status, then expiry, then auto-suspend). */
export function effectiveRuleStatus(r: RuleView, t: number): { status: RuleStatus; reason: string | null } {
  if (r.status === 'RETIRED' || r.status === 'EXPIRED') return { status: r.status, reason: r.statusReason };
  if (t >= r.expiresTs) return { status: 'EXPIRED', reason: 'EXPIRED' };
  if (r.status === 'SUSPENDED') return { status: 'SUSPENDED', reason: r.statusReason };
  const susp = autoSuspendReason(r, t);
  return susp ? { status: 'SUSPENDED', reason: susp } : { status: 'ACTIVE', reason: null };
}

export function autoSuspendReason(r: RuleView, t: number): string | null {
  const fires = r.fires.filter((f) => f.t <= t);
  const nets = fires.map((f) => f.netVsHoldUsd).filter((x): x is number => x !== null);
  if (nets.length >= 5) {
    const last5 = nets.slice(-5);
    if (last5.reduce((a, b) => a + b, 0) / 5 < 0) return 'LAST5_NET_NEGATIVE';
  }
  if (fires.length >= 2) {
    const last2 = fires.slice(-2);
    if (last2.every((f) => f.regretUsd !== null && f.bufferUsd !== null && f.regretUsd > 2 * f.bufferUsd)) return 'REGRET_GT_2X_BUFFER';
  }
  return null;
}

function toActive(r: RuleView, t: number): ActiveRule {
  const st = effectiveRuleStatus(r, t);
  const fires = r.fires.filter((f) => f.t <= t);
  const nets = fires.map((f) => f.netVsHoldUsd).filter((x): x is number => x !== null);
  return {
    id: r.id,
    version: r.version,
    rule: r.rule,
    status: st.status,
    createdTs: r.createdTs,
    expiresTs: r.expiresTs,
    firesTotal: fires.length,
    fires24h: fires.filter((f) => f.t > t - 86_400).length,
    netVsHoldUsd: nets.length > 0 ? Math.round(nets.reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null,
  };
}

/** Rules that are ACTIVE or SUSPENDED at t (effective status), sorted by id number. The executor acts on ACTIVE only. */
export function activeRules(view: MemoryView, t: number): ActiveRule[] {
  const out: ActiveRule[] = [];
  for (const r of view.rules.values()) {
    const a = toActive(r, t);
    if (a.status === 'ACTIVE' || a.status === 'SUSPENDED') out.push(a);
  }
  return out.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

export type RegisterResult = { ok: true; id: string; version: number; expiresTs: number } | { ok: false; reason: string };

/** Register a standing rule (the validator has already accepted the spec). */
export function registerRule(store: MemoryStore, rule: StandingRule, ctx: RuleCtx): RegisterResult {
  const view = store.viewAt(ctx.t);
  const live = activeRules(view, ctx.t);
  const samePool = live.find((r) => r.rule.pool === rule.pool);
  if (!samePool && live.length >= MAX_ACTIVE_RULES) return { ok: false, reason: 'RULE_CAP' };
  const h = Number.isFinite(rule.expiresInH) ? rule.expiresInH : DEFAULT_RULE_EXPIRY_H;
  if (h > MAX_RULE_EXPIRY_H) return { ok: false, reason: 'EXPIRY_GT_72H' };
  const expH = Math.max(MIN_RULE_EXPIRY_H, h);
  const id = samePool ? samePool.id : store.nextId('R');
  const prev = view.rules.get(id);
  const version = prev ? prev.version + 1 : 1;
  const expiresTs = ctx.t + Math.round(expH * 3600);
  store.appendRule(ctx.t, ctx.sessionId, { id, version, rule: { ...rule, expiresInH: expH }, createdTs: ctx.t, expiresTs, sessionN: ctx.sessionN });
  return { ok: true, id, version, expiresTs };
}

export function retireRule(store: MemoryStore, id: string, ctx: RuleCtx, reason = 'AGENT', actor: 'agent' | 'owner' | 'system' = 'agent'): { ok: true } | { ok: false; reason: string } {
  const view = store.viewAt(ctx.t);
  const r = view.rules.get(id);
  if (!r) return { ok: false, reason: 'UNKNOWN_RULE' };
  const st = effectiveRuleStatus(r, ctx.t).status;
  if (st !== 'ACTIVE' && st !== 'SUSPENDED') return { ok: false, reason: `NOT_ACTIVE_${st}` };
  store.appendRuleState(ctx.t, ctx.sessionId, { id, version: r.version, status: 'RETIRED', reason }, actor);
  return { ok: true };
}

export interface RuleFireInput {
  ruleId: string;
  t: number;
  netVsHoldUsd?: number | null;
  regretUsd?: number | null;
  bufferUsd?: number | null;
}

/** Record one fire (RULE_FIRE) and, when it trips the auto-suspend condition, the SUSPENDED state. */
export function recordRuleFire(store: MemoryStore, f: RuleFireInput): { ok: true; suspended: string | null } | { ok: false; reason: string } {
  const view = store.viewAt(f.t);
  const r = view.rules.get(f.ruleId);
  if (!r) return { ok: false, reason: 'UNKNOWN_RULE' };
  store.appendRuleFire(f.t, { id: r.id, version: r.version, netVsHoldUsd: f.netVsHoldUsd ?? null, regretUsd: f.regretUsd ?? null, bufferUsd: f.bufferUsd ?? null });
  const after = store.viewAt(f.t).rules.get(f.ruleId) as RuleView;
  if (after.status === 'ACTIVE' && f.t < after.expiresTs) {
    const reason = autoSuspendReason(after, f.t);
    if (reason) {
      store.appendRuleState(f.t, null, { id: r.id, version: r.version, status: 'SUSPENDED', reason });
      return { ok: true, suspended: reason };
    }
  }
  return { ok: true, suspended: null };
}

/** Append EXPIRED / SUSPENDED states that became effective by t (idempotent). Returns the number of events. */
export function maintainRules(store: MemoryStore, t: number): number {
  const view = store.viewAt(t);
  let k = 0;
  for (const r of view.rules.values()) {
    if (r.status !== 'ACTIVE' && r.status !== 'SUSPENDED') continue;
    const eff = effectiveRuleStatus(r, t);
    if (eff.status !== r.status) {
      store.appendRuleState(t, null, { id: r.id, version: r.version, status: eff.status, reason: eff.reason ?? eff.status });
      k += 1;
    }
  }
  return k;
}
