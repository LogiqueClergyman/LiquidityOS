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
 *
 * Startup sequence (fails closed; nothing new is submitted before steps 1–6 pass):
 *   1. env (HOT_ID, AGENT_KEY; HCS_TOPIC_ID and TREASURY_ID unless --dry-run) — values are never printed
 *   2. frozen engine params (config/frozen-params.json) — abort if missing or for another engine version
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
import { env, requireEnv, ROOT } from './config/env.ts';
import { AgentLoop, type CycleSummary, type ExecuteRequest, type FullSnapshot, type LoopOptions } from './core/loop.ts';
import { LiveDataSource } from './data/source.ts';
import type { Evaluation } from './engine/contract.ts';
import { DEFAULT_COSTS } from './engine/costs.ts';
import { ENGINE_VERSION } from './engine/evaluate.ts';
import { Executor } from './exec/tx.ts';
import { agentClient, hashscanTopic } from './hedera/client.ts';
import { hashObject } from './lib/hash.ts';
import { createLiveHooks } from './live/hooks.ts';
import { networkLiveIO } from './live/io.ts';
import { acquireLock } from './live/lock.ts';
import { findWhbarAllowances, reconcileActions } from './live/reconcile.ts';
import { describeCycle, railLines } from './live/report.ts';
import { loadFrozenParams } from './live/frozen.ts';
import { DEFAULT_POLICY, policyLimits } from './policy/config.ts';
import { getState, openDb, type DB } from './store/db.ts';
import { refreshScheduleRows } from './treasury/schedule.ts';
import { SaucerSwapRail } from './venues/saucerswap.ts';

// ---------------------------------------------------------------------------------------------
// Flags, logging
// ---------------------------------------------------------------------------------------------

interface Flags {
  once: boolean;
  dryRun: boolean;
  runId?: string;
  newRun: boolean;
  keep: boolean;
  tickSec?: number;
}

