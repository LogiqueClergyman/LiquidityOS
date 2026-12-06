/**
 * LiquidityOS live worker (PRD §3 Flow, mirror mode D2; §6 guardrails; §7 receipts).
 *
 * The book is a PAPER position on mainnet pool 9 (MAINNET SHADOW): every decision is made about the book
 * with live mainnet data. The rail mirrors each executed decision's SHAPE on testnet pool 91 (LIVE TESTNET).
 *
 * Usage:
 *   npm run worker                       resume the latest live run (or create one) and loop forever
 *   npm run worker -- --once             run exactly one full cycle now, print it, exit (demo)
 *   npm run worker -- --dry-run          everything except submitting transactions / HCS messages
 *   npm run worker -- --run <id>         resume a specific live run
 *   npm run worker -- --new              start a new live run (new $2,000 book) instead of resuming
 *   --keep                               dry-run: keep the dry-run run rows (default: deleted on exit)
 *   --tick <sec>                         loop tick (default checkSec = 300; aligned to the cycle grid)
 *   --earning  (or EARNING_MODE=1)       EARNING MODE (research/12): one paper pot across pools 9 / 160 / 2 / 156 under
 *                                        the owner mandate (LivePortfolioSource, earning engine earn-1.0.0, decideEarn with
 *                                        the LLM call policy); the rail mirrors the pot's shape across the four testnet twins.
 *                                        Params from config/frozen-earn-params.json (abort if missing), a SEPARATE live run
 *                                        (runs.params_json.earning.enabled). Without the flag: the base agent, unchanged.
 *   --default-params                     with --dry-run in earning or agent mode only: run on the code defaults (read-only demo)
 *   --agent                              AGENT MODE (research/17, engine earn-1.1.0): the pot of earning mode decided by an LLM
 *                                        agent session (decider 'agent'; provider from the env via src/agentic/llm/factory.ts —
 *                                        refuses to start with the stub / no key) validated by earn-1.1.0, or by the earn-1.1.0
 *                                        engine policy (--decider engine, no LLM). Params from config/frozen-agent-params.json
 *                                        (abort if missing unless --dry-run --default-params); a SEPARATE live run per decider
 *                                        (runs.params_json.earning.decider); memory starts empty (migration 7 at openDb).
 *   --decider engine|agent               agent mode with this decider (implies --agent; --agent alone = 'agent')
 *   --appetite conservative|balanced|aggressive   weekly risk budget (default: the frozen file's appetite, else balanced)
 *
 * Startup sequence (fails closed; nothing new is submitted before steps 1–6 pass):
 *   1. env (HOT_ID, AGENT_KEY; HCS_TOPIC_ID and TREASURY_ID unless --dry-run) — values are never printed
 *   2. frozen engine params (config/frozen-params.json; earning: config/frozen-earn-params.json) — abort if missing or
 *      for another engine version
 *   3. DB + single-instance lock (data/worker.pid; dry-run takes no lock and writes no action state)
 *   4. reconcile every pending / unknown action from the mirror node (dry-run: report only)
 *   5. assert the hot account has NO WHBAR allowance (0.0.15057 must never be approved) — abort if found
 *   6. refresh scheduled top-up rows from the mirror
 *   7. LLM provider (stub fallback is logged loudly), daily budget, live data source, create/resume the run
 *   8. loop: stepTo(now) every tick; the gate blocks new actions while paused (fetch_state 'paused'),
 *      cycles still record HOLD; SIGINT/SIGTERM stop after the current step.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { LlmBudget } from './agent/budget.ts';
import { createFallbackProvider, createProviderOrStub } from './agent/llm/factory.ts';
import type { LlmProvider } from './agent/llm/types.ts';
import { env, ownerEnv, requireEnv, ROOT } from './config/env.ts';
import { loadAutoOwnerKey, resolveOwnerSigning } from './config/owner-signing.ts';
import { applyLlmProfile } from './config/llm-profile.ts';
import { markAgentConfigApplied, readStoredAgentConfig } from './config/agent-config.ts';
import { AGENT_ENGINE_VERSION, type ToolLoopProvider } from './agentic/contract.ts';
import { createLoopProvider } from './agentic/llm/factory.ts';
import { AGENT_SOURCE_SERIES } from './agentic/snapshot.ts';
import { AgentLoop, isEarningRun, type CycleSummary, type EarnExecuteRequest, type ExecuteRequest, type FullSnapshot, type LoopOptions } from './core/loop.ts';
import type { AgentEarningOptions } from './core/loop-agent.ts';
import type { EarnCompactSnapshot, EarnFullSnapshot } from './core/loop-earn.ts';
import { LiveDataSource } from './data/source.ts';
import { EARN_ENGINE_VERSION, type EarnEvaluation } from './earn/contract.ts';
import { LivePortfolioSource } from './earn/source.ts';
import type { Evaluation } from './engine/contract.ts';
import { DEFAULT_COSTS } from './engine/costs.ts';
import { ENGINE_VERSION } from './engine/evaluate.ts';
import { Executor } from './exec/tx.ts';
import { agentClient, hashscanTopic } from './hedera/client.ts';
import { hashObject } from './lib/hash.ts';
import { createLiveHooks, type LiveHooks } from './live/hooks.ts';
import { createEarnLiveHooks } from './live/hooks-earn.ts';
import { createAgentLiveHooks, LiveGradeSource, type AgentLiveHooks } from './live/hooks-agent.ts';
import { networkAgentLiveIO, networkEarnLiveIO, networkLiveIO } from './live/io.ts';
import { acquireLock } from './live/lock.ts';
import { findWhbarAllowances, reconcileActions } from './live/reconcile.ts';
import { describeCycle, railLines } from './live/report.ts';
import { loadFrozenParams } from './live/frozen.ts';
import { defaultEarnParams, loadFrozenEarnParams, type FrozenEarnParams } from './live/frozen-earn.ts';
import { defaultAgentParams, loadFrozenAgentParams, type FrozenAgentParams } from './live/frozen-agent.ts';
import { previewAgentRequest } from './live/report.ts';
import { agentProviderGuard, parseWorkerFlags, runModeFilter, type WorkerFlags } from './live/worker-flags.ts';
import { agentLivePolicy, DEFAULT_POLICY, policyLimits } from './policy/config.ts';
import { getState, openDb, type DB } from './store/db.ts';
import { refreshScheduleRows } from './treasury/schedule.ts';
import { PortfolioRail } from './venues/portfolio-rail.ts';
import { SaucerSwapRail } from './venues/saucerswap.ts';

// ---------------------------------------------------------------------------------------------
// Flags, logging
// ---------------------------------------------------------------------------------------------

type Flags = WorkerFlags;

function parseFlags(argv: string[]): Flags {
  return parseWorkerFlags(argv, process.env);
}

const LOG_FILE = resolve(ROOT, 'data', 'logs', 'worker.log');
mkdirSync(resolve(LOG_FILE, '..'), { recursive: true });
function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* console only */
  }
}
const banner = (lines: string[]): void => {
  const w = Math.max(...lines.map((l) => l.length)) + 4;
  log('#'.repeat(w));
  for (const l of lines) log(`# ${l}`);
  log('#'.repeat(w));
};

