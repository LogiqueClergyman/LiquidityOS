/**
 * Testnet feasibility (research/08 §4): which candidate pairs exist on SaucerSwap testnet V2/V1, their
 * state and recent activity; pool-creation fees. Read-only (mirror eth_call + REST GETs).
 *   npx tsx scripts/research/pools08/testnet.ts
 * Output: data/cache/pools08/testnet.json
 */
import { AbiCoder, Interface } from 'ethers';
import { POOL_V2_ABI, PAIR_V1_ABI } from '../../../src/abi/index.ts';
import { SWAP_TOPIC0 } from '../../../src/config/constants.ts';
import { ethCall, iso, mirrorGet, politeJson, REST, saveJson, NOW, DAY } from './lib08.ts';

const V2_FACTORY = '0.0.1197038';
const V1_FACTORY = '0.0.9959';
const MOTHERSHIP = '0.0.1418650';
const V1_SWAP_TOPIC0 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';

const fac2 = new Interface([
  'function getPool(address,address,uint24) view returns (address)',
  'function feeAmountTickSpacing(uint24) view returns (int24)',
  'function mintFee() view returns (uint256)',
  'function poolCreateFee() view returns (uint256)',
  'function owner() view returns (address)',
]);
const fac1 = new Interface([
  'function getPair(address,address) view returns (address)',
  'function pairCreateFee() view returns (uint256)',
  'function feeTo() view returns (address)',
  'function allPairsLength() view returns (uint256)',
]);
const pool = new Interface(POOL_V2_ABI);
const pair = new Interface(PAIR_V1_ABI);
const coder = AbiCoder.defaultAbiCoder();

const T: Record<string, { id: string; dec: number }> = {
  USDC: { id: '0.0.5449', dec: 6 },
  WHBAR: { id: '0.0.15058', dec: 8 },
  SAUCE: { id: '0.0.1183558', dec: 6 },
  XSAUCE: { id: '0.0.1418651', dec: 6 },
  HBARX: { id: '0.0.2231533', dec: 8 },
  DAI: { id: '0.0.5529', dec: 8 },
  KARATE: { id: '0.0.3772909', dec: 8 },
  HCHF: { id: '0.0.4360532', dec: 8 },
};
const evm = (id: string) => '0x' + Number(id.split('.')[2]).toString(16).padStart(40, '0');
const longZeroToId = (a: string) => `0.0.${BigInt(a)}`;

const PAIRS: Array<[string, string, string]> = [
  ['USDC', 'WHBAR', 'baseline (mainnet pool 9 / V1 160)'],
  ['HBARX', 'WHBAR', 'mainnet V2 pool 3 / V1 180'],
  ['XSAUCE', 'SAUCE', 'mainnet V2 pool 6'],
  ['SAUCE', 'WHBAR', 'mainnet V2 pool 2 / V1 156'],
  ['XSAUCE', 'WHBAR', 'mainnet V2 pool 15 / V1 210'],
  ['USDC', 'SAUCE', 'mainnet V2 pool 19'],
  ['USDC', 'DAI', 'stable proxy for mainnet USDC/USDT0 (pool 49)'],
  ['USDC', 'HCHF', 'mainnet V2 pool 31'],
  ['KARATE', 'WHBAR', 'mainnet V2 pool 25'],
];
const FEES = [500, 1500, 3000, 10000];

async function call(iface: Interface, to: string, fn: string, args: unknown[] = []) {
  return iface.decodeFunctionResult(fn, await ethCall('testnet', to, iface.encodeFunctionData(fn, args)));
}

async function activity(contractId: string, topic0: string) {
  const since = NOW - 7 * DAY;
  let n = 0;
  let next: string | null = `/contracts/${contractId}/results/logs?topic0=${topic0}&timestamp=gte:${since}.000000000&timestamp=lt:${NOW}.000000000&order=desc&limit=100`;
  let last: string | null = null;
  let pages = 0;
  while (next && pages < 20) {
    const page: any = await mirrorGet('testnet', next);
    pages += 1;
    if (!last && page.logs[0]) last = iso(Math.floor(Number(page.logs[0].timestamp)));
    n += page.logs.length;
    next = page.links?.next ?? null;
  }
  if (!last) {
    const page: any = await mirrorGet('testnet', `/contracts/${contractId}/results/logs?order=desc&limit=100`);
    const hit = (page.logs as any[]).find((l) => (l.topics?.[0] ?? '').toLowerCase() === topic0);
    if (hit) last = iso(Math.floor(Number(hit.timestamp)));
    else if (page.logs[0]) last = `no swap in last 100 logs (latest log ${iso(Math.floor(Number(page.logs[0].timestamp)))})`;
  }
  return { swaps7d: n, lastSwap: last, capped: pages >= 20 };
}

