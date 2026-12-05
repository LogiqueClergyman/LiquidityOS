/**
 * Mainnet SaucerSwap pool universe (research/08 §1). Read-only.
 *   npx tsx scripts/research/pools08/universe.ts
 * - all V2 pools (REST list) + DAY candles since the holdout boundary (2026-09-05) for volume/TVL
 * - V2 on-chain: slot0.feeProtocol (LP share), tickSpacing, contract creation time (mirror)
 * - top V1 pairs by TVL + DAY candles
 * Output: data/cache/universe.json
 */
import { Interface } from 'ethers';
import { POOL_V2_ABI } from '../../../src/abi/index.ts';
import { counters, DAY, HOLDOUT_END, NOW, REST, ethCall, fetchCandlesCached, iso, loadCandles, mirrorGet, openCache, politeJson, saveJson } from './lib08.ts';

const pool = new Interface(POOL_V2_ABI);
const db = openCache();
const log = (s: string) => console.log(s);

interface Tok {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  price: string;
  priceUsd: number;
  dueDiligenceComplete: number | boolean;
  isFeeOnTransferToken: number | boolean;
}

function dailyStats(rows: { start_ts: number; volume_usd: number; liquidity_usd: number; close: number }[]) {
  // complete days only (end <= NOW)
  const days = rows.filter((r) => r.start_ts + DAY <= NOW);
  const last = days.slice(-1);
  const last7 = days.slice(-7);
  const sum = (a: typeof days, f: (r: (typeof days)[0]) => number) => a.reduce((s, r) => s + f(r), 0);
  const avg = (a: typeof days, f: (r: (typeof days)[0]) => number) => (a.length ? sum(a, f) / a.length : 0);
  return {
    nDays: days.length,
    vol24h: last.length ? last[0]!.volume_usd : 0,
    vol7dAvg: avg(last7, (r) => r.volume_usd),
    vol90dAvg: avg(days, (r) => r.volume_usd),
    tvl90dAvg: avg(days, (r) => r.liquidity_usd),
    tvlLast: last.length ? last[0]!.liquidity_usd : 0,
    activeDays: days.filter((r) => r.volume_usd > 0).length,
    firstClose: days[0]?.close ?? null,
    lastClose: last[0]?.close ?? null,
  };
}

