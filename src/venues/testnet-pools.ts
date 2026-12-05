/**
 * Typed registry of the TESTNET TWINS of the earning-mode pools (config/pools.testnet.json) and the
 * orientation / tick maths the testnet rail needs for them (research/12 §9).
 *
 * Orientation. Each twin carries the MAINNET price orientation of its pool family:
 *   HU twins ('v2:9' → V2 0.0.9283328, 'v1:160' → V1 0.0.2661044): P = S = USDC per HBAR (base HBAR, quote USDC)
 *   SH twins ('v2:2' → V2 0.0.2661057, 'v1:156' → V1 0.0.2656382): P = R = HBAR per SAUCE (base SAUCE, quote HBAR)
 * The on-chain token order may differ from mainnet: the pool-2 twin has token0 = WHBAR (mainnet: token0 = SAUCE),
 * so its tick rises when R falls. Every helper here takes P in the mainnet units and handles the token order:
 *   p_raw = token1_raw / token0_raw;  quote = token0 → p_raw = (1/P)·10^(dec1−dec0);  quote = token1 → p_raw = P·10^(dec1−dec0).
 *
 * Pure (no I/O). The JSON is parsed and cross-checked once at import.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Asset, PoolKey, V1PoolKey, V2PoolKey } from '../earn/contract.ts';
import { amountsV2 } from '../engine/clmm.ts';

const HederaId = z.string().regex(/^0\.0\.\d+$/);
const Evm = z.string().regex(/^0x[0-9a-f]{40}$/);

const TokenSchema = z.object({ id: HederaId, evm: Evm, symbol: z.string(), asset: z.enum(['USDC', 'HBAR', 'SAUCE']), decimals: z.number().int().min(0).max(18) });
const FarmSchema = z.object({ pid: z.number().int().nonnegative(), allocPoint: z.number().int().nonnegative() }).nullable();
const TwinSchema = z.object({
  mainnet: z.enum(['v2:9', 'v1:160', 'v2:2', 'v1:156']),
  kind: z.enum(['V1', 'V2']),
  restId: z.number().int().nonnegative(),
  contractId: HederaId,
  evm: Evm,
  label: z.string(),
  token0: z.string(),
  token1: z.string(),
  quote: z.enum(['token0', 'token1']),
  feeTier: z.number().int().positive().optional(),
  feeRate: z.number().positive().max(0.05),
  tickSpacing: z.number().int().positive().optional(),
  feeProtocol: z.number().int().min(0).max(255).optional(),
  lpShare: z.number().positive().max(1),
  lpToken: HederaId.optional(),
  flippedVsMainnet: z.boolean(),
  farm: FarmSchema,
});
const RegistrySchema = z.object({
  network: z.literal('testnet'),
  verifiedAt: z.string(),
  tokens: z.record(z.string(), TokenSchema),
  whbarContractForbidden: HederaId,
  contracts: z.object({ v2Factory: HederaId, positionManager: HederaId, lpNft: HederaId, swapRouter: HederaId, quoterV2: HederaId, v1Router: HederaId, v1Factory: HederaId }),
  masterChef: z.object({ id: HederaId, evm: Evm, depositFeeTinycent: z.number().int().nonnegative(), rentPayer: HederaId, saucePerSecondRaw: z.number().nonnegative(), hbarPerSecondRaw: z.number().nonnegative() }),
  stakingNodeIds: z.array(z.number().int().nonnegative()).min(1),
  twins: z.array(TwinSchema).length(4),
});

export type TwinToken = z.infer<typeof TokenSchema>;

interface TwinBase {
  /** The mainnet pool this twin mirrors. */
  key: PoolKey;
  restId: number;
  contractId: string;
  evm: string;
  label: string;
  token0: TwinToken;
  token1: TwinToken;
  /** Index of the quote token of the MAINNET orientation (P = quote per base). */
  quoteIndex: 0 | 1;
  base: TwinToken;
  quote: TwinToken;
  feeRate: number;
  lpShare: number;
  flippedVsMainnet: boolean;
}
export interface V2Twin extends TwinBase {
  kind: 'V2';
  key: V2PoolKey;
  feeTier: number;
  tickSpacing: number;
  feeProtocol: number;
}
export interface V1Twin extends TwinBase {
  kind: 'V1';
  key: V1PoolKey;
  lpToken: string;
  /** Testnet MasterChef farm of the pair (null = no farm: the rail never stakes this pair). */
  farm: { pid: number; allocPoint: number } | null;
}
export type Twin = V2Twin | V1Twin;

