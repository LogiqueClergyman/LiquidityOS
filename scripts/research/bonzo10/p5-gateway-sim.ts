/**
 * Probe 5: WETHGateway wiring (which WHBAR address it wraps through) and simulated (eth_call, no tx)
 * deposit/withdraw calls on each deployment to see how far execution gets (paused? reachable?).
 */
import { Interface } from 'ethers';
import { BONZO, chainOf, saveJson, type BonzoNet } from './lib10.ts';
import { mirrorFor } from '../../../src/data/readers.ts';
import { HttpError } from '../../../src/lib/http.ts';

const GW_ABI = [
  'function getWETHAddress() view returns (address)',
  'function owner() view returns (address)',
  'function depositETH(address lendingPool, address onBehalfOf, uint16 referralCode) payable',
  'function withdrawETH(address lendingPool, uint256 amount, address to)',
];
const POOL = new Interface([
  'function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
]);
const gw = new Interface(GW_ABI);
const USDC: Record<BonzoNet, string> = {
  mainnet: '0x000000000000000000000000000000000006f89a',
  testnet: '0x0000000000000000000000000000000000001549',
  testnet2: '0x0000000000000000000000000000000000001549',
};
// A long-zero "from" with no tokens / no allowance: we only want to see WHERE it reverts.
const FROM = '0x00000000000000000000000000000000000004d2';

function decodeRevert(e: unknown): string {
  if (e instanceof HttpError) {
    try {
      const j = JSON.parse(e.body) as { _status: { messages: Array<{ message: string; detail?: string; data?: string }> } };
      const m = j._status.messages[0]!;
      let reason = '';
      if (m.data && m.data.startsWith('0x08c379a0')) {
        reason = new Interface(['function Error(string)']).decodeFunctionData('Error', m.data)[0] as string;
      }
      return `${m.message} ${m.detail ?? ''} data=${(m.data ?? '').slice(0, 74)} reason=${JSON.stringify(reason)}`;
    } catch { return e.message.slice(0, 200); }
  }
  return String(e).slice(0, 200);
}

const out: Record<string, unknown> = {};
for (const dep of ['mainnet', 'testnet', 'testnet2'] as BonzoNet[]) {
  const m = mirrorFor(chainOf(dep));
  const A = BONZO[dep];
  const r: Record<string, unknown> = {};
  for (const fn of ['getWETHAddress', 'owner']) {
    try {
      const raw = await m.ethCall(A.wethGateway, gw.encodeFunctionData(fn, []));
      r[fn] = String(gw.decodeFunctionResult(fn, raw)[0]);
    } catch (e) { r[fn] = `ERR ${decodeRevert(e)}`; }
  }
  const sims: Array<[string, string, string, bigint?]> = [
    ['deposit USDC 0', A.lendingPool, POOL.encodeFunctionData('deposit', [USDC[dep], 0n, FROM, 0])],
    ['deposit USDC 1.0', A.lendingPool, POOL.encodeFunctionData('deposit', [USDC[dep], 1_000_000n, FROM, 0])],
    ['withdraw USDC 1.0', A.lendingPool, POOL.encodeFunctionData('withdraw', [USDC[dep], 1_000_000n, FROM])],
    ['gateway depositETH 1 HBAR', A.wethGateway, gw.encodeFunctionData('depositETH', [A.lendingPool, FROM, 0]), 100_000_000n],
  ];
  for (const [label, to, data, value] of sims) {
    try {
      const res = await m.ethCall(to, data, { from: FROM, value });
      r[label] = `OK ${res.slice(0, 66)}`;
    } catch (e) { r[label] = `REVERT ${decodeRevert(e)}`; }
  }
  out[dep] = r;
  console.log(dep, r);
}
saveJson('gateway-sim.json', out);
