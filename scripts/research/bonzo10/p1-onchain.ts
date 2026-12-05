/** Probe 1: current on-chain state of Bonzo Lend (mainnet + testnet). Read-only mirror-node eth_calls. */
import { BONZO, POOL_ABI, PROVIDER_ABI, DP_ABI, ERC20_ABI, ORACLE_ABI, reader as reader0, decodeConfig, rayToNum, saveJson, chainOf, type BonzoNet } from './lib10.ts';
import { mirrorFor } from '../../../src/data/readers.ts';

const deployment = (process.argv[2] ?? 'mainnet') as BonzoNet;
const net = chainOf(deployment);
const A = BONZO[deployment];
const mirror = mirrorFor(net);
const reader = (_n: unknown, addr: string, abi: string[]) => reader0(net, addr, abi);

async function tryCall<T>(f: () => Promise<T>): Promise<T | string> {
  try {
    return await f();
  } catch (e) {
    return `ERR ${(e as Error).message.slice(0, 160)}`;
  }
}

const provider = reader(net, A.addressesProvider, PROVIDER_ABI);
const pool = reader(net, A.lendingPool, POOL_ABI);
const dp = reader(net, A.dataProvider, DP_ABI);

const out: Record<string, unknown> = { net, fetchedAt: new Date().toISOString() };
const prov: Record<string, unknown> = {};
for (const fn of ['getLendingPool', 'getLendingPoolConfigurator', 'getLendingPoolCollateralManager', 'getPoolAdmin', 'getEmergencyAdmin', 'getPriceOracle', 'getLendingRateOracle', 'getMarketId', 'owner']) {
  prov[fn] = await tryCall(async () => String((await provider.call(fn))[0]));
}
out.provider = prov;
console.log('provider', prov);

const poolInfo: Record<string, unknown> = {};
for (const fn of ['paused', 'getAddressesProvider', 'FLASHLOAN_PREMIUM_TOTAL', 'LENDINGPOOL_REVISION', 'MAX_NUMBER_RESERVES']) {
  poolInfo[fn] = await tryCall(async () => String((await pool.call(fn))[0]));
}
out.pool = poolInfo;
console.log('pool', poolInfo);

const list = (await pool.call('getReservesList'))[0] as string[];
const toks = await tryCall(async () => ((await dp.call('getAllReservesTokens'))[0] as Array<[string, string]>).map((t) => ({ symbol: t[0], address: t[1] })));
console.log('reserves', list.length, toks);

const reserves: unknown[] = [];
const oracleAddr = typeof prov.getPriceOracle === 'string' && prov.getPriceOracle.startsWith('0x') ? prov.getPriceOracle : A.aaveOracle;
const oracle = reader(net, oracleAddr, ORACLE_ABI);
for (const asset of list) {
  const rd = (await pool.call('getReserveData', [asset]))[0];
  const cfg = decodeConfig(BigInt(rd[0][0]));
  const dpr = await tryCall(async () => {
    const r = await dp.call('getReserveData', [asset]);
    return { availableLiquidity: r[0].toString(), totalStableDebt: r[1].toString(), totalVariableDebt: r[2].toString() };
  });
  const dpc = await tryCall(async () => {
    const r = await dp.call('getReserveConfigurationData', [asset]);
    return { decimals: Number(r[0]), ltv: Number(r[1]), lt: Number(r[2]), lb: Number(r[3]), rf: Number(r[4]), coll: r[5], borrowing: r[6], stable: r[7], active: r[8], frozen: r[9] };
  });
  const aTok = reader(net, rd[7], ERC20_ABI);
  const vDebt = reader(net, rd[9], ERC20_ABI);
  const under = reader(net, asset, ERC20_ABI);
  const [aSym, aSupply, aDec, aInc, aTreas, vSupply, uSym, uBalOfA] = await Promise.all([
    tryCall(async () => String((await aTok.call('symbol'))[0])),
    tryCall(async () => (await aTok.call('totalSupply'))[0].toString()),
    tryCall(async () => Number((await aTok.call('decimals'))[0])),
    tryCall(async () => String((await aTok.call('getIncentivesController'))[0])),
    tryCall(async () => String((await aTok.call('RESERVE_TREASURY_ADDRESS'))[0])),
    tryCall(async () => (await vDebt.call('totalSupply'))[0].toString()),
    tryCall(async () => String((await under.call('symbol'))[0])),
    tryCall(async () => (await under.call('balanceOf', [rd[7]]))[0].toString()),
  ]);
  const price = await tryCall(async () => (await oracle.call('getAssetPrice', [asset]))[0].toString());
  const src = await tryCall(async () => String((await oracle.call('getSourceOfAsset', [asset]))[0]));
  const r = {
    asset,
    symbol: uSym,
    id: Number(rd[11]),
    cfg,
    liquidityIndex: rayToNum(BigInt(rd[1])),
    variableBorrowIndex: rayToNum(BigInt(rd[2])),
    liquidityRateApr: rayToNum(BigInt(rd[3])),
    variableBorrowRateApr: rayToNum(BigInt(rd[4])),
    lastUpdate: new Date(Number(rd[6]) * 1000).toISOString(),
    aToken: rd[7],
    stableDebt: rd[8],
    variableDebt: rd[9],
    irStrategy: rd[10],
    aSym,
    aSupply,
    aDec,
    incentivesController: aInc,
    treasury: aTreas,
    vDebtSupply: vSupply,
    underlyingHeldByAToken: uBalOfA,
    dpReserve: dpr,
    dpConfig: dpc,
    oraclePrice: price,
    oracleSource: src,
  };
  reserves.push(r);
  console.log(JSON.stringify(r));
}
out.reserves = reserves;
out.oracle = {
  address: oracleAddr,
  weth: await tryCall(async () => String((await oracle.call('WETH'))[0])),
  fallback: await tryCall(async () => String((await oracle.call('getFallbackOracle'))[0])),
  owner: await tryCall(async () => String((await oracle.call('owner'))[0])),
};
console.log('oracle', out.oracle);
out.latestBlock = await mirror.latestBlock();
saveJson(`onchain-${deployment}.json`, out);
