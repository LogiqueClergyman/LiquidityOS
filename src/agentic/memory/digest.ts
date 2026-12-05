/**
 * Always-present memory digest (research 15 §4.1): canonical compact JSON (jcs), anonymized, ≤ 2,400 chars.
 * Contents: head, session counter, plan, active rules with code-computed results, open hypotheses with code status,
 * calibration and scorecard over the last 30 day-7-graded decisions, the last 5 decisions with outcomes
 * (null = pending), pendingN, ≤ 4 notes, and the memory ops rejected in the previous session.
 * Deterministic truncation order: drop the oldest recent rows down to 3 → drop UNVERIFIED notes → shorten the plan
 * to 160 chars → drop UNTESTED hypotheses (then, as a hard guarantee: remaining notes, hypotheses, recent rows,
 * scorecard/calibration). `truncated: true` when any step ran.
 */
import { anonymizeValue, poolAlias } from '../session/anonymize.ts';
import { jcs } from '../session/canonical.ts';
import { sha256Hex } from '../../lib/hash.ts';
import { evaluateClaim, noteStatus } from './claims.ts';
import { ageH, claimText, computeStats, displayAction, isExecuted, r2, r3 } from './reader.ts';
import { activeRules } from './rules.ts';
import type { EpisodeView, MemoryView } from './store.ts';

export const DIGEST_MAX_CHARS = 2400;
export const DIGEST_VERSION = 'mem-1';

export interface DigestCtx {
  t: number;
  sessionN: number;
  hoursSinceLastSession: number | null;
  /** Memory ops rejected in the previous session: [op, ref, reason]. */
  lastRejected?: Array<[string, string | null, string]>;
}

interface DigestObj {
  v: string;
  head: string;
  sessionN: number;
  hSinceLast: number | null;
  plan: { text: string; ageS: number; reviewDue: boolean } | null;
  rules: { c: string[]; r: unknown[][] };
  hyp: { c: string[]; r: unknown[][] };
  cal: Record<string, number | null> | null;
  score: Record<string, number | null> | null;
  recent: { c: string[]; r: unknown[][] };
  pendingN: number;
  notes: { c: string[]; r: unknown[][] };
  rej?: Array<[string, string | null, string]>;
  truncated?: boolean;
}

function size(d: DigestObj): number {
  return jcs(anonymizeValue(d)).length;
}

function pick(rows: ReturnType<typeof computeStats>, stat: string): number | null {
  return r3(rows.find((r) => r.stat === stat)?.value ?? null);
}

function nOf(rows: ReturnType<typeof computeStats>, stat: string): number {
  return rows.find((r) => r.stat === stat)?.n ?? 0;
}

