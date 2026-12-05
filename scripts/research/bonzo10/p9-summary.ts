/**
 * Probe 9: assemble data/cache/bonzo10/bonzo-scan.json from the probe caches and print the report tables.
 * Economics use ONLY the DEV window (2026-09-05 onward). Holdout (2026-06-06 → 2026-09-05) is not used.
 */
import { loadJson, saveJson } from './lib10.ts';

type Any = Record<string, any>;
const onchain = loadJson<Any>('onchain-mainnet.json')!;
const t1 = loadJson<Any>('onchain-testnet.json')!;
const t2 = loadJson<Any>('onchain-testnet2.json')!;
const dev = loadJson<Any>('dev-series-daily.json');
const gas = loadJson<Any>('gas-prehold.json')!;
const rewards = loadJson<Any>('rewards-controller.json');
const admin = loadJson<Any>('incentives-admin.json');
const sim = loadJson<Any>('gateway-sim.json');
const depth = loadJson<Any>('depth-check.json');
const events = loadJson<Any>('pool-events-0.0.7308459.json');

// ---- prices: oracle quotes in HBAR (18 dp); USDC quote gives HBAR/USD.
const res = onchain.reserves as Any[];
const usdc = res.find((r) => r.symbol === 'USDC')!;
const hbarUsd = 1e18 / Number(usdc.oraclePrice);
const SEC_YEAR = 365 * 86400;
const apy = (apr: number) => (1 + apr / SEC_YEAR) ** SEC_YEAR - 1;

const markets = res.map((r) => {
  const dec = r.cfg.decimals as number;
  const sup = Number(r.aSupply) / 10 ** dec;
  const debt = Number(r.vDebtSupply) / 10 ** dec;
  const held = Number(r.underlyingHeldByAToken) / 10 ** dec;
  const pxUsd = (Number(r.oraclePrice) / 1e18) * hbarUsd;
  return {
    symbol: r.symbol,
    asset: r.asset,
    aToken: r.aToken,
    decimals: dec,
    active: r.cfg.active,
    frozen: r.cfg.frozen,
    oraclePxUsd: pxUsd,
    aTokenSupply: sup,
    aTokenSupplyUsd: sup * pxUsd,
    totalDebt: debt,
    totalDebtUsd: debt * pxUsd,
    underlyingHeldByAToken: held,
    utilization: sup > 0 ? Math.min(1, (sup - held) / sup) : null,
    supplyApyPct: apy(r.liquidityRateApr) * 100,
    varBorrowApyPct: apy(r.variableBorrowRateApr) * 100,
    supplyCap: r.cfg.v3_supplyCap || null,
    borrowCap: r.cfg.v3_borrowCap || null,
    ltvPct: r.cfg.ltv / 100,
    liqThresholdPct: r.cfg.liqThreshold / 100,
    liqBonusPct: r.cfg.liqBonus / 100 - 100,
    reserveFactorPct: r.cfg.reserveFactor / 100,
    liquidityIndex: r.liquidityIndex,
    lastUpdate: r.lastUpdate,
    irStrategy: r.irStrategy,
  };
});
console.log('HBAR/USD (oracle)', hbarUsd.toFixed(5));
console.table(markets.map((m) => ({ sym: m.symbol, frozen: m.frozen, px: m.oraclePxUsd.toPrecision(3), supUsd: Math.round(m.aTokenSupplyUsd), debtUsd: Math.round(m.totalDebtUsd), held: m.underlyingHeldByAToken, util: m.utilization?.toFixed(4), sAPY: m.supplyApyPct.toFixed(4), bAPY: m.varBorrowApyPct.toFixed(4), cap: m.supplyCap, bcap: m.borrowCap, ltv: m.ltvPct, lt: m.liqThresholdPct, rf: m.reserveFactorPct })));

