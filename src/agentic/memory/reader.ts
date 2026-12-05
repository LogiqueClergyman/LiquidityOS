/**
 * Read-only memory queries for the mem_* tools (contract `MemoryReader`), over a frozen view (research 15 §4.2, §9.2).
 * Outputs are `{c, r}` tables of whitelisted fields only (no price levels, absolute timestamps or real ids), anonymized
 * with the static alias map, ≤ 4,000 chars (rows dropped from the end → `truncated: true`). Statistics use a seeded
 * bootstrap 90% CI (500 resamples, seed = sha256(head ‖ jcs(query) ‖ group ‖ stat)); n < 10 → value null.
 * Day-1 outcomes are the early grade, day-7 the final one; an outcome is visible only once its horizon end ≤ t.
 */
import type { MemoryReader, MemoryTag } from '../contract.ts';
import { anonymizeValue } from '../session/anonymize.ts';
import { jcs } from '../session/canonical.ts';
import { sha256Hex } from '../../lib/hash.ts';
import { aggregate, bootstrapCi90, MIN_N_VALUE, noteStatus, evaluateClaim, MAX_WINDOW, type Obs } from './claims.ts';
import { fpDistance } from './fingerprint.ts';
import type { EpisodeView, MemoryView, NoteView } from './store.ts';
import { activeRules } from './rules.ts';

export const MAX_TOOL_CHARS = 4000;
export const MAX_LIMIT = 10;
export const MAX_LOOKBACK_SESSIONS = 200;

export interface ReaderCtx {
  t: number;
  sessionN: number;
  /** Current situation fingerprint (for sort=similar); null → similar falls back to recent. */
  fp: Record<string, string> | null;
}

/** Round for display: 2 decimals, never -0, non-finite → null. */
export function r2(x: number | null | undefined): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const v = Math.round(x * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

export function r3(x: number | null | undefined): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const v = Math.round(x * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
}

/** Anonymize, then drop rows from the end of `r` until the canonical JSON fits. */
export function capTable(out: Record<string, unknown> & { r: unknown[] }, maxChars = MAX_TOOL_CHARS): Record<string, unknown> {
  let o = anonymizeValue(out) as Record<string, unknown> & { r: unknown[] };
  while (jcs(o).length > maxChars && o.r.length > 0) {
    o = { ...o, r: o.r.slice(0, -1), truncated: true, hint: 'output capped; narrow the filter or lower limit' };
  }
  return o;
}

export const ageH = (t: number, ts: number): number => Math.max(0, Math.round((t - ts) / 3600));

export function displayAction(ep: EpisodeView): string {
  if (ep.kind === 'RULE') return ep.action;
  return ep.action !== 'HOLD' && ep.accepted ? 'EXECUTE' : 'HOLD';
}

export function isExecuted(ep: EpisodeView): boolean {
  return ep.action !== 'HOLD' && ep.accepted;
}

export function claimText(c: NoteView['claim']): string | null {
  if (!c) return null;
  const f = Object.entries(c.filter)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(',');
  return `${c.metric} ${c.op} ${c.threshold}${f ? ` [${f}]` : ''} minN ${c.minN} w ${c.window}`;
}

const str = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null);
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const int = (x: unknown, def: number, max: number): number => {
  const n = num(x);
  return n === null || n <= 0 ? def : Math.min(max, Math.floor(n));
};

/** Episodes in the lookback (by session counter; rule/auto episodes after the cutoff session's decision time). */
function lookbackEpisodes(view: MemoryView, sessionN: number, lookback: number): EpisodeView[] {
  const firstN = sessionN - lookback;
  let cutoffTs = -Infinity;
  for (const ep of view.episodes) if (ep.sessionN !== null && ep.sessionN < firstN) cutoffTs = Math.max(cutoffTs, ep.ts);
  return view.episodes.filter((e) => (e.sessionN !== null ? e.sessionN >= firstN : e.ts > cutoffTs));
}

// ───────────────────────────────────────── stats ─────────────────────────────────────────

type StatFn = (ep: EpisodeView) => Obs | null;

