/**
 * Cheap economics screen (research/08 §2a), holdout-safe (data ≥ 2026-09-05 only). Read-only.
 *   npx tsx scripts/research/pools08/screen.ts
 *
 * Per pool and per UTC day:
 *  - σ_day²: realized variance of the pool price from HOUR candle closes (Σ r_1h²) and from FIVEMIN closes
 *    (if cached) — AMM prices move in stair-steps, so 1h is the primary estimator (research/04 §3.1).
 *  - full-range LVR/day = σ_day²/8 (Milionis et al.; CPMM).
 *  - V2 full-range fee yield/day, EXACT for an always-in-range full-range position, from on-chain
 *    feeGrowthGlobal (already net of protocol fee): with p = token1_raw/token0_raw,
 *        yield = (Δφ0·p + Δφ1) / (2√p),  φi = feeGrowthGlobal_i / 2^128
 *    (a full-range position of raw liquidity L holds L/√p token0 and L√p token1 → value 2L√p in token1;
 *     it earns L·Δφ0 token0 + L·Δφ1 token1; L cancels). Own dilution is ignored (tiny for $2k vs pool L).
 *  - Volume proxy (cross-check): fee·lpShare·volumeUsd / TVL_fullRangeEquivalent, where
 *    TVL_FRE = 2·L_active·√p valued in USD (L_active from slot0-time liquidity()).
 *  - V1 full-range fee yield/day = 0.003·(5/6)·volumeUsd / liquidityUsd (DAY candles).
 * Output: data/cache/screen.json
 */
import { Interface } from 'ethers';
import { POOL_V2_ABI } from '../../../src/abi/index.ts';
import { counters, DAY, HOLDOUT_END, NOW, ethCall, fetchCandlesCached, iso, loadCandles, loadJson, mean, mirrorGet, openCache, quantile, saveJson } from './lib08.ts';

const pool = new Interface(POOL_V2_ABI);
const db = openCache();
const log = (s: string) => console.log(s);
const Q128 = 2n ** 128n;

export const V2_SHORT = [9, 3, 49, 46, 6, 2, 42, 43, 44, 45, 24, 28, 37, 15, 19, 56, 22];
export const V1_SHORT = [160, 156, 487, 180, 1431, 210, 198, 1763, 701];

const dayStart0 = HOLDOUT_END;
const lastDay = Math.floor(NOW / DAY) * DAY; // exclusive end (complete days only)
const days: number[] = [];
for (let d = dayStart0; d < lastDay; d += DAY) days.push(d);

async function blocksForDays(): Promise<Map<number, number>> {
  const cache = loadJson<Record<string, number>>('day-blocks.json', {});
  for (const d of [...days, lastDay]) {
    if (cache[d] !== undefined) continue;
    const r = await mirrorGet('mainnet', `/blocks?timestamp=lte:${d}.000000000&limit=1&order=desc`);
    cache[d] = r.blocks[0].number;
  }
  const { saveJson: sj } = await import('./lib08.ts');
  sj('day-blocks.json', cache);
  return new Map(Object.entries(cache).map(([k, v]) => [Number(k), v]));
}

interface FgSample {
  ts: number;
  block: number;
  fg0: string;
  fg1: string;
  sqrtP: string;
  tick: number;
  L: string;
}

async function feeGrowthSeries(key: string, evm: string, blocks: Map<number, number>): Promise<FgSample[]> {
  const cacheName = `fg-${key.replace(':', '-')}.json`;
  const cache = loadJson<Record<string, FgSample>>(cacheName, {});
  const todo = [...days, lastDay].filter((d) => !cache[d]);
  let cur = 0;
  const worker = async () => {
    for (;;) {
      const d = todo[cur++];
      if (d === undefined) return;
      const block = blocks.get(d)!;
      const call = async (fn: string) => pool.decodeFunctionResult(fn, await ethCall('mainnet', evm, pool.encodeFunctionData(fn), block));
      try {
        const [fg0, fg1, s0, L] = await Promise.all([call('feeGrowthGlobal0X128'), call('feeGrowthGlobal1X128'), call('slot0'), call('liquidity')]);
        cache[d] = { ts: d, block, fg0: String(fg0[0]), fg1: String(fg1[0]), sqrtP: String(s0[0]), tick: Number(s0[1]), L: String(L[0]) };
      } catch (e) {
        log(`  fg ${key} ${iso(d)} failed: ${(e as Error).message.slice(0, 100)}`);
      }
    }
  };
  await Promise.all([worker(), worker()]);
  const { saveJson: sj } = await import('./lib08.ts');
  sj(cacheName, cache);
  return Object.values(cache).sort((a, b) => a.ts - b.ts);
}

