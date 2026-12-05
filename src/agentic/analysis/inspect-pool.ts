/**
 * inspect_pool (research/13 §5 #1): detail for one pool beyond the briefing, from the frozen snapshot. Pure.
 *
 *   view 'liquidity'  — active-L profile around the price (distance % from the price, L index vs L at the price;
 *                       ≤ 24 rows), the 7-day distribution of competing active L at the price (index vs its median),
 *                       and our incentive / fee share at a few sizes for a ±1.2% band (V1: full range).
 *   view 'flow'       — per bucket (6 h; 12 h for a 168 h lookback, so ≤ 24 rows): volume index vs the median bucket
 *                       of the history (≤ 30 days), active share of 5-minute slots (swap-intensity proxy), realized σ
 *                       (hourly returns, 24 h-equivalent %), relative price change %.
 *   view 'incentives' — modeled incentive USD/day per $1,000 at ±1.2% (V1: full range, staked), bp/day, the epoch
 *                       trend index (current = 1), hours to the next epoch, our share and the crowding index.
 * Nothing in the output is a price level, a pool/token name or a date (relative hours only).
 */
import type { PoolKey } from '../../earn/contract.ts';
import { profileLAt } from '../../earn/costs.ts';
import type { SessionSnapshot } from '../contract.ts';
import { fmt, fmtN, table, type Table } from './format.ts';
import { AnalysisArgError, lRawFor, poolModel, shareOf, streamsUsdPerDay, type PoolModel } from './quick-check.ts';

export const INSPECT_LOOKBACKS_H = [24, 72, 168] as const;
export type InspectLookbackH = (typeof INSPECT_LOOKBACKS_H)[number];
export type InspectView = 'liquidity' | 'flow' | 'incentives';
export const INSPECT_MAX_ROWS = 24;
/** Distances (% of price) of the liquidity-profile rows. */
export const PROFILE_DIST_PCT: readonly number[] = [-19.2, -9.6, -6, -4.8, -3, -2.4, -1.8, -1.2, -0.6, -0.3, 0, 0.3, 0.6, 1.2, 1.8, 2.4, 3, 4.8, 6, 9.6, 19.2];
export const SHARE_SIZES_USD: readonly number[] = [250, 500, 1000, 2000, 5000];
export const REF_WIDTH = 0.012;

export interface InspectPoolInput {
  pool: PoolKey;
  view: InspectView;
  lookbackH: InspectLookbackH;
}

export interface LiquidityView {
  pool: PoolKey;
  view: 'liquidity';
  lbH: number;
  /** Active-L profile: dPct = distance from the price (%), lIdx = L there / L at the price (V2 only). */
  prof: Table | null;
  /** 7-day distribution of competing active L at the price (time-weighted), index vs its median; now = current profile L at the price vs that median. */
  lDist: { p10: number | null; p90: number | null; now: number | null } | null;
  /** Our share at sizes (% of incentives / fees): V2 at ±1.2%, V1 full range. */
  share: Table;
  /** V1: share of LP tokens staked in the farm. */
  stakedFrac?: number | null;
  notes: string[];
}

export interface FlowView {
  pool: PoolKey;
  view: 'flow';
  lbH: number;
  bucketH: number;
  /** ageH = hours from the bucket end to now; volIdx = bucket volume / median bucket of the history; act = share of 5-minute slots with volume; sig24Pct = realized σ (24 h-equivalent, hourly returns); dPct = relative price change. */
  rows: Table;
  /** Whole lookback: volume vs the history's mean for the same window length, realized σ, price change. */
  tot: { volIdx: number | null; sig24Pct: number | null; dPct: number | null };
  notes: string[];
}

export interface IncentivesView {
  pool: PoolKey;
  view: 'incentives';
  lbH: number;
  program: 'lari' | 'farm' | null;
  streams: number;
  quality: 'exact' | 'reconstructed' | 'assumed' | null;
  /** Incentive USD/day for $1,000 deployed (V2 ±1.2% in range; V1 full range, staked) and as bp/day. */
  usdDPer1k: number | null;
  bpD: number | null;
  src: 'snapshot' | 'model';
  /** Our share of the incentives at $1,000 (%). */
  shPct1k: number | null;
  /** Last ≤ 4 epochs' pool-level incentive index (current = 1), oldest → newest. */
  trend: number[] | null;
  /** Hours to the next epoch start; hours until the current streams end (when known). */
  epH: number | null;
  endsInH: number | null;
  /** Competing active L at the price now vs its 7-day median (V2; > 1 = more crowded than usual). */
  crowd: number | null;
  notes: string[];
}

export type InspectPoolOutput = LiquidityView | FlowView | IncentivesView;

