/** Estimate Swap-log counts per day for candidate V2 pools (1 sample day each, 2026-12-03). Read-only. */
import { mirrorGet, saveJson, loadJson } from './lib08.ts';
import { SWAP_TOPIC0 } from '../../../src/config/constants.ts';
const uni = loadJson<any>('universe.json', null);
const ids = process.argv.slice(2).map(Number);
const d = Date.UTC(2026, 11, 3) / 1000;
const out: Record<string, number> = loadJson('swapcount.json', {});
for (const id of ids) {
  const u = uni.v2.find((r: any) => r.id === id);
  let next: string | null = `/contracts/${u.contractId}/results/logs?topic0=${SWAP_TOPIC0}&timestamp=gte:${d}.000000000&timestamp=lt:${d + 86400}.000000000&order=asc&limit=100`;
  let n = 0, pages = 0;
  while (next && pages < 60) { const p: any = await mirrorGet('mainnet', next); n += p.logs.length; pages++; next = p.links?.next ?? null; }
  out[`v2:${id}`] = n;
  console.log(`v2:${id} ${u.tokenA.symbol}/${u.tokenB.symbol} swaps on 2026-12-03: ${n} (pages ${pages})`);
}
saveJson('swapcount.json', out);
