/**
 * Pool-9 tick profile: active liquidity as a step function of S, rebuilt from the pool's tick bitmap.
 *
 * Method (research/04 §6.3): read slot0 / liquidity / tickSpacing, then `tickBitmap(word)` for the
 * words around the current compressed tick (compressed = ⌊tick / spacing⌋, word = compressed >> 8,
 * bit = compressed & 0xff), then `ticks(t).liquidityNet` for every set bit. Walk outward from the
 * current active liquidity: crossing an initialized tick upward adds its liquidityNet, crossing it
 * downward subtracts it (Uniswap v3 `Pool.swap`).
 *
 * Output convention (identical to `MarketInputs.liquidityProfile`):
 *   - `S` is strictly ascending; `Lraw[i]` is the active raw liquidity for S in [S[i], S[i+1]).
 *   - The last entry applies for S ≥ S[last]; for S < S[0] use Lraw[0] (flat extension). The scan
 *     only sees ticks in [minTick, maxTick), i.e. S in (S(maxTick), S(minTick)]; outside that the
 *     flat extension is an assumption (see `SMin` / `SMax` on the result).
 *   - S(tick) = 10^(dec1 − dec0) / 1.0001^tick (USD per HBAR; token0 = USDC 6 dec, token1 = WHBAR
 *     8 dec). S DEcreases as the tick INcreases, so the tick interval [a, b) maps to S in
 *     (S(b), S(a)]; we store it left-closed as [S(b), S(a)) — the two differ only at the boundary.
 */
import { POOL_V2_ABI } from '../abi/index.ts';
import { MAINNET, TESTNET, type NetworkName } from '../config/constants.ts';
import { ContractReader } from '../lib/mirror.ts';
import { mirrorFor, readClPool } from './readers.ts';

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

/** Step-function liquidity profile (see the module doc for the convention). */
export interface StepProfile {
  S: number[];
  Lraw: number[];
}

export type LiquidityProfile = StepProfile | { constantLraw: number };

export interface TickProfile extends StepProfile {
  network?: NetworkName;
  tick: number; // current tick
  tickSpacing: number;
  liquidity: number; // current active liquidity (raw)
  S0: number; // current S (from slot0)
  minTick: number; // scanned tick range [minTick, maxTick)
  maxTick: number;
  SMin: number; // S(maxTick): lowest S covered by the scan
  SMax: number; // S(minTick): highest S covered by the scan
  words: [number, number]; // bitmap words read, inclusive
  initializedTicks: number;
  calls: number; // bitmap + ticks() calls (readTickProfile adds the 6 slot0/pool reads; the block lookup is not counted)
  block?: number; // pinned block, if any
  durationMs: number;
  fetchedAt: number; // unix ms
  warnings: string[];
}

/** S (USD per HBAR) at a tick for a USDC(token0)/WHBAR(token1) pool. */
export function tickToS(tick: number, decimals0 = 6, decimals1 = 8): number {
  return 10 ** (decimals1 - decimals0) / 1.0001 ** tick;
}

/** ⌊tick / spacing⌋ (Uniswap rounds toward −∞ for negative ticks). */
export function compressTick(tick: number, tickSpacing: number): number {
  return Math.floor(tick / tickSpacing);
}

/** Bitmap word + bit position of a compressed tick (TickBitmap.position). */
export function bitmapPosition(compressed: number): { word: number; bit: number } {
  return { word: compressed >> 8, bit: compressed & 0xff };
}

/** Indices (0..255) of the set bits of a uint256 bitmap word, ascending. */
export function setBits(word: bigint): number[] {
  const out: number[] = [];
  if (word === 0n) return out;
  for (let i = 0; i < 256; i += 1) if ((word >> BigInt(i)) & 1n) out.push(i);
  return out;
}

export interface TickWalkInput {
  currentTick: number;
  currentLiquidity: bigint;
  /** liquidityNet of every initialized tick inside [minTick, maxTick); others are ignored. */
  liquidityNet: ReadonlyMap<number, bigint>;
  /** Scanned tick range: every initialized tick in [minTick, maxTick) must be in the map. */
  minTick: number;
  maxTick: number;
  decimals0?: number;
  decimals1?: number;
}

