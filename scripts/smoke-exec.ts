/**
 * On-chain smoke tests on Hedera testnet (tiny amounts, agent hot account).
 * Usage: npm run smoke -- <step> [...]
 *   status        balances + open positions (read-only)
 *   usdc [hbar]   acquire testnet USDC via V1 swapExactETHForTokens (default 150 HBAR)
 *   range-order   mint a tiny HBAR-only V2 range below the price, then exit (+burn)
 *   two-sided     mint a ±10% V2 position, then exit (+burn)
 *   v1            add V1 liquidity, then remove it
 * Every transaction is recorded in data/liquidityos.db (actions) and data/evidence.jsonl.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/config/env.ts';
import { Executor, type TxOutcome } from '../src/exec/tx.ts';
import { agentClient } from '../src/hedera/client.ts';
import { openDb } from '../src/store/db.ts';
import { SaucerSwapRail } from '../src/venues/saucerswap.ts';

const evidenceFile = resolve(ROOT, 'data', 'evidence.jsonl');
function evidence(step: string, o: TxOutcome, extra: Record<string, unknown> = {}): void {
  mkdirSync(resolve(ROOT, 'data'), { recursive: true });
  const row = { at: new Date().toISOString(), step, status: o.status, txId: o.txId, hashscan: o.hashscan, gasUsed: o.gasUsed, feeHbar: o.feeTinybar ? o.feeTinybar / 1e8 : undefined, ...extra };
  appendFileSync(evidenceFile, `${JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
  console.log(`  ${o.status.padEnd(10)} ${step.padEnd(22)} gas=${o.gasUsed ?? '-'} fee=${o.feeTinybar ? (o.feeTinybar / 1e8).toFixed(4) : '-'} HBAR  ${o.hashscan}`);
  if (o.status !== 'SUCCESS') console.log(`             error: ${o.errorMessage ?? ''}`);
}

async function main(): Promise<void> {
  const steps = process.argv.slice(2);
  const { client, hotId, agentKey } = agentClient();
  const db = openDb();
  const exec = new Executor(db, client, hotId, agentKey);
  const acct = await exec.mirror.get<{ evm_address: string }>(`/accounts/${hotId.toString()}`);
  const rail = new SaucerSwapRail(exec, hotId.toString(), acct.evm_address);

  const status = async () => {
    const b = await rail.balances();
    console.log(`hot ${hotId}: ${(Number(b.hbarTinybar) / 1e8).toFixed(4)} HBAR, ${(Number(b.usdc) / 1e6).toFixed(6)} USDC, V1 LP ${b.v1Lp}, V2 NFTs [${b.v2Serials.join(', ')}]`);
    for (const p of await rail.v2Positions()) console.log(`  V2 #${p.serial} [${p.tickLower},${p.tickUpper}] L=${p.liquidity} amt0=${p.amount0} amt1=${p.amount1}`);
    return b;
  };

  for (const step of steps) {
    console.log(`\n== ${step}`);
    if (step === 'status') await status();

    if (step === 'usdc') {
      const hbar = BigInt(Math.round(Number(steps[steps.indexOf('usdc') + 1] ?? 150) * 1e8)) || 15_000_000_000n;
      const quote = await rail.v1QuoteHbarToUsdc(hbar);
      const out = await rail.v1SwapHbarForUsdc(hbar, (quote * 995n) / 1000n);
      evidence('v1_swap_hbar_usdc', out, { hbarIn: hbar, quotedUsdc: quote });
      await status();
    }

    if (step === 'range-order') {
      const { state, pool } = await rail.v2Pool();
      const sp = state.tickSpacing;
      const tickUpper = Math.floor(state.tick / sp) * sp - sp; // strictly below the price → HBAR-only
      const tickLower = tickUpper - 13 * sp;
      const q = rail.quote(pool, tickLower, tickUpper, 0n, 200_000_000n); // 2 HBAR
      console.log(`  tick ${state.tick} → range [${tickLower},${tickUpper}] desired usdc=${q.amount0Desired} hbar=${q.amount1Desired}`);
      const m = await rail.v2Mint(q);
      evidence('v2_mint_range_order', m.outcome, { serial: m.serial, liquidity: m.liquidity, amount0: m.amount0, amount1: m.amount1 });
      if (m.serial !== undefined && m.liquidity !== undefined) {
        const x = await rail.v2Exit(m.serial, m.liquidity);
        evidence('v2_exit_range_order', x.outcome, { serial: m.serial, expected: x.expected });
        const bn = await rail.v2Burn(m.serial);
        evidence('v2_burn', bn, { serial: m.serial });
      }
      await status();
    }

    if (step === 'two-sided') {
      const { state, pool } = await rail.v2Pool();
      const sp = state.tickSpacing;
      const half = Math.round(Math.log(1.1) / Math.log(1.0001) / sp) * sp; // ≈ ±10%
      const center = Math.round(state.tick / sp) * sp;
      const b = await rail.balances();
      const q = rail.quote(pool, center - half, center + half, b.usdc / 2n, 2_000_000_000n); // ≤20 HBAR
      console.log(`  tick ${state.tick} → [${center - half},${center + half}] desired usdc=${q.amount0Desired} hbar=${q.amount1Desired}`);
      const m = await rail.v2Mint(q);
      evidence('v2_mint_two_sided', m.outcome, { serial: m.serial, liquidity: m.liquidity, amount0: m.amount0, amount1: m.amount1 });
      if (m.serial !== undefined && m.liquidity !== undefined) {
        const x = await rail.v2Exit(m.serial, m.liquidity);
        evidence('v2_exit_two_sided', x.outcome, { serial: m.serial, expected: x.expected });
        const bn = await rail.v2Burn(m.serial);
        evidence('v2_burn', bn, { serial: m.serial });
      }
      await status();
    }

    if (step === 'v1') {
      const add = await rail.v1Add(20_000_000n); // 20 USDC + matching HBAR
      evidence('v1_add', add);
      const b = await rail.balances();
      if (b.v1Lp > 0n) {
        const rm = await rail.v1Remove(b.v1Lp);
        evidence('v1_remove', rm, { lp: b.v1Lp });
      }
      await status();
    }
  }
  client.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
