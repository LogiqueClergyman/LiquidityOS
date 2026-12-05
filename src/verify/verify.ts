/**
 * `verify` (PRD §2 acceptance 6, §7): recompute a published decision from its stored inputs.
 *
 *   receipt       read from HCS (mirror) — decisionHash valid, canonical JSON, single chunk, author = hot
 *                 account — and matched to the stored cycle (receipts.decision_hash / decision_id);
 *                 replay cycles without HCS (`--cycle`) use the receipt stored with the cycle.
 *   snapshot      full snapshot: hashObject(snapshot) === cycles.snapshot_hash === receipt.snapshotHash;
 *                 compact replay reference: market(t) rebuilt from the history cache (HistoricalDataSource),
 *                 hashObject(market) === marketHash, then the full snapshot hash is recomputed.
 *   seed          sha256(ENGINE_VERSION|snapshotHash) === receipt.seed.
 *   engine        evaluate(book, market, params, {seed, costs, hbarUsd}) re-run: every candidate score equal
 *                 (exactly, after the same JSON encoding: NaN / ±Infinity → null), bestId, recommendation,
 *                 buffer; the receipt's scoreChosen / scoreHold; candidateSetHash.
 *   vetted set    the chosen candidate is HOLD, or a feasible candidate that beats HOLD by more than the
 *                 buffer and (when the decision step ran) was among the candidates shown to the model.
 *   policy        the pre-decision gate recomputed from its stored inputs (live: policy_json.pre.inputs;
 *                 replay: the synthetic inputs; data failure: the failure record) + the executor verdict
 *                 → the receipt's policy string.
 *   hashes        promptHash = sha256(system + user) of the stored prompt, outputHash = sha256(rawText).
 *                 The LLM call itself is NOT re-run: the API has no sampling controls.
 *   transactions  every receipt txId found on the mirror node with the recorded result (SUCCESS unless the
 *                 cycle recorded a failure for it).
 *
 * AGENT MODE (receipt v2, engineVersion earn-1.1.0) dispatches to ./verify-agent.ts: snapshot, engine policy re-run,
 * the session loop REPLAYED with a scripted provider over the recorded responses (request bytes, tool outputs,
 * validations, transcript chain, toolRoot, memory write), rule fires re-derived, policy, transactions. The LLM is never
 * re-run. Base and earn-1.0.0 receipts are verified as before.
 */
