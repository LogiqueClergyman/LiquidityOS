/**
 * Claim checking (research 15 §5.3): deterministic counters override narrative. A claim is evaluated over the last
 * `window` day-7-graded episodes visible in the view that match its filter, with a seeded bootstrap 90% CI
 * (500 resamples, seed = sha256(head ‖ jcs(claim)), xoshiro128** from src/engine/prng.ts):
 *   SUPPORTED  n ≥ minN and the whole CI on the claimed side of the threshold
 *   REFUTED    n ≥ minN and the whole CI on the other side
 *   INCONCLUSIVE n ≥ minN otherwise;  UNTESTED n < minN.
 * Expiry is by session counter (notes 40, hypotheses 30); a note whose claim is SUPPORTED is renewed (new version).
 */
import type { Claim, ClaimMetric } from '../contract.ts';
import { makeRng } from '../../engine/prng.ts';
import { sha256Hex } from '../../lib/hash.ts';
import { jcs } from '../session/canonical.ts';
import type { EpisodeView, MemoryStore, MemoryView, NoteView } from './store.ts';

export const NOTE_EXPIRY_SESSIONS = 40;
export const HYPOTHESIS_EXPIRY_SESSIONS = 30;
export const BOOTSTRAP_RESAMPLES = 500;
export const MIN_N_VALUE = 10; // values hidden below this n
export const MIN_CLAIM_N = 20;
export const MAX_WINDOW = 500;

export type ClaimStatus = 'SUPPORTED' | 'REFUTED' | 'INCONCLUSIVE' | 'UNTESTED';

/** One graded observation: value = num / den (den = 1 for plain means). Aggregation = Σnum / Σden. */
export interface Obs {
  num: number;
  den: number;
}

export function aggregate(obs: readonly Obs[]): number | null {
  let n = 0;
  let d = 0;
  for (const o of obs) {
    n += o.num;
    d += o.den;
  }
  return d > 0 ? n / d : null;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return (sorted[lo] as number) + ((sorted[hi] as number) - (sorted[lo] as number)) * (pos - lo);
}

/** Seeded bootstrap 90% CI of the ratio-of-sums statistic. null when fewer than 2 observations. */
export function bootstrapCi90(obs: readonly Obs[], seedHex: string, resamples = BOOTSTRAP_RESAMPLES): [number, number] | null {
  if (obs.length < 2) return null;
  const rng = makeRng(seedHex);
  const stats: number[] = [];
  for (let b = 0; b < resamples; b += 1) {
    let n = 0;
    let d = 0;
    for (let i = 0; i < obs.length; i += 1) {
      const o = obs[rng.int(obs.length)] as Obs;
      n += o.num;
      d += o.den;
    }
    if (d > 0) stats.push(n / d);
  }
  if (stats.length === 0) return null;
  stats.sort((a, b) => a - b);
  return [quantileSorted(stats, 0.05), quantileSorted(stats, 0.95)];
}

/** Per-episode observation of a claim metric at day 7 (null when the episode does not contribute). */
export function metricObs(metric: ClaimMetric, ep: EpisodeView): Obs | null {
  const o = ep.out7;
  if (!o) return null;
  switch (metric) {
    case 'incentiveRatioChosen':
      if (o.incRatio === null || ep.fcstInc7 === null || !(ep.fcstInc7 > 0)) return null;
      return { num: o.incRatio * ep.fcstInc7, den: ep.fcstInc7 };
    case 'feeRatioChosen':
      if (o.feeRatio === null || ep.fcstFee7 === null || !(ep.fcstFee7 > 0)) return null;
      return { num: o.feeRatio * ep.fcstFee7, den: ep.fcstFee7 };
    case 'in90Band':
      return o.pct === null ? null : { num: o.pct >= 0.05 && o.pct <= 0.95 ? 1 : 0, den: 1 };
    case 'executeMeanVsHoldUsd':
      return ep.kind !== 'RULE' && ep.action === 'PROPOSE' && ep.accepted ? { num: o.realUsd, den: 1 } : null;
    case 'meanRegretUsd':
      return { num: o.regretUsd, den: 1 };
    case 'ruleNetVsHoldUsd':
      return ep.kind === 'RULE' ? { num: o.realUsd, den: 1 } : null;
    case 'exitRate':
      return o.exited === null ? null : { num: o.exited ? 1 : 0, den: 1 };
  }
}

