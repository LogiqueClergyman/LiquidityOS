/**
 * Fetch and cache mainnet history for the replay (resumable; safe to re-run).
 * Usage: npm run history:fetch -- [days=90] [--skip-hourly]
 */
import { env } from '../src/config/env.ts';
import { fetchCandles, fetchHourlyState, fetchSwaps } from '../src/data/history.ts';
import { openDb } from '../src/store/db.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const days = Number(args.find((a) => /^\d+$/.test(a)) ?? env().REPLAY_DAYS);
  const skipHourly = args.includes('--skip-hourly');
  const db = openDb();
  const now = Math.floor(Date.now() / 1000);
  const from = Math.floor((now - days * 86_400) / 86_400) * 86_400; // align to UTC midnight
  const t0 = Date.now();
  console.log(`Fetching ${days} days of mainnet history from ${new Date(from * 1000).toISOString()}`);

  const c9 = await fetchCandles(db, 'v2:9', from, now);
  const c160 = await fetchCandles(db, 'v1:160', from, now);
  console.log(`candles stored: pool9=${c9} pool160=${c160} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  const s = await fetchSwaps(db, from, now, 8);
  console.log(`swap logs fetched: ${s} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  if (!skipHourly) {
    const h = await fetchHourlyState(db, from, now);
    console.log(`hourly states fetched: ${h} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }

  const counts = db
    .prepare(`SELECT (SELECT COUNT(*) FROM candles) c, (SELECT COUNT(*) FROM swaps) s, (SELECT COUNT(*) FROM pool_state_hourly) h,
              (SELECT MIN(ts) FROM swaps) s0, (SELECT MAX(ts) FROM swaps) s1`)
    .get() as Record<string, number>;
  console.log('DB totals:', counts);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
