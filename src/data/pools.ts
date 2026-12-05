/**
 * Typed registry of the mainnet pools LiquidityOS reads (config/pools.mainnet.json) plus the orientation,
 * USD-pricing and V1-liquidity helpers that make the history layer pool-agnostic.
 *
 * Conventions (all verified on-chain by `verifyRegistryOnChain`, see scripts/fetch-pools.ts):
 *   - token0/token1 = on-chain pool order (V2 `token0()`, V1 `token0()`), which equals REST tokenA/tokenB.
 *   - p_raw = (sqrtPriceX96 / 2^96)^2 = token1_raw / token0_raw (V2); V1: reserve1 / reserve0.
 *   - REST candle close = token1 per token0 in human units = p_raw · 10^(dec0 − dec1).
 *   - S = price of the BASE token in units of the QUOTE token (human). quote = USDC > HBAR > SAUCE:
 *       pool 9 / 160: quote USDC (token0), base HBAR → S = USD per HBAR   = 1 / close
 *       pool 2 / 156: quote HBAR (token1), base SAUCE → S = HBAR per SAUCE = close
 *   - L_human = L_raw / 10^((dec0 + dec1) / 2) (orientation independent).
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { POOL_V2_ABI, PAIR_V1_ABI } from '../abi/index.ts';
import { MAINNET } from '../config/constants.ts';
import { ContractReader } from '../lib/mirror.ts';
import { politeJson, politeMainnetMirror } from './polite.ts';
import type { Candle } from '../types.ts';

type DB = Database.Database;

const HederaId = z.string().regex(/^0\.0\.\d+$/);
const Evm = z.string().regex(/^0x[0-9a-f]{40}$/);

const UsdRouteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('peg'), usd: z.number().positive() }),
  z.object({ kind: z.literal('pool'), pool: z.string() }),
]);
const TokenSchema = z.object({
  id: HederaId,
  evm: Evm,
  symbol: z.string(),
  display: z.string(),
  decimals: z.number().int().min(0).max(18),
  usdRoute: UsdRouteSchema,
});
const PoolSchema = z.object({
  key: z.string().regex(/^v[12]:\d+$/),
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
  farmPid: z.number().int().nonnegative().optional(),
  lari: z.boolean().optional(),
});
const RegistrySchema = z.object({
  network: z.literal('mainnet'),
  verifiedAt: z.string(),
  tokens: z.record(z.string(), TokenSchema),
  masterChef: z.object({ id: HederaId, evm: Evm }),
  pools: z.array(PoolSchema).min(1),
});

export type UsdRoute = z.infer<typeof UsdRouteSchema>;
export type TokenMeta = z.infer<typeof TokenSchema>;
export type PoolKind = 'V1' | 'V2';

export interface PoolMeta {
  key: string; // 'v2:9', 'v1:156', … (REST kind + REST id); the `pool` column of candles/swaps/incentives
  kind: PoolKind;
  restId: number;
  contractId: string;
  evm: string;
  label: string;
  token0: TokenMeta;
  token1: TokenMeta;
  /** Index of the quote token (prices S are quote per base). */
  quoteIndex: 0 | 1;
  feeTier?: number; // V2 fee in hundredths of a bip (3000 = 0.30%)
  feeRate: number;
  tickSpacing?: number;
  feeProtocol?: number;
  lpShare: number;
  lpToken?: string; // V1 LP token (HTS)
  farmPid?: number; // V1 MasterChef pool id (= REST /farms id)
  lari: boolean; // receives LARI epochs (V2)
}

export const POOLS_JSON_PATH = fileURLToPath(new URL('../../config/pools.mainnet.json', import.meta.url));