export function buildDigest(view: MemoryView, ctx: DigestCtx): DigestObj {
  const t = ctx.t;
  // plan
  const plan = view.plan
    ? { text: view.plan.text, ageS: Math.max(0, ctx.sessionN - view.plan.sessionN), reviewDue: ctx.sessionN - view.plan.sessionN >= view.plan.reviewAfterSessions }
    : null;
  // rules (≤ 3)
  const rules = activeRules(view, t)
    .slice(0, 3)
    .map((a) => [
      a.id,
      a.status,
      `${poolAlias(a.rule.pool)} ${a.rule.kind} w${a.rule.widthPct} d${a.rule.delaySec / 60}m max${a.rule.maxFiresPer24h}/24h`,
      Math.max(0, Math.round((a.expiresTs - t) / 3600)),
      a.fires24h,
      a.firesTotal,
      r2(a.netVsHoldUsd),
    ]);
  // hypotheses (≤ 3 open, newest first)
  const hyp = [...view.hypotheses.values()]
    .filter((h) => h.state === 'open')
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 3)
    .map((h) => {
      const ev = evaluateClaim(view, h.claim);
      return [h.id, ev.status, claimText(h.claim), ev.n, r3(ev.value), h.expiresSession - ctx.sessionN];
    });
  // calibration + scorecard over the last 30 day-7-graded decisions
  const graded: EpisodeView[] = [];
  for (let i = view.episodes.length - 1; i >= 0 && graded.length < 30; i -= 1) {
    const e = view.episodes[i] as EpisodeView;
    if (e.out7) graded.push(e);
  }
  graded.reverse();
  const seedBase = sha256Hex(`${view.head.hash}|digest`);
  const cal = computeStats(view, 'calibration', 'none', graded, seedBase);
  const sc = computeStats(view, 'scorecard', 'none', graded, seedBase);
  const rg = computeStats(view, 'regret', 'none', graded, seedBase);
  const rl = computeStats(view, 'rules', 'none', graded, seedBase);
  const calObj = graded.length > 0 ? { n: graded.length, incRatio: pick(cal, 'incRatio7'), feeRatio: pick(cal, 'feeRatio7'), in90: pick(cal, 'in90Band7'), meanPct: pick(cal, 'meanPct7') } : null;
  const scoreObj =
    graded.length > 0
      ? {
          n: graded.length,
          execN: nOf(sc, 'execVsHold7Usd'),
          execBeatHold: pick(sc, 'execBeatHold7'),
          execVsHoldUsd: r2(sc.find((r) => r.stat === 'execVsHold7Usd')?.value ?? null),
          regretUsd: r2(rg.find((r) => r.stat === 'regret7Usd')?.value ?? null),
          agreeEngine: pick(sc, 'agreeEngine'),
          devVsEngineUsd: r2(sc.find((r) => r.stat === 'devVsEngine7Usd')?.value ?? null),
          ruleN: nOf(rl, 'ruleVsHold7Usd'),
          ruleVsHoldUsd: r2(rl.find((r) => r.stat === 'ruleVsHold7Usd')?.value ?? null),
        }
      : null;
  // recent (5, excluding AUTO)
  const nonAuto = view.episodes.filter((e) => e.kind !== 'AUTO');
  const recent = nonAuto
    .slice(-5)
    .reverse()
    .map((e) => [e.id, ageH(t, e.ts), e.trigger.join('|'), displayAction(e), e.chosen, r2(e.fcst7?.mean), r2(e.out1?.realUsd), r2(e.out7?.realUsd), r2(e.out7?.regretUsd), r2(e.out7?.pct)]);
  const pendingN = nonAuto.filter((e) => !e.out7 && (isExecuted(e) || e.kind === 'SESSION')).length;
  // notes (≤ 4): pinned → owner/seed → SUPPORTED → INCONCLUSIVE/UNTESTED with claim → UNVERIFIED created last session
  const cands: Array<{ rank: number; seq: number; row: unknown[] }> = [];
  for (const n of view.notes.values()) {
    if (n.state === 'retired') continue;
    const st = noteStatus(view, n).status;
    let rank: number;
    if (n.state === 'pinned') rank = 0;
    else if (n.tier !== 'agent') rank = 1;
    else if (st === 'SUPPORTED') rank = 2;
    else if (st === 'INCONCLUSIVE' || st === 'UNTESTED') rank = 3;
    else if (st === 'UNVERIFIED' && n.sessionN >= ctx.sessionN - 1) rank = 4;
    else continue; // REFUTED, old UNVERIFIED
    const tier = n.tier === 'agent' ? (st === 'UNVERIFIED' ? 'T3' : 'T2') : 'T1';
    cands.push({ rank, seq: n.seq, row: [n.id, n.kind, tier, n.state === 'pinned' ? 'PINNED' : st, n.text, n.evidence.length, n.expiresSession === null ? null : n.expiresSession - ctx.sessionN] });
  }
  cands.sort((a, b) => a.rank - b.rank || b.seq - a.seq);
  const notes = cands.slice(0, 4).map((c) => c.row);
  const d: DigestObj = {
    v: DIGEST_VERSION,
    head: view.head.hash.slice(0, 16),
    sessionN: ctx.sessionN,
    hSinceLast: ctx.hoursSinceLastSession === null ? null : Math.round(ctx.hoursSinceLastSession),
    plan,
    rules: { c: ['id', 'status', 'summary', 'expiresInH', 'fires24h', 'firesTotal', 'netVsHoldUsd'], r: rules },
    hyp: { c: ['id', 'status', 'claim', 'n', 'value', 'expiresInSessions'], r: hyp },
    cal: calObj,
    score: scoreObj,
    recent: { c: ['id', 'ageH', 'trigger', 'action', 'chosen', 'fcst7Usd', 'real1Usd', 'real7Usd', 'regret7Usd', 'pct7'], r: recent },
    pendingN,
    notes: { c: ['id', 'kind', 'tier', 'status', 'text', 'evidenceN', 'expiresInSessions'], r: notes },
  };
  if (ctx.lastRejected && ctx.lastRejected.length > 0) d.rej = ctx.lastRejected.slice(0, 4);
  return truncate(d);
}

function truncate(d0: DigestObj): DigestObj {
  let d = d0;
  const over = (): boolean => size(d) > DIGEST_MAX_CHARS;
  const mark = (x: DigestObj): DigestObj => ({ ...x, truncated: true });
  if (!over()) return d;
  // 1. drop the oldest recent rows down to 3 (rows are newest first)
  while (over() && d.recent.r.length > 3) d = mark({ ...d, recent: { ...d.recent, r: d.recent.r.slice(0, -1) } });
  // 2. drop UNVERIFIED (T3) notes
  if (over()) d = mark({ ...d, notes: { ...d.notes, r: d.notes.r.filter((r) => r[2] !== 'T3') } });
  // 3. shorten the plan to 160 chars
  if (over() && d.plan && d.plan.text.length > 160) d = mark({ ...d, plan: { ...d.plan, text: d.plan.text.slice(0, 160) } });
  // 4. drop UNTESTED hypotheses
  if (over()) d = mark({ ...d, hyp: { ...d.hyp, r: d.hyp.r.filter((r) => r[1] !== 'UNTESTED') } });
  // hard guarantee (beyond the research order)
  while (over() && d.notes.r.length > 0) d = mark({ ...d, notes: { ...d.notes, r: d.notes.r.slice(0, -1) } });
  while (over() && d.hyp.r.length > 0) d = mark({ ...d, hyp: { ...d.hyp, r: d.hyp.r.slice(0, -1) } });
  while (over() && d.recent.r.length > 0) d = mark({ ...d, recent: { ...d.recent, r: d.recent.r.slice(0, -1) } });
  if (over() && d.plan) d = mark({ ...d, plan: { ...d.plan, text: d.plan.text.slice(0, 60) } });
  if (over()) d = mark({ ...d, rej: undefined, cal: null });
  return d;
}

/** The digest as canonical compact JSON (anonymized), ≤ 2,400 chars. */
export function renderDigest(view: MemoryView, ctx: DigestCtx): string {
  return jcs(anonymizeValue(buildDigest(view, ctx)));
}
