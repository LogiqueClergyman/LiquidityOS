/** p6: HBARX secondary-market premium/discount on SaucerSwap V2 pool 3 (HBARX/HBAR 0.15%) vs the Stader redemption rate.
 * HOUR candles from the SaucerSwap REST API for the DEV window, rate interpolated from p4's daily getExchangeRate. */
import { cachedGet, loadJson, saveJson, DEV_START, iso, requestCount } from './lib11.ts';

type Candle = { timestampSeconds: number; open: number; high: number; low: number; close: number; volumeUsd?: number; volume?: string };
const now = Math.floor(Date.now() / 1000);
const all: Candle[] = [];
for (let from = DEV_START; from < now; from += 30 * 86400) {
  const to = Math.min(now, from + 30 * 86400);
  const c = await cachedGet<Candle[]>(`ss-pool3-hour-${from}.json`, `https://api.saucerswap.finance/v2/pools/conversionRates/3?interval=HOUR&from=${from}&to=${to}&inverted=false`);
  all.push(...c);
}
const daily = loadJson<Array<{ ts: number; rate: number; pool3Price: number }>>('stader-daily.json')!;
const rateAt = (t: number) => {
  if (t <= daily[0]!.ts) return daily[0]!.rate;
  for (let i = 0; i < daily.length - 1; i++) {
    const a = daily[i]!, b = daily[i + 1]!;
    if (t >= a.ts && t <= b.ts) return a.rate + ((b.rate - a.rate) * (t - a.ts)) / (b.ts - a.ts);
  }
  const a = daily[daily.length - 2]!, b = daily[daily.length - 1]!;
  return b.rate + ((b.rate - a.rate) * (t - b.ts)) / (b.ts - a.ts);
};
const seen = new Set<number>();
const rows = all
  .filter((c) => c.timestampSeconds >= DEV_START && !seen.has(c.timestampSeconds) && seen.add(c.timestampSeconds))
  .sort((a, b) => a.timestampSeconds - b.timestampSeconds)
  .map((c) => {
    const r = rateAt(c.timestampSeconds + 3600);
    // REST candles for pool 3 are HBARX per HBAR (inverted); 'high'/'low' already refer to the HBAR-per-HBARX extremes after inversion.
    const close = 1 / c.close, pHigh = 1 / Math.min(c.high, c.low), pLow = 1 / Math.max(c.high, c.low);
    return { t: c.timestampSeconds, close, low: pLow, high: pHigh, rate: r, premClose: (close / r - 1) * 100, premLow: (pLow / r - 1) * 100, premHigh: (pHigh / r - 1) * 100, vol: c.volumeUsd ?? null };
  });
console.log('sample candle', all[0], 'n', rows.length);
const q = (a: number[], p: number) => a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))]!;
const pc = rows.map((r) => r.premClose);
const pl = rows.map((r) => r.premLow);
const ph = rows.map((r) => r.premHigh);
const FEE = 0.15;
// Buy-on-pool then unstake (1-day delay): edge = -prem - fee (in %), before gas. Stake then sell on pool: edge = prem - fee.
const buyEdge = pl.map((p) => -p - FEE);
const sellEdge = ph.map((p) => p - FEE);
const summary = {
  hours: rows.length,
  premiumClosePct: { p5: q(pc, 0.05), p25: q(pc, 0.25), median: q(pc, 0.5), p75: q(pc, 0.75), p95: q(pc, 0.95), min: Math.min(...pc), max: Math.max(...pc) },
  premiumLowPct: { min: Math.min(...pl), p5: q(pl, 0.05), median: q(pl, 0.5) },
  premiumHighPct: { max: Math.max(...ph), p95: q(ph, 0.95), median: q(ph, 0.5) },
  hoursBuyAndUnstakeEdgeOver: { '0bp': buyEdge.filter((e) => e > 0).length, '5bp': buyEdge.filter((e) => e > 0.05).length, '10bp': buyEdge.filter((e) => e > 0.1).length, '20bp': buyEdge.filter((e) => e > 0.2).length },
  hoursStakeAndSellEdgeOver0: sellEdge.filter((e) => e > 0).length,
  bestBuyEdgePct: Math.max(...buyEdge),
  note: 'premium = pool price / Stader redemption rate - 1. Edges ignore gas (~2-3 HBAR per round trip) and the 1-day unbonding (HBARX keeps accruing ~1.6 bp/day meanwhile).',
};
console.log(JSON.stringify(summary, null, 1));
saveJson('hbarx-premium-hourly.json', { summary, rows });
console.log('requests', requestCount, iso(rows[0]!.t), iso(rows[rows.length - 1]!.t));
