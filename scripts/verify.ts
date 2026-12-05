/**
 * verify — recompute a LiquidityOS decision from its published inputs (PRD §2 acceptance 6, §7).
 *
 * Usage:
 *   npm run verify -- <hcs-seq>              receipt #seq on the decision-receipts topic (mirror node)
 *   npm run verify -- --cycle <cycleId>      a stored cycle (replay cycles have no HCS receipt)
 *   options: --topic <0.0.x>  --db <path>  --json
 *
 * Checks (PASS / FAIL table, exit code 1 on any FAIL): receipt hash and author, snapshot hash, seed,
 * engine re-run (every candidate score), candidate set hash, chosen ∈ vetted set, policy gate recomputed
 * from its stored inputs, prompt / output hashes, transactions on the mirror node.
 * It does NOT re-run the LLM (the API has no sampling controls); only the stored prompt/output hashes.
 * EARNING MODE receipts (engineVersion earn-1.0.0) dispatch to src/verify/verify-earn.ts: earning snapshot hash
 * (full, or a compact replay reference rebuilt with HistoricalPortfolioSource), earnSeed, the earning engine re-run,
 * the adjustments re-derived from the stored raw model output and the ADJUSTED evaluation re-run, and the vetted
 * choice against the evaluation the decision was validated on.
 * AGENT MODE receipts (v2, engineVersion earn-1.1.0; agent sessions, engine-decided sessions, rule fires, hourly cycles)
 * dispatch to src/verify/verify-agent.ts: receipt v2 hash ↔ row, memory chain, snapshot hash (full live snapshot or a
 * compact replay reference rebuilt on the run's data floor), the engine policy re-run, the session loop REPLAYED with a
 * scripted provider over the recorded responses (request bytes, every tool output byte for byte, every validation,
 * transcript hash chain, toolRoot, prompt version, digest, memory write), rule fires re-derived (ruleStep, buildTarget),
 * policy and transactions. It does NOT re-run the LLM.
 *
 * Needs no secrets: the topic and hot account come from --topic / .env / config/testnet.accounts.json.
 */
import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TESTNET } from '../src/config/constants.ts';
import { env, ROOT } from '../src/config/env.ts';
import { MirrorClient } from '../src/lib/mirror.ts';
import { formatReport, verifyCycle, verifyReceiptSeq, type VerifyReport } from '../src/verify/verify.ts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
};

function publicIds(): { topicId?: string; hotId?: string } {
  let topicId: string | undefined;
  let hotId: string | undefined;
  try {
    const e = env();
    topicId = e.HCS_TOPIC_ID;
    hotId = e.HOT_ID;
  } catch {
    /* no .env: fall back to the committed public ids */
  }
  const file = resolve(ROOT, 'config', 'testnet.accounts.json');
  if (existsSync(file)) {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { hot?: { id?: string }; hcsTopic?: { id?: string } };
    topicId ??= j.hcsTopic?.id;
    hotId ??= j.hot?.id;
  }
  const out: { topicId?: string; hotId?: string } = {};
  if (topicId) out.topicId = topicId;
  if (hotId) out.hotId = hotId;
  return out;
}

async function main(): Promise<number> {
  const cycleId = opt('cycle');
  const seqArg = args.find((a, i) => !a.startsWith('--') && !['--cycle', '--topic', '--db'].includes(args[i - 1] ?? ''));
  if (!cycleId && seqArg === undefined) {
    console.error('usage: npm run verify -- <hcs-seq> | --cycle <cycleId>   [--topic 0.0.x] [--db path] [--json]');
    return 2;
  }
  const dbFile = resolve(opt('db') ?? resolve(ROOT, 'data', 'liquidityos.db'));
  if (!existsSync(dbFile)) {
    console.error(`store not found: ${dbFile}`);
    return 2;
  }
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  const ids = publicIds();
  const topicId = opt('topic') ?? ids.topicId;
  const mirror = new MirrorClient(TESTNET.mirror);
  const deps = { db, mirror, ...(topicId ? { topicId } : {}), ...(ids.hotId ? { expectedPayer: ids.hotId } : {}) };

  let rep: VerifyReport;
  if (cycleId) rep = await verifyCycle(deps, cycleId);
  else {
    const seq = Number(seqArg);
    if (!Number.isInteger(seq) || seq <= 0) {
      console.error(`not an HCS sequence number: ${seqArg}`);
      return 2;
    }
    if (!topicId) {
      console.error('no topic id: pass --topic 0.0.x (or set HCS_TOPIC_ID)');
      return 2;
    }
    rep = await verifyReceiptSeq(deps, seq);
  }
  if (args.includes('--json')) console.log(JSON.stringify(rep, null, 2));
  else {
    if (topicId && !cycleId) console.log(`topic ${topicId}  ${TESTNET.hashscan}/topic/${topicId}`);
    console.log(formatReport(rep));
  }
  db.close();
  return rep.pass ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
