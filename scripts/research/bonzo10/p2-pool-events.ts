/**
 * Probe 2: LendingPool event timeline (mainnet). Pages the pool's logs backwards from now and
 * counts events per UTC day and type. Used for the incident/pause timeline (risk history).
 * Usage: npx tsx p2-pool-events.ts [stopIsoDate] [contractId]
 */
import { id as keccakId } from 'ethers';
import { mirrorFor } from '../../../src/data/readers.ts';
import { saveJson } from './lib10.ts';

const stop = Date.parse(process.argv[2] ?? '2026-05-01T00:00:00Z') / 1000;
const contract = process.argv[3] ?? '0.0.7308459';
const mirror = mirrorFor('mainnet');

const SIGS = [
  'Deposit(address,address,address,uint256,uint16)',
  'Withdraw(address,address,address,uint256)',
  'Borrow(address,address,address,uint256,uint256,uint256,uint16)',
  'Repay(address,address,address,uint256)',
  'LiquidationCall(address,address,address,uint256,uint256,address,bool)',
  'ReserveDataUpdated(address,uint256,uint256,uint256,uint256,uint256)',
  'ReserveUsedAsCollateralEnabled(address,address)',
  'ReserveUsedAsCollateralDisabled(address,address)',
  'FlashLoan(address,address,address,uint256,uint256,uint16)',
  'Paused()',
  'Unpaused()',
  'Swap(address,address,uint256)',
  'RebalanceStableBorrowRate(address,address)',
];
const NAME = new Map(SIGS.map((s) => [keccakId(s).toLowerCase(), s.split('(')[0]!]));

interface Log { timestamp: string; topics: string[]; data: string; transaction_hash: string; index: number }
type DayRow = Record<string, number>;
const days: Record<string, DayRow> = {};
const pauses: Array<{ ts: string; tx: string; kind: string }> = [];
const samples: Record<string, Array<{ ts: string; tx: string; topics: string[]; data: string }>> = {};

let next: string | null = `/contracts/${contract}/results/logs?limit=100&order=desc`;
let pages = 0;
let oldest = Infinity;
while (next) {
  const page: { logs: Log[]; links: { next: string | null } } = await mirror.get(next);
  for (const l of page.logs) {
    const ts = Number(l.timestamp);
    oldest = Math.min(oldest, ts);
    if (ts < stop) { next = null; break; }
    const t0 = (l.topics[0] ?? '').toLowerCase();
    const name = NAME.get(t0) ?? `other:${t0.slice(0, 10)}`;
    const day = new Date(ts * 1000).toISOString().slice(0, 10);
    (days[day] ??= {})[name] = (days[day]![name] ?? 0) + 1;
    if (name === 'Paused' || name === 'Unpaused') pauses.push({ ts: new Date(ts * 1000).toISOString(), tx: l.transaction_hash, kind: name });
    const s = (samples[name] ??= []);
    if (s.length < 30) s.push({ ts: new Date(ts * 1000).toISOString(), tx: l.transaction_hash, topics: l.topics, data: l.data });
  }
  if (next !== null) next = page.links.next;
  pages += 1;
  if (pages % 20 === 0) console.log(`page ${pages} oldest ${new Date(oldest * 1000).toISOString()}`);
}
const out = { contract, stop: new Date(stop * 1000).toISOString(), pages, oldest: new Date(oldest * 1000).toISOString(), days, pauses, samples };
saveJson(`pool-events-${contract}.json`, out);
const dayKeys = Object.keys(days).sort();
for (const d of dayKeys) console.log(d, JSON.stringify(days[d]));
console.log('pages', pages);