export interface TestnetRegistry {
  verifiedAt: string;
  tokens: Readonly<Record<string, TwinToken>>;
  whbarContractForbidden: string;
  contracts: z.infer<typeof RegistrySchema>['contracts'];
  masterChef: z.infer<typeof RegistrySchema>['masterChef'];
  stakingNodeIds: readonly number[];
  twins: readonly Twin[];
}

/** SaucerSwap V2 factory fee → tick spacing (verified on-chain, research/08 §6). */
const V2_SPACING: Record<number, number> = { 500: 10, 1500: 30, 3000: 60, 10000: 200 };

/** Long-zero EVM address of "0.0.N". */
export function longZeroOf(id: string): string {
  return `0x${BigInt(id.split('.')[2] ?? '0').toString(16).padStart(40, '0')}`;
}

/** Parse + cross-check a testnet registry document (exported for tests). Throws on any inconsistency. */
export function parseTestnetRegistry(json: unknown): TestnetRegistry {
  const r = RegistrySchema.parse(json);
  for (const [sym, t] of Object.entries(r.tokens)) {
    if (t.symbol !== sym) throw new Error(`testnet registry: token key ${sym} != symbol ${t.symbol}`);
    if (longZeroOf(t.id) !== t.evm) throw new Error(`testnet registry: token ${sym} evm is not the long-zero address of ${t.id}`);
    if (t.id === r.whbarContractForbidden) throw new Error('testnet registry: the WHBAR contract is not a token');
  }
  if (longZeroOf(r.masterChef.id) !== r.masterChef.evm) throw new Error('testnet registry: masterChef evm mismatch');
  for (const id of [...Object.values(r.contracts), r.masterChef.id]) {
    if (id === r.whbarContractForbidden) throw new Error(`testnet registry: forbidden WHBAR contract ${id} listed as a contract`);
  }
  const seen = new Set<string>();
  const assets = new Set(Object.values(r.tokens).map((t) => t.asset));
  if (assets.size !== Object.keys(r.tokens).length) throw new Error('testnet registry: one token per asset');
  const twins = r.twins.map((p): Twin => {
    if (seen.has(p.mainnet)) throw new Error(`testnet registry: duplicate twin ${p.mainnet}`);
    seen.add(p.mainnet);
    if ((p.mainnet.startsWith('v2:') ? 'V2' : 'V1') !== p.kind) throw new Error(`testnet registry: ${p.mainnet} kind ${p.kind} does not match the mainnet pool kind`);
    const t0 = r.tokens[p.token0];
    const t1 = r.tokens[p.token1];
    if (!t0 || !t1) throw new Error(`testnet registry: ${p.mainnet} unknown token`);
    if (BigInt(t0.evm) >= BigInt(t1.evm)) throw new Error(`testnet registry: ${p.mainnet} token0 must sort below token1`);
    const quoteIndex = p.quote === 'token0' ? 0 : 1;
    const quote = quoteIndex === 0 ? t0 : t1;
    const base = quoteIndex === 0 ? t1 : t0;
    const hu = p.mainnet === 'v2:9' || p.mainnet === 'v1:160';
    if (hu && !(base.asset === 'HBAR' && quote.asset === 'USDC')) throw new Error(`testnet registry: ${p.mainnet} must be base HBAR / quote USDC`);
    if (!hu && !(base.asset === 'SAUCE' && quote.asset === 'HBAR')) throw new Error(`testnet registry: ${p.mainnet} must be base SAUCE / quote HBAR`);
    const common = { restId: p.restId, contractId: p.contractId, evm: p.evm, label: p.label, token0: t0, token1: t1, quoteIndex: quoteIndex as 0 | 1, base, quote, feeRate: p.feeRate, lpShare: p.lpShare, flippedVsMainnet: p.flippedVsMainnet };
    if (p.kind === 'V2') {
      if (p.feeTier === undefined || p.tickSpacing === undefined || p.feeProtocol === undefined) throw new Error(`testnet registry: ${p.mainnet} V2 needs feeTier/tickSpacing/feeProtocol`);
      if (Math.abs(p.feeTier / 1e6 - p.feeRate) > 1e-12) throw new Error(`testnet registry: ${p.mainnet} feeRate != feeTier/1e6`);
      if (V2_SPACING[p.feeTier] !== p.tickSpacing) throw new Error(`testnet registry: ${p.mainnet} tickSpacing != factory spacing`);
      const p0 = p.feeProtocol & 0x0f;
      if (Math.abs((p0 === 0 ? 1 : 1 - 1 / p0) - p.lpShare) > 1e-12) throw new Error(`testnet registry: ${p.mainnet} lpShare inconsistent with feeProtocol`);
      if (p.farm !== null) throw new Error(`testnet registry: ${p.mainnet} a V2 pool has no MasterChef farm`);
      return { ...common, kind: 'V2', key: p.mainnet as V2PoolKey, feeTier: p.feeTier, tickSpacing: p.tickSpacing, feeProtocol: p.feeProtocol };
    }
    if (!p.lpToken) throw new Error(`testnet registry: ${p.mainnet} V1 needs lpToken`);
    return { ...common, kind: 'V1', key: p.mainnet as V1PoolKey, lpToken: p.lpToken, farm: p.farm };
  });
  for (const k of ['v2:9', 'v1:160', 'v2:2', 'v1:156'] as const) if (!seen.has(k)) throw new Error(`testnet registry: missing twin ${k}`);
  const pids = twins.filter((t): t is V1Twin => t.kind === 'V1' && t.farm !== null).map((t) => t.farm!.pid);
  if (new Set(pids).size !== pids.length) throw new Error('testnet registry: duplicate farm pid');
  return { verifiedAt: r.verifiedAt, tokens: r.tokens, whbarContractForbidden: r.whbarContractForbidden, contracts: r.contracts, masterChef: r.masterChef, stakingNodeIds: r.stakingNodeIds, twins };
}

