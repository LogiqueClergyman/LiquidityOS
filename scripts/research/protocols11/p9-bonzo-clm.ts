/** p9: Bonzo Vaults CLM vault USDC-HBAR on SaucerSwap pool 9 (vault 0.0.10164469, strategy 0.0.10164472).
 * DEV-window share value vs HODL from on-chain balances()/totalSupply() at daily blocks (12:00 UTC). LARI is auto-compounded, so it is included. */
import { mirrorFor } from '../../../src/data/readers.ts';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { saveJson, dayBlocks, iso } from './lib11.ts';

const m = mirrorFor('mainnet');
const VAULT = '0x724F19f52A3E0e9D2881587C997db93f9613B2C7';
const STRAT = '0x157EB9ba35d70560D44394206D4a03885C33c6d5';
const v = new ContractReader(m, VAULT, ['function totalSupply() view returns (uint256)', 'function balances() view returns (uint256 amount0, uint256 amount1)', 'function wants() view returns (address,address)', 'function strategy() view returns (address)', 'function owner() view returns (address)', 'function paused() view returns (bool)']);
const pool = new ContractReader(m, '0xc5b707348da504e9be1bd4e21525459830e7b11d', ['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)']);
const info: Record<string, string> = {};
for (const f of ['wants', 'strategy', 'owner', 'paused']) {
  try { info[f] = String((await v.call(f))); } catch (e) { info[f] = 'ERR'; }
}
const sc = await m.get<any>(`/contracts/${VAULT}`);
info.created = iso(Number(sc.created_timestamp));
console.log(info);
const days = dayBlocks().map(([t]) => t + 43200).filter((t) => t * 1000 < Date.now() - 3600_000);
days.push(Math.floor(Date.now() / 1000) - 120);
type Row = { ts: number; day: string; usdcPerShare: number; hbarPerShare: number; hbarPerUsdc: number; supply: number };
const rows: Row[] = [];
let cursor = 0;
async function worker() {
  for (;;) {
    const ts = days[cursor++];
    if (ts === undefined) return;
    const block = await m.blockAt(ts);
    try {
      const [s, b, s0] = await Promise.all([v.call('totalSupply', [], { block }), v.call('balances', [], { block }), pool.call('slot0', [], { block })]);
      const sup = Number(s[0]) / 1e18;
      const q = Number(s0[0]) / 2 ** 96;
      rows.push({ ts, day: iso(ts).slice(0, 10), usdcPerShare: Number(b[0]) / 1e6 / sup, hbarPerShare: Number(b[1]) / 1e8 / sup, hbarPerUsdc: (q * q * 1e6) / 1e8, supply: sup });
    } catch (e) { /* before creation */ }
  }
}
await Promise.all([worker(), worker(), worker(), worker()]);
rows.sort((a, b) => a.ts - b.ts);
const a = rows[0]!, z = rows[rows.length - 1]!;
const valUsd = (r: Row, hbarPerUsdc: number) => r.usdcPerShare + r.hbarPerShare / hbarPerUsdc;
const lp = valUsd(z, z.hbarPerUsdc), hodl = a.usdcPerShare + a.hbarPerShare / z.hbarPerUsdc, start = valUsd(a, a.hbarPerUsdc);
const days_ = (z.ts - a.ts) / 86400;
const out = { info, window: [a.day, z.day], days: days_, startUsdPerShare: start, endUsdPerShare: lp, hodlUsdPerShare: hodl, vsHodlPct: (lp / hodl - 1) * 100, vsHodlBpPerDay: ((lp / hodl - 1) * 1e4) / days_, vsUsdPct: (lp / start - 1) * 100, hbarPerUsdc: [a.hbarPerUsdc, z.hbarPerUsdc], supply: [a.supply, z.supply], rows };
// 30-day sub-windows
const sub = [];
for (let i = 0; i + 30 < rows.length; i += 30) {
  const r0 = rows[i]!, r1 = rows[i + 30]!;
  sub.push({ from: r0.day, to: r1.day, vsHodlBpPerDay: ((valUsd(r1, r1.hbarPerUsdc) / (r0.usdcPerShare + r0.hbarPerShare / r1.hbarPerUsdc) - 1) * 1e4) / 30 });
}
(out as any).sub30 = sub;
saveJson('bonzo-clm-usdc-hbar.json', out);
console.log(JSON.stringify({ ...out, rows: rows.length }, null, 1));
