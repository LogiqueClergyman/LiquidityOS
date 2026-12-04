import { CHAINLINK_AGGREGATOR_ABI, FACTORY_V2_ABI, PAIR_V1_ABI, POOL_V2_ABI } from '../abi/index.ts';
import { MAINNET, NETWORKS, TESTNET, type NetworkName } from '../config/constants.ts';
import { ContractReader, MirrorClient } from '../lib/mirror.ts';
import type { ClPoolState, CpPoolState, OraclePrice } from '../types.ts';

const mirrors = new Map<NetworkName, MirrorClient>();
export function mirrorFor(network: NetworkName): MirrorClient {
  let m = mirrors.get(network);
  if (!m) {
    m = new MirrorClient(NETWORKS[network].mirror);
    mirrors.set(network, m);
  }
  return m;
}

const Q96 = 2 ** 96;

/** p_raw = token1_raw per token0_raw from sqrtPriceX96. */
export function rawPriceFromSqrtX96(sqrtPriceX96: bigint): number {
  const s = Number(sqrtPriceX96) / Q96;
  return s * s;
}

/** USD per HBAR for a USDC(token0)/WHBAR(token1) pool. */
export function usdPerHbarFromRaw(pRaw: number, dec0: number, dec1: number): number {
  return 10 ** (dec1 - dec0) / pRaw;
}

/** LP share of the swap fee from Uniswap-v3 `feeProtocol` (low nibble = token0, high = token1). */
export function lpShareFromFeeProtocol(feeProtocol: number): number {
  const p0 = feeProtocol & 0x0f;
  return p0 === 0 ? 1 : 1 - 1 / p0;
}

function decimalsFor(network: NetworkName, evm: string): number {
  const toks = Object.values(NETWORKS[network].tokens);
  const t = toks.find((x) => x.evm.toLowerCase() === evm.toLowerCase());
  if (!t) throw new Error(`Unknown token ${evm} on ${network}`);
  return t.decimals;
}

export interface ReadOpts {
  block?: number;
  withFeeGrowth?: boolean;
}

export async function readClPool(network: NetworkName, opts: ReadOpts = {}): Promise<ClPoolState> {
  const cfg = network === 'testnet' ? TESTNET.saucer.v2.pool : MAINNET.saucer.v2.pool;
  const mirror = mirrorFor(network);
  const pool = new ContractReader(mirror, cfg.evm, POOL_V2_ABI);
  const block = opts.block;
  const [slot0, liq, fee, spacing, t0, t1] = await Promise.all([
    pool.call('slot0', [], { block }),
    pool.call('liquidity', [], { block }),
    pool.call('fee', [], { block }),
    pool.call('tickSpacing', [], { block }),
    pool.call('token0', [], { block }),
    pool.call('token1', [], { block }),
  ]);
  let fg0: string | undefined;
  let fg1: string | undefined;
  if (opts.withFeeGrowth) {
    const [a, b] = await Promise.all([pool.call('feeGrowthGlobal0X128', [], { block }), pool.call('feeGrowthGlobal1X128', [], { block })]);
    fg0 = (a[0] as bigint).toString();
    fg1 = (b[0] as bigint).toString();
  }
  const token0 = String(t0[0]);
  const token1 = String(t1[0]);
  const dec0 = decimalsFor(network, token0);
  const dec1 = decimalsFor(network, token1);
  const sqrtPriceX96 = slot0[0] as bigint;
  const S = usdPerHbarFromRaw(rawPriceFromSqrtX96(sqrtPriceX96), dec0, dec1);
  return {
    network,
    poolId: cfg.id,
    evm: cfg.evm,
    token0,
    token1,
    decimals0: dec0,
    decimals1: dec1,
    fee: Number(fee[0]),
    tickSpacing: Number(spacing[0]),
    lpShare: lpShareFromFeeProtocol(Number(slot0[5])),
    tick: Number(slot0[1]),
    sqrtPriceX96: sqrtPriceX96.toString(),
    liquidity: (liq[0] as bigint).toString(),
    priceUsdPerHbar: S,
    feeGrowthGlobal0X128: fg0,
    feeGrowthGlobal1X128: fg1,
    block,
    fetchedAt: Date.now(),
  };
}

