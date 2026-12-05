/** Probe 8: can the mirror serve historical eth_call at holdout depth? Tests ONE call at a PRE-holdout block
 * (2026-06-01, before the 2026-06-06 holdout start) and reports success + latency only (no economics). */
import { BONZO, POOL_ABI, reader, saveJson } from './lib10.ts';
import { mirrorFor } from '../../../src/data/readers.ts';
const m = mirrorFor('mainnet');
const ts = Date.parse('2026-06-01T00:00:00Z') / 1000;
const t0 = Date.now();
const block = await m.blockAt(ts);
const t1 = Date.now();
const pool = reader('mainnet', BONZO.mainnet.lendingPool, POOL_ABI);
const paused = (await pool.call('paused', [], { block }))[0];
const t2 = Date.now();
const rd = await pool.call('getReserveData', ['0x000000000000000000000000000000000006f89a'], { block });
const t3 = Date.now();
const out = { ts, block, blockAtMs: t1 - t0, pausedCallOk: typeof paused === 'boolean', pausedMs: t2 - t1, getReserveDataOk: rd.length > 0, getReserveDataMs: t3 - t2 };
console.log(out);
saveJson('depth-check.json', out);