const sleep = (ms: number, wake: { fn?: () => void }) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    wake.fn = () => {
      clearTimeout(t);
      r();
    };
  });

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

const DRY_LABEL = 'DRY RUN (no transactions, no HCS)';

/** Latest non-failed live run of the given worker mode (a run is base, earning or agent-<decider> for its whole life). */
function latestLiveRun(db: DB, flags: Pick<Flags, 'earning' | 'decider'>): string | null {
  const f = runModeFilter(flags);
  const r = db
    .prepare(
      `SELECT id FROM runs WHERE mode = 'live' AND status <> 'failed' AND (label IS NULL OR label <> ?) AND id NOT LIKE 'dryrun-%'
         AND ${f.sql}
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(DRY_LABEL, ...f.params) as { id: string } | undefined;
  return r?.id ?? null;
}

function deleteRun(db: DB, runId: string): void {
  if (!runId.startsWith('dryrun-')) throw new Error(`refusing to delete non-dry-run run ${runId}`);
  db.transaction(() => {
    // agent mode: transcripts and the per-run memory (migration 7 tables) go too
    db.prepare('DELETE FROM session_steps WHERE session_id IN (SELECT id FROM llm_sessions WHERE run_id = ?)').run(runId);
    for (const t of ['llm_sessions', 'memory_events', 'mem_episodes', 'mem_notes', 'mem_rules']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
    for (const t of ['grades', 'book_marks', 'cycles']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
    db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
  })();
}

/** Dry-run preview: what the rail would do for the engine's best non-HOLD candidate of a cycle. */
function previewRequest(db: DB, cycleId: string): ExecuteRequest | null {
  const c = db.prepare('SELECT id, seq, ts, s, snapshot_json, evaluation_json FROM cycles WHERE id = ?').get(cycleId) as
    | { id: string; seq: number; ts: number; s: number; snapshot_json: string; evaluation_json: string }
    | undefined;
  if (!c) return null;
  const ev = JSON.parse(c.evaluation_json) as Evaluation;
  const snap = JSON.parse(c.snapshot_json) as Partial<FullSnapshot>;
  if (!Array.isArray(ev.scores) || !snap.book) return null;
  const best = ev.scores
    .filter((s) => s.feasible && s.candidateId !== ev.holdId && s.targetState && Number.isFinite(s.score))
    .sort((a, b) => b.score - a.score)[0];
  if (!best?.targetState) return null;
  return { cycleId: `${c.id}:preview`, seq: c.seq, t: c.ts, S: c.s, evaluation: ev, chosen: best, book: snap.book, target: best.targetState };
}

/** Dry-run preview (earning): what the rail would do for the engine's best non-HOLD feasible portfolio candidate. */
function previewEarnRequest(db: DB, cycleId: string): EarnExecuteRequest | null {
  const c = db.prepare('SELECT id, seq, ts, s, snapshot_json, evaluation_json FROM cycles WHERE id = ?').get(cycleId) as
    | { id: string; seq: number; ts: number; s: number; snapshot_json: string; evaluation_json: string }
    | undefined;
  if (!c) return null;
  const ev = JSON.parse(c.evaluation_json) as EarnEvaluation;
  const snap = JSON.parse(c.snapshot_json) as Partial<EarnFullSnapshot & EarnCompactSnapshot>;
  if (!Array.isArray(ev.scores) || !snap.pot || !(ev.R > 0)) return null;
  const best = ev.scores
    .filter((s) => s.feasible && s.candidateId !== ev.holdId && s.targetState && Number.isFinite(s.score))
    .sort((a, b) => b.score - a.score)[0];
  if (!best?.targetState) return null;
  return { mode: 'earning', cycleId: `${c.id}:preview`, seq: c.seq, t: c.ts, evaluation: ev, chosen: best, pot: snap.pot, target: best.targetState, S: c.s, R: ev.R };
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const flags = parseFlags(process.argv.slice(2));
  const mode = `${flags.dryRun ? 'DRY RUN' : 'LIVE'}${flags.earning ? ' · EARNING MODE' : ''}${flags.decider ? ` · AGENT MODE (decider ${flags.decider})` : ''}`;

  // 0. owner-managed config (web app → PUT /api/agent-config, src/config/agent-config.ts): applied at start; explicit
  //    worker flags win. Pause is read every cycle from its own key.
  const uiCfg = flags.decider ? readStoredAgentConfig(openDb()) : null;
  const uiO = uiCfg?.overrides ?? {};
  const argv0 = process.argv.slice(2);
  // 1. env (never printed); --llm-profile <name> selects an LLM_PROFILE_<NAME>_* provider profile first.
  const prof = applyLlmProfile(uiO.llmProfile && !argv0.includes('--llm-profile') && !process.env.LLM_PROFILE ? [...argv0, '--llm-profile', uiO.llmProfile] : argv0);
  const e = env();
  requireEnv('HOT_ID', 'AGENT_KEY');
  if (!flags.dryRun) requireEnv('HCS_TOPIC_ID', 'TREASURY_ID');

  // 2. frozen params.
  const frozen = loadFrozenParams();
  if (frozen.engineVersion !== ENGINE_VERSION) {
    throw new Error(`frozen params are for ${frozen.engineVersion} but the engine is ${ENGINE_VERSION}; re-run the replay tune/test before going live`);
  }
  let frozenEarn: FrozenEarnParams | null = null;
  if (flags.earning) {
    frozenEarn = flags.defaultParams ? defaultEarnParams(frozen.feeCalibration) : loadFrozenEarnParams();
    if (frozenEarn.engineVersion !== EARN_ENGINE_VERSION) {
      throw new Error(`frozen earning params are for ${frozenEarn.engineVersion} but the earning engine is ${EARN_ENGINE_VERSION}; re-run the earning tune before going live`);
    }
  }
  // Agent mode (earn-1.1.0): frozen agent params (or the code defaults for a dry-run demo), the decider's provider.
  let agentP: FrozenAgentParams | null = null;
  let loopProvider: ToolLoopProvider | null = null;
  if (flags.decider) {
    agentP = flags.defaultParams ? defaultAgentParams(frozen.feeCalibration) : loadFrozenAgentParams();
    if (uiO.mandate) {
      const mandate = { ...agentP.mandate, ...uiO.mandate };
      agentP = { ...agentP, mandate, params: { ...agentP.params, mandate } };
    }
    if (uiO.maxSessionsPerDay !== undefined) agentP = { ...agentP, session: { ...agentP.session, maxSessionsPerDay: uiO.maxSessionsPerDay } };
    if (flags.decider === 'agent') {
      let reason: string | undefined;
      try {
        const pv = agentP.provider;
        loopProvider = createLoopProvider(e, {
          ...(pv.model ? { model: pv.model } : {}),
          ...(pv.thinking ? { thinking: pv.thinking } : {}),
          ...(pv.effort ? { effort: pv.effort } : {}),
          ...(pv.reasoningEffort !== undefined ? { reasoningEffort: pv.reasoningEffort } : {}),
          ...(pv.timeoutMs !== undefined ? { timeoutMs: pv.timeoutMs } : {}),
        });
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      }
      const refuse = agentProviderGuard(flags.decider, loopProvider, reason);
      if (refuse) throw new Error(refuse);
    }
  }
  const appetite = flags.appetite ?? uiO.appetite ?? agentP?.appetite ?? 'balanced';
  // Agent mode: the snapshot-age limit is 600 s (a 30-day four-pool snapshot takes minutes to build; src/policy/config.ts).
  const policy = agentP ? agentLivePolicy() : DEFAULT_POLICY;
  // Owner signing (src/config/owner-signing.ts): manual (default) or auto (testnet only: the worker holds the owner key).
  const ownerSigning = resolveOwnerSigning(e.OWNER_SIGNING, flags.ownerSigning ?? uiO.ownerSigning, e.HEDERA_NETWORK);
  const ownerKey = ownerSigning === 'auto' && !flags.dryRun ? loadAutoOwnerKey(ownerEnv, e.OWNER_PUBLIC_KEY).ownerKey : undefined;

  // 3. DB + lock.
  const db = openDb();
  db.pragma('busy_timeout = 30000');
  if (uiCfg && !flags.dryRun) markAgentConfigApplied(db, uiCfg.version);
  const release = flags.dryRun ? () => {} : acquireLock(resolve(ROOT, 'data', 'worker.pid'));
  const { client, hotId, agentKey } = agentClient();
  const cleanups: Array<() => void> = [() => client.close(), release];
  const cleanup = (): void => {
    for (const c of cleanups.splice(0).reverse()) {
      try {
        c();
      } catch {
        /* ignore */
      }
    }
  };

  try {
    banner([
      `LiquidityOS worker — ${mode}${flags.once ? ' --once' : ''}`,
      agentP
        ? `AGENT MODE (${AGENT_ENGINE_VERSION}, decider ${flags.decider}, appetite ${appetite}): pot MAINNET SHADOW (PAPER) across pools 9 / V1 160 / 2 / V1 156 · rail: LIVE TESTNET twins`
        : frozenEarn
          ? 'EARNING MODE: pot MAINNET SHADOW (PAPER) across pools 9 / V1 160 / 2 / V1 156 · rail: LIVE TESTNET twins of the four pools'
          : 'book: MAINNET SHADOW (PAPER) on mainnet pool 9 · rail: LIVE TESTNET pool 91 (mirror mode D2)',
      flags.dryRun ? 'DRY RUN: reads mainnet + testnet; submits NO transactions and NO HCS messages' : 'LIVE: executed decisions submit real Hedera TESTNET transactions and HCS receipts',
      ownerSigning === 'auto'
        ? 'OWNER SIGNING: AUTO (testnet only) — this worker holds the owner key and co-signs approvals / top-ups itself; receipts say COSIGN:AUTO. Use OWNER_SIGNING=manual for anything beyond testnet.'
        : 'OWNER SIGNING: MANUAL — the owner key never enters this process; approvals / top-ups wait for npm run cosign',
    ]);
    if (prof) log(`LLM profile ${prof.name}: ${prof.provider} ${prof.model}${prof.host ? ` @ ${prof.host}` : ''}`);
    log(`hot ${hotId.toString()}${e.TREASURY_ID ? `, treasury ${e.TREASURY_ID}` : ''}${e.HCS_TOPIC_ID ? `, receipts topic ${e.HCS_TOPIC_ID} ${hashscanTopic(e.HCS_TOPIC_ID)}` : ''}`);
    log(`engine ${ENGINE_VERSION} frozen ${frozen.frozenAt ?? '?'} (${frozen.tuneRunId ?? '?'}): λ=${frozen.params.lambda} buffer=$${frozen.params.bufferUsdFloor} widths=${frozen.params.widths.join('/')} paths=${frozen.params.paths} horizon=${frozen.params.horizonSteps}×5m feeCalibration=${frozen.feeCalibration}`);
    if (frozenEarn) {
      const ep = frozenEarn.params;
      log(
        `earning engine ${EARN_ENGINE_VERSION} (${frozenEarn.source === 'defaults' ? 'CODE DEFAULTS — dry-run demo, NOT frozen' : `frozen ${frozenEarn.frozenAt ?? '?'} (${frozenEarn.tuneRunId ?? '?'})`}): λ=${ep.base.lambda} buffer=$${ep.base.bufferUsdFloor} p2Widths=${ep.p2Widths.join('/')} shDeploy=${ep.shDeployFractions.join('/')} V156=${ep.includeV156} haircut=${ep.incentiveHaircut} paths=${ep.base.paths} horizon=${ep.base.horizonSteps}×5m; mandate USD ${ep.mandate.usdTarget}±${ep.mandate.usdBand}, SAUCE ≤ ${ep.mandate.sauceCap}`,
      );
    }
    if (agentP) {
      const ep = agentP.params;
      log(
        `agent mode ${AGENT_ENGINE_VERSION} (${agentP.source === 'defaults' ? 'CODE DEFAULTS — dry-run demo, NOT frozen' : `frozen ${agentP.frozenAt ?? '?'} (${agentP.tuneRunId ?? '?'})`}): decider ${flags.decider}${loopProvider ? ` (${loopProvider.name} ${loopProvider.model})` : ' (engine policy, no LLM)'}; appetite ${appetite}; mandate USD ${ep.mandate.usdTarget}±${ep.mandate.usdBand}, SAUCE ≤ ${ep.mandate.sauceCap}; session ${JSON.stringify(agentP.session)}; triggers ${JSON.stringify(agentP.triggers)}`,
      );
    }
    log(`policy: ${JSON.stringify(policyLimits(policy))}`);

    const exec = new Executor(db, client, hotId, agentKey);
    const acct = await exec.mirror.get<{ evm_address: string }>(`/accounts/${hotId.toString()}`);
    const rail = new SaucerSwapRail(exec, hotId.toString(), acct.evm_address);
    log('executor: rail transactions are Hedera Agent Kit tool calls (plugin liquidityos-saucerswap; LiquidityOsPolicy + recorder hooks) submitted by ExecutorStrategy → Executor.run (persisted intent, pre-generated tx id)');

    // 4. Reconcile before any new action.
    const rec = await reconcileActions(db, exec.mirror, { readOnly: flags.dryRun, log });
    if (rec.length === 0) log('startup: no open actions to reconcile');
    for (const r of rec) log(`startup reconcile${flags.dryRun ? ' (report only)' : ''}: ${r.kind} ${r.txId ?? r.id} ${r.from} → ${r.to} (${r.note})`);

    // 5. WHBAR allowance assertion.
    const whbar = await findWhbarAllowances(exec.mirror, hotId.toString());
    if (whbar.length) {
      log(`ABORT: WHBAR allowance(s) found on the hot account — the WHBAR contract 0.0.15057 must never be approved: ${whbar.join('; ')}`);
      return 3;
    }
    log('startup: no WHBAR allowance on the hot account (checked token + HBAR allowances on the mirror)');

    // 6. Scheduled top-ups.
    const sched = await refreshScheduleRows(db, exec.mirror);
    log(`startup: ${sched.length} open top-up schedule(s) refreshed${sched.length ? `: ${sched.map((s) => `${s.scheduleId ?? s.id}=${s.status}`).join(', ')}` : ''}`);

    // 7. Provider, budget, data source, run.
    const prov = createProviderOrStub(e);
    const provider: LlmProvider = prov.provider;
    if (provider.name === 'stub') {
      banner([
        'DECISION STEP: engine-only (stub) — set ANTHROPIC_API_KEY for the LLM decision step',
        prov.fellBackToStub ? `(configured provider unavailable: ${prov.reason ?? 'unknown'})` : `(LLM_PROVIDER=${e.LLM_PROVIDER})`,
      ]);
    } else log(`decision step: ${provider.name} ${provider.model}`);
    let fallbackProvider: LlmProvider | null = null;
    try {
      fallbackProvider = createFallbackProvider(e);
    } catch (err) {
      log(`fallback LLM provider unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const budget = new LlmBudget(db, { dailyCapUsd: e.LLM_DAILY_BUDGET_USD });
    log(`LLM budget: $${budget.spentToday().toFixed(4)} of $${budget.dailyCapUsd} used today (UTC)${fallbackProvider ? `; fallback ${fallbackProvider.model}` : ''}`);

    const dataLog = (m: string) => log(`data: ${m}`);
    const earnFeeCalibration = agentP?.feeCalibration ?? frozenEarn?.feeCalibration ?? frozen.feeCalibration;
    // agent mode: 30 days of 5-minute and hourly returns (the session snapshot's PolicyHistory)
    const psource = frozenEarn || agentP ? new LivePortfolioSource(db, { feeCalibration: earnFeeCalibration, log: dataLog, ...(agentP ? AGENT_SOURCE_SERIES : {}) }) : null;
    const source = psource ? psource.base : new LiveDataSource(db, { feeCalibration: frozen.feeCalibration, log: dataLog });

    let runId: string;
    let resume: boolean;
    const tag = agentP ? `agent-${flags.decider}-` : frozenEarn ? 'earn-' : '';
    if (flags.runId) {
      runId = flags.runId;
      resume = true;
    } else if (flags.dryRun) {
      runId = `dryrun-${tag}${Math.floor(Date.now() / 1000)}`;
      resume = false;
    } else {
      const latest = flags.newRun ? null : latestLiveRun(db, flags);
      runId = latest ?? `live-${tag}${Math.floor(Date.now() / 1000)}`;
      resume = latest !== null;
    }

    const hookCfg = {
      db,
      runId,
      policy,
      dryRun: flags.dryRun,
      diagnostics: () => source.lastDiagnostics,
      priceAt: (t: number) => source.priceAt(t),
      log,
    };
    const ioOpts = {
      db,
      client,
      agentKey,
      hotId: hotId.toString(),
      rail,
      dryRun: flags.dryRun,
      log,
      evidenceExtra: { runId },
      ...(e.TREASURY_ID ? { treasuryId: e.TREASURY_ID } : {}),
      ...(e.HCS_TOPIC_ID ? { topicId: e.HCS_TOPIC_ID } : {}),
      ...(ownerKey ? { ownerKey } : {}),
    };
    // Testnet staking node of the earning rail: EARN_STAKE_NODE_ID (process env) > frozen file rail.stakeNodeId > 0.
    const envNode = process.env.EARN_STAKE_NODE_ID;
    if (envNode !== undefined && !/^\d+$/.test(envNode)) throw new Error('EARN_STAKE_NODE_ID must be a non-negative integer (a testnet node id)');
    const stakeNodeId = envNode !== undefined ? Number(envNode) : (agentP?.rail.stakeNodeId ?? frozenEarn?.rail.stakeNodeId ?? 0);
    const hooks: LiveHooks = agentP
      ? createAgentLiveHooks(
          { ...hookCfg, stakeNodeId, ownerSigning, ...(agentP.rail.sauceSwapVenue ? { sauceSwapVenue: agentP.rail.sauceSwapVenue } : {}) },
          networkAgentLiveIO({ ...ioOpts, portfolioRail: new PortfolioRail(rail) }),
        )
      : frozenEarn
      ? createEarnLiveHooks(
          { ...hookCfg, stakeNodeId, ...(frozenEarn.rail.sauceSwapVenue ? { sauceSwapVenue: frozenEarn.rail.sauceSwapVenue } : {}) },
          networkEarnLiveIO({ ...ioOpts, portfolioRail: new PortfolioRail(rail) }),
        )
      : createLiveHooks(hookCfg, networkLiveIO(ioOpts));

    const cycleSec = 3600;
    const checkSec = 300;
    // Agent mode: decider, appetite, provider + budget (decider 'agent'), session settings, triggers, and the synchronous
    // grading source over the live DB (LiveGradeSource; the live source syncs candles / swaps into it).
    const agentEarning: AgentEarningOptions | null = agentP
      ? {
          decider: flags.decider as 'engine' | 'agent',
          risk: appetite,
          ...(loopProvider ? { provider: loopProvider, budget } : {}),
          ...(agentP.session.maxSessionsPerDay !== undefined ? { maxSessionsPerDay: agentP.session.maxSessionsPerDay } : {}),
          ...(agentP.session.limits ? { limits: agentP.session.limits } : {}),
          ...(agentP.session.maxMemoryCalls !== undefined ? { maxMemoryCalls: agentP.session.maxMemoryCalls } : {}),
          ...(agentP.session.memoryMode ? { memoryMode: agentP.session.memoryMode } : {}),
          ...(agentP.session.autonomyCapUsd !== undefined ? { autonomyCapUsd: agentP.session.autonomyCapUsd } : {}),
          ownerSigning,
          staticCacheTtl: agentP.session.staticCacheTtl ?? '5m',
          invoker: agentP.session.invoker ?? 'agent-kit',
          triggers: agentP.triggers,
          gradeSource: new LiveGradeSource(db, { feeCalibration: earnFeeCalibration, ...AGENT_SOURCE_SERIES }),
        }
      : null;
    const potParams = agentP ?? frozenEarn;
    const base: Omit<LoopOptions, 'db' | 'runId' | 'mode'> = {
      source,
      params: potParams ? potParams.params.base : frozen.params,
      costs: potParams ? potParams.costs.base : DEFAULT_COSTS,
      policy,
      decider: { provider, budget, fallbackProvider, anonymize: false },
      cycleSec,
      checkSec,
      llmTriggers: { heartbeatSec: 3600 },
      storeFullSnapshot: true,
      bookStart: { navUsd: e.BOOK_START_USD, widthPct: 0.05 },
      hooks,
      ...(agentP && agentEarning && psource ? { earning: { params: agentP.params, costs: agentP.costs, source: psource, mandate: agentP.mandate, ...agentEarning } } : {}),
      ...(frozenEarn && psource
        ? { earning: { params: frozenEarn.params, costs: frozenEarn.costs, source: psource, mandate: frozenEarn.mandate }, callPolicy: frozenEarn.callPolicy }
        : {}),
    };
    if (agentP) {
      log(
        `agent rail: four testnet twins (config/pools.testnet.json), staking node ${stakeNodeId}; v2 receipts on the receipts topic; above the autonomy cap → ${ownerSigning === 'auto' ? 'owner approval co-signed automatically (OWNER_SIGNING=auto, receipts COSIGN:AUTO)' : 'owner approval (npm run cosign)'}`,
      );
    }
    if (frozenEarn) log(`earning rail: four testnet twins (config/pools.testnet.json), staking node ${stakeNodeId}, LLM call policy ${JSON.stringify(frozenEarn.callPolicy)}`);

    let loop: AgentLoop;
    if (resume) {
      const run = db.prepare('SELECT mode, params_json, label FROM runs WHERE id = ?').get(runId) as { mode: string; params_json: string; label: string | null } | undefined;
      if (!run) throw new Error(`run ${runId} not found`);
      if (run.mode !== 'live') throw new Error(`run ${runId} is a ${run.mode} run, not live`);
      const stored = JSON.parse(run.params_json) as { engine?: unknown; engineVersion?: string; earning?: { params?: unknown; decider?: string } };
      const storedDecider = stored.earning?.decider ?? null;
      if (storedDecider !== (flags.decider ?? null)) {
        throw new Error(`run ${runId} is ${storedDecider ? `an AGENT-MODE run (decider ${storedDecider})` : 'not an agent-mode run'}; ${storedDecider ? `pass --decider ${storedDecider}` : 'drop --agent / --decider'} to resume it (the mode and decider are fixed for a run's life)`);
      }
      if (isEarningRun(db, runId) !== (potParams !== null)) {
        throw new Error(`run ${runId} is ${isEarningRun(db, runId) ? 'an EARNING' : 'a BASE'} run; ${frozenEarn ? 'drop --earning / EARNING_MODE' : 'pass --earning'} to resume it (a run is base or earning for its whole life)`);
      }
      if (agentP) {
        if (stored.engineVersion !== AGENT_ENGINE_VERSION || hashObject(stored.earning?.params) !== hashObject(agentP.params)) {
          throw new Error(`agent-mode run ${runId} was created with other earning params/version than the frozen agent params; start a new run with --new`);
        }
      } else if (frozenEarn) {
        if (stored.engineVersion !== EARN_ENGINE_VERSION || hashObject(stored.earning?.params) !== hashObject(frozenEarn.params)) {
          throw new Error(`earning run ${runId} was created with other earning params/version than the frozen ones; start a new run with --new`);
        }
      } else if (stored.engineVersion !== ENGINE_VERSION || hashObject(stored.engine) !== hashObject(frozen.params)) {
        throw new Error(`run ${runId} was created with other engine params/version than the frozen ones; start a new run with --new`);
      }
      // --once: run the cycle now even when the hourly grid point is not due yet (off-grid manual cycle).
      loop = AgentLoop.resume(db, runId, { ...base, mode: 'live', ...(flags.once ? { cycleSec: 1 } : {}) });
      log(`resumed live run ${runId} at cycle ${loop.cycleCount}${run.label ? ` (${run.label})` : ''}`);
    } else {
      const label = agentP ? `LIVE · AGENT ${flags.decider} · ${loopProvider ? loopProvider.model : `engine-${AGENT_ENGINE_VERSION}`} · ${appetite}` : `LIVE${frozenEarn ? ' · EARNING' : ''} · ${provider.model}`;
      loop = AgentLoop.create({ ...base, db, runId, mode: 'live', label: flags.dryRun ? DRY_LABEL : label });
      log(`created live ${agentP ? `AGENT-MODE (decider ${flags.decider}) ` : frozenEarn ? 'EARNING ' : ''}run ${runId}: ${potParams ? 'pot' : 'book'} $${e.BOOK_START_USD} in a ±5% pool-9 range at the current mainnet price (paper)${agentP ? '; memory starts empty' : ''}`);
    }
    // Dry-run rows never stay "running" (the dashboard would show them as the live run).
    if (flags.dryRun) cleanups.push(() => (flags.keep ? db.prepare(`UPDATE runs SET status = 'done' WHERE id = ?`).run(runId) : deleteRun(db, runId)));

    const printCycle = async (c: CycleSummary): Promise<void> => {
      log(`cycle ${c.id} (${c.kind}${c.earlyReason ? `: ${c.earlyReason}` : ''}) done in ${(c.durationMs / 1000).toFixed(1)} s${c.graded ? `; graded ${c.graded}` : ''}`);
      for (const line of describeCycle(db, c.id)) log(line);
      if (flags.dryRun && agentP) {
        const hasRail = (db.prepare('SELECT rail_json FROM cycles WHERE id = ?').get(c.id) as { rail_json: string | null } | undefined)?.rail_json;
        const req = hasRail ? null : previewAgentRequest(db, c.id, flags.decider as 'engine' | 'agent');
        if (req) {
          const res = await (hooks as AgentLiveHooks).execute(req.request);
          log(`  RAIL PREVIEW (informational, NOT a decision): if the pot switched to ${req.what} ${req.label}:`);
          for (const line of railLines(res.rail, '    ')) log(line);
          if (res.reasons?.length) log(`    verdict: ${res.status} — ${res.reasons.join('; ').slice(0, 300)}`);
        }
        return;
      }
      if (flags.dryRun && c.executionStatus === undefined) {
        const req = frozenEarn ? previewEarnRequest(db, c.id) : previewRequest(db, c.id);
        if (req) {
          const res = await hooks.execute(req);
          log(`  RAIL PREVIEW (informational, NOT a decision): if the ${frozenEarn ? 'pot' : 'book'} switched to the engine's best non-HOLD candidate ${req.chosen.candidateId}:`);
          for (const line of railLines(res.rail, '    ')) log(line);
          if (res.reasons?.length) log(`    verdict: ${res.status} — ${res.reasons.join('; ').slice(0, 300)}`);
        }
      }
    };

    // 8. Loop.
    let stopping = false;
    let busy = false;
    const wake: { fn?: () => void } = {};
    const onSignal = (sig: string) => () => {
      if (stopping) {
        if (busy) log(`${sig} again during a cycle: forcing exit (an in-flight transaction is reconciled at the next start)`);
        cleanup();
        process.exit(130);
      }
      stopping = true;
      log(`${sig}: stopping ${busy ? 'after the current step' : 'now'} (press again to force)`);
      wake.fn?.();
    };
    process.on('SIGINT', onSignal('SIGINT'));
    process.on('SIGTERM', onSignal('SIGTERM'));

    let lastPaused: boolean | null = null;
    const step = async (): Promise<CycleSummary | null> => {
      busy = true;
      try {
        const paused = getState(db, 'paused') === '1';
        if (paused !== lastPaused) log(paused ? 'EMERGENCY PAUSE is active: no new actions (cycles still record HOLD)' : 'not paused');
        lastPaused = paused;
        try {
          await refreshScheduleRows(db, exec.mirror);
        } catch (err) {
          log(`schedule refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const c = await loop.stepTo(Math.floor(Date.now() / 1000));
        if (c) await printCycle(c);
        return c;
      } catch (err) {
        log(`step failed (retried at the next tick): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        return null;
      } finally {
        busy = false;
      }
    };

    if (flags.once) {
      const c = await step();
      if (!c) {
        log('--once: no cycle ran (see the error above)');
        return 1;
      }
      log(`--once: done (${flags.dryRun ? (flags.keep ? `dry-run rows kept under run ${runId}` : 'dry-run rows are deleted on exit; pass --keep to keep them') : `run ${runId}`})`);
      return 0;
    }

    const tickSec = flags.tickSec ?? checkSec;
    const anchorRow = db.prepare('SELECT MIN(ts) AS a FROM cycles WHERE run_id = ?').get(runId) as { a: number | null };
    log(`looping: tick ${tickSec}s, cycle every ${cycleSec}s, ${agentP ? `agent triggers (heartbeat ${agentP.triggers.heartbeatSec ?? 21_600}s), standing rules on the 5-minute grid` : frozenEarn ? `LLM call policy (heartbeat ${frozenEarn.callPolicy.heartbeatSec ?? 21_600}s)` : 'LLM heartbeat 3600s'}; Ctrl-C to stop`);
    while (!stopping) {
      await step();
      if (stopping) break;
      const now = Date.now() / 1000;
      const anchor = anchorRow.a ?? (db.prepare('SELECT MIN(ts) AS a FROM cycles WHERE run_id = ?').get(runId) as { a: number | null }).a ?? now;
      const next = anchor + (Math.floor((now - anchor) / tickSec) + 1) * tickSec + 1; // +1 s: the step lands just after the grid point
      await sleep(Math.max(1000, (next - now) * 1000), wake);
    }
    log('stopped');
    return 0;
  } finally {
    cleanup();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    log(`worker failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
