/**
 * Probe 7: incentives controller state (DEV window start vs now), aToken implementation facts,
 * proxy admin / implementation slots, and HTS-vs-ERC20 nature of aTokens. Mainnet, read-only.
 */
import { BONZO, ERC20_ABI, reader, saveJson } from './lib10.ts';
import { mirrorFor } from '../../../src/data/readers.ts';

const mirror = mirrorFor('mainnet');
const DEV_START_BLOCK = 99635023; // first block of 2026-09-05 (data/cache/pools08/day-blocks.json)
const INC = '0x0f3950d2fCbf62a2D79880E4fc251E4CB6625FBC';
const INC_ABI = [
  'function REWARD_TOKEN() view returns (address)',
  'function DISTRIBUTION_END() view returns (uint256)',
  'function EMISSION_MANAGER() view returns (address)',
  'function REWARDS_VAULT() view returns (address)',
  'function getAssetData(address) view returns (uint256 index, uint256 emissionPerSecond, uint256 lastUpdate)',
  'function assets(address) view returns (uint104 emissionPerSecond, uint104 index, uint40 lastUpdateTimestamp)',
  'function getDistributionEnd() view returns (uint256)',
];
const ATOKENS: Record<string, string> = {
  aUSDC: '0xB7687538c7f4CAD022d5e97CC778d0b46457c5DB',
  aWHBAR: '0x6e96a607F2F5657b39bf58293d1A006f9415aF32',
  aSAUCE: '0x2bcC0a304c0bc816D501c7C647D958b9A5bc716d',
  aXSAUCE: '0xEc9CEF1167b4673726B1e5f5A978150e63cDf23b',
  aHBARX: '0x40EBC87627Fe4689567C47c8C9C84EDC4Cf29132',
};
async function tc<T>(f: () => Promise<T>): Promise<T | string> {
  try { return await f(); } catch (e) { return `ERR ${(e as Error).message.slice(0, 120)}`; }
}
const inc = reader('mainnet', INC, INC_ABI);
const out: Record<string, unknown> = {};
const head: Record<string, unknown> = {};
for (const fn of ['REWARD_TOKEN', 'DISTRIBUTION_END', 'EMISSION_MANAGER', 'REWARDS_VAULT', 'getDistributionEnd']) {
  head[fn] = await tc(async () => String((await inc.call(fn))[0]));
}
out.controller = head;
console.log(head);
const assets: Record<string, unknown> = {};
for (const [k, a] of Object.entries(ATOKENS)) {
  for (const block of [DEV_START_BLOCK, 'latest'] as const) {
    assets[`${k}@${block}`] = await tc(async () => {
      const r = await inc.call('getAssetData', [a], { block });
      return { index: r[0].toString(), emissionPerSecond: r[1].toString(), lastUpdate: new Date(Number(r[2]) * 1000).toISOString() };
    });
  }
}
out.assets = assets;
console.log(assets);

// EIP-1967-style / Aave v2 proxy slots via mirror contract state.
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const ids: Record<string, string> = { lendingPool: '0.0.7308459', configurator: '0.0.7308462', aUSDC: '0.0.7308496', aWHBAR: '0.0.7308509', incentives: INC };
const slots: Record<string, unknown> = {};
for (const [k, id] of Object.entries(ids)) {
  const r = await tc(async () => {
    const s = await mirror.get<{ state: Array<{ slot: string; value: string; timestamp: string }> }>(`/contracts/${id}/state?slot=${IMPL_SLOT}&slot=${ADMIN_SLOT}&limit=5`);
    return s.state.map((x) => ({ slot: x.slot.slice(0, 10), value: '0x' + x.value.slice(-40), ts: new Date(Number(x.timestamp) * 1000).toISOString() }));
  });
  slots[k] = r;
}
out.proxySlots = slots;
console.log(JSON.stringify(slots, null, 1));

// Are aTokens HTS tokens? (mirror /tokens/<id> 404 => pure EVM ERC-20)
const hts: Record<string, unknown> = {};
for (const id of ['0.0.7308496', '0.0.7308509']) {
  hts[id] = await tc(async () => { const t = await mirror.get<{ type: string; symbol: string }>(`/tokens/${id}`); return `HTS ${t.type} ${t.symbol}`; });
}
out.aTokenIsHts = hts;
const aU = reader('mainnet', ATOKENS.aUSDC!, ERC20_ABI);
out.aUsdcMeta = {
  name: await tc(async () => String((await aU.call('name'))[0])),
  pool: await tc(async () => String((await aU.call('POOL'))[0])),
  underlying: await tc(async () => String((await aU.call('UNDERLYING_ASSET_ADDRESS'))[0])),
};
console.log(hts, out.aUsdcMeta);
saveJson('incentives-admin.json', out);
