/**
 * Read-only on-chain verification of the testnet twin registry (config/pools.testnet.json): every token, pool, pair,
 * LP token, farm pid, MasterChef and staking-node fact is re-read from the testnet mirror node (eth_call + REST).
 * Used by `scripts/setup-earning.ts --verify` (and re-runnable whenever the registry is edited). Submits nothing.
 */
import { Interface } from 'ethers';
import { PAIR_V1_ABI, POOL_V2_ABI } from '../abi/index.ts';
import type { MirrorClient } from '../lib/mirror.ts';
import { masterChefIface } from './saucerswap-calls.ts';
import { longZeroOf, TESTNET_REGISTRY, type TestnetRegistry } from './testnet-pools.ts';

export interface TwinVerifyResult {
  item: string;
  ok: boolean;
  checks: string[];
  errors: string[];
}

const pool = new Interface(POOL_V2_ABI);
const pair = new Interface([...PAIR_V1_ABI, 'function factory() view returns (address)']);
const fac2 = new Interface(['function getPool(address,address,uint24) view returns (address)', 'function feeAmountTickSpacing(uint24) view returns (int24)']);
const fac1 = new Interface(['function getPair(address,address) view returns (address)']);
const mcExtra = new Interface(['function sauce() view returns (address)']);
const lc = (x: unknown): string => String(x).toLowerCase();

export async function verifyTestnetTwinsOnChain(mirror: Pick<MirrorClient, 'get' | 'ethCall' | 'paginate'>, reg: TestnetRegistry = TESTNET_REGISTRY, log: (m: string) => void = () => {}): Promise<TwinVerifyResult[]> {
  const call = async (i: Interface, to: string, fn: string, args: unknown[] = []) => i.decodeFunctionResult(fn, await mirror.ethCall(to, i.encodeFunctionData(fn, args)));
  const out: TwinVerifyResult[] = [];
  const result = (item: string): TwinVerifyResult & { check: (ok: boolean, what: string) => void } => {
    const r = { item, ok: true, checks: [] as string[], errors: [] as string[], check: (ok: boolean, what: string) => (ok ? r.checks : r.errors).push(what) };
    return r;
  };
  const finish = (r: ReturnType<typeof result>): void => {
    const { check: _c, ...rest } = r;
    rest.ok = rest.errors.length === 0;
    out.push(rest);
    log(`verify ${rest.item}: ${rest.ok ? 'OK' : 'FAILED'} — ${[...rest.checks.map((x) => `✓ ${x}`), ...rest.errors.map((x) => `✗ ${x}`)].join('; ')}`);
  };

  const tokens = result('tokens');
  for (const t of Object.values(reg.tokens)) {
    const info = await mirror.get<{ decimals: string; symbol: string }>(`/tokens/${t.id}`);
    tokens.check(Number(info.decimals) === t.decimals && info.symbol === t.symbol, `${t.symbol} ${t.id} decimals ${info.decimals} symbol ${info.symbol}`);
  }
  finish(tokens);

  const f2 = (await mirror.get<{ evm_address: string }>(`/contracts/${reg.contracts.v2Factory}`)).evm_address;
  const f1 = (await mirror.get<{ evm_address: string }>(`/contracts/${reg.contracts.v1Factory}`)).evm_address;
  for (const t of reg.twins) {
    const r = result(`${t.key} → ${t.contractId}`);
    const c = await mirror.get<{ evm_address: string }>(`/contracts/${t.contractId}`);
    r.check(lc(c.evm_address) === t.evm, `evm ${c.evm_address}`);
    if (t.kind === 'V2') {
      const [t0, t1, fee, sp, s0] = await Promise.all([call(pool, t.evm, 'token0'), call(pool, t.evm, 'token1'), call(pool, t.evm, 'fee'), call(pool, t.evm, 'tickSpacing'), call(pool, t.evm, 'slot0')]);
      r.check(lc(t0[0]) === t.token0.evm && lc(t1[0]) === t.token1.evm, `token0/token1 ${t.token0.symbol}/${t.token1.symbol}`);
      r.check(Number(fee[0]) === t.feeTier && Number(sp[0]) === t.tickSpacing, `fee ${fee[0]} spacing ${sp[0]}`);
      r.check(Number(s0[5]) === t.feeProtocol, `feeProtocol ${s0[5]}`);
      const viaFactory = await call(fac2, f2, 'getPool', [t.token0.evm, t.token1.evm, t.feeTier]);
      r.check(lc(viaFactory[0]) === t.evm, `factory getPool → ${lc(viaFactory[0])}`);
    } else {
      const [t0, t1, lp, fac] = await Promise.all([call(pair, t.evm, 'token0'), call(pair, t.evm, 'token1'), call(pair, t.evm, 'lpToken'), call(pair, t.evm, 'factory')]);
      r.check(lc(t0[0]) === t.token0.evm && lc(t1[0]) === t.token1.evm, `token0/token1 ${t.token0.symbol}/${t.token1.symbol}`);
      r.check(lc(lp[0]) === longZeroOf(t.lpToken), `lpToken ${t.lpToken}`);
      r.check(lc(fac[0]) === longZeroOf(reg.contracts.v1Factory), `factory ${reg.contracts.v1Factory}`);
      const viaFactory = await call(fac1, f1, 'getPair', [t.token0.evm, t.token1.evm]);
      r.check(lc(viaFactory[0]) === t.evm, `factory getPair → ${lc(viaFactory[0])}`);
      if (t.farm) {
        const info = await call(masterChefIface, reg.masterChef.evm, 'poolInfo', [t.farm.pid]);
        r.check(lc(info[0]) === longZeroOf(t.lpToken), `farm pid ${t.farm.pid} lpToken ${t.lpToken} allocPoint ${info[1]}`);
      }
    }
    finish(r);
  }

  const mc = result(`MasterChef ${reg.masterChef.id}`);
  const sauce = await call(mcExtra, reg.masterChef.evm, 'sauce');
  mc.check(lc(sauce[0]) === reg.tokens.SAUCE?.evm, `sauce() = ${lc(sauce[0])}`);
  const fee = await call(masterChefIface, reg.masterChef.evm, 'depositFee');
  mc.check(Number(fee[0]) === reg.masterChef.depositFeeTinycent, `depositFee ${fee[0]} tinycent`);
  const n = await call(masterChefIface, reg.masterChef.evm, 'poolLength');
  mc.check(Number(n[0]) > 0, `poolLength ${n[0]}`);
  finish(mc);

  const npm = result(`NPM ${reg.contracts.positionManager} SAUCE association (two-collect exits)`);
  const assoc = await mirror.get<{ tokens?: unknown[] }>(`/accounts/${reg.contracts.positionManager}/tokens?token.id=${reg.tokens.SAUCE?.id}`);
  npm.check((assoc.tokens?.length ?? 0) === 0, 'the NPM is not associated with SAUCE: exits collect SAUCE → us, WHBAR → NPM + unwrapWHBAR');
  finish(npm);

  const nodes = result('staking nodes');
  const list = await mirror.paginate<{ node_id: number }>('/network/nodes?limit=25', 'nodes');
  const ids = new Set(list.map((x) => x.node_id));
  nodes.check(reg.stakingNodeIds.every((id) => ids.has(id)), `nodes [${[...ids].sort((a, b) => a - b).join(', ')}] ⊇ registry [${reg.stakingNodeIds.join(', ')}]`);
  finish(nodes);
  return out;
}