async function main() {
  const v2 = await politeJson<any[]>(`${REST.mainnet}/v2/pools`);
  const v1 = await politeJson<any[]>(`${REST.mainnet}/pools`);
  log(`V2 pools ${v2.length}, V1 pairs ${v1.length}`);

  const out: any = { generatedAt: iso(NOW), holdoutEnd: iso(HOLDOUT_END), v2: [], v1: [] };

  for (const p of v2) {
    const A: Tok = p.tokenA;
    const B: Tok = p.tokenB;
    const key = `v2:${p.id}`;
    await fetchCandlesCached(db, key, HOLDOUT_END, NOW, 'DAY', 'mainnet');
    const st = dailyStats(loadCandles(db, key, 'DAY', HOLDOUT_END, NOW));
    const c = await mirrorGet('mainnet', `/contracts/${p.contractId}`);
    const evm = c.evm_address as string;
    let feeProtocol = -1;
    let tickSpacing = -1;
    let token0 = '';
    try {
      const s0 = pool.decodeFunctionResult('slot0', await ethCall('mainnet', evm, pool.encodeFunctionData('slot0')));
      feeProtocol = Number(s0[5]);
      tickSpacing = Number(pool.decodeFunctionResult('tickSpacing', await ethCall('mainnet', evm, pool.encodeFunctionData('tickSpacing')))[0]);
      token0 = String(pool.decodeFunctionResult('token0', await ethCall('mainnet', evm, pool.encodeFunctionData('token0')))[0]);
    } catch (e) {
      log(`  slot0 failed for ${key}: ${(e as Error).message.slice(0, 120)}`);
    }
    const p0 = feeProtocol >= 0 ? feeProtocol & 0x0f : -1;
    const p1 = feeProtocol >= 0 ? feeProtocol >> 4 : -1;
    const lpShare0 = p0 === 0 ? 1 : p0 > 0 ? 1 - 1 / p0 : NaN;
    const lpShare1 = p1 === 0 ? 1 : p1 > 0 ? 1 - 1 / p1 : NaN;
    const tvlNow = (Number(p.amountA) / 10 ** A.decimals) * A.priceUsd + (Number(p.amountB) / 10 ** B.decimals) * B.priceUsd;
    const fee = p.fee / 1e6;
    const row = {
      key,
      id: p.id,
      contractId: p.contractId,
      evm,
      createdAt: iso(Math.floor(Number(c.created_timestamp))),
      ageDays: Math.round((NOW - Number(c.created_timestamp)) / DAY),
      tokenA: { id: A.id, symbol: A.symbol, decimals: A.decimals, priceUsd: A.priceUsd, dd: Number(A.dueDiligenceComplete), fot: Number(A.isFeeOnTransferToken) },
      tokenB: { id: B.id, symbol: B.symbol, decimals: B.decimals, priceUsd: B.priceUsd, dd: Number(B.dueDiligenceComplete), fot: Number(B.isFeeOnTransferToken) },
      tokenAIsToken0: token0 ? BigInt(token0) === BigInt('0x' + Number(A.id.split('.')[2]).toString(16)) : null,
      fee,
      tickSpacing,
      feeProtocol,
      lpShare: lpShare0,
      lpShare1,
      inTopPools: p.inTopPools,
      tvlNowUsd: tvlNow,
      tick: p.tickCurrent,
      ...st,
      lpFeeAprPct7d: st.tvl90dAvg > 0 ? ((st.vol7dAvg * fee * lpShare0 * 365) / (st.tvlLast || st.tvl90dAvg)) * 100 : 0,
      lpFeeAprPct90d: st.tvl90dAvg > 0 ? ((st.vol90dAvg * fee * lpShare0 * 365) / st.tvl90dAvg) * 100 : 0,
    };
    out.v2.push(row);
    log(`${key} ${A.symbol}/${B.symbol} fee ${p.fee} tvl $${Math.round(tvlNow)} vol7d $${Math.round(st.vol7dAvg)} vol90d $${Math.round(st.vol90dAvg)} lp ${lpShare0} ts ${tickSpacing} age ${row.ageDays}d`);
  }

  // V1: top pairs by TVL from reserves × priceUsd
  const v1rows = v1
    .map((p) => {
      const A: Tok = p.tokenA;
      const B: Tok = p.tokenB;
      const tvl = (Number(p.tokenReserveA) / 10 ** A.decimals) * (A.priceUsd || 0) + (Number(p.tokenReserveB) / 10 ** B.decimals) * (B.priceUsd || 0);
      return { p, tvl };
    })
    .filter((x) => Number.isFinite(x.tvl))
    .sort((a, b) => b.tvl - a.tvl)
    .slice(0, 40);
  for (const { p, tvl } of v1rows) {
    const A: Tok = p.tokenA;
    const B: Tok = p.tokenB;
    const key = `v1:${p.id}`;
    await fetchCandlesCached(db, key, HOLDOUT_END, NOW, 'DAY', 'mainnet');
    const st = dailyStats(loadCandles(db, key, 'DAY', HOLDOUT_END, NOW));
    const c = await mirrorGet('mainnet', `/contracts/${p.contractId}`);
    const row = {
      key,
      id: p.id,
      contractId: p.contractId,
      evm: c.evm_address,
      createdAt: iso(Math.floor(Number(c.created_timestamp))),
      ageDays: Math.round((NOW - Number(c.created_timestamp)) / DAY),
      lpToken: p.lpToken?.id,
      tokenA: { id: A.id, symbol: A.symbol, decimals: A.decimals, priceUsd: A.priceUsd, dd: Number(A.dueDiligenceComplete), fot: Number(A.isFeeOnTransferToken) },
      tokenB: { id: B.id, symbol: B.symbol, decimals: B.decimals, priceUsd: B.priceUsd, dd: Number(B.dueDiligenceComplete), fot: Number(B.isFeeOnTransferToken) },
      fee: 0.003,
      lpShare: 5 / 6,
      tvlNowUsd: tvl,
      ...st,
      lpFeeAprPct7d: st.tvl90dAvg > 0 ? ((st.vol7dAvg * 0.0025 * 365) / (st.tvlLast || st.tvl90dAvg)) * 100 : 0,
      lpFeeAprPct90d: st.tvl90dAvg > 0 ? ((st.vol90dAvg * 0.0025 * 365) / st.tvl90dAvg) * 100 : 0,
    };
    out.v1.push(row);
    log(`${key} ${A.symbol}/${B.symbol} tvl $${Math.round(tvl)} vol7d $${Math.round(st.vol7dAvg)} vol90d $${Math.round(st.vol90dAvg)} age ${row.ageDays}d`);
  }
  out.requests = counters.requests;
  saveJson('universe.json', out);
  log(`done; requests ${counters.requests}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
