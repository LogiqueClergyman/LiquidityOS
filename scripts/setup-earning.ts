/**
 * EARNING MODE — LABELED HUMAN SETUP ACTION (not an agent decision). research/12 §9 one-time setup of the testnet rail:
 *   1. associate testnet SAUCE 0.0.1183558 with the hot account (≈ 1.07 HBAR);
 *   2. acquire a small SAUCE inventory through the V1 SAUCE/HBAR pair 0.0.2656382 (swapExactETHForTokens; minOut =
 *      fresh getAmountsOut quote × (1 − slippage)) — research/08: 100 HBAR ≈ 5,551 SAUCE;
 *   3. enable native staking of the hot account to a node (AccountUpdate stakedNodeId; HBAR is never locked).
 * Uses the same primitives as the earning rail (PortfolioRail / executePortfolioMirror; every write is a persisted
 * intent through Executor.run); evidence rows go to data/evidence.jsonl with step "earn_setup_human".
 *
 * Usage:
 *   npx tsx scripts/setup-earning.ts --dry-run                       # read-only (mirror node only; no keys loaded)
 *   npx tsx scripts/setup-earning.ts --yes                           # submit (refuses without --yes)
 *   npx tsx scripts/setup-earning.ts --dry-run --verify              # + re-verify config/pools.testnet.json on-chain
 *   [--sauce-hbar 50] [--node 0] [--reserve 25] [--slippage-bps 100] [--no-stake] [--no-sauce]
 */
import { readFileSync } from 'node:fs';
import { mirrorFor } from '../src/data/readers.ts';
import { executePortfolioMirror, portfolioRailSnapshot, portfolioStepFeeHbar, type PortfolioPlan, type PortfolioStep } from '../src/exec/mirror-portfolio.ts';
import type { Executor } from '../src/exec/tx.ts';
import { DEFAULT_POLICY } from '../src/policy/config.ts';
import { PortfolioRail } from '../src/venues/portfolio-rail.ts';
import { SaucerSwapRail } from '../src/venues/saucerswap.ts';
import { TESTNET_SAUCER } from '../src/venues/saucerswap-calls.ts';
import { TESTNET_REGISTRY } from '../src/venues/testnet-pools.ts';
import { verifyTestnetTwinsOnChain } from '../src/venues/testnet-verify.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const DRY = process.argv.includes('--dry-run');
const YES = process.argv.includes('--yes');
const SAUCE_HBAR = Number(arg('--sauce-hbar') ?? 50);
const NODE = Number(arg('--node') ?? TESTNET_REGISTRY.stakingNodeIds[0]);
const RESERVE = Math.max(DEFAULT_POLICY.minHotHbarReserve, Number(arg('--reserve') ?? 25));
const SLIPPAGE = Number(arg('--slippage-bps') ?? 100);
const NO_STAKE = process.argv.includes('--no-stake');
const NO_SAUCE = process.argv.includes('--no-sauce');
const VERIFY = process.argv.includes('--verify');

const accounts = JSON.parse(readFileSync(new URL('../config/testnet.accounts.json', import.meta.url), 'utf8')) as { hot: { id: string; evm: string } };

