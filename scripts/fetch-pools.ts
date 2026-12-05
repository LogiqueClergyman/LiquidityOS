/**
 * Fetch mainnet history for every pool in config/pools.mainnet.json plus the incentive history (LARI epochs,
 * V1 farm emissions). Resumable and idempotent (safe to re-run; finished chunks are skipped), polite (≤ 5 req/s
 * across all hosts by default). Read-only against mainnet; writes only to data/liquidityos.db (additive tables).
 *
 *   npx tsx scripts/fetch-pools.ts [--from=2026-06-06] [--rps=5] [--state-step-hours=4] [--skip-state]
 *                                  [--swaps=v2:2] [--skip-verify]
 *
 * Stages: verify registry on-chain → FIVEMIN candles (all pools) → V2 swap logs (default pool 2; pool 9 is kept
 * current by scripts/fetch-history.ts) → LARI history (+ CSV cross-check) and live snapshot → V1 farm emission
 * history → V1 reserve/LP snapshots (daily) → V2 pool-2 state grid → summary.
 * NOTE: data before 2026-09-05 is a HOLDOUT window. It is fetched here, but must not be used to tune/analyse
 * returns; this script only reports counts and coverage.
 */
import { fetchCandles, fetchPoolStateV2, fetchSwapsForPool, fetchV1Snapshots, loadCandles, loadV1Snapshots } from '../src/data/history.ts';
import { fetchLariHistory, incentiveCoverage, snapshotLiveLari, syncV1Farm } from '../src/data/incentives.ts';
import { politeStats, setPoliteRps } from '../src/data/polite.ts';
import { POOLS, getPool, tokenUsdAt, v1PoolLrawFromCandleFor, verifyRegistryOnChain } from '../src/data/pools.ts';
import { openDb } from '../src/store/db.ts';

const DAY = 86_400;
const args = process.argv.slice(2);
const arg = (name: string, dflt: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const flag = (name: string) => args.includes(`--${name}`);

const FROM = Math.floor(Date.parse(`${arg('from', '2026-06-06')}T00:00:00Z`) / 1000);
const RPS = Number(arg('rps', '5'));
const STATE_STEP = Number(arg('state-step-hours', '4')) * 3600;
const SWAP_POOLS = arg('swaps', 'v2:2').split(',').filter(Boolean);
const t0 = Date.now();
const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s req ${String(politeStats.requests).padStart(5)}] ${m}`);

async function stage<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const s = Date.now();
  const r0 = politeStats.requests;
  log(`=== ${name}`);
  try {
    const r = await fn();
    log(`=== ${name} done in ${((Date.now() - s) / 1000).toFixed(0)} s, ${politeStats.requests - r0} requests`);
    return r;
  } catch (e) {
    log(`=== ${name} FAILED: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    process.exitCode = 1;
    return undefined;
  }
}