export const TESTNET_POOLS_JSON_PATH = fileURLToPath(new URL('../../config/pools.testnet.json', import.meta.url));

export const TESTNET_REGISTRY: TestnetRegistry = parseTestnetRegistry(JSON.parse(readFileSync(TESTNET_POOLS_JSON_PATH, 'utf8')));

export function twinOf(key: PoolKey, reg: TestnetRegistry = TESTNET_REGISTRY): Twin {
  const t = reg.twins.find((x) => x.key === key);
  if (!t) throw new Error(`no testnet twin for ${key}`);
  return t;
}
export function v2Twin(key: V2PoolKey, reg: TestnetRegistry = TESTNET_REGISTRY): V2Twin {
  const t = twinOf(key, reg);
  if (t.kind !== 'V2') throw new Error(`${key} is not a V2 twin`);
  return t;
}
export function v1Twin(key: V1PoolKey, reg: TestnetRegistry = TESTNET_REGISTRY): V1Twin {
  const t = twinOf(key, reg);
  if (t.kind !== 'V1') throw new Error(`${key} is not a V1 twin`);
  return t;
}
/** Testnet token of an asset (HBAR → the WHBAR token, used only in paths and mint calls). */
export function tokenOfAsset(a: Asset, reg: TestnetRegistry = TESTNET_REGISTRY): TwinToken {
  const t = Object.values(reg.tokens).find((x) => x.asset === a);
  if (!t) throw new Error(`no testnet token for ${a}`);
  return t;
}
export function tokenById(id: string, reg: TestnetRegistry = TESTNET_REGISTRY): TwinToken | undefined {
  return Object.values(reg.tokens).find((x) => x.id === id);
}
export function tokenByEvm(evm: string, reg: TestnetRegistry = TESTNET_REGISTRY): TwinToken | undefined {
  const e = evm.toLowerCase();
  return Object.values(reg.tokens).find((x) => x.evm === e);
}
/** The V2 twin with this token pair (any order) and fee tier, if registered. */
export function v2TwinByPair(tokenAEvm: string, tokenBEvm: string, fee: number, reg: TestnetRegistry = TESTNET_REGISTRY): V2Twin | undefined {
  const [a, b] = [tokenAEvm.toLowerCase(), tokenBEvm.toLowerCase()];
  return reg.twins.find((t): t is V2Twin => t.kind === 'V2' && t.feeTier === fee && ((t.token0.evm === a && t.token1.evm === b) || (t.token0.evm === b && t.token1.evm === a)));
}
export function v1TwinByLpToken(lpToken: string, reg: TestnetRegistry = TESTNET_REGISTRY): V1Twin | undefined {
  return reg.twins.find((t): t is V1Twin => t.kind === 'V1' && t.lpToken === lpToken);
}

