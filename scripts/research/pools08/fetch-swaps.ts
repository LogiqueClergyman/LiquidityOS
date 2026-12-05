/**
 * Fetch V2 Swap logs (mirror node) for the faithful-scan pools, 2026-09-05 → last complete day. Resumable.
 *   MIRROR_MIN_MS=400 npx tsx scripts/research/pools08/fetch-swaps.ts 3 49 6 2 24
 */
import { DAY, HOLDOUT_END, NOW, counters, fetchSwapsCached, loadJson, openCache } from './lib08.ts';
const uni = loadJson<any>('universe.json', null);
const db = openCache();
const lastDay = Math.floor(NOW / DAY) * DAY;
const t0 = Date.now();
for (const id of process.argv.slice(2).map(Number)) {
  const u = uni.v2.find((r: any) => r.id === id);
  const r = await fetchSwapsCached(db, `v2:${id}`, u.contractId, HOLDOUT_END, lastDay, (s) => { if (/-0[159]T|-(1|2)[05]/.test(s) || true) process.stdout.write(s + '\n'); });
  console.log(`DONE v2:${id} ${u.tokenA.symbol}/${u.tokenB.symbol}: +${r.swaps} swaps, ${r.pages} pages, total requests ${counters.requests}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
