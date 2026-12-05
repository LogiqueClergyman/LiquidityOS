/** p1: DefiLlama scan of Hedera protocols (current TVL, category, chain split) + yields pools on Hedera. */
import { cachedGet, saveJson, requestCount } from './lib11.ts';

type Proto = {
  name: string; slug: string; category: string; chains: string[]; chainTvls: Record<string, number>;
  tvl: number; url?: string; parentProtocol?: string; deadUrl?: boolean; rugged?: boolean; deprecated?: boolean;
  listedAt?: number; audits?: string; audit_links?: string[]; github?: string[]; twitter?: string; change_1d?: number; change_7d?: number; change_1m?: number;
  misrepresentedTokens?: boolean; hallmarks?: unknown;
};

const protos = await cachedGet<Proto[]>('llama-protocols.json', 'https://api.llama.fi/protocols');
const hed = protos
  .filter((p) => p.chains?.includes('Hedera') || Object.keys(p.chainTvls ?? {}).some((k) => k.startsWith('Hedera')))
  .map((p) => ({
    name: p.name,
    slug: p.slug,
    category: p.category,
    parent: p.parentProtocol ?? null,
    hederaTvl: p.chainTvls?.Hedera ?? 0,
    hederaStaking: p.chainTvls?.['Hedera-staking'] ?? 0,
    hederaBorrowed: p.chainTvls?.['Hedera-borrowed'] ?? 0,
    totalTvl: p.tvl,
    chains: p.chains,
    change_1m: p.change_1m ?? null,
    url: p.url,
    listedAt: p.listedAt ? new Date(p.listedAt * 1000).toISOString().slice(0, 10) : null,
    deadUrl: p.deadUrl ?? false,
    rugged: p.rugged ?? false,
    deprecated: p.deprecated ?? false,
    audits: p.audits ?? null,
    github: p.github ?? [],
  }))
  .sort((a, b) => b.hederaTvl - a.hederaTvl);

saveJson('llama-hedera-protocols.json', hed);
console.log(`Hedera protocols: ${hed.length}`);
for (const p of hed.slice(0, 45)) {
  console.log(
    `${p.hederaTvl.toFixed(0).padStart(12)} ${p.category.padEnd(18)} ${p.name.padEnd(30)} slug=${p.slug} parent=${p.parent ?? '-'} chains=${p.chains.length} dep=${p.deprecated} dead=${p.deadUrl} 1m=${p.change_1m?.toFixed(1)}`,
  );
}

const chains = await cachedGet<Array<{ name: string; tvl: number }>>('llama-chains.json', 'https://api.llama.fi/v2/chains');
console.log('Hedera chain TVL now:', chains.find((c) => c.name === 'Hedera'));

type YPool = { chain: string; project: string; symbol: string; tvlUsd: number; apy: number | null; apyBase: number | null; apyReward: number | null; pool: string; apyMean30d?: number | null; stablecoin?: boolean; exposure?: string; poolMeta?: string | null; ilRisk?: string; underlyingTokens?: string[] };
const y = await cachedGet<{ data: YPool[] }>('llama-yields-pools.json', 'https://yields.llama.fi/pools');
const hy = y.data.filter((p) => p.chain === 'Hedera').sort((a, b) => b.tvlUsd - a.tvlUsd);
saveJson('llama-hedera-yields.json', hy);
console.log(`\nYield pools on Hedera: ${hy.length}`);
for (const p of hy.slice(0, 60)) {
  console.log(
    `${p.tvlUsd.toFixed(0).padStart(10)} ${p.project.padEnd(22)} ${p.symbol.padEnd(22)} apy=${p.apy?.toFixed(2)} base=${p.apyBase?.toFixed(2)} rew=${p.apyReward?.toFixed(2)} 30d=${p.apyMean30d?.toFixed(2)} meta=${p.poolMeta ?? ''} id=${p.pool}`,
  );
}
console.log('requests', requestCount);