export function matchesFilter(ep: EpisodeView, f: Claim['filter']): boolean {
  if (f.trigger !== null && !ep.trigger.some((t) => t.toUpperCase() === f.trigger?.toUpperCase())) return false;
  if (f.family !== null && ep.family !== f.family) return false;
  if (f.incentiveTrend !== null && ep.fp.incentiveTrend !== f.incentiveTrend) return false;
  if (f.volRegime !== null && ep.fp.volRegime !== f.volRegime) return false;
  if (f.epochPhase !== null && ep.fp.epochPhase !== f.epochPhase) return false;
  return true;
}

export interface ClaimEval {
  status: ClaimStatus;
  n: number;
  value: number | null; // null when n < 10
  ci90: [number, number] | null;
}

export function claimSeed(view: MemoryView, claim: Claim): string {
  return sha256Hex(view.head.hash + jcs(claim));
}

export function evaluateClaim(view: MemoryView, claim: Claim): ClaimEval {
  const window = Math.max(1, Math.min(MAX_WINDOW, Math.floor(claim.window)));
  const obs: Obs[] = [];
  for (let i = view.episodes.length - 1; i >= 0 && obs.length < window; i -= 1) {
    const ep = view.episodes[i] as EpisodeView;
    if (!ep.out7 || !matchesFilter(ep, claim.filter)) continue;
    const o = metricObs(claim.metric, ep);
    if (o) obs.push(o);
  }
  const n = obs.length;
  const value = n >= MIN_N_VALUE ? aggregate(obs) : null;
  const ci = n >= MIN_N_VALUE ? bootstrapCi90(obs, claimSeed(view, claim)) : null;
  const minN = Math.max(MIN_CLAIM_N, claim.minN);
  let status: ClaimStatus = 'UNTESTED';
  if (n >= minN) {
    status = 'INCONCLUSIVE';
    if (ci) {
      const [lo, hi] = ci;
      if (claim.op === '>=') status = lo >= claim.threshold ? 'SUPPORTED' : hi < claim.threshold ? 'REFUTED' : 'INCONCLUSIVE';
      else status = hi <= claim.threshold ? 'SUPPORTED' : lo > claim.threshold ? 'REFUTED' : 'INCONCLUSIVE';
    }
  }
  return { status, n, value, ci90: ci };
}

export type NoteStatus = ClaimStatus | 'UNVERIFIED' | 'ACTIVE' | 'EXPIRED' | 'RETIRED';

/** Code status of a note: owner/seed notes ACTIVE, claim-less agent notes UNVERIFIED, otherwise the claim status. */
export function noteStatus(view: MemoryView, n: NoteView): { status: NoteStatus; ev: ClaimEval | null } {
  if (n.state === 'retired') return { status: n.retiredReason === 'EXPIRED' ? 'EXPIRED' : 'RETIRED', ev: null };
  if (n.tier !== 'agent') return { status: 'ACTIVE', ev: n.claim ? evaluateClaim(view, n.claim) : null };
  if (!n.claim) return { status: 'UNVERIFIED', ev: null };
  const ev = evaluateClaim(view, n.claim);
  return { status: ev.status, ev };
}

/**
 * Session-start maintenance by session counter (pure in the log: appends system events at ts = t):
 * expired agent notes are renewed (new version, +40 sessions) while their claim is SUPPORTED, else retired (EXPIRED);
 * expired hypotheses are closed (EXPIRED). Pinned notes never expire. Returns the number of events appended.
 */
export function maintainClaims(store: MemoryStore, sessionN: number, t: number): number {
  const view = store.viewAt(t);
  let k = 0;
  for (const n of view.notes.values()) {
    if (n.state !== 'active' || n.expiresSession === null || n.expiresSession > sessionN) continue;
    const st = n.claim ? evaluateClaim(view, n.claim).status : 'UNVERIFIED';
    if (st === 'SUPPORTED') {
      const { seq: _s, createdTs: _c, state: _st, retiredReason: _r, ...payload } = n;
      store.appendNote(t, null, { ...payload, version: n.version + 1, sessionN, supersedes: null, expiresSession: sessionN + NOTE_EXPIRY_SESSIONS }, 'system');
    } else store.retireNote(t, null, n.id, 'EXPIRED', 'system');
    k += 1;
  }
  for (const h of view.hypotheses.values()) {
    if (h.state !== 'open' || h.expiresSession > sessionN) continue;
    store.closeHypothesis(t, null, h.id, 'EXPIRED', 'system');
    k += 1;
  }
  return k;
}
