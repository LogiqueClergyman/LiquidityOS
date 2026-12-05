/**
 * EARNING-MODE TESTNET RAIL (research/12 §9, mirror mode D2 extended to the pot): the paper pot on mainnet decides;
 * the testnet hot account copies only the SHAPE of each executed earning decision across the testnet twins of the
 * four pools (config/pools.testnet.json):
 *   - per pool: the same value share of NAV, and for V2 the same % band around the TWIN's price (pool-2 twin is
 *     flipped: the band is copied in R = HBAR-per-SAUCE terms, then converted to the twin's token order);
 *   - the same asset value shares (USDC / HBAR / SAUCE) of the whole pot;
 *   - idle HBAR natively staked when the pot stakes it (one-time AccountUpdate stakedNodeId).
 * One-time setup steps come first (associate testnet SAUCE and, when needed, the SAUCE V1 LP token; stake), then exits
 * (V2 exit + burn, farm withdraw + V1 remove) of non-matching positions, then swaps toward the asset targets (all via
 * HBAR: USDC↔HBAR on the V2 pool-9 twin, SAUCE↔HBAR on the V2 pool-2 twin or the V1 pair), then mints / adds (+ farm
 * deposit only where the testnet farm exists). No LARI on testnet: the rail proves execution only.
 *
 * Pure:  shapeFromPortfolio, planPortfolioMirror, checkPortfolioPlan, portfolioNotionalUsd.
 * I/O:   portfolioRailSnapshot (read-only mirror-node calls), executePortfolioMirror (submits transactions; every write
 *        goes through the liquidityos-saucerswap Agent Kit plugin with the policy hooks by default in the live worker,
 *        or directly through Executor.run).
 *
 * The WHBAR contract 0.0.15057 is never called or approved: planPortfolioMirror throws if any id equals it.
 * Rail units: "rail USD" = testnet USDC at the twin prices (HBAR at St = USDC per HBAR of the pool-9 twin, SAUCE at
 * Rt·St with Rt = HBAR per SAUCE of the pool-2 twin). Policy caps use REAL-WORLD prices (checkPortfolioPlan).
 */
import { TESTNET } from '../config/constants.ts';
import { ASSETS, POOL_FAMILY, type Asset, type AssetAmounts, type PoolKey, type PortfolioState, type V1PoolKey, type V2PoolKey } from '../earn/contract.ts';
import { assetUsd, emptyAssets, holdingsOf, navUsd, positionAmounts, priceOf, valueUsd } from '../earn/portfolio.ts';
import { actionChecks, type ActionCheckResult } from '../policy/gate.ts';
import { DEFAULT_POLICY, type PolicyConfig } from '../policy/config.ts';
import { PORTFOLIO_GAS_HBAR, PortfolioRail, type PortfolioRailApi, type V1PairView, type V2PoolView } from '../venues/portfolio-rail.ts';
import type { RailRoute } from '../venues/saucerswap.ts';
import { swapLeg, TESTNET_SAUCER, type SwapDir } from '../venues/saucerswap-calls.ts';
import { bandOfTicks, bandTicks, baseShareOfRange, rangeAmounts, TESTNET_REGISTRY, toTokenOrder, v1Twin, v2Twin, type Twin } from '../venues/testnet-pools.ts';
import { appendEvidence, RAIL_GAS_HBAR, type MirrorExecution, type StepOutcome } from './mirror.ts';
import type { TxOutcome } from './tx.ts';

const V2_KEYS: readonly V2PoolKey[] = ['v2:9', 'v2:2'];
const V1_KEYS: readonly V1PoolKey[] = ['v1:160', 'v1:156'];
const POOL_KEYS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
const HOLD_ID = 'HOLD+SH_HOLD';

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const fmt = (x: number, d = 4): string => (Number.isFinite(x) ? x.toFixed(d) : String(x));
const DECIMALS: Readonly<Record<Asset, number>> = { USDC: 6, HBAR: 8, SAUCE: 6 };
const toRaw = (a: Asset, x: number): bigint => BigInt(Math.max(0, Math.floor(x * 10 ** DECIMALS[a])));
const fromRaw = (a: Asset, x: bigint): number => Number(x) / 10 ** DECIMALS[a];

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

export interface PoolShape {
  /** Position value / NAV of the target pot (0..1). */
  valueShare: number;
  /** V2: Pa / P and Pb / P with P the pool's mainnet price (S for v2:9, R for v2:2). */
  lowerRel?: number;
  upperRel?: number;
  /** V1: the LP is staked in the pool's MasterChef farm on mainnet. */
  staked?: boolean;
}

export interface PortfolioShape {
  /** The decision is HOLD (no rail action). */
  hold: boolean;
  pools: Partial<Record<PoolKey, PoolShape>>;
  /** Total holdings (idle + positions + accrued) value shares of NAV per asset. */
  assetShares: AssetAmounts;
  /** Idle (+ accrued) value shares of NAV per asset. */
  idleShares: AssetAmounts;
  stakeIdleHbar: boolean;
  /** Mainnet NAV and prices the shape was taken at (informational). */
  navUsd: number;
  S: number;
  R: number;
}

/**
 * The shape of a target pot at mainnet prices S (USD per HBAR) and R (HBAR per SAUCE). `candidateId` 'HOLD+SH_HOLD'
 * marks a HOLD decision (no rail action).
 */
export function shapeFromPortfolio(target: PortfolioState, S: number, R: number, candidateId?: string): PortfolioShape {
  if (!(S > 0) || !Number.isFinite(S)) throw new Error(`S must be a positive finite price, got ${S}`);
  if (!(R > 0) || !Number.isFinite(R)) throw new Error(`R must be a positive finite price, got ${R}`);
  const nav = navUsd(target, S, R);
  const pools: PortfolioShape['pools'] = {};
  for (const pos of target.positions) {
    if (!(pos.L > 0)) continue;
    const value = valueUsd(positionAmounts(pos, S, R), S, R);
    const prev = pools[pos.pool];
    const sh: PoolShape = { valueShare: clamp01((prev?.valueShare ?? 0) + (nav > 0 ? value / nav : 0)) };
    if (pos.kind === 'V2') {
      const P = priceOf(pos.pool, S, R);
      sh.lowerRel = pos.Pa / P;
      sh.upperRel = pos.Pb / P;
    } else sh.staked = pos.staked;
    pools[pos.pool] = sh;
  }
  const h = holdingsOf(target, S, R);
  const idle = { USDC: target.idle.USDC + target.accrued.USDC, HBAR: target.idle.HBAR + target.accrued.HBAR, SAUCE: target.idle.SAUCE + target.accrued.SAUCE };
  const assetShares = emptyAssets();
  const idleShares = emptyAssets();
  for (const a of ASSETS) {
    assetShares[a] = nav > 0 ? clamp01((h[a] * assetUsd(a, S, R)) / nav) : 0;
    idleShares[a] = nav > 0 ? clamp01((idle[a] * assetUsd(a, S, R)) / nav) : 0;
  }
  return { hold: candidateId === HOLD_ID, pools, assetShares, idleShares, stakeIdleHbar: target.stakeIdleHbar, navUsd: nav, S, R };
}

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

