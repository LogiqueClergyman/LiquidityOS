/**
 * Read-only smoke test of the market-input builders.
 *   - LiveDataSource.market(now): mainnet mirror + SaucerSwap REST + Chainlink (candles cached in a
 *     private in-memory DB, so the project DB is not written).
 *   - HistoricalDataSource.market(now − 1 day): data/liquidityos.db opened READ-ONLY.
 * Usage: npx tsx scripts/market-smoke.ts [--no-live] [--no-hist]
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/config/env.ts';
import type { MarketInputs } from '../src/engine/contract.ts';
import { HistoricalDataSource, LiveDataSource } from '../src/data/source.ts';
import { liquidityAt } from '../src/data/tickProfile.ts';

function std(xs: readonly number[]): number {
  if (xs.length < 2) return Number.NaN;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

function summarize(label: string, m: MarketInputs): void {
  const lp = m.liquidityProfile;
  const hr = m.hourlyReturns ?? [];
  console.log(`\n== ${label} @ ${new Date(m.ts * 1000).toISOString()} ==`);
  console.log(`S = ${m.S.toFixed(6)} USD/HBAR${m.oracleS !== undefined ? `, oracleS = ${m.oracleS.toFixed(6)} (Δ ${pct(m.S / m.oracleS - 1)})` : ', oracleS n/a'}`);
  console.log(
    `returns5m n=${m.returns5m.length}  σ5m=${pct(std(m.returns5m))}  σ24h(5m)=${pct(std(m.returns5m) * Math.sqrt(288))}  ` +
      `σ24h(1h, n=${hr.length})=${pct(std(hr) * Math.sqrt(24))}`,
  );
  console.log(
    `volumes5mUsd n=${m.volumes5mUsd.length}  7d total $${sum(m.volumes5mUsd).toFixed(0)} (≈$${(sum(m.volumes5mUsd) / 7).toFixed(0)}/day)  ` +
      `last 24h $${sum(m.volumes5mUsd.slice(-288)).toFixed(0)}`,
  );
  if ('constantLraw' in lp) console.log(`liquidityProfile: constant Lraw=${lp.constantLraw.toExponential(3)}`);
  else {
    const near = [0.98, 0.995, 1, 1.005, 1.02].map((f) => `${f}:${liquidityAt(lp, m.S * f).toExponential(2)}`).join(' ');
    console.log(
      `liquidityProfile: ${lp.S.length} steps, S∈[${lp.S[0]?.toFixed(5)}, ${lp.S[lp.S.length - 1]?.toFixed(5)}], ` +
        `L(S)=${liquidityAt(lp, m.S).toExponential(3)}, max=${Math.max(...lp.Lraw).toExponential(2)}; L at S×{${near}}`,
    );
  }
  console.log(`fee ${m.feeRate} lpShare ${m.lpShare}`);
  console.log(
    `v1: poolLraw=${m.v1.poolLraw.toExponential(4)} (L_human=${(m.v1.poolLraw / 1e7).toFixed(0)}, TVL≈$${((2 * m.v1.poolLraw * Math.sqrt(m.S)) / 1e7).toFixed(0)}), ` +
      `volumes n=${m.v1.volumes5mUsd.length} 7d $${sum(m.v1.volumes5mUsd).toFixed(0)}, fee ${m.v1.feeRate} lpShare ${m.v1.lpShare.toFixed(4)}`,
  );
  const bad = [...m.returns5m, ...hr, ...m.volumes5mUsd, ...m.v1.volumes5mUsd].filter((x) => !Number.isFinite(x)).length;
  if (bad) console.log(`WARNING: ${bad} non-finite values`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const now = Date.now() / 1000;

  if (!args.includes('--no-live')) {
    const live = new LiveDataSource(undefined, { log: (msg) => (msg.startsWith('candles') ? undefined : console.log(msg)) });
    const t0 = Date.now();
    const m = await live.market(live.now());
    summarize(`LIVE (${((Date.now() - t0) / 1000).toFixed(1)}s incl. 31d candle fetch + tick profile)`, m);
    const d = live.lastDiagnostics;
    if (d) {
      console.log(`pool tick ${d.poolTick}, active L ${d.poolLiquidity.toExponential(3)}, oracle updatedAt ${d.oracleUpdatedAt ? new Date(d.oracleUpdatedAt * 1000).toISOString() : 'n/a'}`);
      console.log(
        `profile source ${d.profileSource}` +
          (d.profile
            ? `: ${d.profile.initializedTicks} initialized ticks, ${d.profile.calls} calls in ${(d.profile.durationMs / 1000).toFixed(1)}s, ` +
              `block ${d.profile.block ?? 'latest'}, scan S∈[${d.profile.SMin.toFixed(5)}, ${d.profile.SMax.toFixed(5)}], warnings ${d.profile.warnings.length}`
            : ''),
      );
      if (d.v1PoolLrawFromCandle !== undefined) {
        console.log(`v1 L check: reserves ${m.v1.poolLraw.toExponential(4)} vs candle-TVL approx ${d.v1PoolLrawFromCandle.toExponential(4)} (${pct(d.v1PoolLrawFromCandle / m.v1.poolLraw - 1)})`);
      }
      for (const w of d.warnings) console.log(`warning: ${w}`);
    }
  }

  if (!args.includes('--no-hist')) {
    const file = resolve(ROOT, 'data', 'liquidityos.db');
    if (!existsSync(file)) {
      console.log(`\n(no ${file}; skipping historical)`);
      return;
    }
    const db = new Database(file, { readonly: true, fileMustExist: true });
    const t = Math.floor(now - 86_400);
    const hist = new HistoricalDataSource(db, { now: t });
    const t0 = Date.now();
    const m = await hist.market(t);
    const loadMs = Date.now() - t0;
    const t1 = Date.now();
    for (let k = 1; k <= 20; k += 1) hist.marketSync(t - k * 300);
    summarize(`HISTORICAL t = now − 1d (first call ${(loadMs / 1000).toFixed(1)}s incl. index load; then ${((Date.now() - t1) / 20).toFixed(1)} ms/call)`, m);
    const sw = await hist.swapsBetween(t - 3600, t);
    console.log(`swapsBetween(t−1h, t): ${sw.length} swaps; v1VolumesBetween(t−1h, t): ${(await hist.v1VolumesBetween(t - 3600, t)).length} slots`);
    db.close();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
