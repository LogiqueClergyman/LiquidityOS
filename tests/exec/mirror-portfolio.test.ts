/**
 * Earning-mode testnet rail (src/exec/mirror-portfolio.ts) and the testnet twin registry (config/pools.testnet.json,
 * src/venues/testnet-pools.ts). No network: every number is synthetic, the rail is a fake PortfolioRailApi.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TESTNET } from '../../src/config/constants.ts';
import { getPool } from '../../src/data/pools.ts';
import type { AssetAmounts, PortfolioState, V1PoolKey, V2PoolKey } from '../../src/earn/contract.ts';
import { navUsd } from '../../src/earn/portfolio.ts';
import { liquidityForCapital, liquidityV1ForCapital } from '../../src/engine/clmm.ts';
import { v3 } from '../../src/engine/uniswap.ts';
import { rangeTicks } from '../../src/exec/mirror.ts';
import {
  checkPortfolioPlan,
  executePortfolioMirror,
  planPortfolioMirror,
  portfolioNotionalUsd,
  portfolioRailSnapshot,
  railAssetUsd,
  shapeFromPortfolio,
  type PortfolioPlan,
  type PortfolioRailSnapshot,
  type PortfolioShape,
  type PortfolioStep,
} from '../../src/exec/mirror-portfolio.ts';
import type { TxOutcome } from '../../src/exec/tx.ts';
import { DEFAULT_ALLOWLIST, DEFAULT_POLICY } from '../../src/policy/config.ts';
import type { AccountView, PortfolioRailApi, PortfolioV2PositionInfo, V1PairView, V2PoolView } from '../../src/venues/portfolio-rail.ts';
import { TESTNET_SAUCER as A, type SwapDir } from '../../src/venues/saucerswap-calls.ts';
import {
  bandOfTicks,
  bandTicks,
  baseShareOfRange,
  fromTokenOrder,
  hbarIndex,
  parseTestnetRegistry,
  pForTick,
  pFromSqrtPriceX96,
  TESTNET_POOLS_JSON_PATH,
  TESTNET_REGISTRY,
  tickDirection,
  tickForP,
  toTokenOrder,
  v1Twin,
  v2Twin,
} from '../../src/venues/testnet-pools.ts';

const FORBIDDEN = '0.0.15057';
const rawJson = (): Record<string, any> => JSON.parse(readFileSync(TESTNET_POOLS_JSON_PATH, 'utf8'));

// ---------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------

describe('testnet twin registry (config/pools.testnet.json)', () => {
  it('one twin per mainnet pool key, same kind and the same base/quote assets as the mainnet pool', () => {
    expect(TESTNET_REGISTRY.twins.map((t) => t.key).sort()).toEqual(['v1:156', 'v1:160', 'v2:2', 'v2:9']);
    for (const t of TESTNET_REGISTRY.twins) {
      const m = getPool(t.key);
      expect(t.kind).toBe(m.kind);
      const mBase = m.quoteIndex === 0 ? m.token1 : m.token0;
      const mQuote = m.quoteIndex === 0 ? m.token0 : m.token1;
      expect(t.base.symbol).toBe(mBase.symbol);
      expect(t.quote.symbol).toBe(mQuote.symbol);
      // flipped = the on-chain token order differs from mainnet
      expect(t.flippedVsMainnet).toBe(t.token0.symbol !== m.token0.symbol);
      expect(t.feeRate).toBe(0.003);
    }
    expect(v2Twin('v2:2').flippedVsMainnet).toBe(true);
    expect(v2Twin('v2:2').token0.symbol).toBe('WHBAR');
    expect(v1Twin('v1:156').flippedVsMainnet).toBe(true);
    expect(v2Twin('v2:9').flippedVsMainnet).toBe(false);
  });

  it('verified ids: the shared ones agree with src/config/constants.ts; the new ones are as probed on-chain', () => {
    const r = TESTNET_REGISTRY;
    expect(r.tokens.USDC!.id).toBe(TESTNET.tokens.USDC.id);
    expect(r.tokens.WHBAR!.id).toBe(TESTNET.tokens.WHBAR.id);
    expect(r.tokens.WHBAR!.evm).toBe(TESTNET.tokens.WHBAR.evm);
    expect(r.tokens.SAUCE).toMatchObject({ id: '0.0.1183558', evm: '0x0000000000000000000000000000000000120f46', decimals: 6, asset: 'SAUCE' });
    expect(v2Twin('v2:9')).toMatchObject({ contractId: TESTNET.saucer.v2.pool.id, evm: TESTNET.saucer.v2.pool.evm, restId: TESTNET.saucer.v2.pool.restId, feeTier: TESTNET.saucer.v2.pool.fee, tickSpacing: 60 });
    expect(v1Twin('v1:160')).toMatchObject({ contractId: TESTNET.saucer.v1.pair.id, evm: TESTNET.saucer.v1.pair.evm, lpToken: TESTNET.saucer.v1.lpToken, farm: { pid: 3 } });
    expect(v2Twin('v2:2')).toMatchObject({ contractId: '0.0.2661057', evm: '0x37814edc1ae88cf27c0c346648721fb04e7e0ae7', restId: 1, feeTier: 3000, tickSpacing: 60, feeProtocol: 102 });
    expect(v1Twin('v1:156')).toMatchObject({ contractId: '0.0.2656382', evm: '0xfe7cc3ceb7b1128bfc3889184e2d5561bf74bfb3', lpToken: '0.0.2656383', farm: { pid: 0 } });
    expect(r.contracts).toMatchObject({ positionManager: TESTNET.saucer.v2.positionManager, lpNft: TESTNET.saucer.v2.lpNft, swapRouter: TESTNET.saucer.v2.swapRouter, quoterV2: TESTNET.saucer.v2.quoterV2, v1Router: TESTNET.saucer.v1.router, v2Factory: TESTNET.saucer.v2.factory, v1Factory: TESTNET.saucer.v1.factory });
    expect(r.masterChef.id).toBe('0.0.1187175');
    expect(r.whbarContractForbidden).toBe(FORBIDDEN);
    expect(r.stakingNodeIds).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // the encoders' addresses come from the registry
    expect(A).toMatchObject({ sauceId: '0.0.1183558', poolV2SauceId: '0.0.2661057', v2SauceFee: 3000, v1SauceLpToken: '0.0.2656383', masterChefId: '0.0.1187175' });
  });

  it('never lists the WHBAR contract; the policy allowlist has the MasterChef and still forbids 0.0.15057', () => {
    const ids = [...Object.values(TESTNET_REGISTRY.tokens).map((t) => t.id), ...Object.values(TESTNET_REGISTRY.contracts), TESTNET_REGISTRY.masterChef.id, ...TESTNET_REGISTRY.twins.map((t) => t.contractId)];
    expect(ids).not.toContain(FORBIDDEN);
    expect(DEFAULT_ALLOWLIST).toContain('0.0.1187175');
    expect(DEFAULT_ALLOWLIST).not.toContain(FORBIDDEN);
  });

  it('rejects inconsistent documents', () => {
    const bad = (mut: (j: Record<string, any>) => void) => {
      const j = rawJson();
      mut(j);
      return () => parseTestnetRegistry(j);
    };
    expect(bad(() => {})).not.toThrow();
    expect(bad((j) => ([j.twins[2].token0, j.twins[2].token1] = [j.twins[2].token1, j.twins[2].token0]))).toThrow(/sort below/);
    expect(bad((j) => (j.twins[0].tickSpacing = 30))).toThrow(/spacing/);
    expect(bad((j) => (j.twins[2].quote = 'token1'))).toThrow(/base SAUCE/);
    expect(bad((j) => (j.contracts.v1Router = FORBIDDEN))).toThrow(/forbidden/);
    expect(bad((j) => (j.tokens.SAUCE.evm = '0x0000000000000000000000000000000000120f47'))).toThrow(/long-zero/);
    expect(bad((j) => (j.twins[3].farm = { pid: 3, allocPoint: 1 }))).toThrow(/duplicate farm pid/);
    expect(bad((j) => j.twins.pop())).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Orientation and tick maths
// ---------------------------------------------------------------------------------------------

describe('twin tick maths', () => {
  const p2 = v2Twin('v2:2');
  const p9 = v2Twin('v2:9');

  it('pool-9 twin: bandTicks equals the base rail rangeTicks (two-sided and one-sided bands)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 400; i++) {
      const St = 0.5 + rnd() * 3;
      const lo = [0.8 + rnd() * 0.19, 1 + rnd() * 0.05, 0.85 + rnd() * 0.1][i % 3]!;
      const hi = i % 3 === 2 ? Math.min(lo + 0.01 + rnd() * 0.05, 1) : lo + 0.005 + rnd() * 0.3;
      if (!(hi > lo)) continue;
      expect(bandTicks(p9, St, lo, hi)).toEqual(rangeTicks(St, lo, hi, 60));
    }
  });

  it('pool-2 twin is flipped: token0 = WHBAR, the tick falls as R (HBAR per SAUCE) rises; round trips', () => {
    expect(tickDirection(p2)).toBe(-1);
    expect(hbarIndex(p2)).toBe(0);
    expect(hbarIndex(p9)).toBe(1);
    // tick −7085 ≈ 49.24 SAUCE per HBAR (research/08 §6) → R ≈ 0.0203 HBAR per SAUCE
    expect(1 / pForTick(p2, -7085)).toBeCloseTo(49.24, 1);
    for (const R of [0.005, 0.0203, 0.159, 1.3]) {
      expect(pForTick(p2, tickForP(p2, R))).toBeCloseTo(R, 12);
      expect(tickForP(p2, R * 1.01)).toBeLessThan(tickForP(p2, R));
    }
    const sqrt = BigInt(v3.TickMath.getSqrtRatioAtTick(-7592).toString());
    expect(pFromSqrtPriceX96(p2, sqrt) / pForTick(p2, -7592)).toBeCloseTo(1, 9);
    // token order helpers: amount0 = HBAR (quote), amount1 = SAUCE (base)
    expect(toTokenOrder(p2, 'sauce', 'hbar')).toEqual({ amount0: 'hbar', amount1: 'sauce' });
    expect(fromTokenOrder(p2, 1n, 2n)).toEqual({ base: 2n, quote: 1n });
    expect(toTokenOrder(p9, 'hbar', 'usdc')).toEqual({ amount0: 'usdc', amount1: 'hbar' });
  });

  it('pool-2 twin band: multiples of 60, tickLower < tickUpper, the R band is covered, at most one spacing wider per side', () => {
    const step = Math.exp(60 * Math.log(1.0001));
    for (const R of [0.0181, 0.0203, 0.02136, 0.05, 0.2]) {
      for (const w of [0.005, 0.01, 0.02, 0.05]) {
        const t = bandTicks(p2, R, 1 - w, 1 + w);
        expect(Number.isInteger(t.tickLower / 60)).toBe(true);
        expect(Number.isInteger(t.tickUpper / 60)).toBe(true);
        expect(t.tickLower).toBeLessThan(t.tickUpper);
        const b = bandOfTicks(p2, t.tickLower, t.tickUpper);
        expect(b.Pa).toBeLessThanOrEqual(R * (1 - w) * (1 + 1e-12));
        expect(b.Pb).toBeGreaterThanOrEqual(R * (1 + w) * (1 - 1e-12));
        expect(b.Pa).toBeGreaterThan((R * (1 - w)) / step / (1 + 1e-9));
        expect(b.Pb).toBeLessThan(R * (1 + w) * step * (1 + 1e-9));
        // a centred band holds both tokens
        const s = baseShareOfRange(p2, R, t.tickLower, t.tickUpper);
        expect(s).toBeGreaterThan(0.2);
        expect(s).toBeLessThan(0.8);
      }
    }
  });

  it('pool-2 twin one-sided bands: above R → SAUCE only, below R → HBAR only, strictly on their side of the tick', () => {
    for (const R of [0.0203, 0.02136, 0.031]) {
      const tick = Math.floor(tickForP(p2, R));
      const above = bandTicks(p2, R, 1.001, 1.05);
      expect(baseShareOfRange(p2, R, above.tickLower, above.tickUpper)).toBe(1);
      expect(above.tickUpper).toBeLessThanOrEqual(tick); // whole range at or below the current tick → token1 (SAUCE) only
      const below = bandTicks(p2, R, 0.95, 0.999);
      expect(baseShareOfRange(p2, R, below.tickLower, below.tickUpper)).toBe(0);
      expect(below.tickLower).toBeGreaterThan(tick); // strictly above the current tick → token0 (WHBAR) only
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

const S = 0.045; // USD per HBAR (mainnet)
const R = 0.16; // HBAR per SAUCE (mainnet)
const pot = (over: Partial<PortfolioState> = {}): PortfolioState => ({ ts: 0, idle: { USDC: 0, HBAR: 0, SAUCE: 0 }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true, ...over });
/** A pool-2 position worth `usd` at (S, R) on [R·lo, R·hi]. */
const p2Pos = (usd: number, lo = 0.98, hi = 1.02) => ({ pool: 'v2:2' as const, kind: 'V2' as const, Pa: R * lo, Pb: R * hi, L: liquidityForCapital(R, R * lo, R * hi, usd / S).L });