function parseFlags(argv: string[]): Flags {
  const val = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const f: Flags = { once: argv.includes('--once'), dryRun: argv.includes('--dry-run'), newRun: argv.includes('--new'), keep: argv.includes('--keep') };
  const run = val('--run');
  if (run !== undefined) {
    if (!run || run.startsWith('--')) throw new Error('--run needs a run id');
    f.runId = run;
  }
  const tick = val('--tick');
  if (tick !== undefined) {
    const t = Number(tick);
    if (!(t >= 5)) throw new Error('--tick must be a number of seconds >= 5');
    f.tickSec = t;
  }
  if (f.runId && f.newRun) throw new Error('--run and --new are mutually exclusive');
  // A dry run never touches a live run (it would append unpublished DRY_RUN cycles to its history).
  if (f.dryRun && f.runId && !f.runId.startsWith('dryrun-')) throw new Error('--dry-run can only resume a dry-run run (dryrun-<ts>); omit --run to start a fresh dry-run book');
  return f;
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

function latestLiveRun(db: DB): string | null {
  const r = db
    .prepare(`SELECT id FROM runs WHERE mode = 'live' AND status <> 'failed' AND (label IS NULL OR label <> ?) AND id NOT LIKE 'dryrun-%' ORDER BY created_at DESC LIMIT 1`)
    .get(DRY_LABEL) as { id: string } | undefined;
  return r?.id ?? null;
}

function deleteRun(db: DB, runId: string): void {
  if (!runId.startsWith('dryrun-')) throw new Error(`refusing to delete non-dry-run run ${runId}`);
  db.transaction(() => {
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

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const flags = parseFlags(process.argv.slice(2));
  const mode = flags.dryRun ? 'DRY RUN' : 'LIVE';

  // 1. env (never printed).
  const e = env();
  requireEnv('HOT_ID', 'AGENT_KEY');
  if (!flags.dryRun) requireEnv('HCS_TOPIC_ID', 'TREASURY_ID');

  // 2. frozen params.
  const frozen = loadFrozenParams();
  if (frozen.engineVersion !== ENGINE_VERSION) {
    throw new Error(`frozen params are for ${frozen.engineVersion} but the engine is ${ENGINE_VERSION}; re-run the replay tune/test before going live`);
  }
  const policy = DEFAULT_POLICY;

  // 3. DB + lock.
  const db = openDb();
  db.pragma('busy_timeout = 30000');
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
      'book: MAINNET SHADOW (PAPER) on mainnet pool 9 · rail: LIVE TESTNET pool 91 (mirror mode D2)',
      flags.dryRun ? 'DRY RUN: reads mainnet + testnet; submits NO transactions and NO HCS messages' : 'LIVE: executed decisions submit real Hedera TESTNET transactions and HCS receipts',
    ]);
    log(`hot ${hotId.toString()}${e.TREASURY_ID ? `, treasury ${e.TREASURY_ID}` : ''}${e.HCS_TOPIC_ID ? `, receipts topic ${e.HCS_TOPIC_ID} ${hashscanTopic(e.HCS_TOPIC_ID)}` : ''}`);
    log(`engine ${ENGINE_VERSION} frozen ${frozen.frozenAt ?? '?'} (${frozen.tuneRunId ?? '?'}): λ=${frozen.params.lambda} buffer=$${frozen.params.bufferUsdFloor} widths=${frozen.params.widths.join('/')} paths=${frozen.params.paths} horizon=${frozen.params.horizonSteps}×5m feeCalibration=${frozen.feeCalibration}`);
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

    const source = new LiveDataSource(db, { feeCalibration: frozen.feeCalibration, log: (m) => log(`data: ${m}`) });

    let runId: string;
    let resume: boolean;
    if (flags.runId) {
      runId = flags.runId;
      resume = true;
    } else if (flags.dryRun) {
      runId = `dryrun-${Math.floor(Date.now() / 1000)}`;
      resume = false;
    } else {
      const latest = flags.newRun ? null : latestLiveRun(db);
      runId = latest ?? `live-${Math.floor(Date.now() / 1000)}`;
      resume = latest !== null;
    }

    const hooks = createLiveHooks(
      {
        db,
        runId,
        policy,
        dryRun: flags.dryRun,
        diagnostics: () => source.lastDiagnostics,
        priceAt: (t) => source.priceAt(t),
        log,
      },
      networkLiveIO({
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
      }),
    );

    const cycleSec = 3600;
    const checkSec = 300;
    const base: Omit<LoopOptions, 'db' | 'runId' | 'mode'> = {
      source,
      params: frozen.params,
      costs: DEFAULT_COSTS,
      policy,
      decider: { provider, budget, fallbackProvider, anonymize: false },
      cycleSec,
      checkSec,
      llmTriggers: { heartbeatSec: 3600 },
      storeFullSnapshot: true,
      bookStart: { navUsd: e.BOOK_START_USD, widthPct: 0.05 },
      hooks,
    };

    let loop: AgentLoop;
    if (resume) {
      const run = db.prepare('SELECT mode, params_json, label FROM runs WHERE id = ?').get(runId) as { mode: string; params_json: string; label: string | null } | undefined;
      if (!run) throw new Error(`run ${runId} not found`);
      if (run.mode !== 'live') throw new Error(`run ${runId} is a ${run.mode} run, not live`);
      const stored = JSON.parse(run.params_json) as { engine?: unknown; engineVersion?: string };
      if (stored.engineVersion !== ENGINE_VERSION || hashObject(stored.engine) !== hashObject(frozen.params)) {
        throw new Error(`run ${runId} was created with other engine params/version than the frozen ones; start a new run with --new`);
      }
      // --once: run the cycle now even when the hourly grid point is not due yet (off-grid manual cycle).
      loop = AgentLoop.resume(db, runId, { ...base, mode: 'live', ...(flags.once ? { cycleSec: 1 } : {}) });
      log(`resumed live run ${runId} at cycle ${loop.cycleCount}${run.label ? ` (${run.label})` : ''}`);
    } else {
      loop = AgentLoop.create({ ...base, db, runId, mode: 'live', label: flags.dryRun ? DRY_LABEL : `LIVE · ${provider.model}` });
      log(`created live run ${runId}: book $${e.BOOK_START_USD} in a ±5% range at the current mainnet price (paper)`);
    }
    // Dry-run rows never stay "running" (the dashboard would show them as the live run).
    if (flags.dryRun) cleanups.push(() => (flags.keep ? db.prepare(`UPDATE runs SET status = 'done' WHERE id = ?`).run(runId) : deleteRun(db, runId)));

    const printCycle = async (c: CycleSummary): Promise<void> => {
      log(`cycle ${c.id} (${c.kind}${c.earlyReason ? `: ${c.earlyReason}` : ''}) done in ${(c.durationMs / 1000).toFixed(1)} s${c.graded ? `; graded ${c.graded}` : ''}`);
      for (const line of describeCycle(db, c.id)) log(line);
      if (flags.dryRun && c.executionStatus === undefined) {
        const req = previewRequest(db, c.id);
        if (req) {
          const res = await hooks.execute(req);
          log(`  RAIL PREVIEW (informational, NOT a decision): if the book switched to the engine's best non-HOLD candidate ${req.chosen.candidateId}:`);
          for (const line of railLines(res.rail, '    ')) log(line);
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
    log(`looping: tick ${tickSec}s, cycle every ${cycleSec}s, LLM heartbeat 3600s; Ctrl-C to stop`);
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
