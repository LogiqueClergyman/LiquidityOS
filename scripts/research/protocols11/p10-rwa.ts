/** p10: RWA stablecoin venues on Hedera (Isle Finance pools, Byzanlink Credible PayFi vault, Kea Credit factory).
 * ERC-4626 share price at DEV-window blocks, access checks (maxDeposit for a random address), user call activity, Sourcify status. */
import { mirrorFor } from '../../../src/data/readers.ts';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { saveJson, dayBlocks, iso, DEV_START } from './lib11.ts';

const m = mirrorFor('mainnet');
const V = {
  'isle-wuren': '0x53990bdEc017085153eB807236E744CA63C21fF4',
  'isle-chipright': '0xa605cA467E68dF89C59B5DEbAE71A24ce2863E91',
  'byzanlink-credible-payfi': '0x6b8dfA6aa5f803a886Beb2492eF3307EC0Ee16FB',
  'kea-invoice-factory': '0x79914D3C80246FBC9E40409C4688A4141A3abbCe',
} as const;
const ABI = [
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
  'function asset() view returns (address)', 'function totalAssets() view returns (uint256)', 'function totalSupply() view returns (uint256)',
  'function convertToAssets(uint256) view returns (uint256)', 'function maxDeposit(address) view returns (uint256)', 'function maxRedeem(address) view returns (uint256)',
  'function paused() view returns (bool)', 'function owner() view returns (address)', 'function totalPools() view returns (uint256)', 'function getAllPools() view returns (address[])',
];
const RANDOM = '0x00000000000000000000000000000000004c4b40'; // 0.0.5000000 (arbitrary non-whitelisted account)
const blocks = dayBlocks();
const sample = [0, 30, 60, blocks.length - 1].map((i) => blocks[i]!);
const out: Record<string, unknown> = {};
for (const [name, addr] of Object.entries(V)) {
  const r = new ContractReader(m, addr, ABI);
  const info: Record<string, unknown> = { addr };
  const c = await m.get<any>(`/contracts/${addr}`).catch(() => null);
  info.id = c?.contract_id; info.created = c ? iso(Number(c.created_timestamp)) : null; info.adminKey = c?.admin_key ?? null;
  for (const f of ['name', 'symbol', 'decimals', 'asset', 'totalAssets', 'totalSupply', 'paused', 'owner', 'totalPools']) {
    try { info[f] = String((await r.call(f))[0]); } catch { info[f] = 'n/a'; }
  }
  try { info.maxDepositRandom = String((await r.call('maxDeposit', [RANDOM]))[0]); } catch (e) { info.maxDepositRandom = `revert/n.a.`; }
  const dec = Number(info.decimals);
  if (Number.isFinite(dec) && info.totalSupply !== 'n/a') {
    const series = [];
    for (const [ts, block] of sample) {
      try {
        const [pps, ta, sup] = await Promise.all([r.call('convertToAssets', [10n ** BigInt(dec)], { block: block + 0 }), r.call('totalAssets', [], { block }), r.call('totalSupply', [], { block })]);
        series.push({ day: iso(ts).slice(0, 10), pricePerShare: Number(pps[0]) / 10 ** 6, totalAssets: Number(ta[0]) / 1e6, totalSupply: Number(sup[0]) / 10 ** dec });
      } catch (e) { series.push({ day: iso(ts).slice(0, 10), err: String(e).slice(0, 80) }); }
    }
    info.series = series;
  }
  // user calls in DEV window
  const res: Array<{ function_parameters: string; error_message: string | null; from: string; timestamp: string }> = [];
  let next: string | null = `/contracts/${addr}/results?timestamp=gte:${DEV_START}&limit=100&order=asc`;
  let pages = 0;
  while (next && pages < 10) { const p: any = await m.get(next); res.push(...p.results); next = p.links.next; pages++; }
  const sel: Record<string, { n: number; ok: number }> = {};
  for (const x of res) { const s = (x.function_parameters ?? '').slice(0, 10); (sel[s] ??= { n: 0, ok: 0 }).n++; if (!x.error_message) sel[s]!.ok++; }
  info.devCalls = { total: res.length, users: new Set(res.map((x) => x.from)).size, bySelector: sel, last: res.length ? iso(Number(res[res.length - 1]!.timestamp)) : null, truncated: !!next };
  try {
    const s = await fetch(`https://sourcify.dev/server/v2/contract/295/${addr}`);
    const j = (await s.json()) as { match?: string | null };
    info.sourcify = j.match ?? null;
  } catch { info.sourcify = 'err'; }
  out[name] = info;
  console.log(name, JSON.stringify(info, null, 1).slice(0, 1800));
}
saveJson('rwa-venues.json', out);
