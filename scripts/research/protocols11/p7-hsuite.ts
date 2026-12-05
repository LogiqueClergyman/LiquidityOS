/** p7: HbarSuite / SilkSuite DEX (smart-node DEX). Pools, fixed APR, volumes, fees; on-chain settlement pattern of the top pools.
 * API: https://tomachi.silksuite.app (the old mainnet-snN.hbarsuite.network hosts 301-redirect there). */
import { mirrorFor } from '../../../src/data/readers.ts';
import { cachedGet, saveJson, DEV_START, iso, requestCount } from './lib11.ts';

const B = 'https://tomachi.silksuite.app';
type Pool = { walletId: string; feesId: string; name: string; created_at: string; is_running: boolean; fixed_apr: string; maxSlippageAllowed: number; type: string; tokens: { base: { id: string; symbol: string }; swap: { id: string; symbol: string } }; asset?: unknown; [k: string]: unknown };
const pools = await cachedGet<Pool[]>('hsuite-pools-list.json', `${B}/pools/list`);
const vols = await cachedGet<Array<{ ticker: string; pool: string; daily: string; '7day': string; '30day': string; total: string }>>('hsuite-volumes.json', `${B}/dex/analytics/volumes`);
const dex = await cachedGet<unknown>('hsuite-dex-stats.json', `${B}/smart-node/hsuite/dex`);
const tick = await cachedGet<Array<{ ticker_id: string; pool_id: string; liquidity_in_usd: string }>>('hsuite-tickers-24h.json', `${B}/dex/analytics/tickers?unique=true`);
const liq = new Map(tick.map((t) => [t.pool_id, Number(t.liquidity_in_usd)]));
console.log('pool keys sample', Object.keys(pools[0]!));
const rows = pools.map((p) => {
  const v = vols.find((x) => x.pool === p.walletId);
  return {
    name: p.name, pool: p.walletId, fees: p.feesId, running: p.is_running, fixedApr: p.fixed_apr, type: p.type,
    created: iso(Number(p.created_at)), liqUsd: liq.get(p.walletId) ?? null,
    vol1d: v ? Number(v.daily) : null, vol7d: v ? Number(v['7day']) : null, vol30d: v ? Number(v['30day']) : null,
  };
}).sort((a, b) => (b.liqUsd ?? 0) - (a.liqUsd ?? 0));
console.table(rows.slice(0, 14));
console.log('pools', pools.length, 'running', pools.filter((p) => p.is_running).length, 'with fixed_apr>0', pools.filter((p) => Number(p.fixed_apr) > 0).length);
console.log(JSON.stringify(pools.find((p) => p.name === 'SILK/HBAR' || p.walletId === '0.0.10283476'), null, 1)?.slice(0, 2500));

// Daily volume history for the top pairs in the DEV window (specific_pair_volumes, one call per pair).
const top = ['SILK_HBAR', 'SILK_USDC', 'SILK_HSUITE', 'HSUITE_HBAR', 'HSUITE_USDC'];
const hist: Record<string, unknown> = {};
for (const t of top) {
  try {
    hist[t] = await cachedGet(`hsuite-pairvol-${t}.json`, `${B}/dex/analytics/specific_pair_volumes?ticker_id=${t}&start_time=${DEV_START * 1000}&end_time=${Date.now()}`);
  } catch (e) { hist[t] = { err: String(e).slice(0, 200) }; }
}
console.log('pair volume sample', JSON.stringify(hist).slice(0, 800));

// On-chain: who trades, how settlement works (one page of the SILK/USDC and HSUITE/HBAR pool accounts in the DEV window).
const m = mirrorFor('mainnet');
const onchain: Record<string, unknown> = {};
for (const acct of ['0.0.10283476', '0.0.10283410', '0.0.2960301']) {
  let next: string | null = `/transactions?account.id=${acct}&timestamp=gte:${DEV_START}&limit=100&order=desc`;
  let n = 0, ok = 0, pages = 0;
  const payers = new Map<string, number>();
  const memos = new Map<string, number>();
  let oldest = 0;
  while (next && pages < 30) {
    const p: { transactions: Array<{ transaction_id: string; result: string; consensus_timestamp: string; memo_base64: string; name: string }>; links: { next: string | null } } = await m.get(next);
    pages += 1;
    for (const t of p.transactions) {
      n += 1; if (t.result === 'SUCCESS') ok += 1;
      const payer = t.transaction_id.split('-')[0]!; payers.set(payer, (payers.get(payer) ?? 0) + 1);
      const memo = Buffer.from(t.memo_base64 ?? '', 'base64').toString('utf8').replace(/[0-9.,=]+/g, '#').slice(0, 50);
      memos.set(memo, (memos.get(memo) ?? 0) + 1);
      oldest = Number(t.consensus_timestamp);
    }
    next = p.links.next;
  }
  onchain[acct] = { txs: n, ok, pages, truncated: !!next, oldest: iso(oldest), distinctPayers: payers.size, topPayers: [...payers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5), topMemos: [...memos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6) };
  console.log(acct, onchain[acct]);
}
saveJson('hsuite-summary.json', { readAt: new Date().toISOString(), dexStats: dex, pools: rows, pairVolumes: hist, onchain });
console.log('requests', requestCount);
