/**
 * `verify` for AGENT-MODE cycles (receipt v2, engineVersion 'earn-1.1.0'; research/17 §6). Called by ./verify.ts for
 * every v2 receipt (HCS or stored). The LLM is NOT re-run: an agent session is replayed through the real session loop
 * with a scripted provider that returns the recorded responses.
 *
 *   receipt ↔ cycle   cycle, ts, snapshotHash, engineVersion, bookNavUsd, session, model, decision (HOLD |
 *                     PROPOSE:<hash(target, rule)> | RULE:<id>:<action>:<hash(spec, rule)>) re-derived from the row
 *   memory chain      memory_events hash chain valid (prev links, canonical payloads); memHead is a chain head
 *   snapshot          full snapshot: hashObject = cycles.snapshot_hash = receipt.snapshotHash; compact replay reference:
 *                     market + 30-day history rebuilt with HistoricalPortfolioSource on the run's data floor
 *                     (history.floorTs), marketHash / historyHash / incentives, then the full hash; rule fires: the fire
 *                     snapshot (market rebuilt the same way for a compact one); data failure: the failure record
 *   engine policy     chooseEnginePolicy re-run on the snapshot (its pot, market, history, incentives, mandate, risk,
 *                     ACTIVE rules) = the stored choice (evaluation_json) = snapshot.engine; decider 'engine': the session
 *                     decision re-derived (choice, or HOLD when already held) and its evaluation (cost, sim rows, notional,
 *                     co-sign) recomputed with the same seed
 *   agent session     llm_sessions row ↔ receipt (transcript hash, prompt version, model, memory write) ↔ snapshot (memory
 *                     head, digest hash); session_steps canonical and hashed; transcript hash chain and toolRoot recomputed;
 *                     prompt version / system / tools / nudge hashes of this code; the digest re-rendered from the memory
 *                     view at the session head; LOOP REPLAY with the scripted provider (replayScript over the recorded
 *                     responses): every request body hash must match, every tool output must recompute byte for byte, every
 *                     submit_decision is re-validated, the replayed transcript must equal the stored one record for record
 *   memory write      sha256 of the session's own memory events (after the system retirements, before the episode) =
 *                     llm_sessions.mem_write_hash = receipt.memWrite
 *   rule fire         ruleStep(rule, stored facts) = the stored action; ruleFireSpec → the stored spec / kept legs;
 *                     buildTarget → cost / items / kept; notional and the co-sign flag; RULE_FIRE memory event when executed
 *   policy            the pre-decision gate recomputed (live: from its stored inputs; replay: synthetic inputs with the run's
 *                     cooldown) + the executor verdict → the receipt's policy (COSIGN for an executed co-signed action)
 *   transactions      (shared with base verify) every receipt txId = the rail record, SUCCESS on the mirror
 */
import {
  AGENT_ENGINE_VERSION,
  type AgentDecision,
  type EnginePolicyChoice,
  type LoopBlock,
  type LoopStopReason,
  type RuleAction,
  type RuleFacts,
  type SessionSnapshot,
  type StandingRule,
  type TargetSpec,
  type ToolLoopProvider,
} from '../agentic/contract.ts';
import { createToolImpls } from '../agentic/impls.ts';
import { cosignPolicy, type OwnerSigningMode } from '../config/owner-signing.ts';
import { AnthropicLoopProvider, type LoopEffort, type LoopThinking } from '../agentic/llm/anthropic-loop.ts';
import { OpenAiLoopProvider } from '../agentic/llm/openai-loop.ts';
import { ScriptedProvider, replayScript } from '../agentic/llm/scripted.ts';
import { createMemoryReader, GENESIS_HASH, MemoryStore, renderDigest, type MemEvent } from '../agentic/memory/index.ts';
import { jcs } from '../agentic/session/canonical.ts';
import { runSession } from '../agentic/session/loop.ts';
import { NUDGE_TEXT, promptVersion, SYSTEM_PROMPT, systemHash, toolsHash } from '../agentic/session/prompt.ts';
import { chainHead, merkleRoot, type TranscriptPrivate, type TranscriptRecord } from '../agentic/session/transcript.ts';
import { AGENT_SOURCE_SERIES, enginePolicySnapshot, loadPolicyInputs, snapshotHash as fullSnapshotHash, type CompactSessionSnapshot, type PolicyInputs } from '../agentic/snapshot.ts';
import { createAgentTools } from '../agentic/tools/registry.ts';
import { replayPreDecision, dataFailurePreDecision } from '../core/context.ts';
import { heldInShape, receiptDecision, ruleFireSpec, summarizeValidation, type AgentRuntimeState } from '../core/loop-agent.ts';
import type { CyclePolicyJson } from '../core/loop.ts';
import type { PoolKey, PortfolioMarket, PortfolioState } from '../earn/contract.ts';
import { createEarnPolicyEngine, policyGateDryRun, type EarnPolicyEngine } from '../earn/policy/index.ts';
import { HistoricalPortfolioSource } from '../earn/source.ts';
import { RECEIPT_MAX_BYTES, roundReceiptNumber } from '../ledger/receipts.ts';
import type { ReceiptV2 } from '../ledger/receipts-v2.ts';
import { canonicalJson, hashObject, sha256Hex } from '../lib/hash.ts';
import { livePreDecision, type LivePreInputs } from '../live/hooks.ts';
import { policyConfig, type PolicyConfig } from '../policy/config.ts';
import { formatPolicy, type PreDecisionResult } from '../policy/gate.ts';
import type { DB } from '../store/db.ts';
import { errMsg, parse, sameNum, short, viaJson, type Checks, type CycleRow, type VerifyDeps } from './common.ts';

/** decision_json of an agent-mode row (the fields verify reads). */
interface AgentDecisionJson {
  mode: 'agent';
  decider: 'engine' | 'agent';
  kind: 'cycle' | 'session' | 'rule-fire';
  cycleKind: 'scheduled' | 'early' | 'rule-fire';
  triggered?: boolean;
  trigger?: string[];
  sessionId?: string;
  error?: string;
  outcome?: { end: string; decision: AgentDecision; model: string; promptVersion: string; transcriptHash: string; toolRoot: string; validation: ReturnType<typeof summarizeValidation> };
  execution?: { executed: boolean; requiresCosign: boolean; costUsd: number | null; notionalUsd: number | null; blockedBy: string | null; status: string | null };
  memory?: { head: { seq: number; hash: string }; write: string | null; episodeId: string | null; maintenanceEvents?: number; renewed?: boolean };
  // rule fires
  rule?: { id: string; version: number; rule: StandingRule };
  facts?: RuleFacts;
  action?: 'recentre' | 'exit';
  reason?: string | null;
  spec?: TargetSpec;
  keep?: PoolKey[];
  requiresCosign?: boolean;
  executed?: boolean;
  episodeId?: string | null;
  agentState?: AgentRuntimeState;
  receipt?: ReceiptV2;
}

interface RunAgentParams {
  policy: PolicyConfig | null;
  autonomyCapUsd: number | null;
  mode: string | null;
  /** Owner-signing mode of the run (params_json.agent.ownerSigning; absent = manual). */
  ownerSigning: OwnerSigningMode;
}