// ---- DEV window series
let devSummary: Any | null = null;
if (dev?.rows?.length) {
  const rows = dev.rows as Any[];
  devSummary = { days: rows.length, first: rows[0]?.day, last: rows.at(-1)?.day, pausedDays: rows.filter((r) => r.paused).length, assets: {} as Any };
  for (const sym of ['USDC', 'WHBAR', 'SAUCE', 'XSAUCE', 'HBARX']) {
    const s = rows.map((r) => r[sym]).filter(Boolean);
    const i0 = s[0].liquidityIndex, i1 = s.at(-1).liquidityIndex;
    const nDays = s.length - 1;
    const realized = i1 / i0 - 1;
    const px = markets.find((m) => m.symbol === sym)!.oraclePxUsd;
    devSummary.assets[sym] = {
      liquidityIndexStart: i0,
      liquidityIndexEnd: i1,
      realizedSupplyYield: realized,
      annualized: nDays > 0 ? (1 + realized) ** (365 / nDays) - 1 : null,
      usdPerDayOn1000: nDays > 0 ? (1000 * realized) / nDays : null,
      maxUtilization: Math.max(...s.map((x: Any) => x.utilization ?? 0)),
      minUtilization: Math.min(...s.map((x: Any) => x.utilization ?? 0)),
      daysUtilAbove90: s.filter((x: Any) => (x.utilization ?? 0) > 0.9).length,
      daysUtilAbove95: s.filter((x: Any) => (x.utilization ?? 0) > 0.95).length,
      maxAvailableLiquidity: Math.max(...s.map((x: Any) => x.availableLiquidity)),
      maxAvailableLiquidityUsd: Math.max(...s.map((x: Any) => x.availableLiquidity)) * px,
      daysWithdraw1kPossible: rows.filter((r) => !r.paused && r[sym] && r[sym].availableLiquidity * px >= 1000).length,
      daysWithdraw2kPossible: rows.filter((r) => !r.paused && r[sym] && r[sym].availableLiquidity * px >= 2000).length,
      liquidityRateAprRange: [Math.min(...s.map((x: Any) => x.liquidityRateApr)), Math.max(...s.map((x: Any) => x.liquidityRateApr))],
      lastStateUpdate: new Date(Math.max(...s.map((x: Any) => x.lastUpdate)) * 1000).toISOString(),
    };
  }
  console.log(JSON.stringify(devSummary, null, 1));
}

// ---- costs (pre-holdout measured gas; priced at today's HBAR)
const USD_PER_GAS = 0.0834 * 1e-6; // measured 2026-06-04: fee 1.752242 HBAR for 1,752,242 gas at $0.0834/HBAR (= Hedera's fixed USD gas price)
const ALLOWANCE_USD = 0.05; // HTS AccountAllowanceApprove (research/README §5)
const g = gas.table as Any;
const usd = (gasUnits: number) => gasUnits * USD_PER_GAS;
const costs = {
  hbarUsdNow: hbarUsd,
  usdPerGas: USD_PER_GAS,
  usdcDeposit: { gasMedian: g['deposit:USDC'].gasUsedMedian, usd: usd(g['deposit:USDC'].gasUsedMedian) },
  usdcWithdraw: { gasMedian: g['withdraw:USDC'].gasUsedMedian, gasMax: g['withdraw:USDC'].gasUsedMax, usd: usd(g['withdraw:USDC'].gasUsedMedian) },
  hbarDepositViaGateway: { gas: 1752242, usd: usd(1752242) },
  hbarWithdrawViaGateway: { gas: 2714599, usd: usd(2714599) },
  allowanceUsd: ALLOWANCE_USD,
};
const usdcRoundTrip = ALLOWANCE_USD + costs.usdcDeposit.usd + costs.usdcWithdraw.usd;
const hbarRoundTrip = costs.hbarDepositViaGateway.usd + costs.hbarWithdrawViaGateway.usd + ALLOWANCE_USD; // aWHBAR approve to gateway (ERC-20 approve; ~allowance-sized cost, UNVERIFIED)
const breakEven = (costUsd: number, apyPct: number, notional = 1000) => costUsd / ((notional * apyPct) / 100 / 365);
const be = Object.fromEntries([0.5, 1, 2, 3, 5].map((a) => [`${a}%`, { usdcDays: breakEven(usdcRoundTrip, a), hbarDays: breakEven(hbarRoundTrip, a) }]));
console.log('roundtrip USDC $', usdcRoundTrip.toFixed(3), 'HBAR $', hbarRoundTrip.toFixed(3));
console.table(be);

