/**
 * research/16 — REALIZED rolling 7-day outcomes of the farmer and static pool-2 baselines on DEV data, valued with
 * the EXISTING earning ledger (src/replay/baselines-earn.ts computeEarnBaselines: real swaps, LARI per in-range second,
 * engine costs). One window per day at 00:00 UTC; also the backtest_rule runtime measurement.
 *   npx tsx scripts/research/quant16/realized.ts <firstIdx> <lastIdx> [days=7]
 * Output: data/cache/quant16/realized-<days>d-<first>-<last>.jsonl
 */
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { computeEarnBaselines, EARN_BASELINE_SOURCE_OPTIONS } from '../../../src/replay/baselines-earn.ts';
import { HistoricalPortfolioSource } from '../../../src/earn/source.ts';
import { DAY, DEV_START, TUNE_START, DEV_END, openDb, assertDev, iso } from './lib.ts';

const first = Number(process.argv[2] ?? 0);
const last = Number(process.argv[3] ?? 0);
const days = Number(process.argv[4] ?? 7);
const fraction = Number(process.argv[5] ?? 0.25);
mkdirSync('data/cache/quant16', { recursive: true });
const out = fraction === 0.25 ? `data/cache/quant16/realized-${days}d-${first}-${last}.jsonl` : `data/cache/quant16/realizedF${Math.round(fraction * 100)}-${days}d-${first}-${last}.jsonl`;
writeFileSync(out, '');
const db = openDb();

for (let k = first; k <= last; k++) {
  const start = TUNE_START + k * DAY;
  const end = start + days * DAY;
  if (end > DEV_END) break;
  assertDev(start - 7 * DAY, 'window history');
  const source = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, minDataTs: DEV_START, now: start });
  const t0 = performance.now();
  const run = computeEarnBaselines({ source, start, end, only: ['hold', 'idle_staked', 'static_p2_w1', 'static_p2_w2', 'farmer_p2_w1'], markSec: 3600, shDeployFraction: fraction });
  const ms = performance.now() - t0;
  const rec: Record<string, unknown> = { k, start, end, S0: run.S0, R0: run.R0, nav0: run.initialNavUsd, ms, fraction };
  for (const r of run.results) {
    const pts = r.points.filter((p, i, a) => i === a.length - 1 || a[i + 1]?.ts !== p.ts); // drop pre-action duplicates
    const exc = pts.map((p) => p.navUsd - p.holdNavUsd);
    const daily: number[] = [];
    for (let d = 1; d <= days; d++) {
      const p = pts.find((x) => x.ts === start + d * DAY);
      daily.push(p ? p.navUsd - p.holdNavUsd : NaN);
    }
    const m = r.metrics;
    rec[r.name] = {
      excess: exc[exc.length - 1],
      daily,
      minExcess: Math.min(...exc),
      fees: m.attribution.feesUsd,
      inc: m.attribution.incentivesUsd,
      staking: m.attribution.stakingUsd,
      costs: m.attribution.costsUsd,
      price: m.attribution.priceEffectUsd,
      recenters: r.recenters,
      entryCost: r.entryCostUsd,
      R1: pts[pts.length - 1]?.R,
      S1: pts[pts.length - 1]?.S,
    };
  }
  appendFileSync(out, JSON.stringify(rec) + '\n');
  const f = rec.farmer_p2_w1 as { excess: number; recenters: number };
  const s = rec.static_p2_w1 as { excess: number };
  console.log(`${k} ${iso(start)} ${(ms / 1000).toFixed(1)}s farmer ${f.excess.toFixed(2)} (${f.recenters} rc) static ${s.excess.toFixed(2)}`);
}