/** Parse + cross-check a registry document (exported for tests). Throws on any inconsistency. */
export function parseRegistry(json: unknown): { tokens: Record<string, TokenMeta>; pools: PoolMeta[]; masterChef: { id: string; evm: string } } {
  const r = RegistrySchema.parse(json);
  for (const [sym, t] of Object.entries(r.tokens)) {
    if (t.symbol !== sym) throw new Error(`registry: token key ${sym} != symbol ${t.symbol}`);
    if (longZeroEvm(t.id) !== t.evm) throw new Error(`registry: token ${sym} evm ${t.evm} is not the long-zero address of ${t.id}`);
  }
  if (longZeroEvm(r.masterChef.id) !== r.masterChef.evm) throw new Error('registry: masterChef evm mismatch');
  const seen = new Set<string>();
  const pools = r.pools.map((p): PoolMeta => {
    if (seen.has(p.key)) throw new Error(`registry: duplicate pool ${p.key}`);
    seen.add(p.key);
    const [kindTag, id] = p.key.split(':');
    if ((kindTag === 'v2') !== (p.kind === 'V2') || Number(id) !== p.restId) throw new Error(`registry: key ${p.key} does not match kind/restId`);
    const t0 = r.tokens[p.token0];
    const t1 = r.tokens[p.token1];
    if (!t0 || !t1) throw new Error(`registry: ${p.key} unknown token`);
    if (BigInt(t0.evm) >= BigInt(t1.evm)) throw new Error(`registry: ${p.key} token0 must sort below token1 (Uniswap ordering)`);
    if (p.kind === 'V2') {
      if (p.feeTier === undefined || p.tickSpacing === undefined || p.feeProtocol === undefined) throw new Error(`registry: ${p.key} V2 needs feeTier/tickSpacing/feeProtocol`);
      if (Math.abs(p.feeTier / 1e6 - p.feeRate) > 1e-12) throw new Error(`registry: ${p.key} feeRate != feeTier/1e6`);
      if (V2_TICK_SPACING[p.feeTier] !== p.tickSpacing) throw new Error(`registry: ${p.key} tickSpacing ${p.tickSpacing} != factory spacing for fee ${p.feeTier}`);
      if (Math.abs(lpShareFromFeeProtocol0(p.feeProtocol) - p.lpShare) > 1e-12) throw new Error(`registry: ${p.key} lpShare inconsistent with feeProtocol`);
    } else {
      if (!p.lpToken) throw new Error(`registry: ${p.key} V1 needs lpToken`);
      if (p.feeRate !== 0.003) throw new Error(`registry: ${p.key} V1 fee must be 0.30%`);
      if (Math.abs(p.lpShare - 5 / 6) > 1e-12) throw new Error(`registry: ${p.key} V1 lpShare must be 5/6 (fee switch on)`);
    }
    return {
      key: p.key,
      kind: p.kind,
      restId: p.restId,
      contractId: p.contractId,
      evm: p.evm,
      label: p.label,
      token0: t0,
      token1: t1,
      quoteIndex: p.quote === 'token0' ? 0 : 1,
      ...(p.feeTier === undefined ? {} : { feeTier: p.feeTier }),
      feeRate: p.feeRate,
      ...(p.tickSpacing === undefined ? {} : { tickSpacing: p.tickSpacing }),
      ...(p.feeProtocol === undefined ? {} : { feeProtocol: p.feeProtocol }),
      lpShare: p.lpShare,
      ...(p.lpToken === undefined ? {} : { lpToken: p.lpToken }),
      ...(p.farmPid === undefined ? {} : { farmPid: p.farmPid }),
      lari: p.lari ?? false,
    };
  });
  for (const t of Object.values(r.tokens)) {
    if (t.usdRoute.kind === 'pool') {
      const rp = pools.find((p) => p.key === (t.usdRoute as { pool: string }).pool);
      if (!rp || (rp.token0.symbol !== t.symbol && rp.token1.symbol !== t.symbol)) throw new Error(`registry: USD route of ${t.symbol} must be a registered pool containing it`);
    }
  }
  return { tokens: r.tokens, pools, masterChef: r.masterChef };
}

/** SaucerSwap V2 factory `feeAmountTickSpacing` (verified on-chain, research/08 §2). */
export const V2_TICK_SPACING: Record<number, number> = { 500: 10, 1500: 30, 3000: 60, 10000: 200 };

/** LP share from Uniswap-v3 slot0.feeProtocol (low nibble = token0 side; both nibbles equal on SaucerSwap). */
export function lpShareFromFeeProtocol0(feeProtocol: number): number {
  const p0 = feeProtocol & 0x0f;
  return p0 === 0 ? 1 : 1 - 1 / p0;
}

/** Long-zero EVM address of a Hedera entity id ("0.0.N"). */
export function longZeroEvm(id: string): string {
  const num = BigInt(id.split('.')[2] ?? '0');
  return `0x${num.toString(16).padStart(40, '0')}`;
}

const REGISTRY = parseRegistry(JSON.parse(readFileSync(POOLS_JSON_PATH, 'utf8')));
export const TOKENS: Readonly<Record<string, TokenMeta>> = REGISTRY.tokens;
export const POOLS: readonly PoolMeta[] = REGISTRY.pools;
export const MASTERCHEF = REGISTRY.masterChef;
export const POOL_KEYS = POOLS.map((p) => p.key);