async function main() {
  const f2 = (await mirrorGet('testnet', `/contracts/${V2_FACTORY}`)).evm_address as string;
  const f1 = (await mirrorGet('testnet', `/contracts/${V1_FACTORY}`)).evm_address as string;
  const rate = await mirrorGet('testnet', '/network/exchangerate');
  const centPerHbar = rate.current_rate.cent_equivalent / rate.current_rate.hbar_equivalent;
  const out: any = { generatedAt: iso(NOW), factories: {}, v2: [], v1: [], rest: {} };
  const poolCreateFee = Number((await call(fac2, f2, 'poolCreateFee'))[0]);
  const mintFee = Number((await call(fac2, f2, 'mintFee'))[0]);
  const pairCreateFee = Number((await call(fac1, f1, 'pairCreateFee'))[0]);
  out.factories = {
    v2: { id: V2_FACTORY, evm: f2, poolCreateFeeTinycent: poolCreateFee, poolCreateFeeUsd: poolCreateFee / 1e10, poolCreateFeeHbar: poolCreateFee / 1e8 / centPerHbar, mintFeeTinycent: mintFee, mintFeeHbar: mintFee / 1e8 / centPerHbar },
    v1: { id: V1_FACTORY, evm: f1, pairCreateFeeTinycent: pairCreateFee, pairCreateFeeUsd: pairCreateFee / 1e10, pairCreateFeeHbar: pairCreateFee / 1e8 / centPerHbar },
    testnetCentPerHbar: centPerHbar,
  };
  for (const fee of FEES) out.factories.v2['spacing' + fee] = Number((await call(fac2, f2, 'feeAmountTickSpacing', [fee]))[0]);
  console.log(JSON.stringify(out.factories));

  for (const [a, b, why] of PAIRS) {
    const A = T[a]!;
    const B = T[b]!;
    for (const fee of FEES) {
      const addr = String((await call(fac2, f2, 'getPool', [evm(A.id), evm(B.id), fee]))[0]);
      if (BigInt(addr) === 0n) continue;
      const c = await mirrorGet('testnet', `/contracts/${addr}`);
      const s0 = await call(pool, addr, 'slot0');
      const L = (await call(pool, addr, 'liquidity'))[0];
      const t0 = String((await call(pool, addr, 'token0'))[0]);
      const act = await activity(c.contract_id, SWAP_TOPIC0);
      const bal = await mirrorGet('testnet', `/accounts/${c.contract_id}/tokens?limit=100`);
      const balances: Record<string, number> = {};
      for (const tb of bal.tokens ?? []) {
        const sym = Object.entries(T).find(([, v]) => v.id === tb.token_id)?.[0];
        if (sym) balances[sym] = Number(tb.balance) / 10 ** T[sym]!.dec;
      }
      const row = { pair: `${a}/${b}`, why, fee, contractId: c.contract_id, evm: addr, created: iso(Math.floor(Number(c.created_timestamp))), token0: longZeroToId(t0), tick: Number(s0[1]), feeProtocol: Number(s0[5]), liquidity: String(L), balances, ...act };
      out.v2.push(row);
      console.log(`V2 ${row.pair} fee ${fee} ${row.contractId} tick ${row.tick} L ${row.liquidity} fp ${row.feeProtocol} bal ${JSON.stringify(balances)} swaps7d ${act.swaps7d} last ${act.lastSwap}`);
    }
    const p1 = String((await call(fac1, f1, 'getPair', [evm(A.id), evm(B.id)]))[0]);
    if (BigInt(p1) !== 0n) {
      const c = await mirrorGet('testnet', `/contracts/${p1}`);
      const r = await call(pair, p1, 'getReserves');
      const t0 = String((await call(pair, p1, 'token0'))[0]);
      const act = await activity(c.contract_id, V1_SWAP_TOPIC0);
      const [s0, s1] = BigInt(t0) === BigInt(evm(A.id)) ? [a, b] : [b, a];
      const row = { pair: `${a}/${b}`, why, contractId: c.contract_id, evm: p1, created: iso(Math.floor(Number(c.created_timestamp))), token0: longZeroToId(t0), reserve0: Number(r[0]) / 10 ** T[s0]!.dec, reserve1: Number(r[1]) / 10 ** T[s1]!.dec, sym0: s0, sym1: s1, ...act };
      out.v1.push(row);
      console.log(`V1 ${row.pair} ${row.contractId} reserves ${row.reserve0} ${s0} / ${row.reserve1} ${s1} swaps7d ${act.swaps7d} last ${act.lastSwap}`);
    } else console.log(`V1 ${a}/${b}: no pair`);
  }
  // REST day volumes for the testnet V2 pools we found (USD per testnet pricing; indicative only)
  const restV2 = await politeJson<any[]>(`${REST.testnet}/v2/pools`);
  out.rest.v2 = restV2.map((p) => ({ id: p.id, contractId: p.contractId, a: p.tokenA.symbol, b: p.tokenB.symbol, fee: p.fee, L: p.liquidity }));
  saveJson('testnet.json', out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