// ---------------------------------------------------------------------------------------------
// Orientation and tick maths (P in the mainnet units of the twin's family)
// ---------------------------------------------------------------------------------------------

const LN_TICK = Math.log(1.0001);
const Q96 = 2 ** 96;

function decShift(t: TwinBase): number {
  return 10 ** (t.token1.decimals - t.token0.decimals);
}

/** p_raw (token1_raw per token0_raw) for a price P (quote per base, human). */
export function pRawForP(t: TwinBase, P: number): number {
  if (!(P > 0) || !Number.isFinite(P)) throw new Error(`P must be a positive finite price, got ${P}`);
  return t.quoteIndex === 1 ? P * decShift(t) : decShift(t) / P;
}
/** P (quote per base, human) from p_raw. */
export function pForPRaw(t: TwinBase, pRaw: number): number {
  return t.quoteIndex === 1 ? pRaw / decShift(t) : decShift(t) / pRaw;
}
export function pFromSqrtPriceX96(t: TwinBase, sqrtPriceX96: bigint | string): number {
  const s = Number(BigInt(sqrtPriceX96)) / Q96;
  return pForPRaw(t, s * s);
}
/** P of a V1 pair from its raw reserves. */
export function pFromReserves(t: TwinBase, reserve0: bigint | string, reserve1: bigint | string): number {
  return pForPRaw(t, Number(BigInt(reserve1)) / Number(BigInt(reserve0)));
}
/** +1 when the tick rises with P (quote = token1), −1 otherwise (quote = token0: both testnet twins). */
export function tickDirection(t: TwinBase): 1 | -1 {
  return t.quoteIndex === 1 ? 1 : -1;
}
/** Real-valued tick of P (the pool's integer tick is Math.floor of this). */
export function tickForP(t: TwinBase, P: number): number {
  return Math.log(pRawForP(t, P)) / LN_TICK;
}
export function pForTick(t: TwinBase, tick: number): number {
  return pForPRaw(t, Math.exp(tick * LN_TICK));
}

/** The P band [Pa, Pb] (Pa < Pb) covered by a tick range. */
export function bandOfTicks(t: TwinBase, tickLower: number, tickUpper: number): { Pa: number; Pb: number } {
  const a = pForTick(t, tickLower);
  const b = pForTick(t, tickUpper);
  return { Pa: Math.min(a, b), Pb: Math.max(a, b) };
}