export interface AgentCheckResult {
  kind: AgentDecisionJson['kind'] | null;
  replayed: boolean;
}

const COMPACT_KEYS = ['ref', 'potHash', 'marketHash', 'historyHash', 'snapshotHash'] as const;

function runParams(db: DB, runId: string): RunAgentParams {
  const run = db.prepare('SELECT mode, params_json FROM runs WHERE id = ?').get(runId) as { mode: string; params_json: string } | undefined;
  if (!run) return { policy: null, autonomyCapUsd: null, mode: null, ownerSigning: 'manual' };
  try {
    const p = JSON.parse(run.params_json) as { policy?: unknown; agent?: { autonomyCapUsd?: number; ownerSigning?: string } };
    const policy = policyConfig((p.policy ?? {}) as Parameters<typeof policyConfig>[0]);
    return { policy, autonomyCapUsd: p.agent?.autonomyCapUsd ?? policy.perActionMaxUsd, mode: run.mode, ownerSigning: p.agent?.ownerSigning === 'auto' ? 'auto' : 'manual' };
  } catch {
    return { policy: null, autonomyCapUsd: null, mode: run.mode, ownerSigning: 'manual' };
  }
}

/** The run's data floor: the history floor stored with its compact snapshots (or deps.earnSourceOptions.minDataTs). */
function runFloor(deps: VerifyDeps, runId: string): number | undefined {
  const r = deps.db
    .prepare(`SELECT json_extract(snapshot_json, '$.history.floorTs') AS f FROM cycles WHERE run_id = ? AND json_valid(snapshot_json) AND json_extract(snapshot_json, '$.history.floorTs') IS NOT NULL LIMIT 1`)
    .get(runId) as { f: number | null } | undefined;
  if (r?.f !== undefined && r.f !== null) return r.f;
  return deps.earnSourceOptions?.minDataTs;
}

/**
 * The replay source of a compact agent snapshot: the run's data floor and the replay harness's series (default
 * AGENT_SOURCE_SERIES — 30 days of 5-minute and hourly rows, as src/replay/run-agent.ts; deps.earnSourceOptions
 * overrides, e.g. the tests' shorter series).
 */
function historicalSource(deps: VerifyDeps, t: number, floor: number | undefined): HistoricalPortfolioSource {
  return new HistoricalPortfolioSource(deps.historyDb ?? deps.db, { ...(deps.earnSourceOptions ?? AGENT_SOURCE_SERIES), now: t, ...(floor !== undefined ? { minDataTs: floor } : {}) });
}

/** The earn-1.1.0 engine verify uses (deps.agentEngine — tests pass the run's simulator — else the real one). */
function engineOf(deps: VerifyDeps): EarnPolicyEngine {
  return deps.agentEngine ?? createEarnPolicyEngine();
}

const isFullMarket = (m: unknown): m is PortfolioMarket => !!m && typeof m === 'object' && !!(m as { base?: unknown }).base && typeof (m as { R?: unknown }).R === 'number';

// ───────────────────────────────── snapshot ─────────────────────────────────

interface SnapResult {
  snap: SessionSnapshot | null;
  inputs: PolicyInputs | null;
  /** Rule fires: the verified fire snapshot (market included). */
  fire: (Record<string, unknown> & { market: PortfolioMarket; pot: PortfolioState }) | null;
  /** Data-failure record. */
  failure: Record<string, unknown> | null;
  ok: boolean;
}

function snapshotChecks(deps: VerifyDeps, c: CycleRow, r: ReceiptV2, d: AgentDecisionJson, checks: Checks): SnapResult {
  const out: SnapResult = { snap: null, inputs: null, fire: null, failure: null, ok: false };
  const raw = parse<Record<string, unknown>>(c.snapshot_json);
  if (!raw) {
    checks.add('snapshot', 'FAIL', 'snapshot_json is not JSON');
    return out;
  }
  const hashOk = (h: string) => h === c.snapshot_hash && h === r.snapshotHash;
  // data failure
  if (raw.kind === 'data-failure') {
    const h = hashObject(raw);
    out.ok = checks.ok('snapshot hash', hashOk(h), `data-failure record hashes to ${short(h, 16)} = stored = receipt (no market, engine not run)`, `data-failure record hashes to ${short(h, 16)} ≠ stored/receipt`);
    out.failure = raw;
    return out;
  }
  // rule fire
  if (raw.kind === 'rule-fire') {
    let fire: Record<string, unknown> | null = null;
    let how = '';
    if (isFullMarket(raw.market)) {
      fire = raw;
      how = 'full fire snapshot';
    } else if (raw.ref === 'historical' && typeof raw.marketHash === 'string') {
      try {
        const t = Number(raw.t);
        const market = historicalSource(deps, t, runFloor(deps, c.run_id)).portfolioMarketSync(t);
        const mh = hashObject(market);
        if (mh !== raw.marketHash) {
          checks.add('snapshot hash', 'FAIL', `rebuilt fire market hash ${short(mh, 12)} ≠ stored marketHash ${short(String(raw.marketHash), 12)} (history cache, source options or data-source code changed)`);
          return out;
        }
        const { ref: _r, marketHash: _m, market: _b, ...rest } = raw;
        fire = { ...rest, market };
        how = `replay reference: fire market rebuilt from the history cache (marketHash ${short(mh, 12)})`;
      } catch (e) {
        checks.add('snapshot hash', 'FAIL', `cannot rebuild the rule-fire market at ${String(raw.t)}: ${errMsg(e)}`);
        return out;
      }
    } else {
      checks.add('snapshot hash', 'FAIL', `compact "${String(raw.ref)}" fire snapshot: the market was not stored and cannot be rebuilt (live runs store full snapshots)`);
      return out;
    }
    const h = hashObject(fire);
    out.ok = checks.ok('snapshot hash', hashOk(h), `${how}: hash ${short(h, 16)} = cycles.snapshot_hash = receipt.snapshotHash`, `fire snapshot hashes to ${short(h, 16)}; stored ${short(c.snapshot_hash, 16)}, receipt ${short(r.snapshotHash, 16)}`);
    if (out.ok) out.fire = fire as SnapResult['fire'];
    return out;
  }
  // session / cycle snapshot: full or compact
  let snap: SessionSnapshot | null = null;
  let inputs: PolicyInputs | null = null;
  if (isFullMarket(raw.market) && raw.history && typeof raw.history === 'object' && Array.isArray((raw.history as { sRet?: unknown }).sRet)) {
    snap = raw as unknown as SessionSnapshot;
    inputs = { t: snap.t, market: snap.market, history: snap.history, incentives: snap.incentives };
    const h = fullSnapshotHash(snap);
    out.ok = checks.ok('snapshot hash', hashOk(h), `full session snapshot (${snap.mode}): sha256(canonical) = ${short(h, 16)} = cycles.snapshot_hash = receipt.snapshotHash`, `full snapshot hashes to ${short(h, 16)}; stored ${short(c.snapshot_hash, 16)}, receipt ${short(r.snapshotHash, 16)}`);
  } else if (raw.ref === 'historical' && typeof raw.marketHash === 'string') {
    const compact = raw as unknown as CompactSessionSnapshot;
    try {
      const floor = compact.history.floorTs ?? undefined;
      const src = historicalSource(deps, compact.t, floor);
      inputs = loadPolicyInputs(src, compact.t, floor !== undefined ? { floorTs: floor } : {});
      const mh = hashObject(inputs.market);
      const hh = hashObject(inputs.history);
      const ih = canonicalJson(viaJson(inputs.incentives)) === canonicalJson(viaJson(compact.incentives));
      const rest = { ...compact } as Record<string, unknown>;
      for (const k of COMPACT_KEYS) delete rest[k];
      snap = { ...(rest as unknown as Omit<SessionSnapshot, 'market' | 'history'>), market: inputs.market, history: inputs.history } as SessionSnapshot;
      const h = fullSnapshotHash(snap);
      out.ok = mh === compact.marketHash && hh === compact.historyHash && ih && hashOk(h) && compact.snapshotHash === h;
      checks.ok(
        'snapshot hash',
        out.ok,
        `replay reference: market + ${inputs.history.sRet.length}-row history rebuilt from the history cache on the run's data floor ${floor ?? '∅'} (marketHash ${short(mh, 12)}, historyHash ${short(hh, 12)}, incentives equal), full snapshot hash ${short(h, 16)} = stored = receipt`,
        mh !== compact.marketHash
          ? `rebuilt market hash ${short(mh, 12)} ≠ stored ${short(compact.marketHash, 12)} — history cache, source options or data-source code changed`
          : hh !== compact.historyHash
            ? `rebuilt history hash ${short(hh, 12)} ≠ stored ${short(compact.historyHash, 12)}`
            : !ih
              ? 'rebuilt incentive context differs from the stored one'
              : `rebuilt snapshot hash ${short(h, 16)} ≠ stored ${short(c.snapshot_hash, 16)} / receipt ${short(r.snapshotHash, 16)}`,
      );
    } catch (e) {
      checks.add('snapshot hash', 'FAIL', `cannot rebuild the replay snapshot at ${compact.t}: ${errMsg(e)}`);
      return out;
    }
  } else {
    checks.add('snapshot hash', 'FAIL', `compact "${String(raw.ref)}" snapshot: the market series were not stored and cannot be rebuilt (live runs store full snapshots)`);
    return out;
  }
  if (snap && out.ok) {
    const sid = d.kind === 'session' ? d.sessionId : `${c.run_id}:C${c.seq}`;
    checks.ok('snapshot identity', snap.engineVersion === AGENT_ENGINE_VERSION && snap.runId === c.run_id && snap.t === c.ts && snap.sessionId === sid, `${AGENT_ENGINE_VERSION}, run ${snap.runId}, t ${snap.t}, ${snap.sessionId}`, `snapshot ${snap.engineVersion} / ${snap.runId} / ${snap.t} / ${snap.sessionId} ≠ cycle (${AGENT_ENGINE_VERSION} / ${c.run_id} / ${c.ts} / ${sid})`);
    out.snap = snap;
    out.inputs = inputs;
  }
  return out;
}