export interface TickWalkResult extends StepProfile {
  /** Tick-space intervals, ascending: interval i = [bounds[i], bounds[i+1]) has liquidity L[i]. */
  bounds: number[];
  L: bigint[];
  warnings: string[];
}

/**
 * Pure: rebuild active liquidity per initialized-tick interval by walking outward from the current
 * interval, then convert to an S-ascending step function (compacted: equal neighbours merged).
 */
export function buildProfileFromTicks(input: TickWalkInput): TickWalkResult {
  const { currentTick, currentLiquidity, liquidityNet, minTick, maxTick } = input;
  const dec0 = input.decimals0 ?? 6;
  const dec1 = input.decimals1 ?? 8;
  if (!(minTick < maxTick)) throw new Error(`tick walk: empty range [${minTick}, ${maxTick})`);
  if (currentTick < minTick || currentTick >= maxTick) {
    throw new Error(`tick walk: current tick ${currentTick} outside scanned range [${minTick}, ${maxTick})`);
  }
  const warnings: string[] = [];
  const inner = [...liquidityNet.keys()].filter((t) => t > minTick && t < maxTick);
  const bounds = [...new Set([minTick, ...inner, maxTick])].sort((a, b) => a - b);
  const n = bounds.length - 1; // number of intervals
  // current interval c: bounds[c] <= currentTick < bounds[c+1]
  let c = 0;
  while (c < n - 1 && (bounds[c + 1] as number) <= currentTick) c += 1;

  const L = new Array<bigint>(n);
  L[c] = currentLiquidity;
  for (let j = c + 1; j < n; j += 1) {
    // crossing bounds[j] upward: L += liquidityNet
    L[j] = (L[j - 1] as bigint) + (liquidityNet.get(bounds[j] as number) ?? 0n);
  }
  for (let j = c - 1; j >= 0; j -= 1) {
    // crossing bounds[j+1] downward: L -= liquidityNet
    L[j] = (L[j + 1] as bigint) - (liquidityNet.get(bounds[j + 1] as number) ?? 0n);
  }
  for (let j = 0; j < n; j += 1) {
    if ((L[j] as bigint) < 0n) {
      warnings.push(`negative liquidity ${L[j]} on ticks [${bounds[j]}, ${bounds[j + 1]}) clamped to 0 (inconsistent reads?)`);
      L[j] = 0n;
    }
  }

  // S-ascending = tick-descending. Interval [a, b) → left edge S(b).
  const S: number[] = [];
  const Lraw: number[] = [];
  for (let j = n - 1; j >= 0; j -= 1) {
    const s = tickToS(bounds[j + 1] as number, dec0, dec1);
    const l = Number(L[j] as bigint);
    if (Lraw.length > 0 && Lraw[Lraw.length - 1] === l) continue; // merge equal neighbour (keeps lower edge)
    S.push(s);
    Lraw.push(l);
  }
  return { bounds, L, S, Lraw, warnings };
}

/** Step lookup with the module convention (flat extension outside the covered range). */
export function liquidityAt(profile: LiquidityProfile, S: number): number {
  if ('constantLraw' in profile) return profile.constantLraw;
  const xs = profile.S;
  if (xs.length === 0) throw new Error('liquidityAt: empty profile');
  // largest i with xs[i] <= S
  let lo = 0;
  let hi = xs.length; // invariant: answer in [lo-1, hi-1]
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] as number) <= S) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(0, lo - 1);
  return profile.Lraw[i] as number;
}

/** Run `fn` over `items` with at most `limit` promises in flight; preserves order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Minimal read interface over a CL pool (mockable in tests). */
export interface TickReader {
  state(): Promise<{ tick: number; liquidity: bigint; tickSpacing: number; decimals0: number; decimals1: number }>;
  tickBitmap(word: number): Promise<bigint>;
  liquidityNet(tick: number): Promise<bigint>;
}

export interface ReadTickProfileOptions {
  /** Parallel calls in flight (default 8). Throughput is also capped by lib/http's per-host throttle. */
  concurrency?: number;
  /**
   * 'pinned' (default): all reads at one block (latest block number at start) so slot0, liquidity
   * and every liquidityNet are mutually consistent. 'latest': faster, but a mint/burn/swap during the
   * scan can skew the walk. A number pins to that block.
   */
  block?: 'pinned' | 'latest' | number;
}