export function getPool(key: string): PoolMeta {
  const p = POOLS.find((x) => x.key === key);
  if (!p) throw new Error(`unknown pool ${key} (registered: ${POOL_KEYS.join(', ')})`);
  return p;
}
export function isRegisteredPool(key: string): boolean {
  return POOLS.some((p) => p.key === key);
}
export function poolByContract(contractId: string): PoolMeta | undefined {
  return POOLS.find((p) => p.contractId === contractId);
}
export function getToken(symbol: string): TokenMeta {
  const t = TOKENS[symbol];
  if (!t) throw new Error(`unknown token ${symbol}`);
  return t;
}

// ───────────────────────────── orientation ─────────────────────────────

export const quoteToken = (p: PoolMeta): TokenMeta => (p.quoteIndex === 0 ? p.token0 : p.token1);
export const baseToken = (p: PoolMeta): TokenMeta => (p.quoteIndex === 0 ? p.token1 : p.token0);
/** "<base>/<quote>" in display symbols, e.g. "HBAR/USDC" means S = USDC per HBAR. */
export const sUnit = (p: PoolMeta): string => `${quoteToken(p).display} per ${baseToken(p).display}`;

const Q96 = 2 ** 96;
const LN_TICK = Math.log(1.0001);

/** p_raw = token1_raw / token0_raw. */
export function pRawFromSqrtPriceX96(sqrtPriceX96: string | bigint): number {
  const s = Number(BigInt(sqrtPriceX96)) / Q96;
  return s * s;
}
export function sqrtPriceX96FromPRaw(pRaw: number): bigint {
  return BigInt(Math.round(Math.sqrt(pRaw) * Q96));
}
/** token1 per token0 in human units (= REST candle close orientation). */
export function token1PerToken0(p: PoolMeta, pRaw: number): number {
  return pRaw * 10 ** (p.token0.decimals - p.token1.decimals);
}
/** S (quote per base, human) from p_raw. */
export function sFromPRaw(p: PoolMeta, pRaw: number): number {
  const t1per0 = token1PerToken0(p, pRaw);
  return p.quoteIndex === 1 ? t1per0 : 1 / t1per0;
}
export function pRawFromS(p: PoolMeta, S: number): number {
  const t1per0 = p.quoteIndex === 1 ? S : 1 / S;
  return t1per0 * 10 ** (p.token1.decimals - p.token0.decimals);
}
export function sFromSqrtPriceX96For(p: PoolMeta, sqrtPriceX96: string | bigint): number {
  return sFromPRaw(p, pRawFromSqrtPriceX96(sqrtPriceX96));
}
/** S from a REST candle close (close = token1 per token0). */
export function sFromCandleClose(p: PoolMeta, close: number): number {
  return p.quoteIndex === 1 ? close : 1 / close;
}
/** Exact (fractional) tick of a price S; floor() it for the Uniswap tick. */
export function tickFromS(p: PoolMeta, S: number): number {
  return Math.log(pRawFromS(p, S)) / LN_TICK;
}
export function sFromTick(p: PoolMeta, tick: number): number {
  return sFromPRaw(p, Math.exp(tick * LN_TICK));
}
/** L_raw = L_human · lScale. */
export function lScale(p: PoolMeta): number {
  return 10 ** ((p.token0.decimals + p.token1.decimals) / 2);
}

// ───────────────────────────── V1 liquidity ─────────────────────────────

/**
 * Generalisation of `v1PoolLrawFromCandle` (source.ts, pool 160 only) to any V1 pair:
 * TVL = x·S + y = 2·L·√S in quote units, so L_human = liquidityUsd / (2·√S·quoteUsd), L_raw = L_human·lScale.
 * For pool 160 (quote USDC, quoteUsd = 1, S = 1/close, lScale = 1e7) this is exactly v1PoolLrawFromCandle.
 * For pair 156 (quote HBAR) `quoteUsd` must be the HBAR/USD price at the candle time (tokenUsdAt).
 * Error: SaucerSwap values TVL with its own token prices (≈ the route pools) and the candle may be 5 min old;
 * the exact value is √(reserve0·reserve1) from `v1_reserves` (fetchV1Snapshots).
 */
export function v1PoolLrawFromCandleFor(p: PoolMeta, c: Pick<Candle, 'close' | 'liquidityUsd'>, quoteUsd: number): number {
  const S = sFromCandleClose(p, c.close);
  return (c.liquidityUsd / (2 * Math.sqrt(S) * quoteUsd)) * lScale(p);
}