import { selectPromptCandidates } from '../agent/prompt.ts';
import { dataFailurePreDecision, replayPreDecision } from '../core/context.ts';
import type { CompactSnapshot, CyclePolicyJson, CycleRailJson, FullSnapshot } from '../core/loop.ts';
import { HistoricalDataSource } from '../data/source.ts';
import type { CandidateScore, Evaluation, MarketInputs } from '../engine/contract.ts';
import { ENGINE_VERSION, evaluate } from '../engine/evaluate.ts';
import { roundReceiptNumber, ReceiptSchema, verifyReceiptHash, type Receipt } from '../ledger/receipts.ts';
import { ReceiptV2Schema, verifyReceiptV2Hash, type ReceiptV2 } from '../ledger/receipts-v2.ts';
import { canonicalJson, hashObject, sha256Hex } from '../lib/hash.ts';
import { livePreDecision, type LivePreInputs } from '../live/hooks.ts';
import { lookupTx, mirrorTxIdOf } from '../live/reconcile.ts';
import { policyConfig, type PolicyConfig } from '../policy/config.ts';
import { formatPolicy, type PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';
import { EARN_ENGINE_VERSION } from '../earn/contract.ts';
import { Checks, errMsg, parse, sameNum, short, viaJson, type CycleRow, type StoredDecision, type VerifyCheck, type VerifyDeps } from './common.ts';
import { earnEngineChecks } from './verify-earn.ts';
import { agentCycleChecks } from './verify-agent.ts';

export type { CheckStatus, VerifyCheck, VerifyDeps } from './common.ts';

export interface VerifyReport {
  target: string;
  cycleId: string | null;
  runId: string | null;
  receipt: Receipt | ReceiptV2 | null;
  checks: VerifyCheck[];
  /** No FAIL among the checks. */
  pass: boolean;
}

/** Which parts of a rebuilt market disagree with the stored compact summary (diagnostics only). */
function marketSummaryDiff(m: MarketInputs, s: CompactSnapshot['marketSummary'] | undefined): string[] {
  if (!s) return [];
  const out: string[] = [];
  const p = m.liquidityProfile;
  const prof = 'constantLraw' in p ? `constant` : `step(${p.S.length})`;
  const sProf = s.profile.kind === 'constant' ? 'constant' : `step(${s.profile.n})`;
  if (m.S !== s.S) out.push(`S ${m.S} vs ${s.S}`);
  if (m.returns5m.length !== s.nReturns5m) out.push(`5-min returns ${m.returns5m.length} vs ${s.nReturns5m}`);
  if ((m.hourlyReturns?.length ?? 0) !== s.nHourlyReturns) out.push(`hourly returns ${m.hourlyReturns?.length ?? 0} vs ${s.nHourlyReturns}`);
  if (prof !== sProf) out.push(`liquidity profile ${prof} vs stored ${sProf}`);
  if (m.v1.poolLraw !== s.v1.poolLraw) out.push(`V1 pool L ${m.v1.poolLraw} vs ${s.v1.poolLraw}`);
  if ((m.feeCalibration ?? null) !== (s.feeCalibration ?? null)) out.push(`feeCalibration ${String(m.feeCalibration)} vs ${String(s.feeCalibration)}`);
  return out;
}

function loadCycle(db: DB, cycleId: string): CycleRow | undefined {
  return db.prepare('SELECT * FROM cycles WHERE id = ?').get(cycleId) as CycleRow | undefined;
}

// ---------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------

/** `verify <hcs-seq>`: fetch the receipt from the mirror, then verify the cycle it commits to. */
export async function verifyReceiptSeq(deps: VerifyDeps, seq: number, depth = 0): Promise<VerifyReport> {
  const checks = new Checks();
  const fail = (detail: string): VerifyReport => {
    checks.add('receipt', 'FAIL', detail);
    return { target: `HCS #${seq}`, cycleId: null, runId: null, receipt: null, checks: checks.list, pass: false };
  };
  if (!deps.mirror || !deps.topicId) return fail('a mirror client and a topic id are required');
  let raw: { message?: string; payer_account_id?: string; sequence_number?: number; consensus_timestamp?: string; chunk_info?: { total?: number } | null };
  try {
    raw = await deps.mirror.get(`/topics/${deps.topicId}/messages/${seq}`);
  } catch (e) {
    return fail(`topic ${deps.topicId} #${seq} not readable on the mirror: ${errMsg(e)}`);
  }
  const text = Buffer.from(raw.message ?? '', 'base64').toString('utf8');
  const doc = parse<Record<string, unknown>>(text);
  if (!doc) return fail(`topic ${deps.topicId} #${seq} is not JSON`);

  // A grade message: report it and verify the receipt it references.
  if (doc.type === 'grade') {
    const ref = typeof doc.ref === 'number' ? doc.ref : null;
    checks.add('message', 'INFO', `#${seq} is a decision GRADE (cycle ${String(doc.cycle)}, chosen ${String(doc.chosen)}, regret $${String(doc.regretUsd)}) referencing receipt #${ref ?? '∅'}`);
    checks.ok('grade canonical', canonicalJson(doc) === text, 'canonical JSON', 'not the canonical serialization of its content');
    if (ref === null || depth > 0) return { target: `HCS #${seq}`, cycleId: null, runId: null, receipt: null, checks: checks.list, pass: !checks.list.some((c) => c.status === 'FAIL') };
    const inner = await verifyReceiptSeq(deps, ref, depth + 1);
    const all = [...checks.list, ...inner.checks];
    return { ...inner, target: `HCS #${seq} (grade) → #${ref}`, checks: all, pass: !all.some((c) => c.status === 'FAIL') };
  }

  if (raw.chunk_info && (raw.chunk_info.total ?? 1) > 1) checks.add('single chunk', 'FAIL', `chunk ${raw.chunk_info.total} — receipts must be one chunk`);
  if (doc.v === 2) return verifyReceiptV2Seq(deps, seq, raw, text, doc, checks);
  const parsed = ReceiptSchema.safeParse(doc);
  if (!parsed.success) return fail(`#${seq} is not a v1 decision receipt: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300)}`);
  const receipt = parsed.data;
  checks.ok('receipt hash', verifyReceiptHash(doc), `decisionHash ${short(receipt.decisionHash, 16)} = sha256(canonical receipt without decisionHash)`, 'decisionHash does not match the receipt content');
  checks.ok('receipt canonical', canonicalJson(doc) === text, 'published text is the canonical JSON (sorted keys)', 'published text is not the canonical serialization');
  if (deps.expectedPayer) {
    checks.ok('receipt author', raw.payer_account_id === deps.expectedPayer, `submitted by the hot account ${deps.expectedPayer} (topic submit key = agent key), consensus ${raw.consensus_timestamp ?? '?'}`, `payer ${raw.payer_account_id ?? '?'} is not the hot account ${deps.expectedPayer}`);
  } else checks.add('receipt author', 'INFO', `payer ${raw.payer_account_id ?? '?'}, consensus ${raw.consensus_timestamp ?? '?'}`);

  // Locate the cycle: receipts row (decision_id) by decisionHash, else the cycle that stored this receipt.
  const db = deps.db;
  const row = db.prepare(`SELECT decision_id, sequence FROM receipts WHERE decision_hash = ? AND (decision_id IS NULL OR decision_id NOT LIKE '%:grade') ORDER BY created_at DESC LIMIT 1`).get(receipt.decisionHash) as
    | { decision_id: string | null; sequence: number | null }
    | undefined;
  let cycleId = row?.decision_id ?? null;
  if (!cycleId || !loadCycle(db, cycleId)) {
    const c = db
      .prepare(`SELECT id FROM cycles WHERE receipt_seq = ? AND json_valid(decision_json) AND json_extract(decision_json, '$.receipt.decisionHash') = ? LIMIT 1`)
      .get(seq, receipt.decisionHash) as { id: string } | undefined;
    cycleId = c?.id ?? (db.prepare(`SELECT id FROM cycles WHERE json_valid(decision_json) AND json_extract(decision_json, '$.receipt.decisionHash') = ? LIMIT 1`).get(receipt.decisionHash) as { id: string } | undefined)?.id ?? null;
  }
  if (!cycleId) {
    checks.add('cycle lookup', 'FAIL', `no stored cycle commits to decisionHash ${short(receipt.decisionHash, 16)} (verify needs the store that keeps the snapshot, prompt and output)`);
    return { target: `HCS #${seq}`, cycleId: null, runId: null, receipt, checks: checks.list, pass: false };
  }
  const c = loadCycle(db, cycleId)!;
  checks.add('cycle lookup', 'PASS', `cycle ${cycleId}${row ? ` (receipts row, seq ${row.sequence ?? '?'})` : ' (by the receipt stored with the cycle)'}`);
  const stored = parse<StoredDecision>(c.decision_json)?.receipt;
  checks.ok('receipt = stored decision', !!stored && canonicalJson(stored) === canonicalJson(receipt), 'the HCS receipt equals the receipt stored with the cycle', 'the HCS receipt differs from the receipt stored with the cycle');
  if (c.receipt_seq !== null) checks.ok('receipt sequence', c.receipt_seq === seq, `cycles.receipt_seq = ${seq}`, `cycles.receipt_seq is ${c.receipt_seq}, not ${seq}`);
  return finish(deps, c, receipt, checks, `HCS #${seq}`);
}

/** `verify --cycle <id>`: verify a stored cycle (replay cycles have no HCS receipt). */
export async function verifyCycle(deps: VerifyDeps, cycleId: string): Promise<VerifyReport> {
  const checks = new Checks();
  const c = loadCycle(deps.db, cycleId);
  if (!c) {
    checks.add('cycle lookup', 'FAIL', `cycle ${cycleId} not found`);
    return { target: `cycle ${cycleId}`, cycleId, runId: null, receipt: null, checks: checks.list, pass: false };
  }
  checks.add('cycle lookup', 'PASS', `cycle ${cycleId}${c.receipt_seq !== null ? ` (also published as HCS #${c.receipt_seq}: \`verify ${c.receipt_seq}\` checks the HCS copy)` : ' (no HCS receipt: stored receipt)'}`);
  const receipt = parse<StoredDecision>(c.decision_json)?.receipt ?? null;
  if (!receipt) {
    checks.add('stored receipt', 'FAIL', 'the cycle has no stored receipt');
    return { target: `cycle ${cycleId}`, cycleId, runId: c.run_id, receipt: null, checks: checks.list, pass: false };
  }
  if ((receipt as unknown as { v?: unknown }).v === 2) {
    const r2 = receipt as unknown as ReceiptV2;
    const shape = ReceiptV2Schema.safeParse(r2);
    checks.ok('receipt hash', shape.success && verifyReceiptV2Hash(r2), `stored v2 receipt decisionHash ${short(r2.decisionHash, 16)} valid (strict v2 schema)`, shape.success ? 'stored v2 receipt decisionHash does not match its content' : 'the stored v2 receipt does not match the v2 schema');
    return finishV2(deps, c, r2, checks, `cycle ${cycleId}`);
  }
  checks.ok('receipt hash', verifyReceiptHash(receipt), `stored receipt decisionHash ${short(receipt.decisionHash, 16)} valid`, 'stored receipt decisionHash does not match its content');
  return finish(deps, c, receipt, checks, `cycle ${cycleId}`);
}

// ---------------------------------------------------------------------------------------------
// Shared checks
// ---------------------------------------------------------------------------------------------

/** `verify <hcs-seq>` for a v2 (agent-mode) receipt: schema, hash, canonical text, author, cycle lookup, then the agent checks. */
async function verifyReceiptV2Seq(
  deps: VerifyDeps,
  seq: number,
  raw: { payer_account_id?: string; consensus_timestamp?: string },
  text: string,
  doc: Record<string, unknown>,
  checks: Checks,
): Promise<VerifyReport> {
  const parsed = ReceiptV2Schema.safeParse(doc);
  if (!parsed.success) {
    checks.add('receipt', 'FAIL', `#${seq} is not a v2 decision receipt: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300)}`);
    return { target: `HCS #${seq}`, cycleId: null, runId: null, receipt: null, checks: checks.list, pass: false };
  }
  const receipt = parsed.data as ReceiptV2;
  checks.ok('receipt hash', verifyReceiptV2Hash(doc), `v2 decisionHash ${short(receipt.decisionHash, 16)} = sha256(canonical receipt without decisionHash)`, 'v2 decisionHash does not match the receipt content');
  checks.ok('receipt canonical', canonicalJson(doc) === text, 'published text is the canonical JSON (sorted keys)', 'published text is not the canonical serialization');
  if (deps.expectedPayer) {
    checks.ok('receipt author', raw.payer_account_id === deps.expectedPayer, `submitted by the hot account ${deps.expectedPayer} (topic submit key = agent key), consensus ${raw.consensus_timestamp ?? '?'}`, `payer ${raw.payer_account_id ?? '?'} is not the hot account ${deps.expectedPayer}`);
  } else checks.add('receipt author', 'INFO', `payer ${raw.payer_account_id ?? '?'}, consensus ${raw.consensus_timestamp ?? '?'}`);
  const db = deps.db;
  const row = db.prepare(`SELECT decision_id, sequence FROM receipts WHERE decision_hash = ? AND (decision_id IS NULL OR decision_id NOT LIKE '%:grade') ORDER BY created_at DESC LIMIT 1`).get(receipt.decisionHash) as
    | { decision_id: string | null; sequence: number | null }
    | undefined;
  let cycleId = row?.decision_id ?? null;
  if (!cycleId || !loadCycle(db, cycleId)) {
    cycleId = (db.prepare(`SELECT id FROM cycles WHERE json_valid(decision_json) AND json_extract(decision_json, '$.receipt.decisionHash') = ? LIMIT 1`).get(receipt.decisionHash) as { id: string } | undefined)?.id ?? null;
  }
  if (!cycleId) {
    checks.add('cycle lookup', 'FAIL', `no stored cycle commits to decisionHash ${short(receipt.decisionHash, 16)} (verify needs the store that keeps the snapshot, transcript and memory)`);
    return { target: `HCS #${seq}`, cycleId: null, runId: null, receipt, checks: checks.list, pass: false };
  }
  const c = loadCycle(db, cycleId)!;
  checks.add('cycle lookup', 'PASS', `cycle ${cycleId}${row ? ` (receipts row, seq ${row.sequence ?? '?'})` : ' (by the receipt stored with the cycle)'}`);
  const stored = parse<{ receipt?: ReceiptV2 }>(c.decision_json)?.receipt;
  checks.ok('receipt = stored decision', !!stored && canonicalJson(stored) === canonicalJson(receipt), 'the HCS receipt equals the v2 receipt stored with the cycle', 'the HCS receipt differs from the receipt stored with the cycle');
  if (c.receipt_seq !== null) checks.ok('receipt sequence', c.receipt_seq === seq, `cycles.receipt_seq = ${seq}`, `cycles.receipt_seq is ${c.receipt_seq}, not ${seq}`);
  return finishV2(deps, c, receipt, checks, `HCS #${seq}`);
}

async function finishV2(deps: VerifyDeps, c: CycleRow, r: ReceiptV2, checks: Checks, target: string): Promise<VerifyReport> {
  try {
    await agentCycleChecks(deps, c, r, checks);
    await txChecks(deps, r, parse<CycleRailJson>(c.rail_json), checks);
  } catch (e) {
    checks.add('verify', 'FAIL', `unexpected error: ${errMsg(e)}`);
  }
  return { target, cycleId: c.id, runId: c.run_id, receipt: r, checks: checks.list, pass: !checks.list.some((x) => x.status === 'FAIL') };
}

async function finish(deps: VerifyDeps, c: CycleRow, r: Receipt, checks: Checks, target: string): Promise<VerifyReport> {
  try {
    await cycleChecks(deps, c, r, checks);
  } catch (e) {
    checks.add('verify', 'FAIL', `unexpected error: ${errMsg(e)}`);
  }
  return { target, cycleId: c.id, runId: c.run_id, receipt: r, checks: checks.list, pass: !checks.list.some((x) => x.status === 'FAIL') };
}

function runPolicy(db: DB, runId: string): { policy: PolicyConfig | null; mode: string | null; error?: string } {
  const run = db.prepare('SELECT mode, params_json FROM runs WHERE id = ?').get(runId) as { mode: string; params_json: string } | undefined;
  if (!run) return { policy: null, mode: null, error: `run ${runId} not found` };
  try {
    const p = (JSON.parse(run.params_json) as { policy?: unknown }).policy ?? {};
    return { policy: policyConfig(p as Parameters<typeof policyConfig>[0]), mode: run.mode };
  } catch (e) {
    return { policy: null, mode: run.mode, error: `stored policy config invalid: ${errMsg(e)}` };
  }
}

async function cycleChecks(deps: VerifyDeps, c: CycleRow, r: Receipt, checks: Checks): Promise<void> {
  const db = deps.db;
  const decision = parse<StoredDecision>(c.decision_json) ?? {};
  const policyJson = parse<CyclePolicyJson & { pre: PreDecisionResult & { inputs?: LivePreInputs } }>(c.policy_json);
  const rail = parse<CycleRailJson>(c.rail_json);
  const storedEval = parse<Evaluation & { error?: string }>(c.evaluation_json);

  // --- receipt ↔ cycle fields
  const fieldIssues: string[] = [];
  if (r.cycle !== c.seq) fieldIssues.push(`cycle ${r.cycle} ≠ ${c.seq}`);
  if (r.ts !== c.ts) fieldIssues.push(`ts ${r.ts} ≠ ${c.ts}`);
  if (r.snapshotHash !== c.snapshot_hash) fieldIssues.push('snapshotHash ≠ cycles.snapshot_hash');
  if (r.chosen !== c.chosen) fieldIssues.push(`chosen ${r.chosen} ≠ ${c.chosen}`);
  if (!sameNum(r.bookNavUsd, roundReceiptNumber(c.nav_usd))) fieldIssues.push(`bookNavUsd ${r.bookNavUsd} ≠ ${roundReceiptNumber(c.nav_usd)}`);
  checks.ok('receipt ↔ cycle', fieldIssues.length === 0, `cycle ${c.seq}, ts ${c.ts}, chosen ${c.chosen}, NAV $${r.bookNavUsd}`, fieldIssues.join('; '));

  // --- snapshot
  const snapRaw = parse<Record<string, unknown>>(c.snapshot_json);

  // EARNING MODE cycles (receipt engineVersion earn-1.0.0): snapshot, seed, earning engine, adjustments, vetted choice.
  if (r.engineVersion === EARN_ENGINE_VERSION || snapRaw?.engineVersion === EARN_ENGINE_VERSION) {
    const earn = await earnEngineChecks(deps, c, r, checks, { snapRaw, decision, storedEvaluationJson: c.evaluation_json });
    policyChecks(db, c, r, checks, policyJson, earn.replayMarket, snapRaw);
    hashChecks(decision, r, checks);
    await txChecks(deps, r, rail, checks);
    return;
  }
  let full: FullSnapshot | null = null;
  let snapshotOk = false;
  if (!snapRaw) checks.add('snapshot', 'FAIL', 'snapshot_json is not JSON');
  else if (snapRaw.market) {
    const h = hashObject(snapRaw);
    snapshotOk = h === c.snapshot_hash && h === r.snapshotHash;
    checks.ok('snapshot hash', snapshotOk, `full snapshot: sha256(canonical) = ${short(h, 16)} = cycles.snapshot_hash = receipt.snapshotHash`, `full snapshot hashes to ${short(h, 16)}; stored ${short(c.snapshot_hash, 16)}, receipt ${short(r.snapshotHash, 16)}`);
    full = snapRaw as unknown as FullSnapshot;
  } else if (snapRaw.marketHash) {
    const compact = snapRaw as unknown as CompactSnapshot;
    if (compact.ref !== 'historical') {
      checks.add('snapshot hash', 'FAIL', `compact "${compact.ref}" snapshot: the market series were not stored and cannot be rebuilt (live runs must store full snapshots)`);
    } else {
      try {
        const fc = compact.marketSummary?.feeCalibration;
        const src = new HistoricalDataSource(deps.historyDb ?? db, { now: compact.t, ...(fc !== undefined ? { feeCalibration: fc } : {}) });
        const market: MarketInputs = src.marketSync(compact.t);
        const mh = hashObject(market);
        const rebuilt: FullSnapshot = { engineVersion: compact.engineVersion, t: compact.t, book: compact.book, market, params: compact.params, costs: compact.costs, hbarUsd: compact.hbarUsd };
        const h = hashObject(rebuilt);
        snapshotOk = mh === compact.marketHash && h === c.snapshot_hash && h === r.snapshotHash;
        checks.ok(
          'snapshot hash',
          snapshotOk,
          `replay reference: market(t) rebuilt from the history cache (marketHash ${short(mh, 12)}), full snapshot hash ${short(h, 16)} = stored = receipt`,
          mh !== compact.marketHash
            ? `rebuilt market hash ${short(mh, 12)} ≠ stored marketHash ${short(compact.marketHash, 12)} — history cache or data-source code changed; differs in: ${marketSummaryDiff(market, compact.marketSummary).join(', ') || 'series values only'}`
            : `rebuilt snapshot hash ${short(h, 16)} ≠ stored ${short(c.snapshot_hash, 16)} / receipt ${short(r.snapshotHash, 16)}`,
        );
        full = rebuilt;
      } catch (e) {
        checks.add('snapshot hash', 'FAIL', `cannot rebuild the replay market at ${compact.t}: ${errMsg(e)}`);
      }
    }
  } else {
    // Data-failure cycle: the snapshot is the failure record (no market, no engine run).
    const h = hashObject(snapRaw);
    snapshotOk = h === c.snapshot_hash && h === r.snapshotHash;
    checks.ok('snapshot hash', snapshotOk, `data-failure record hashes to ${short(h, 16)} = stored = receipt (no market, engine not run)`, `data-failure record hashes to ${short(h, 16)} ≠ stored/receipt`);
  }

  // --- engine version and seed
  const snapVersion = String((snapRaw?.engineVersion as string | undefined) ?? '');
  const versionOk = r.engineVersion === snapVersion && snapVersion === ENGINE_VERSION;
  checks.ok('engine version', versionOk, `${ENGINE_VERSION} (receipt = snapshot = this code)`, `receipt ${r.engineVersion}, snapshot ${snapVersion}, this code ${ENGINE_VERSION}: scores can only be recomputed by the same engine version`);
  const seed = sha256Hex(`${snapVersion}|${c.snapshot_hash}`);
  checks.ok('seed', seed === r.seed, `sha256(engineVersion|snapshotHash) = ${short(seed, 16)}`, `recomputed seed ${short(seed, 16)} ≠ receipt ${short(r.seed, 16)}`);

  // --- engine re-run
  let ev: Evaluation | null = null;
  if (full && snapshotOk && versionOk) {
    const t0 = performance.now();
    const recomputed = evaluate(full.book, full.market, full.params, { seedHex: r.seed, costs: full.costs, hbarUsd: full.hbarUsd });
    const ms = performance.now() - t0;
    ev = viaJson(recomputed);
    const st = storedEval;
    if (!st || !Array.isArray(st.scores)) checks.add('engine scores', 'FAIL', 'stored evaluation has no scores');
    else {
      const byId = new Map<string, CandidateScore>(st.scores.map((s) => [s.candidateId, s]));
      const diffs: string[] = [];
      for (const s of ev.scores) {
        const o = byId.get(s.candidateId);
        if (!o) diffs.push(`${s.candidateId}: missing in the stored evaluation`);
        else if (!sameNum(s.score, o.score) || !sameNum(s.meanRelPnlUsd, o.meanRelPnlUsd) || !sameNum(s.cvar5RelPnlUsd, o.cvar5RelPnlUsd) || s.feasible !== o.feasible) {
          diffs.push(`${s.candidateId}: score ${String(s.score)} vs stored ${String(o.score)}`);
        }
      }
      if (st.scores.length !== ev.scores.length) diffs.push(`${ev.scores.length} candidates recomputed vs ${st.scores.length} stored`);
      checks.ok('engine scores', diffs.length === 0, `${ev.scores.length}/${ev.scores.length} candidate scores identical (re-run ${ms.toFixed(0)} ms, ${full.params.paths} paths, seed from the receipt)`, `${diffs.length} mismatch(es): ${diffs.slice(0, 3).join('; ')}`);
      const same = ev.bestId === st.bestId && ev.recommendation === st.recommendation && ev.holdId === st.holdId && sameNum(ev.bufferUsd, st.bufferUsd);
      checks.ok('engine decision', same, `best ${ev.bestId}, recommendation ${ev.recommendation}, buffer $${ev.bufferUsd.toFixed(4)}`, `recomputed best ${ev.bestId}/${ev.recommendation} vs stored ${st.bestId}/${st.recommendation}`);
      checks.ok('evaluation identical', JSON.stringify(recomputed) === c.evaluation_json, 'the whole stored evaluation is byte-identical to the re-run', 'the stored evaluation differs from the re-run in some field');
    }
    const scoreOf = (id: string) => roundReceiptNumber(ev?.scores.find((s) => s.candidateId === id)?.score ?? null);
    checks.ok(
      'receipt scores',
      sameNum(r.scoreChosen, scoreOf(r.chosen)) && sameNum(r.scoreHold, scoreOf(ev.holdId)),
      `scoreChosen ${String(r.scoreChosen)}, scoreHold ${String(r.scoreHold)}`,
      `receipt ${String(r.scoreChosen)}/${String(r.scoreHold)} vs recomputed ${String(scoreOf(r.chosen))}/${String(scoreOf(ev.holdId))}`,
    );
    const csh = hashObject(recomputed.candidates);
    checks.ok('candidate set hash', csh === r.candidateSetHash, `sha256(candidates) = ${short(csh, 16)}`, `recomputed ${short(csh, 16)} ≠ receipt ${short(r.candidateSetHash, 16)}`);
  } else if (snapRaw && !snapRaw.market && !snapRaw.marketHash) {
    checks.add('engine scores', 'SKIP', 'data-failure cycle: market inputs were unavailable, the engine did not run (automatic HOLD)');
    const csh = hashObject([]);
    checks.ok('candidate set hash', csh === r.candidateSetHash, 'empty candidate set (engine not run)', 'receipt candidateSetHash is not the empty set');
  } else {
    checks.add('engine scores', 'FAIL', 'engine not re-run: the snapshot or engine version did not verify');
  }

  // --- vetted set
  const holdId = ev?.holdId ?? storedEval?.holdId ?? 'HOLD';
  const src = decision.source ?? '?';
  if (r.chosen === holdId) {
    checks.add('vetted set', 'PASS', `chosen ${r.chosen} (HOLD is always allowed)${decision.output?.action === 'EXECUTE' ? `; the decision was EXECUTE ${decision.output.candidateId} but was not applied (${policyJson?.blockedBy ?? 'blocked'})` : ''}`);
  } else if (!ev) {
    checks.add('vetted set', 'FAIL', `chosen ${r.chosen} cannot be checked without a verified engine re-run`);
  } else {
    const s = ev.scores.find((x) => x.candidateId === r.chosen);
    const hold = ev.scores.find((x) => x.candidateId === ev?.holdId);
    const issues: string[] = [];
    if (!s) issues.push(`${r.chosen} is not an engine candidate`);
    else {
      if (!s.feasible || s.score === null) issues.push(`${r.chosen} is infeasible`);
      if (hold && !(s.score - hold.score > ev.bufferUsd)) issues.push(`${r.chosen} beats HOLD by ${(s.score - hold.score).toFixed(4)} ≤ buffer ${ev.bufferUsd.toFixed(4)}`);
    }
    if (decision.output?.candidateId !== r.chosen) issues.push(`decision output ${decision.output?.candidateId ?? '?'} ≠ chosen`);
    let shownNote = '';
    if (src === 'llm' || src === 'stub') {
      const shown = selectPromptCandidates(ev).map((x) => x.id);
      if (!shown.includes(r.chosen)) issues.push(`${r.chosen} was not among the ${shown.length} candidates shown to the decision step`);
      const payload = parse<{ candidates?: unknown[][] }>(decision.prompt?.user);
      const inPrompt = Array.isArray(payload?.candidates) ? payload.candidates.map((row) => String(row[0])) : null;
      if (inPrompt && canonicalJson([...inPrompt].sort()) !== canonicalJson([...shown].sort())) issues.push('the stored prompt shows a different candidate set than the re-run engine');
      shownNote = `; shown to the ${src === 'llm' ? 'LLM' : 'stub'} with ${shown.length - 1} others`;
    }
    checks.ok('vetted set', issues.length === 0, `${r.chosen} is feasible and beats HOLD by $${s && hold ? (s.score - hold.score).toFixed(4) : '?'} > buffer $${ev.bufferUsd.toFixed(4)}${shownNote}`, issues.join('; '));
  }

  policyChecks(db, c, r, checks, policyJson, full?.market ?? null, snapRaw);
  hashChecks(decision, r, checks);
  await txChecks(deps, r, rail, checks);
}

/** Pre-decision gate recomputed from its stored inputs + the executor verdict → the receipt's policy string. */
function policyChecks(
  db: DB,
  c: CycleRow,
  r: Receipt,
  checks: Checks,
  policyJson: (CyclePolicyJson & { pre: PreDecisionResult & { inputs?: LivePreInputs } }) | null,
  replayMarket: MarketInputs | null,
  snapRaw: Record<string, unknown> | null,
): void {
  // --- policy
  const pol = runPolicy(db, c.run_id);
  if (!policyJson) checks.add('policy', 'FAIL', 'policy_json missing');
  else if (!pol.policy) checks.add('policy', 'FAIL', pol.error ?? 'policy config unavailable');
  else {
    const stored = policyJson.pre;
    let pre: PreDecisionResult | null = null;
    let how = '';
    const lastActionTs = (db.prepare(`SELECT MAX(ts) AS m FROM cycles WHERE run_id = ? AND seq < ? AND action = 'EXECUTE'`).get(c.run_id, c.seq) as { m: number | null }).m;
    if (policyJson.inputs === 'hook') {
      if (stored.inputs) {
        pre = livePreDecision(stored.inputs, pol.policy);
        how = 'live gate recomputed from the stored inputs (oracle, mirror lag, pause, cooldown, gas, open actions)';
      } else if (!stored.pass && stored.reasons.some((x) => x.startsWith('INVALID_INPUT: pre-decision inputs unavailable'))) {
        pre = stored;
        how = 'the gate inputs were unavailable: fail-closed record (no new action)';
      }
    } else if (policyJson.inputs === 'synthetic-replay') {
      if (replayMarket) {
        pre = replayPreDecision(c.ts, replayMarket, lastActionTs, pol.policy);
        how = 'replay gate recomputed (synthetic live inputs; cooldown from the run)';
      }
    } else if (policyJson.inputs === 'data-failure') {
      pre = dataFailurePreDecision(c.ts, String(snapRaw?.error ?? 'unknown'), lastActionTs, pol.policy);
      how = 'data-failure gate recomputed';
    }
    if (!pre) checks.add('policy', 'FAIL', `cannot recompute the gate (inputs: ${policyJson.inputs})`);
    else {
      const a = viaJson({ pass: pre.pass, reasons: pre.reasons, flags: pre.flags, metrics: pre.metrics });
      const b = viaJson({ pass: stored.pass, reasons: stored.reasons, flags: stored.flags, metrics: stored.metrics });
      const preOk = canonicalJson(a) === canonicalJson(b);
      const str = formatPolicy(pre, policyJson.action);
      const strOk = str === policyJson.policy && str === r.policy;
      checks.ok(
        'policy',
        preOk && strOk,
        `${how}: ${str}${policyJson.action && !policyJson.action.pass ? ` (executor: ${policyJson.action.reasons.join('; ').slice(0, 120)})` : ''}`,
        !preOk ? `recomputed gate ${canonicalJson({ pass: a.pass, reasons: a.reasons })} ≠ stored ${canonicalJson({ pass: b.pass, reasons: b.reasons })}`.slice(0, 400) : `recomputed "${str}" vs stored "${policyJson.policy}" / receipt "${r.policy}"`,
      );
    }
  }

}

/** promptHash / outputHash / model of the stored decision step vs the receipt. */
function hashChecks(decision: StoredDecision, r: Receipt, checks: Checks): void {
  const src = decision.source ?? '?';
  // --- prompt / output hashes
  if (src === 'untriggered' || src === 'no-evaluation') {
    checks.ok('prompt/output hashes', r.promptHash === '' && r.outputHash === '' && r.model === 'none', `decision step not run (${src}): the engine HOLD stands; receipt carries empty hashes`, `decision step not run but the receipt carries hashes/model (${short(r.promptHash)}, ${r.model})`);
  } else {
    const sys = decision.prompt?.system;
    const user = decision.prompt?.user;
    const ph = typeof sys === 'string' && typeof user === 'string' ? sha256Hex(sys + user) : null;
    const oh = typeof decision.rawText === 'string' ? sha256Hex(decision.rawText) : null;
    checks.ok('prompt hash', ph !== null && ph === decision.promptHash && ph === r.promptHash, `sha256(system + user) of the stored prompt = ${short(ph, 16)} (${(sys?.length ?? 0) + (user?.length ?? 0)} chars)`, `stored prompt hashes to ${short(ph, 16)}; decision ${short(decision.promptHash, 16)}, receipt ${short(r.promptHash, 16)}`);
    checks.ok('output hash', oh !== null && oh === decision.outputHash && oh === r.outputHash, `sha256(raw model output) = ${short(oh, 16)} (${decision.rawText?.length ?? 0} chars, ${src} ${decision.model ?? ''})`, `stored output hashes to ${short(oh, 16)}; decision ${short(decision.outputHash, 16)}, receipt ${short(r.outputHash, 16)}`);
    checks.ok('model', r.model === decision.model, `${r.model}`, `receipt model ${r.model} ≠ stored ${decision.model ?? '?'}`);
  }
  checks.add('LLM call', 'INFO', 'not re-run: the model API has no sampling controls, so only the stored prompt and output hashes are verified');
}

/** Receipt tx ids = the rail record; each found on the mirror node with the recorded result. */
async function txChecks(deps: VerifyDeps, r: { readonly txIds: readonly string[] }, rail: CycleRailJson | null, checks: Checks): Promise<void> {
  // --- transactions
  const railTx = rail?.txs.map((x) => x.txId) ?? [];
  // A receipt over the size limit carries one digest entry `#<n>:<sha256(jcs(txIds))[0..32]>` instead of the list
  // (receipts-v2.ts); it is checked against the rail record and the rail's ids are then looked up one by one.
  const digest = r.txIds.length === 1 ? /^#(\d+):([0-9a-f]{32})$/.exec(r.txIds[0] ?? '') : null;
  const ids = digest ? railTx : r.txIds;
  if (r.txIds.length === 0) {
    checks.ok('transactions', railTx.length === 0, 'no transactions for this decision', `receipt lists no tx but the rail recorded ${railTx.length}`);
  } else {
    if (digest) {
      const want = sha256Hex(canonicalJson(railTx)).slice(0, 32);
      checks.ok(
        'transactions listed',
        Number(digest[1]) === railTx.length && digest[2] === want,
        `receipt digest #${digest[1]}:${digest[2]} = sha256 of the rail record's ${railTx.length} tx id(s)`,
        `receipt digest #${digest[1]}:${digest[2]} ≠ rail record (#${railTx.length}:${want})`,
      );
    } else {
      checks.ok('transactions listed', canonicalJson(railTx) === canonicalJson(r.txIds), `${r.txIds.length} tx id(s) = the rail record`, `receipt tx ids differ from the rail record (${railTx.length})`);
    }
    const recorded = new Map<string, string>();
    const railBody = rail?.rail as { execution?: { outcomes?: Array<{ txId?: string; status?: string }> } } | undefined;
    for (const o of railBody?.execution?.outcomes ?? []) if (o.txId && o.status) recorded.set(o.txId, o.status);
    if (!deps.mirror) checks.add('mirror tx results', 'SKIP', 'no mirror client');
    else {
      for (const id of ids) {
        const expected = recorded.get(id) ?? 'SUCCESS';
        try {
          const t = await lookupTx(deps.mirror, id);
          if (!t) checks.add(`tx ${id}`, 'FAIL', 'not found on the mirror node');
          else checks.ok(`tx ${id}`, t.result === expected, `${t.result} at ${t.consensus_timestamp}${expected !== 'SUCCESS' ? ' (recorded failure confirmed)' : ''} https://hashscan.io/testnet/transaction/${mirrorTxIdOf(id)}`, `mirror result ${t.result}, recorded ${expected}`);
        } catch (e) {
          checks.add(`tx ${id}`, 'FAIL', `mirror lookup failed: ${errMsg(e)}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------

export function formatReport(rep: VerifyReport): string {
  const w = Math.max(10, ...rep.checks.map((c) => c.name.length));
  const lines = [`verify ${rep.target}${rep.cycleId ? ` → cycle ${rep.cycleId} (run ${rep.runId})` : ''}`, ''];
  lines.push(`${'CHECK'.padEnd(w)}  RESULT  DETAIL`);
  lines.push(`${'-'.repeat(w)}  ------  ${'-'.repeat(60)}`);
  for (const c of rep.checks) lines.push(`${c.name.padEnd(w)}  ${c.status.padEnd(6)}  ${c.detail}`);
  const fails = rep.checks.filter((c) => c.status === 'FAIL').length;
  lines.push('');
  lines.push(rep.pass ? `RESULT: PASS (${rep.checks.filter((c) => c.status === 'PASS').length} checks passed)` : `RESULT: FAIL (${fails} check(s) failed)`);
  return lines.join('\n');
}