const STATS: Record<string, Array<[string, StatFn]>> = {
  calibration: [
    ['incRatio7', (e) => (e.out7 && e.out7.incRatio !== null && e.fcstInc7 !== null && e.fcstInc7 > 0 ? { num: e.out7.incRatio * e.fcstInc7, den: e.fcstInc7 } : null)],
    ['feeRatio7', (e) => (e.out7 && e.out7.feeRatio !== null && e.fcstFee7 !== null && e.fcstFee7 > 0 ? { num: e.out7.feeRatio * e.fcstFee7, den: e.fcstFee7 } : null)],
    ['in90Band1', (e) => (e.out1 && e.out1.pct !== null ? { num: e.out1.pct >= 0.05 && e.out1.pct <= 0.95 ? 1 : 0, den: 1 } : null)],
    ['in90Band7', (e) => (e.out7 && e.out7.pct !== null ? { num: e.out7.pct >= 0.05 && e.out7.pct <= 0.95 ? 1 : 0, den: 1 } : null)],
    ['meanPct7', (e) => (e.out7 && e.out7.pct !== null ? { num: e.out7.pct, den: 1 } : null)],
  ],
  scorecard: [
    ['execVsHold1Usd', (e) => (isExecuted(e) && e.kind !== 'RULE' && e.out1 ? { num: e.out1.realUsd, den: 1 } : null)],
    ['execVsHold7Usd', (e) => (isExecuted(e) && e.kind !== 'RULE' && e.out7 ? { num: e.out7.realUsd, den: 1 } : null)],
    ['execBeatHold7', (e) => (isExecuted(e) && e.kind !== 'RULE' && e.out7 ? { num: e.out7.realUsd > 0 ? 1 : 0, den: 1 } : null)],
    ['agreeEngine', (e) => (e.kind !== 'RULE' && (e.out1 || e.out7) ? { num: e.chosen === e.engineChoice ? 1 : 0, den: 1 } : null)],
    ['devVsEngine7Usd', (e) => (e.out7 && e.out7.devVsEngineUsd !== null ? { num: e.out7.devVsEngineUsd, den: 1 } : null)],
  ],
  regret: [
    ['regret1Usd', (e) => (e.out1 ? { num: e.out1.regretUsd, den: 1 } : null)],
    ['regret7Usd', (e) => (e.out7 ? { num: e.out7.regretUsd, den: 1 } : null)],
  ],
  exits: [
    ['exitRate7', (e) => (e.out7 && e.out7.exited !== null ? { num: e.out7.exited ? 1 : 0, den: 1 } : null)],
    ['exitBrier7', (e) => (e.out7 && e.out7.exited !== null && e.pExit !== null ? { num: (e.pExit - (e.out7.exited ? 1 : 0)) ** 2, den: 1 } : null)],
  ],
  rules: [
    ['ruleVsHold1Usd', (e) => (e.kind === 'RULE' && e.out1 ? { num: e.out1.realUsd, den: 1 } : null)],
    ['ruleVsHold7Usd', (e) => (e.kind === 'RULE' && e.out7 ? { num: e.out7.realUsd, den: 1 } : null)],
    ['ruleBeatHold7', (e) => (e.kind === 'RULE' && e.out7 ? { num: e.out7.realUsd > 0 ? 1 : 0, den: 1 } : null)],
  ],
};

const GROUPS = ['none', 'trigger', 'chosenFamily', 'incentiveTrend', 'volRegime', 'epochPhase', 'action'] as const;

function groupKeys(ep: EpisodeView, by: string): string[] {
  switch (by) {
    case 'trigger':
      return ep.trigger.length > 0 ? [...new Set(ep.trigger.map((s) => s.toUpperCase()))] : ['NONE'];
    case 'chosenFamily':
      return [ep.family];
    case 'incentiveTrend':
    case 'volRegime':
    case 'epochPhase':
      return [ep.fp[by] ?? 'na'];
    case 'action':
      return [displayAction(ep)];
    default:
      return ['all'];
  }
}

export interface StatRow {
  group: string;
  stat: string;
  n: number;
  value: number | null;
  lo: number | null;
  hi: number | null;
}

