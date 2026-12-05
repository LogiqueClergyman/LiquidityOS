import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { AbiCoder } from 'ethers';
import { describe, expect, it } from 'vitest';
import { MAINNET, SWAP_TOPIC0 } from '../../src/config/constants.ts';
import {
  POOL160,
  POOL9,
  decodeSwapLog,
  fetchCandles,
  fetchSwapsForPool,
  loadSwaps,
  loadSwapsForPool,
} from '../../src/data/history.ts';
import {
  MASTERCHEF,
  POOLS,
  POOLS_JSON_PATH,
  TOKENS,
  V2_TICK_SPACING,
  baseToken,
  getPool,
  lScale,
  longZeroEvm,
  lpShareFromFeeProtocol0,
  pRawFromS,
  pRawFromSqrtPriceX96,
  parseRegistry,
  quoteToken,
  sFromCandleClose,
  sFromPRaw,
  sFromSqrtPriceX96For,
  sFromTick,
  sqrtPriceX96FromPRaw,
  tickFromS,
  token1PerToken0,
  tokenUsdAt,
  v1PoolLrawFromCandleFor,
} from '../../src/data/pools.ts';
import { POOL160_FEE_RATE, POOL160_LP_SHARE, POOL9_FEE_RATE, POOL9_LP_SHARE, POOL9_TICK_SPACING, sFromSqrtPriceX96, v1PoolLrawFromCandle } from '../../src/data/source.ts';
import { migrate, type DB } from '../../src/store/db.ts';
import type { Candle } from '../../src/types.ts';

const newDb = (): DB => {
  const db = new Database(':memory:');
  migrate(db);
  return db;
};
const coder = AbiCoder.defaultAbiCoder();
const Q96 = 2n ** 96n;

describe('pool registry (config/pools.mainnet.json)', () => {
  it('contains the four pools with well-formed ids and long-zero token addresses', () => {
    expect(POOLS.map((p) => p.key)).toEqual(['v2:9', 'v1:160', 'v2:2', 'v1:156']);
    for (const p of POOLS) {
      expect(p.contractId).toMatch(/^0\.0\.\d+$/);
      expect(p.evm).toMatch(/^0x[0-9a-f]{40}$/);
      expect(p.key).toBe(`${p.kind === 'V2' ? 'v2' : 'v1'}:${p.restId}`);
      for (const t of [p.token0, p.token1]) expect(t.evm).toBe(longZeroEvm(t.id));
      // Uniswap ordering: token0 has the lower address
      expect(BigInt(p.token0.evm) < BigInt(p.token1.evm)).toBe(true);
    }
    expect(MASTERCHEF.evm).toBe(longZeroEvm(MASTERCHEF.id));
  });

  it('has the verified decimals and mainnet orientation', () => {
    expect(TOKENS.USDC).toMatchObject({ id: '0.0.456858', decimals: 6 });
    expect(TOKENS.WHBAR).toMatchObject({ id: '0.0.1456986', decimals: 8, display: 'HBAR' });
    expect(TOKENS.SAUCE).toMatchObject({ id: '0.0.731861', decimals: 6, evm: '0x00000000000000000000000000000000000b2ad5' });
    const p2 = getPool('v2:2');
    expect([p2.token0.symbol, p2.token1.symbol, p2.contractId]).toEqual(['SAUCE', 'WHBAR', '0.0.3951117']);
    expect(quoteToken(p2).symbol).toBe('WHBAR'); // S = HBAR per SAUCE
    expect(baseToken(p2).symbol).toBe('SAUCE');
    const p156 = getPool('v1:156');
    expect([p156.token0.symbol, p156.token1.symbol, p156.contractId, p156.lpToken, p156.farmPid]).toEqual(['SAUCE', 'WHBAR', '0.0.1461945', '0.0.1461946', 29]);
    const p9 = getPool('v2:9');
    expect(quoteToken(p9).symbol).toBe('USDC'); // S = USD per HBAR
  });

  it('fee, tick spacing and LP share are mutually consistent and match the legacy pool-9/160 constants', () => {
    for (const p of POOLS.filter((x) => x.kind === 'V2')) {
      expect(p.feeRate).toBeCloseTo(p.feeTier! / 1e6, 12);
      expect(V2_TICK_SPACING[p.feeTier!]).toBe(p.tickSpacing);
      expect(p.lpShare).toBeCloseTo(lpShareFromFeeProtocol0(p.feeProtocol!), 12);
    }
    const p9 = getPool(POOL9);
    expect([p9.feeRate, p9.lpShare, p9.tickSpacing, p9.contractId, p9.evm, p9.feeTier]).toEqual([
      POOL9_FEE_RATE,
      POOL9_LP_SHARE,
      POOL9_TICK_SPACING,
      MAINNET.saucer.v2.pool.id,
      MAINNET.saucer.v2.pool.evm,
      MAINNET.saucer.v2.pool.fee,
    ]);
    const p160 = getPool(POOL160);
    expect([p160.feeRate, p160.lpShare, p160.contractId]).toEqual([POOL160_FEE_RATE, POOL160_LP_SHARE, MAINNET.saucer.v1.pair.id]);
    expect(getPool('v2:2')).toMatchObject({ feeTier: 3000, tickSpacing: 60, feeProtocol: 0x66 });
    expect(getPool('v2:2').lpShare).toBeCloseTo(5 / 6, 12);
    expect(() => getPool('v2:6')).toThrow(/unknown pool/);
  });

  it('parseRegistry rejects inconsistent documents', () => {
    const doc = JSON.parse(readFileSync(POOLS_JSON_PATH, 'utf8'));
    const flipped = structuredClone(doc);
    flipped.pools[2].token0 = 'WHBAR';
    flipped.pools[2].token1 = 'SAUCE';
    expect(() => parseRegistry(flipped)).toThrow(/token0 must sort below token1/);
    const badShare = structuredClone(doc);
    badShare.pools[2].lpShare = 0.75;
    expect(() => parseRegistry(badShare)).toThrow(/lpShare/);
    const badDec = structuredClone(doc);
    badDec.tokens.SAUCE.evm = '0x00000000000000000000000000000000000b2ad6';
    expect(() => parseRegistry(badDec)).toThrow(/long-zero/);
    const badSpacing = structuredClone(doc);
    badSpacing.pools[0].tickSpacing = 60;
    expect(() => parseRegistry(badSpacing)).toThrow(/tickSpacing/);
  });
});

