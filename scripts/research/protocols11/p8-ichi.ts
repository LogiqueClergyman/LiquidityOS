/** p8: ICHI vaults on SaucerSwap V2 (Hedera). Enumerate vaults from the ICHIVaultFactory 0.0.4544452 logs, read live state,
 * then DEV-window performance (2026-09-05 -> now) for vaults with meaningful TVL in our token universe:
 * share value in deposit-token units (vs holding the deposit token) and LP vs HODL (initial composition). */
import { Interface, id } from 'ethers';
import { mirrorFor } from '../../../src/data/readers.ts';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { cachedGet, saveJson, dayBlocks, iso, requestCount } from './lib11.ts';

const m = mirrorFor('mainnet');
const FACTORY = '0xb62399d23d1c81f08ea445a42d7f15cc12090a71';
const evCreated = 'event ICHIVaultCreated(address indexed sender, address ichiVault, address tokenA, bool allowTokenA, address tokenB, bool allowTokenB, uint24 fee, uint256 count)';
const fi = new Interface([evCreated]);
const topic = id('ICHIVaultCreated(address,address,address,bool,address,bool,uint24,uint256)');
console.log('topic', topic);
const logs = await cachedGet<{ logs: Array<{ topics: string[]; data: string; timestamp: string }> }>('ichi-factory-logs.json', `https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/${FACTORY}/results/logs?limit=100&order=asc`);
const created = logs.logs.filter((l) => l.topics[0] === topic).map((l) => {
  const p = fi.parseLog({ topics: l.topics, data: l.data })!;
  return { vault: String(p.args.ichiVault), tokenA: String(p.args.tokenA), allowA: Boolean(p.args.allowTokenA), tokenB: String(p.args.tokenB), allowB: Boolean(p.args.allowTokenB), fee: Number(p.args.fee), created: iso(Number(l.timestamp)) };
});
console.log('vaults created', created.length);

const VAULT_ABI = [
  'function getTotalAmounts() view returns (uint256 total0, uint256 total1)',
  'function totalSupply() view returns (uint256)',
  'function token0() view returns (address)', 'function token1() view returns (address)',
  'function allowToken0() view returns (bool)', 'function allowToken1() view returns (bool)',
  'function pool() view returns (address)', 'function currentTick() view returns (int24)',
  'function owner() view returns (address)', 'function ammFeeRecipient() view returns (address)', 'function affiliate() view returns (address)',
  'function deposit0Max() view returns (uint256)', 'function deposit1Max() view returns (uint256)',
  'function baseLower() view returns (int24)', 'function baseUpper() view returns (int24)', 'function limitLower() view returns (int24)', 'function limitUpper() view returns (int24)',
];
const POOL_ABI = ['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)'];
const TOK: Record<string, { sym: string; dec: number }> = {
  '0x000000000000000000000000000000000006f89a': { sym: 'USDC', dec: 6 },
  '0x0000000000000000000000000000000000163b5a': { sym: 'WHBAR', dec: 8 },
  '0x00000000000000000000000000000000000b2ad5': { sym: 'SAUCE', dec: 6 },
  '0x00000000000000000000000000000000001647e8': { sym: 'XSAUCE', dec: 6 },
  '0x00000000000000000000000000000000000cba44': { sym: 'HBARX', dec: 8 },
};
// USD prices now (display only) from SaucerSwap REST.
const ss = await cachedGet<Array<{ id: string; symbol: string; decimals: number; priceUsd: number }>>('ss-tokens.json', 'https://api.saucerswap.finance/tokens');
const priceById = new Map(ss.map((t) => [t.id, t]));
const evmToId = (a: string) => `0.0.${BigInt(a).toString()}`;

