/**
 * Probe 6: gas and HBAR cost of real Bonzo Lend user calls on mainnet, from mirror contract results in a
 * PRE-HOLDOUT window (default 2026-05-01 → 2026-06-05; i.e. before the 2026-06-06 holdout start and before the
 * 2026-07-11 exploit). Decodes deposit/withdraw args, msg.value, gas used, and the HBAR fee charged.
 */
import { Interface } from 'ethers';
import { mirrorFor } from '../../../src/data/readers.ts';
import { saveJson, sleep } from './lib10.ts';

const from = Date.parse(process.argv[2] ?? '2026-05-01T00:00:00Z') / 1000;
const to = Date.parse(process.argv[3] ?? '2026-06-05T00:00:00Z') / 1000;
const mirror = mirrorFor('mainnet');
const iface = new Interface([
  'function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function withdraw(address asset, uint256 amount, address to)',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)',
  'function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf)',
  'function setUserUseReserveAsCollateral(address asset, bool useAsCollateral)',
  'function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken)',
  'function flashLoan(address receiverAddress, address[] assets, uint256[] amounts, uint256[] modes, address onBehalfOf, bytes params, uint16 referralCode)',
]);
const SYM: Record<string, string> = {
  '0x000000000000000000000000000000000006f89a': 'USDC',
  '0x0000000000000000000000000000000000163b5a': 'WHBAR',
  '0x00000000000000000000000000000000000b2ad5': 'SAUCE',
  '0x00000000000000000000000000000000001647e8': 'XSAUCE',
  '0x00000000000000000000000000000000000cba44': 'HBARX',
};
interface Res { timestamp: string; from: string; function_parameters: string; amount: number; gas_used: number; gas_limit: number; gas_consumed?: number; error_message: string | null; hash: string; result?: string; status?: string }
const results = await mirror.paginate<Res>(
  `/contracts/0.0.7308459/results?timestamp=gte:${from}.000000000&timestamp=lt:${to}.000000000&order=asc&limit=100`,
  'results',
);
console.log('results', results.length);
const rows: Array<Record<string, unknown>> = [];
let feeLookups = 0;
for (const r of results) {
  let fn = r.function_parameters.slice(0, 10);
  let asset = '';
  let amount = '';
  try {
    const p = iface.parseTransaction({ data: r.function_parameters });
    if (p) {
      fn = p.name;
      if (p.args.asset) { asset = SYM[String(p.args.asset).toLowerCase()] ?? String(p.args.asset); amount = String(p.args.amount); }
    }
  } catch { /* unknown selector */ }
  const ok = !r.error_message || r.error_message === '0x';
  const row: Record<string, unknown> = {
    ts: new Date(Number(r.timestamp) * 1000).toISOString(), fn, asset, amount, value: r.amount, gasUsed: r.gas_used, gasLimit: r.gas_limit, ok, hash: r.hash,
  };
  // Fee charged: look up the transaction for a sample of deposit/withdraw calls (bounded).
  if ((fn === 'deposit' || fn === 'withdraw') && ok && feeLookups < 60) {
    try {
      const tx = await mirror.get<{ transactions: Array<{ charged_tx_fee: number; name: string; transaction_id: string }> }>(`/transactions?timestamp=${r.timestamp}`);
      const t = tx.transactions[0];
      if (t) { row.chargedFeeTinybar = t.charged_tx_fee; row.txName = t.name; row.txId = t.transaction_id; }
      feeLookups++;
      await sleep(150);
    } catch { /* ignore */ }
  }
  rows.push(row);
}
// Summaries
const summ: Record<string, { n: number; gasUsed: number[]; feeHbar: number[]; limit: number[] }> = {};
for (const r of rows) {
  if (!r.ok) continue;
  const k = `${r.fn}:${r.asset}`;
  const s = (summ[k] ??= { n: 0, gasUsed: [], feeHbar: [], limit: [] });
  s.n++;
  s.gasUsed.push(Number(r.gasUsed));
  s.limit.push(Number(r.gasLimit));
  if (r.chargedFeeTinybar !== undefined) s.feeHbar.push(Number(r.chargedFeeTinybar) / 1e8);
}
const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const table = Object.fromEntries(Object.entries(summ).map(([k, s]) => [k, { n: s.n, gasUsedMedian: med(s.gasUsed), gasUsedMax: Math.max(...s.gasUsed), gasLimitMedian: med(s.limit), feeHbarMedian: med(s.feeHbar), feeHbarMax: s.feeHbar.length ? Math.max(...s.feeHbar) : null, feeSamples: s.feeHbar.length }]));
console.table(table);
const failed = rows.filter((r) => !r.ok).length;
console.log('failed', failed, 'of', rows.length);
saveJson('gas-prehold.json', { window: [from, to], n: rows.length, failed, table, rows });
