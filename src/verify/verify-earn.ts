/**
 * `verify` for EARNING-MODE cycles (receipt.engineVersion 'earn-1.0.0'; research/12 §7). Called by ./verify.ts for
 * the engine part; the policy gate, prompt/output hashes and transactions are the shared base checks.
 *
 *   snapshot       full: hashObject(EarnFullSnapshot) = cycles.snapshot_hash = receipt.snapshotHash; compact replay
 *                  reference: market(t) rebuilt with HistoricalPortfolioSource from the history cache, hashObject(market)
 *                  = marketHash, then the full snapshot hash; data failure: the failure record's hash.
 *   seed           earnSeed(snapshotHash) = sha256('earn-1.0.0|snapshotHash') = receipt.seed.
 *   engine         evaluatePortfolio(pot, market, params, {seed, costs, hbarUsd}) re-run: every score, best /
 *                  recommendation / buffer, and the whole stored evaluation byte-identical; candidateSetHash.
 *   adjustments    re-derived from the stored raw model output (adjustmentsFromRawOutput; the raw output is pinned
 *                  by outputHash) = the stored adjustments; when non-empty the ADJUSTED evaluation is re-run with the
 *                  same seed and compared with the stored one (and its hash).
 *   receipt scores scoreChosen / scoreHold from the evaluation the decision was validated on (adjusted when any).
 *   vetted choice  HOLD always; else validateEarnDecision on the decision re-parsed from the raw output: shown to the
 *                  model, not in an excluded pool, feasible, within noise of the best and beating HOLD by the buffer —
 *                  all against the evaluation the decision was validated on — and the stored prompt shows that set.
 */
import { adjustmentsFromRawOutput, validateEarnDecision } from '../agent/decide-earn.ts';
import { parseJsonLoose } from '../agent/llm/types.ts';
import { MAX_EARN_PROMPT_CANDIDATES, selectEarnPromptCandidates } from '../agent/prompt-earn.ts';
import { hasAdjustments, normalizeAdjustments, parseEarnDecision } from '../agent/schema-earn.ts';
import type { EarnCompactSnapshot, EarnFullSnapshot } from '../core/loop-earn.ts';
import { HOLD_ID } from '../earn/candidates.ts';
import { EARN_ENGINE_VERSION, type EarnAdjustments, type EarnCandidateScore, type EarnEvaluation, type PortfolioMarket } from '../earn/contract.ts';
import { earnSeed, evaluatePortfolio } from '../earn/evaluate.ts';
import { HistoricalPortfolioSource } from '../earn/source.ts';
import type { MarketInputs } from '../engine/contract.ts';
import { roundReceiptNumber, type Receipt } from '../ledger/receipts.ts';
import { canonicalJson, hashObject } from '../lib/hash.ts';
import { errMsg, sameNum, short, viaJson, type Checks, type CycleRow, type StoredDecision, type VerifyDeps } from './common.ts';

export interface EarnCheckContext {
  snapRaw: Record<string, unknown> | null;
  decision: StoredDecision;
  storedEvaluationJson: string;
}

export interface EarnCheckResult {
  /** The HBAR/USDC market of the cycle (replay gate recomputation), when the snapshot verified. */
  replayMarket: MarketInputs | null;
  evaluation: EarnEvaluation | null;
}

/** Rebuild the full snapshot of a compact earning replay reference from the history cache. */
export function rebuildEarnSnapshot(deps: VerifyDeps, compact: EarnCompactSnapshot): { full: EarnFullSnapshot; market: PortfolioMarket } {
  const fc = compact.summary?.feeCalibration;
  const src = new HistoricalPortfolioSource(deps.historyDb ?? deps.db, { ...(deps.earnSourceOptions ?? {}), now: compact.t, ...(fc !== undefined ? { feeCalibration: fc } : {}) });
  const market = src.portfolioMarketSync(compact.t);
  const full: EarnFullSnapshot = { engineVersion: EARN_ENGINE_VERSION, t: compact.t, pot: compact.pot, market, params: compact.params, costs: compact.costs, hbarUsd: compact.hbarUsd };
  return { full, market };
}

function scoreDiffs(recomputed: EarnEvaluation, stored: EarnEvaluation | null): string[] {
  if (!stored || !Array.isArray(stored.scores)) return ['stored evaluation has no scores'];
  const byId = new Map<string, EarnCandidateScore>(stored.scores.map((s) => [s.candidateId, s]));
  const diffs: string[] = [];
  for (const s of recomputed.scores) {
    const o = byId.get(s.candidateId);
    if (!o) diffs.push(`${s.candidateId}: missing in the stored evaluation`);
    else if (!sameNum(s.score, o.score) || !sameNum(s.meanRelPnlUsd, o.meanRelPnlUsd) || !sameNum(s.cvar5RelPnlUsd, o.cvar5RelPnlUsd) || s.feasible !== o.feasible) {
      diffs.push(`${s.candidateId}: score ${String(s.score)} vs stored ${String(o.score)}`);
    }
  }
  if (stored.scores.length !== recomputed.scores.length) diffs.push(`${recomputed.scores.length} candidates recomputed vs ${stored.scores.length} stored`);
  return diffs;
}

