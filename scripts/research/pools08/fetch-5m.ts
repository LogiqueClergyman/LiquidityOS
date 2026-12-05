/** FIVEMIN candles (2-day chunks) for given pool keys since the holdout boundary; logs timing for the data plan. */
import { DAY, HOLDOUT_END, NOW, counters, fetchCandlesCached, openCache } from './lib08.ts';
const db = openCache();
const lastDay = Math.floor(NOW / DAY) * DAY;
for (const key of process.argv.slice(2)) {
  const t = Date.now();
  const before = counters.requests;
  const n = await fetchCandlesCached(db, key, HOLDOUT_END, lastDay, 'FIVEMIN');
  console.log(`${key}: ${n} rows, ${counters.requests - before} requests, ${((Date.now() - t) / 1000).toFixed(0)} s (${((Date.now() - t) / 1000 / Math.max(1, counters.requests - before)).toFixed(2)} s/request)`);
}
