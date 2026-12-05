/** p3: Stader HBARX live state on mainnet: staking contract 0.0.1412503 getters, undelegation contract, node proxies, rewards contract. */
import { readFileSync } from 'node:fs';
import { mirrorFor } from '../../../src/data/readers.ts';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { saveJson, sleep } from './lib11.ts';

const m = mirrorFor('mainnet');
const STAKING = '0x0000000000000000000000000000000000158d97'; // 0.0.1412503
const abi = (JSON.parse(readFileSync('data/cache/protocols11/sourcify-stader-158d97.json', 'utf8')) as { abi: unknown[] }).abi;
const st = new ContractReader(m, STAKING, abi as any);

const getters = ['getExchangeRate', 'totalSupply', 'balanceBefore', 'paused', 'isStakePaused', 'isUnstakePaused', 'nodeStakingActive', 'minDeposit', 'maxDeposit', 'owner', 'ownerCandidate', 'undelegationContractAddress', 'lockedPeriod', 'fixedLockedPeriod', 'hbarxAddress', 'decimals', 'timelockOwnerNewCandidate'];
const state: Record<string, string> = {};
for (const g of getters) {
  try {
    const r = await st.call(g);
    state[g] = String(r[0]);
  } catch (e) {
    state[g] = `ERR ${(e as Error).message.slice(0, 80)}`;
  }
}
const proxies: string[] = [];
for (let i = 0; i < 40; i++) {
  try {
    const r = await st.call('nodeProxyAddresses', [i]);
    proxies.push(String(r[0]));
  } catch {
    break;
  }
}
console.log(state);
console.log('nodeProxies', proxies.length);

const evmToId = (a: string) => `0.0.${BigInt(a).toString()}`;
const proxyInfo = [];
for (const p of proxies) {
  const id = evmToId(p);
  const a = await m.get<any>(`/accounts/${id}?transactions=false`);
  proxyInfo.push({ id, evm: p, balanceHbar: a.balance.balance / 1e8, stakedNode: a.staked_node_id, declineReward: a.decline_reward, pendingRewardHbar: a.pending_reward / 1e8, stakePeriodStart: a.stake_period_start });
  await sleep(100);
}
console.table(proxyInfo);

// Undelegation contract: try sourcify ABI
const undel = state.undelegationContractAddress!;
let undelInfo: Record<string, unknown> = { evm: undel, id: evmToId(undel) };
try {
  const r = await fetch(`https://sourcify.dev/server/v2/contract/295/${undel}?fields=abi,compilation`);
  const j = (await r.json()) as { abi?: unknown[]; compilation?: { name: string } };
  undelInfo.sourcifyName = j.compilation?.name ?? null;
  if (j.abi) {
    saveJson('sourcify-stader-undelegation.json', j);
    const u = new ContractReader(m, undel, j.abi as any);
    const fns = (j.abi as Array<{ type: string; name: string; inputs: unknown[]; stateMutability: string }>).filter((f) => f.type === 'function' && f.inputs.length === 0 && (f.stateMutability === 'view' || f.stateMutability === 'pure'));
    for (const f of fns) {
      try {
        undelInfo[f.name] = String((await u.call(f.name))[0]);
      } catch (e) {
        undelInfo[f.name] = 'ERR';
      }
    }
    undelInfo.functions = (j.abi as Array<{ type: string; name: string; inputs: Array<{ type: string }> }>).filter((f) => f.type === 'function').map((f) => `${f.name}(${f.inputs.map((i) => i.type).join(',')})`);
  }
} catch (e) {
  undelInfo.err = String(e);
}
const ua = await m.get<any>(`/accounts/${evmToId(undel)}?transactions=false`);
undelInfo.balanceHbar = ua.balance.balance / 1e8;
undelInfo.stakedNode = ua.staked_node_id;
const uc = await m.get<any>(`/contracts/${evmToId(undel)}`);
undelInfo.created = uc.created_timestamp;
undelInfo.adminKey = uc.admin_key;
console.log('undelegation', undelInfo);

const sa = await m.get<any>(`/accounts/0.0.1412503?transactions=false`);
const out = {
  readAt: new Date().toISOString(),
  staking: { id: '0.0.1412503', evm: STAKING, ...state, accountBalanceHbar: sa.balance.balance / 1e8, stakedNode: sa.staked_node_id, rateHbarPerHbarx: Number(state.getExchangeRate) / 1e8 },
  hbarx: { id: '0.0.834116' },
  nodeProxies: proxyInfo,
  undelegation: undelInfo,
};
saveJson('stader-state.json', out);
