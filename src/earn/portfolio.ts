/**
 * Shared earning-mode helpers (pure): asset amounts, USD values, NAV, the scoring benchmark
 * ("SAUCE counts as HBAR"), mandate checks, and conversions between the base BookState and the pot.
 * Position amounts use the CLMM maths of src/engine/clmm.ts with x = base, y = quote of the pool:
 *   HU family (v2:9, v1:160): base HBAR, quote USDC, P = S
 *   SH family (v2:2, v1:156): base SAUCE, quote HBAR, P = R
 */
import { amountsV1, amountsV2 } from '../engine/clmm.ts';
import type { BookState } from '../engine/contract.ts';
import { ASSETS, POOL_FAMILY, type Asset, type AssetAmounts, type Mandate, type MandateCheck, type PoolKey, type PoolPosition, type PortfolioState } from './contract.ts';

export function emptyAssets(): AssetAmounts {
  return { USDC: 0, HBAR: 0, SAUCE: 0 };
}

export function addAssets(a: AssetAmounts, b: AssetAmounts): AssetAmounts {
  return { USDC: a.USDC + b.USDC, HBAR: a.HBAR + b.HBAR, SAUCE: a.SAUCE + b.SAUCE };
}

/** Price of a pool in its own P units: S for the HU family, R for the SH family. */
export function priceOf(pool: PoolKey, S: number, R: number): number {
  return POOL_FAMILY[pool] === 'HU' ? S : R;
}

/** USD value of one unit of an asset. */
export function assetUsd(a: Asset, S: number, R: number): number {
  return a === 'USDC' ? 1 : a === 'HBAR' ? S : R * S;
}

export function valueUsd(amts: AssetAmounts, S: number, R: number): number {
  let v = 0;
  for (const a of ASSETS) v += amts[a] * assetUsd(a, S, R);
  return v;
}

/** Token amounts held in one position at prices (S, R). */
export function positionAmounts(pos: PoolPosition, S: number, R: number): AssetAmounts {
  const P = priceOf(pos.pool, S, R);
  const { x, y } = pos.kind === 'V2' ? amountsV2({ Sa: pos.Pa, Sb: pos.Pb, L: pos.L }, P) : amountsV1({ L: pos.L }, P);
  const out = emptyAssets();
  if (POOL_FAMILY[pos.pool] === 'HU') {
    out.HBAR = x;
    out.USDC = y;
  } else {
    out.SAUCE = x;
    out.HBAR = y;
  }
  return out;
}

/** Total holdings: idle + all positions at (S, R) + accrued. */
export function holdingsOf(pot: PortfolioState, S: number, R: number): AssetAmounts {
  let h = addAssets(pot.idle, pot.accrued);
  for (const p of pot.positions) h = addAssets(h, positionAmounts(p, S, R));
  return h;
}

export function navUsd(pot: PortfolioState, S: number, R: number): number {
  return valueUsd(holdingsOf(pot, S, R), S, R);
}

/** The scoring benchmark's token amounts: current holdings with every SAUCE replaced by HBAR at R0. */
export function benchmarkHoldings(pot: PortfolioState, S0: number, R0: number): AssetAmounts {
  const h = holdingsOf(pot, S0, R0);
  return { USDC: h.USDC, HBAR: h.HBAR + h.SAUCE * R0, SAUCE: 0 };
}

/** Value shares and mandate compliance of token amounts at (S, R). */
export function mandateCheckAmounts(amts: AssetAmounts, S: number, R: number, m: Mandate): MandateCheck {
  const nav = valueUsd(amts, S, R);
  const usdShare = nav > 0 ? amts.USDC / nav : 0;
  const sauceShare = nav > 0 ? (amts.SAUCE * R * S) / nav : 0;
  const reasons: string[] = [];
  if (Math.abs(usdShare - m.usdTarget) > m.usdBand + 1e-12) reasons.push(`USD share ${(usdShare * 100).toFixed(1)}% outside ${(m.usdTarget * 100).toFixed(0)}% ± ${(m.usdBand * 100).toFixed(0)}%`);
  if (sauceShare > m.sauceCap + 1e-12) reasons.push(`SAUCE share ${(sauceShare * 100).toFixed(1)}% above cap ${(m.sauceCap * 100).toFixed(0)}%`);
  return { usdShare, sauceShare, ok: reasons.length === 0, reasons };
}

export function mandateCheck(pot: PortfolioState, S: number, R: number, m: Mandate): MandateCheck {
  return mandateCheckAmounts(holdingsOf(pot, S, R), S, R, m);
}

export function clonePortfolio(p: PortfolioState): PortfolioState {
  return {
    ts: p.ts,
    idle: { ...p.idle },
    positions: p.positions.map((x) => ({ ...x })),
    accrued: { ...p.accrued },
    costsUsd: p.costsUsd,
    stakeIdleHbar: p.stakeIdleHbar,
  };
}

/** Base BookState (HBAR/USDC family only) → pot. V1 positions start unstaked. */
export function portfolioFromBook(book: BookState, stakeIdleHbar = true): PortfolioState {
  const positions: PoolPosition[] = [];
  if (book.v2 && book.v2.L > 0) positions.push({ pool: 'v2:9', kind: 'V2', Pa: book.v2.Sa, Pb: book.v2.Sb, L: book.v2.L });
  if (book.v1 && book.v1.L > 0) positions.push({ pool: 'v1:160', kind: 'V1', L: book.v1.L, staked: false });
  return {
    ts: book.ts,
    idle: { USDC: book.usdc, HBAR: book.hbar, SAUCE: 0 },
    positions,
    accrued: { USDC: book.feesUsdc, HBAR: book.feesHbar, SAUCE: 0 },
    costsUsd: book.costsUsd,
    stakeIdleHbar,
  };
}

/**
 * Projection of the pot onto the HU family as a base BookState (for reuse of src/engine/candidates.ts):
 * idle USDC/HBAR, the v2:9 and v1:160 positions, accrued USDC/HBAR as fees. SAUCE and SH positions are left out.
 */
export function huBookOf(pot: PortfolioState): BookState {
  const v2 = pot.positions.find((p) => p.pool === 'v2:9');
  const v1 = pot.positions.find((p) => p.pool === 'v1:160');
  const book: BookState = {
    ts: pot.ts,
    hbar: pot.idle.HBAR,
    usdc: pot.idle.USDC,
    feesHbar: pot.accrued.HBAR,
    feesUsdc: pot.accrued.USDC,
    costsUsd: pot.costsUsd,
  };
  if (v2 && v2.kind === 'V2') book.v2 = { Sa: v2.Pa, Sb: v2.Pb, L: v2.L };
  if (v1 && v1.kind === 'V1') book.v1 = { L: v1.L };
  return book;
}