// ───────────────────────────────── engine policy ─────────────────────────────────

function engineChecks(deps: VerifyDeps, c: CycleRow, d: AgentDecisionJson, s: SnapResult, checks: Checks, rp: RunAgentParams): EnginePolicyChoice | null {
  if (!s.snap || !s.inputs) {
    checks.add('engine policy', 'FAIL', 'not re-run: the snapshot did not verify');
    return null;
  }
  const snap = s.snap;
  const engine = engineOf(deps);
  const t0 = performance.now();
  const choice = viaJson(engine.enginePolicy(enginePolicySnapshot(s.inputs, snap.pot, snap.mandate, snap.risk, snap.activeRules)));
  const ms = performance.now() - t0;
  const stored = parse<EnginePolicyChoice>(c.evaluation_json);
  const same = !!stored && canonicalJson(choice) === canonicalJson(viaJson(stored));
  const inSnap = canonicalJson(choice) === canonicalJson(viaJson(snap.engine));
  checks.ok(
    'engine policy',
    same && inSnap,
    `chooseEnginePolicy re-run (${ms.toFixed(0)} ms, ${choice.menu.length} variants, ${snap.risk.appetite} budget): ${choice.id} (${choice.decision}), mean ${choice.meanPctNav.toFixed(4)}% NAV = stored choice = snapshot.engine`,
    !same ? `re-run chose ${choice.id} (mean ${choice.meanPctNav}) vs stored ${stored?.id ?? '?'} (mean ${stored?.meanPctNav ?? '?'})${(d.memory?.maintenanceEvents ?? 0) > 0 ? ' (memory maintenance changed the rules at the session start)' : ''}` : 'the re-run equals evaluation_json but not snapshot.engine',
  );
  if (d.kind !== 'session' || d.decider !== 'engine') return choice;

  // decider 'engine': the session decision re-derived from the choice
  const o = d.outcome;
  if (!o) {
    checks.add('engine decision', 'FAIL', 'the session row has no outcome');
    return choice;
  }
  const held = choice.decision === 'PROPOSE' && choice.target ? heldInShape(choice.target, choice.rule, snap.pot, snap.market, snap.activeRules) : false;
  const propose = choice.decision === 'PROPOSE' && !!choice.target && !held;
  const decOk = propose ? o.decision.decision === 'PROPOSE' && canonicalJson(o.decision.target) === canonicalJson(choice.target) && canonicalJson(o.decision.rule) === canonicalJson(choice.rule) : o.decision.decision === 'HOLD';
  if (!propose) {
    checks.ok('engine decision', decOk, `HOLD${held ? ` (the engine choice ${choice.id} is already held${choice.rule ? '; its rule renewed' : ''})` : ''}`, `the engine choice gives HOLD but the session decided ${o.decision.decision}`);
    return choice;
  }
  const seed = sha256Hex(`${AGENT_ENGINE_VERSION}|engine-forecast|${c.snapshot_hash}`);
  const ev = engine.evaluateTarget(snap, choice.target as TargetSpec, choice.rule, seed);
  const issues: string[] = [];
  if (!decOk) issues.push(`the session decided ${o.decision.decision} ${canonicalJson(o.decision.target)} instead of the engine choice ${choice.id}`);
  const v = o.validation;
  if (!ev.build.ok) {
    if (v?.accepted !== false || !v.codes.includes(ev.build.code)) issues.push(`the target is not buildable (${ev.build.code}) but the stored validation says ${v?.accepted ? 'accepted' : (v?.codes ?? []).join(',')}`);
  } else {
    const gate = policyGateDryRun(snap.pot, ev.build.state, ev.build.costUsd, snap.market, { turnoverTodayUsd: 0, ...(rp.policy ? { policy: rp.policy } : {}) });
    const requiresCosign = gate.requiresCosign || (rp.autonomyCapUsd !== null && gate.notionalUsd > rp.autonomyCapUsd);
    if (!sameNum(v?.costUsd, ev.build.costUsd)) issues.push(`cost ${String(v?.costUsd)} vs recomputed ${ev.build.costUsd}`);
    const simRows = ev.sim ? viaJson(summarizeValidation({ accepted: true, codes: [], forModel: {}, sim: ev.sim })?.simRows ?? null) : null;
    if (canonicalJson(simRows) !== canonicalJson(viaJson(v?.simRows ?? null))) issues.push('the forecast rows (target vs HOLD, same seed) differ from the stored ones');
    const ex = d.execution;
    if (ex && ex.notionalUsd !== null && !sameNum(ex.notionalUsd, gate.notionalUsd)) issues.push(`notional ${ex.notionalUsd} vs recomputed ${gate.notionalUsd}`);
    if (v && v.requiresCosign !== requiresCosign) issues.push(`requiresCosign ${String(v.requiresCosign)} vs recomputed ${String(requiresCosign)}`);
  }
  checks.ok('engine decision', issues.length === 0, `PROPOSE ${choice.id} = the engine choice (not held); evaluation re-run with seed sha256(${AGENT_ENGINE_VERSION}|engine-forecast|snapshotHash): cost, forecast rows, notional and the co-sign flag identical`, issues.join('; ').slice(0, 500));
  return choice;
}