export const INSPECT_NOTES = {
  liqWindow: 'Fixed windows (current profile, 7-day distribution): lookbackH does not change this view.',
  liqV1: 'V1 pool: constant-product full range (no profile).',
  liqFallback: 'No liquidity histogram: shares use the active liquidity at the price.',
  flowBucket: 'volIdx vs the median bucket of the history; act = swap-intensity proxy; sig24Pct from hourly returns.',
  flowShort: 'History shorter than the lookback: complete buckets only.',
  incWindow: 'Current streams and epoch trend: lookbackH does not change this view.',
  incNone: 'No incentive stream on this pool.',
  incModel: 'Share at our size from the 7-day competing liquidity; rate held until the epoch changes.',
} as const;

function weightedQuantile(values: readonly number[], weights: readonly number[], q: number): number | null {
  const idx: number[] = [];
  let W = 0;
  for (let i = 0; i < values.length; i++) {
    const w = weights[i] as number;
    const v = values[i] as number;
    if (w > 0 && Number.isFinite(w) && Number.isFinite(v)) {
      idx.push(i);
      W += w;
    }
  }
  if (!(W > 0)) return null;
  idx.sort((a, b) => (values[a] as number) - (values[b] as number));
  let acc = 0;
  for (const i of idx) {
    acc += weights[i] as number;
    if (acc >= q * W) return values[i] as number;
  }
  return values[idx[idx.length - 1] as number] as number;
}

function lDistOf(m: PoolModel): LiquidityView['lDist'] {
  const liq = m.liq;
  if (m.kind !== 'V2' || !liq || m.shareFallback) return null;
  const med = weightedQuantile(liq.lraw, liq.timeWeights, 0.5);
  if (!(med !== null && med > 0)) return null;
  const p10 = weightedQuantile(liq.lraw, liq.timeWeights, 0.1);
  const p90 = weightedQuantile(liq.lraw, liq.timeWeights, 0.9);
  const now = m.profile ? profileLAt(m.profile, m.P) : NaN;
  return { p10: fmtN(p10 === null ? null : p10 / med, 'idx'), p90: fmtN(p90 === null ? null : p90 / med, 'idx'), now: fmt(now / med, 'idx') };
}

function liquidityView(m: PoolModel, lbH: number): LiquidityView {
  const notes: string[] = [];
  let prof: Table | null = null;
  if (m.kind === 'V2' && m.profile) {
    const l0 = profileLAt(m.profile, m.P);
    prof = table(
      ['dPct', 'lIdx'],
      PROFILE_DIST_PCT.slice(0, INSPECT_MAX_ROWS).map((d) => [d, l0 > 0 ? fmt(profileLAt(m.profile as NonNullable<PoolModel['profile']>, m.P * (1 + d / 100)) / l0, 'idx') : null]),
    );
  } else notes.push(INSPECT_NOTES.liqV1);
  const w = m.kind === 'V2' ? REF_WIDTH : null;
  const share = table(
    ['usd', 'shIncPct', 'shFeePct'],
    SHARE_SIZES_USD.map((usd) => {
      const s = shareOf(m, lRawFor(m, usd, w));
      return [usd, fmt(s.inc * 100, 'share'), fmt(s.fee * 100, 'share')];
    }),
  );
  const out: LiquidityView = { pool: m.pool, view: 'liquidity', lbH, prof, lDist: lDistOf(m), share, notes };
  if (m.kind === 'V1') out.stakedFrac = m.lpSupplyRaw && m.lpSupplyRaw > 0 ? fmt((m.stakedLpRaw ?? 0) / m.lpSupplyRaw, 'share') : null;
  if (m.kind === 'V2' && m.shareFallback) notes.push(INSPECT_NOTES.liqFallback);
  notes.push(INSPECT_NOTES.liqWindow);
  return out;
}

function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? (s[k] as number) : 0.5 * ((s[k - 1] as number) + (s[k] as number));
}

