/**
 * Live smoke for the guardrail and audit plumbing (testnet, tiny amounts):
 *   receipt   publish a SMOKE decision receipt to the HCS topic, read it back, verify its hash
 *   topup     propose a scheduled treasury → hot transfer (needs the owner's co-sign: npm run cosign -- <id>)
 *   status    show the state of every schedule this agent proposed
 * Usage: npm run guardrails-smoke -- receipt | topup [hbar] [expirySec] | status
 */
import { env, requireEnv } from '../src/config/env.ts';
import { agentClient } from '../src/hedera/client.ts';
import { buildReceipt, fetchReceipt, publishReceipt, verifyReceiptHash } from '../src/ledger/receipts.ts';
import { MirrorClient } from '../src/lib/mirror.ts';
import { TESTNET } from '../src/config/constants.ts';
import { openDb } from '../src/store/db.ts';
import { listScheduleRows, proposeTopUp, refreshScheduleRows } from '../src/treasury/schedule.ts';

async function main(): Promise<void> {
  const [step, a1, a2] = process.argv.slice(2);
  const { client, agentKey, hotId } = agentClient();
  const mirror = new MirrorClient(TESTNET.mirror);
  const db = openDb();


  if (step === 'receipt') {
    const { HCS_TOPIC_ID } = requireEnv('HCS_TOPIC_ID');
    const built = buildReceipt({
      ts: Math.floor(Date.now() / 1000),
      cycle: 0,
      snapshotHash: 'smoke',
      engineVersion: 'smoke',
      seed: 'smoke',
      candidateSetHash: 'smoke',
      chosen: 'SMOKE',
      scoreChosen: null,
      scoreHold: null,
      policy: 'PASS',
      txIds: [],
      model: 'none',
      promptHash: '',
      outputHash: '',
      bookNavUsd: null,
    });
    const res = await publishReceipt(client, HCS_TOPIC_ID, built.json, { db, mirror: mirror, waitMs: 20_000 });
    console.log('publish:', res);
    if (res.sequenceNumber !== undefined) {
      const f = await fetchReceipt(mirror, HCS_TOPIC_ID, res.sequenceNumber);
      console.log('fetched: payer', f.payer, 'consensus', f.consensusTs, 'hash valid', verifyReceiptHash(f.receipt));
      console.log(`https://hashscan.io/testnet/topic/${HCS_TOPIC_ID}`);
    }
  }

  if (step === 'topup') {
    const { TREASURY_ID } = requireEnv('TREASURY_ID');
    const r = await proposeTopUp({
      client,
      agentKey,
      treasuryId: TREASURY_ID,
      hotId,
      amountHbar: Number(a1 ?? 2),
      expirySec: Number(a2 ?? 21_600),
      memo: 'lqos:topup:smoke',
      db,
      reason: 'guardrails smoke test',
    });
    console.log('proposed:', { ...r, amountTinybar: r.amountTinybar.toString() });
    console.log(`owner co-sign: npm run cosign -- ${r.scheduleId}`);
  }

  if (step === 'status') {
    await refreshScheduleRows(db, mirror);
    console.table(listScheduleRows(db).map((r) => ({ schedule: r.schedule_id, hbar: r.amount_hbar, status: r.status, expires: r.expires_at })));
  }
  void env;
  client.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
