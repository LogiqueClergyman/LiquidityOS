/** Probe 7b: incentives controller as an Aave-v3-style RewardsController (DEV start vs now). */
import { reader, saveJson } from './lib10.ts';
const INC = '0x0f3950d2fCbf62a2D79880E4fc251E4CB6625FBC';
const DEV_START_BLOCK = 99635023;
const ABI = [
  'function getRewardsList() view returns (address[])',
  'function getRewardsByAsset(address) view returns (address[])',
  'function getRewardsData(address asset, address reward) view returns (uint256 index, uint256 emissionPerSecond, uint256 lastUpdateTimestamp, uint256 distributionEnd)',
  'function getAssetDecimals(address) view returns (uint8)',
  'function getEmissionManager() view returns (address)',
  'function getRewardOracle(address) view returns (address)',
  'function getTransferStrategy(address) view returns (address)',
  'function REVISION() view returns (uint256)',
];
const r = reader('mainnet', INC, ABI);
const AT: Record<string, string> = {
  aUSDC: '0xB7687538c7f4CAD022d5e97CC778d0b46457c5DB',
  aWHBAR: '0x6e96a607F2F5657b39bf58293d1A006f9415aF32',
  aSAUCE: '0x2bcC0a304c0bc816D501c7C647D958b9A5bc716d',
  aXSAUCE: '0xEc9CEF1167b4673726B1e5f5A978150e63cDf23b',
  aHBARX: '0x40EBC87627Fe4689567C47c8C9C84EDC4Cf29132',
};
const tc = async <T,>(f: () => Promise<T>) => { try { return await f(); } catch (e) { return `ERR ${(e as Error).message.slice(80, 200)}`; } };
const out: Record<string, unknown> = {};
out.rewardsList = await tc(async () => (await r.call('getRewardsList'))[0].map(String));
out.revision = await tc(async () => String((await r.call('REVISION'))[0]));
console.log(out);
for (const [k, a] of Object.entries(AT)) {
  const rewards = await tc(async () => (await r.call('getRewardsByAsset', [a]))[0].map(String) as string[]);
  const data: Record<string, unknown> = {};
  if (Array.isArray(rewards)) for (const rw of rewards) for (const block of [DEV_START_BLOCK, 'latest'] as const) {
    data[`${rw}@${block}`] = await tc(async () => {
      const x = await r.call('getRewardsData', [a, rw], { block });
      return { index: x[0].toString(), emissionPerSecond: x[1].toString(), lastUpdate: new Date(Number(x[2]) * 1000).toISOString(), distributionEnd: new Date(Number(x[3]) * 1000).toISOString() };
    });
  }
  out[k] = { rewards, data };
  console.log(k, JSON.stringify(out[k]));
}
saveJson('rewards-controller.json', out);
