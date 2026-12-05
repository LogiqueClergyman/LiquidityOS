/** p11: assemble data/cache/protocols11/scan.json from the probe caches (no network). */
import { loadJson, saveJson } from './lib11.ts';

const stState = loadJson<any>('stader-state.json')!;
const stDaily = loadJson<any[]>('stader-daily.json')!;
const stAct = loadJson<any>('stader-activity.json')!;
const prem = loadJson<any>('hbarx-premium-hourly.json')!.summary;
const hs = loadJson<any>('hsuite-summary.json')!;
const ichi = loadJson<any>('ichi-hedera.json')!;
const bz = loadJson<any>('bonzo-clm-usdc-hbar.json')!;
const rwa = loadJson<any>('rwa-venues.json')!;
const llama = loadJson<any[]>('llama-hedera-protocols.json')!;

const a = stDaily[0], z = stDaily[stDaily.length - 1];
const days = (z.ts - a.ts) / 86400;
const rateApr = ((z.rate / a.rate) ** (365 / days) - 1) * 100;
const emissionHbarDay = (Number(a.emissionTinybarPerSec) * 86400) / 1e8;
const runwayDays = z.rewardsBalHbar / emissionHbarDay;
const ppsApr = (s: any[]) => { const v = s.filter((x) => x.pricePerShare); const d = (Date.parse(v[v.length - 1].day) - Date.parse(v[0].day)) / 864e5; return ((v[v.length - 1].pricePerShare / v[0].pricePerShare) ** (365 / d) - 1) * 100; };