export interface PortfolioRailV2Position {
  pool: V2PoolKey;
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  /** Tokens collectable on exit (principal at the twin price + uncollected fees when simulated), by asset. */
  amounts: AssetAmounts;
}

export interface PortfolioRailV1Position {
  pool: V1PoolKey;
  lpWallet: bigint;
  lpStaked: bigint;
  /** Tokens the whole LP (wallet + staked) redeems for, by asset. */
  amounts: AssetAmounts;
}

export interface PortfolioRailSnapshot {
  /** USDC per HBAR of the pool-9 twin. */
  St: number;
  /** HBAR per SAUCE of the pool-2 twin (orientation corrected: the twin has token0 = WHBAR). */
  Rt: number;
  v2Pools: Record<V2PoolKey, { tick: number; spacing: number; P: number; liquidity: bigint }>;
  /** V1 pair prices from reserves (mainnet P units). */
  v1Pairs: Record<V1PoolKey, { P: number }>;
  /** Idle balances of the hot account (HBAR includes the gas HBAR). */
  hot: AssetAmounts;
  associated: { SAUCE: boolean; lpNft: boolean; lp: Record<V1PoolKey, boolean> };
  v2: PortfolioRailV2Position[];
  v1: PortfolioRailV1Position[];
  /** V2 position serials on unregistered pools (never touched, not in NAV). */
  unknownV2: number[];
  staking: { stakedNodeId: number | null; declineReward: boolean; pendingRewardHbar: number };
  /** Everything (idle + positions) in rail USD (testnet USDC at St, Rt). */
  navUsdc: number;
  fetchedAt: number;
}

/** Rail-USD value of one unit of an asset at the twin prices. */
export function railAssetUsd(a: Asset, St: number, Rt: number): number {
  return a === 'USDC' ? 1 : a === 'HBAR' ? St : Rt * St;
}
const railUsd = (x: AssetAmounts, St: number, Rt: number): number => ASSETS.reduce((s, a) => s + x[a] * railAssetUsd(a, St, Rt), 0);
const add = (a: AssetAmounts, b: AssetAmounts): AssetAmounts => ({ USDC: a.USDC + b.USDC, HBAR: a.HBAR + b.HBAR, SAUCE: a.SAUCE + b.SAUCE });

/** Token0 / token1 raw amounts of a twin → asset amounts (human). */
function assetsOfTokens(t: Twin, amount0: bigint, amount1: bigint): AssetAmounts {
  const out = emptyAssets();
  out[t.token0.asset] += Number(amount0) / 10 ** t.token0.decimals;
  out[t.token1.asset] += Number(amount1) / 10 ** t.token1.decimals;
  return out;
}