/** Deterministic aggregates (shared by mem_stats and the digest). */
export function computeStats(view: MemoryView, metric: string, groupBy: string, episodes: readonly EpisodeView[], seedBase: string): StatRow[] {
  const defs = STATS[metric] ?? [];
  const groups = new Map<string, EpisodeView[]>();
  for (const ep of episodes) for (const g of groupKeys(ep, groupBy)) (groups.get(g) ?? groups.set(g, []).get(g))?.push(ep);
  const rows: StatRow[] = [];
  for (const g of [...groups.keys()].sort()) {
    const eps = groups.get(g) ?? [];
    for (const [name, fn] of defs) {
      const obs = eps.map(fn).filter((o): o is Obs => o !== null);
      const n = obs.length;
      const ok = n >= MIN_N_VALUE;
      const ci = ok ? bootstrapCi90(obs, sha256Hex(`${seedBase}|${g}|${name}`)) : null;
      rows.push({ group: g, stat: name, n, value: ok ? aggregate(obs) : null, lo: ci ? ci[0] : null, hi: ci ? ci[1] : null });
    }
  }
  void view;
  return rows;
}

/** The last `lastGraded` episodes with at least the day-1 grade visible (seq desc → returned oldest first). */
export function gradedWindow(episodes: readonly EpisodeView[], lastGraded: number): EpisodeView[] {
  const out: EpisodeView[] = [];
  for (let i = episodes.length - 1; i >= 0 && out.length < lastGraded; i -= 1) {
    const e = episodes[i] as EpisodeView;
    if (e.out1 || e.out7) out.push(e);
  }
  return out.reverse();
}

// ───────────────────────────────────────── reader ─────────────────────────────────────────

