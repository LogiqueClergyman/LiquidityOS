/** Testnet acquisition quotes + xSAUCE ratios (read-only eth_call). */
import { Interface } from 'ethers';
import { ethCall, mirrorGet, politeJson, REST, saveJson } from './lib08.ts';
const ev = (id: string) => '0x' + Number(id.split('.')[2]).toString(16).padStart(40, '0');
const r1 = new Interface(['function getAmountsOut(uint256,address[]) view returns (uint256[])']);
const q2 = new Interface(['function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)']);
const ms = new Interface(['function sauceForxSauce(uint256) view returns (uint256)', 'function xSauceForSauce(uint256) view returns (uint256)']);
const WHBAR = '0.0.15058', SAUCE = '0.0.1183558', USDC = '0.0.5449', HBARX = '0.0.2231533', DAI = '0.0.5529';
const out: any = {};
async function v1(amountIn: bigint, path: string[]) {
  const r = r1.decodeFunctionResult('getAmountsOut', await ethCall('testnet', ev('0.0.19264'), r1.encodeFunctionData('getAmountsOut', [amountIn, path.map(ev)])));
  return (r[0] as bigint[]).map(String);
}
async function v2(amountIn: bigint, a: string, fee: number, b: string) {
  const path = ev(a) + fee.toString(16).padStart(6, '0') + ev(b).slice(2);
  try {
    const r = q2.decodeFunctionResult('quoteExactInput', await ethCall('testnet', ev('0.0.1390002'), q2.encodeFunctionData('quoteExactInput', [path, amountIn])));
    return String(r[0]);
  } catch (e) { return 'revert ' + (e as Error).message.slice(0, 80); }
}
out.v1_100HBAR_to_SAUCE = await v1(100n * 10n ** 8n, [WHBAR, SAUCE]);
out.v1_1000HBAR_to_SAUCE = await v1(1000n * 10n ** 8n, [WHBAR, SAUCE]);
out.v2_100HBAR_to_SAUCE_3000 = await v2(100n * 10n ** 8n, WHBAR, 3000, SAUCE);
out.v2_1000HBAR_to_SAUCE_3000 = await v2(1000n * 10n ** 8n, WHBAR, 3000, SAUCE);
out.v1_100HBAR_to_HBARX = await v1(100n * 10n ** 8n, [WHBAR, HBARX]);
out.v2_100USDC_to_DAI_500 = await v2(100n * 10n ** 6n, USDC, 500, DAI);
const mt = ev('0.0.1418650');
out.testnet_xSAUCE_per_SAUCE = Number((ms.decodeFunctionResult('sauceForxSauce', await ethCall('testnet', mt, ms.encodeFunctionData('sauceForxSauce', [10n ** 6n]))))[0]) / 1e6;
const mm = ev('0.0.1460199');
out.mainnet_SAUCE_per_xSAUCE = Number((ms.decodeFunctionResult('xSauceForSauce', await ethCall('mainnet', mm, ms.encodeFunctionData('xSauceForSauce', [10n ** 6n]))))[0]) / 1e6;
out.mainnet_sss = await politeJson(`${REST.mainnet}/stats/sss`).catch((e) => String(e));
console.log(JSON.stringify(out, null, 1));
saveJson('testnet-quotes.json', out);