describe('shapeFromPortfolio', () => {
  it('P2 band: band relative to R, value share, asset shares', () => {
    const p = pot({ idle: { USDC: 375, HBAR: 375 / S, SAUCE: 0 }, positions: [p2Pos(250)] });
    const sh = shapeFromPortfolio(p, S, R, 'HOLD+P2_W2_F25');
    expect(sh.hold).toBe(false);
    expect(sh.navUsd).toBeCloseTo(1000, 8);
    expect(sh.pools['v2:2']).toMatchObject({ lowerRel: expect.closeTo(0.98, 12), upperRel: expect.closeTo(1.02, 12) });
    expect(sh.pools['v2:2']!.valueShare).toBeCloseTo(0.25, 10);
    expect(sh.assetShares.USDC).toBeCloseTo(0.375, 10);
    expect(sh.assetShares.SAUCE).toBeGreaterThan(0.11);
    expect(sh.assetShares.SAUCE).toBeLessThan(0.14);
    expect(sh.assetShares.USDC + sh.assetShares.HBAR + sh.assetShares.SAUCE).toBeCloseTo(1, 10);
    expect(sh.idleShares).toMatchObject({ USDC: expect.closeTo(0.375, 10), HBAR: expect.closeTo(0.375, 10), SAUCE: 0 });
    expect(sh.stakeIdleHbar).toBe(true);
  });

  it('V156: a staked V1 position (full range, no band)', () => {
    const L = liquidityV1ForCapital(R, 200 / S).L;
    const sh = shapeFromPortfolio(pot({ idle: { USDC: 800, HBAR: 0, SAUCE: 0 }, positions: [{ pool: 'v1:156', kind: 'V1', L, staked: true }] }), S, R);
    expect(sh.pools['v1:156']).toEqual({ valueShare: expect.closeTo(0.2, 10), staked: true });
    expect(sh.assetShares.SAUCE).toBeCloseTo(0.1, 10);
    expect(sh.assetShares.HBAR).toBeCloseTo(0.1, 10);
  });

  it('idle only (incl. accrued) and HOLD', () => {
    const p = pot({ idle: { USDC: 100, HBAR: 1000, SAUCE: 0 }, accrued: { USDC: 0, HBAR: 0, SAUCE: 50 }, stakeIdleHbar: false });
    const sh = shapeFromPortfolio(p, S, R, 'HOLD+SH_HOLD');
    expect(sh.hold).toBe(true);
    expect(sh.pools).toEqual({});
    expect(sh.idleShares).toEqual(sh.assetShares);
    expect(sh.assetShares.SAUCE).toBeCloseTo((50 * R * S) / navUsd(p, S, R), 12);
    expect(sh.stakeIdleHbar).toBe(false);
    expect(() => shapeFromPortfolio(p, 0, R)).toThrow();
    expect(() => shapeFromPortfolio(p, S, Number.NaN)).toThrow();
  });

  it('mixed: pool-9 range + V156 + pool-2 + idle; pool value shares + idle shares = 1', () => {
    const p9 = liquidityForCapital(S, S * 0.95, S * 1.05, 300);
    const v156 = liquidityV1ForCapital(R, 100 / S);
    const p = pot({ idle: { USDC: 200, HBAR: 3000, SAUCE: 500 }, positions: [{ pool: 'v2:9', kind: 'V2', Pa: S * 0.95, Pb: S * 1.05, L: p9.L }, { pool: 'v1:156', kind: 'V1', L: v156.L, staked: false }, p2Pos(150, 0.99, 1.01)] });
    const sh = shapeFromPortfolio(p, S, R);
    const poolSum = Object.values(sh.pools).reduce((s, x) => s + x!.valueShare, 0);
    const idleSum = sh.idleShares.USDC + sh.idleShares.HBAR + sh.idleShares.SAUCE;
    expect(poolSum + idleSum).toBeCloseTo(1, 10);
    expect(sh.pools['v2:9']).toMatchObject({ lowerRel: expect.closeTo(0.95, 12), upperRel: expect.closeTo(1.05, 12) });
    expect(sh.pools['v2:2']).toMatchObject({ lowerRel: expect.closeTo(0.99, 12), upperRel: expect.closeTo(1.01, 12) });
    expect(sh.pools['v1:156']!.staked).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

const St = 2; // rail USDC per HBAR (pool-9 twin)
const Rt = 0.02; // rail HBAR per SAUCE (pool-2 twin)
const OPTS = { slippageBps: 100, gasReserveHbar: 20, stakeNodeId: 3 };

function snap(over: Partial<PortfolioRailSnapshot> = {}): PortfolioRailSnapshot {
  const s: PortfolioRailSnapshot = {
    St,
    Rt,
    v2Pools: {
      'v2:9': { tick: Math.floor(tickForP(v2Twin('v2:9'), St)), spacing: 60, P: St, liquidity: 10n ** 12n },
      'v2:2': { tick: Math.floor(tickForP(v2Twin('v2:2'), Rt)), spacing: 60, P: Rt, liquidity: 10n ** 12n },
    },
    v1Pairs: { 'v1:160': { P: 2.5 }, 'v1:156': { P: 0.018 } },
    hot: { USDC: 300, HBAR: 160, SAUCE: 0 },
    associated: { SAUCE: false, lpNft: true, lp: { 'v1:160': true, 'v1:156': false } },
    v2: [],
    v1: [],
    unknownV2: [],
    staking: { stakedNodeId: null, declineReward: false, pendingRewardHbar: 0 },
    navUsdc: 0,
    fetchedAt: 0,
    ...over,
  };
  return s;
}

const shapeOf = (over: Partial<PortfolioShape>): PortfolioShape => ({
  hold: false,
  pools: {},
  assetShares: { USDC: 0.5, HBAR: 0.5, SAUCE: 0 },
  idleShares: { USDC: 0.5, HBAR: 0.5, SAUCE: 0 },
  stakeIdleHbar: true,
  navUsd: 1000,
  S,
  R,
  ...over,
});
/** P2 ±2% at 25% of NAV, the rest idle 50/50 USDC/HBAR, stake idle HBAR. */
const P2_SHAPE = shapeOf({ pools: { 'v2:2': { valueShare: 0.25, lowerRel: 0.98, upperRel: 1.02 } }, assetShares: { USDC: 0.375, HBAR: 0.5, SAUCE: 0.125 }, idleShares: { USDC: 0.375, HBAR: 0.375, SAUCE: 0 } });

const PHASE: Record<PortfolioStep['kind'], number> = { associate: 0, stake: 0, 'v2-exit': 1, 'v2-burn': 1, 'farm-withdraw': 1, 'v1-remove': 1, swap: 2, 'v2-mint': 3, 'v1-add': 3, 'farm-deposit': 3 };
const kinds = (p: PortfolioPlan) => p.steps.map((s) => s.kind);
const assets = (x: Partial<AssetAmounts>): AssetAmounts => ({ USDC: 0, HBAR: 0, SAUCE: 0, ...x });

describe('planPortfolioMirror', () => {
  it('HOLD → empty plan', () => {
    const p = planPortfolioMirror(snap(), shapeOf({ hold: true, pools: { 'v2:2': { valueShare: 0.5, lowerRel: 0.9, upperRel: 1.1 } } }), OPTS);
    expect(p.steps).toEqual([]);
    expect(p.summary).toBe('HOLD: no rail action');
  });

  it('a HOLD-equivalent target (the rail already has the shape) → empty plan', () => {
    const s = snap({ hot: { USDC: 300, HBAR: 160, SAUCE: 0 }, staking: { stakedNodeId: 3, declineReward: false, pendingRewardHbar: 0 } });
    const reserve = OPTS.gasReserveHbar + 3 * (0.26 + 1.07);
    const W = 300 + (160 - reserve) * St;
    const sh = shapeOf({ assetShares: { USDC: 300 / W, HBAR: ((160 - reserve) * St) / W, SAUCE: 0 } });
    const p = planPortfolioMirror(s, sh, OPTS);
    expect(p.steps).toEqual([]);
    expect(p.summary).toContain('no steps');
    expect(p.target.workingUsd).toBeCloseTo(W, 8);
  });

  it('P2 ±2% at 25% from idle USDC/HBAR: associate SAUCE → stake → swaps → mint; ticks in the twin order covering the R band', () => {
    const p = planPortfolioMirror(snap(), P2_SHAPE, OPTS);
    expect(kinds(p)).toEqual(['associate', 'stake', 'swap', 'swap', 'v2-mint']);
    expect(p.steps[0]).toEqual({ kind: 'associate', tokenIds: [A.sauceId] });
    expect(p.steps[1]).toEqual({ kind: 'stake', nodeId: 3 });
    const [sell, buy] = p.steps.slice(2) as Array<Extract<PortfolioStep, { kind: 'swap' }>>;
    expect([sell!.direction, buy!.direction]).toEqual(['usdc->hbar', 'hbar->sauce']);
    expect(buy!.venue).toBe('v2');
    const mint = p.steps[4] as Extract<PortfolioStep, { kind: 'v2-mint' }>;
    expect(mint.pool).toBe('v2:2');
    expect(Number.isInteger(mint.tickLower / 60)).toBe(true);
    expect(Number.isInteger(mint.tickUpper / 60)).toBe(true);
    const b = bandOfTicks(v2Twin('v2:2'), mint.tickLower, mint.tickUpper);
    expect(b.Pa).toBeLessThanOrEqual(Rt * 0.98);
    expect(b.Pb).toBeGreaterThanOrEqual(Rt * 1.02);
    expect(mint.amounts.USDC).toBe(0);
    expect(mint.amounts.SAUCE * Rt * St + mint.amounts.HBAR * St).toBeCloseTo(0.25 * p.target.workingUsd, 6);
    // the SAUCE bought ≈ the SAUCE the mint needs (+ a small idle residual: the rail matches the pot's TOTAL SAUCE
    // share, and the twin's tick-rounded band holds slightly less SAUCE than the exact ±2% band)
    expect(buy!.expectedOut / mint.amounts.SAUCE).toBeGreaterThanOrEqual(1);
    expect(buy!.expectedOut / mint.amounts.SAUCE).toBeLessThan(1.02);
    // target asset shares ≈ the pot's
    for (const x of ['USDC', 'HBAR', 'SAUCE'] as const) expect(p.target.assetShares[x]).toBeCloseTo(P2_SHAPE.assetShares[x], 2);
    expect(p.contractIds.sort()).toEqual([A.npmId, A.quoterId, A.routerV2Id].sort());
    expect(p.tokenIds).toEqual(expect.arrayContaining([A.sauceId, A.usdcId, A.whbarTokenId]));
    expect(p.contractIds).not.toContain(FORBIDDEN);
    expect(p.tokenIds).not.toContain(FORBIDDEN);
    for (const id of p.contractIds) expect(DEFAULT_ALLOWLIST).toContain(id);
    expect(p.minOutsPositive).toBe(true);
    expect(p.hbarInflow).toBeCloseTo(sell!.expectedOut, 10);
    expect(p.needsHbar).toBeCloseTo(buy!.amountIn + mint.amounts.HBAR + p.estFeesHbar, 8);
    // V1 venue for the SAUCE leg on request
    const v1 = planPortfolioMirror(snap(), P2_SHAPE, { ...OPTS, sauceSwapVenue: 'v1' });
    expect(v1.steps.find((x) => x.kind === 'swap' && x.direction === 'hbar->sauce')).toMatchObject({ venue: 'v1' });
    expect(v1.contractIds).toContain(A.routerV1Id);
  });

  it('ordering setup → exits → swaps → mints with exits of non-matching positions (V2 + staked V1) and a staked V156 target', () => {
    const s = snap({
      hot: { USDC: 50, HBAR: 120, SAUCE: 1000 },
      associated: { SAUCE: true, lpNft: true, lp: { 'v1:160': true, 'v1:156': false } },
      v2: [{ pool: 'v2:9', serial: 7, tickLower: 39_000, tickUpper: 41_000, liquidity: 10n ** 9n, amounts: assets({ USDC: 100, HBAR: 40 }) }],
      v1: [{ pool: 'v1:160', lpWallet: 100n, lpStaked: 900n, amounts: assets({ USDC: 60, HBAR: 24 }) }],
    });
    const sh = shapeOf({ pools: { 'v1:156': { valueShare: 0.3, staked: true }, 'v2:2': { valueShare: 0.2, lowerRel: 0.95, upperRel: 1.05 } }, assetShares: { USDC: 0.25, HBAR: 0.5, SAUCE: 0.25 } });
    const p = planPortfolioMirror(s, sh, OPTS);
    const ph = p.steps.map((x) => PHASE[x.kind]);
    expect([...ph].sort((a, b) => a - b)).toEqual(ph);
    expect(kinds(p)).toEqual(['associate', 'stake', 'v2-exit', 'v2-burn', 'farm-withdraw', 'v1-remove', 'swap', 'swap', 'v2-mint', 'v1-add', 'farm-deposit']);
    expect(p.steps[0]).toEqual({ kind: 'associate', tokenIds: [A.v1SauceLpToken] }); // SAUCE already associated
    expect(p.steps.find((x) => x.kind === 'farm-withdraw')).toEqual({ kind: 'farm-withdraw', pool: 'v1:160', lp: 900n });
    expect(p.steps.find((x) => x.kind === 'v1-remove')).toMatchObject({ pool: 'v1:160', lp: 1000n });
    expect(p.steps.at(-1)).toEqual({ kind: 'farm-deposit', pool: 'v1:156' });
    expect(p.contractIds).toEqual(expect.arrayContaining([A.npmId, A.masterChefId, A.routerV1Id, A.routerV2Id]));
    expect(p.contractIds).not.toContain(FORBIDDEN);
    for (const id of p.contractIds) expect(DEFAULT_ALLOWLIST).toContain(id);
    expect(p.hbarInflow).toBeGreaterThanOrEqual(64);
    // V1 deposit follows the pair ratio (quote = base · P1)
    const add = p.steps.find((x) => x.kind === 'v1-add') as Extract<PortfolioStep, { kind: 'v1-add' }>;
    expect(add.amounts.HBAR / add.amounts.SAUCE).toBeCloseTo(0.018, 10);
  });

  it('keeps a matching pool-2 position and an existing V1 position (only the farm stake is adjusted)', () => {
    const t = bandTicks(v2Twin('v2:2'), Rt, 0.98, 1.02);
    const s = snap({
      associated: { SAUCE: true, lpNft: true, lp: { 'v1:160': true, 'v1:156': true } },
      staking: { stakedNodeId: 0, declineReward: false, pendingRewardHbar: 0 },
      v2: [{ pool: 'v2:2', serial: 11, ...t, liquidity: 10n ** 10n, amounts: assets({ HBAR: 20, SAUCE: 1000 }) }],
      v1: [{ pool: 'v1:156', lpWallet: 555n, lpStaked: 0n, amounts: assets({ HBAR: 9, SAUCE: 500 }) }],
    });
    const sh = shapeOf({ pools: { 'v2:2': { valueShare: 0.25, lowerRel: 0.98, upperRel: 1.02 }, 'v1:156': { valueShare: 0.1, staked: true } }, assetShares: { USDC: 0.4, HBAR: 0.4, SAUCE: 0.2 } });
    const p = planPortfolioMirror(s, sh, OPTS);
    expect(p.kept).toEqual([{ pool: 'v2:2', serial: 11 }, { pool: 'v1:156' }]);
    expect(kinds(p)).not.toContain('v2-exit');
    expect(kinds(p)).not.toContain('v2-mint');
    expect(kinds(p)).not.toContain('v1-add');
    expect(p.steps.at(-1)).toEqual({ kind: 'farm-deposit', pool: 'v1:156', lp: 555n });
    expect(p.target.pools['v2:2']).toMatchObject({ kept: true, ...t });
    // a different band re-centres the pool-2 position (exit + burn + mint)
    const moved = planPortfolioMirror(s, { ...sh, pools: { ...sh.pools, 'v2:2': { valueShare: 0.25, lowerRel: 0.95, upperRel: 1.05 } } }, OPTS);
    expect(kinds(moved).slice(0, 2)).toEqual(['v2-exit', 'v2-burn']);
    expect(kinds(moved)).toContain('v2-mint');
    // a V1 position the target does not stake is withdrawn from the farm but kept
    const unstake = planPortfolioMirror({ ...s, v1: [{ pool: 'v1:156', lpWallet: 0n, lpStaked: 555n, amounts: assets({ HBAR: 9, SAUCE: 500 }) }] }, { ...sh, pools: { ...sh.pools, 'v1:156': { valueShare: 0.1, staked: false } } }, OPTS);
    expect(unstake.steps.find((x) => x.kind === 'farm-withdraw')).toEqual({ kind: 'farm-withdraw', pool: 'v1:156', lp: 555n });
    expect(kinds(unstake)).not.toContain('v1-remove');
  });

  it('dust: swaps and deployments below dustUsdc are skipped; a V1-160 target without a testnet farm is never staked', () => {
    const s = snap({ staking: { stakedNodeId: 1, declineReward: false, pendingRewardHbar: 0 } });
    const reserve = OPTS.gasReserveHbar + 3 * (0.26 + 1.07);
    const W = 300 + (160 - reserve) * St;
    // 0.5 USD of HBAR more than held → below the 1 USD dust: no swap
    const sh = shapeOf({ assetShares: { USDC: (300 - 0.5) / W, HBAR: ((160 - reserve) * St + 0.5) / W, SAUCE: 0 } });
    expect(planPortfolioMirror(s, sh, OPTS).steps).toEqual([]);
    expect(kinds(planPortfolioMirror(s, sh, { ...OPTS, dustUsdc: 0.1 }))).toEqual(['swap']);
    // a pool share worth less than the dust is not deployed (and the idle split absorbs it)
    const tiny = planPortfolioMirror(s, shapeOf({ pools: { 'v2:9': { valueShare: 0.0005, lowerRel: 0.9, upperRel: 1.1 } }, assetShares: { USDC: 0.5, HBAR: 0.5, SAUCE: 0 } }), OPTS);
    expect(kinds(tiny)).not.toContain('v2-mint');
    expect(tiny.target.pools['v2:9']).toBeUndefined();
    // the pool-9 twin has no farm in the registry: staked is ignored for V2; V1-160 has a farm (pid 3)
    const v160 = planPortfolioMirror(s, shapeOf({ pools: { 'v1:160': { valueShare: 0.5, staked: true } } }), OPTS);
    expect(kinds(v160)).toContain('farm-deposit');
  });

  it('no SAUCE in the target → no SAUCE association; a staked account is not re-staked; a shape without a band throws', () => {
    const s = snap({ staking: { stakedNodeId: 5, declineReward: false, pendingRewardHbar: 0 } });
    const p = planPortfolioMirror(s, shapeOf({ pools: { 'v2:9': { valueShare: 0.5, lowerRel: 0.95, upperRel: 1.05 } } }), OPTS);
    expect(kinds(p)).not.toContain('associate');
    expect(kinds(p)).not.toContain('stake');
    expect(kinds(p)).toContain('v2-mint');
    expect(() => planPortfolioMirror(s, shapeOf({ pools: { 'v2:2': { valueShare: 0.5 } } }), OPTS)).toThrow(/lowerRel/);
    expect(() => planPortfolioMirror({ ...s, Rt: 0 }, P2_SHAPE, OPTS)).toThrow(/Rt/);
  });
});

describe('checkPortfolioPlan / portfolioNotionalUsd (real-world prices)', () => {
  const prices = { hbarUsd: 0.045, sauceUsd: 0.045 * 0.16 };

  it('values HBAR at Chainlink and SAUCE at R·S (not at the testnet twin prices) and passes the default policy', () => {
    const p = planPortfolioMirror(snap(), P2_SHAPE, OPTS);
    const n = portfolioNotionalUsd(p, prices);
    const sell = p.steps.find((x) => x.kind === 'swap' && x.direction === 'usdc->hbar') as Extract<PortfolioStep, { kind: 'swap' }>;
    const buy = p.steps.find((x) => x.kind === 'swap' && x.direction === 'hbar->sauce') as Extract<PortfolioStep, { kind: 'swap' }>;
    const mint = p.steps.find((x) => x.kind === 'v2-mint') as Extract<PortfolioStep, { kind: 'v2-mint' }>;
    expect(n).toBeCloseTo(sell.amountIn + buy.amountIn * prices.hbarUsd + mint.amounts.HBAR * prices.hbarUsd + mint.amounts.SAUCE * prices.sauceUsd, 8);
    expect(n).toBeLessThan(p.notionalRailUsdc); // the testnet twins overprice HBAR ~40×
    const g = checkPortfolioPlan(p, DEFAULT_POLICY, 0, 160, prices);
    expect(g).toMatchObject({ pass: true, requiresTopUp: false, notionalUsd: n });
    expect(railAssetUsd('SAUCE', St, Rt)).toBeCloseTo(St * Rt, 12);
  });

  it('rejects a forbidden contract, zero min-outs, caps; proposes a top-up when the hot account is short', () => {
    const p = planPortfolioMirror(snap(), P2_SHAPE, OPTS);
    expect(checkPortfolioPlan({ ...p, contractIds: [...p.contractIds, FORBIDDEN] }, DEFAULT_POLICY, 0, 160, prices).reasons.join(' ')).toContain('FORBIDDEN_CONTRACT');
    expect(checkPortfolioPlan({ ...p, minOutsPositive: false }, DEFAULT_POLICY, 0, 160, prices).reasons.join(' ')).toContain('MIN_OUT_ZERO');
    expect(checkPortfolioPlan(p, DEFAULT_POLICY, 2999.9, 160, prices).reasons.join(' ')).toContain('DAILY_TURNOVER_CAP');
    const short = checkPortfolioPlan(p, DEFAULT_POLICY, 0, 20, prices);
    expect(short.requiresTopUp).toBe(true);
    expect(short.topUpHbar).toBeGreaterThan(0);
    expect(() => portfolioNotionalUsd(p, { hbarUsd: 0, sauceUsd: 1 })).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Snapshot and execution over a fake rail
// ---------------------------------------------------------------------------------------------

const ok = (n: number): TxOutcome => ({ actionId: `a${n}`, txId: `0.0.1@${n}.0`, mirrorTxId: `0.0.1-${n}-0`, status: 'SUCCESS', gasUsed: 100, feeTinybar: 1_000_000, hashscan: `https://hashscan.io/testnet/transaction/${n}` });

class FakeRail implements PortfolioRailApi {
  readonly hotId = '0.0.7777';
  readonly hotEvm = '0x00000000000000000000000000000000abcdef01';
  routeName = 'direct';
  calls: Array<[string, ...unknown[]]> = [];
  failOn: string | null = null;
  quoteOut = 123_456_789n;
  acct: AccountView = { hbarTinybar: 160n * 10n ** 8n, tokens: new Map([[A.usdcId, 300_000_000n], [A.v2LpNft, 0n]]), stakedNodeId: null, stakedAccountId: null, declineReward: false, pendingRewardTinybar: 0 };
  positions: PortfolioV2PositionInfo[] = [];
  simulateFails = false;
  staked: Partial<Record<V1PoolKey, bigint>> = {};
  private n = 0;
  via(_r: unknown): FakeRail {
    return this;
  }
  private out(name: string, ...args: unknown[]): TxOutcome {
    this.calls.push([name, ...args]);
    this.n += 1;
    const o = ok(this.n);
    return this.failOn === name ? { ...o, status: 'CONTRACT_REVERT_EXECUTED', errorMessage: 'revert' } : o;
  }
  async account() {
    this.calls.push(['account']);
    return this.acct;
  }
  async v2Pool(key: V2PoolKey): Promise<V2PoolView> {
    const twin = v2Twin(key);
    const P = key === 'v2:9' ? St : Rt;
    const tick = Math.floor(tickForP(twin, P));
    return { key, twin, tick, sqrtPriceX96: BigInt(v3.TickMath.getSqrtRatioAtTick(tick).toString()), liquidity: 10n ** 12n, fee: 3000, tickSpacing: 60, P };
  }
  async v1Pair(key: V1PoolKey): Promise<V1PairView> {
    const twin = v1Twin(key);
    return key === 'v1:160'
      ? { key, twin, reserve0: 250_000_000_000n, reserve1: 10_000_000_000_000n, totalSupply: 10n ** 12n, P: 2.5 }
      : { key, twin, reserve0: 1_800_000_000_000n, reserve1: 1_000_000_000_000n, totalSupply: 10n ** 12n, P: 0.018 };
  }
  async v2Positions() {
    return this.positions;
  }
  async simulateExit(pool: V2PoolKey, serial: number) {
    if (this.simulateFails) throw new Error('eth_call failed');
    this.calls.push(['simulateExit', pool, serial]);
    return pool === 'v2:9' ? { amount0: 10_000_000n, amount1: 5n * 10n ** 8n } : { amount0: 4n * 10n ** 8n, amount1: 200_000_000n };
  }
  async farmStaked(key: V1PoolKey) {
    return this.staked[key] ?? 0n;
  }
  async farmDepositFeeTinybar() {
    return 560_000_000n;
  }
  async quote(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint) {
    this.calls.push(['quote', venue, direction, amountIn]);
    return this.quoteOut;
  }
  quoteMint(_v: V2PoolView, tickLower: number, tickUpper: number, a0: bigint, a1: bigint) {
    return { tickLower, tickUpper, liquidity: '1000', amount0Desired: a0, amount1Desired: a1, amount0Min: (a0 * 99n) / 100n, amount1Min: (a1 * 99n) / 100n };
  }
  async associate(tokenIds: string[]) {
    return this.out('associate', tokenIds);
  }
  async stake(nodeId: number) {
    return this.out('stake', nodeId);
  }
  async v2Mint(pool: V2PoolKey, q: { amount0Desired: bigint; amount1Desired: bigint }) {
    return { outcome: this.out('v2Mint', pool, q.amount0Desired, q.amount1Desired), serial: 99, liquidity: 1000n };
  }
  async v2Exit(pool: V2PoolKey, serial: number, liquidity: bigint) {
    return { outcome: this.out('v2Exit', pool, serial, liquidity), expected: { amount0: 1n, amount1: 1n } };
  }
  async v2Burn(serial: number) {
    return this.out('v2Burn', serial);
  }
  async swap(venue: 'v2' | 'v1', direction: SwapDir, amountIn: bigint, minOut: bigint) {
    return this.out('swap', venue, direction, amountIn, minOut);
  }
  async v1Add(pair: V1PoolKey, amountToken: bigint) {
    return this.out('v1Add', pair, amountToken);
  }
  async v1Remove(pair: V1PoolKey, lp: bigint) {
    return this.out('v1Remove', pair, lp);
  }
  async farmDeposit(pair: V1PoolKey, lp: bigint) {
    return this.out('farmDeposit', pair, lp);
  }
  async farmWithdraw(pair: V1PoolKey, lp: bigint) {
    return this.out('farmWithdraw', pair, lp);
  }
}

describe('portfolioRailSnapshot (fake rail)', () => {
  it('prices from the twins (Rt orientation corrected), balances, associations, positions by pool, V1 incl. staked LP, staking, NAV', async () => {
    const rail = new FakeRail();
    rail.acct = { ...rail.acct, tokens: new Map([[A.usdcId, 300_000_000n], [A.sauceId, 1_000_000_000n], [A.v1SauceLpToken, 1_000_000_000n], [A.v2LpNft, 2n]]), stakedNodeId: 4, pendingRewardTinybar: 12_345 };
    rail.staked = { 'v1:156': 1_000_000_000n };
    const band = bandTicks(v2Twin('v2:2'), Rt, 0.98, 1.02);
    const pos = (serial: number, token0: string, token1: string): PortfolioV2PositionInfo => ({ serial, token0, token1, fee: 3000, ...band, liquidity: 10n ** 9n, tokensOwed0: 0n, tokensOwed1: 0n });
    rail.positions = [{ ...pos(5, A.whbarEvm, A.sauceEvm), pool: 'v2:2' }, pos(6, A.usdcEvm, A.sauceEvm)];
    const s = await portfolioRailSnapshot(rail);
    expect(s.St).toBeCloseTo(St, 9);
    expect(s.Rt).toBeCloseTo(Rt, 9);
    expect(s.hot).toEqual({ USDC: 300, HBAR: 160, SAUCE: 1000 });
    expect(s.associated).toEqual({ SAUCE: true, lpNft: true, lp: { 'v1:160': false, 'v1:156': true } });
    expect(s.unknownV2).toEqual([6]);
    // pool-2 twin: amount0 = HBAR (4), amount1 = SAUCE (200)
    expect(s.v2).toEqual([{ pool: 'v2:2', serial: 5, ...band, liquidity: 10n ** 9n, amounts: { USDC: 0, HBAR: 4, SAUCE: 200 } }]);
    // V1 156 twin: token0 WHBAR (1.8e12 tinybar = 18,000 HBAR), token1 SAUCE (1e6 SAUCE); our 2e9 / 1e12 LP = 0.2%
    expect(s.v1).toEqual([{ pool: 'v1:156', lpWallet: 1_000_000_000n, lpStaked: 1_000_000_000n, amounts: { USDC: 0, HBAR: 36, SAUCE: 2000 } }]);
    expect(s.staking).toEqual({ stakedNodeId: 4, declineReward: false, pendingRewardHbar: 0.00012345 });
    const total = { USDC: 300, HBAR: 160 + 4 + 36, SAUCE: 1000 + 200 + 2000 };
    expect(s.navUsdc).toBeCloseTo(total.USDC + total.HBAR * St + total.SAUCE * Rt * St, 8);
    // exit simulation failure → principal from the float CLMM maths (both tokens of a centred range)
    rail.simulateFails = true;
    const s2 = await portfolioRailSnapshot(rail);
    expect(s2.v2[0]!.amounts.HBAR).toBeGreaterThan(0);
    expect(s2.v2[0]!.amounts.SAUCE).toBeGreaterThan(0);
  });
});

describe('executePortfolioMirror (fake rail)', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lqos-earn-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const rows = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

  it('sequential, fresh quotes before each swap, minOut = quote × (1 − slippage), mirror_ evidence rows', async () => {
    const rail = new FakeRail();
    const plan = planPortfolioMirror(snap(), P2_SHAPE, OPTS);
    const file = join(dir, 'ev.jsonl');
    const res = await executePortfolioMirror(rail, plan, 'earn-1:3', { evidenceFile: file });
    expect(res.status).toBe('executed');
    expect(res.txIds).toHaveLength(5);
    const writes = rail.calls.filter((c) => !['account', 'quote', 'simulateExit'].includes(c[0]));
    expect(writes.map((c) => c[0])).toEqual(['associate', 'stake', 'swap', 'swap', 'v2Mint']);
    expect(writes[0]).toEqual(['associate', [A.sauceId]]);
    expect(writes[1]).toEqual(['stake', 3]);
    // each swap is preceded by a fresh quote of the same amount; minOut = quote × 0.99
    const idx = (i: number) => rail.calls.indexOf(writes[i]!);
    for (const i of [2, 3]) {
      const q = rail.calls[idx(i) - 1]!;
      expect(q[0]).toBe('quote');
      expect(q[3]).toBe(writes[i]![3]);
      expect(writes[i]![4]).toBe((rail.quoteOut * 9_900n) / 10_000n);
    }
    expect(writes[2]!.slice(1, 3)).toEqual(['v2', 'usdc->hbar']);
    expect(writes[3]!.slice(1, 3)).toEqual(['v2', 'hbar->sauce']);
    expect(writes[4]![1]).toBe('v2:2');
    const ev = rows(file);
    expect(ev.map((r) => r.step)).toEqual(['mirror_associate', 'mirror_stake', 'mirror_v2_swap_usdc_hbar', 'mirror_v2_swap_hbar_sauce', 'mirror_v2_mint']);
    expect(ev.every((r) => r.decisionId === 'earn-1:3' && r.status === 'SUCCESS')).toBe(true);
    expect(ev[4]).toMatchObject({ pool: 'v2:2', serial: 99 });
    expect(res.after).not.toBeNull();
  });

  it('stops at the first failure (partial), skips setup already done, needs a route for agentkit on a fake rail', async () => {
    const rail = new FakeRail();
    rail.acct = { ...rail.acct, tokens: new Map([...rail.acct.tokens, [A.sauceId, 0n]]), stakedNodeId: 2 };
    rail.failOn = 'swap';
    const plan = planPortfolioMirror(snap(), P2_SHAPE, OPTS); // planned from a stale snapshot: associate + stake are skipped at execution
    const res = await executePortfolioMirror(rail, plan, 'earn-1:4', { evidenceFile: join(dir, 'p.jsonl') });
    expect(res.status).toBe('failed'); // the first transaction (the swap) failed
    const writes = rail.calls.filter((c) => !['account', 'quote'].includes(c[0])).map((c) => c[0]);
    expect(writes).toEqual(['swap']);
    expect(res.outcomes.at(-1)).toMatchObject({ status: 'CONTRACT_REVERT_EXECUTED' });
    rail.failOn = 'v2Mint';
    rail.calls = [];
    const res2 = await executePortfolioMirror(rail, plan, 'earn-1:5', { evidenceFile: join(dir, 'p2.jsonl') });
    expect(res2.status).toBe('partial');
    expect(res2.txIds).toHaveLength(3);
    await expect(executePortfolioMirror(rail, plan, 'x', { via: 'agentkit' })).rejects.toThrow(/agentKit/);
  });

  it('exits, farm withdraw / V1 remove capped by the real balances; farm deposit of the whole wallet LP', async () => {
    const rail = new FakeRail();
    rail.acct = { ...rail.acct, tokens: new Map([...rail.acct.tokens, [A.v1LpToken, 400n], [A.v1SauceLpToken, 777n], [A.sauceId, 10n ** 9n]]), stakedNodeId: 0 };
    rail.staked = { 'v1:160': 600n };
    const plan: PortfolioPlan = {
      ...planPortfolioMirror(snap(), shapeOf({}), OPTS),
      steps: [
        { kind: 'v2-exit', pool: 'v2:2', serial: 5, liquidity: 10n, expected: assets({ HBAR: 1, SAUCE: 1 }) },
        { kind: 'v2-burn', pool: 'v2:2', serial: 5 },
        { kind: 'farm-withdraw', pool: 'v1:160', lp: 1000n },
        { kind: 'v1-remove', pool: 'v1:160', lp: 1000n, expected: assets({ USDC: 1, HBAR: 1 }) },
        { kind: 'v1-add', pool: 'v1:156', amounts: assets({ HBAR: 1.8, SAUCE: 100 }) },
        { kind: 'farm-deposit', pool: 'v1:156' },
      ],
    };
    const res = await executePortfolioMirror(rail, plan, 'earn-1:6', { evidenceFile: join(dir, 'x.jsonl') });
    expect(res.status).toBe('executed');
    const writes = rail.calls.filter((c) => !['account', 'quote', 'simulateExit'].includes(c[0]));
    expect(writes).toEqual([
      ['v2Exit', 'v2:2', 5, 10n],
      ['v2Burn', 5],
      ['farmWithdraw', 'v1:160', 600n], // capped at the staked amount
      ['v1Remove', 'v1:160', 400n], // capped at the wallet balance (the fake does not move tokens)
      ['v1Add', 'v1:156', 100_000_000n],
      ['farmDeposit', 'v1:156', 777n],
    ]);
  });
});