/**
 * Ticks (multiples of `spacing`) for the P band [Pt·lowerRel, Pt·upperRel] around the twin's price Pt, in the
 * twin's own token order (tickLower < tickUpper). Two-sided bands are rounded outward (the range covers the
 * whole band). One-sided bands (range orders) stay strictly on their side of the current tick:
 *   band above Pt (lowerRel ≥ 1) → base token only;  band below Pt (upperRel ≤ 1) → quote token only.
 * For the pool-9 twin this equals rangeTicks of src/exec/mirror.ts.
 */
export function bandTicks(t: V2Twin | (TwinBase & { tickSpacing: number }), Pt: number, lowerRel: number, upperRel: number, spacing: number = t.tickSpacing): { tickLower: number; tickUpper: number } {
  if (!(lowerRel > 0) || !(upperRel > lowerRel)) throw new Error(`invalid band: lowerRel=${lowerRel} upperRel=${upperRel}`);
  if (!Number.isInteger(spacing) || spacing <= 0) throw new Error(`invalid tick spacing ${spacing}`);
  const dir = tickDirection(t);
  const tf = tickForP(t, Pt);
  const tA = tickForP(t, Pt * lowerRel);
  const tB = tickForP(t, Pt * upperRel);
  const lo = Math.min(tA, tB);
  const hi = Math.max(tA, tB);
  let tickLower = Math.floor(lo / spacing) * spacing;
  let tickUpper = Math.ceil(hi / spacing) * spacing;
  const aboveTicks = (): void => {
    tickLower = Math.max(tickLower, (Math.floor(tf / spacing) + 1) * spacing);
    if (tickUpper <= tickLower) tickUpper = tickLower + spacing;
  };
  const belowTicks = (): void => {
    tickUpper = Math.min(tickUpper, Math.floor(tf / spacing) * spacing);
    if (tickLower >= tickUpper) tickLower = tickUpper - spacing;
  };
  if (lowerRel >= 1) {
    // base-only: the band sits above Pt in P terms
    if (dir > 0) aboveTicks();
    else belowTicks();
  } else if (upperRel <= 1) {
    // quote-only: the band sits below Pt in P terms
    if (dir > 0) belowTicks();
    else aboveTicks();
  }
  if (tickLower === tickUpper) tickUpper = tickLower + spacing;
  return { tickLower: tickLower + 0, tickUpper: tickUpper + 0 };
}

/** Base / quote amounts (human) of `L` (human) liquidity on [tickLower, tickUpper] at Pt. */
export function rangeAmounts(t: TwinBase, Pt: number, tickLower: number, tickUpper: number, L = 1): { base: number; quote: number } {
  const { Pa, Pb } = bandOfTicks(t, tickLower, tickUpper);
  const a = amountsV2({ Sa: Pa, Sb: Pb, L }, Pt);
  return { base: a.x, quote: a.y };
}

/** Share of a range's value (in quote units) held in the base token at Pt (0..1). */
export function baseShareOfRange(t: TwinBase, Pt: number, tickLower: number, tickUpper: number): number {
  const a = rangeAmounts(t, Pt, tickLower, tickUpper);
  const v = a.base * Pt + a.quote;
  return v > 0 ? (a.base * Pt) / v : 0;
}

/** Token0 / token1 amounts from base / quote amounts. */
export function toTokenOrder<T>(t: TwinBase, base: T, quote: T): { amount0: T; amount1: T } {
  return t.quoteIndex === 0 ? { amount0: quote, amount1: base } : { amount0: base, amount1: quote };
}
/** Base / quote amounts from token0 / token1 amounts. */
export function fromTokenOrder<T>(t: TwinBase, amount0: T, amount1: T): { base: T; quote: T } {
  return t.quoteIndex === 0 ? { base: amount1, quote: amount0 } : { base: amount0, quote: amount1 };
}
/** Index of the WHBAR token in the twin (the HBAR side: sent as value on mints, unwrapped on exits). */
export function hbarIndex(t: TwinBase): 0 | 1 {
  if (t.token0.asset === 'HBAR') return 0;
  if (t.token1.asset === 'HBAR') return 1;
  throw new Error(`${t.key}: no HBAR side`);
}
