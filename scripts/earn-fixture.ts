/**
 * Dump a real PortfolioMarket at a decision time to JSON (earning-engine test fixture), so engine tests do not
 * need the database. Opens data/liquidityos.db READ-ONLY.
 *   npx tsx scripts/earn-fixture.ts [isoTime=2026-10-15T00:00:00Z] [out=tests/earn/fixtures/tune-20261015.json]
 * DATA DISCIPLINE: only decision times ≥ 2026-10-05 (so the ≈30-day hourly history starts after 2026-09-05).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { HistoricalPortfolioSource } from '../src/earn/source.ts';

const iso = process.argv[2] ?? '2026-10-15T00:00:00Z';
const t = Math.floor(Date.parse(iso) / 1000);
if (!Number.isFinite(t)) throw new Error(`bad time ${iso}`);
if (t < Date.parse('2026-10-05T00:00:00Z') / 1000) throw new Error('decision time must be >= 2026-10-05 (data discipline: hourly history must start after 2026-09-05)');
const out = process.argv[3] ?? `tests/earn/fixtures/tune-${iso.slice(0, 10).replaceAll('-', '')}.json`;

const db = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
const src = new HistoricalPortfolioSource(db, { now: t });
const market = src.portfolioMarketSync(t);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ iso, t, market, diagnostics: src.lastDiagnostics ?? null })}\n`);
const b = market.base;
console.log(
  JSON.stringify(
    {
      out,
      ts: market.ts,
      S: b.S,
      R: market.R,
      lengths: { returns5m: b.returns5m.length, rReturns5m: market.rReturns5m.length, vol9: b.volumes5mUsd.length, v160: b.v1.volumes5mUsd.length, p2vol: market.p2.volumes5mUsd.length, v156vol: market.v156.volumes5mUsd.length, hourly: b.hourlyReturns?.length, rHourly: market.rHourlyReturns?.length },
      p2Incentives: market.p2.incentives,
      v156: { incentives: market.v156.incentives, poolLraw: market.v156.poolLraw, lpSupplyRaw: market.v156.lpSupplyRaw, stakedLpRaw: market.v156.stakedLpRaw },
      p9Incentives: market.p9Incentives,
      v160: market.v160,
      staking: market.stakingAprHbar,
      p2Profile: 'constantLraw' in market.p2.liquidityProfile ? market.p2.liquidityProfile : { n: market.p2.liquidityProfile.S.length },
    },
    null,
    1,
  ),
);
db.close();
