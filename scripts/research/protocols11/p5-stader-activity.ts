/** p5: Stader HBARX user activity in the DEV window: staking contract 0.0.1412503 and undelegation 0.0.1412465 results.
 * Counts stake/unStake/withdraw per day, success rate, distinct users, gas used, amounts; realized unbonding delay. */
import { mirrorFor } from '../../../src/data/readers.ts';
import { saveJson, DEV_START, iso } from './lib11.ts';

const m = mirrorFor('mainnet');
type Res = { timestamp: string; from: string; function_parameters: string; amount: number; gas_used: number; gas_limit: number; error_message: string | null; hash: string; call_result?: string };
const SEL: Record<string, string> = {
  '0x3a4b66f1': 'stake', '0x5d3eea91': 'unStake', '0x9e7acf5d': 'stakeWithNodes', '0x5a1b65ae': 'collectRewards', '0x417cf4aa': 'withdrawFromNodes', '0xe6aa216c': 'getExchangeRate',
  '0x2e1a7d4d': 'withdraw', '0x0b5d0ce3': 'undelegate',
};
const now = Math.floor(Date.now() / 1000);
let pages = 0;
async function all(contract: string): Promise<Res[]> {
  const out: Res[] = [];
  let next: string | null = `/contracts/${contract}/results?timestamp=gte:${DEV_START}&timestamp=lt:${now}&limit=100&order=asc`;
  while (next) {
    const p: { results: Res[]; links: { next: string | null } } = await m.get(next);
    pages += 1;
    out.push(...p.results);
    next = p.links.next;
  }
  return out;
}
function summarize(rows: Res[]) {
  const by: Record<string, { n: number; ok: number; users: Set<string>; gas: number[]; amountHbar: number; errors: Record<string, number> }> = {};
  for (const r of rows) {
    const s = SEL[(r.function_parameters ?? '').slice(0, 10)] ?? (r.function_parameters ?? '').slice(0, 10);
    const b = (by[s] ??= { n: 0, ok: 0, users: new Set(), gas: [], amountHbar: 0, errors: {} });
    b.n += 1;
    if (!r.error_message) { b.ok += 1; b.gas.push(r.gas_used); b.amountHbar += r.amount / 1e8; }
    else b.errors[r.error_message.slice(0, 74)] = (b.errors[r.error_message.slice(0, 74)] ?? 0) + 1;
    b.users.add(r.from);
  }
  const med = (a: number[]) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]! : null);
  return Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { n: v.n, ok: v.ok, users: v.users.size, gasMedian: med(v.gas), gasMax: v.gas.length ? Math.max(...v.gas) : null, sumAmountHbar: v.amountHbar, errors: v.errors }]));
}
const st = await all('0.0.1412503');
const un = await all('0.0.1412465');
const stS = summarize(st);
const unS = summarize(un);
console.log('staking', stS);
console.log('undelegation', unS);

// Per-day counts of user calls (stake/unStake ok)
const perDay: Record<string, { stake: number; unStake: number; withdraw: number }> = {};
for (const r of st) {
  const s = SEL[(r.function_parameters ?? '').slice(0, 10)];
  if (r.error_message || (s !== 'stake' && s !== 'unStake')) continue;
  const d = iso(Number(r.timestamp)).slice(0, 10);
  (perDay[d] ??= { stake: 0, unStake: 0, withdraw: 0 })[s] += 1;
}
for (const r of un) {
  if (r.error_message || SEL[(r.function_parameters ?? '').slice(0, 10)] !== 'withdraw') continue;
  const d = iso(Number(r.timestamp)).slice(0, 10);
  (perDay[d] ??= { stake: 0, unStake: 0, withdraw: 0 }).withdraw += 1;
}
const days = Object.keys(perDay).sort();
const lastStake = st.filter((r) => !r.error_message && SEL[(r.function_parameters ?? '').slice(0, 10)] === 'stake').pop();
const lastUnstake = st.filter((r) => !r.error_message && SEL[(r.function_parameters ?? '').slice(0, 10)] === 'unStake').pop();
const lastWithdraw = un.filter((r) => !r.error_message && SEL[(r.function_parameters ?? '').slice(0, 10)] === 'withdraw').pop();

// Realized unbonding: pair each user's unStake with their next successful withdraw
const unstakesByUser = new Map<string, number[]>();
for (const r of st) if (!r.error_message && SEL[(r.function_parameters ?? '').slice(0, 10)] === 'unStake') (unstakesByUser.get(r.from) ?? unstakesByUser.set(r.from, []).get(r.from)!).push(Number(r.timestamp));
const delays: number[] = [];
for (const r of un) {
  if (r.error_message || SEL[(r.function_parameters ?? '').slice(0, 10)] !== 'withdraw') continue;
  const q = unstakesByUser.get(r.from);
  if (!q?.length) continue;
  const t = q.shift()!;
  if (Number(r.timestamp) > t) delays.push((Number(r.timestamp) - t) / 3600);
}
delays.sort((a, b) => a - b);
const out = {
  window: [iso(DEV_START), iso(now)],
  pages,
  staking: stS,
  undelegation: unS,
  daysWithUserCalls: days.length,
  perDay,
  last: { stake: lastStake && iso(Number(lastStake.timestamp)), unStake: lastUnstake && iso(Number(lastUnstake.timestamp)), withdraw: lastWithdraw && iso(Number(lastWithdraw.timestamp)) },
  realizedUnstakeToWithdrawHours: { n: delays.length, min: delays[0], p10: delays[Math.floor(delays.length * 0.1)], median: delays[Math.floor(delays.length / 2)], p90: delays[Math.floor(delays.length * 0.9)] },
  sampleTx: { stake: lastStake?.hash, unStake: lastUnstake?.hash, withdraw: lastWithdraw?.hash },
};
saveJson('stader-activity.json', out);
console.log(JSON.stringify({ pages, days: days.length, last: out.last, delays: out.realizedUnstakeToWithdrawHours }, null, 1));
