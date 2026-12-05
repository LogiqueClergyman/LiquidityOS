/** p4: Stader HBARX daily history in the DEV window (2026-09-05 -> 2026-12-05) at 12:00 UTC (outside the 23:55-00:10 node-staking window).
 * Per day: getExchangeRate, totalSupply (staking 0.0.1412503); emissionRate (rewards 0.0.1412524) + its HBAR balance;
 * SaucerSwap V2 pool 3 HBARX/WHBAR 0.15% (0.0.3961531) slot0 + liquidity. */
import { readFileSync } from 'node:fs';
import { mirrorFor } from '../../../src/data/readers.ts';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { saveJson, loadJson, dayBlocks, iso } from './lib11.ts';

const m = mirrorFor('mainnet');
const stAbi = (JSON.parse(readFileSync('data/cache/protocols11/sourcify-stader-158d97.json', 'utf8')) as { abi: unknown[] }).abi;
const rwAbi = (JSON.parse(readFileSync('data/cache/protocols11/sourcify-stader-rewards.json', 'utf8')) as { abi: unknown[] }).abi;
const st = new ContractReader(m, '0x0000000000000000000000000000000000158d97', stAbi as any);
const rw = new ContractReader(m, '0x0000000000000000000000000000000000158dac', rwAbi as any);
const pool3 = new ContractReader(m, '0x' + (3961531).toString(16).padStart(40, '0'), [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8 feeProtocol, bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
]);

type Row = { day: string; ts: number; block: number; rate: number; totalSupplyHbarx: number; emissionTinybarPerSec: string; rewardsBalHbar: number | null; pool3Price: number; pool3Tick: number; pool3L: string };
const prev = loadJson<Row[]>('stader-daily.json') ?? [];
const have = new Map(prev.map((r) => [r.ts, r]));
const days = dayBlocks().map(([t]) => t + 43200).filter((t) => t * 1000 < Date.now() - 3600_000);
let calls = 0;
const rows: Row[] = [...prev];
let cursor = 0;
const todo = days.filter((t) => !have.has(t));
console.log('todo', todo.length);
async function worker() {
  for (;;) {
    const ts = todo[cursor++];
    if (ts === undefined) return;
    const block = await m.blockAt(ts);
    const [r, s, e, s0, L] = await Promise.all([
      st.call('getExchangeRate', [], { block }),
      st.call('totalSupply', [], { block }),
      rw.call('emissionRate', [], { block }),
      pool3.call('slot0', [], { block }),
      pool3.call('liquidity', [], { block }),
    ]);
    const bal = await m.get<{ balances: Array<{ account: string; balance: number }> }>(`/balances?account.id=0.0.1412524&timestamp=lte:${ts}`);
    calls += 7;
    const sq = Number(s0[0]) / 2 ** 96;
    rows.push({
      day: iso(ts).slice(0, 10), ts, block,
      rate: Number(r[0]) / 1e8,
      totalSupplyHbarx: Number(s[0]) / 1e8,
      emissionTinybarPerSec: String(e[0]),
      rewardsBalHbar: bal.balances[0] ? bal.balances[0].balance / 1e8 : null,
      pool3Price: sq * sq, // token1(WHBAR)/token0(HBARX), both 8 dec => HBAR per HBARX
      pool3Tick: Number(s0[1]),
      pool3L: String(L[0]),
    });
    if (rows.length % 10 === 0) { console.log(rows.length, iso(ts)); saveJson('stader-daily.json', rows.sort((a, b) => a.ts - b.ts)); }
  }
}
const t0 = Date.now();
await Promise.all([worker(), worker(), worker(), worker()]);
rows.sort((a, b) => a.ts - b.ts);
saveJson('stader-daily.json', rows);
console.log(`done ${rows.length} rows, ${calls} calls, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
const a = rows[0]!, b = rows[rows.length - 1]!;
const days_ = (b.ts - a.ts) / 86400;
console.log(`rate ${a.day} ${a.rate} -> ${b.day} ${b.rate}: +${((b.rate / a.rate - 1) * 100).toFixed(3)}% in ${days_.toFixed(0)} d = ${(((b.rate / a.rate) ** (365 / days_) - 1) * 100).toFixed(2)}%/yr`);