export function createMemoryReader(view: MemoryView, ctx: ReaderCtx): MemoryReader {
  const t = ctx.t;

  function decisions(q: Record<string, unknown>): unknown {
    const kind = str(q.kind);
    const action = str(q.action);
    const trigger = str(q.trigger)?.toUpperCase() ?? null;
    const fam = str(q.chosenFamily);
    const matured = typeof q.matured === 'boolean' ? q.matured : null;
    const minRegret = num(q.minRegretUsd);
    let sort = str(q.sort) ?? 'recent';
    const lookback = int(q.lookbackSessions, MAX_LOOKBACK_SESSIONS, MAX_LOOKBACK_SESSIONS);
    const limit = int(q.limit, 5, MAX_LIMIT);
    let hint: string | undefined;
    let eps = lookbackEpisodes(view, ctx.sessionN, lookback).filter((e) => e.kind !== 'AUTO');
    eps = eps.filter((e) => {
      if (kind && kind !== 'ANY' && e.kind !== kind) return false;
      if (action && action !== 'ANY' && displayAction(e) !== action && !(action === 'EXECUTE' && isExecuted(e))) return false;
      if (trigger && !e.trigger.some((s) => s.toUpperCase() === trigger)) return false;
      if (fam && fam !== 'ANY' && e.family !== fam) return false;
      if (matured !== null && (e.out7 !== null) !== matured) return false;
      if (minRegret !== null && !(e.out7 && e.out7.regretUsd >= minRegret)) return false;
      return true;
    });
    if (sort === 'similar' && !ctx.fp) {
      sort = 'recent';
      hint = 'no current fingerprint; sorted by recency';
    }
    const dist = new Map<string, number>();
    if (sort === 'similar' && ctx.fp) for (const e of eps) dist.set(e.id, fpDistance(ctx.fp, e.fp));
    const sorted = [...eps].sort((a, b) => {
      if (sort === 'regret_desc') {
        const ra = a.out7?.regretUsd ?? -Infinity;
        const rb = b.out7?.regretUsd ?? -Infinity;
        if (ra !== rb) return rb - ra;
      } else if (sort === 'similar') {
        const d = (dist.get(a.id) ?? 0) - (dist.get(b.id) ?? 0);
        if (d !== 0) return d;
      }
      return b.seq - a.seq;
    });
    const rows = sorted.slice(0, limit).map((e) => [
      e.id,
      ageH(t, e.ts),
      e.trigger.join('|'),
      displayAction(e),
      e.chosen,
      e.engineChoice,
      r2(e.fcst1?.mean),
      r2(e.fcst7?.mean),
      r2(e.out1?.realUsd),
      r2(e.out7?.realUsd),
      r2(e.out7?.regretUsd),
      r2(e.out7?.pct),
      e.out7?.best ?? null,
      sort === 'similar' ? (dist.get(e.id) ?? null) : null,
    ]);
    return capTable({
      c: ['id', 'ageH', 'trigger', 'action', 'chosen', 'engine', 'fcst1Usd', 'fcst7Usd', 'real1Usd', 'real7Usd', 'regret7Usd', 'pct7', 'best7', 'sim'],
      r: rows,
      total: eps.length,
      truncated: eps.length > rows.length,
      ...(hint ? { hint } : {}),
    });
  }

  function decision(id: string, detail: 'concise' | 'full'): unknown {
    const e = view.episodeById.get(id);
    if (!e) return anonymizeValue({ id, error: 'NOT_FOUND', hint: 'unknown or not visible decision id' });
    const outcome = (o: EpisodeView['out1'], hEnd: number): unknown =>
      o
        ? { realVsHoldUsd: r2(o.realUsd), regretUsd: r2(o.regretUsd), pct: r2(o.pct), ...(o.devVsEngineUsd !== null ? { devVsEngineUsd: r2(o.devVsEngineUsd) } : {}), best: o.best, exited: o.exited, incRatio: r3(o.incRatio), feeRatio: r3(o.feeRatio) }
        : { pending: true, maturesInH: Math.max(0, Math.round((hEnd - t) / 3600)) };
    const rule = e.ruleId ? view.rules.get(e.ruleId) : undefined;
    const linkedNotes = [...view.notes.values()].filter((n) => n.state !== 'retired' && n.evidence.includes(e.id)).map((n) => n.id);
    const out: Record<string, unknown> = {
      id: e.id,
      kind: e.kind,
      ageH: ageH(t, e.ts),
      trigger: e.trigger,
      fp: e.fp,
      engine: e.engineChoice,
      action: displayAction(e),
      chosen: e.chosen,
      family: e.family,
      forecast: {
        d1: e.fcst1 ? { mean: r2(e.fcst1.mean), p05: r2(e.fcst1.p05), p95: r2(e.fcst1.p95) } : null,
        d7: e.fcst7 ? { mean: r2(e.fcst7.mean), p05: r2(e.fcst7.p05), p95: r2(e.fcst7.p95) } : null,
        pExit: r3(e.pExit),
        inc7Usd: r2(e.fcstInc7),
        fee7Usd: r2(e.fcstFee7),
        engine7Usd: r2(e.engine7Mean),
      },
      outcome: { d1: outcome(e.out1, e.h1End), d7: outcome(e.out7, e.h7End) },
      links: { rule: rule ? `${rule.id}v${rule.version}` : null, notes: linkedNotes },
    };
    if (detail === 'full') {
      out.end = e.end;
      out.confidence = e.confidence;
      out.pastJustification = e.justification ? { unverified: true, text: e.justification.slice(0, 300) } : null;
    }
    const o = anonymizeValue(out) as Record<string, unknown>;
    if (jcs(o).length > MAX_TOOL_CHARS) {
      delete o.fp;
      delete o.pastJustification;
      o.truncated = true;
    }
    return o;
  }

  function stats(q: Record<string, unknown>): unknown {
    const metric = str(q.metric) ?? 'scorecard';
    const groupBy = (GROUPS as readonly string[]).includes(str(q.groupBy) ?? '') ? (q.groupBy as string) : 'none';
    const w = (q.window ?? {}) as Record<string, unknown>;
    const lastGraded = int(w.lastGraded, MAX_WINDOW, MAX_WINDOW);
    const lookback = num(w.lookbackSessions);
    const base = lookback !== null && lookback > 0 ? lookbackEpisodes(view, ctx.sessionN, Math.floor(lookback)) : view.episodes;
    const eps = gradedWindow(base, lastGraded);
    const seedBase = sha256Hex(view.head.hash + jcs({ metric, groupBy, lastGraded, lookback }));
    const rows = computeStats(view, metric, groupBy, eps, seedBase).map((s) => [s.group, s.stat, s.n, r3(s.value), r3(s.lo), r3(s.hi), s.n >= MIN_N_VALUE]);
    const extra: Record<string, unknown> = {};
    if (metric === 'rules') {
      extra.rules = {
        c: ['id', 'status', 'firesTotal', 'fires24h', 'netVsHoldUsd'],
        r: activeRules(view, t).map((a) => [a.id, a.status, a.firesTotal, a.fires24h, r2(a.netVsHoldUsd)]),
      };
    }
    return capTable({ metric, groupBy, windowN: eps.length, c: ['group', 'stat', 'n', 'value', 'ci90Lo', 'ci90Hi', 'minNMet'], r: rows, ...extra });
  }

  function notes(q: Record<string, unknown>): unknown {
    const kind = str(q.kind);
    const status = str(q.status);
    const tag = str(q.tag) as MemoryTag | null;
    const text = str(q.text)?.toLowerCase().slice(0, 40) ?? null;
    const limit = int(q.limit, 5, MAX_LIMIT);
    type Row = { seq: number; row: unknown[]; status: string; kind: string; tags: string[]; text: string };
    const all: Row[] = [];
    const wantRetired = status === 'EXPIRED' || status === 'RETIRED';
    if (kind !== 'HYPOTHESIS' && kind !== 'PLAN_HISTORY') {
      for (const n of view.notes.values()) {
        if ((n.state === 'retired') !== wantRetired) continue;
        const st = noteStatus(view, n);
        all.push({
          seq: n.seq,
          status: st.status,
          kind: n.kind,
          tags: n.tags,
          text: n.text,
          row: [n.id, n.kind, n.tier, st.status, n.text, claimText(n.claim), st.ev?.n ?? null, r3(st.ev?.value), n.evidence, ctx.sessionN - n.sessionN, n.expiresSession === null ? null : n.expiresSession - ctx.sessionN],
        });
      }
    }
    if (kind === null || kind === 'ANY' || kind === 'HYPOTHESIS') {
      for (const h of view.hypotheses.values()) {
        if ((h.state === 'closed') !== wantRetired) continue;
        const ev = h.state === 'open' ? evaluateClaim(view, h.claim) : null;
        const st = ev ? ev.status : h.closeReason === 'EXPIRED' ? 'EXPIRED' : 'RETIRED';
        all.push({
          seq: h.seq,
          status: st,
          kind: 'HYPOTHESIS',
          tags: [],
          text: h.text ?? '',
          row: [h.id, 'HYPOTHESIS', 'agent', st, h.text, claimText(h.claim), ev?.n ?? null, r3(ev?.value), [], ctx.sessionN - h.sessionN, h.expiresSession - ctx.sessionN],
        });
      }
    }
    if (kind === 'PLAN_HISTORY') {
      for (const p of view.plans) all.push({ seq: p.seq, status: 'ACTIVE', kind: 'PLAN_HISTORY', tags: [], text: p.text, row: ['P', 'PLAN', 'agent', p === view.plan ? 'CURRENT' : 'PAST', p.text, null, null, null, [], ctx.sessionN - p.sessionN, null] });
    }
    const filtered = all
      .filter((x) => (kind === null || kind === 'ANY' || kind === 'PLAN_HISTORY' || kind === 'HYPOTHESIS' ? true : x.kind === kind))
      .filter((x) => status === null || status === 'ANY' || x.status === status || (wantRetired && x.status === status))
      .filter((x) => tag === null || (tag as string) === 'ANY' || x.tags.includes(tag))
      .filter((x) => text === null || x.text.toLowerCase().includes(text))
      .sort((a, b) => b.seq - a.seq);
    const rows = filtered.slice(0, limit).map((x) => x.row);
    return capTable({
      c: ['id', 'kind', 'tier', 'status', 'text', 'claim', 'claimN', 'claimValue', 'evidence', 'createdSessionsAgo', 'expiresInSessions'],
      r: rows,
      total: filtered.length,
      truncated: filtered.length > rows.length,
      note: 'text is your own past writing (unverified) unless tier is owner',
    });
  }

  return { decisions, decision, stats, notes };
}
