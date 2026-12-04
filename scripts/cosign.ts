/**
 * OWNER script — co-sign a scheduled treasury → hot top-up (PRD §6 layer 2, research/02 §14.4).
 * The owner key is read only here (ownerClient() → .env.owner); it never enters the agent process
 * and is never printed.
 *
 * Usage:
 *   npm run cosign -- --list                       pending top-ups proposed by the hot account
 *   npm run cosign -- <scheduleId>                 ScheduleSign with the owner key (payer = owner)
 *   npm run cosign -- <scheduleId> --max-hbar=200  refuse if the transfer is larger than 200 HBAR
 *   npm run cosign -- <scheduleId> --force         sign even if the inner transaction is not a plain
 *                                                  HBAR transfer treasury → hot (not recommended)
 *
 * Before signing, the on-chain schedule body (mirror `transaction_body`) is decoded and checked:
 * only the treasury may be debited and only the hot account credited, with no token transfers.
 */
import { Hbar, PublicKey, ScheduleId, ScheduleSignTransaction } from '@hiero-ledger/sdk';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TESTNET } from '../src/config/constants.ts';
import { env, ROOT } from '../src/config/env.ts';
import { ownerClient } from '../src/hedera/client.ts';
import { MirrorClient } from '../src/lib/mirror.ts';
import {
  checkTopUpBody,
  classifySchedule,
  confirmExecution,
  decodeSchedulableBody,
  getSchedule,
  hashscanSchedule,
  hashscanTransaction,
  innerExecutionForSchedule,
  listPendingSchedules,
  type ExecutionCheck,
  type MirrorSchedule,
} from '../src/treasury/schedule.ts';

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const opt = (name: string): string | undefined => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

/** Public ids: .env via env(), falling back to the committed config/testnet.accounts.json. */
function publicIds(): { hotId: string; treasuryId: string; ownerPub?: string } {
  const e = env();
  let hotId = e.HOT_ID;
  let treasuryId = e.TREASURY_ID;
  const file = resolve(ROOT, 'config', 'testnet.accounts.json');
  if ((!hotId || !treasuryId) && existsSync(file)) {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { hot?: { id?: string }; treasury?: { id?: string } };
    hotId ??= j.hot?.id;
    treasuryId ??= j.treasury?.id;
  }
  if (!hotId || !treasuryId) throw new Error('HOT_ID and TREASURY_ID are required (set them in .env or config/testnet.accounts.json)');
  const out: { hotId: string; treasuryId: string; ownerPub?: string } = { hotId, treasuryId };
  if (e.OWNER_PUBLIC_KEY) out.ownerPub = e.OWNER_PUBLIC_KEY;
  return out;
}

function rawPubHex(pub: string | undefined): string | undefined {
  if (!pub) return undefined;
  try {
    return PublicKey.fromString(pub).toStringRaw().toLowerCase();
  } catch {
    return undefined;
  }
}

function signedBy(s: MirrorSchedule, rawHex: string | undefined): boolean | undefined {
  if (!rawHex) return undefined;
  return (s.signatures ?? []).some((sig) => {
    const prefix = Buffer.from(sig.public_key_prefix, 'base64').toString('hex').toLowerCase();
    return prefix.length > 0 && rawHex.startsWith(prefix);
  });
}

const iso = (sec: number): string => new Date(Math.round(sec * 1000)).toISOString();
const hbar = (tinybar: bigint): string => (Number(tinybar) / 1e8).toFixed(8).replace(/\.?0+$/, '');