/** Scan `wordsEachSide` bitmap words on each side of the current word using any TickReader. */
export async function readTickProfileWith(reader: TickReader, wordsEachSide = 1, concurrency = 8): Promise<TickProfile> {
  const t0 = Date.now();
  let calls = 0;
  const st = await reader.state();
  const { tick, tickSpacing } = st;
  const w0 = bitmapPosition(compressTick(tick, tickSpacing)).word;
  const words: number[] = [];
  for (let w = w0 - wordsEachSide; w <= w0 + wordsEachSide; w += 1) words.push(w);
  const bitmaps = await mapLimit(words, concurrency, (w) => {
    calls += 1;
    return reader.tickBitmap(w);
  });
  const ticks: number[] = [];
  words.forEach((w, i) => {
    for (const bit of setBits(bitmaps[i] as bigint)) ticks.push((w * 256 + bit) * tickSpacing);
  });
  const nets = await mapLimit(ticks, concurrency, (t) => {
    calls += 1;
    return reader.liquidityNet(t);
  });
  const map = new Map<number, bigint>();
  ticks.forEach((t, i) => map.set(t, nets[i] as bigint));
  const minTick = Math.max(MIN_TICK, (w0 - wordsEachSide) * 256 * tickSpacing);
  const maxTick = Math.min(MAX_TICK + 1, (w0 + wordsEachSide + 1) * 256 * tickSpacing);
  const walk = buildProfileFromTicks({
    currentTick: tick,
    currentLiquidity: st.liquidity,
    liquidityNet: map,
    minTick,
    maxTick,
    decimals0: st.decimals0,
    decimals1: st.decimals1,
  });
  return {
    S: walk.S,
    Lraw: walk.Lraw,
    tick,
    tickSpacing,
    liquidity: Number(st.liquidity),
    S0: tickToS(tick, st.decimals0, st.decimals1),
    minTick,
    maxTick,
    SMin: tickToS(maxTick, st.decimals0, st.decimals1),
    SMax: tickToS(minTick, st.decimals0, st.decimals1),
    words: [w0 - wordsEachSide, w0 + wordsEachSide],
    initializedTicks: ticks.length,
    calls,
    durationMs: Date.now() - t0,
    fetchedAt: Date.now(),
    warnings: walk.warnings,
  };
}

/** TickReader over the mirror node (eth_call), optionally pinned to a block. */
export function mirrorTickReader(network: NetworkName, block?: number): TickReader {
  const cfg = network === 'testnet' ? TESTNET.saucer.v2.pool : MAINNET.saucer.v2.pool;
  const pool = new ContractReader(mirrorFor(network), cfg.evm, POOL_V2_ABI);
  const opts = block === undefined ? {} : { block };
  return {
    async state() {
      const s = await readClPool(network, block === undefined ? {} : { block });
      return { tick: s.tick, liquidity: BigInt(s.liquidity), tickSpacing: s.tickSpacing, decimals0: s.decimals0, decimals1: s.decimals1 };
    },
    async tickBitmap(word: number) {
      const r = await pool.call('tickBitmap', [word], opts);
      return BigInt(r[0] as bigint);
    },
    async liquidityNet(tick: number) {
      const r = await pool.call('ticks', [tick], opts);
      return BigInt(r[1] as bigint);
    },
  };
}

/**
 * Read the live tick profile of the SaucerSwap V2 signal pool (mainnet pool 9 by default).
 * About 6 + (2·wordsEachSide + 1) + #initializedTicks calls (≈420 for pool 9 with one word each side).
 */
export async function readTickProfile(network: NetworkName = 'mainnet', wordsEachSide = 1, opts: ReadTickProfileOptions = {}): Promise<TickProfile> {
  const mode = opts.block ?? 'pinned';
  const block = mode === 'latest' ? undefined : mode === 'pinned' ? (await mirrorFor(network).latestBlock()).number : mode;
  const p = await readTickProfileWith(mirrorTickReader(network, block), wordsEachSide, opts.concurrency ?? 8);
  return { ...p, network, ...(block === undefined ? {} : { block }), calls: p.calls + 6 };
}