async function main(): Promise<void> {
  setPoliteRps(RPS);
  const db = openDb();
  const now = Math.floor(Date.now() / 1000);
  log(`fetch-pools: ${iso(FROM)} → ${iso(now)}; pools ${POOLS.map((p) => p.key).join(', ')}; ≤ ${RPS} req/s; state step ${STATE_STEP / 3600} h`);

  if (!flag('skip-verify')) {
    const v = await stage('verify registry on-chain', () => verifyRegistryOnChain(log));
    if (!v || v.some((x) => !x.ok)) throw new Error('registry verification failed — refusing to fetch');
  }

  for (const p of POOLS) await stage(`candles ${p.key} ${p.label}`, () => fetchCandles(db, p.key, FROM, now, () => {}));

  for (const key of SWAP_POOLS) {
    let days = 0;
    await stage(`swaps ${key}`, () =>
      fetchSwapsForPool(db, key, FROM, now, {
        concurrency: 4,
        log: (m) => {
          days += 1;
          if (days % 15 === 0) log(m);
        },
      }),
    );
  }

  await stage('LARI history (/v2/rewards + epoch CSV cross-check)', async () => {
    const r = await fetchLariHistory(db, FROM, now, { log });
    for (const w of r.warnings) log(`warning: ${w}`);
    log(`LARI: ${r.epochs} epochs, ${r.exactRows} exact rows, ${r.reconstructedRows} reconstructed rows`);
    const by = new Map<string, typeof r.checks>();
    for (const c of r.checks) {
      const k = `${c.pool} ${c.token === 'HBAR' ? 'HBAR' : 'SAUCE'}`;
      by.set(k, [...(by.get(k) ?? []), c]);
    }
    const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / Math.max(1, a.length);
    const errStats = (errs: number[]) =>
      `mean ${(mean(errs) * 100).toFixed(1)}%, mean |err| ${(mean(errs.map(Math.abs)) * 100).toFixed(1)}%, max |err| ${(Math.max(...errs.map(Math.abs)) * 100).toFixed(1)}%`;
    for (const [k, cs] of by) {
      const blind = cs.map((c) => (c.exact > 0 ? c.blind / c.exact - 1 : NaN)).filter(Number.isFinite);
      const prior = cs.map((c) => (c.exact > 0 ? c.prior / c.exact - 1 : NaN)).filter(Number.isFinite);
      const inBounds = cs.filter((c) => c.exact >= c.lower * 0.999 && c.exact <= c.upper * 1.001).length;
      const width = cs.map((c) => (c.exact > 0 ? (c.upper - c.lower) / c.exact : NaN)).filter(Number.isFinite);
      log(
        `LARI csv check ${k}: ${cs.length} epochs; allocation within hard payout bounds [single, single+multi] in ${inBounds}/${cs.length} (mean width ${(mean(width) * 100).toFixed(0)}% of allocation); ` +
          `reconstruction with previous-epoch weights: ${errStats(prior)}; blind proportional fit: ${errStats(blind)}`,
      );
      for (const c of cs)
        log(
          `   epoch ${c.epoch}: allocation ${c.exact.toFixed(0)}, prior-recon ${c.prior.toFixed(0)} (${((c.prior / c.exact - 1) * 100).toFixed(1)}%), blind ${c.blind.toFixed(0)} (${((c.blind / c.exact - 1) * 100).toFixed(1)}%), ` +
            `bounds [${c.lower.toFixed(0)}, ${c.upper.toFixed(0)}], token paid/budget ${((c.tokenPaid / c.tokenBudget) * 100).toFixed(1)}%`,
        );
    }
    return r;
  });
  await stage('LARI live snapshot', () => snapshotLiveLari(db, log));

  for (const p of POOLS.filter((x) => x.kind === 'V1' && x.farmPid !== undefined)) {
    await stage(`V1 farm history ${p.key} (pid ${p.farmPid})`, () => syncV1Farm(db, p.key, FROM, now, { log }));
  }
  for (const p of POOLS.filter((x) => x.kind === 'V1')) {
    await stage(`V1 reserve/LP snapshots ${p.key} (daily)`, () => fetchV1Snapshots(db, p.key, FROM, now, { stepSec: DAY, log }));
  }
  if (!flag('skip-state')) {
    for (const p of POOLS.filter((x) => x.kind === 'V2' && x.key !== 'v2:9')) {
      await stage(`V2 state grid ${p.key} (${STATE_STEP / 3600} h)`, () => fetchPoolStateV2(db, p.key, FROM, now, { stepSec: STATE_STEP, concurrency: 4, log }));
    }
  }

  // ─── summary: counts and coverage only (no economics) ───
  log('=== summary');
  for (const p of POOLS) {
    const c = db.prepare(`SELECT COUNT(*) n, MIN(start_ts) a, MAX(end_ts) b FROM candles WHERE pool = ? AND interval = 'FIVEMIN' AND start_ts >= ?`).get(p.key, FROM - 300) as { n: number; a: number; b: number };
    const s = db.prepare(`SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM swaps WHERE pool = ? AND ts >= ?`).get(p.key, FROM) as { n: number; a: number; b: number };
    const st = db.prepare(`SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM pool_state_hourly WHERE pool = ? AND ts >= ?`).get(p.key, FROM) as { n: number; a: number; b: number };
    const v1 = db.prepare(`SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM v1_reserves WHERE pool = ? AND ts >= ?`).get(p.key, FROM) as { n: number; a: number; b: number };
    const expected = Math.floor((now - FROM) / 300);
    log(
      `${p.key.padEnd(7)} ${p.label.padEnd(17)} candles ${c.n}/${expected} [${c.a ? iso(c.a) : '-'} → ${c.b ? iso(c.b) : '-'}]` +
        (p.kind === 'V2' ? ` | swaps ${s.n} [${s.a ? iso(Math.floor(s.a)) : '-'} → ${s.b ? iso(Math.floor(s.b)) : '-'}] | state ${st.n} [${st.a ? iso(st.a) : '-'} → ${st.b ? iso(st.b) : '-'}]` : ` | v1 snapshots ${v1.n} [${v1.a ? iso(v1.a) : '-'} → ${v1.b ? iso(v1.b) : '-'}]`),
    );
  }
  for (const c of incentiveCoverage(db)) log(`incentives ${c.pool} ${c.program}: ${c.rows} rows ${iso(c.fromTs)} → ${iso(c.toTs)} quality ${JSON.stringify(c.qualities)}`);
  // data-quality check: candle-TVL approximation of V1 L vs exact √(r0·r1) at the snapshot times
  for (const p of POOLS.filter((x) => x.kind === 'V1')) {
    const snaps = loadV1Snapshots(db, p.key, FROM, now);
    const errs: number[] = [];
    for (const s of snaps) {
      const c = loadCandles(db, p.key, s.ts - 600, s.ts).filter((x) => x.endTs <= s.ts && x.close > 0).at(-1);
      const q = tokenUsdAt(db, p.quoteIndex === 0 ? p.token0.symbol : p.token1.symbol, s.ts);
      if (!c || q === undefined) continue;
      const exact = Math.sqrt(Number(s.reserve0) * Number(s.reserve1));
      errs.push(v1PoolLrawFromCandleFor(getPool(p.key), c, q) / exact - 1);
    }
    errs.sort((a, b) => Math.abs(a) - Math.abs(b));
    if (errs.length) log(`${p.key} candle-TVL L approximation vs reserves: n ${errs.length}, median |err| ${(Math.abs(errs[Math.floor(errs.length / 2)]!) * 100).toFixed(2)}%, max |err| ${(Math.abs(errs.at(-1)!) * 100).toFixed(2)}%`);
  }
  log(`done: ${politeStats.requests} requests in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

main().catch((e) => {
  log(`FATAL ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exit(1);
});
