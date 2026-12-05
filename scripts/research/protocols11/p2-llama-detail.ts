/** p2: DefiLlama per-protocol detail for Hedera venues: DEV-window TVL path (>= 2026-09-05 only), hacks, methodology, links. */
import { cachedGet, saveJson, requestCount, DEV_START, sleep } from './lib11.ts';

const slugs = ['stader', 'hbarsuite', 'ichi', 'kea-credit', 'isle-finance', 'byzanlink-rwa-markets', 'bonzo-vaults', 'hliquity', 'pangolin-v2', 'h10x-index', 'csigma-finance', 'saucerswap-v2'];

type TvlPt = { date: number; totalLiquidityUSD: number };
type Detail = {
  name: string; description?: string; url?: string; methodology?: string; chainTvls: Record<string, { tvl: TvlPt[]; tokens?: Array<{ date: number; tokens: Record<string, number> }> }>;
  hallmarks?: Array<[number, string]>; audit_links?: string[]; github?: string[]; twitter?: string; misrepresentedTokens?: boolean; deadUrl?: boolean;
};

const out: Record<string, unknown> = {};
for (const s of slugs) {
  const d = await cachedGet<Detail>(`llama-protocol-${s}.json`, `https://api.llama.fi/protocol/${s}`);
  await sleep(250);
  const h = d.chainTvls?.Hedera?.tvl ?? [];
  const dev = h.filter((p) => p.date >= DEV_START);
  const first = dev[0];
  const last = dev[dev.length - 1];
  const tok = d.chainTvls?.Hedera?.tokens ?? [];
  const lastTok = tok[tok.length - 1];
  out[s] = {
    name: d.name,
    url: d.url,
    description: d.description,
    methodology: d.methodology,
    devStart: first ? { date: new Date(first.date * 1000).toISOString().slice(0, 10), tvl: first.totalLiquidityUSD } : null,
    devEnd: last ? { date: new Date(last.date * 1000).toISOString().slice(0, 10), tvl: last.totalLiquidityUSD } : null,
    devMin: dev.length ? Math.min(...dev.map((p) => p.totalLiquidityUSD)) : null,
    devMax: dev.length ? Math.max(...dev.map((p) => p.totalLiquidityUSD)) : null,
    devPoints: dev.length,
    hallmarksInDev: (d.hallmarks ?? []).filter(([t]) => t >= DEV_START),
    lastTokens: lastTok ? { date: new Date(lastTok.date * 1000).toISOString().slice(0, 10), tokens: lastTok.tokens } : null,
    audit_links: d.audit_links,
    github: d.github,
    twitter: d.twitter,
    deadUrl: d.deadUrl ?? false,
  };
  const o = out[s] as any;
  console.log(`\n## ${s}: ${d.name} url=${d.url}\n  ${(d.description ?? '').slice(0, 220)}\n  method: ${(d.methodology ?? '').slice(0, 260)}`);
  console.log(`  DEV TVL ${o.devStart?.date} $${o.devStart?.tvl?.toFixed(0)} -> ${o.devEnd?.date} $${o.devEnd?.tvl?.toFixed(0)} (min ${o.devMin?.toFixed(0)}, max ${o.devMax?.toFixed(0)}) hallmarks=${JSON.stringify(o.hallmarksInDev)}`);
  if (o.lastTokens) console.log(`  tokens ${o.lastTokens.date}: ${JSON.stringify(o.lastTokens.tokens).slice(0, 300)}`);
}
// Global hacks list for Hedera
const hacks = await cachedGet<Array<{ name: string; date: number; amount: number; chain: string[]; classification: string; technique: string }>>('llama-hacks.json', 'https://api.llama.fi/hacks');
const hh = hacks.filter((h) => (h.chain ?? []).includes('Hedera')).map((h) => ({ ...h, dateIso: new Date(h.date * 1000).toISOString().slice(0, 10) }));
console.log('\nHedera hacks:', JSON.stringify(hh, null, 1));
saveJson('llama-detail-summary.json', { protocols: out, hederaHacks: hh });
console.log('requests', requestCount);
