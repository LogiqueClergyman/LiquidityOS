/**
 * Probe 3: decode the 2026-07-11 incident window on the mainnet LendingPool (risk history only;
 * this lies in the holdout window and is NOT used for any economics).
 * Fetches all pool logs for [from, to) and decodes Borrow / LiquidationCall / FlashLoan / Paused.
 */
import { Interface } from 'ethers';
import { mirrorFor } from '../../../src/data/readers.ts';
import { saveJson, loadJson } from './lib10.ts';

const from = Date.parse(process.argv[2] ?? '2026-07-10T18:00:00Z') / 1000;
const to = Date.parse(process.argv[3] ?? '2026-07-12T00:00:00Z') / 1000;
const mirror = mirrorFor('mainnet');
const iface = new Interface([
  'event Deposit(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referral)',
  'event Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)',
  'event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint256 borrowRateMode, uint256 borrowRate, uint16 indexed referral)',
  'event Repay(address indexed reserve, address indexed user, address indexed repayer, uint256 amount)',
  'event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)',
  'event FlashLoan(address indexed target, address indexed initiator, address indexed asset, uint256 amount, uint256 premium, uint16 referralCode)',
  'event ReserveDataUpdated(address indexed reserve, uint256 liquidityRate, uint256 stableBorrowRate, uint256 variableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex)',
  'event Paused()',
  'event Unpaused()',
  'event ReserveUsedAsCollateralEnabled(address indexed reserve, address indexed user)',
  'event ReserveUsedAsCollateralDisabled(address indexed reserve, address indexed user)',
]);
const onchain = loadJson<{ reserves: Array<{ asset: string; symbol: string; cfg: { decimals: number } }> }>('onchain-mainnet.json');
const sym = new Map((onchain?.reserves ?? []).map((r) => [r.asset.toLowerCase(), { s: r.symbol, d: r.cfg.decimals }]));
const fmt = (asset: string, amt: bigint) => {
  const m = sym.get(asset.toLowerCase());
  return m ? `${(Number(amt) / 10 ** m.d).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${m.s}` : `${amt} ${asset}`;
};

interface Log { timestamp: string; topics: string[]; data: string; transaction_hash: string; index: number }
const logs = await mirror.paginate<Log>(
  `/contracts/0.0.7308459/results/logs?timestamp=gte:${from}.000000000&timestamp=lt:${to}.000000000&order=asc&limit=100`,
  'logs',
);
const rows: unknown[] = [];
const agg: Record<string, Record<string, number>> = {};
for (const l of logs) {
  let p;
  try { p = iface.parseLog({ topics: l.topics, data: l.data }); } catch { p = null; }
  const ts = new Date(Number(l.timestamp) * 1000).toISOString();
  if (!p) { rows.push({ ts, tx: l.transaction_hash, unknown: l.topics[0] }); continue; }
  const a = p.args;
  let line = '';
  switch (p.name) {
    case 'Borrow': line = `Borrow ${fmt(a.reserve, a.amount)} by ${a.onBehalfOf}`; (agg.borrow ??= {})[sym.get(a.reserve.toLowerCase())?.s ?? a.reserve] = ((agg.borrow ??= {})[sym.get(a.reserve.toLowerCase())?.s ?? a.reserve] ?? 0) + Number(a.amount) / 10 ** (sym.get(a.reserve.toLowerCase())?.d ?? 0); break;
    case 'LiquidationCall': line = `Liq user ${a.user} debt ${fmt(a.debtAsset, a.debtToCover)} -> coll ${fmt(a.collateralAsset, a.liquidatedCollateralAmount)} liquidator ${a.liquidator} aTok=${a.receiveAToken}`; break;
    case 'FlashLoan': line = `Flash ${fmt(a.asset, a.amount)} target ${a.target} init ${a.initiator}`; break;
    case 'Withdraw': line = `Withdraw ${fmt(a.reserve, a.amount)} user ${a.user} to ${a.to}`; break;
    case 'Deposit': line = `Deposit ${fmt(a.reserve, a.amount)} user ${a.user}`; break;
    case 'Repay': line = `Repay ${fmt(a.reserve, a.amount)} user ${a.user} repayer ${a.repayer}`; break;
    case 'ReserveDataUpdated': line = `RDU ${sym.get(a.reserve.toLowerCase())?.s} liqRate ${(Number(a.liquidityRate) / 1e25).toFixed(2)}% varRate ${(Number(a.variableBorrowRate) / 1e25).toFixed(2)}%`; break;
    default: line = p.name;
  }
  rows.push({ ts, tx: l.transaction_hash, ev: p.name, line });
  if (p.name !== 'ReserveDataUpdated') console.log(ts.slice(11, 19), l.transaction_hash.slice(0, 12), line);
}
console.log('agg', agg, 'logs', logs.length);
saveJson(`incident-${new Date(from * 1000).toISOString().slice(0, 13)}.json`, { from, to, rows });
