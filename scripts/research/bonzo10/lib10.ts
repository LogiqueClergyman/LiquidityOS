/** Shared helpers for the Bonzo Finance research probes (read-only). */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { mirrorFor } from '../../../src/data/readers.ts';

export const CACHE = 'data/cache/bonzo10';
mkdirSync(CACHE, { recursive: true });

export function saveJson(name: string, obj: unknown): void {
  writeFileSync(`${CACHE}/${name}`, JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}
export function loadJson<T>(name: string): T | undefined {
  const p = `${CACHE}/${name}`;
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : undefined;
}

/** Bonzo mainnet addresses from docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts (2026-12-05). */
export const BONZO = {
  mainnet: {
    registry: '0xE20273F10D1b85BaF56F6063cd5271C885427EC5',
    addressesProvider: '0x76b846DAB3646527bfb75952E1f33AfAA72B56D1',
    lendingPool: '0x236897c518996163E7b313aD21D1C9fCC7BA1afc',
    configurator: '0xf41332220e51Ca8dB22De683fB0157e644e7A963',
    collateralManager: '0x7687E1AaAD6cE335fb7d64ede7Dd7273De883698',
    aaveOracle: '0xc0Bb4030b55093981700559a0B751DCf7Db03cBB',
    priceOracle: '0x9F1981afD19e2881A4Acb39aa144c7fBc4a6D8b3',
    lendingRateOracle: '0x2a9272C588c8b6C04757577d08285211C18232DD',
    dataProvider: '0x78feDC4D7010E409A0c0c7aF964cc517D3dCde18',
    walletBalanceProvider: '0xD64ffB431cF66fDEDB6f98Af07c63F49295b69e5',
    wethGateway: '0x9a601543e9264255BebB20Cef0E7924e97127105',
  },
  testnet: {
    registry: '0xA5B57E3d0205436Eb3bb7d0F49bf1C9E399110F8',
    addressesProvider: '0x873575d4AeeBe015AcF3BB17AAa9DD248cc76D68',
    lendingPool: '0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2',
    configurator: '0x6Fa59558495a4D8B1701ab7924fc5a249d63cfF0',
    collateralManager: '0x35426e22F51165008fD594265b789C258f68D457',
    aaveOracle: '0x9B940a1e60D652bCaf09C1d2224d1A4a544FDFb0',
    priceOracle: '0xF6e755380518589dE02f0F6BaA1D291C016992Cb',
    lendingRateOracle: '0xeC4a61EEb3d4015CCed52E51697347bf893931E7',
    dataProvider: '0x121A2AFFA5f595175E60E01EAeF0deC43Cc3b024',
    walletBalanceProvider: '0xBB265cFA2Ccaa97260fAfd7303fCE751F3081d51',
    wethGateway: '0x16197Ef10F26De77C9873d075f8774BdEc20A75d',
  },
  /** Second testnet deployment, from the hak-bonzo-plugin's bonzo-contracts.json (GitHub main). */
  testnet2: {
    registry: '0x9c29f4f9BdDacB2De586d11e5DC8Aaf7065916b6',
    addressesProvider: '0xa184010a65343280e795eeF0B0B6eD870b551e6f',
    lendingPool: '0x7710a96b01e02eD00768C3b39BfA7B4f1c128c62',
    configurator: '0xCd97B221ddEd10E6d94B0f00D20aB94c52aC9352',
    collateralManager: '0x137c29aE0b52102aD109c502EF014ec5197DCCa2',
    aaveOracle: '0x4aa505a308EdBA7854C031976DB56A8Aa635d3a6',
    priceOracle: '0xd70c1Bd2d27d3b2016De045ED28329e714fB6E07',
    lendingRateOracle: '0xcAF8F3925F18C151906a59C6e51e14Caa07f16f1',
    dataProvider: '0xe7432d9012d2a6cd811FDf42ecE43a0aa680c958',
    walletBalanceProvider: '0x2D0c5133666113BB04d71D9Dbc34f0e2dc6B1F52',
    wethGateway: '0xA824820e35D6AE4D368153e83b7920B2DC3Cf964',
  },
} as const;
export type BonzoNet = keyof typeof BONZO;
export const chainOf = (n: BonzoNet): 'mainnet' | 'testnet' => (n === 'mainnet' ? 'mainnet' : 'testnet');

export const POOL_ABI = [
  'function getReservesList() view returns (address[])',
  'function paused() view returns (bool)',
  'function getAddressesProvider() view returns (address)',
  'function getReserveNormalizedIncome(address) view returns (uint256)',
  'function getReserveNormalizedVariableDebt(address) view returns (uint256)',
  'function getReserveData(address) view returns (tuple(tuple(uint256 data) configuration, uint128 liquidityIndex, uint128 variableBorrowIndex, uint128 currentLiquidityRate, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint8 id))',
  'function getUserAccountData(address) view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
  'function FLASHLOAN_PREMIUM_TOTAL() view returns (uint256)',
  'function LENDINGPOOL_REVISION() view returns (uint256)',
  'function MAX_NUMBER_RESERVES() view returns (uint256)',
];

export const PROVIDER_ABI = [
  'function getLendingPool() view returns (address)',
  'function getLendingPoolConfigurator() view returns (address)',
  'function getLendingPoolCollateralManager() view returns (address)',
  'function getPoolAdmin() view returns (address)',
  'function getEmergencyAdmin() view returns (address)',
  'function getPriceOracle() view returns (address)',
  'function getLendingRateOracle() view returns (address)',
  'function getMarketId() view returns (string)',
  'function owner() view returns (address)',
];

export const DP_ABI = [
  'function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])',
  'function getAllATokens() view returns (tuple(string symbol, address tokenAddress)[])',
  'function getReserveConfigurationData(address) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)',
  'function getReserveData(address) view returns (uint256 availableLiquidity, uint256 totalStableDebt, uint256 totalVariableDebt, uint256 liquidityRate, uint256 variableBorrowRate, uint256 stableBorrowRate, uint256 averageStableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp)',
  'function getReserveTokensAddresses(address) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)',
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];

export const ERC20_ABI = [
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function scaledTotalSupply() view returns (uint256)',
  'function UNDERLYING_ASSET_ADDRESS() view returns (address)',
  'function RESERVE_TREASURY_ADDRESS() view returns (address)',
  'function getIncentivesController() view returns (address)',
  'function POOL() view returns (address)',
];

export const ORACLE_ABI = [
  'function getAssetPrice(address) view returns (uint256)',
  'function getSourceOfAsset(address) view returns (address)',
  'function getFallbackOracle() view returns (address)',
  'function WETH() view returns (address)',
  'function owner() view returns (address)',
];

export const RAY = 10n ** 27n;
export const rayToNum = (x: bigint): number => Number(x) / 1e27;

export function reader(net: 'mainnet' | 'testnet', addr: string, abi: string[]): ContractReader {
  return new ContractReader(mirrorFor(net), addr, abi);
}

/** Decode the Aave v2 ReserveConfigurationMap bit layout (Bonzo may add caps in higher bits). */
export function decodeConfig(data: bigint) {
  const bits = (from: number, len: number) => Number((data >> BigInt(from)) & ((1n << BigInt(len)) - 1n));
  return {
    ltv: bits(0, 16),
    liqThreshold: bits(16, 16),
    liqBonus: bits(32, 16),
    decimals: bits(48, 8),
    active: bits(56, 1) === 1,
    frozen: bits(57, 1) === 1,
    borrowing: bits(58, 1) === 1,
    stableBorrowing: bits(59, 1) === 1,
    reserveFactor: bits(64, 16),
    // Aave v3 layout positions (for reference if Bonzo back-ported caps):
    v3_paused: bits(60, 1) === 1,
    v3_borrowCap: bits(80, 36),
    v3_supplyCap: bits(116, 36),
    high: (data >> 80n).toString(16),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