describe('orientation helpers', () => {
  const p2 = getPool('v2:2');
  const p9 = getPool('v2:9');

  it('pool-9 S equals the legacy USD-per-HBAR conversion', () => {
    for (const S of [0.03, 0.0445, 0.08]) {
      const sp = sqrtPriceX96FromPRaw(pRawFromS(p9, S));
      expect(sFromSqrtPriceX96For(p9, sp)).toBeCloseTo(sFromSqrtPriceX96(sp), 12);
      expect(sFromSqrtPriceX96For(p9, sp)).toBeCloseTo(S, 10);
      expect(sFromCandleClose(p9, 1 / S)).toBeCloseTo(S, 12); // close = HBAR per USDC
    }
  });

  it('decodes a pool-2 Swap log and converts HBAR-per-SAUCE ↔ SAUCE-per-HBAR (round trip)', () => {
    // 1,000 SAUCE in → 160 HBAR out at 0.16 HBAR/SAUCE: p_raw = 0.16 · 10^(8−6) = 16 → sqrtPriceX96 = 4·2^96
    const sqrtPriceX96 = 4n * Q96;
    const tick = Math.floor(Math.log(16) / Math.log(1.0001));
    const data = coder.encode(['int256', 'int256', 'uint160', 'uint128', 'int24'], [1_000_000_000n, -16_000_000_000n, sqrtPriceX96, 651_000_000_000_000n, tick]);
    const s = decodeSwapLog({ data, index: 3, timestamp: '1796400000.123456789', transaction_hash: '0xabc', block_number: 99, topics: [SWAP_TOPIC0] });
    expect(s).toMatchObject({ amount0: '1000000000', amount1: '-16000000000', sqrtPriceX96: sqrtPriceX96.toString(), liquidity: '651000000000000', tick, block: 99, logIndex: 3 });
    expect(s.ts).toBeCloseTo(1796400000.123456789, 5);

    const pRaw = pRawFromSqrtPriceX96(s.sqrtPriceX96);
    expect(pRaw).toBeCloseTo(16, 12);
    const hbarPerSauce = sFromSqrtPriceX96For(p2, s.sqrtPriceX96);
    expect(hbarPerSauce).toBeCloseTo(0.16, 12);
    expect(token1PerToken0(p2, pRaw)).toBeCloseTo(0.16, 12); // = REST candle close orientation
    expect(sFromCandleClose(p2, 0.16)).toBeCloseTo(0.16, 12);
    const saucePerHbar = 1 / hbarPerSauce;
    expect(saucePerHbar).toBeCloseTo(6.25, 10);
    // back: SAUCE-per-HBAR → HBAR-per-SAUCE → p_raw → sqrtPriceX96
    expect(pRawFromS(p2, 1 / saucePerHbar)).toBeCloseTo(16, 10);
    expect(sqrtPriceX96FromPRaw(pRawFromS(p2, 1 / saucePerHbar))).toBe(sqrtPriceX96);
    // the swap's own execution price agrees (human units: 160 HBAR / 1000 SAUCE)
    const sauceIn = Number(s.amount0) / 10 ** p2.token0.decimals;
    const hbarOut = -Number(s.amount1) / 10 ** p2.token1.decimals;
    expect(hbarOut / sauceIn).toBeCloseTo(hbarPerSauce, 12);
    // ticks: S rises with tick when the quote is token1
    expect(Math.floor(tickFromS(p2, hbarPerSauce))).toBe(tick);
    expect(sFromTick(p2, tick + 1)).toBeGreaterThan(sFromTick(p2, tick));
    expect(sFromTick(p2, tick) / hbarPerSauce).toBeGreaterThan(0.9999);
    expect(sFromTick(p2, tick) / hbarPerSauce).toBeLessThanOrEqual(1);
    // quote = token0 (pool 9): S falls as tick rises
    expect(sFromTick(p9, 77_000)).toBeLessThan(sFromTick(p9, 76_000));
    expect(sFromPRaw(p2, 16)).toBeCloseTo(0.16, 12);
    expect(lScale(p2)).toBe(1e7);
  });
});