function dailyRv(key: string, interval: 'HOUR' | 'FIVEMIN'): Map<number, { rv: number; n: number; zeroShare: number }> {
  const rows = loadCandles(db, key, interval, HOLDOUT_END - 3600, lastDay);
  const out = new Map<number, { rv: number; n: number; zero: number }>();
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!;
    const b = rows[i]!;
    if (!(a.close > 0 && b.close > 0)) continue;
    const d = Math.floor(b.start_ts / DAY) * DAY;
    if (d < HOLDOUT_END) continue;
    const r = Math.log(b.close / a.close);
    const o = out.get(d) ?? { rv: 0, n: 0, zero: 0 };
    o.rv += r * r;
    o.n += 1;
    if (r === 0) o.zero += 1;
    out.set(d, o);
  }
  return new Map([...out].map(([d, o]) => [d, { rv: o.rv, n: o.n, zeroShare: o.zero / Math.max(1, o.n) }]));
}

function summarize(daily: Array<{ fee: number; lvr1h: number; lvr5m?: number }>) {
  const fee = daily.map((d) => d.fee);
  const lvr = daily.map((d) => d.lvr1h);
  const edge = daily.map((d) => d.fee - d.lvr1h);
  const s = (a: number[]) => [...a].sort((x, y) => x - y);
  return {
    days: daily.length,
    feeBpDay: mean(fee) * 1e4,
    lvrBpDay: mean(lvr) * 1e4,
    ratio: mean(fee) / mean(lvr),
    edgeBpDay: mean(edge) * 1e4,
    medianRatio: quantile(s(daily.map((d) => (d.lvr1h > 0 ? d.fee / d.lvr1h : Infinity)).filter(Number.isFinite)), 0.5),
    daysFeeBeatsLvr: daily.filter((d) => d.fee > d.lvr1h).length,
    sigmaDayPct: Math.sqrt(mean(daily.map((d) => d.lvr1h * 8))) * 100,
    sigmaDay5mPct: daily[0]?.lvr5m !== undefined ? Math.sqrt(mean(daily.map((d) => (d.lvr5m ?? 0) * 8))) * 100 : null,
  };
}

