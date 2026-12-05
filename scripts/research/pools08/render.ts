/**
 * Render markdown tables for research/08 from the cached JSON results, and write data/cache/pool-scan.json.
 *   npx tsx scripts/research/pools08/render.ts > data/cache/pools08/tables.md
 */
import { writeFileSync } from 'node:fs';
import { SCAN_JSON, loadJson, iso, NOW } from './lib08.ts';

const uni = loadJson<any>('universe.json', null);
const scr = loadJson<any>('screen.json', null);
const fai = loadJson<any>('faithful.json', null);
const tok = loadJson<any>('tokens.json', null);
const tn = loadJson<any>('testnet.json', null);
const lari = loadJson<any[]>('lari-current.json', [])[0];

const f0 = (x: number) => (Number.isFinite(x) ? Math.round(x).toLocaleString('en-US') : '—');
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '—');
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : '—');
const pct = (x: number) => `${(x * 100).toFixed(2).replace(/\.?0+$/, '')}%`;

function lariWeight(contractId: string): string {
  if (!lari) return '';
  const w = lari.inputsJson.pools.filter((p: any) => p.contractId === contractId && p.weight > 0).map((p: any) => `${p.weight}% ${p.currency}`);
  return w.join(' + ');
}

const out: string[] = [];
out.push('### Universe — V2 pools (all 56; sorted by 90-day mean volume)\n');
out.push('| REST id | Contract | Pair (tokenA/tokenB) | Token ids (dec) | Fee | Spacing | LP share | TVL now $ | TVL 90d avg $ | Vol 24h $ | Vol 7d avg $ | Vol 90d avg $ | Pool LP-fee APR 90d | LARI ep.80 | Created (age d) | DD |');
out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of [...uni.v2].sort((a: any, b: any) => b.vol90dAvg - a.vol90dAvg)) {
  out.push(
    `| ${r.id} | ${r.contractId} | ${r.tokenA.symbol}/${r.tokenB.symbol} | ${r.tokenA.id} (${r.tokenA.decimals}) / ${r.tokenB.id} (${r.tokenB.decimals}) | ${pct(r.fee)} | ${r.tickSpacing} | ${f3(r.lpShare)} | ${f0(r.tvlNowUsd)} | ${f0(r.tvl90dAvg)} | ${f0(r.vol24h)} | ${f0(r.vol7dAvg)} | ${f0(r.vol90dAvg)} | ${f1(r.lpFeeAprPct90d)}% | ${lariWeight(r.contractId)} | ${r.createdAt.slice(0, 10)} (${r.ageDays}) | ${r.tokenA.dd}${r.tokenB.dd} |`,
  );
}
out.push('\n### Universe — V1 pairs (top 40 of 2,694 by TVL)\n');
out.push('| REST id | Contract | Pair | Token ids (dec) | TVL now $ | TVL 90d avg $ | Vol 24h $ | Vol 7d avg $ | Vol 90d avg $ | Pool LP-fee APR 90d (0.25%) | Created (age d) |');
out.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of uni.v1) {
  out.push(
    `| ${r.id} | ${r.contractId} | ${r.tokenA.symbol}/${r.tokenB.symbol} | ${r.tokenA.id} (${r.tokenA.decimals}) / ${r.tokenB.id} (${r.tokenB.decimals}) | ${f0(r.tvlNowUsd)} | ${f0(r.tvl90dAvg)} | ${f0(r.vol24h)} | ${f0(r.vol7dAvg)} | ${f0(r.vol90dAvg)} | ${f1(r.lpFeeAprPct90d)}% | ${r.createdAt.slice(0, 10)} (${r.ageDays}) |`,
  );
}

if (scr) {
  out.push('\n### Screen (91 days, 2026-09-05 → 2026-12-05; full-range position, per day)\n');
  out.push('| Pool | Pair | Fee | TVL now $ | Vol/TVL per day | σ_day (1h RV) | Full-range fee yield bp/day (feeGrowth) | Fee proxy from volume bp/day | LVR σ²/8 bp/day | Fee/LVR | Median daily ratio | Days fee>LVR | Edge bp/day (FR) | LARI ep.80 |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of [...scr.v2, ...scr.v1]) {
    const u = (r.key.startsWith('v2') ? uni.v2 : uni.v1).find((x: any) => `${r.key}` === x.key);
    out.push(
      `| ${r.key} | ${r.pair} | ${pct(r.fee)} | ${f0(r.tvlNowUsd)} | ${f3(r.volOverTvlDay)} | ${f2(r.sigmaDayPct)}% | ${r.feeBpDay.toPrecision(3)} | ${r.feeProxyVolBpDay !== undefined ? r.feeProxyVolBpDay.toPrecision(3) : '(V1: = fee yield)'} | ${r.lvrBpDay.toPrecision(3)} | ${f2(r.ratio)} | ${f2(r.medianRatio)} | ${r.daysFeeBeatsLvr}/${r.days} | ${r.edgeBpDay.toPrecision(3)} | ${u?.contractId ? lariWeight(u.contractId) : ''} |`,
    );
  }
}

