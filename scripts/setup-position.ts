/**
 * D1 — LABELED HUMAN SETUP ACTION (not an agent decision).
 *
 * Mints a centered ±5% SaucerSwap V2 position on testnet pool 0.0.9283328 from the hot account so
 * the testnet mirror rail starts from a realistic LP state. It swaps first (V2 router) when the idle
 * split is far from ~50/50 by value, and always keeps a gas reserve (default 25 HBAR).
 * Uses the same primitives as the mirror rail (planMirror / executeMirror); evidence rows are
 * written to data/evidence.jsonl with step "d1_setup_human".
 *
 * Usage:
 *   npx tsx scripts/setup-position.ts --dry-run          # read-only: balances, St, ticks, amounts, swap
 *   npx tsx scripts/setup-position.ts                    # submit (refuses if a V2 position exists)
 *   npx tsx scripts/setup-position.ts --force            # mint another one even if positions exist
 *   [--reserve 25] [--slippage-bps 100]
 * Existing positions are never touched: the plan uses idle hot balances only.
 */
import { DEFAULT_POLICY } from '../src/policy/config.ts';
import { checkPlan, executeMirror, planMirror, railSnapshot, sForTestnetTick, type RailShape } from '../src/exec/mirror.ts';
import { Executor } from '../src/exec/tx.ts';
import { agentClient } from '../src/hedera/client.ts';
import { openDb } from '../src/store/db.ts';
import { SaucerSwapRail } from '../src/venues/saucerswap.ts';
import { TESTNET } from '../src/config/constants.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const DRY = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');
const RESERVE = Math.max(25, Number(arg('--reserve') ?? 25));
const SLIPPAGE = Number(arg('--slippage-bps') ?? 100);

const SHAPE: RailShape = { kind: 'V2_RANGE', lowerRel: 0.95, upperRel: 1.05, deployFraction: 1, hbarValueShare: 0.5 };

async function main(): Promise<void> {
  console.log('='.repeat(78));
  console.log(' D1 HUMAN SETUP ACTION — run by a person, NOT an agent decision.');
  console.log(` Mint a centered ±5% V2 position on testnet pool ${TESTNET.saucer.v2.pool.id} from the hot account.`);
  console.log(` Mode: ${DRY ? 'DRY RUN (read-only, no transactions)' : 'LIVE (submits testnet transactions)'}${FORCE ? ' --force' : ''}`);
  console.log('='.repeat(78));

  const { client, hotId, agentKey } = agentClient();
  try {
    const db = openDb();
    const exec = new Executor(db, client, hotId, agentKey);
    const acct = await exec.mirror.get<{ evm_address: string }>(`/accounts/${hotId.toString()}`);
    const rail = new SaucerSwapRail(exec, hotId.toString(), acct.evm_address);

    const snap = await railSnapshot(rail);
    console.log(`hot ${hotId}: ${snap.hotHbar.toFixed(4)} HBAR, ${snap.hotUsdc.toFixed(6)} USDC; V1 LP ${snap.v1Lp}; V2 positions ${snap.v2.length}`);
    for (const p of snap.v2) console.log(`  V2 #${p.serial} [${p.tickLower},${p.tickUpper}] L=${p.liquidity} ≈ ${p.amount0.toFixed(4)} USDC + ${p.amount1.toFixed(4)} HBAR`);
    console.log(`testnet V2 St = ${snap.St.toFixed(8)} USDC/HBAR (tick ${snap.tick}, spacing ${snap.spacing})${snap.S1 ? `; V1 S1 = ${snap.S1.toFixed(8)}` : ''}; rail NAV ≈ ${snap.navUsdc.toFixed(4)} USDC`);

    if (snap.v2.length > 0 && !FORCE) {
      console.log(`\nREFUSED: the hot account already holds ${snap.v2.length} V2 position(s). Re-run with --force to mint another one.`);
      if (!DRY) return;
      console.log('(dry run continues to show what --force would do)');
    }

    // Idle balances only: existing positions are left alone.
    const idle = { ...snap, v2: [], v1Lp: 0n, v1Usdc: 0, v1Hbar: 0 };
    const plan = planMirror(idle, SHAPE, { slippageBps: SLIPPAGE, gasReserveHbar: RESERVE });
    const mint = plan.steps.find((s) => s.kind === 'v2-mint');
    const swap = plan.steps.find((s) => s.kind === 'swap');
    console.log(`\nshape: ±5% (lowerRel 0.95, upperRel 1.05), deploy 100% of working capital, target HBAR value share 50%, reserve ${RESERVE} HBAR`);
    if (mint && mint.kind === 'v2-mint') {
      console.log(`ticks: [${mint.tickLower}, ${mint.tickUpper}] → S band [${sForTestnetTick(mint.tickUpper).toFixed(8)}, ${sForTestnetTick(mint.tickLower).toFixed(8)}] USDC/HBAR`);
      console.log(`mint (max): ${mint.amount0.toFixed(6)} USDC + ${mint.amount1.toFixed(4)} HBAR`);
    } else {
      console.log('mint: none (working capital below dust after the reserve)');
    }
    if (swap && swap.kind === 'swap') console.log(`swap first: ${swap.direction} amountIn ${swap.amountIn.toFixed(6)} (≈ out ${swap.expectedOut.toFixed(6)}; minOut = QuoterV2 × (1 − ${SLIPPAGE} bps) at execution)`);
    else console.log('swap: not needed (split within dust)');
    console.log(`est. fees ${plan.estFeesHbar.toFixed(2)} HBAR; needsHbar ${plan.needsHbar.toFixed(2)}; contracts [${plan.contractIds.join(', ')}]; tokens [${plan.tokenIds.join(', ')}]`);
    const gate = checkPlan(plan, DEFAULT_POLICY, 0, snap.hotHbar);
    console.log(`policy (informational): ${gate.pass ? 'PASS' : `REJECT ${gate.reasons.join('; ')}`}${gate.requiresTopUp ? ` (top-up ${gate.topUpHbar} HBAR)` : ''}`);
    console.log(`plan: ${plan.summary}`);

    if (DRY || (snap.v2.length > 0 && !FORCE)) return;
    if (!mint) {
      console.log('nothing to do');
      return;
    }
    const decisionId = `d1-setup-human-${Date.now()}`;
    const res = await executeMirror(rail, plan, decisionId, {
      stepName: () => 'd1_setup_human',
      evidenceExtra: { human: true, note: 'D1 labeled human setup (not an agent decision)' },
      log: (l) => console.log(l),
    });
    console.log(`\nresult: ${res.status}; txs ${res.txIds.length}`);
    if (res.after) console.log(`after: ${res.after.hotHbar.toFixed(4)} HBAR, ${res.after.hotUsdc.toFixed(6)} USDC, V2 [${res.after.v2.map((p) => `#${p.serial} [${p.tickLower},${p.tickUpper}]`).join(', ')}]`);
    if (res.status !== 'executed') process.exitCode = 1;
  } finally {
    client.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