async function main(): Promise<void> {
  console.log('='.repeat(78));
  console.log(' EARNING-MODE HUMAN SETUP ACTION — run by a person, NOT an agent decision.');
  console.log(' Associate testnet SAUCE, acquire a small SAUCE inventory via V1, enable native staking of the hot account.');
  console.log(` Mode: ${DRY ? 'DRY RUN (read-only, no transactions, no keys)' : YES ? 'LIVE (submits testnet transactions)' : 'LIVE requested without --yes'}`);
  console.log('='.repeat(78));
  if (!DRY && !YES) {
    console.log('REFUSED: real mode needs --yes (or use --dry-run).');
    process.exitCode = 2;
    return;
  }
  if (!(SAUCE_HBAR >= 0) || !Number.isFinite(SAUCE_HBAR)) throw new Error(`invalid --sauce-hbar ${SAUCE_HBAR}`);
  if (!TESTNET_REGISTRY.stakingNodeIds.includes(NODE)) throw new Error(`--node ${NODE} is not a testnet node [${TESTNET_REGISTRY.stakingNodeIds.join(', ')}]`);

  // Dry run: read-only executor stand-in (mirror only). Real mode: the agent client and the persisted-intent Executor.
  let rail: PortfolioRail;
  let close = (): void => {};
  if (DRY) {
    rail = new PortfolioRail(new SaucerSwapRail({ mirror: mirrorFor('testnet') } as unknown as Executor, accounts.hot.id, accounts.hot.evm));
  } else {
    const { agentClient } = await import('../src/hedera/client.ts');
    const { Executor } = await import('../src/exec/tx.ts');
    const { openDb } = await import('../src/store/db.ts');
    const { client, hotId, agentKey } = agentClient();
    close = () => client.close();
    const exec = new Executor(openDb(), client, hotId, agentKey);
    const acct = await exec.mirror.get<{ evm_address: string }>(`/accounts/${hotId.toString()}`);
    rail = new PortfolioRail(new SaucerSwapRail(exec, hotId.toString(), acct.evm_address));
  }
  try {
    if (VERIFY) {
      console.log(`verifying config/pools.testnet.json (verifiedAt ${TESTNET_REGISTRY.verifiedAt}) on-chain…`);
      const res = await verifyTestnetTwinsOnChain(mirrorFor('testnet'), TESTNET_REGISTRY, (m) => console.log(`  ${m}`));
      if (res.some((r) => !r.ok)) {
        console.log('REFUSED: the testnet twin registry does not match the chain.');
        process.exitCode = 1;
        return;
      }
      console.log('');
    }
    const snap = await portfolioRailSnapshot(rail);
    console.log(`hot ${rail.hotId}: ${snap.hot.HBAR.toFixed(4)} HBAR, ${snap.hot.USDC.toFixed(6)} USDC, ${snap.hot.SAUCE.toFixed(6)} SAUCE`);
    console.log(`associations: SAUCE ${snap.associated.SAUCE ? 'yes' : 'NO'}, V1 SAUCE LP ${snap.associated.lp['v1:156'] ? 'yes' : 'no'}, LP NFT ${snap.associated.lpNft ? 'yes' : 'no'}`);
    console.log(`staking: ${snap.staking.stakedNodeId === null ? 'not staked' : `node ${snap.staking.stakedNodeId}`} (decline_reward ${snap.staking.declineReward}, pending ${snap.staking.pendingRewardHbar} HBAR)`);
    console.log(`twins: St ${snap.St.toFixed(6)} USDC/HBAR (pool-9 twin), Rt ${snap.Rt.toPrecision(6)} HBAR/SAUCE (pool-2 twin, ${(1 / snap.Rt).toFixed(2)} SAUCE/HBAR); V1 SAUCE pair ${(1 / snap.v1Pairs['v1:156'].P).toFixed(2)} SAUCE/HBAR`);

    const steps: PortfolioStep[] = [];
    if (!NO_SAUCE && !snap.associated.SAUCE) steps.push({ kind: 'associate', tokenIds: [TESTNET_SAUCER.sauceId] });
    let quoteSauce = 0;
    if (!NO_SAUCE && SAUCE_HBAR > 0) {
      const q = await rail.quote('v1', 'hbar->sauce', BigInt(Math.floor(SAUCE_HBAR * 1e8)));
      quoteSauce = Number(q) / 1e6;
      steps.push({ kind: 'swap', venue: 'v1', direction: 'hbar->sauce', amountIn: SAUCE_HBAR, expectedOut: quoteSauce });
    }
    if (!NO_STAKE && snap.staking.stakedNodeId === null) steps.push({ kind: 'stake', nodeId: NODE });
    const fees = steps.reduce((s, st) => s + portfolioStepFeeHbar(st), 0);
    const needs = SAUCE_HBAR + fees;
    console.log('\nplanned steps:');
    for (const st of steps) {
      if (st.kind === 'associate') console.log(`  1. TokenAssociate ${st.tokenIds.join(', ')} → hot (≈ ${portfolioStepFeeHbar(st).toFixed(2)} HBAR)`);
      if (st.kind === 'swap') console.log(`  2. V1 swapExactETHForTokens ${SAUCE_HBAR} HBAR → SAUCE via ${TESTNET_SAUCER.routerV1Id} (quote now ${quoteSauce.toFixed(2)} SAUCE; minOut = fresh quote × (1 − ${SLIPPAGE} bps) ≈ ${(quoteSauce * (1 - SLIPPAGE / 10_000)).toFixed(2)})`);
      if (st.kind === 'stake') console.log(`  3. AccountUpdate stakedNodeId = ${st.nodeId} (declineReward false; ≈ ${portfolioStepFeeHbar(st).toFixed(2)} HBAR)`);
    }
    if (!steps.length) console.log('  none: already set up');
    console.log(`HBAR needed ≈ ${needs.toFixed(2)} (swap input + fees); reserve ${RESERVE} HBAR; hot after ≈ ${(snap.hot.HBAR - needs).toFixed(2)} HBAR`);
    if (snap.hot.HBAR - needs < RESERVE) {
      console.log(`REFUSED: the hot account would drop below the ${RESERVE} HBAR reserve. Lower --sauce-hbar or top up the hot account.`);
      process.exitCode = 1;
      return;
    }
    const plan: PortfolioPlan = {
      shape: { hold: false, pools: {}, assetShares: { USDC: 0, HBAR: 0, SAUCE: 0 }, idleShares: { USDC: 0, HBAR: 0, SAUCE: 0 }, stakeIdleHbar: !NO_STAKE, navUsd: 0, S: 0, R: 0 },
      steps,
      notionalUsd: 0,
      notionalRailUsdc: SAUCE_HBAR * snap.St,
      needsHbar: needs,
      hbarInflow: 0,
      estFeesHbar: fees,
      contractIds: steps.some((s) => s.kind === 'swap') ? [TESTNET_SAUCER.routerV1Id] : [],
      tokenIds: [TESTNET_SAUCER.sauceId, TESTNET_SAUCER.whbarTokenId],
      minOutsPositive: true,
      slippageBps: SLIPPAGE,
      gasReserveHbar: RESERVE,
      kept: [],
      target: { workingUsd: 0, pools: {}, assets: { USDC: 0, HBAR: 0, SAUCE: 0 }, assetShares: { USDC: 0, HBAR: 0, SAUCE: 0 } },
      summary: 'earning-mode human setup',
    };
    if (DRY || !steps.length) {
      if (DRY) console.log('\nDRY RUN: nothing submitted.');
      return;
    }
    const decisionId = `earn-setup-human-${Date.now()}`;
    const res = await executePortfolioMirror(rail, plan, decisionId, {
      via: 'direct',
      stepName: () => 'earn_setup_human',
      evidenceExtra: { human: true, note: 'earning-mode labeled human setup (not an agent decision)' },
      log: (l) => console.log(l),
    });
    console.log(`\nresult: ${res.status}; txs ${res.txIds.length}`);
    if (res.after) console.log(`after: ${res.after.hot.HBAR.toFixed(4)} HBAR, ${res.after.hot.SAUCE.toFixed(4)} SAUCE, staked node ${res.after.staking.stakedNodeId}`);
    if (res.status !== 'executed') process.exitCode = 1;
  } finally {
    close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