if (fai) {
  out.push('\n### Faithful per-swap scan ($2,000, fresh centred position every hour, 24 h hold; bp of initial value per window)\n');
  out.push('`w` = half-width in price (ticks rounded outward to spacing; 0.001 ⇒ 1–2 spacings). rel = LP − HODL (fees included, LARI excluded). CI = 90% day-block bootstrap of the mean. net = rel − $0.25 gas/mint-fee − rebalancing swap fee. LARI at epoch-80 weights/budget, SAUCE/HBAR valued at window start.\n');
  out.push('| Pool | w | n | mean rel | 90% CI | median | P(rel>0) | CVaR5 | fees | LP−HODL ex-fees | time in range | mean $ / window | rebal | net | LARI | rel+LARI | 90% CI | P(>0) | net+LARI | net+LARI $/day |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [k, p] of Object.entries<any>(fai.pools)) {
    for (const s of p.summary) {
      const netL = s.meanNetInclRebalPlusLariBp;
      out.push(
        `| ${k} ${p.cfg.pair} | ${s.w} | ${s.windows} | ${f1(s.meanRelBp)} | [${f1(s.ci90RelBp[0])}, ${f1(s.ci90RelBp[1])}] | ${f1(s.medianRelBp)} | ${(s.posShare * 100).toFixed(0)}% | ${f1(s.cvar5RelBp)} | ${f1(s.meanFeeBp)} | ${f1(s.meanIlBp)} | ${f2(s.meanTir)} | ${f2(s.meanRelUsd)} | ${f1(s.meanRebalBp)} | ${f1(s.meanNetInclRebalBp)} | ${f1(s.meanLariBp)} | ${f1(s.meanRelPlusLariBp)} | [${f1(s.ci90RelPlusLariBp[0])}, ${f1(s.ci90RelPlusLariBp[1])}] | ${(s.posSharePlusLari * 100).toFixed(0)}% | ${f1(netL)} | ${f2((netL / 1e4) * 2000)} |`,
      );
    }
  }
}

console.log(out.join('\n'));

// machine-readable bundle
const bundle = {
  generatedAt: iso(NOW),
  holdout: 'economics use only data with timestamp >= 2026-09-05T00:00:00Z',
  sources: {
    universe: 'GET https://api.saucerswap.finance/v2/pools, /pools, DAY candles /v2/pools/conversionRates/{id}, mirror /contracts/{id}, slot0/tickSpacing via mirror contracts/call',
    screen: 'HOUR candles (σ), feeGrowthGlobal0/1X128 + slot0 + liquidity at daily blocks via mirror historical contracts/call',
    faithful: 'mirror /contracts/{id}/results/logs?topic0=Swap (pool 9 from data/liquidityos.db read-only)',
    lari: 'GET https://api.saucerswap.finance/v2/rewards?display=true (epoch 80 = API id 84); github.com/saucerswaplabs/saucerswap-epoch-results',
  },
  universe: uni,
  screen: scr ? { ...scr, v2: scr.v2.map((r: any) => ({ ...r, daily: undefined })), v1: scr.v1.map((r: any) => ({ ...r, daily: undefined })) } : null,
  screenDaily: scr ? Object.fromEntries([...scr.v2, ...scr.v1].map((r: any) => [r.key, r.daily])) : null,
  faithful: fai,
  tokens: tok,
  testnet: tn,
  testnetQuotes: loadJson('testnet-quotes.json', null),
  lariEpoch80: lari,
  swapCountsSample: loadJson('swapcount.json', null),
  faithfulCapacity: Object.fromEntries([500, 5000, 10000, 25000].map((c) => [c, loadJson(`faithful-cap${c}.json`, null)])),
  v1Windows: loadJson('v1-windows.json', null),
  recommendation: {
    add: [
      { pool: 'v2:2', contractId: '0.0.3951117', pair: 'SAUCE/HBAR', fee: 0.003, widths: '±1–2%', capitalUsd: '2000–5000', backtestNetBpDay2k: { 'w0.01': 45.0, 'w0.02': 29.9 }, feesOnlyRelBpDay: { 'w0.01': -10.8, 'w0.02': -7.0 }, lariBpDay: { 'w0.01': 64.9, 'w0.02': 43.6 }, gate: 'LARI weight × budget × SAUCE price must exceed LVR+rebalance+gas; re-check each epoch', testnet: { v2: '0.0.2661057', restId: 1, fee: 3000, token0: 'WHBAR (flipped vs mainnet)', swaps7d: 110 } },
      { pool: 'v2:6', contractId: '0.0.3964790', pair: 'SAUCE/xSAUCE', fee: 0.0015, widths: '±0.25–0.5% skewed to xSAUCE drift', capitalUsd: '≤2000–3000', backtestNetBpDay2k: { 'w0.005': 12.0 }, feesOnlyRelBpDay: { 'w0.005': 2.2 }, lariBpDay: { 'w0.005': 11.9 }, testnet: { v2: null, create: 'NPM createAndInitializePoolIfNecessary(SAUCE 0.0.1183558, xSAUCE 0.0.1418651, 1500), poolCreateFee $10 ≈ 226 testnet HBAR; xSAUCE via Mothership 0.0.1418650 enter()' } },
    ],
    fallback: { pool: 'v1:156', contractId: '0.0.1461945', pair: 'SAUCE/HBAR V1 + farm', relPlusFarmBpDay: 1.45 },
    observeOnly: ['v2:9'],
    reject: ['v2:42', 'v2:43', 'v2:44', 'v2:45', 'v2:24', 'v2:37', 'v2:19', 'v2:46', 'v2:3 (too small)', 'v2:49 (too small)'],
  },
};
writeFileSync(SCAN_JSON, JSON.stringify(bundle, null, 1));
console.error(`wrote ${SCAN_JSON}`);