const scan = {
  generatedAt: new Date().toISOString(),
  window: { dev: ['2026-09-05', '2026-12-05'], note: 'economics use only the DEV window; holdout (pre-2026-09-05) not analysed' },
  context: { nativeStakingAprPct: 1.813, nativeStakingSource: '/network/stake max_staking_reward_rate_per_hbar=4967 tinybar/HBAR/day', pool2UsdPerDayAt2k: 9.0 },
  hederaTvlUsd: 17198157,
  llamaUniverse: llama.filter((p) => !['CEX', 'Bridge'].includes(p.category)).map((p) => ({ name: p.name, slug: p.slug, category: p.category, hederaTvl: Math.round(p.hederaTvl), deprecated: p.deprecated, deadUrl: p.deadUrl })),
  protocols: [
    {
      name: 'Stader (HBARX)', verdict: 'later', status: 'live',
      ids: { hbarx: '0.0.834116', staking: '0.0.1412503', undelegation: '0.0.1412465', rewards: '0.0.1412524', deprecatedStakingV1: '0.0.1027588 (paused)', deprecatedUndelegationV1: '0.0.1027587', owner: '0.0.833845 (2-of-3)', operator: '0.0.1375147 (single ED25519)', daoFeeAccount: '0.0.833842' },
      live: { rateHbarPerHbarx: stState.staking.rateHbarPerHbarx, tvlHbar: stState.staking.accountBalanceHbar, paused: stState.staking.paused, isStakePaused: stState.staking.isStakePaused, isUnstakePaused: stState.staking.isUnstakePaused, unbondingSec: Number(stState.undelegation.unbondingTime), timelockLockedPeriodSec: Number(stState.staking.lockedPeriod), holders: 21063 },
      dev: {
        rateStart: a.rate, rateEnd: z.rate, days, rateAprPct: rateApr,
        components: { subsidyHbarPerDayNet: emissionHbarDay * 0.88, subsidyAprPct: ((emissionHbarDay * 0.88) / stState.staking.accountBalanceHbar) * 365 * 100, nodeStakingNetAprPct: 1.61, daoFeePct: 12 },
        rewardsBalanceHbar: [a.rewardsBalHbar, z.rewardsBalHbar], rewardsRunwayDays: runwayDays,
        hbarxSupply: [a.totalSupplyHbarx, z.totalSupplyHbarx],
        activity: { stake: stAct.staking.stake, unStake: stAct.staking.unStake, withdraw: stAct.undelegation.withdraw, daysWithUserCalls: stAct.daysWithUserCalls, last: stAct.last, unstakeToClaimHours: stAct.realizedUnstakeToWithdrawHours },
        pool3DiscountPct: prem.premiumClosePct, arbHours: prem.hoursBuyAndUnstakeEdgeOver,
      },
      costsHbar: { stake: 1.404, unStake: 0.273, claim: 0.076, htsAllowance: 1.07 },
      usdPerDayPer1kExcessOverNative: 0.115, arbUsdPerDayPer1k: [0.14, 0.17],
      risks: ['subsidy runs out ~2027-08-30 at current emission (then ~1.6%/yr < native)', 'owner 2-of-3 can pause/redirect undelegation/rewards; timelock owner can move all funds after 4 h', 'unstake 24-27 h; instant exit costs ~0.33% (discount+fee)', 'daily blackout 23:55-00:10 UTC', 'TVL net outflow -7.6% in DEV'],
      testnet: 'none (mocks only); paper-mirror', plugin: 'hak-stader-plugin 1.0.1: peers OK, zod3 vs zod4, DEFAULT IDS POINT AT PAUSED V1 CONTRACTS -> do not use',
      effortHours: { paperReplayCandidate: [6, 8], executionEncoders: [4, 6], testnetSelfDeploy: [8, 12] },
    },
    {
      name: 'HbarSuite / SilkSuite DEX', verdict: 'never', status: 'live',
      api: 'https://tomachi.silksuite.app (mainnet-snN.hbarsuite.network 301 -> here)',
      settlement: 'pools are Hedera accounts with 3-of-4 threshold keys (smart nodes); atomic multi-party CRYPTOTRANSFER co-signed by user; ~1% fee in HBAR to 0.0.1786674',
      tvlUsd: 1983467, topPools: hs.pools.slice(0, 6), onchainDev: hs.onchain, tokens: { SILK: '0.0.10174655', HSUITE: '0.0.786931' },
      reasons: ['every pool contains SILK or HSUITE (directional exposure outside mandate)', '1% swap fee', 'off-chain node custody; agent must sign node-prepared tx', 'testnet nodes dead'],
      effortHours: [16, 24], testnet: 'dead (Cloudflare 530/1016)',
    },
    {
      name: 'ICHI (SaucerSwap ALM)', verdict: 'never', status: 'live-decaying (keeper rebalances, 0 deposits in DEV for top vaults)',
      factory: ichi.factory, tvlUsd: Math.round(ichi.vaults.reduce((s: number, v: any) => s + (v.tvlUsd ?? 0), 0)), devPerformance: ichi.devPerformance.slice(0, 6), effortHours: [6, 10], testnet: 'unknown',
    },
    {
      name: 'Bonzo Vaults', verdict: 'never', status: 'live ($176k)',
      clmUsdcHbar: { vault: '0.0.10164469', strategy: '0.0.10164472', marketedApyPct: 104.5, vsHodlPct: bz.vsHodlPct, vsHodlBpPerDay: bz.vsHodlBpPerDay, sub30: bz.sub30 }, effortHours: [6, 10], testnet: 'unknown',
    },
    {
      name: 'RWA credit (Isle Finance, Byzanlink, Kea Credit)', verdict: 'never (out of mandate)',
      venues: {
        isleWuren: { id: rwa['isle-wuren'].id, tvlUsd: Number(rwa['isle-wuren'].totalAssets) / 1e6, ppsAprPct: ppsApr(rwa['isle-wuren'].series), devCalls: rwa['isle-wuren'].devCalls.total },
        isleChipRight: { id: rwa['isle-chipright'].id, tvlUsd: Number(rwa['isle-chipright'].totalAssets) / 1e6, ppsAprPct: ppsApr(rwa['isle-chipright'].series), devCalls: rwa['isle-chipright'].devCalls.total },
        byzanlink: { id: rwa['byzanlink-credible-payfi'].id, tvlUsd: Number(rwa['byzanlink-credible-payfi'].totalAssets) / 1e6, ppsAprPct: ppsApr(rwa['byzanlink-credible-payfi'].series), whitelist: rwa['byzanlink-credible-payfi'].maxDepositRandom === '0', devCalls: rwa['byzanlink-credible-payfi'].devCalls.total },
        keaFactory: { id: rwa['kea-invoice-factory'].id, devCalls: rwa['kea-invoice-factory'].devCalls.total, llamaTvlConstant: 2975875 },
      },
      reasons: ['single-borrower private credit, book accrual not market value', 'not a USD stablecoin', 'KYC/whitelist; cycle-based redemption', 'no testnet'],
    },
    { name: 'HLiquity', verdict: 'never', status: 'DefiLlama deadUrl; $87k [U on-chain]' },
    { name: 'Pangolin V2 / H10X / cSigma', verdict: 'never', status: 'TVL $14k / $1.7k / $73' },
    { name: 'Bonzo Lend / Sirio / HeliSwap / Bubbleswap / Tangent', verdict: 'never', status: 'exploited or deprecated' },
  ],
  recommendation: { now: 'none (keep SaucerSwap pool 2/6; natively stake idle HBAR)', later: ['Stader HBARX gated idle-HBAR parking + discount-aware exit router, paper-only on testnet, own encoders'], never: ['HbarSuite/SilkSuite', 'ICHI', 'Bonzo Vaults', 'RWA credit pools', 'HLiquity', 'Pangolin', 'H10X', 'cSigma', 'exploited/deprecated venues'] },
  requestsApprox: { defillama: 16, mirror: 2400, saucerswapRest: 5, silksuiteApi: 9, sourcify: 8, github: 25, stader: 6 },
};
saveJson('scan.json', scan);
console.log('scan.json written', JSON.stringify(scan.protocols[0]?.dev?.components), 'runway', runwayDays.toFixed(0), 'apr', rateApr.toFixed(2));
