/**
 * Earning-engine test fixtures: the real TUNE snapshot (tests/earn/fixtures/tune-20261015.json, dumped by
 * scripts/earn-fixture.ts from the read-only DB), the D1 start pot, and a synthetic PortfolioMarket builder.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liquidityForCapital } from '../../src/engine/clmm.ts';
import { makeRng } from '../../src/engine/prng.ts';
import type { IncentiveStream, PortfolioMarket, PortfolioState } from '../../src/earn/contract.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadTuneFixture(name = 'tune-20261015.json'): PortfolioMarket {
  const raw = JSON.parse(readFileSync(resolve(HERE, 'fixtures', name), 'utf8')) as { market: PortfolioMarket };
  return raw.market;
}

/** The base agent's D1 start: $nav in a ±5% pool-9 range at S0, staking on. */
export function d1Pot(S0: number, ts: number, nav = 2000): PortfolioState {
  const Pa = S0 * 0.95;
  const Pb = S0 * 1.05;
  const pos = liquidityForCapital(S0, Pa, Pb, nav);
  return {
    ts,
    idle: { USDC: 0, HBAR: 0, SAUCE: 0 },
    positions: [{ pool: 'v2:9', kind: 'V2', Pa, Pb, L: pos.L }],
    accrued: { USDC: 0, HBAR: 0, SAUCE: 0 },
    costsUsd: 0,
    stakeIdleHbar: true,
  };
}

export function emptyPot(ts: number, idle: Partial<PortfolioState['idle']>, stakeIdleHbar = false): PortfolioState {
  return {
    ts,
    idle: { USDC: 0, HBAR: 0, SAUCE: 0, ...idle },
    positions: [],
    accrued: { USDC: 0, HBAR: 0, SAUCE: 0 },
    costsUsd: 0,
    stakeIdleHbar,
  };
}

export interface SyntheticOptions {
  ts?: number;
  S?: number;
  R?: number;
  /** Number of 5-minute returns (< 48 → GBM fallback with blockLen 12). */
  n?: number;
  sigmaS5m?: number;
  sigmaR5m?: number;
  /** Hourly returns (σ per hour) — drive the σ targets. */
  sigmaSh?: number;
  sigmaRh?: number;
  nHourly?: number;
  vol9?: number;
  vol160?: number;
  volP2?: number;
  vol156?: number;
  p9Lraw?: number;
  p2Lraw?: number;
  p2Lari?: IncentiveStream[];
  p9Lari?: IncentiveStream[];
  v156Farm?: IncentiveStream[];
  v160Farm?: IncentiveStream[];
  stakingApr?: number;
  seed?: string;
}

/** Synthetic market with normal returns (seeded), constant volumes and constant liquidity. */
export function syntheticMarket(o: SyntheticOptions = {}): PortfolioMarket {
  const rng = makeRng(o.seed ?? 'abcdef0123456789abcdef0123456789');
  const n = o.n ?? 2016;
  const nh = o.nHourly ?? 720;
  const gen = (k: number, s: number) => Array.from({ length: k }, () => s * rng.normal());
  const S = o.S ?? 0.08;
  const R = o.R ?? 0.13;
  return {
    ts: o.ts ?? 1_792_022_400,
    base: {
      ts: o.ts ?? 1_792_022_400,
      S,
      returns5m: gen(n, o.sigmaS5m ?? 0.0015),
      volumes5mUsd: Array.from({ length: n }, () => o.vol9 ?? 2000),
      hourlyReturns: gen(nh, o.sigmaSh ?? 0.006),
      liquidityProfile: { constantLraw: o.p9Lraw ?? 2e14 },
      feeRate: 0.0015,
      lpShare: 0.75,
      v1: { volumes5mUsd: Array.from({ length: n }, () => o.vol160 ?? 50), poolLraw: 1e13, feeRate: 0.003, lpShare: 5 / 6 },
    },
    R,
    rReturns5m: gen(n, o.sigmaR5m ?? 0.001),
    rHourlyReturns: gen(nh, o.sigmaRh ?? 0.004),
    p9Incentives: o.p9Lari ?? [],
    v160: { incentives: o.v160Farm ?? [], lpSupplyRaw: 6e12, stakedLpRaw: 5.5e12 },
    p2: {
      pool: 'v2:2',
      P: R,
      volumes5mUsd: Array.from({ length: n }, () => o.volP2 ?? 300),
      liquidityProfile: { constantLraw: o.p2Lraw ?? 6e14 },
      feeRate: 0.003,
      lpShare: 5 / 6,
      tickSpacing: 60,
      lScale: 1e7,
      incentives: o.p2Lari ?? [],
    },
    v156: {
      pool: 'v1:156',
      P: R,
      volumes5mUsd: Array.from({ length: n }, () => o.vol156 ?? 30),
      poolLraw: 1.3e14,
      feeRate: 0.003,
      lpShare: 5 / 6,
      lScale: 1e7,
      incentives: o.v156Farm ?? [],
      lpSupplyRaw: 1.2e14,
      stakedLpRaw: 1.1e14,
    },
    stakingAprHbar: o.stakingApr ?? 0.0185,
  };
}

/** Pool-2 LARI streams of the real 2026-10-15 snapshot (SAUCE + HBAR per second). */
export const REAL_P2_LARI: IncentiveStream[] = [
  { program: 'lari', asset: 'SAUCE', ratePerSec: 0.12637491435185186, quality: 'exact' },
  { program: 'lari', asset: 'HBAR', ratePerSec: 0.005698296798189484, quality: 'exact' },
];
