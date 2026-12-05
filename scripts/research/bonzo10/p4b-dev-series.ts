/**
 * Probe 4b (faster replacement of p4): DEV-window (2026-09-05 → 2026-12-05) daily reserve state on mainnet
 * Bonzo Lend via historical eth_call at the first block of each UTC day: paused() + DataProvider.getReserveData
 * for USDC, WHBAR, SAUCE, XSAUCE, HBARX (liquidityIndex, rates, available liquidity, debt).
 * 4 workers, resumable per-day cache. NEVER reads blocks before 2026-09-05 (holdout).
 */
import { readFileSync } from 'node:fs';
import { BONZO, POOL_ABI, DP_ABI, reader, rayToNum, saveJson, loadJson } from './lib10.ts';

const HOLDOUT_END = Date.parse('2026-09-05T00:00:00Z') / 1000;
const dayBlocks = JSON.parse(readFileSync('data/cache/pools08/day-blocks.json', 'utf8')) as Record<string, number>;
const days = Object.entries(dayBlocks)
  .map(([ts, b]) => ({ ts: Number(ts), block: b }))
  .filter((d) => d.ts >= HOLDOUT_END)
  .sort((a, b) => a.ts - b.ts);
export const ASSETS: Record<string, { addr: string; dec: number }> = {
  USDC: { addr: '0x000000000000000000000000000000000006f89a', dec: 6 },
  WHBAR: { addr: '0x0000000000000000000000000000000000163B5a', dec: 8 },
  SAUCE: { addr: '0x00000000000000000000000000000000000b2aD5', dec: 6 },
  XSAUCE: { addr: '0x00000000000000000000000000000000001647e8', dec: 6 },
  HBARX: { addr: '0x00000000000000000000000000000000000cbA44', dec: 8 },
};
const pool = reader('mainnet', BONZO.mainnet.lendingPool, POOL_ABI);
const dp = reader('mainnet', BONZO.mainnet.dataProvider, DP_ABI);
const CACHE = 'dev-series-daily.json';
const cached = loadJson<{ rows: Array<Record<string, unknown>> }>(CACHE);
const have = new Map((cached?.rows ?? []).map((r) => [r.day as string, r]));
let calls = 0;
const t0 = Date.now();
const todo = days.filter((d) => !have.has(new Date(d.ts * 1000).toISOString().slice(0, 10)));
let cursor = 0;
const worker = async () => {
  for (;;) {
    const d = todo[cursor++];
    if (!d) return;
    const day = new Date(d.ts * 1000).toISOString().slice(0, 10);
    const row: Record<string, unknown> = { day, block: d.block, paused: Boolean((await pool.call('paused', [], { block: d.block }))[0]) };
    calls++;
    for (const [sym, a] of Object.entries(ASSETS)) {
      const r = await dp.call('getReserveData', [a.addr], { block: d.block });
      calls++;
      const avail = Number(r[0]) / 10 ** a.dec;
      const debt = (Number(r[1]) + Number(r[2])) / 10 ** a.dec;
      row[sym] = {
        availableLiquidity: avail,
        totalDebt: debt,
        utilization: avail + debt > 0 ? debt / (avail + debt) : null,
        liquidityRateApr: rayToNum(BigInt(r[3])),
        varBorrowRateApr: rayToNum(BigInt(r[4])),
        liquidityIndex: rayToNum(BigInt(r[7])),
        lastUpdate: Number(r[9]),
      };
    }
    have.set(day, row);
    const u = row.USDC as Record<string, number>;
    console.log(day, 'paused', row.paused, 'USDC idx', u.liquidityIndex?.toFixed(8), 'avail', u.availableLiquidity, 'util', u.utilization?.toFixed(4));
    if (have.size % 10 === 0) saveJson(CACHE, { rows: [...have.values()].sort((x, y) => String(x.day).localeCompare(String(y.day))) });
  }
};
await Promise.all(Array.from({ length: 4 }, worker));
const rows = [...have.values()].sort((x, y) => String(x.day).localeCompare(String(y.day)));
saveJson(CACHE, { window: [days[0]?.ts, days.at(-1)?.ts], callsThisRun: calls, secsThisRun: (Date.now() - t0) / 1000, rows });
console.log('rows', rows.length, 'calls', calls, 'secs', ((Date.now() - t0) / 1000).toFixed(0));