// ───────────────────────────────── agent session replay ─────────────────────────────────

interface StepRow {
  idx: number;
  kind: string;
  tool: string | null;
  tool_use_id: string | null;
  args_json: string | null;
  content_json: string;
  content_hash: string;
  deterministic: number;
}

interface SessionRow {
  id: string;
  run_id: string;
  n: number;
  cycle_id: string;
  ts: number;
  model: string;
  prompt_version: string;
  memory_mode: string;
  mem_head_seq: number;
  mem_head_hash: string;
  digest_hash: string;
  briefing_hash: string;
  transcript_hash: string;
  mem_write_hash: string | null;
  steps: number;
  mem_calls: number;
  status: string;
}

/**
 * Anthropic resends assistant content verbatim, so the next request's bytes depend on the key order of the response
 * content (thinking: type, thinking, signature; tool inputs in the model's order). The stored `raw` is canonical JSON
 * (sorted keys); the exact response body (`rawBody`) keeps the original order, so the replay resends that.
 */
function anthropicRawInOrder(provider: string, raw: unknown, rawBody: string | null): unknown {
  if (provider !== 'anthropic' || !rawBody) return raw;
  try {
    const j = JSON.parse(rawBody) as { content?: unknown };
    return Array.isArray(j.content) ? j.content : raw;
  } catch {
    return raw;
  }
}

/** The serializer of the recorded provider (request bytes must match): scripted = canonicalLoopRequest; Anthropic /
 *  OpenAI-compatible = their own wire body built offline from the recorded model settings (no key, no network). */
function replaySerializer(header: Extract<TranscriptRecord, { type: 'header' }>): { serialize?: (req: Parameters<ToolLoopProvider['send']>[0]) => string; note: string } {
  const st = header.settings as Record<string, unknown>;
  if (header.provider === 'anthropic') {
    const thinking = typeof st.thinking === 'string' && st.thinking !== 'default' ? (st.thinking as LoopThinking) : undefined;
    const effort = typeof st.effort === 'string' && st.effort !== 'default' ? (st.effort as LoopEffort) : undefined;
    const p = new AnthropicLoopProvider({ apiKey: 'verify-offline', model: header.model, ...(thinking ? { thinking } : {}), ...(effort ? { effort } : {}), ...(st.autoCacheTtl === '1h' || st.autoCacheTtl === '5m' ? { autoCacheTtl: st.autoCacheTtl } : {}), ...(st.strict === false ? { strictTools: false } : {}) } as ConstructorParameters<typeof AnthropicLoopProvider>[0]);
    return { serialize: (req) => JSON.stringify(p.buildBody(req)), note: 'Anthropic wire body rebuilt offline' };
  }
  if (header.provider === 'openai-compatible') {
    const p = new OpenAiLoopProvider({
      baseURL: 'http://verify.invalid',
      model: header.model,
      ...(st.reasoning_effort !== 'not sent' && typeof st.reasoning_effort === 'string' ? { reasoningEffort: st.reasoning_effort as never } : {}),
      ...(st.parallel_tool_calls === 'not sent' ? { parallelToolCallsParam: false } : {}),
      ...(typeof st.tokenParam === 'string' ? { tokenParam: st.tokenParam as never } : {}),
      ...(typeof st.strict === 'boolean' ? { strictTools: st.strict } : {}),
      ...(st.extraBody && typeof st.extraBody === 'object' ? { extraBody: st.extraBody as Record<string, unknown> } : {}),
    } as ConstructorParameters<typeof OpenAiLoopProvider>[0]);
    return { serialize: (req) => JSON.stringify(p.buildBody(req)), note: 'OpenAI-compatible wire body rebuilt offline' };
  }
  return { note: 'canonical scripted request serialization' };
}

/** The session's own memory events: after the system retirements of exited legs, before its episode. */
function sessionMemoryWrite(events: readonly MemEvent[], headSeq: number, episodeRef: string | null): { hash: string | null; n: number; error?: string } {
  const ep = episodeRef ? events.find((e) => e.kind === 'EPISODE' && e.ref === episodeRef) : undefined;
  if (episodeRef && !ep) return { hash: null, n: 0, error: `episode ${episodeRef} not in the memory chain` };
  const end = ep ? ep.seq : Number.POSITIVE_INFINITY;
  let span = events.filter((e) => e.seq > headSeq && e.seq < end);
  let k = 0;
  while (k < span.length && span[k]!.kind === 'RULE_STATE' && span[k]!.actor === 'system' && (span[k]!.payload as { reason?: unknown }).reason === 'LEG_EXITED') k += 1;
  span = span.slice(k);
  return { hash: span.length ? sha256Hex(jcs(span.map((e) => e.hash))) : null, n: span.length };
}