// ───────────────────────────── USD pricing ─────────────────────────────

const DEFAULT_MAX_AGE_SEC = 6 * 3600;

/**
 * USD price of a registered token at time `ts` from the route pools' FIVEMIN candles in the DB, using only
 * candles with end_ts ≤ ts (no lookahead) and not older than `maxAgeSec`. USDC = 1 (peg); WHBAR = S(v2:9)
 * (USD per HBAR); SAUCE = S(v2:2) (HBAR per SAUCE) × HBAR/USD. Returns undefined when a leg has no candle.
 */
export function tokenUsdAt(db: DB, symbol: string, ts: number, maxAgeSec = DEFAULT_MAX_AGE_SEC, depth = 0): number | undefined {
  if (depth > 4) throw new Error(`USD route cycle at ${symbol}`);
  const t = getToken(symbol);
  if (t.usdRoute.kind === 'peg') return t.usdRoute.usd;
  const p = getPool(t.usdRoute.pool);
  const row = db
    .prepare(`SELECT close FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND end_ts <= ? AND end_ts > ? AND close > 0 ORDER BY end_ts DESC LIMIT 1`)
    .get(p.key, ts, ts - maxAgeSec) as { close: number } | undefined;
  if (!row) return undefined;
  const S = sFromCandleClose(p, row.close); // quote per base
  const isBase = baseToken(p).symbol === symbol;
  const other = isBase ? quoteToken(p) : baseToken(p);
  const otherUsd = tokenUsdAt(db, other.symbol, ts, maxAgeSec, depth + 1);
  if (otherUsd === undefined) return undefined;
  return (isBase ? S : 1 / S) * otherUsd;
}

// ───────────────────────────── on-chain verification ─────────────────────────────

const FACTORY_FEE_ABI = ['function factory() view returns (address)', 'function feeTo() view returns (address)'];
export const MASTERCHEF_ABI = [
  'function poolInfo(uint256) view returns (address lpToken,uint256 allocPoint,uint256 lastRewardTime,uint256 accSaucePerShare,uint256 accHBARPerShare)',
  'function totalAllocPoint() view returns (uint256)',
  'function saucePerSecond() view returns (uint256)',
  'function hbarPerSecond() view returns (uint256)',
  'function poolLength() view returns (uint256)',
] as const;

export interface VerifyResult {
  pool: string;
  ok: boolean;
  checks: string[];
  errors: string[];
}

const evmOf = (addr: unknown) => String(addr).toLowerCase();

/**
 * Check every registry fact against mainnet (mirror node + SaucerSwap REST). Read-only, ~10 requests per pool.
 * V2: contract evm, token0/token1, fee, tickSpacing, slot0.feeProtocol → lpShare; V1: token0/token1, lpToken,
 * factory.feeTo ≠ 0 (protocol fee on → LP share 5/6), farm poolInfo(pid).lpToken; both: REST id ↔ contract and
 * tokenA/tokenB ↔ token0/token1, token decimals/symbols (mirror /tokens), and that the latest REST candle close
 * equals the on-chain price in the documented orientation (within 3%).
 */
