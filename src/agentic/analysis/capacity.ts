/**
 * capacity (research/16 §5): our share of incentives and fees vs position size for one band (V2 centred ±w with
 * τ-reset re-centring) or full-range position (V1), the marginal net edge per extra $1,000 after LVR and expected
 * re-centre costs, and the size where the marginal edge turns negative. Pure: no clock, no I/O.
 *
 * ℓ scales linearly with size (ℓ = V/(price_quote·v_L(P))·lScale), the shares Φ(ℓ) = E_w[ℓ/(L_i + ℓ)] over the
 * snapshot's 7-day histogram of competing active L are concave in ℓ (diminishing returns), LVR and the staking forgone
 * are linear in V, and the expected re-centre cost per day is n_rc·(gas + fee/impact of a swap of ≈ V/2), with n_rc
 * the empirical τ-reset count on the trailing 5-minute closes (impact grows with V). Competitors are assumed not to react.
 */
import type { PoolKey } from '../../earn/contract.ts';
import { positionAmounts, valueUsd } from '../../earn/portfolio.ts';
import type { SessionSnapshot, WidthPct } from '../contract.ts';
import { fmt, fmtN, table, type Table } from './format.ts';
import { assertWidth, poolModel, positionEcon, recentresPerDay, snapshotNavUsd, type PoolModel } from './quick-check.ts';

export const CAPACITY_SIZES_USD: readonly number[] = [250, 500, 1000, 2000, 3000, 4000, 5000];
export const MARGINAL_STEP_USD = 1000;
/** Search range for the zero of the marginal edge (USD). */
export const ZERO_SEARCH_USD: readonly [number, number] = [50, 200_000];

export interface CapacityInput {
  pool: PoolKey;
  /** Band half-width in % for V2 pools (WIDTHS_PCT); null for V1 pools (full range). */
  widthPct: WidthPct | null;
}

export interface CapacityOutput {
  pool: PoolKey;
  wPct: number | null;
  navUsd: number | null;
  /** Value of the pot's existing position in this pool (null if none). */
  heldUsd: number | null;
  sig24Pct: number | null;
  /** Empirical τ-reset re-centres per day used for the costs (V2). */
  rcD: number | null;
  /** usd = position size; pctNav = size / NAV; sh*Pct = our share (%); *UsdD = per day; mPer1k = net(usd + 1000) − net(usd). */
  curve: Table;
  /** Size where the marginal net per extra $1,000 turns negative (null when outside the search range, see zeroAt). */
  zeroMargUsd: number | null;
  zeroAt: 'within' | 'below' | 'above';
  /** Best total net per day on the curve and its size. */
  best: { usd: number | null; netUsdD: number | null };
  notes: string[];
}

export const CAP_NOTES = {
  basis: 'Per day; V2 in range with tau-reset re-centring at the empirical rate; V1 full range; no competitor reaction; incentives at the current rate.',
  marginal: 'mPer1k = change of netUsdD for one more $1,000 at that size.',
  below: 'Marginal edge negative already at the smallest size.',
  above: 'Marginal edge positive over the whole search range: capacity does not bind.',
  risk: 'No risk charge: the weekly risk budget usually caps size earlier.',
} as const;

function netAt(m: PoolModel, usd: number, w: number | null, rcPerDay: number): number {
  return positionEcon(m, usd, w, rcPerDay).netUsd;
}

/** Zero of g(V) = net(V + step) − net(V) (decreasing in V) by a log-grid scan and bisection. */
export function marginalZero(g: (v: number) => number, lo = ZERO_SEARCH_USD[0], hi = ZERO_SEARCH_USD[1]): { v: number | null; at: 'within' | 'below' | 'above' } {
  if (!(g(lo) > 0)) return { v: null, at: 'below' };
  let a = lo;
  let b = NaN;
  for (let v = lo * 1.25; v <= hi * 1.0000001; v *= 1.25) {
    if (!(g(v) > 0)) {
      b = v;
      break;
    }
    a = v;
  }
  if (!Number.isFinite(b)) return { v: null, at: 'above' };
  for (let i = 0; i < 60 && b - a > 0.5; i++) {
    const c = 0.5 * (a + b);
    if (g(c) > 0) a = c;
    else b = c;
  }
  return { v: 0.5 * (a + b), at: 'within' };
}

/** capacity: share and marginal net edge vs size for one band or full-range position. Pure. */
export function capacity(snap: SessionSnapshot, input: CapacityInput): CapacityOutput {
  const m = poolModel(snap, input.pool);
  const w = assertWidth(m, input.widthPct);
  const nav = snapshotNavUsd(snap);
  const rc = w === null ? 0 : recentresPerDay(m, w).emp;
  const rows: Array<Array<number | null>> = [];
  let best = { usd: NaN, net: -Infinity };
  for (const usd of CAPACITY_SIZES_USD) {
    const e = positionEcon(m, usd, w, rc);
    const next = netAt(m, usd + MARGINAL_STEP_USD, w, rc);
    if (e.netUsd > best.net) best = { usd, net: e.netUsd };
    rows.push([
      usd,
      nav > 0 ? fmt((usd / nav) * 100, 'pctNav') : null,
      fmt(e.share.inc * 100, 'share'),
      fmt(e.share.fee * 100, 'share'),
      fmt(e.incUsd, 'usd'),
      fmt(e.feeUsd, 'usd'),
      fmt(e.lvrUsd, 'usd'),
      fmt(e.rcUsd, 'usd'),
      fmt(e.netUsd, 'usd'),
      fmt((e.netUsd / usd) * 1e4, 'bp'),
      fmt(next - e.netUsd, 'usd'),
    ]);
  }
  const zero = marginalZero((v) => netAt(m, v + MARGINAL_STEP_USD, w, rc) - netAt(m, v, w, rc));
  const notes: string[] = [CAP_NOTES.basis, CAP_NOTES.marginal];
  if (zero.at === 'below') notes.push(CAP_NOTES.below);
  if (zero.at === 'above') notes.push(CAP_NOTES.above);
  notes.push(CAP_NOTES.risk);

  const held = snap.pot.positions.find((p) => p.pool === m.pool);
  const heldUsd = held ? valueUsd(positionAmounts(held, m.S, m.R), m.S, m.R) : null;

  return {
    pool: m.pool,
    wPct: w === null ? null : (input.widthPct as number),
    navUsd: fmt(nav, 'usd'),
    heldUsd: fmtN(heldUsd, 'usd'),
    sig24Pct: fmt(m.sigmaDay * 100, 'sigma'),
    rcD: w === null ? null : fmt(rc, 'ratio'),
    curve: table(['usd', 'pctNav', 'shIncPct', 'shFeePct', 'incUsdD', 'feeUsdD', 'lvrUsdD', 'rcUsdD', 'netUsdD', 'netBpD', 'mPer1k'], rows),
    zeroMargUsd: zero.v === null ? null : fmt(Math.round(zero.v / 10) * 10, 'int'),
    zeroAt: zero.at,
    best: { usd: Number.isFinite(best.usd) ? best.usd : null, netUsdD: Number.isFinite(best.net) ? fmt(best.net, 'usd') : null },
    notes,
  };
}