async function main() {
  const uni = loadJson<any>('universe.json', null);
  if (!uni) throw new Error('run universe.ts first');
  const blocks = await blocksForDays();
  log(`days ${days.length} (${iso(days[0]!)} .. ${iso(lastDay)}), blocks ready`);
  const out: any = { generatedAt: iso(NOW), window: [iso(HOLDOUT_END), iso(lastDay)], v2: [], v1: [] };

  for (const id of V2_SHORT) {
    const u = uni.v2.find((r: any) => r.id === id);
    const key = `v2:${id}`;
    await fetchCandlesCached(db, key, HOLDOUT_END - DAY, lastDay, 'HOUR');
    const rv1h = dailyRv(key, 'HOUR');
    const rv5m = dailyRv(key, 'FIVEMIN');
    const fg = await feeGrowthSeries(key, u.evm, blocks);
    const dayCandles = new Map(loadCandles(db, key, 'DAY', HOLDOUT_END, lastDay).map((c) => [c.start_ts, c]));
    const daily: any[] = [];
    for (let i = 1; i < fg.length; i++) {
      const a = fg[i - 1]!;
      const b = fg[i]!;
      const d = a.ts;
      const dphi0 = Number(((BigInt(b.fg0) - BigInt(a.fg0)) * 10n ** 18n) / Q128) / 1e18;
      const dphi1 = Number(((BigInt(b.fg1) - BigInt(a.fg1)) * 10n ** 18n) / Q128) / 1e18;
      const sp = (Number(BigInt(a.sqrtP)) / 2 ** 96 + Number(BigInt(b.sqrtP)) / 2 ** 96) / 2; // avg √p over the day (endpoints)
      const p = sp * sp;
      const fee = (dphi0 * p + dphi1) / (2 * sp);
      const rv = rv1h.get(d);
      const r5 = rv5m.get(d);
      const c = dayCandles.get(d);
      // volume proxy: fee·lp·vol / (2·L·√p valued in USD); value 2L√p token1-raw → USD via tokenB/tokenA price
      const Lact = (Number(a.L) + Number(b.L)) / 2;
      const t1 = u.tokenAIsToken0 ? u.tokenB : u.tokenA;
      const vFreUsd = ((2 * Lact * sp) / 10 ** t1.decimals) * t1.priceUsd; // NOTE: uses today's token1 USD price (proxy only)
      daily.push({
        day: iso(d).slice(0, 10),
        fee,
        lvr1h: rv ? rv.rv / 8 : NaN,
        lvr5m: r5 ? r5.rv / 8 : undefined,
        zeroShare1h: rv?.zeroShare,
        volUsd: c?.volume_usd ?? 0,
        tvlUsd: c?.liquidity_usd ?? 0,
        volOverTvl: c && c.liquidity_usd > 0 ? c.volume_usd / c.liquidity_usd : 0,
        feeProxyVol: vFreUsd > 0 && c ? (u.fee * u.lpShare * c.volume_usd) / vFreUsd : NaN,
        Lact,
        tick: a.tick,
      });
    }
    const valid = daily.filter((d) => Number.isFinite(d.lvr1h) && Number.isFinite(d.fee));
    const sum = summarize(valid);
    const row = {
      key,
      pair: `${u.tokenA.symbol}/${u.tokenB.symbol}`,
      fee: u.fee,
      lpShare: u.lpShare,
      tvlNowUsd: u.tvlNowUsd,
      volOverTvlDay: mean(valid.map((d) => d.volOverTvl)),
      volUsdDay: mean(valid.map((d) => d.volUsd)),
      feeProxyVolBpDay: mean(valid.map((d) => d.feeProxyVol).filter(Number.isFinite)) * 1e4,
      ...sum,
      // in-range edge for a centred ±w band ≈ edge_FR × capital-efficiency multiplier (≈ LVR multiplier / 0.125)
      edgeBpDayPm5: sum.edgeBpDay * (5.06 / 0.125),
      edgeBpDayPm10: sum.edgeBpDay * (2.56 / 0.125),
      daily,
    };
    out.v2.push(row);
    log(`${key} ${row.pair} fee ${(u.fee * 100).toFixed(2)}% | FR fee ${sum.feeBpDay.toFixed(2)} bp/d vs LVR ${sum.lvrBpDay.toFixed(2)} bp/d ratio ${sum.ratio.toFixed(2)} σ ${sum.sigmaDayPct.toFixed(2)}% beat ${sum.daysFeeBeatsLvr}/${sum.days} | proxy ${row.feeProxyVolBpDay.toFixed(2)} bp/d`);
  }

  for (const id of V1_SHORT) {
    const u = uni.v1.find((r: any) => r.id === id);
    const key = `v1:${id}`;
    await fetchCandlesCached(db, key, HOLDOUT_END - DAY, lastDay, 'HOUR');
    const rv1h = dailyRv(key, 'HOUR');
    const rv5m = dailyRv(key, 'FIVEMIN');
    const dayCandles = loadCandles(db, key, 'DAY', HOLDOUT_END, lastDay);
    const daily: any[] = [];
    for (const c of dayCandles) {
      const rv = rv1h.get(c.start_ts);
      const r5 = rv5m.get(c.start_ts);
      daily.push({
        day: iso(c.start_ts).slice(0, 10),
        fee: c.liquidity_usd > 0 ? (0.003 * (5 / 6) * c.volume_usd) / c.liquidity_usd : 0,
        lvr1h: rv ? rv.rv / 8 : NaN,
        lvr5m: r5 ? r5.rv / 8 : undefined,
        zeroShare1h: rv?.zeroShare,
        volUsd: c.volume_usd,
        tvlUsd: c.liquidity_usd,
        volOverTvl: c.liquidity_usd > 0 ? c.volume_usd / c.liquidity_usd : 0,
      });
    }
    const valid = daily.filter((d) => Number.isFinite(d.lvr1h));
    const sum = summarize(valid);
    const row = { key, pair: `${u.tokenA.symbol}/${u.tokenB.symbol}`, fee: 0.003, lpShare: 5 / 6, tvlNowUsd: u.tvlNowUsd, volOverTvlDay: mean(valid.map((d) => d.volOverTvl)), volUsdDay: mean(valid.map((d) => d.volUsd)), ...sum, daily };
    out.v1.push(row);
    log(`${key} ${row.pair} | FR fee ${sum.feeBpDay.toFixed(2)} bp/d vs LVR ${sum.lvrBpDay.toFixed(2)} bp/d ratio ${sum.ratio.toFixed(2)} σ ${sum.sigmaDayPct.toFixed(2)}% beat ${sum.daysFeeBeatsLvr}/${sum.days}`);
  }
  out.requests = counters.requests;
  saveJson('screen.json', out);
  log(`done; requests ${counters.requests}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