export async function verifyRegistryOnChain(log: (m: string) => void = console.log): Promise<VerifyResult[]> {
  const mirror = politeMainnetMirror();
  const out: VerifyResult[] = [];
  const tokenChecked = new Set<string>();
  for (const t of Object.values(TOKENS)) {
    if (tokenChecked.has(t.id)) continue;
    tokenChecked.add(t.id);
    const info = await mirror.get<{ decimals: string; symbol: string; token_id: string }>(`/tokens/${t.id}`);
    if (Number(info.decimals) !== t.decimals) throw new Error(`token ${t.symbol}: decimals ${info.decimals} != ${t.decimals}`);
    if (info.symbol !== t.symbol) throw new Error(`token ${t.symbol}: mirror symbol ${info.symbol}`);
    log(`verify token ${t.symbol} ${t.id} decimals ${t.decimals} ✓`);
  }
  const now = Math.floor(Date.now() / 1000);
  for (const p of POOLS) {
    const r: VerifyResult = { pool: p.key, ok: true, checks: [], errors: [] };
    const check = (ok: boolean, what: string) => (ok ? r.checks : r.errors).push(what);
    const c = await mirror.get<{ evm_address: string }>(`/contracts/${p.contractId}`);
    check(c.evm_address.toLowerCase() === p.evm, `contract evm ${c.evm_address}`);
    let onchainS: number;
    if (p.kind === 'V2') {
      const pool = new ContractReader(mirror, p.evm, POOL_V2_ABI);
      const [t0, t1, fee, spacing, slot0] = await Promise.all([pool.call('token0'), pool.call('token1'), pool.call('fee'), pool.call('tickSpacing'), pool.call('slot0')]);
      check(evmOf(t0[0]) === p.token0.evm, `token0 ${evmOf(t0[0])}`);
      check(evmOf(t1[0]) === p.token1.evm, `token1 ${evmOf(t1[0])}`);
      check(Number(fee[0]) === p.feeTier, `fee ${fee[0]}`);
      check(Number(spacing[0]) === p.tickSpacing, `tickSpacing ${spacing[0]}`);
      check(Number(slot0[5]) === p.feeProtocol, `feeProtocol ${slot0[5]} → lpShare ${lpShareFromFeeProtocol0(Number(slot0[5])).toFixed(4)}`);
      onchainS = sFromSqrtPriceX96For(p, slot0[0] as bigint);
    } else {
      const pair = new ContractReader(mirror, p.evm, [...PAIR_V1_ABI, ...FACTORY_FEE_ABI]);
      const [t0, t1, lp, res, fac] = await Promise.all([pair.call('token0'), pair.call('token1'), pair.call('lpToken'), pair.call('getReserves'), pair.call('factory')]);
      check(evmOf(t0[0]) === p.token0.evm, `token0 ${evmOf(t0[0])}`);
      check(evmOf(t1[0]) === p.token1.evm, `token1 ${evmOf(t1[0])}`);
      check(evmOf(lp[0]) === longZeroEvm(p.lpToken ?? '0.0.0'), `lpToken ${evmOf(lp[0])}`);
      const factory = new ContractReader(mirror, String(fac[0]), FACTORY_FEE_ABI);
      const feeTo = await factory.call('feeTo');
      check(BigInt(String(feeTo[0])) !== 0n, `factory ${evmOf(fac[0])} feeTo ${evmOf(feeTo[0])} (≠0 → LP share 5/6)`);
      onchainS = sFromPRaw(p, Number(res[1]) / Number(res[0]));
      if (p.farmPid !== undefined) {
        const mc = new ContractReader(mirror, MASTERCHEF.evm, MASTERCHEF_ABI);
        const info = await mc.call('poolInfo', [p.farmPid]);
        check(evmOf(info[0]) === longZeroEvm(p.lpToken ?? '0.0.0'), `farm pid ${p.farmPid} lpToken ${evmOf(info[0])} allocPoint ${info[1]}`);
      }
    }
    const rest = await politeJson<{ contractId: string; tokenA: { id: string; decimals: number }; tokenB: { id: string; decimals: number } }>(
      `${MAINNET.saucerRest}${p.kind === 'V2' ? '/v2' : ''}/pools/${p.restId}`,
    );
    check(rest.contractId === p.contractId, `REST id ${p.restId} → ${rest.contractId}`);
    check(rest.tokenA.id === p.token0.id && rest.tokenB.id === p.token1.id, `REST tokenA/B ${rest.tokenA.id}/${rest.tokenB.id} = token0/1`);
    check(rest.tokenA.decimals === p.token0.decimals && rest.tokenB.decimals === p.token1.decimals, `REST decimals ${rest.tokenA.decimals}/${rest.tokenB.decimals}`);
    const candles = await politeJson<Array<{ close: number; timestampSeconds: number }>>(
      `${MAINNET.saucerRest}${p.kind === 'V2' ? '/v2' : ''}/pools/conversionRates/${p.restId}?from=${now - 6 * 3600}&to=${now}&interval=FIVEMIN`,
    );
    const last = candles.filter((x) => x.close > 0).at(-1);
    if (last) {
      const candleS = sFromCandleClose(p, last.close);
      check(Math.abs(candleS / onchainS - 1) < 0.03, `candle S ${candleS.toPrecision(6)} vs on-chain S ${onchainS.toPrecision(6)} ${sUnit(p)}`);
    } else check(false, 'no recent candle');
    r.ok = r.errors.length === 0;
    log(`verify ${p.key} ${p.label}: ${r.ok ? 'OK' : 'FAILED'} — ${[...r.checks.map((x) => `✓ ${x}`), ...r.errors.map((x) => `✗ ${x}`)].join('; ')}`);
    out.push(r);
  }
  return out;
}