describe('V1 liquidity from candles', () => {
  it('reduces to v1PoolLrawFromCandle for pool 160 and uses the quote USD price for pair 156', () => {
    const c: Candle = { startTs: 0, endTs: 300, open: 21.47, high: 21.47, low: 21.47, close: 21.47, volumeUsd: 0, liquidityUsd: 375_144 };
    expect(v1PoolLrawFromCandleFor(getPool('v1:160'), c, 1)).toBeCloseTo(v1PoolLrawFromCandle(c), 0);
    // pair 156: x SAUCE, y HBAR, P = y/x HBAR per SAUCE; TVL_usd = 2·y·hbarUsd; L_raw = √(x·1e6 · y·1e8)
    const x = 32_942_409.965133;
    const y = 5_243_027.51538158;
    const hbarUsd = 0.0445;
    const c156 = { close: y / x, liquidityUsd: 2 * y * hbarUsd };
    expect(v1PoolLrawFromCandleFor(getPool('v1:156'), c156, hbarUsd) / Math.sqrt(x * 1e6 * y * 1e8)).toBeCloseTo(1, 10);
  });
});

describe('USD routes', () => {
  it('prices HBAR via pool 9 and SAUCE via pool 2 × HBAR, without lookahead', () => {
    const db = newDb();
    const ins = db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, 0, 0)`);
    ins.run('v2:9', 1000, 1300, 20, 20, 20, 20); // 20 HBAR per USDC → HBAR = $0.05
    ins.run('v2:9', 1300, 1600, 25, 25, 25, 25); // not yet closed at t = 1500
    ins.run('v2:2', 1000, 1300, 0.16, 0.16, 0.16, 0.16); // 0.16 HBAR per SAUCE
    expect(tokenUsdAt(db, 'USDC', 1500)).toBe(1);
    expect(tokenUsdAt(db, 'WHBAR', 1500)).toBeCloseTo(0.05, 12);
    expect(tokenUsdAt(db, 'SAUCE', 1500)).toBeCloseTo(0.008, 12);
    expect(tokenUsdAt(db, 'WHBAR', 1600)).toBeCloseTo(0.04, 12);
    expect(tokenUsdAt(db, 'WHBAR', 1299)).toBeUndefined();
    expect(tokenUsdAt(db, 'SAUCE', 1300 + 7 * 3600)).toBeUndefined(); // stale beyond 6 h
  });
});

describe('multi-pool swaps table', () => {
  it('loadSwapsForPool separates pools and loadSwaps still means pool 9', () => {
    const db = newDb();
    const ins = db.prepare(`INSERT INTO swaps (pool, ts, block, tx_hash, log_index, amount0, amount1, sqrt_price_x96, liquidity, tick) VALUES (?, ?, 1, ?, ?, '1', '-1', ?, '1', 0)`);
    ins.run('v2:9', 100, '0x1', 0, (Q96 * 10n).toString());
    ins.run('v2:2', 101, '0x2', 0, (Q96 * 4n).toString());
    ins.run('v2:2', 102, '0x3', 1, (Q96 * 4n).toString());
    expect(loadSwaps(db, 0, 1000).map((s) => s.txHash)).toEqual(['0x1']);
    expect(loadSwapsForPool(db, 'v2:2', 0, 1000).map((s) => s.txHash)).toEqual(['0x2', '0x3']);
    expect(loadSwapsForPool(db, 'v2:2', 102, 1000)).toHaveLength(1);
  });

  it('fetchers refuse unregistered or wrong-kind pools before any network call', async () => {
    const db = newDb();
    await expect(fetchCandles(db, 'v2:999', 0, 1, () => {})).rejects.toThrow(/unknown pool/);
    await expect(fetchSwapsForPool(db, 'v1:156', 0, 1)).rejects.toThrow(/not a V2 pool/);
  });
});