export async function readCpPool(network: NetworkName): Promise<CpPoolState> {
  const mirror = mirrorFor(network);
  const id = network === 'testnet' ? TESTNET.saucer.v1.pair.id : MAINNET.saucer.v1.pair.id;
  const evm = network === 'testnet' ? TESTNET.saucer.v1.pair.evm : await mirror.contractEvmAddress(id);
  const pair = new ContractReader(mirror, evm, PAIR_V1_ABI);
  const [res, t0, t1, lp] = await Promise.all([pair.call('getReserves'), pair.call('token0'), pair.call('token1'), pair.call('lpToken')]);
  // LP supply lives on the HTS LP token (the mainnet pair has no totalSupply()).
  const lpNum = BigInt(String(lp[0])) & ((1n << 64n) - 1n);
  const lpTok = await mirror.get<{ total_supply: string }>(`/tokens/0.0.${lpNum}`);
  const ts = [BigInt(lpTok.total_supply)];
  const token0 = String(t0[0]);
  const token1 = String(t1[0]);
  const dec0 = decimalsFor(network, token0);
  const dec1 = decimalsFor(network, token1);
  const r0 = res[0] as bigint;
  const r1 = res[1] as bigint;
  // USD per HBAR = (USDC per HBAR) assuming token0 = USDC, token1 = WHBAR.
  const S = Number(r0) / 10 ** dec0 / (Number(r1) / 10 ** dec1);
  return {
    network,
    poolId: id,
    evm,
    token0,
    token1,
    decimals0: dec0,
    decimals1: dec1,
    reserve0: r0.toString(),
    reserve1: r1.toString(),
    totalSupply: (ts[0] as bigint).toString(),
    priceUsdPerHbar: S,
    feeRate: 0.003,
    lpShare: 5 / 6,
    fetchedAt: Date.now(),
  };
}

/** Chainlink HBAR/USD on Hedera testnet (reports the real market price). */
export async function readChainlinkHbarUsd(): Promise<OraclePrice> {
  const agg = new ContractReader(mirrorFor('testnet'), TESTNET.oracle.chainlinkHbarUsd, CHAINLINK_AGGREGATOR_ABI);
  const [round, dec] = await Promise.all([agg.call('latestRoundData'), agg.call('decimals')]);
  const decimals = Number(dec[0]);
  return {
    source: 'chainlink-hedera-testnet',
    priceUsd: Number(round[1] as bigint) / 10 ** decimals,
    updatedAt: Number(round[3] as bigint),
    roundId: (round[0] as bigint).toString(),
    fetchedAt: Date.now(),
  };
}

/** SaucerSwap V2 mint fee (tinycent) converted to tinybar at the worse of current/next rate. */
export async function readMintFeeTinybar(network: NetworkName = 'testnet'): Promise<{ tinycent: bigint; tinybar: bigint }> {
  const mirror = mirrorFor(network);
  const factoryId = network === 'testnet' ? TESTNET.saucer.v2.factory : '0.0.3946833';
  const factoryEvm = await mirror.contractEvmAddress(factoryId);
  const factory = new ContractReader(mirror, factoryEvm, FACTORY_V2_ABI);
  const [fee] = await factory.call('mintFee');
  const tinycent = fee as bigint;
  const rate = await mirror.exchangeRate();
  // tinybar = tinycent * hbar_equiv / cent_equiv (+1 for the contract's strict inequality)
  const conv = (r: { cent: number; hbar: number }) => (tinycent * BigInt(r.hbar)) / BigInt(r.cent) + 1n;
  const a = conv(rate.current);
  const b = conv(rate.next);
  return { tinycent, tinybar: a > b ? a : b };
}