async function sessionChecks(deps: VerifyDeps, c: CycleRow, r: ReceiptV2, d: AgentDecisionJson, s: SnapResult, checks: Checks, rp: RunAgentParams): Promise<boolean> {
  const db = deps.db;
  const sid = d.sessionId ?? '';
  const row = db.prepare('SELECT * FROM llm_sessions WHERE id = ?').get(sid) as SessionRow | undefined;
  if (!row) {
    checks.add('session row', 'FAIL', `llm_sessions has no row ${sid}`);
    return false;
  }
  const o = d.outcome;
  const rowIssues: string[] = [];
  if (row.cycle_id !== c.id) rowIssues.push(`cycle_id ${row.cycle_id}`);
  if (row.transcript_hash !== r.transcriptHash) rowIssues.push('transcript hash ≠ receipt');
  if (row.prompt_version !== r.promptVersion) rowIssues.push('prompt version ≠ receipt');
  if (row.model !== r.model) rowIssues.push(`model ${row.model} ≠ receipt ${r.model}`);
  if ((row.mem_write_hash ?? null) !== (r.memWrite ?? null)) rowIssues.push('memory write ≠ receipt');
  if (o && (o.transcriptHash !== row.transcript_hash || o.promptVersion !== row.prompt_version || o.end !== row.status)) rowIssues.push('outcome ≠ llm_sessions');
  if (s.snap && row.mem_head_hash !== s.snap.memory.head) rowIssues.push('memory head ≠ snapshot');
  if (s.snap && row.digest_hash !== sha256Hex(s.snap.memory.digestJson)) rowIssues.push('digest hash ≠ sha256(snapshot digest)');
  checks.ok('session row', rowIssues.length === 0, `${sid}: ${row.status}, ${row.steps} transcript records, ${row.mem_calls} memory call(s); transcript / prompt / model / memory write = receipt; memory head + digest = snapshot`, rowIssues.join('; '));

  // transcript records
  const steps = db.prepare('SELECT * FROM session_steps WHERE session_id = ? ORDER BY idx').all(sid) as StepRow[];
  const records: TranscriptRecord[] = [];
  const stepIssues: string[] = [];
  steps.forEach((st, i) => {
    if (st.idx !== i) stepIssues.push(`idx ${st.idx} at position ${i}`);
    if (sha256Hex(st.content_json) !== st.content_hash) stepIssues.push(`record ${st.idx}: content_hash mismatch`);
    const rec = parse<TranscriptRecord>(st.content_json);
    if (!rec) stepIssues.push(`record ${st.idx}: not JSON`);
    else {
      if (jcs(rec) !== st.content_json) stepIssues.push(`record ${st.idx}: not canonical`);
      records.push(rec);
    }
  });
  if (steps.length !== row.steps) stepIssues.push(`${steps.length} rows vs llm_sessions.steps ${row.steps}`);
  const head = chainHead(sid, records);
  const tools = records.filter((x): x is Extract<TranscriptRecord, { type: 'tool' }> => x.type === 'tool');
  const outHashBad = tools.filter((x) => x.output !== '' && sha256Hex(x.output) !== x.outputHash).map((x) => x.id);
  const root = merkleRoot(tools.map((x) => x.outputHash));
  checks.ok('transcript chain', stepIssues.length === 0 && head === row.transcript_hash && head === r.transcriptHash, `${records.length} canonical records, h_i = sha256(h_{i−1} ‖ jcs(record_i)) → ${short(head, 16)} = llm_sessions = receipt`, stepIssues.length ? stepIssues.slice(0, 4).join('; ') : `recomputed head ${short(head, 16)} ≠ stored ${short(row.transcript_hash, 16)} / receipt ${short(r.transcriptHash, 16)}`);
  checks.ok('tool root', root === r.toolRoot && outHashBad.length === 0, `Merkle root over ${tools.length} tool output hash(es) = receipt.toolRoot; every outputHash = sha256(output)`, outHashBad.length ? `outputHash ≠ sha256(output) for ${outHashBad.join(', ')}` : `recomputed ${short(root, 16)} ≠ receipt ${short(r.toolRoot, 16)}`);

  const header = records[0];
  if (!header || header.type !== 'header') {
    checks.add('prompt version', 'FAIL', 'the transcript does not start with a header record');
    return false;
  }
  // prompt version of this code
  const engine = engineOf(deps);
  const toolDefs = createAgentTools(createToolImpls({ engine, memory: createMemoryReader(new MemoryStore(db, c.run_id).viewAt(c.ts, 0), { t: c.ts, sessionN: 1, fp: null }), turnoverTodayUsd: 0 })).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputJsonSchema,
    strict: true,
  }));
  const pv = promptVersion(toolDefs, SYSTEM_PROMPT);
  const pvOk = pv === header.promptVersion && pv === row.prompt_version && header.systemHash === systemHash(SYSTEM_PROMPT) && header.toolsHash === toolsHash(toolDefs) && header.nudgeHash === sha256Hex(NUDGE_TEXT);
  checks.ok('prompt version', pvOk, `sha256(system ‖ tools ‖ nudge) of this code = ${short(pv, 16)} = header = receipt (system, tools and nudge hashes equal)`, `this code's prompt version ${short(pv, 16)} vs header ${short(header.promptVersion, 16)} (system ${header.systemHash === systemHash(SYSTEM_PROMPT) ? 'ok' : 'differs'}, tools ${header.toolsHash === toolsHash(toolDefs) ? 'ok' : 'differ'}, nudge ${header.nudgeHash === sha256Hex(NUDGE_TEXT) ? 'ok' : 'differs'})`);
  if (!s.snap) {
    checks.add('loop replay', 'FAIL', 'not replayed: the snapshot did not verify');
    return false;
  }
  const snap = s.snap;

  // memory: reader at the session head (fingerprint from the session's episode), digest re-rendered
  const store = new MemoryStore(db, c.run_id);
  const events = store.events();
  const epRef = d.memory?.episodeId ?? null;
  const ep = epRef ? events.find((e) => e.kind === 'EPISODE' && e.ref === epRef) : undefined;
  const fp = (ep?.payload as { fp?: Record<string, string> } | undefined)?.fp ?? null;
  const view = store.viewAt(c.ts, row.mem_head_seq);
  const prev = db.prepare('SELECT decision_json FROM cycles WHERE run_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1').get(c.run_id, c.seq) as { decision_json: string } | undefined;
  const prevState = parse<{ agentState?: AgentRuntimeState }>(prev?.decision_json)?.agentState ?? null;
  const hoursSince = prevState?.lastSession ? (c.ts - prevState.lastSession.ts) / 3600 : null;
  const lastRejected = prevState?.lastRejected ?? [];
  const digest = row.memory_mode === 'off' ? null : renderDigest(view, { t: c.ts, sessionN: row.n, hoursSinceLastSession: hoursSince, ...(lastRejected.length ? { lastRejected } : {}) });
  if (digest !== null) checks.ok('memory digest', digest === snap.memory.digestJson && view.head.hash === row.mem_head_hash, `re-rendered from the memory view at the session head (seq ${row.mem_head_seq}, ${digest.length} chars) = the snapshot digest`, view.head.hash !== row.mem_head_hash ? `memory view head ${short(view.head.hash, 12)} ≠ session head ${short(row.mem_head_hash, 12)}` : 'the re-rendered digest differs from the snapshot digest');
  if (!fp && epRef) checks.add('memory fingerprint', 'FAIL', `the session episode ${epRef} carries no fingerprint`);

  // LOOP REPLAY (scripted provider over the recorded responses; the LLM is not called)
  const priv: TranscriptPrivate = { requests: [], responses: [], tools: [] };
  for (const st of steps) {
    const rec = records[st.idx];
    if (rec?.type !== 'response') continue;
    const a = parse<{ content: LoopBlock[]; raw: unknown; rawBody: string | null; latencyMs: number }>(st.args_json);
    if (a) priv.responses.push({ n: rec.n, content: a.content, raw: anthropicRawInOrder(header.provider, a.raw, a.rawBody), rawBody: a.rawBody, latencyMs: a.latencyMs });
  }
  const recorded = records.filter((x): x is Extract<TranscriptRecord, { type: 'request' }> => x.type === 'request').map((x) => x.bodyHash).filter((h) => h !== '');
  let script;
  try {
    script = replayScript(records, priv);
  } catch (e) {
    checks.add('loop replay', 'FAIL', `the recorded responses are incomplete: ${errMsg(e)}`);
    return false;
  }
  for (const stp of script) if ('content' in stp) stp.stopReason = stp.stopReason as LoopStopReason;
  const ser = replaySerializer(header);
  const provider = new ScriptedProvider(script, { name: header.provider as never, model: header.model, settings: header.settings, expectedRequestHashes: recorded, ...(ser.serialize ? { serialize: ser.serialize } : {}) });
  const turnover = (() => {
    const st = d.agentState;
    const day = new Date(c.ts * 1000).toISOString().slice(0, 10);
    const after = st && st.turnover.day === day ? st.turnover.usd : 0;
    return Math.max(0, after - (d.execution?.executed && d.execution.notionalUsd !== null ? d.execution.notionalUsd : 0));
  })();
  const reader = createMemoryReader(view, { t: c.ts, sessionN: row.n, fp });
  const impls = createToolImpls({ engine, memory: reader, turnoverTodayUsd: turnover, ...(rp.autonomyCapUsd !== null ? { autonomyCapUsd: rp.autonomyCapUsd } : {}), ...(rp.policy ? { policy: rp.policy } : {}) });
  const { maxMemoryCalls, ...limits } = header.limits as Record<string, number>;
  const t0 = performance.now();
  let replay;
  try {
    replay = await runSession({
      snap,
      provider,
      impls,
      budget: null,
      limits,
      ...(maxMemoryCalls !== undefined ? { maxMemoryCalls } : {}),
      ...(header.settings.staticCacheTtl === '5m' || header.settings.staticCacheTtl === '1h' ? { staticCacheTtl: header.settings.staticCacheTtl } : {}),
      invoker: header.toolRunner === 'direct' ? 'direct' : 'agent-kit',
      codeVersion: header.codeVersion,
    });
  } catch (e) {
    checks.add('loop replay', 'FAIL', `the replay threw: ${errMsg(e)}`);
    return false;
  }
  const ms = performance.now() - t0;
  const rep = replay.transcript.records;
  // request bytes
  const reqOk = provider.requestHashes.length === recorded.length && provider.requestHashes.every((h, i) => h === recorded[i]);
  checks.ok('request bytes', reqOk, `${recorded.length} request(s) rebuilt byte for byte (${ser.note}); every body hash = the recorded bodyHash`, `request ${provider.requestHashes.findIndex((h, i) => h !== recorded[i]) + 1 || provider.requestHashes.length + 1} differs from the recorded run (${provider.requestHashes.length} replayed vs ${recorded.length} recorded)`);
  // tool outputs
  const repTools = rep.filter((x): x is Extract<TranscriptRecord, { type: 'tool' }> => x.type === 'tool');
  const toolDiff = tools.findIndex((x, i) => repTools[i]?.output !== x.output || repTools[i]?.outputHash !== x.outputHash);
  checks.ok('tool outputs', toolDiff < 0 && repTools.length === tools.length, `${tools.length} tool output(s) recomputed byte for byte (${tools.map((x) => x.name).join(', ') || 'none'}; pure functions of snapshot, input and seed)`, toolDiff >= 0 ? `tool call ${tools[toolDiff]?.id} (${tools[toolDiff]?.name}) recomputes to a different output` : `${repTools.length} tool calls replayed vs ${tools.length} recorded`);
  // validation
  const vals = records.filter((x) => x.type === 'validation');
  const repVals = rep.filter((x) => x.type === 'validation');
  const valOk = vals.length === repVals.length && vals.every((x, i) => jcs(x) === jcs(repVals[i]));
  checks.ok('validation re-run', valOk, `${vals.length} submit_decision validation(s) re-run (validateProposal: schema, rule, buildTarget, mandate, simulation vs HOLD, risk budget, policy dry run, evaluation and citation checks) = recorded: ${vals.map((x) => (x as { result: string }).result).join(', ') || 'none'}`, `validation records differ (${repVals.length} replayed vs ${vals.length} recorded)`);
  // whole transcript
  const firstDiff = records.findIndex((x, i) => !rep[i] || jcs(x) !== jcs(rep[i]));
  const replayOk = firstDiff < 0 && rep.length === records.length && replay.transcript.head === row.transcript_hash;
  checks.ok('loop replay', replayOk, `the session loop replayed with the scripted provider (${ms.toFixed(0)} ms): ${rep.length} records identical, transcript head ${short(replay.transcript.head, 16)} = stored; end ${replay.outcome.end}`, firstDiff >= 0 ? `record ${firstDiff} (${records[firstDiff]?.type}) differs: replayed ${jcs(rep[firstDiff] ?? null).slice(0, 160)}` : `replayed ${rep.length} records vs ${records.length}; head ${short(replay.transcript.head, 16)}`);
  const decOk = !!o && replay.outcome.end === o.end && canonicalJson(viaJson(replay.outcome.decision)) === canonicalJson(viaJson(o.decision));
  checks.ok('session decision', decOk, `${replay.outcome.end}: ${o?.decision.decision}${o?.decision.target ? ` ${canonicalJson(o.decision.target)}` : ''}${o?.decision.rule ? ' + rule' : ''} (replayed = stored)`, `replayed ${replay.outcome.end} ${canonicalJson(replay.outcome.decision).slice(0, 120)} vs stored ${o?.end} ${canonicalJson(o?.decision ?? null).slice(0, 120)}`);

  // memory write
  const mw = sessionMemoryWrite(events, row.mem_head_seq, epRef);
  if (mw.error) checks.add('memory write', 'FAIL', mw.error);
  else checks.ok('memory write', mw.hash === (row.mem_write_hash ?? null) && mw.hash === (r.memWrite ?? null), mw.hash ? `sha256 of the session's ${mw.n} memory event hash(es) in the chain = llm_sessions.mem_write_hash = receipt.memWrite` : 'the session wrote no memory events (memWrite null)', `chain events give ${short(mw.hash, 16)} vs stored ${short(row.mem_write_hash, 16)} / receipt ${short(r.memWrite, 16)}`);
  return replayOk;
}