function flowView(snap: SessionSnapshot, m: PoolModel, lbH: InspectLookbackH): FlowView {
  const bucketH = lbH === 168 ? 12 : 6;
  const k = bucketH * 12; // 5-minute rows per bucket
  const vol = snap.history.vol[m.pool] ?? [];
  const ret = m.ret5m;
  const n = Math.min(vol.length, ret.length);
  const volA = vol.slice(vol.length - n);
  const retA = ret.slice(ret.length - n);
  const nAll = Math.floor(n / k);
  const bucketVol = (j: number): number => {
    let s = 0;
    for (let i = n - (j + 1) * k; i < n - j * k; i++) {
      const v = volA[i] as number;
      if (v > 0 && Number.isFinite(v)) s += v;
    }
    return s;
  };
  const allVols: number[] = [];
  for (let j = 0; j < nAll; j++) allVols.push(bucketVol(j));
  const med = median(allVols);
  const want = lbH / bucketH;
  const nb = Math.min(want, nAll, INSPECT_MAX_ROWS);
  const notes: string[] = [INSPECT_NOTES.flowBucket];
  if (nb < want) notes.push(INSPECT_NOTES.flowShort);
  const hourlyStats = (from: number, to: number): { sig: number; d: number } => {
    let rv = 0;
    let d = 0;
    for (let h = from; h + 12 <= to; h += 12) {
      let r = 0;
      for (let i = h; i < h + 12; i++) r += retA[i] as number;
      rv += r * r;
      d += r;
    }
    const hours = (to - from) / 12;
    return { sig: hours > 0 ? Math.sqrt((rv * 24) / hours) : NaN, d };
  };
  const rows: Array<Array<number | null>> = [];
  for (let j = nb - 1; j >= 0; j--) {
    const a = n - (j + 1) * k;
    const b = n - j * k;
    let act = 0;
    for (let i = a; i < b; i++) if ((volA[i] as number) > 0) act++;
    const st = hourlyStats(a, b);
    rows.push([j * bucketH, med > 0 ? fmt(bucketVol(j) / med, 'idx') : null, fmt(act / k, 'share'), fmt(st.sig * 100, 'sigma'), fmt((Math.exp(st.d) - 1) * 100, 'pct')]);
  }
  // whole lookback vs the history mean for the same window length
  const lbRows = Math.min(n, lbH * 12);
  let lbVol = 0;
  let allVol = 0;
  for (let i = 0; i < n; i++) {
    const v = volA[i] as number;
    if (v > 0 && Number.isFinite(v)) {
      allVol += v;
      if (i >= n - lbRows) lbVol += v;
    }
  }
  const meanWindow = n > 0 ? (allVol * lbRows) / n : 0;
  const st = hourlyStats(n - lbRows, n);
  return {
    pool: m.pool,
    view: 'flow',
    lbH,
    bucketH,
    rows: table(['ageH', 'volIdx', 'act', 'sig24Pct', 'dPct'], rows),
    tot: { volIdx: meanWindow > 0 ? fmt(lbVol / meanWindow, 'idx') : null, sig24Pct: fmt(st.sig * 100, 'sigma'), dPct: fmt((Math.exp(st.d) - 1) * 100, 'pct') },
    notes,
  };
}

const QUALITY_RANK = { exact: 0, reconstructed: 1, assumed: 2 } as const;

function incentivesView(snap: SessionSnapshot, m: PoolModel, lbH: number): IncentivesView {
  const notes: string[] = [];
  const streams = m.incentives.filter((x) => x.ratePerSec > 0);
  const w = m.kind === 'V2' ? REF_WIDTH : null;
  const sh = shareOf(m, lRawFor(m, 1000, w));
  const modelUsd = streamsUsdPerDay(streams, m.S, m.R) * sh.inc;
  const snapUsd = snap.incentives.usdPerDayPer1k[m.pool];
  const usd = typeof snapUsd === 'number' && Number.isFinite(snapUsd) ? snapUsd : modelUsd;
  let quality: IncentivesView['quality'] = null;
  for (const x of streams) if (quality === null || QUALITY_RANK[x.quality] > QUALITY_RANK[quality]) quality = x.quality;
  const ends = streams.map((x) => x.endTs).filter((x): x is number => typeof x === 'number' && x > snap.t);
  const trend = snap.incentives.trend[m.pool];
  const lDist = lDistOf(m);
  if (streams.length === 0) notes.push(INSPECT_NOTES.incNone);
  else notes.push(INSPECT_NOTES.incModel);
  notes.push(INSPECT_NOTES.incWindow);
  return {
    pool: m.pool,
    view: 'incentives',
    lbH,
    program: streams.length === 0 ? null : m.kind === 'V2' ? 'lari' : 'farm',
    streams: streams.length,
    quality,
    usdDPer1k: fmt(usd, 'usd'),
    bpD: fmt((usd / 1000) * 1e4, 'bp'),
    src: typeof snapUsd === 'number' && Number.isFinite(snapUsd) ? 'snapshot' : 'model',
    shPct1k: streams.length ? fmt(sh.inc * 100, 'share') : null,
    trend: trend && trend.length ? trend.slice(-4).map((x) => fmt(x, 'idx') as number) : null,
    epH: fmtN(snap.incentives.hoursToEpoch, 'h'),
    endsInH: ends.length ? fmt((Math.min(...ends) - snap.t) / 3600, 'h') : null,
    crowd: lDist ? lDist.now : null,
    notes,
  };
}

/** inspect_pool: liquidity / flow / incentives detail of one pool. Pure. */
export function inspectPool(snap: SessionSnapshot, input: InspectPoolInput): InspectPoolOutput {
  if (!INSPECT_LOOKBACKS_H.includes(input.lookbackH)) throw new AnalysisArgError(`lookbackH must be one of ${INSPECT_LOOKBACKS_H.join(', ')}`);
  const m = poolModel(snap, input.pool);
  switch (input.view) {
    case 'liquidity':
      return liquidityView(m, input.lookbackH);
    case 'flow':
      return flowView(snap, m, input.lookbackH);
    case 'incentives':
      return incentivesView(snap, m, input.lookbackH);
    default:
      throw new AnalysisArgError('view must be liquidity, flow or incentives');
  }
}