const scan = {
  generatedAt: new Date().toISOString(),
  method: 'read-only mirror-node eth_call (latest + historical at daily blocks), mirror REST logs/results, Bonzo data API (mainnet-data-staging), DeFiLlama, GitHub/npm. Economics from DEV window only (>= 2026-09-05).',
  verdict: 'NOT USABLE: Bonzo Lend mainnet exploited 2026-07-11 (Supra oracle / SAUCE price manipulation, ~$9.05M), LendingPool paused since 2026-07-11T01:40:59Z, all reserves frozen, aTokens hold 0 underlying, rates ~0, no incentives.',
  protocol: {
    fork: 'Aave v2 (LendingPool revision 4 on mainnet; v3-style supply/borrow caps packed into ReserveConfigurationMap bits 80-151; Aave-v3-style RewardsController for incentives; custom WHBARGateway 0.0.10071466 for native HBAR)',
    mainnet: { addressesProvider: onchain.provider, pool: onchain.pool, oracle: onchain.oracle, proxySlots: admin?.proxySlots, aTokenIsHts: admin?.aTokenIsHts, whbarGateway: '0.0.10071466 (0xa7e46f496b088a8f8ee35b74d7e58d6ce648ae64)', sweepRecipient: '0.0.10940273 (0x189615b9173cb54396bd4c2c54d5c264318fe990, upgradeable proxy, created 2026-10-31)' },
    testnetDocsDeployment: { provider: t1.provider, pool: t1.pool, reserves: (t1.reserves as Any[]).map((r) => ({ symbol: r.symbol, asset: r.asset, aToken: r.aToken, liquidityIndex: r.liquidityIndex, lastUpdate: r.lastUpdate, frozen: r.cfg.frozen })) },
    testnetAppDeployment: { provider: t2.provider, pool: t2.pool, reserves: (t2.reserves as Any[]).map((r) => ({ symbol: r.symbol, asset: r.asset, aToken: r.aToken, liquidityIndex: r.liquidityIndex, lastUpdate: r.lastUpdate, frozen: r.cfg.frozen })) },
  },
  markets,
  incentives: rewards,
  simulations: sim,
  incidentTimeline: {
    exploit: '2026-07-11T00:51:47Z borrow 6,634,528 USDC + 00:51:57Z 34,518,389 WHBAR by 0x9A4966152F6e10b33Cb7a37975e8619816d6a494 against 250 SAUCE collateral (deposited 00:39:53Z)',
    paused: '2026-07-11T01:40:59Z (tx 0x4308e96070...)',
    adminRepokes: '2026-07-15 rescue flash loans by 0x767E6C54...; 2026-07-27..2026-08-06 admin unpause→repay→pause txs (incl. 7.965M HBARX, 3.15M XSAUCE, 1.8M BONZO, 42.3 WETH repaid on behalf of 0.0.683607), rates set ~0 on 2026-08-06',
    aTokenUpgradeAndSweep: '2026-11-02 aToken implementations upgraded (impl 0x8f00b35f...) and underlying moved to 0.0.10940273',
    defillamaHack: { date: '2026-07-11', classification: 'Oracle Manipulation', amountUsd: 9050000 },
    eventCountsByDay: events?.days,
  },
  devWindow: devSummary,
  costs: { ...costs, usdcRoundTripUsd: usdcRoundTrip, hbarRoundTripUsd: hbarRoundTrip, breakEvenDaysOn1000ByHypotheticalApy: be, measuredGasWindow: '2026-05-10..2026-06-05 (pre-holdout)', gasTable: gas.table },
  holdoutDataPlan: {
    retrievable: depth,
    daily: { requests: 91 * (1 + 6), note: '1 blockAt + paused + 5×DataProvider.getReserveData per day; ~2.5-3 s per historical call; 4 workers ≈ 8-10 min' },
    hourly: { requests: 2184 * (1 + 6), note: '≈15.3k requests ≈ 1-1.5 h at 4 workers (≈3-4 rps)' },
    eventLevel: { requests: '≈150-300 log pages', note: 'ReserveDataUpdated (liquidityRate, liquidityIndex at every state change) + Deposit/Withdraw/Borrow/Repay/LiquidationCall/FlashLoan from /contracts/0.0.7308459/results/logs; exact; ~3-5 min' },
    caveat: 'holdout contains the 2026-07-11 exploit; yield after 2026-07-11 is zero and unwithdrawable',
  },
};
saveJson('bonzo-scan.json', scan);
console.log('wrote bonzo-scan.json');
