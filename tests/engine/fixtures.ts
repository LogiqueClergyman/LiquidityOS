/** Realistic synthetic pool-9 market + a $2,000 ±5% V2 book (shared by the Part B engine and grading tests). */
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import type { BookState, MarketInputs } from '../../src/engine/contract.ts';
import { makeRng } from '../../src/engine/prng.ts';
import { tickForS } from '../../src/engine/valuation.ts';
import type { SwapEvent } from '../../src/types.ts';

export const FIX_S = 0.047;
export const FIX_TS = 1_796_428_800; // 2026-12-05T00:00:00Z

export interface MarketFixtureOptions {
  S?: number;
  n?: number; // number of 5-minute returns (default 2016 = 7 days)
  sigma5m?: number; // per-step σ (default 0.0021 ≈ 3.6% per 24 h)
  volumeUsd?: number; // mean pool-9 volume per 5 minutes (default 4,300 ≈ $1.25M/day)
  v1VolumeUsd?: number; // mean pool-160 volume per 5 minutes (default 75 ≈ $21.7k/day)
  profile?: MarketInputs['liquidityProfile'];
  seed?: string;
  feeCalibration?: number;
}

/**
 * 3-step profile with a liquidity cliff below S (research/04 §6.3). Tuned so that a ±5% $2,000 position
 * earns ≈40 bp/day and has E[rel] ≈ −24 bp/day, CVaR₅ ≈ −280 bp/day at σ₂₄ₕ ≈ 3.6% (research/04 §7).
 */
export const CLIFF_PROFILE: MarketInputs['liquidityProfile'] = { S: [0.044, 0.0455, 0.0462], Lraw: [1e14, 2.5e14, 4e14] };

export function marketFixture(o: MarketFixtureOptions = {}): MarketInputs {
  const n = o.n ?? 2016;
  const sigma = o.sigma5m ?? 0.0021;
  const vol = o.volumeUsd ?? 4300;
  const v1 = o.v1VolumeUsd ?? 75;
  const rng = makeRng(o.seed ?? 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
  const meanAbs = sigma * Math.sqrt(2 / Math.PI);
  const returns5m: number[] = [];
  const volumes5mUsd: number[] = [];
  const v1Volumes: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = sigma * rng.normal();
    returns5m.push(r);
    const k = 0.4 + 0.6 * (Math.abs(r) / meanAbs); // |r|-coupled volume, mean ≈ 1
    volumes5mUsd.push(vol * k);
    v1Volumes.push(v1 * (0.5 + rng.uniform()));
  }
  const hourlyReturns: number[] = [];
  for (let i = 0; i < 720; i++) hourlyReturns.push(sigma * Math.sqrt(12) * rng.normal());
  const m: MarketInputs = {
    ts: FIX_TS,
    S: o.S ?? FIX_S,
    returns5m,
    volumes5mUsd,
    hourlyReturns,
    liquidityProfile: o.profile ?? CLIFF_PROFILE,
    feeRate: 0.0015,
    lpShare: 0.75,
    v1: { volumes5mUsd: v1Volumes, poolLraw: 8.7e12, feeRate: 0.003, lpShare: 5 / 6 },
  };
  if (o.feeCalibration !== undefined) m.feeCalibration = o.feeCalibration;
  return m;
}

export function emptyBook(over: Partial<BookState> = {}): BookState {
  return { ts: FIX_TS, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, ...over };
}

/** $2,000 fully in a ±5% V2 position centred on S. */
export function v2Book(S = FIX_S, capitalUsd = 2000, width = 0.05): BookState {
  const Sa = S * (1 - width);
  const Sb = S * (1 + width);
  const pos = liquidityForCapital(S, Sa, Sb, capitalUsd);
  return emptyBook({ v2: { Sa, Sb, L: pos.L } });
}

/** sqrtPriceX96 (decimal string) for a price S (USD per HBAR): √(100/S)·2^96. */
export function sqrtPriceX96ForS(S: number): string {
  return BigInt(Math.round(Math.sqrt(100 / S) * 2 ** 96)).toString();
}

/** A pool-9 swap ending at price S: `usdcIn` > 0 → that much USDC in (amount0 > 0); < 0 → |usdcIn| USD of WHBAR in. */
export function swapAt(S: number, usdcIn: number, liquidity = 4e14, ts = 0): SwapEvent {
  const usdcRaw = Math.round(Math.abs(usdcIn) * 1e6);
  const hbarRaw = Math.round((Math.abs(usdcIn) / S) * 1e8);
  return {
    ts,
    amount0: String(usdcIn > 0 ? usdcRaw : -usdcRaw),
    amount1: String(usdcIn > 0 ? -hbarRaw : hbarRaw),
    sqrtPriceX96: sqrtPriceX96ForS(S),
    liquidity: BigInt(Math.round(liquidity)).toString(),
    tick: Math.floor(tickForS(S)),
  };
}