// ───────────────────────────────── rule fires ─────────────────────────────────

function fireChecks(deps: VerifyDeps, c: CycleRow, r: ReceiptV2, d: AgentDecisionJson, s: SnapResult, checks: Checks, rp: RunAgentParams): void {
  const fire = s.fire;
  if (!fire || !d.rule || !d.facts || !d.spec || !d.keep) {
    checks.add('rule fire', 'FAIL', !fire ? 'not re-derived: the fire snapshot did not verify' : 'the fire row lacks its rule / facts / spec');
    return;
  }
  const engine = engineOf(deps);
  const rule = d.rule.rule;
  const issues: string[] = [];
  if (canonicalJson(fire.rule) !== canonicalJson(rule) || canonicalJson(fire.facts) !== canonicalJson(d.facts)) issues.push('the snapshot rule / facts differ from the decision record');
  const action: RuleAction = engine.ruleStep(rule, d.facts);
  const storedAction = parse<{ action?: RuleAction }>(c.evaluation_json)?.action;
  if (action.kind !== d.action || canonicalJson(action) !== canonicalJson(storedAction ?? null)) issues.push(`ruleStep gives ${canonicalJson(action)} but the fire recorded ${d.action} ${canonicalJson(storedAction ?? null)}`);
  const fs = action.kind === 'none' ? null : ruleFireSpec(fire.pot, fire.market, rule, action);
  if (!fs) issues.push('no fire spec for the recomputed action');
  else if (canonicalJson(fs.spec) !== canonicalJson(d.spec) || canonicalJson(fs.keep) !== canonicalJson(d.keep)) issues.push('ruleFireSpec gives another spec / kept legs');
  const S = fire.market.base.S;
  const b = engine.buildTarget(fire.pot, d.spec, fire.market, { hbarUsd: S, keep: d.keep });
  const ev = parse<{ costUsd?: number; items?: unknown; kept?: unknown; notionalUsd?: number }>(c.evaluation_json) ?? {};
  let notional: number | null = null;
  if (!b.ok) issues.push(`buildTarget fails (${b.code})`);
  else {
    if (!sameNum(b.costUsd, ev.costUsd) || canonicalJson(viaJson(b.items)) !== canonicalJson(viaJson(ev.items ?? null)) || canonicalJson(viaJson(b.kept)) !== canonicalJson(viaJson(ev.kept ?? null))) issues.push(`buildTarget cost ${b.costUsd} / items / kept differ from the stored evaluation (${String(ev.costUsd)})`);
    const gate = policyGateDryRun(fire.pot, b.state, b.costUsd, fire.market, { turnoverTodayUsd: 0, ...(rp.policy ? { policy: rp.policy } : {}) });
    notional = gate.notionalUsd;
    if (!sameNum(gate.notionalUsd, ev.notionalUsd)) issues.push(`notional ${gate.notionalUsd} vs stored ${String(ev.notionalUsd)}`);
    const cos = gate.requiresCosign || (rp.autonomyCapUsd !== null && gate.notionalUsd > rp.autonomyCapUsd);
    if (cos !== d.requiresCosign) issues.push(`requiresCosign ${String(d.requiresCosign)} vs recomputed ${String(cos)}`);
  }
  checks.ok('rule fire', issues.length === 0, `${d.rule.id} v${d.rule.version}: ruleStep(rule, stored facts) = ${action.kind}${action.kind === 'exit' ? ` (${action.reason})` : ''}; ruleFireSpec + buildTarget reproduce the spec, kept legs, cost $${b.ok ? b.costUsd.toFixed(4) : '?'} and notional $${notional?.toFixed(2) ?? '?'}${d.requiresCosign ? ' (co-sign)' : ''}`, issues.join('; ').slice(0, 500));
  if (d.executed) {
    const events = new MemoryStore(deps.db, c.run_id).events();
    const fired = events.some((e) => e.kind === 'RULE_FIRE' && e.ts === c.ts && e.ref === d.rule?.id && (e.payload as { version?: unknown }).version === d.rule?.version);
    const ep = d.episodeId ? events.find((e) => e.kind === 'EPISODE' && e.ref === d.episodeId) : undefined;
    const epOk = !!ep && (ep.payload as { cycleId?: unknown }).cycleId === c.id;
    checks.ok('rule fire memory', fired && epOk, `RULE_FIRE event for ${d.rule.id} at ${c.ts} and RULE episode ${d.episodeId} (cycle ${c.id}) in the memory chain`, `${fired ? '' : 'no RULE_FIRE event; '}${epOk ? '' : `episode ${d.episodeId ?? '∅'} missing or for another cycle`}`);
  }
  void r;
}