export async function earnEngineChecks(deps: VerifyDeps, c: CycleRow, r: Receipt, checks: Checks, ctx: EarnCheckContext): Promise<EarnCheckResult> {
  const { snapRaw, decision } = ctx;
  const storedEval = (() => {
    try {
      return JSON.parse(ctx.storedEvaluationJson) as EarnEvaluation & { error?: string };
    } catch {
      return null;
    }
  })();
  checks.add('mode', 'INFO', `EARNING MODE cycle (${EARN_ENGINE_VERSION}): one pot across pools 9 / V1 160 / 2 / V1 156`);

  // --- snapshot
  let full: EarnFullSnapshot | null = null;
  let snapshotOk = false;
  let failure = false;
  if (!snapRaw) checks.add('snapshot', 'FAIL', 'snapshot_json is not JSON');
  else if (snapRaw.market) {
    const h = hashObject(snapRaw);
    snapshotOk = h === c.snapshot_hash && h === r.snapshotHash;
    checks.ok('snapshot hash', snapshotOk, `full earning snapshot: sha256(canonical) = ${short(h, 16)} = cycles.snapshot_hash = receipt.snapshotHash`, `full snapshot hashes to ${short(h, 16)}; stored ${short(c.snapshot_hash, 16)}, receipt ${short(r.snapshotHash, 16)}`);
    full = snapRaw as unknown as EarnFullSnapshot;
  } else if (snapRaw.marketHash) {
    const compact = snapRaw as unknown as EarnCompactSnapshot;
    if (compact.ref !== 'historical') {
      checks.add('snapshot hash', 'FAIL', `compact "${compact.ref}" snapshot: the market series were not stored and cannot be rebuilt (live runs must store full snapshots)`);
    } else {
      try {
        const { full: rebuilt, market } = rebuildEarnSnapshot(deps, compact);
        const mh = hashObject(market);
        const h = hashObject(rebuilt);
        snapshotOk = mh === compact.marketHash && h === c.snapshot_hash && h === r.snapshotHash;
        checks.ok(
          'snapshot hash',
          snapshotOk,
          `replay reference: portfolio market(t) rebuilt from the history cache (marketHash ${short(mh, 12)}), full snapshot hash ${short(h, 16)} = stored = receipt`,
          mh !== compact.marketHash
            ? `rebuilt market hash ${short(mh, 12)} ≠ stored marketHash ${short(compact.marketHash, 12)} — history cache, source options or data-source code changed (R ${market.R} vs ${compact.summary?.R})`
            : `rebuilt snapshot hash ${short(h, 16)} ≠ stored ${short(c.snapshot_hash, 16)} / receipt ${short(r.snapshotHash, 16)}`,
        );
        full = rebuilt;
      } catch (e) {
        checks.add('snapshot hash', 'FAIL', `cannot rebuild the earning replay market at ${compact.t}: ${errMsg(e)}`);
      }
    }
  } else {
    failure = true;
    const h = hashObject(snapRaw);
    snapshotOk = h === c.snapshot_hash && h === r.snapshotHash;
    checks.ok('snapshot hash', snapshotOk, `data-failure record hashes to ${short(h, 16)} = stored = receipt (no market, engine not run)`, `data-failure record hashes to ${short(h, 16)} ≠ stored/receipt`);
  }

  // --- engine version and seed
  const snapVersion = String((snapRaw?.engineVersion as string | undefined) ?? '');
  const versionOk = r.engineVersion === snapVersion && snapVersion === EARN_ENGINE_VERSION;
  checks.ok('engine version', versionOk, `${EARN_ENGINE_VERSION} (receipt = snapshot = this code)`, `receipt ${r.engineVersion}, snapshot ${snapVersion}, this code ${EARN_ENGINE_VERSION}`);
  const seed = earnSeed(c.snapshot_hash);
  checks.ok('seed', seed === r.seed, `sha256(${EARN_ENGINE_VERSION}|snapshotHash) = ${short(seed, 16)}`, `recomputed seed ${short(seed, 16)} ≠ receipt ${short(r.seed, 16)}`);

  if (failure) {
    checks.add('engine scores', 'SKIP', 'data-failure cycle: market inputs were unavailable, the earning engine did not run (automatic HOLD)');
    checks.ok('candidate set hash', hashObject([]) === r.candidateSetHash, 'empty candidate set (engine not run)', 'receipt candidateSetHash is not the empty set');
    checks.ok('vetted set', r.chosen === HOLD_ID, `chosen ${r.chosen} (HOLD)`, `data-failure cycle chose ${r.chosen}, not ${HOLD_ID}`);
    return { replayMarket: null, evaluation: null };
  }
  if (!full || !snapshotOk || !versionOk) {
    checks.add('engine scores', 'FAIL', 'earning engine not re-run: the snapshot or engine version did not verify');
    checks.add('vetted set', r.chosen === HOLD_ID ? 'PASS' : 'FAIL', r.chosen === HOLD_ID ? `chosen ${r.chosen} (HOLD is always allowed)` : `chosen ${r.chosen} cannot be checked without a verified engine re-run`);
    return { replayMarket: null, evaluation: null };
  }

  // --- engine re-run (original evaluation)
  const opts = { seedHex: r.seed, costs: full.costs, hbarUsd: full.hbarUsd };
  const t0 = performance.now();
  const recomputed = evaluatePortfolio(full.pot, full.market, full.params, opts);
  const ms = performance.now() - t0;
  const ev = viaJson(recomputed);
  const diffs = scoreDiffs(ev, storedEval);
  checks.ok('engine scores', diffs.length === 0, `${ev.scores.length}/${ev.scores.length} portfolio candidate scores identical (re-run ${ms.toFixed(0)} ms, ${full.params.base.paths} joint paths, seed from the receipt)`, `${diffs.length} mismatch(es): ${diffs.slice(0, 3).join('; ')}`);
  const same = !!storedEval && ev.bestId === storedEval.bestId && ev.recommendation === storedEval.recommendation && ev.holdId === storedEval.holdId && sameNum(ev.bufferUsd, storedEval.bufferUsd);
  checks.ok('engine decision', same, `best ${ev.bestId}, recommendation ${ev.recommendation}, buffer $${ev.bufferUsd.toFixed(4)}`, `recomputed best ${ev.bestId}/${ev.recommendation} vs stored ${storedEval?.bestId}/${storedEval?.recommendation}`);
  checks.ok('evaluation identical', JSON.stringify(recomputed) === ctx.storedEvaluationJson, 'the whole stored earning evaluation is byte-identical to the re-run', 'the stored evaluation differs from the re-run in some field');
  const csh = hashObject(recomputed.candidates);
  checks.ok('candidate set hash', csh === r.candidateSetHash, `sha256(candidates) = ${short(csh, 16)} (${recomputed.candidates.length} portfolio candidates)`, `recomputed ${short(csh, 16)} ≠ receipt ${short(r.candidateSetHash, 16)}`);

  // --- adjustments (re-derived from the raw output) and the adjusted evaluation
  const src = decision.source ?? '?';
  const stepRan = src === 'llm' || src === 'stub' || src === 'fallback-hold';
  const storedAdj = normalizeAdjustments((decision.adjustments ?? {}) as EarnAdjustments);
  let adjusted: EarnEvaluation | null = null;
  let rederived: EarnAdjustments | null = null;
  if (!stepRan) {
    checks.ok(
      'adjustments',
      Object.keys(storedAdj).length === 0 && (decision.adjustedEvaluation ?? null) === null,
      `decision step not run (${src}): no adjustments, no adjusted evaluation`,
      `decision step not run (${src}) but the record carries adjustments ${canonicalJson(storedAdj)} or an adjusted evaluation`,
    );
  } else {
    rederived = adjustmentsFromRawOutput(decision.rawText ?? '');
    if (rederived === null) {
      checks.ok(
        'adjustments',
        r.chosen === ev.holdId && Object.keys(storedAdj).length === 0,
        'the raw model output does not parse as an earning decision: no adjustments can apply (automatic HOLD)',
        `the raw output does not parse but the cycle chose ${r.chosen} / stored adjustments ${canonicalJson(storedAdj)}`,
      );
      rederived = {};
    } else {
      checks.ok(
        'adjustments',
        canonicalJson(rederived) === canonicalJson(storedAdj),
        `re-derived from the raw output (sha256 = outputHash): ${hasAdjustments(rederived) ? canonicalJson(rederived) : 'none'} = stored`,
        `raw output gives ${canonicalJson(rederived)} but the record stores ${canonicalJson(storedAdj)}`,
      );
    }
    if (hasAdjustments(rederived)) {
      const t1 = performance.now();
      const adj = evaluatePortfolio(full.pot, full.market, full.params, { ...opts, adjustments: rederived });
      const ms2 = performance.now() - t1;
      adjusted = viaJson(adj);
      const storedAdjEval = decision.adjustedEvaluation ?? null;
      const eq = storedAdjEval !== null && JSON.stringify(adj) === JSON.stringify(storedAdjEval);
      const hashOk = hashObject(adj) === decision.adjustedEvaluationHash;
      checks.ok(
        'adjusted evaluation',
        eq && hashOk,
        `re-scored with the adjustments and the same seed (${ms2.toFixed(0)} ms): identical to the stored adjusted evaluation (hash ${short(decision.adjustedEvaluationHash, 12)}); best ${adj.bestId}, buffer $${adj.bufferUsd.toFixed(4)}`,
        !eq ? 'the stored adjusted evaluation differs from the re-run with the re-derived adjustments' : `adjustedEvaluationHash ${short(decision.adjustedEvaluationHash, 12)} ≠ hash of the re-run ${short(hashObject(adj), 12)}`,
      );
    } else {
      checks.ok('adjusted evaluation', (decision.adjustedEvaluation ?? null) === null, 'no adjustments: the decision was validated on the original evaluation', 'no adjustments in the raw output but the record stores an adjusted evaluation');
    }
  }
  const basis = adjusted ?? ev;

  // --- receipt scores (from the evaluation the decision was validated on)
  const scoreOf = (id: string) => roundReceiptNumber(basis.scores.find((s) => s.candidateId === id)?.score ?? null);
  checks.ok(
    'receipt scores',
    sameNum(r.scoreChosen, scoreOf(r.chosen)) && sameNum(r.scoreHold, scoreOf(basis.holdId)),
    `scoreChosen ${String(r.scoreChosen)}, scoreHold ${String(r.scoreHold)} (${adjusted ? 'adjusted' : 'original'} evaluation)`,
    `receipt ${String(r.scoreChosen)}/${String(r.scoreHold)} vs recomputed ${String(scoreOf(r.chosen))}/${String(scoreOf(basis.holdId))}`,
  );

  // --- vetted choice
  if (r.chosen === ev.holdId) {
    checks.add('vetted set', 'PASS', `chosen ${r.chosen} (HOLD is always allowed)${decision.output?.action === 'EXECUTE' ? `; the decision was EXECUTE ${decision.output.candidateId} but was not applied` : ''}`);
  } else {
    const issues: string[] = [];
    if (decision.output?.candidateId !== r.chosen) issues.push(`decision output ${decision.output?.candidateId ?? '?'} ≠ chosen`);
    if (!stepRan) issues.push(`chosen ${r.chosen} without a decision step (${src})`);
    const shown = selectEarnPromptCandidates(ev, MAX_EARN_PROMPT_CANDIDATES).map((x) => x.id);
    const json = parseJsonLoose(decision.rawText ?? '');
    const parsed = json === null ? null : parseEarnDecision(json);
    if (!parsed || !parsed.ok) issues.push('the raw output does not parse as an earning decision');
    else {
      const aliasToId = new Map<string, string>(Object.entries(decision.candidateAliases ?? {}));
      const v = validateEarnDecision(parsed.decision, ev, { shownIds: new Set(shown), aliasToId, adjusted });
      if (!v.ok) issues.push(...v.reasons);
      else if (v.canonicalId !== r.chosen) issues.push(`the raw output chooses ${v.canonicalId ?? '?'}, not ${r.chosen}`);
    }
    const payload = (() => {
      try {
        return JSON.parse(decision.prompt?.user ?? '') as { candidates?: unknown[][] };
      } catch {
        return null;
      }
    })();
    if (Array.isArray(payload?.candidates)) {
      const aliases = decision.candidateAliases ?? {};
      const inPrompt = payload.candidates.map((row) => String(row[0])).map((id) => aliases[id] ?? id);
      if (canonicalJson([...inPrompt].sort()) !== canonicalJson([...shown].sort())) issues.push('the stored prompt shows a different candidate set than the re-run engine');
    }
    const s = basis.scores.find((x) => x.candidateId === r.chosen);
    const hold = basis.scores.find((x) => x.candidateId === basis.holdId);
    checks.ok(
      'vetted set',
      issues.length === 0,
      `${r.chosen} was shown (with ${shown.length - 1} others), is feasible and beats HOLD by $${s && hold ? (s.score - hold.score).toFixed(4) : '?'} > buffer $${basis.bufferUsd.toFixed(4)} on the ${adjusted ? 'ADJUSTED' : 'original'} evaluation`,
      issues.join('; ').slice(0, 500),
    );
  }
  return { replayMarket: full.market.base, evaluation: ev };
}
