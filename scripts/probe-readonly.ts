/**
 * Read-only integration probe (no keys, no transactions). Prints live state of every
 * data source the agent depends on. Usage: npm run probe
 */
import { readChainlinkHbarUsd, readClPool, readCpPool, readMintFeeTinybar, mirrorFor } from '../src/data/readers.ts';
import { fetchJson } from '../src/lib/http.ts';

function line(label: string, value: unknown): void {
  console.log(`${label.padEnd(34)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

async function main(): Promise<void> {
  const results: Record<string, 'PASS' | 'FAIL'> = {};
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      results[name] = 'PASS';
    } catch (err) {
      results[name] = 'FAIL';
      console.error(`  ${name} FAILED: ${(err as Error).message}`);
    }
  };

  await step('mainnet V2 pool 9', async () => {
    const p = await readClPool('mainnet', { withFeeGrowth: true });
    line('mainnet V2 pool 9 S (USD/HBAR)', p.priceUsdPerHbar.toFixed(6));
    line('  fee / spacing / lpShare / tick', [p.fee, p.tickSpacing, p.lpShare, p.tick]);
    line('  active liquidity', p.liquidity);
  });
  await step('mainnet V1 pool 160', async () => {
    const p = await readCpPool('mainnet');
    line('mainnet V1 pool 160 S (USD/HBAR)', p.priceUsdPerHbar.toFixed(6));
  });
  await step('testnet V2 pool', async () => {
    const p = await readClPool('testnet');
    line('testnet V2 S (tUSDC/HBAR)', p.priceUsdPerHbar.toFixed(6));
    line('  fee / spacing / lpShare / tick', [p.fee, p.tickSpacing, p.lpShare, p.tick]);
  });
  await step('testnet V1 pair', async () => {
    const p = await readCpPool('testnet');
    line('testnet V1 S (tUSDC/HBAR)', p.priceUsdPerHbar.toFixed(6));
  });
  await step('chainlink HBAR/USD', async () => {
    const o = await readChainlinkHbarUsd();
    line('Chainlink HBAR/USD (testnet feed)', `${o.priceUsd} (age ${Math.round(Date.now() / 1000 - o.updatedAt)}s)`);
  });
  await step('V2 mint fee', async () => {
    const f = await readMintFeeTinybar('testnet');
    line('V2 mint fee', `${f.tinycent} tinycent = ${f.tinybar} tinybar (${Number(f.tinybar) / 1e8} HBAR)`);
  });
  await step('mirror lag', async () => {
    const b = await mirrorFor('testnet').latestBlock();
    line('testnet mirror lag (s)', (Date.now() / 1000 - b.timestampTo).toFixed(1));
  });
  await step('V3 testnet orderbook (expected 503)', async () => {
    try {
      await fetchJson('https://testnet-orderbook-api.saucerswap.finance/books', { retries: 0, timeoutMs: 10_000 });
      line('V3 testnet /books', 'UP (revisit decision log §13)');
    } catch (e) {
      line('V3 testnet /books', `down: ${(e as Error).message.slice(0, 60)}`);
    }
  });

  console.log('\nSummary:', results);
  if (Object.values(results).includes('FAIL')) process.exitCode = 1;
}

main();