/** Read-only snapshot of the hot account across the four testnet twins (+ farms and staking). */
export async function portfolioRailSnapshot(rail: PortfolioRailApi): Promise<PortfolioRailSnapshot> {
  const a = TESTNET_SAUCER;
  const [acct, p9, p2, pr160, pr156, positions] = await Promise.all([rail.account(), rail.v2Pool('v2:9'), rail.v2Pool('v2:2'), rail.v1Pair('v1:160'), rail.v1Pair('v1:156'), rail.v2Positions()]);
  const views: Record<V2PoolKey, V2PoolView> = { 'v2:9': p9, 'v2:2': p2 };
  const pairs: Record<V1PoolKey, V1PairView> = { 'v1:160': pr160, 'v1:156': pr156 };
  const St = p9.P;
  const Rt = p2.P;
  const bal = (id: string): bigint => acct.tokens.get(id) ?? 0n;
  const hot: AssetAmounts = { USDC: fromRaw('USDC', bal(a.usdcId)), HBAR: fromRaw('HBAR', acct.hbarTinybar), SAUCE: fromRaw('SAUCE', bal(a.sauceId)) };

  const v2: PortfolioRailV2Position[] = [];
  const unknownV2: number[] = [];
  for (const p of positions) {
    if (!p.pool) {
      unknownV2.push(p.serial);
      continue;
    }
    const view = views[p.pool];
    let amts: { amount0: bigint; amount1: bigint };
    try {
      amts = await rail.simulateExit(p.pool, p.serial, p.liquidity); // free eth_call, fees included
    } catch {
      // principal at the twin price (float CLMM maths, L_human = L_raw / 1e7) + tokens owed
      const lScale = 10 ** ((view.twin.token0.decimals + view.twin.token1.decimals) / 2);
      const r = p.liquidity > 0n ? rangeAmounts(view.twin, view.P, p.tickLower, p.tickUpper, Number(p.liquidity) / lScale) : { base: 0, quote: 0 };
      const ord = toTokenOrder(view.twin, r.base, r.quote);
      amts = {
        amount0: BigInt(Math.floor(ord.amount0 * 10 ** view.twin.token0.decimals)) + p.tokensOwed0,
        amount1: BigInt(Math.floor(ord.amount1 * 10 ** view.twin.token1.decimals)) + p.tokensOwed1,
      };
    }
    v2.push({ pool: p.pool, serial: p.serial, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, amounts: assetsOfTokens(view.twin, amts.amount0, amts.amount1) });
  }

  const v1: PortfolioRailV1Position[] = [];
  for (const k of V1_KEYS) {
    const pair = pairs[k];
    const lpWallet = bal(pair.twin.lpToken);
    const lpStaked = pair.twin.farm ? await rail.farmStaked(k) : 0n;
    const lp = lpWallet + lpStaked;
    if (lp <= 0n) continue;
    const amounts = pair.totalSupply > 0n ? assetsOfTokens(pair.twin, (lp * pair.reserve0) / pair.totalSupply, (lp * pair.reserve1) / pair.totalSupply) : emptyAssets();
    v1.push({ pool: k, lpWallet, lpStaked, amounts });
  }

  let total = { ...hot };
  for (const p of v2) total = add(total, p.amounts);
  for (const p of v1) total = add(total, p.amounts);
  return {
    St,
    Rt,
    v2Pools: {
      'v2:9': { tick: p9.tick, spacing: p9.tickSpacing, P: p9.P, liquidity: p9.liquidity },
      'v2:2': { tick: p2.tick, spacing: p2.tickSpacing, P: p2.P, liquidity: p2.liquidity },
    },
    v1Pairs: { 'v1:160': { P: pr160.P }, 'v1:156': { P: pr156.P } },
    hot,
    associated: { SAUCE: acct.tokens.has(a.sauceId), lpNft: acct.tokens.has(a.v2LpNft), lp: { 'v1:160': acct.tokens.has(a.v1LpToken), 'v1:156': acct.tokens.has(a.v1SauceLpToken) } },
    v2,
    v1,
    unknownV2,
    staking: { stakedNodeId: acct.stakedNodeId, declineReward: acct.declineReward, pendingRewardHbar: acct.pendingRewardTinybar / 1e8 },
    navUsdc: railUsd(total, St, Rt),
    fetchedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

export type PortfolioStep =
  | { kind: 'associate'; tokenIds: string[] }
  | { kind: 'stake'; nodeId: number }
  | { kind: 'v2-exit'; pool: V2PoolKey; serial: number; liquidity: bigint; expected: AssetAmounts }
  | { kind: 'v2-burn'; pool: V2PoolKey; serial: number }
  | { kind: 'farm-withdraw'; pool: V1PoolKey; lp: bigint }
  | { kind: 'v1-remove'; pool: V1PoolKey; lp: bigint; expected: AssetAmounts }
  /** amountIn in human units of the input asset; minOut = fresh quote × (1 − slippage) at execution. */
  | { kind: 'swap'; venue: 'v2' | 'v1'; direction: SwapDir; amountIn: number; expectedOut: number }
  /** Intended (maximum) amounts by asset (human). */
  | { kind: 'v2-mint'; pool: V2PoolKey; tickLower: number; tickUpper: number; amounts: AssetAmounts }
  /** Non-HBAR side fixed; the HBAR side follows the pair reserves (paid with + slippage, excess refunded). */
  | { kind: 'v1-add'; pool: V1PoolKey; amounts: AssetAmounts }
  /** lp undefined = the whole wallet LP balance at execution (right after a v1-add). */
  | { kind: 'farm-deposit'; pool: V1PoolKey; lp?: bigint };

export interface PortfolioPlanOpts {
  slippageBps: number;
  gasReserveHbar: number;
  /** Swaps / deployments below this (rail USD) are skipped. Default 1. */
  dustUsdc?: number;
  /** Node to stake the hot account to when the pot stakes idle HBAR and the account is not staked (default: first registry node). */
  stakeNodeId?: number;
  /** Venue of SAUCE↔HBAR swaps (default 'v2': the pool-2 twin with a QuoterV2 minOut; 'v1': the V1 pair). */
  sauceSwapVenue?: 'v2' | 'v1';
  /** Swap fee used to gross up buys (default 0.003, every twin). */
  swapFeeRate?: number;
  /** MasterChef deposit fee in HBAR used in the estimate (default PORTFOLIO_GAS_HBAR.farmDepositFee; read on-chain at execution). */
  farmDepositFeeHbar?: number;
  /** Rail USD → gate USD multiplier for `notionalUsd` (default 1; the live hook recomputes at real-world prices). */
  notionalScale?: number;
}

export interface PortfolioPlan {
  shape: PortfolioShape;
  steps: PortfolioStep[];
  /** Gate notional: notionalRailUsdc × notionalScale (checkPortfolioPlan recomputes it at real-world prices). */
  notionalUsd: number;
  /** Gross rail value moved (exits + swap inputs + deployments), rail USD. */
  notionalRailUsdc: number;
  /** HBAR deployed (mint / add / swap inputs / farm fee) + estimated fees, as the policy gate expects. */
  needsHbar: number;
  /** HBAR the plan brings in before deploying (exits + sells). */
  hbarInflow: number;
  estFeesHbar: number;
  /** Contracts called or approved as a spender (policy allowlist input). */
  contractIds: string[];
  /** HTS tokens approved, associated or referenced (never the WHBAR contract). */
  tokenIds: string[];
  minOutsPositive: boolean;
  slippageBps: number;
  gasReserveHbar: number;
  /** Positions kept as they are (matching ticks / existing V1 LP). */
  kept: Array<{ pool: PoolKey; serial?: number }>;
  target: {
    workingUsd: number;
    pools: Partial<Record<PoolKey, { deployUsd: number; tickLower?: number; tickUpper?: number; staked?: boolean; kept?: boolean }>>;
    /** Target holdings after the plan (rail terms, human units, excluding the gas reserve). */
    assets: AssetAmounts;
    assetShares: AssetAmounts;
  };
  summary: string;
}

/** Estimated HBAR fees of one step (measured testnet costs; farm costs are assumptions until measured). */
export function portfolioStepFeeHbar(step: PortfolioStep, farmDepositFeeHbar: number = PORTFOLIO_GAS_HBAR.farmDepositFee): number {
  const g = RAIL_GAS_HBAR;
  switch (step.kind) {
    case 'associate':
      return PORTFOLIO_GAS_HBAR.associatePerToken * step.tokenIds.length;
    case 'stake':
      return PORTFOLIO_GAS_HBAR.stakeUpdate;
    case 'v2-exit':
      return g.v2Exit;
    case 'v2-burn':
      return g.v2Burn + g.approve;
    case 'farm-withdraw':
      return PORTFOLIO_GAS_HBAR.farmWithdraw;
    case 'v1-remove':
      return g.v1Remove + g.approve;
    case 'swap':
      return g.swap + (swapLeg(step.direction).hbarIn ? 0 : g.approve);
    case 'v2-mint': {
      const tokenSide = step.amounts.USDC + step.amounts.SAUCE > 0;
      return g.v2Mint + g.v2MintFee + (tokenSide ? g.approve : 0);
    }
    case 'v1-add':
      return g.v1Add + g.approve;
    case 'farm-deposit':
      return PORTFOLIO_GAS_HBAR.farmDepositGas + g.approve + farmDepositFeeHbar;
  }
}

/** Twin price of a pool in its mainnet P units (V2: pool price; V1: pair reserves). */
function twinPrice(snap: PortfolioRailSnapshot, k: PoolKey): number {
  return k === 'v2:9' || k === 'v2:2' ? snap.v2Pools[k].P : snap.v1Pairs[k].P;
}

/**
 * Pure plan that moves the rail toward `shape`:
 *   0. HOLD → no step;
 *   1. setup: associate SAUCE (+ the SAUCE V1 LP / LP NFT when needed), stake the hot account (stakeIdleHbar);
 *   2. exits: V2 positions whose ticks differ from the target ticks (exit + burn; a match is kept), V1 LP of pools that
 *      are not in the target (farm withdraw + remove; a V1 pool in the target is kept and only its farm stake adjusted);
 *   3. swaps via HBAR toward the asset targets (sells first, then buys; dust skipped);
 *   4. mints / adds (+ farm deposit where the testnet farm exists and the pot's V1 LP is staked).
 * Working capital W = rail NAV − (gas reserve + estimated fees) × St. Pool p gets valueShare_p × W at the twin's
 * band; idle tokens are sized so total asset shares match the pot's (clamped at 0, renormalized).
 */
export function planPortfolioMirror(snap: PortfolioRailSnapshot, shape: PortfolioShape, opts: PortfolioPlanOpts): PortfolioPlan {
  const { slippageBps, gasReserveHbar } = opts;
  const dust = opts.dustUsdc ?? 1;
  const feeRate = opts.swapFeeRate ?? 0.003;
  const farmFeeHbar = opts.farmDepositFeeHbar ?? PORTFOLIO_GAS_HBAR.farmDepositFee;
  const sauceVenue = opts.sauceSwapVenue ?? 'v2';
  const { St, Rt } = snap;
  if (!(St > 0) || !Number.isFinite(St)) throw new Error(`invalid St ${St}`);
  if (!(Rt > 0) || !Number.isFinite(Rt)) throw new Error(`invalid Rt ${Rt}`);
  const usd = (a: Asset): number => railAssetUsd(a, St, Rt);
  const a = TESTNET_SAUCER;

  const empty: PortfolioPlan = {
    shape,
    steps: [],
    notionalUsd: 0,
    notionalRailUsdc: 0,
    needsHbar: 0,
    hbarInflow: 0,
    estFeesHbar: 0,
    contractIds: [],
    tokenIds: [],
    minOutsPositive: true,
    slippageBps,
    gasReserveHbar,
    kept: [],
    target: { workingUsd: 0, pools: {}, assets: emptyAssets(), assetShares: emptyAssets() },
    summary: '',
  };
  if (shape.hold) return { ...empty, summary: 'HOLD: no rail action' };

  const setup: PortfolioStep[] = [];
  const exits: PortfolioStep[] = [];
  const swaps: PortfolioStep[] = [];
  const deploys: PortfolioStep[] = [];
  const targetPools = POOL_KEYS.filter((k) => (shape.pools[k]?.valueShare ?? 0) > 0);

  // 1. Setup -----------------------------------------------------------------------------------
  const needsSauce = shape.assetShares.SAUCE > 1e-9 || targetPools.some((k) => POOL_FAMILY[k] === 'SH');
  const assoc: string[] = [];
  if (needsSauce && !snap.associated.SAUCE) assoc.push(a.sauceId);
  if (targetPools.some((k) => k === 'v2:9' || k === 'v2:2') && !snap.associated.lpNft) assoc.push(a.v2LpNft);
  if (targetPools.includes('v1:160') && !snap.associated.lp['v1:160']) assoc.push(a.v1LpToken);
  if (targetPools.includes('v1:156') && !snap.associated.lp['v1:156']) assoc.push(a.v1SauceLpToken);
  if (assoc.length) setup.push({ kind: 'associate', tokenIds: assoc });
  if (shape.stakeIdleHbar && snap.staking.stakedNodeId === null) setup.push({ kind: 'stake', nodeId: opts.stakeNodeId ?? TESTNET_REGISTRY.stakingNodeIds[0]! });

  // Target ticks of the V2 pools in the shape (in the twin's token order, from the band in mainnet P units).
  const ticks: Partial<Record<V2PoolKey, { tickLower: number; tickUpper: number }>> = {};
  for (const k of V2_KEYS) {
    const sh = shape.pools[k];
    if (!sh || !(sh.valueShare > 0)) continue;
    if (sh.lowerRel === undefined || sh.upperRel === undefined) throw new Error(`shape pool ${k} needs lowerRel/upperRel`);
    ticks[k] = bandTicks(v2Twin(k), snap.v2Pools[k].P, sh.lowerRel, sh.upperRel, snap.v2Pools[k].spacing || v2Twin(k).tickSpacing);
  }

  // 2. Exits ------------------------------------------------------------------------------------
  let free = { ...snap.hot };
  let keptAssets = emptyAssets();
  let withdrawnUsd = 0;
  let hbarFreed = 0;
  const kept: PortfolioPlan['kept'] = [];
  const keptPool = new Map<PoolKey, AssetAmounts>();
  for (const p of snap.v2) {
    const t = ticks[p.pool];
    const matches = t !== undefined && !keptPool.has(p.pool) && p.tickLower === t.tickLower && p.tickUpper === t.tickUpper && p.liquidity > 0n;
    if (matches) {
      kept.push({ pool: p.pool, serial: p.serial });
      keptPool.set(p.pool, p.amounts);
      keptAssets = add(keptAssets, p.amounts);
      continue;
    }
    exits.push({ kind: 'v2-exit', pool: p.pool, serial: p.serial, liquidity: p.liquidity, expected: p.amounts });
    exits.push({ kind: 'v2-burn', pool: p.pool, serial: p.serial });
    free = add(free, p.amounts);
    hbarFreed += p.amounts.HBAR;
    withdrawnUsd += railUsd(p.amounts, St, Rt);
  }
  const farmDeposits: PortfolioStep[] = [];
  for (const p of snap.v1) {
    const sh = shape.pools[p.pool];
    const farm = v1Twin(p.pool).farm !== null;
    if (sh && sh.valueShare > 0) {
      kept.push({ pool: p.pool });
      keptPool.set(p.pool, p.amounts);
      keptAssets = add(keptAssets, p.amounts);
      if (sh.staked && farm && p.lpWallet > 0n) farmDeposits.push({ kind: 'farm-deposit', pool: p.pool, lp: p.lpWallet });
      if (!sh.staked && p.lpStaked > 0n) exits.push({ kind: 'farm-withdraw', pool: p.pool, lp: p.lpStaked });
      continue;
    }
    if (p.lpStaked > 0n) exits.push({ kind: 'farm-withdraw', pool: p.pool, lp: p.lpStaked });
    exits.push({ kind: 'v1-remove', pool: p.pool, lp: p.lpWallet + p.lpStaked, expected: p.amounts });
    free = add(free, p.amounts);
    hbarFreed += p.amounts.HBAR;
    withdrawnUsd += railUsd(p.amounts, St, Rt);
  }

  // Reserve: gas reserve + fees of setup, exits, farm adjustments, up to three swaps and the deployments.
  const newPools = targetPools.filter((k) => !keptPool.has(k));
  const deployGuess = newPools.reduce((s, k) => {
    if (k === 'v2:9' || k === 'v2:2') return s + portfolioStepFeeHbar({ kind: 'v2-mint', pool: k, tickLower: 0, tickUpper: 1, amounts: { USDC: 1, HBAR: 1, SAUCE: 1 } }, farmFeeHbar);
    const dep = shape.pools[k]?.staked && v1Twin(k).farm ? portfolioStepFeeHbar({ kind: 'farm-deposit', pool: k }, farmFeeHbar) : 0;
    return s + portfolioStepFeeHbar({ kind: 'v1-add', pool: k, amounts: emptyAssets() }) + dep;
  }, 0);
  const fixedFees = [...setup, ...exits, ...farmDeposits].reduce((s, st) => s + portfolioStepFeeHbar(st, farmFeeHbar), 0);
  const swapGuess = 3 * (RAIL_GAS_HBAR.swap + RAIL_GAS_HBAR.approve);
  const reserveHbar = gasReserveHbar + fixedFees + deployGuess + swapGuess;

  const total = add(free, keptAssets);
  const workingUsd = Math.max(0, railUsd(total, St, Rt) - reserveHbar * St);
  const spendable: AssetAmounts = { USDC: Math.max(0, free.USDC), HBAR: free.HBAR - reserveHbar, SAUCE: Math.max(0, free.SAUCE) };

  // 3. Targets ----------------------------------------------------------------------------------
  const poolTargets: PortfolioPlan['target']['pools'] = {};
  const newPoolAssets = new Map<PoolKey, AssetAmounts>();
  let poolUsd = emptyAssets(); // USD by asset held in all target pools (new + kept)
  for (const k of targetPools) {
    const keptA = keptPool.get(k);
    if (keptA) {
      const t: { deployUsd: number; tickLower?: number; tickUpper?: number; staked?: boolean; kept?: boolean } = { deployUsd: railUsd(keptA, St, Rt), kept: true };
      const tk = k === 'v2:9' || k === 'v2:2' ? ticks[k] : undefined;
      if (tk) Object.assign(t, tk);
      if (shape.pools[k]?.staked !== undefined) t.staked = shape.pools[k]!.staked!;
      poolTargets[k] = t;
      for (const x of ASSETS) poolUsd[x] += keptA[x] * usd(x);
      continue;
    }
    let deployUsd = clamp01(shape.pools[k]!.valueShare) * workingUsd;
    if (deployUsd < dust) continue;
    const twin = k === 'v2:9' || k === 'v2:2' ? v2Twin(k) : v1Twin(k);
    const baseA = twin.base.asset;
    const quoteA = twin.quote.asset;
    const amts = emptyAssets();
    if (k === 'v2:9' || k === 'v2:2') {
      const tk = ticks[k]!;
      const b = baseShareOfRange(twin, snap.v2Pools[k].P, tk.tickLower, tk.tickUpper);
      amts[baseA] = (deployUsd * b) / usd(baseA);
      amts[quoteA] = (deployUsd * (1 - b)) / usd(quoteA);
      poolTargets[k] = { deployUsd, ...tk };
    } else {
      // V1 deposits follow the PAIR ratio (quote = base · P1), valued at the rail prices.
      const P1 = snap.v1Pairs[k].P;
      const base = deployUsd / (usd(baseA) + P1 * usd(quoteA));
      amts[baseA] = base;
      amts[quoteA] = base * P1;
      deployUsd = railUsd(amts, St, Rt);
      poolTargets[k] = { deployUsd, staked: shape.pools[k]!.staked === true && v1Twin(k).farm !== null };
    }
    newPoolAssets.set(k, amts);
    for (const x of ASSETS) poolUsd[x] += amts[x] * usd(x);
  }
  const deployedUsd = Object.values(poolTargets).reduce((s, t) => s + (t?.deployUsd ?? 0), 0);
  const idleAvail = Math.max(0, workingUsd - deployedUsd);
  const idleUsd = emptyAssets();
  for (const x of ASSETS) idleUsd[x] = Math.max(0, shape.assetShares[x] * workingUsd - poolUsd[x]);
  const idleSum = ASSETS.reduce((s, x) => s + idleUsd[x], 0);
  if (idleSum > 0) for (const x of ASSETS) idleUsd[x] *= idleAvail / idleSum;
  else idleUsd.HBAR = idleAvail;
  const targetFree = emptyAssets(); // tokens outside kept positions (human), excluding the reserve
  for (const x of ASSETS) targetFree[x] = idleUsd[x] / usd(x);
  for (const amts of newPoolAssets.values()) for (const x of ASSETS) targetFree[x] += amts[x];
  const delta: AssetAmounts = { USDC: targetFree.USDC - spendable.USDC, HBAR: targetFree.HBAR - spendable.HBAR, SAUCE: targetFree.SAUCE - spendable.SAUCE };

  // 4. Swaps (via HBAR; sells first) ------------------------------------------------------------
  let swapUsd = 0;
  let hbarAfterSells = spendable.HBAR;
  let sellsHbarOut = 0;
  const sell = (x: 'USDC' | 'SAUCE', direction: SwapDir, venue: 'v2' | 'v1'): void => {
    if (!(delta[x] < 0)) return;
    const amountIn = Math.min(spendable[x], -delta[x]);
    if (amountIn * usd(x) < dust) return;
    const out = (amountIn * usd(x) * (1 - feeRate)) / St;
    swaps.push({ kind: 'swap', venue, direction, amountIn, expectedOut: out });
    swapUsd += amountIn * usd(x);
    hbarAfterSells += out;
    sellsHbarOut += out;
  };
  sell('USDC', 'usdc->hbar', 'v2');
  sell('SAUCE', 'sauce->hbar', sauceVenue);
  let hbarBudget = hbarAfterSells;
  const buy = (x: 'USDC' | 'SAUCE', direction: SwapDir, venue: 'v2' | 'v1'): void => {
    if (!(delta[x] > 0) || delta[x] * usd(x) < dust) return;
    const amountIn = Math.min(Math.max(0, hbarBudget), (delta[x] * usd(x)) / St / (1 - feeRate));
    if (amountIn * St < dust) return;
    swaps.push({ kind: 'swap', venue, direction, amountIn, expectedOut: (amountIn * St * (1 - feeRate)) / usd(x) });
    swapUsd += amountIn * St;
    hbarBudget -= amountIn;
  };
  buy('USDC', 'hbar->usdc', 'v2');
  buy('SAUCE', 'hbar->sauce', sauceVenue);

  // 5. Deployments ------------------------------------------------------------------------------
  for (const k of targetPools) {
    const amts = newPoolAssets.get(k);
    if (!amts) continue;
    if (k === 'v2:9' || k === 'v2:2') deploys.push({ kind: 'v2-mint', pool: k, tickLower: ticks[k]!.tickLower, tickUpper: ticks[k]!.tickUpper, amounts: amts });
    else {
      deploys.push({ kind: 'v1-add', pool: k, amounts: amts });
      if (poolTargets[k]?.staked) deploys.push({ kind: 'farm-deposit', pool: k });
    }
  }
  deploys.push(...farmDeposits);

  const steps = [...setup, ...exits, ...swaps, ...deploys];

  // Ids, fees, notional, min-outs.
  const contractIds = new Set<string>();
  const tokenIds = new Set<string>();
  let deployedHbar = 0;
  let minOutsPositive = slippageBps >= 0 && slippageBps < 10_000;
  const tokenOf = (x: Asset): string | undefined => (x === 'USDC' ? a.usdcId : x === 'SAUCE' ? a.sauceId : undefined);
  for (const st of steps) {
    switch (st.kind) {
      case 'associate':
        for (const t of st.tokenIds) tokenIds.add(t);
        break;
      case 'stake':
        break;
      case 'v2-exit':
        contractIds.add(a.npmId);
        if (st.liquidity > 0n && !(railUsd(st.expected, St, Rt) > 0)) minOutsPositive = false;
        break;
      case 'v2-burn':
        contractIds.add(a.npmId);
        tokenIds.add(a.v2LpNft);
        break;
      case 'farm-withdraw':
        contractIds.add(a.masterChefId);
        if (!(st.lp > 0n)) minOutsPositive = false;
        break;
      case 'v1-remove': {
        contractIds.add(a.routerV1Id);
        const twin = v1Twin(st.pool);
        tokenIds.add(twin.lpToken);
        if (!(st.lp > 0n) || !(st.expected[twin.base.asset] > 0 && st.expected[twin.quote.asset] > 0)) minOutsPositive = false;
        break;
      }
      case 'swap': {
        const leg = swapLeg(st.direction);
        contractIds.add(st.venue === 'v2' ? a.routerV2Id : a.routerV1Id);
        if (st.venue === 'v2') contractIds.add(a.quoterId);
        tokenIds.add(leg.tokenId);
        tokenIds.add(a.whbarTokenId); // path token only; never approved
        if (!(st.amountIn > 0) || !(st.expectedOut > 0)) minOutsPositive = false;
        if (leg.hbarIn) deployedHbar += st.amountIn;
        break;
      }
      case 'v2-mint':
        contractIds.add(a.npmId);
        for (const x of ['USDC', 'SAUCE'] as const) if (st.amounts[x] > 0) tokenIds.add(tokenOf(x)!);
        tokenIds.add(a.whbarTokenId);
        deployedHbar += st.amounts.HBAR;
        break;
      case 'v1-add': {
        contractIds.add(a.routerV1Id);
        const twin = v1Twin(st.pool);
        const tok = twin.base.asset === 'HBAR' ? twin.quote.asset : twin.base.asset;
        tokenIds.add(tokenOf(tok)!);
        deployedHbar += st.amounts.HBAR * (1 + slippageBps / 10_000);
        break;
      }
      case 'farm-deposit':
        contractIds.add(a.masterChefId);
        tokenIds.add(v1Twin(st.pool).lpToken);
        deployedHbar += farmFeeHbar;
        break;
    }
  }
  for (const id of [...contractIds, ...tokenIds]) {
    if (id === TESTNET.whbarContractForbidden) throw new Error(`planPortfolioMirror: forbidden WHBAR contract ${id} in plan`);
  }
  const estFeesHbar = steps.reduce((s, st) => s + portfolioStepFeeHbar(st, farmFeeHbar) - (st.kind === 'farm-deposit' ? farmFeeHbar : 0), 0);
  const deployUsdNew = [...newPoolAssets.values()].reduce((s, x) => s + railUsd(x, St, Rt), 0);
  const notionalRailUsdc = withdrawnUsd + swapUsd + deployUsdNew;

  const targetAssets = add(targetFree, keptAssets);
  const tv = railUsd(targetAssets, St, Rt);
  const targetShares = emptyAssets();
  for (const x of ASSETS) targetShares[x] = tv > 0 ? (targetAssets[x] * usd(x)) / tv : 0;

  const parts = steps.map((st) => describeStep(st));
  const poolsTxt = Object.entries(poolTargets)
    .map(([k, t]) => `${k} $${fmt(t!.deployUsd, 2)}${t!.tickLower !== undefined ? ` [${t!.tickLower},${t!.tickUpper}]` : ''}${t!.staked ? ' staked' : ''}${t!.kept ? ' (kept)' : ''}`)
    .join(', ');
  const head = `EARN @St=${fmt(St, 6)} Rt=${fmt(Rt, 6)}: working $${fmt(workingUsd, 2)} (rail), pools {${poolsTxt}}, assets USDC ${fmt(targetShares.USDC * 100, 1)}% / HBAR ${fmt(targetShares.HBAR * 100, 1)}% / SAUCE ${fmt(targetShares.SAUCE * 100, 1)}%`;
  const summary = `${head}; ${parts.length ? parts.join(' → ') : 'no steps'}`;

  return {
    shape,
    steps,
    notionalUsd: notionalRailUsdc * (opts.notionalScale ?? 1),
    notionalRailUsdc,
    needsHbar: deployedHbar + estFeesHbar,
    hbarInflow: hbarFreed + sellsHbarOut,
    estFeesHbar,
    contractIds: [...contractIds],
    tokenIds: [...tokenIds],
    minOutsPositive,
    slippageBps,
    gasReserveHbar,
    kept,
    target: { workingUsd, pools: poolTargets, assets: targetAssets, assetShares: targetShares },
    summary,
  };
}

function describeAmounts(x: AssetAmounts): string {
  return ASSETS.filter((a) => x[a] > 0)
    .map((a) => `${fmt(x[a], 2)} ${a}`)
    .join(' + ');
}

export function describeStep(st: PortfolioStep): string {
  switch (st.kind) {
    case 'associate':
      return `associate ${st.tokenIds.join(', ')}`;
    case 'stake':
      return `stake hot account → node ${st.nodeId}`;
    case 'v2-exit':
      return `exit ${st.pool} #${st.serial} (~${describeAmounts(st.expected) || '0'})`;
    case 'v2-burn':
      return `burn #${st.serial}`;
    case 'farm-withdraw':
      return `farm withdraw ${st.pool} LP ${st.lp}`;
    case 'v1-remove':
      return `remove ${st.pool} LP ${st.lp} (~${describeAmounts(st.expected) || '0'})`;
    case 'swap': {
      const [i, o] = st.direction.split('->') as [string, string];
      return `swap ${fmt(st.amountIn, 2)} ${i.toUpperCase()}→${o.toUpperCase()} (${st.venue}, ~${fmt(st.expectedOut, 2)})`;
    }
    case 'v2-mint':
      return `mint ${st.pool} [${st.tickLower},${st.tickUpper}] ≤${describeAmounts(st.amounts)}`;
    case 'v1-add':
      return `add ${st.pool} ${describeAmounts(st.amounts)}`;
    case 'farm-deposit':
      return `farm deposit ${st.pool} LP ${st.lp ?? 'all'}`;
  }
}

/**
 * Real-world USD notional of a plan: token movements with HBAR at `hbarUsd` (Chainlink), SAUCE at `sauceUsd`
 * (mainnet R·S) and USDC at $1 — exits / removes, swap inputs and deployments. Setup steps and farm moves of an
 * LP already counted move no new value (0).
 */
export function portfolioNotionalUsd(plan: Pick<PortfolioPlan, 'steps'>, prices: { hbarUsd: number; sauceUsd: number }): number {
  const { hbarUsd, sauceUsd } = prices;
  if (!(hbarUsd > 0) || !Number.isFinite(hbarUsd)) throw new Error(`portfolioNotionalUsd: invalid HBAR/USD price ${hbarUsd}`);
  if (!(sauceUsd > 0) || !Number.isFinite(sauceUsd)) throw new Error(`portfolioNotionalUsd: invalid SAUCE/USD price ${sauceUsd}`);
  const px: AssetAmounts = { USDC: 1, HBAR: hbarUsd, SAUCE: sauceUsd };
  const val = (x: AssetAmounts): number => ASSETS.reduce((s, a) => s + x[a] * px[a], 0);
  let usd = 0;
  for (const st of plan.steps) {
    switch (st.kind) {
      case 'v2-exit':
      case 'v1-remove':
        usd += val(st.expected);
        break;
      case 'swap': {
        const [i] = st.direction.split('->');
        usd += st.amountIn * (i === 'hbar' ? hbarUsd : i === 'usdc' ? 1 : sauceUsd);
        break;
      }
      case 'v2-mint':
      case 'v1-add':
        usd += val(st.amounts);
        break;
      default:
        break;
    }
  }
  return usd;
}

/**
 * Policy gate for a portfolio plan at REAL-WORLD prices (like the base live execute hook): notional recomputed with
 * HBAR at Chainlink, SAUCE at mainnet R·S, USDC at $1; contract allowlist and never 0.0.15057; minimum outputs;
 * slippage; top-up need (HBAR the plan brings in before deploying counts toward the hot balance).
 */
export function checkPortfolioPlan(
  plan: PortfolioPlan,
  policy: PolicyConfig,
  turnoverTodayUsd: number,
  hotHbar: number,
  prices: { hbarUsd: number; sauceUsd: number },
): ActionCheckResult & { notionalUsd: number } {
  const notionalUsd = portfolioNotionalUsd(plan, prices);
  const r = actionChecks(
    { notionalUsd, turnoverTodayUsd, contractIds: plan.contractIds, minOutsPositive: plan.minOutsPositive, slippageBps: plan.slippageBps, needsHbar: plan.needsHbar, hotHbar: hotHbar + plan.hbarInflow },
    policy,
  );
  return { ...r, notionalUsd };
}

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

export interface PortfolioExecOpts {
  /** Evidence step name for a tx (default `mirror_<kind>`, e.g. mirror_v2_mint, mirror_associate). */
  stepName?: (txKind: string) => string;
  evidenceExtra?: Record<string, unknown>;
  evidenceFile?: string;
  log?: (line: string) => void;
  /** 'agentkit': every transaction is a liquidityos-saucerswap Agent Kit tool call (policy + recorder hooks → Executor.run); 'direct': Executor.run. */
  via?: 'direct' | 'agentkit';
  /** Route for via 'agentkit' (default: an AgentKitRoute over the rail's executor with `policy`). */
  agentKit?: RailRoute;
  policy?: PolicyConfig;
}

export interface PortfolioExecution extends Omit<MirrorExecution, 'after'> {
  after: PortfolioRailSnapshot | null;
}

class StepFailed extends Error {}

/**
 * Execute a portfolio plan sequentially; stop at the first failure. Balances, pool state and quotes are re-read right
 * before each swap / mint / add, and min-outs and amounts come from that fresh state. Evidence rows are prefixed
 * 'mirror_' like the base rail.
 */
export async function executePortfolioMirror(railIn: PortfolioRailApi, plan: PortfolioPlan, decisionId: string, opts: PortfolioExecOpts = {}): Promise<PortfolioExecution> {
  let rail = railIn;
  if (opts.via === 'direct') rail = railIn.via(undefined);
  else if (opts.via === 'agentkit') {
    let route = opts.agentKit;
    if (!route) {
      if (!(railIn instanceof PortfolioRail)) throw new Error('executePortfolioMirror: via agentkit needs opts.agentKit for a non-PortfolioRail rail');
      const { AgentKitRoute } = await import('../adapters/agentkit/route.ts');
      route = new AgentKitRoute({ exec: railIn.base.exec, hotId: railIn.hotId, hotEvm: railIn.hotEvm, policy: opts.policy ?? DEFAULT_POLICY });
    }
    rail = railIn.via(route);
  }
  const a = TESTNET_SAUCER;
  const via = rail.routeName;
  const name = opts.stepName ?? ((k: string) => `mirror_${k}`);
  const log = opts.log ?? (() => {});
  const outcomes: StepOutcome[] = [];
  const txIds: string[] = [];
  const slip = Math.max(0, Math.min(9_999, Math.round(plan.slippageBps)));
  const slipB = BigInt(slip);
  let failed = false;

  const record = (kind: string, o: TxOutcome, extra: Record<string, unknown> = {}): void => {
    const step = name(kind);
    appendEvidence(step, o, { decisionId, txKind: kind, ...extra, ...(via !== 'direct' ? { via } : {}), ...(opts.evidenceExtra ?? {}) }, opts.evidenceFile);
    const so: StepOutcome = { step, txId: o.txId, hashscan: o.hashscan, status: o.status };
    if (o.gasUsed !== undefined) so.gasUsed = o.gasUsed;
    if (o.feeTinybar !== undefined) so.feeHbar = o.feeTinybar / 1e8;
    if (o.status !== 'SUCCESS' && o.errorMessage) so.error = o.errorMessage;
    outcomes.push(so);
    txIds.push(o.txId);
    log(`  ${o.status.padEnd(10)} ${step.padEnd(28)} gas=${o.gasUsed ?? '-'} fee=${o.feeTinybar ? (o.feeTinybar / 1e8).toFixed(4) : '-'} HBAR  ${o.hashscan}`);
    if (o.status !== 'SUCCESS') throw new StepFailed(`${step} failed: ${o.status} ${o.errorMessage ?? ''}`);
  };
  const farmFeeHbar = PORTFOLIO_GAS_HBAR.farmDepositFee;
  /** HBAR fees still ahead from step index i (kept out of amounts so the reserve survives). */
  const feesFrom = (i: number): number => plan.steps.slice(i).reduce((s, st) => s + portfolioStepFeeHbar(st, farmFeeHbar), 0);
  const hbarAvail = async (i: number): Promise<number> => fromRaw('HBAR', (await rail.account()).hbarTinybar) - (plan.gasReserveHbar + feesFrom(i));
  const tokenBal = async (id: string): Promise<bigint> => (await rail.account()).tokens.get(id) ?? 0n;

  for (let i = 0; i < plan.steps.length && !failed; i++) {
    const st = plan.steps[i]!;
    try {
      switch (st.kind) {
        case 'associate': {
          const acct = await rail.account();
          const missing = st.tokenIds.filter((t) => !acct.tokens.has(t));
          if (!missing.length) {
            log(`  skip       associate: already associated (${st.tokenIds.join(', ')})`);
            break;
          }
          record('associate', await rail.associate(missing, decisionId), { tokenIds: missing });
          break;
        }
        case 'stake': {
          const acct = await rail.account();
          if (acct.stakedNodeId !== null) {
            log(`  skip       stake: already staked to node ${acct.stakedNodeId}`);
            break;
          }
          record('stake', await rail.stake(st.nodeId, decisionId), { nodeId: st.nodeId });
          break;
        }
        case 'v2-exit': {
          const x = await rail.v2Exit(st.pool, st.serial, st.liquidity, decisionId, slip);
          record('v2_exit', x.outcome, { pool: st.pool, serial: st.serial, liquidity: st.liquidity, expected: x.expected });
          break;
        }
        case 'v2-burn':
          record('v2_burn', await rail.v2Burn(st.serial, decisionId), { pool: st.pool, serial: st.serial });
          break;
        case 'farm-withdraw': {
          const staked = await rail.farmStaked(st.pool);
          const lp = staked < st.lp ? staked : st.lp;
          if (lp <= 0n) throw new StepFailed(`farm-withdraw ${st.pool}: nothing staked`);
          record('farm_withdraw', await rail.farmWithdraw(st.pool, lp, decisionId), { pool: st.pool, lp });
          break;
        }
        case 'v1-remove': {
          const bal = await tokenBal(v1Twin(st.pool).lpToken);
          const lp = bal < st.lp ? bal : st.lp;
          if (lp <= 0n) throw new StepFailed(`v1-remove ${st.pool}: no LP balance`);
          record('v1_remove', await rail.v1Remove(st.pool, lp, slip, decisionId), { pool: st.pool, lp });
          break;
        }
        case 'swap': {
          const leg = swapLeg(st.direction);
          const inAsset: Asset = leg.hbarIn ? 'HBAR' : leg.symbol === 'usdc' ? 'USDC' : 'SAUCE';
          let amountIn: bigint;
          if (leg.hbarIn) {
            const avail = await hbarAvail(i);
            amountIn = toRaw('HBAR', Math.min(st.amountIn, avail));
            if (amountIn <= 0n) throw new StepFailed(`swap: no spendable HBAR above the reserve`);
          } else {
            const bal = await tokenBal(leg.tokenId);
            const want = toRaw(inAsset, st.amountIn);
            amountIn = want < bal ? want : bal;
            if (amountIn <= 0n) throw new StepFailed(`swap: no ${inAsset} to swap`);
          }
          const quote = await rail.quote(st.venue, st.direction, amountIn); // fresh quote right before the swap
          const minOut = (quote * (10_000n - slipB)) / 10_000n;
          if (minOut <= 0n) throw new StepFailed('swap: quoted minOut is 0');
          const o = await rail.swap(st.venue, st.direction, amountIn, minOut, decisionId, slip);
          record(`${st.venue}_swap_${st.direction.replace('->', '_')}`, o, { amountIn, quoted: quote, minOut });
          break;
        }
        case 'v2-mint': {
          const view = await rail.v2Pool(st.pool); // fresh pool state
          const acct = await rail.account();
          const twin = view.twin;
          const availHbar = Math.max(0, fromRaw('HBAR', acct.hbarTinybar) - (plan.gasReserveHbar + feesFrom(i)));
          const cap = (x: Asset): number => (x === 'HBAR' ? availHbar : fromRaw(x, acct.tokens.get(x === 'USDC' ? a.usdcId : a.sauceId) ?? 0n));
          // Allow +0.5% over the plan so the ratio-limited mint deploys ≈ the intended value.
          const want = (x: Asset): number => Math.min(st.amounts[x] * 1.005, cap(x));
          const a0 = toRaw(twin.token0.asset, want(twin.token0.asset));
          const a1 = toRaw(twin.token1.asset, want(twin.token1.asset));
          const q = rail.quoteMint(view, st.tickLower, st.tickUpper, a0, a1, slip);
          if (q.liquidity === '0' || (q.amount0Desired === 0n && q.amount1Desired === 0n)) throw new StepFailed(`v2-mint ${st.pool}: zero liquidity at tick ${view.tick} for [${st.tickLower},${st.tickUpper}]`);
          const m = await rail.v2Mint(st.pool, q, decisionId, { slippageBps: slip });
          record('v2_mint', m.outcome, { pool: st.pool, tick: view.tick, tickLower: q.tickLower, tickUpper: q.tickUpper, serial: m.serial, liquidity: m.liquidity, amount0: m.amount0, amount1: m.amount1 });
          break;
        }
        case 'v1-add': {
          const pair = await rail.v1Pair(st.pool);
          const twin = pair.twin;
          const tokAsset: Asset = twin.base.asset === 'HBAR' ? twin.quote.asset : twin.base.asset;
          const tokId = tokAsset === 'USDC' ? a.usdcId : a.sauceId;
          const availHbar = Math.max(0, await hbarAvail(i));
          const pay = 1 + slip / 10_000;
          // HBAR per token unit at the pair reserves (human): tokens are the base (SAUCE: P1 = HBAR per SAUCE) or the quote (USDC: 1/P1).
          const hbarPerToken = twin.base.asset === tokAsset ? pair.P : 1 / pair.P;
          const tokens = Math.min(st.amounts[tokAsset], fromRaw(tokAsset, await tokenBal(tokId)), availHbar / pay / hbarPerToken);
          const amt = toRaw(tokAsset, tokens);
          if (amt <= 0n) throw new StepFailed(`v1-add ${st.pool}: nothing to add`);
          record('v1_add', await rail.v1Add(st.pool, amt, slip, decisionId), { pool: st.pool, amountToken: amt, P1: pair.P });
          break;
        }
        case 'farm-deposit': {
          const bal = await tokenBal(v1Twin(st.pool).lpToken);
          const lp = st.lp !== undefined && st.lp < bal ? st.lp : bal;
          if (lp <= 0n) throw new StepFailed(`farm-deposit ${st.pool}: no LP in the wallet`);
          record('farm_deposit', await rail.farmDeposit(st.pool, lp, decisionId), { pool: st.pool, lp });
          break;
        }
      }
    } catch (err) {
      failed = true;
      if (!(err instanceof StepFailed)) {
        const unknownTx = (err as { transactionId?: unknown } | null)?.transactionId;
        outcomes.push({ step: name(st.kind.replace('-', '_')), txId: typeof unknownTx === 'string' ? unknownTx : '', hashscan: '', status: 'ERROR', error: err instanceof Error ? err.message : String(err) });
      } else if (!outcomes.length || outcomes[outcomes.length - 1]!.status === 'SUCCESS') {
        outcomes.push({ step: name(st.kind.replace('-', '_')), txId: '', hashscan: '', status: 'ERROR', error: err.message });
      }
      log(`  ERROR      ${st.kind}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let after: PortfolioRailSnapshot | null = null;
  try {
    after = await portfolioRailSnapshot(rail);
  } catch {
    after = null;
  }
  const anySuccess = outcomes.some((o) => o.status === 'SUCCESS');
  return { status: !failed ? 'executed' : anySuccess ? 'partial' : 'failed', via, txIds, outcomes, after };
}

/** Pool-2 twin helper for reports: the R band [Pa, Pb] a tick range covers. */
export function rBandOfTicks(tickLower: number, tickUpper: number): { Ra: number; Rb: number } {
  const { Pa, Pb } = bandOfTicks(v2Twin('v2:2'), tickLower, tickUpper);
  return { Ra: Pa, Rb: Pb };
}