async function state(v: string, block?: number) {
  const r = new ContractReader(m, v, VAULT_ABI);
  const [ta, ts, t0, t1] = await Promise.all([r.call('getTotalAmounts', [], { block }), r.call('totalSupply', [], { block }), r.call('token0', [], { block }), r.call('token1', [], { block })]);
  const pool = String((await r.call('pool', [], { block }))[0]);
  const s0 = await new ContractReader(m, pool, POOL_ABI).call('slot0', [], { block });
  return { a0: BigInt(ta[0]), a1: BigInt(ta[1]), supply: BigInt(ts[0]), token0: String(t0[0]).toLowerCase(), token1: String(t1[0]).toLowerCase(), pool, sqrtP: BigInt(s0[0]) };
}
const live: any[] = [];
for (const c of created) {
  try {
    const s = await state(c.vault);
    const r = new ContractReader(m, c.vault, VAULT_ABI);
    const [al0, al1] = await Promise.all([r.call('allowToken0'), r.call('allowToken1')]);
    const i0 = priceById.get(evmToId(s.token0)), i1 = priceById.get(evmToId(s.token1));
    const usd = (i0 ? (Number(s.a0) / 10 ** i0.decimals) * i0.priceUsd : 0) + (i1 ? (Number(s.a1) / 10 ** i1.decimals) * i1.priceUsd : 0);
    live.push({ ...c, sym0: i0?.symbol ?? s.token0, sym1: i1?.symbol ?? s.token1, dec0: i0?.decimals, dec1: i1?.decimals, allow0: Boolean(al0[0]), allow1: Boolean(al1[0]), pool: s.pool, poolId: evmToId(s.pool), tvlUsd: usd, supply: s.supply.toString(), a0: s.a0.toString(), a1: s.a1.toString() });
  } catch (e) {
    live.push({ ...c, err: String(e).slice(0, 120) });
  }
}
live.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
console.table(live.slice(0, 20).map((x) => ({ vault: x.vault.slice(0, 12), pair: `${x.sym0}/${x.sym1}`, dep: x.allow0 ? x.sym0 : x.sym1, fee: x.fee, poolId: x.poolId, tvl: Math.round(x.tvlUsd ?? 0), created: x.created?.slice(0, 10) })));

// DEV-window performance for vaults with TVL >= $5k and both tokens in our universe.
const [startTs, startBlock] = dayBlocks()[0]!;
const latest = await m.latestBlock();
const perf: any[] = [];
for (const x of live.filter((x) => (x.tvlUsd ?? 0) >= 5000 && TOK[x.token0 ?? ''] !== undefined)) { /* placeholder (token0 not stored) */ }
for (const x of live.filter((x) => (x.tvlUsd ?? 0) >= 5000)) {
  const created = Date.parse(x.created) / 1000;
  if (created > startTs) { perf.push({ vault: x.vault, pair: `${x.sym0}/${x.sym1}`, note: 'created after DEV start' }); continue; }
  try {
    const a = await state(x.vault, startBlock);
    const b = await state(x.vault, latest.number);
    const d0 = 10 ** (x.dec0 ?? 8), d1 = 10 ** (x.dec1 ?? 8);
    const P = (s: bigint) => { const q = Number(s) / 2 ** 96; return (q * q * d0) / d1; }; // token1 per token0 (human)
    const pa = P(a.sqrtP), pb = P(b.sqrtP);
    const perShare = (s: Awaited<ReturnType<typeof state>>) => ({ x0: Number(s.a0) / d0 / (Number(s.supply) / 1e18), x1: Number(s.a1) / d1 / (Number(s.supply) / 1e18) });
    const sa = perShare(a), sb = perShare(b);
    const dep = x.allow0 ? 0 : 1; // deposit token side
    const val = (s: { x0: number; x1: number }, p: number) => (dep === 0 ? s.x0 + s.x1 / p : s.x0 * p + s.x1); // in deposit-token units
    const vsDeposit = val(sb, pb) / val(sa, pa) - 1;
    const hodl = val(sa, pb); // initial composition valued at end price
    const vsHodl = val(sb, pb) / hodl - 1;
    const days = (latest.timestampTo - startTs) / 86400;
    perf.push({ vault: x.vault, pair: `${x.sym0}/${x.sym1}`, deposit: dep === 0 ? x.sym0 : x.sym1, poolId: x.poolId, fee: x.fee, tvlNowUsd: Math.round(x.tvlUsd), supplyStart: a.supply.toString(), supplyEnd: b.supply.toString(), priceStart: pa, priceEnd: pb, days, vsDepositTokenPct: vsDeposit * 100, vsHodlPct: vsHodl * 100, vsHodlBpPerDay: (vsHodl * 1e4) / days });
  } catch (e) {
    perf.push({ vault: x.vault, pair: `${x.sym0}/${x.sym1}`, err: String(e).slice(0, 160) });
  }
}
console.table(perf.map((p) => ({ pair: p.pair, dep: p.deposit, pool: p.poolId, tvl: p.tvlNowUsd, vsDep: p.vsDepositTokenPct?.toFixed(2), vsHodl: p.vsHodlPct?.toFixed(2), bpd: p.vsHodlBpPerDay?.toFixed(2), note: p.note ?? p.err?.slice(0, 40) })));
saveJson('ichi-hedera.json', { factory: { id: '0.0.4544452', evm: FACTORY }, vaults: live, devPerformance: perf, window: [iso(startTs), iso(latest.timestampTo)] });
console.log('requests (REST cached)', requestCount);