function describe(s: MirrorSchedule, ids: { hotId: string; treasuryId: string }, nowSec: number, ownerRaw: string | undefined, maxHbar?: number) {
  const c = classifySchedule(s, nowSec);
  let summary = 'body not available';
  let check: ReturnType<typeof checkTopUpBody> | undefined;
  if (s.transaction_body) {
    try {
      const body = decodeSchedulableBody(s.transaction_body);
      check = checkTopUpBody(body, { ...ids, ...(maxHbar !== undefined ? { maxHbar } : {}) });
      const lines = body.hbarTransfers.map((t) => `${t.account} ${t.tinybar > 0n ? '+' : ''}${hbar(t.tinybar)} HBAR`);
      summary = `${body.kind}: ${lines.join(', ')}${body.tokenTransferLists ? ` (+${body.tokenTransferLists} token transfer lists)` : ''}`;
    } catch (e) {
      summary = `body could not be decoded (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  return { c, summary, check, ownerSigned: signedBy(s, ownerRaw) };
}

async function list(mirror: MirrorClient): Promise<void> {
  const ids = publicIds();
  const ownerRaw = rawPubHex(ids.ownerPub);
  const nowSec = Date.now() / 1000;
  const pending = await listPendingSchedules(mirror, ids.hotId, nowSec);
  console.log(`Pending schedules created by hot ${ids.hotId} (treasury ${ids.treasuryId}): ${pending.length}`);
  for (const s of pending) {
    const d = describe(s, ids, nowSec, ownerRaw);
    const minsLeft = Math.max(0, Math.floor((d.c.expiresAtSec - nowSec) / 60));
    const amount = d.check ? `${hbar(d.check.amountTinybar)} HBAR` : '? HBAR';
    console.log(`\n  ${s.schedule_id}  ${amount}  expires ${iso(d.c.expiresAtSec)} (${minsLeft} min left)`);
    console.log(`    ${d.summary}`);
    console.log(`    memo "${s.memo ?? ''}"  payer ${s.payer_account_id}  signatures ${(s.signatures ?? []).length}${d.ownerSigned === undefined ? '' : d.ownerSigned ? '  owner: SIGNED' : '  owner: not signed'}`);
    console.log(`    check: ${d.check ? (d.check.ok ? 'OK (plain HBAR transfer treasury → hot)' : `REFUSE — ${d.check.problems.join('; ')}`) : 'n/a'}`);
    console.log(`    ${hashscanSchedule(s.schedule_id)}`);
  }
  if (pending.length) console.log('\nCo-sign with: npm run cosign -- <scheduleId>');
}

async function sign(mirror: MirrorClient, scheduleId: string): Promise<number> {
  if (!/^\d+\.\d+\.\d+$/.test(scheduleId)) throw new Error(`not a schedule id: ${scheduleId}`);
  const ids = publicIds();
  const maxHbarOpt = opt('max-hbar');
  const maxHbar = maxHbarOpt !== undefined ? Number(maxHbarOpt) : undefined;
  if (maxHbar !== undefined && !(maxHbar > 0)) throw new Error('--max-hbar must be a positive number');

  const s = await getSchedule(mirror, scheduleId);
  const nowSec = Date.now() / 1000;
  const { client, ownerId, ownerKey } = ownerClient();
  try {
    const d = describe(s, ids, nowSec, ownerKey.publicKey.toStringRaw().toLowerCase(), maxHbar);
    console.log(`schedule ${scheduleId}: ${d.c.state}, expires ${iso(d.c.expiresAtSec)}`);
    console.log(`  ${d.summary}`);
    console.log(`  memo "${s.memo ?? ''}", creator ${s.creator_account_id}, payer ${s.payer_account_id}`);
    console.log(`  ${hashscanSchedule(scheduleId)}`);

    if (d.c.state !== 'pending') {
      if (d.c.state === 'executed') {
        const inner = await innerExecutionForSchedule(mirror, scheduleId);
        console.log(`  already executed; inner transfer: ${inner.found ? inner.result : 'not found on mirror yet'}`);
      } else console.log(`  nothing to sign (${d.c.state})`);
      return 1;
    }
    if (s.creator_account_id !== ids.hotId) console.log(`  WARNING: creator is ${s.creator_account_id}, not the hot account ${ids.hotId}`);
    if (!d.check || !d.check.ok) {
      console.log(`  CHECK FAILED: ${d.check ? d.check.problems.join('; ') : 'schedule body unavailable'}`);
      if (!flag('force')) {
        console.log('  refusing to sign (use --force to override)');
        return 2;
      }
      console.log('  --force given: signing anyway');
    } else console.log(`  check OK: ${hbar(d.check.amountTinybar)} HBAR from treasury ${ids.treasuryId} to hot ${ids.hotId}`);
    if (d.ownerSigned) {
      console.log('  the owner key has already signed this schedule; nothing to do');
      return 0;
    }

    // Payer = owner (operator); the owner signature is the second treasury signature.
    const tx = new ScheduleSignTransaction().setScheduleId(ScheduleId.fromString(scheduleId)).setMaxTransactionFee(new Hbar(2)).freezeWith(client);
    await tx.sign(ownerKey);
    const txId = tx.transactionId?.toString() ?? '?';
    console.log(`\nScheduleSign ${txId} (payer ${ownerId.toString()})`);
    let status = 'UNKNOWN';
    let scheduledTxId: string | undefined;
    try {
      const rc = await (await tx.execute(client)).getReceipt(client);
      status = rc.status.toString();
      scheduledTxId = rc.scheduledTransactionId?.toString();
    } catch (err) {
      const e = err as { status?: { toString(): string }; message?: string };
      status = e?.status?.toString() ?? `UNKNOWN (${e?.message ?? String(err)})`;
    }
    console.log(`  status: ${status}`);
    console.log(`  ${hashscanTransaction(txId)}`);
    if (status !== 'SUCCESS') return 1;

    // ScheduleSign SUCCESS ≠ transfer SUCCESS: confirm the inner transaction on the mirror.
    let inner: ExecutionCheck = { found: false, success: false };
    if (scheduledTxId) inner = await confirmExecution(mirror, scheduledTxId, { timeoutMs: 20_000 });
    for (let i = 0; !inner.found && i < 10; i += 1) {
      const r = await innerExecutionForSchedule(mirror, scheduleId);
      if (r.found) inner = r;
      else await new Promise((res) => setTimeout(res, 2000));
    }
    const after = classifySchedule(await getSchedule(mirror, scheduleId), Date.now() / 1000);
    console.log(`  schedule state: ${after.state}${after.executedAtSec !== undefined ? ` at ${iso(after.executedAtSec)}` : ''}`);
    if (inner.found) {
      console.log(`  inner transfer: ${inner.result}${inner.consensusTs ? ` (consensus ${inner.consensusTs})` : ''}`);
      if (inner.consensusTs) console.log(`  ${TESTNET.hashscan}/transaction/${inner.consensusTs}`);
      return inner.success ? 0 : 1;
    }
    console.log('  inner transfer not visible on the mirror yet; re-run with --list or check the schedule link');
    return 0;
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  const mirror = new MirrorClient(TESTNET.mirror);
  if (flag('list') || args.length === 0) {
    await list(mirror);
    return;
  }
  const scheduleId = args.find((a) => !a.startsWith('--'));
  if (!scheduleId) throw new Error('usage: npm run cosign -- --list | <scheduleId> [--max-hbar=N] [--force]');
  process.exitCode = await sign(mirror, scheduleId);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