// ───────────────────────────────── policy ─────────────────────────────────

function policyCheck(db: DB, c: CycleRow, r: ReceiptV2, d: AgentDecisionJson, market: PortfolioMarket | null, failure: Record<string, unknown> | null, checks: Checks, rp: RunAgentParams): void {
  const pj = parse<CyclePolicyJson & { pre: PreDecisionResult & { inputs?: LivePreInputs }; action?: { pass: boolean; reasons: string[] } }>(c.policy_json);
  if (!pj) return void checks.add('policy', 'FAIL', 'policy_json missing');
  if (!rp.policy) return void checks.add('policy', 'FAIL', 'the run policy config is unavailable');
  // the cooldown input as the loop saw it: an hourly cycle's gate ran before its own step's rule fires
  const lastActionTs =
    d.cycleKind === 'scheduled'
      ? (db.prepare(`SELECT MAX(ts) AS m FROM cycles WHERE run_id = ? AND ts < ? AND action = 'EXECUTE'`).get(c.run_id, c.ts) as { m: number | null }).m
      : (db.prepare(`SELECT MAX(ts) AS m FROM cycles WHERE run_id = ? AND seq < ? AND action = 'EXECUTE'`).get(c.run_id, c.seq) as { m: number | null }).m;
  let pre: PreDecisionResult | null = null;
  let how = '';
  if (pj.inputs === 'hook') {
    if (pj.pre.inputs) {
      pre = livePreDecision(pj.pre.inputs, rp.policy);
      how = 'live gate recomputed from the stored inputs';
    } else if (!pj.pre.pass && pj.pre.reasons.some((x) => x.startsWith('INVALID_INPUT: pre-decision inputs unavailable'))) {
      pre = pj.pre;
      how = 'the gate inputs were unavailable: fail-closed record';
    }
  } else if (pj.inputs === 'synthetic-replay' && market) {
    pre = replayPreDecision(c.ts, market.base, lastActionTs, rp.policy);
    how = 'replay gate recomputed (synthetic live inputs; cooldown from the run)';
  } else if (pj.inputs === 'data-failure') {
    pre = dataFailurePreDecision(c.ts, String(failure?.error ?? d.error ?? 'unknown'), lastActionTs, rp.policy);
    how = 'data-failure gate recomputed';
  }
  if (!pre) return void checks.add('policy', 'FAIL', `cannot recompute the gate (inputs: ${String(pj.inputs)})`);
  const a = viaJson({ pass: pre.pass, reasons: pre.reasons, flags: pre.flags, metrics: pre.metrics });
  const b = viaJson({ pass: pj.pre.pass, reasons: pj.pre.reasons, flags: pj.pre.flags, metrics: pj.pre.metrics });
  const preOk = canonicalJson(a) === canonicalJson(b);
  const executed = d.kind === 'session' ? d.execution?.executed === true : d.kind === 'rule-fire' ? d.executed === true : false;
  const cosign = d.kind === 'session' ? d.execution?.requiresCosign === true : d.kind === 'rule-fire' ? d.requiresCosign === true : false;
  const expected = executed && cosign ? cosignPolicy(rp.ownerSigning) : formatPolicy(pre, pj.action);
  const strOk = expected === pj.policy && expected === r.policy;
  checks.ok('policy', preOk && strOk, `${how}: ${expected}${pj.action && !pj.action.pass ? ` (executor: ${pj.action.reasons.join('; ').slice(0, 120)})` : ''}`, !preOk ? `recomputed gate ${canonicalJson({ pass: a.pass, reasons: a.reasons })} ≠ stored ${canonicalJson({ pass: b.pass, reasons: b.reasons })}`.slice(0, 400) : `expected "${expected}" vs stored "${pj.policy}" / receipt "${r.policy}"`);
}

