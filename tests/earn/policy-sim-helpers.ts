/** Helpers for the policy simulator tests: hand-built variant start pots (no buildTarget dependency). */
import type { PolicySimVariant, StandingRule, WidthPct } from '../../src/agentic/contract.ts';
import type { PortfolioState, V2PoolKey } from '../../src/earn/contract.ts';
import { potNavUsd, vPerL, xPerL } from '../../src/earn/policy/simulate.ts';

export function clonePot(p: PortfolioState): PortfolioState {
  return { ...p, idle: { ...p.idle }, accrued: { ...p.accrued }, positions: p.positions.map((x) => ({ ...x })) };
}

/**
 * Moves fracNav of the pot NAV from idle HBAR (and USDC for pool 9) into a centred V2 band at the decision prices,
 * without costs (the SAUCE part of a pool-2 band is bought at R with no fee).
 */
export function withV2Leg(pot: PortfolioState, pool: V2PoolKey, widthPct: number, fracNav: number, S: number, R: number): PortfolioState {
  const out = clonePot(pot);
  const nav = potNavUsd(pot, S, R);
  const w = widthPct / 100;
  const P = pool === 'v2:2' ? R : S;
  const Pa = P * (1 - w);
  const Pb = P * (1 + w);
  const valueUsd = fracNav * nav;
  if (pool === 'v2:2') {
    const q = valueUsd / S; // HBAR
    const L = q / vPerL(P, Pa, Pb);
    out.idle.HBAR -= q;
    out.positions.push({ pool, kind: 'V2', Pa, Pb, L });
  } else {
    const L = valueUsd / vPerL(P, Pa, Pb);
    const x = L * xPerL(P, Pa, Pb);
    const y = valueUsd - x * P;
    out.idle.HBAR -= x;
    out.idle.USDC -= y;
    out.positions.push({ pool, kind: 'V2', Pa, Pb, L });
  }
  if (out.idle.HBAR < -1e-9 || out.idle.USDC < -1e-9) throw new Error('withV2Leg: insufficient idle funds');
  return out;
}

export function rule(pool: V2PoolKey, over: Partial<StandingRule> = {}): StandingRule {
  return {
    pool,
    kind: 'recentre',
    widthPct: 1.2 as WidthPct,
    checkSec: 300,
    delaySec: 0,
    thresholdPct: 0,
    minIncentiveUsdPerDay: null,
    exitIfIncentiveBelowUsdPerDay: null,
    stopLossPctNav: null,
    maxFiresPer24h: 6,
    expiresInH: 72,
    ...over,
  };
}

export function variant(id: string, start: PortfolioState, rules: StandingRule[] = [], entryCostUsd = 0): PolicySimVariant {
  return { id, start, entryCostUsd, rules };
}
