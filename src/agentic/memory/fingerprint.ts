/**
 * Situation fingerprint (research 15 §4.3): code-computed buckets from data visible at the decision time, used for the
 * deterministic k-NN of `mem_decisions sort=similar` and for the claim filters (volRegime, epochPhase, incentiveTrend).
 * Retrieval keys are never agent text. Distance = weighted L1 over buckets; ties broken by recency (seq desc).
 */
import type { PoolKey, V2PoolKey } from '../../earn/contract.ts';
import type { TargetSpec } from '../contract.ts';
import { POOL_TO_ALIAS } from '../session/anonymize.ts';

export type Bucket3 = 'low' | 'mid' | 'high';

export interface Fingerprint {
  inRange: 'all' | 'some' | 'none' | 'na'; // held V2 legs in range
  dist: 'lt0.5' | '0.5to2' | 'gt2' | 'na'; // nearest band edge, % of price
  volS: Bucket3; // σ24h tercile within this run's history so far
  volR: Bucket3;
  volRegime: Bucket3; // max(volS, volR)
  epochPhase: 'lt12h' | '12to48h' | 'gt48h' | 'na';
  incentiveTrend: 'down' | 'flat' | 'up';
  mandateOk: 'y' | 'n';
  engine: string; // engine choice family (alias form)
  edge: 'lt1' | '1to2' | 'gt2' | 'na'; // engine best dHold / buffer
  trig: string; // sorted triggers joined by '|'
}

export interface FingerprintInput {
  /** Held V2 legs → in range at t. */
  inRange: Partial<Record<V2PoolKey, boolean>>;
  /** Distance of the price to the nearest band edge of a held V2 leg (% of price); null when none. */
  distToEdgePct: number | null;
  sigma24hS: number;
  sigma24hR: number;
  /** This run's previous σ24h observations (for the terciles; < 3 values → 'mid'). */
  priorSigmaS: readonly number[];
  priorSigmaR: readonly number[];
  hoursToEpoch: number | null;
  /** Incentive change of the held/considered pools vs the previous epoch, %; |x| < 5 → flat. */
  incentiveChangePct: number | null;
  mandateOk: boolean;
  /** Engine choice family (see familyOf). */
  engineFamily: string;
  /** Engine's best dHold / decision buffer; null if unknown. */
  engineEdgeRatio: number | null;
  trigger: readonly string[];
}

/** Tercile of x within prior values (inclusive quantiles, deterministic). */
export function tercile(x: number, prior: readonly number[]): Bucket3 {
  const vals = prior.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (vals.length < 3 || !Number.isFinite(x)) return 'mid';
  const q = (p: number): number => {
    const pos = p * (vals.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return (vals[lo] as number) + ((vals[hi] as number) - (vals[lo] as number)) * (pos - lo);
  };
  if (x <= q(1 / 3)) return 'low';
  if (x > q(2 / 3)) return 'high';
  return 'mid';
}

const B3: Record<Bucket3, number> = { low: 0, mid: 1, high: 2 };

export function computeFingerprint(i: FingerprintInput): Fingerprint {
  const held = Object.values(i.inRange).filter((v): v is boolean => typeof v === 'boolean');
  const inRange = held.length === 0 ? 'na' : held.every((v) => v) ? 'all' : held.some((v) => v) ? 'some' : 'none';
  const d = i.distToEdgePct;
  const dist = d === null || !Number.isFinite(d) ? 'na' : Math.abs(d) < 0.5 ? 'lt0.5' : Math.abs(d) <= 2 ? '0.5to2' : 'gt2';
  const volS = tercile(i.sigma24hS, i.priorSigmaS);
  const volR = tercile(i.sigma24hR, i.priorSigmaR);
  const volRegime = B3[volS] >= B3[volR] ? volS : volR;
  const h = i.hoursToEpoch;
  const epochPhase = h === null || !Number.isFinite(h) ? 'na' : h < 12 ? 'lt12h' : h <= 48 ? '12to48h' : 'gt48h';
  const c = i.incentiveChangePct;
  const incentiveTrend = c === null || !Number.isFinite(c) || Math.abs(c) < 5 ? 'flat' : c < 0 ? 'down' : 'up';
  const r = i.engineEdgeRatio;
  const edge = r === null || !Number.isFinite(r) ? 'na' : r < 1 ? 'lt1' : r <= 2 ? '1to2' : 'gt2';
  const trig = [...new Set(i.trigger.map((t) => t.toUpperCase()))].sort().join('|');
  return { inRange, dist, volS, volR, volRegime, epochPhase, incentiveTrend, mandateOk: i.mandateOk ? 'y' : 'n', engine: i.engineFamily, edge, trig };
}

const ORD: Record<string, readonly string[]> = {
  dist: ['lt0.5', '0.5to2', 'gt2'],
  volS: ['low', 'mid', 'high'],
  volR: ['low', 'mid', 'high'],
  epochPhase: ['lt12h', '12to48h', 'gt48h'],
  incentiveTrend: ['down', 'flat', 'up'],
  edge: ['lt1', '1to2', 'gt2'],
};
const WEIGHTS: Record<string, number> = { inRange: 1, dist: 1, volS: 1, volR: 1, epochPhase: 1, incentiveTrend: 1, mandateOk: 1, engine: 2, edge: 1, trig: 2 };

/** Weighted L1 distance over buckets (ordinal buckets by index, categorical 0/1, triggers by Jaccard distance). */
export function fpDistance(a: Record<string, string>, b: Record<string, string>): number {
  let d = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) {
    const x = a[k] ?? 'na';
    const y = b[k] ?? 'na';
    let part: number;
    if (k === 'trig') {
      const sa = new Set(x.split('|').filter((s) => s !== ''));
      const sb = new Set(y.split('|').filter((s) => s !== ''));
      const union = new Set([...sa, ...sb]);
      let inter = 0;
      for (const s of sa) if (sb.has(s)) inter += 1;
      part = union.size === 0 ? 0 : 1 - inter / union.size;
    } else if (ORD[k] && x !== 'na' && y !== 'na' && ORD[k].includes(x) && ORD[k].includes(y)) {
      const o = ORD[k];
      part = Math.abs(o.indexOf(x) - o.indexOf(y)) / (o.length - 1);
    } else part = x === y ? 0 : 1;
    d += w * part;
  }
  return Math.round(d * 1000) / 1000;
}

/** Decision family in alias form: HOLD | RESERVE | POOL_n_RANGE | POOL_n_FULL (largest leg; ties by pool order). */
export function familyOf(decision: 'HOLD' | 'PROPOSE', target: TargetSpec | null): string {
  if (decision === 'HOLD' || !target) return 'HOLD';
  if (target.legs.length === 0) return 'RESERVE';
  const order: PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
  const legs = [...target.legs].sort((x, y) => y.fracNav - x.fracNav || order.indexOf(x.pool) - order.indexOf(y.pool));
  const top = legs[0];
  if (!top) return 'RESERVE';
  return `${POOL_TO_ALIAS[top.pool]}_${top.pool.startsWith('v2:') ? 'RANGE' : 'FULL'}`;
}