// ───────────────────────────────── receipt ↔ row ─────────────────────────────────

function receiptRowChecks(c: CycleRow, r: ReceiptV2, d: AgentDecisionJson, checks: Checks): void {
  const issues: string[] = [];
  if (r.cycle !== c.seq) issues.push(`cycle ${r.cycle} ≠ ${c.seq}`);
  if (r.ts !== c.ts) issues.push(`ts ${r.ts} ≠ ${c.ts}`);
  if (r.snapshotHash !== c.snapshot_hash) issues.push('snapshotHash ≠ cycles.snapshot_hash');
  if (r.engineVersion !== AGENT_ENGINE_VERSION) issues.push(`engineVersion ${r.engineVersion}`);
  if (!sameNum(r.bookNavUsd, roundReceiptNumber(c.nav_usd))) issues.push(`bookNavUsd ${r.bookNavUsd} ≠ ${roundReceiptNumber(c.nav_usd)}`);
  let decision = 'HOLD';
  if (d.kind === 'session') {
    const dec = d.outcome?.decision;
    if (dec && dec.decision === 'PROPOSE' && dec.target) decision = receiptDecision({ kind: 'propose', target: dec.target, rule: dec.rule });
    if (r.session !== (d.sessionId ?? null)) issues.push(`session ${String(r.session)} ≠ ${String(d.sessionId)}`);
    if (d.decider === 'engine') {
      if (r.model !== `engine-${AGENT_ENGINE_VERSION}` || r.promptVersion !== null || r.transcriptHash !== null || r.toolRoot !== null) issues.push('an engine-decided session must carry the engine model and no LLM hashes');
    } else if (d.outcome && r.model !== d.outcome.model) issues.push(`model ${r.model} ≠ ${d.outcome.model}`);
  } else if (d.kind === 'rule-fire') {
    if (d.rule && d.action && d.spec) decision = receiptDecision({ kind: 'rule', ruleId: d.rule.id, action: d.action, target: d.spec, rule: d.rule.rule });
    if (r.session !== null || r.promptVersion !== null || r.transcriptHash !== null || r.toolRoot !== null || r.memWrite !== null) issues.push('a rule fire carries no session / LLM / memory-write fields');
    if (r.model !== `rule-${AGENT_ENGINE_VERSION}`) issues.push(`model ${r.model}`);
  } else if (r.session !== null || r.transcriptHash !== null || r.memWrite !== null) issues.push('an untriggered cycle carries no session fields');
  if (r.decision !== decision) issues.push(`decision ${r.decision.slice(0, 30)} ≠ re-derived ${decision.slice(0, 30)}`);
  const bytes = Buffer.byteLength(canonicalJson(r), 'utf8');
  if (bytes > RECEIPT_MAX_BYTES) issues.push(`${bytes} bytes`);
  checks.ok('receipt ↔ cycle', issues.length === 0, `cycle ${c.seq}, ts ${c.ts}, ${AGENT_ENGINE_VERSION}, decision ${r.decision.slice(0, 24)}${r.decision.length > 24 ? '…' : ''} (re-derived from the row), model ${r.model}, NAV $${r.bookNavUsd}, ${bytes} bytes`, issues.join('; '));
}

function memoryChainCheck(db: DB, c: CycleRow, r: ReceiptV2, checks: Checks): void {
  const store = new MemoryStore(db, c.run_id);
  const v = store.verifyChain();
  if (!v.ok) return void checks.add('memory chain', 'FAIL', `memory_events chain broken at seq ${v.seq}: ${v.reason}`);
  const known = r.memHead === GENESIS_HASH || !!db.prepare('SELECT 1 FROM memory_events WHERE run_id = ? AND hash = ?').get(c.run_id, r.memHead);
  checks.ok('memory chain', known, `${v.n} memory event(s) re-hashed (prev links, canonical payloads); receipt.memHead ${short(r.memHead, 12)} is a head of this chain`, `receipt.memHead ${short(r.memHead, 12)} is not in the run's memory chain`);
}

// ───────────────────────────────── entry ─────────────────────────────────

/** Every agent-mode check of one cycle (shared receipt / transaction checks are added by ./verify.ts). */
export async function agentCycleChecks(deps: VerifyDeps, c: CycleRow, r: ReceiptV2, checks: Checks): Promise<AgentCheckResult> {
  const d = parse<AgentDecisionJson>(c.decision_json);
  if (!d || d.mode !== 'agent') {
    checks.add('mode', 'FAIL', 'a v2 receipt but the cycle is not an agent-mode row (decision_json.mode ≠ agent)');
    return { kind: null, replayed: false };
  }
  const rp = runParams(deps.db, c.run_id);
  checks.add('mode', 'INFO', `AGENT MODE cycle (${AGENT_ENGINE_VERSION}, decider ${d.decider}, ${d.kind}${d.trigger?.length ? `, triggers ${d.trigger.join('+')}` : ''}); run ${c.run_id} (${rp.mode ?? '?'})`);
  receiptRowChecks(c, r, d, checks);
  memoryChainCheck(deps.db, c, r, checks);
  const s = snapshotChecks(deps, c, r, d, checks);
  let replayed = false;
  if (s.failure) checks.add('engine policy', 'SKIP', 'data-failure cycle: market inputs were unavailable, nothing was decided (HOLD)');
  else if (d.kind === 'rule-fire') fireChecks(deps, c, r, d, s, checks, rp);
  else {
    engineChecks(deps, c, d, s, checks, rp);
    if (d.kind === 'session' && d.decider === 'agent') {
      if (d.outcome?.end === 'HOLD_BUDGET' && d.outcome.transcriptHash === '') checks.add('loop replay', 'INFO', 'forced HOLD_BUDGET without an LLM call (per-day session cap): nothing to replay');
      else replayed = await sessionChecks(deps, c, r, d, s, checks, rp);
    }
  }
  const market = s.snap?.market ?? s.fire?.market ?? null;
  policyCheck(deps.db, c, r, d, market, s.failure, checks, rp);
  const g = deps.db.prepare('SELECT COUNT(*) AS n FROM grades WHERE cycle_id IN (?, ?)').get(`${c.id}:d1`, `${c.id}:d7`) as { n: number };
  if (d.kind !== 'cycle') checks.add('grades', 'INFO', `${g.n} realized grade(s) (day 1 / day 7) stored for this ${d.kind}`);
  checks.add('LLM call', 'INFO', d.decider === 'agent' && d.kind === 'session' ? 'not re-run: the session loop was replayed with a scripted provider returning the recorded responses (request bytes, tool outputs, validations and the transcript recomputed)' : 'no LLM involved (engine policy / standing rule)');
  return { kind: d.kind, replayed };
}
