/**
 * AGENT-MODE replay CLI (research/17 §7). REPLAY, never "profit". Log: data/logs/replay-agent.log (appended).
 *
 *   npx tsx scripts/replay-agent.ts agent kappa [--days 77] [--write]
 *       κ_fee calibration of the 7-day simulator vs the ledger on DEV weeks (research/16 §1.5 method); writes
 *       data/replay/kappa-fee.json. --write only prints the constant to put into src/earn/policy/simulate.ts.
 *   agent freeze
 *       (Re)write config/frozen-agent-params.json (engine earn-1.1.0, appetite, mandate, κ_fee, session limits,
 *       call-policy / trigger settings, prompt version, provider defaults). Refuses when a HOLDOUT-2 agent-mode run
 *       already used a different frozen configuration.
 *   agent engine --window tune|validate[,…] [--appetite balanced] [--replace] [--jobs 2]
 *       Engine decider (earn-1.1.0 policy, no LLM) on a DEV window; several windows run as parallel worker processes
 *       (scripts/replay-agent-worker.ts). An existing run is refused unless --replace (no silent re-runs).
 *   agent baselines --window tune|validate|holdout2 [--holdout2] [--force-rerun]
 *       Earning baselines (hold, unmanaged, idle+staked, naive farmer, static pool 2, V1 156) as replay-baseline runs.
 *   agent holdout2 engine --holdout2 [--force-rerun]        frozen engine-1.1 policy on HOLDOUT-2 (once)
 *   holdout2 base --holdout2 [--force-rerun]                frozen BASE agent (config/frozen-params.json), engine only
 *   holdout2 earn10 --holdout2 [--force-rerun]              frozen earn-1.0.0 (config/frozen-earn-params.json), engine only
 *   holdout2 baselines --holdout2 [--force-rerun]           = agent baselines --window holdout2
 *   agent dev --window validate --sessions <n> [--model m] [--cap USD] [--daily-cap USD] [--no-parallel-param] --yes
 *       LLM agent (configured OpenAI-compatible / Anthropic provider) on the first ≈ n sessions of the window. Prints the
 *       estimated sessions and cost first; refuses without a configured key; needs --yes.
 *   agent holdout2 agent --holdout2 [--week A|B] [--repeat N] [--model m] [--cap USD] --yes
 *       LLM run on HOLDOUT-2 (once per model and week); --repeat N = pass N of the same frozen configuration (noise floor)
 *   agent repeat --k 3 --window validate --sessions <n> [--model m] --yes
 *       Stability noise floor: the same dev configuration k times on the same sub-window; flip rate on the sessions
 *       whose snapshot hash appears in every repeat (the same session).
 *   agent results                                            regenerate AGENT_RESULTS.md
 *   agent rereport <runId>                                   recompute a report's derived part from its rows (no re-run)
 *   report <runId>                                           print a run report
 * HOLDOUT-2 (2026-03-08 → 06-05) runs need --holdout2 and refuse a configuration that already ran on it (the same run
 * id or the same configKey) unless --force-rerun.
 */
import { applyLlmProfile } from '../src/config/llm-profile.ts';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ProviderEnv } from '../src/agent/llm/factory.ts';
import { parsePriceOverride } from '../src/agent/llm/pricing.ts';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { AGENT_ENGINE_VERSION, DEFAULT_APPETITE, DEFAULT_SESSION_LIMITS, RISK_BUDGETS, type RiskAppetite, type SessionLimits, type ToolLoopProvider } from '../src/agentic/contract.ts';
import { createLoopProvider } from '../src/agentic/llm/factory.ts';
import { BRIEFING_VERSION } from '../src/agentic/session/prompt.ts';
import { env as loadEnv, ROOT } from '../src/config/env.ts';
import { DEFAULT_AGENT_TRIGGERS, type AgentTriggerConfig } from '../src/core/loop-agent.ts';
import { DEFAULT_EARN_COSTS } from '../src/earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../src/earn/evaluate.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION, type EarnCostModel, type EarnParams, type Mandate } from '../src/earn/contract.ts';
import { KAPPA_FEE, KAPPA_FEE_V1 } from '../src/earn/policy/simulate.ts';
import { HistoricalPortfolioSource } from '../src/earn/source.ts';
import { hashObject } from '../src/lib/hash.ts';
import { FROZEN_EARN_PARAMS_FILE, loadFrozenEarnParams } from '../src/live/frozen-earn.ts';
import { AGENT_RESULTS_MD, writeAgentResultsMd } from '../src/replay/agent-results-md.ts';
import {
  agentCostTable,
  agentLlmProviderGuard,
  agentPromptVersion,
  CLAUDE_MODELS,
  confirmGuard,
  daysForSessions,
  DEV_MODEL_DEFAULT,
  estimateModelOf,
  sessionCostLine,
  sessionEstimate,
  staticPrefixTokens,
} from '../src/replay/agent-llm-guard.ts';
import { EARN_BASELINE_SOURCE_OPTIONS, computeEarnBaselines, earnBaselineTable } from '../src/replay/baselines-earn.ts';
import { finiteOrNull } from '../src/replay/metrics.ts';
import { deleteRun, runReplay } from '../src/replay/run.ts';
import { runEarnReplay } from '../src/replay/run-earn.ts';
import { deleteAgentRun, kappaFeeScan, readAgentReport, rebuildAgentReport, runAgentReplay, type AgentReplayReport } from '../src/replay/run-agent.ts';
import {
  DEV_MIN_DATA_TS,
  HOLDOUT2,
  DEV_WEEK,
  H2_WEEKS,
  HOLDOUT2_MIN_DATA_TS,
  TUNE,
  VALIDATE,
  iso,
  windowDays,
  windowsOverlap,
  type NamedWindow,
  type ReplayWindow,
} from '../src/replay/windows.ts';
import { openDb, type DB } from '../src/store/db.ts';

export const FROZEN_AGENT_JSON = resolve(ROOT, 'config', 'frozen-agent-params.json');
export const KAPPA_JSON = resolve(ROOT, 'data', 'replay', 'kappa-fee.json');
export const AGENT_LOG = resolve(ROOT, 'data', 'logs', 'replay-agent.log');
export const H2_ENGINE_RUN = (appetite: RiskAppetite): string => `holdout2-engine-1.1-${appetite}`;
export const H2_BASE_RUN = 'holdout2-base-engine-only';
export const H2_EARN10_RUN = 'holdout2-earn10-engine-only';
export const H2_AGENT_RUN = (model: string): string => `holdout2-agent-${slug(model)}`;
export const DEV_ENGINE_RUN = (w: string, appetite: RiskAppetite): string => `agent-engine-${w}${appetite === DEFAULT_APPETITE ? '' : `-${appetite}`}`;
export const DEV_AGENT_RUN = (w: string, model: string, repeat = 0): string => `agent-dev-${w}-${slug(model)}${repeat ? `-r${repeat}` : ''}`;
export const BASELINE_RUN = (w: string, name: string): string => `agent-baseline-${w}-${name}`;

type Flags = Map<string, string | true>;

export interface AgentCliDeps {
  out?: (s: string) => void;
  err?: (s: string) => void;
  db?: () => DB;
  /** Provider settings (default: the validated .env via src/config/env.ts; values are never printed). */
  env?: () => ProviderEnv;
  /** Tests: a provider instead of createLoopProvider (only after every guard passed). */
  provider?: (model: string) => ToolLoopProvider;
  /** Tests: the frozen-config path. */
  frozenFile?: string;
  /** Tests: skip AGENT_RESULTS.md. */
  noResults?: boolean;
  /** Tests: synthetic-history options passed through to the runs. */
  runOverrides?: Partial<Parameters<typeof runAgentReplay>[0]>;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
}

const BOOL_FLAGS = new Set(['yes', 'holdout2', 'force-rerun', 'replace', 'write', 'no-baselines', 'no-parallel-param', 'no-regen']);

export function parseArgs(argv: readonly string[]): { cmd: string; pos: string[]; flags: Flags } {
  const [cmd = 'help', ...rest] = argv;
  const pos: string[] = [];
  const flags: Flags = new Map();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nxt = rest[i + 1];
      if (!BOOL_FLAGS.has(k) && nxt !== undefined && !nxt.startsWith('--')) {
        flags.set(k, nxt);
        i++;
      } else flags.set(k, true);
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

const numFlag = (flags: Flags, k: string, def: number): number => {
  const v = flags.get(k);
  const n = typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : def;
};
const strFlag = (flags: Flags, k: string, def: string): string => {
  const v = flags.get(k);
  return typeof v === 'string' ? v : def;
};

function writeJson(file: string, x: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(finiteOrNull(x), null, 2) + '\n');
}

function openReplayDb(): DB {
  const db = openDb();
  db.pragma('busy_timeout = 120000');
  return db;
}

const asWindow = (w: NamedWindow, end = w.end): ReplayWindow => ({ name: w.name, start: w.start, end });

function appetiteOf(flags: Flags, def: RiskAppetite): RiskAppetite {
  const a = strFlag(flags, 'appetite', def);
  if (!(a in RISK_BUDGETS)) throw new Error(`unknown --appetite ${a} (${Object.keys(RISK_BUDGETS).join(' | ')})`);
  return a as RiskAppetite;
}

function devWindow(name: string): NamedWindow {
  if (name === 'tune') return TUNE;
  if (name === 'validate' || name === 'test') return VALIDATE;
  if (name === 'dev-week' || name === 'dev_week') return DEV_WEEK;
  if (name === 'holdout2') throw new Error('HOLDOUT-2 is not a development window: use `agent holdout2 …` / `holdout2 …` with --holdout2');
  throw new Error(`unknown --window ${name} (tune | validate | dev-week)`);
}

// ───────────────────────────── frozen agent configuration ─────────────────────────────

export interface FrozenAgentParams {
  version: 1;
  label: 'REPLAY';
  engineVersion: typeof AGENT_ENGINE_VERSION;
  frozenAt: string;
  note: string;
  appetite: RiskAppetite;
  riskBudgets: typeof RISK_BUDGETS;
  mandate: Mandate;
  earnParams: EarnParams;
  costs: EarnCostModel;
  kappaFee: Record<string, number>;
  kappaCalibration: Record<string, unknown> | null;
  sessionLimits: SessionLimits;
  maxSessionsPerDay: number;
  maxMemoryCalls: number;
  memoryMode: 'full';
  triggers: AgentTriggerConfig;
  cadence: { cycleSec: number; checkSec: number; staticCacheTtl: '1h' };
  promptVersion: string;
  briefingVersion: string;
  staticPrefixTokens: number;
  providerDefaults: {
    dev: { provider: 'openai-compatible'; model: string; reasoningEffort: string; price: Record<string, number>; parallelToolCalls: false; toolChoice: 'auto' };
    claudeFinal: { provider: 'anthropic'; sonnet: { model: string; thinking: 'between_tools' }; haiku: { model: string; thinking: 'disabled' }; toolChoice: 'auto' };
    budget: { dailyCapUsd: number; runCapUsd: number };
  };
  dataFloors: { dev: string; holdout2: string };
  windows: Record<string, { start: string; end: string }>;
}

export function buildFrozenAgentParams(kappaCalibration: Record<string, unknown> | null, appetite: RiskAppetite = DEFAULT_APPETITE): FrozenAgentParams {
  return {
    version: 1,
    label: 'REPLAY',
    engineVersion: AGENT_ENGINE_VERSION,
    frozenAt: new Date().toISOString(),
    note: 'Agent-mode configuration frozen BEFORE any HOLDOUT-2 run (research/17 §7). engine-1.1 has no tuned parameters; the earn params below only set the pot ledger (staking, mandate) and costs.',
    appetite,
    riskBudgets: RISK_BUDGETS,
    mandate: { ...DEFAULT_MANDATE },
    earnParams: DEFAULT_EARN_PARAMS,
    costs: DEFAULT_EARN_COSTS,
    kappaFee: { ...KAPPA_FEE, ...KAPPA_FEE_V1 },
    kappaCalibration,
    sessionLimits: { ...DEFAULT_SESSION_LIMITS },
    maxSessionsPerDay: 24,
    maxMemoryCalls: 3,
    memoryMode: 'full',
    triggers: { ...DEFAULT_AGENT_TRIGGERS },
    cadence: { cycleSec: 3600, checkSec: 300, staticCacheTtl: '1h' },
    promptVersion: agentPromptVersion(),
    briefingVersion: BRIEFING_VERSION,
    staticPrefixTokens: staticPrefixTokens(),
    providerDefaults: {
      dev: { provider: 'openai-compatible', model: DEV_MODEL_DEFAULT.model, reasoningEffort: DEV_MODEL_DEFAULT.reasoningEffort, price: { ...DEV_MODEL_DEFAULT.price }, parallelToolCalls: false, toolChoice: 'auto' },
      claudeFinal: { provider: 'anthropic', sonnet: { model: CLAUDE_MODELS.sonnet, thinking: 'between_tools' }, haiku: { model: CLAUDE_MODELS.haiku, thinking: 'disabled' }, toolChoice: 'auto' },
      budget: { dailyCapUsd: 5, runCapUsd: 60 },
    },
    dataFloors: { dev: iso(DEV_MIN_DATA_TS), holdout2: iso(HOLDOUT2_MIN_DATA_TS) },
    windows: { tune: { start: TUNE.startIso, end: TUNE.endIso }, validate: { start: VALIDATE.startIso, end: VALIDATE.endIso }, holdout2: { start: HOLDOUT2.startIso, end: HOLDOUT2.endIso } },
  };
}

export function readFrozenAgent(file = FROZEN_AGENT_JSON): FrozenAgentParams {
  if (!existsSync(file)) throw new Error(`no frozen agent configuration (${file}): run \`npx tsx scripts/replay-agent.ts agent freeze\` first`);
  return JSON.parse(readFileSync(file, 'utf8')) as FrozenAgentParams;
}

/** The code must still match the frozen configuration (engine version, κ_fee, prompt version, limits, triggers). */
export function frozenMismatches(fz: FrozenAgentParams): string[] {
  const now = buildFrozenAgentParams(null, fz.appetite);
  const out: string[] = [];
  if (fz.engineVersion !== now.engineVersion) out.push(`engineVersion ${fz.engineVersion} ≠ ${now.engineVersion}`);
  if (hashObject(fz.kappaFee) !== hashObject(now.kappaFee)) out.push(`κ_fee ${JSON.stringify(fz.kappaFee)} ≠ code ${JSON.stringify(now.kappaFee)}`);
  if (fz.promptVersion !== now.promptVersion) out.push(`promptVersion ${fz.promptVersion.slice(0, 12)} ≠ code ${now.promptVersion.slice(0, 12)}`);
  if (hashObject(fz.sessionLimits) !== hashObject(now.sessionLimits)) out.push('session limits differ');
  if (hashObject(fz.triggers) !== hashObject(now.triggers)) out.push('trigger settings differ');
  if (hashObject(fz.riskBudgets) !== hashObject(now.riskBudgets)) out.push('risk budgets differ');
  return out;
}

/** Configuration identity of an agent-mode run. */
export function agentConfigKey(fz: Pick<FrozenAgentParams, 'engineVersion' | 'kappaFee' | 'mandate' | 'sessionLimits' | 'triggers' | 'promptVersion'>, decider: 'engine' | 'agent', appetite: RiskAppetite, model: string | null): string {
  return hashObject({ kind: 'agent-mode', decider, appetite, engineVersion: fz.engineVersion, kappaFee: fz.kappaFee, mandate: fz.mandate, limits: fz.sessionLimits, triggers: fz.triggers, model: decider === 'agent' ? model : null, promptVersion: decider === 'agent' ? fz.promptVersion : null });
}

/** Runs (done or running) on HOLDOUT-2 with this configuration key (report.configKey) or run id. */
export function holdout2RunsOf(db: DB, key: string | null, runId: string | null): Array<{ id: string; status: string }> {
  const rows = db.prepare(`SELECT id, status, window_start, window_end, report_json FROM runs WHERE mode LIKE 'replay%' AND status IN ('done', 'running', 'failed')`).all() as Array<{ id: string; status: string; window_start: number | null; window_end: number | null; report_json: string | null }>;
  return rows
    .filter((r) => {
      if (runId !== null && r.id === runId) return true;
      if (key === null || r.window_start === null) return false;
      if (!windowsOverlap(r.window_start, r.window_end ?? r.window_start + 1, HOLDOUT2.start, HOLDOUT2.end)) return false;
      try {
        return r.report_json !== null && (JSON.parse(r.report_json) as { configKey?: string }).configKey === key;
      } catch {
        return false;
      }
    })
    .map((r) => ({ id: r.id, status: r.status }));
}

// ───────────────────────────── child processes ─────────────────────────────

function runWorker(args: string[], prefix: string, out: (s: string) => void): Promise<number> {
  return new Promise((res) => {
    const script = resolve(dirname(fileURLToPath(import.meta.url)), 'replay-agent-worker.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const relay = (buf: Buffer) => {
      for (const line of buf.toString().split('\n')) if (line.trim()) out(`${prefix} ${line}`);
    };
    child.stdout.on('data', relay);
    child.stderr.on('data', relay);
    child.on('close', (code) => res(code ?? 1));
  });
}

// ───────────────────────────── commands ─────────────────────────────

interface Ctx {
  out: (s: string) => void;
  err: (s: string) => void;
  deps: AgentCliDeps;
  db: () => DB;
}

function regen(c: Ctx, db: DB): void {
  if (c.deps.noResults) return;
  try {
    writeAgentResultsMd({ db, frozenFile: c.deps.frozenFile ?? FROZEN_AGENT_JSON });
    c.out(`wrote ${AGENT_RESULTS_MD}`);
  } catch (e) {
    c.err(`AGENT_RESULTS.md not regenerated: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function cmdKappa(flags: Flags, c: Ctx): Promise<number> {
  const db = c.db();
  const days = numFlag(flags, 'days', 77);
  const end = Math.min(VALIDATE.end, TUNE.start + (days - 1) * 86_400 + 7 * 86_400);
  c.out(`REPLAY κ_fee scan: week starts ${TUNE.startIso} → ${iso(end - 7 * 86_400)} (daily, ≤ ${days}), data floor ${iso(DEV_MIN_DATA_TS)}, DEV only`);
  const r = await kappaFeeScan(db, { start: TUNE.start, end, minDataTs: DEV_MIN_DATA_TS, log: c.out });
  for (const [k, v] of Object.entries(r.byVariant)) {
    c.out(`  ${k.padEnd(10)} n=${v.n} sim(κ=1) $${v.simUsd.toFixed(2)} ledger $${v.ledgerUsd.toFixed(2)} → ratio ${v.ratio.toFixed(3)} (TUNE ${v.ratioTune?.toFixed(3) ?? '–'}, VALIDATE ${v.ratioValidate?.toFixed(3) ?? '–'}, weekly median ${v.weeklyRatioMedian?.toFixed(3) ?? '–'})`);
  }
  c.out(`  pool 9 pooled (both widths): ratio ${r.pooledPool9.ratio.toFixed(3)} over ${r.weeks} weeks (${r.runtimeSec.toFixed(0)} s)`);
  writeJson(KAPPA_JSON, { ...r, createdAt: new Date().toISOString() });
  c.out(`stored ${KAPPA_JSON}`);
  return 0;
}

function cmdFreeze(flags: Flags, c: Ctx): number {
  const file = c.deps.frozenFile ?? FROZEN_AGENT_JSON;
  const appetite = appetiteOf(flags, DEFAULT_APPETITE);
  let calib: Record<string, unknown> | null = null;
  if (existsSync(KAPPA_JSON)) {
    const k = JSON.parse(readFileSync(KAPPA_JSON, 'utf8')) as { byVariant?: unknown; pooledPool9?: unknown; weeks?: number; method?: string; start?: number; end?: number };
    calib = { method: k.method, weeks: k.weeks, windowStart: k.start !== undefined ? iso(k.start) : null, lastWeekEnd: k.end !== undefined ? iso(k.end) : null, byVariant: k.byVariant, pooledPool9: k.pooledPool9, file: 'data/replay/kappa-fee.json' };
  }
  const next = buildFrozenAgentParams(calib, appetite);
  if (existsSync(file)) {
    const prev = readFrozenAgent(file);
    const db = c.db();
    const used = holdout2RunsOf(db, agentConfigKey(prev, 'engine', prev.appetite, null), H2_ENGINE_RUN(prev.appetite));
    const changed = frozenMismatches(prev).length > 0 || prev.appetite !== appetite;
    if (used.length && changed && !flags.has('force-rerun')) {
      c.err(`refusing agent freeze: the frozen configuration already ran on HOLDOUT-2 (${used.map((u) => u.id).join(', ')}) and the new one differs; --force-rerun overrides`);
      return 2;
    }
  }
  writeJson(file, next);
  c.out(`froze the agent configuration → ${file}: engine ${next.engineVersion}, appetite ${next.appetite}, κ_fee ${JSON.stringify(next.kappaFee)}, prompt ${next.promptVersion.slice(0, 16)}…`);
  return 0;
}

async function cmdEngine(flags: Flags, c: Ctx): Promise<number> {
  const names = strFlag(flags, 'window', 'validate').split(',').map((s) => s.trim()).filter(Boolean);
  let appetite: RiskAppetite;
  try {
    appetite = appetiteOf(flags, DEFAULT_APPETITE);
    for (const n of names) devWindow(n);
  } catch (e) {
    c.err(`refusing agent engine: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  if (names.length > 1) {
    const jobs = Math.max(1, Math.min(numFlag(flags, 'jobs', names.length), 6));
    c.out(`agent engine: ${names.length} windows as parallel workers (jobs ${jobs})`);
    let failed = 0;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(jobs, names.length) }, async () => {
        while (next < names.length) {
          const n = names[next++] as string;
          const args = ['agent', 'engine', '--window', n, '--appetite', appetite, ...(flags.has('replace') ? ['--replace'] : [])];
          if ((await runWorker(args, `[${n}]`, c.out)) !== 0) failed += 1;
        }
      }),
    );
    regen(c, c.db());
    return failed ? 1 : 0;
  }
  const w = devWindow(names[0] as string);
  const db = c.db();
  const days = numFlag(flags, 'days', 0);
  const end = days > 0 ? Math.min(w.end, w.start + days * 86_400) : w.end;
  const runId = `${DEV_ENGINE_RUN(w.name, appetite)}${days > 0 ? `-d${days}` : ''}`;
  if (db.prepare('SELECT 1 FROM runs WHERE id = ?').get(runId) && !flags.has('replace')) {
    c.err(`refusing agent engine: run ${runId} already exists (no silent re-runs); pass --replace to delete and re-run it`);
    return 2;
  }
  c.out(`REPLAY agent engine: ${w.name.toUpperCase()} ${w.startIso} → ${iso(end)} (${(end - w.start) / 86_400} d), engine ${AGENT_ENGINE_VERSION}, appetite ${appetite}, data floor ${iso(DEV_MIN_DATA_TS)}, κ_fee ${JSON.stringify(KAPPA_FEE)}`);
  const rep = await runAgentReplay({
    db,
    window: asWindow(w, end),
    decider: 'engine',
    appetite,
    minDataTs: DEV_MIN_DATA_TS,
    runId,
    replace: flags.has('replace'),
    mode: w.name === 'tune' ? 'replay-tune' : 'replay-test',
    label: `AGENT ${w.name.toUpperCase()} · engine policy ${AGENT_ENGINE_VERSION} (${appetite})`,
    includeBaselines: !flags.has('no-baselines'),
    log: c.out,
    extra: { configKey: hashObject({ kind: 'agent-mode-dev', decider: 'engine', appetite, kappa: KAPPA_FEE, engine: AGENT_ENGINE_VERSION }) },
    ...(c.deps.runOverrides ?? {}),
  });
  printSummary(rep, c.out);
  regen(c, db);
  return 0;
}

export function printSummary(rep: AgentReplayReport, out: (s: string) => void): void {
  const m = rep.strategies[rep.agentKey];
  const f = rep.strategies.farmer_p2_w1;
  const ww = rep.worstWeek[rep.agentKey];
  if (!m) return;
  const rs = rep.requestStats as { requests: number; failedAttempts: number; retries: number; unrecovered: number; byCause: Record<string, number>; waitMs: number } | null | undefined;
  if (rs) out(`LLM requests ${rs.requests}: failed attempts ${rs.failedAttempts} ${JSON.stringify(rs.byCause)}, retries ${rs.retries} (back-off ${(rs.waitMs / 1000).toFixed(0)} s), unrecovered ${rs.unrecovered}`);
  out(
    `done ${rep.runId}: vs hold ${m.excessVsHoldUsd.toFixed(2)}, vs unmanaged ${m.excessVsUnmanagedUsd?.toFixed(2) ?? '–'}, vs farmer ${f ? (m.excessVsHoldUsd - f.excessVsHoldUsd).toFixed(2) : '–'}; fees ${m.attribution.feesUsd.toFixed(2)} incentives ${m.attribution.incentivesUsd.toFixed(2)} staking ${m.attribution.stakingUsd.toFixed(2)} costs ${m.attribution.costsUsd.toFixed(2)}; sessions ${rep.process.sessions}, executed ${rep.process.executedSessions}, rule fires ${rep.process.ruleFires}; worst week ${ww?.worstPctNav?.toFixed(2) ?? '–'}% (budget ${rep.riskBudget.worstWeekPctNav}%); ${rep.runtimeSec.toFixed(0)} s`,
  );
}

function holdout2Ack(flags: Flags, c: Ctx, what: string): boolean {
  if (flags.has('holdout2')) return true;
  c.err(`refusing ${what}: HOLDOUT-2 (${HOLDOUT2.startIso} → ${HOLDOUT2.endIso}) is run once per frozen configuration; pass --holdout2 to acknowledge`);
  return false;
}

function refusePrior(prior: Array<{ id: string; status: string }>, flags: Flags, c: Ctx, what: string): boolean {
  if (prior.length === 0 || flags.has('force-rerun')) return false;
  c.err(`refusing ${what}: this configuration already ran on HOLDOUT-2 (${prior.map((p) => `${p.id} [${p.status}]`).join(', ')}); a second run would be a second look. --force-rerun overrides.`);
  return true;
}

async function cmdBaselines(flags: Flags, c: Ctx, forceWindow?: string): Promise<number> {
  const name = forceWindow ?? strFlag(flags, 'window', 'validate');
  const isH2 = name === 'holdout2';
  let w: NamedWindow;
  try {
    w = isH2 ? HOLDOUT2 : devWindow(name);
  } catch (e) {
    c.err(`refusing agent baselines: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  if (isH2 && !holdout2Ack(flags, c, 'agent baselines on HOLDOUT-2')) return 2;
  const db = c.db();
  const minDataTs = isH2 ? HOLDOUT2_MIN_DATA_TS : DEV_MIN_DATA_TS;
  if (isH2 && refusePrior(holdout2RunsOf(db, null, BASELINE_RUN('holdout2', 'hold')), flags, c, 'holdout2 baselines')) return 2;
  const t0 = performance.now();
  const src = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, now: w.start, minDataTs });
  const bl = computeEarnBaselines({ source: src, start: w.start, end: w.end, allowHoldout: false, log: c.out });
  for (const b of bl.results) {
    const runId = BASELINE_RUN(w.name, b.name);
    deleteRun(db, runId);
    const report = finiteOrNull({
      kind: 'earn-replay-baseline-report',
      label: 'REPLAY',
      runId,
      window: w.name,
      windowStart: w.start,
      windowEnd: w.end,
      windowDays: windowDays(w),
      minDataTs,
      baseline: b.name,
      description: b.description,
      entryCostUsd: b.entryCostUsd,
      recenters: b.recenters,
      recentersSkipped: b.recentersSkipped,
      events: b.events.slice(0, 500),
      warnings: b.warnings,
      strategies: { [b.name]: b.metrics },
      configKey: `baseline:${b.name}`,
    });
    db.transaction(() => {
      db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, 'replay-baseline', ?, ?, ?, ?, ?, 'done', ?)`).run(
        runId,
        `AGENT ${w.name.toUpperCase()} · ${b.description}`,
        Date.now(),
        w.start,
        w.end,
        JSON.stringify({ mode: 'replay-baseline', engineVersion: EARN_ENGINE_VERSION, earning: { enabled: true, baseline: b.name }, baseline: b.name, description: b.description, bookStartUsd: 2000, minDataTs }),
        JSON.stringify(report),
      );
      const ins = db.prepare(`INSERT OR REPLACE INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const p of b.points) {
        const held = Object.values(p.inRange) as boolean[];
        const ir = held.length === 0 ? null : held.every(Boolean) ? 1 : 0;
        const fees = Object.values(p.feesUsd).reduce((a: number, x) => a + (x ?? 0), 0);
        ins.run(runId, p.ts, p.S, p.navUsd, p.holdNavUsd, p.unmanagedNavUsd, fees, p.costsUsd, ir, JSON.stringify({ baseline: b.name, R: p.R, switches: p.switches, turnoverUsd: p.turnoverUsd, incentivesUsd: p.incentivesUsd, stakingUsd: p.stakingUsd, usdShare: p.usdShare, sauceShare: p.sauceShare }));
      }
    })();
  }
  c.out(`REPLAY agent baselines on ${w.name} (${w.startIso} → ${w.endIso}, data floor ${iso(minDataTs)}) in ${((performance.now() - t0) / 1000).toFixed(1)} s:`);
  for (const l of earnBaselineTable(bl)) c.out(l);
  regen(c, db);
  return 0;
}


/** `--week A|B`: one pre-registered HOLDOUT-2 week instead of the whole window (run ids and config keys get the week). */
function h2Window(flags: Flags): { w: NamedWindow; suffix: string; week: 'A' | 'B' | null } {
  const v = flags.get('week');
  if (v === undefined) return { w: HOLDOUT2, suffix: '', week: null };
  const k = String(v).toUpperCase();
  if (k !== 'A' && k !== 'B') throw new Error(`unknown --week ${String(v)} (A | B)`);
  return { w: H2_WEEKS[k], suffix: `-w${k}`, week: k };
}

async function cmdH2Engine(flags: Flags, c: Ctx): Promise<number> {
  if (!holdout2Ack(flags, c, 'agent holdout2 engine')) return 2;
  let fz: FrozenAgentParams;
  try {
    fz = readFrozenAgent(c.deps.frozenFile ?? FROZEN_AGENT_JSON);
  } catch (e) {
    c.err(String(e instanceof Error ? e.message : e));
    return 1;
  }
  const mism = frozenMismatches(fz);
  if (mism.length) {
    c.err(`refusing agent holdout2 engine: the code no longer matches the frozen configuration (${mism.join('; ')}); re-freeze deliberately first`);
    return 2;
  }
  const appetite = appetiteOf(flags, fz.appetite);
  const db = c.db();
  let hw: ReturnType<typeof h2Window>;
  try {
    hw = h2Window(flags);
  } catch (e) {
    c.err(`refusing agent holdout2 engine: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const runId = `${H2_ENGINE_RUN(appetite)}${hw.suffix}`;
  const baseKey = agentConfigKey(fz, 'engine', appetite, null);
  const key = hw.week ? hashObject({ base: baseKey, week: hw.week }) : baseKey; // whole-window key unchanged
  if (refusePrior(holdout2RunsOf(db, key, runId), flags, c, 'agent holdout2 engine')) return 2;
  c.out(`REPLAY agent holdout2 engine: ${hw.w.name} ${hw.w.startIso} → ${hw.w.endIso} (${windowDays(hw.w)} d), frozen ${fz.engineVersion} (${fz.frozenAt}), appetite ${appetite}, κ_fee ${JSON.stringify(fz.kappaFee)}, data floor ${iso(HOLDOUT2_MIN_DATA_TS)}`);
  const rep = await runAgentReplay({
    db,
    window: asWindow(hw.w),
    decider: 'engine',
    appetite,
    minDataTs: HOLDOUT2_MIN_DATA_TS,
    allowHoldout2: true,
    runId,
    replace: flags.has('force-rerun'),
    mode: 'replay-test',
    label: `HOLDOUT-2${hw.week ? ` week ${hw.week}` : ''} · engine policy ${fz.engineVersion} (${appetite}, frozen ${fz.frozenAt})`,
    params: fz.earnParams,
    costs: fz.costs,
    mandate: fz.mandate,
    limits: fz.sessionLimits,
    maxSessionsPerDay: fz.maxSessionsPerDay,
    triggers: fz.triggers,
    log: c.out,
    extra: { holdout2: true, configKey: key, frozenAt: fz.frozenAt, week: hw.week },
    ...(c.deps.runOverrides ?? {}),
  });
  printSummary(rep, c.out);
  regen(c, db);
  return 0;
}

async function cmdH2Base(flags: Flags, c: Ctx): Promise<number> {
  if (!holdout2Ack(flags, c, 'holdout2 base')) return 2;
  const { readFrozen } = await import('./replay.ts');
  const fz = readFrozen();
  const params = { ...fz.params, paths: 2000 };
  const provider = new StubProvider();
  const key = hashObject({ kind: 'base', params, provider: provider.name, model: provider.model });
  const db = c.db();
  if (refusePrior(holdout2RunsOf(db, key, H2_BASE_RUN), flags, c, 'holdout2 base')) return 2;
  c.out(`REPLAY holdout2 base: HOLDOUT-2 ${HOLDOUT2.startIso} → ${HOLDOUT2.endIso} (${windowDays(HOLDOUT2)} d), frozen BASE params (λ=${params.lambda} buf=$${params.bufferUsdFloor} widths=${params.widths.join('/')}) from ${fz.tuneRunId}, engine only, data floor ${iso(HOLDOUT2_MIN_DATA_TS)}`);
  const rep = await runReplay({
    db,
    window: asWindow(HOLDOUT2),
    mode: 'replay-test',
    params,
    feeCalibration: fz.feeCalibration,
    provider,
    anonymize: true,
    heartbeatSec: 3600,
    label: `HOLDOUT-2 · base agent, engine only (frozen ${fz.frozenAt})`,
    runId: H2_BASE_RUN,
    replace: flags.has('force-rerun'),
    minDataTs: HOLDOUT2_MIN_DATA_TS,
    log: c.out,
    extra: { holdout2: true, configKey: key, frozenFrom: fz.tuneRunId, frozenAt: fz.frozenAt },
  });
  const m = rep.strategies[rep.agentKey];
  c.out(`done ${H2_BASE_RUN}: vs hold ${m?.excessVsHoldUsd.toFixed(2)}, vs unmanaged ${m?.excessVsUnmanagedUsd?.toFixed(2)}, switches ${m?.switches}, ${rep.cycles} cycles, ${rep.runtimeSec.toFixed(0)} s`);
  regen(c, db);
  return 0;
}

async function cmdH2Earn10(flags: Flags, c: Ctx): Promise<number> {
  if (!holdout2Ack(flags, c, 'holdout2 earn10')) return 2;
  const fz = loadFrozenEarnParams(FROZEN_EARN_PARAMS_FILE);
  const params = { ...fz.params, base: { ...fz.params.base, paths: 2000 } };
  const provider = new StubProvider();
  const key = hashObject({ kind: 'earn', params: { ...params, mandate: fz.mandate }, provider: provider.name, model: provider.model });
  const db = c.db();
  if (refusePrior(holdout2RunsOf(db, key, H2_EARN10_RUN), flags, c, 'holdout2 earn10')) return 2;
  c.out(`REPLAY holdout2 earn10: HOLDOUT-2 ${HOLDOUT2.startIso} → ${HOLDOUT2.endIso} (${windowDays(HOLDOUT2)} d), frozen ${EARN_ENGINE_VERSION} params from ${fz.tuneRunId ?? '?'} (λ=${params.base.lambda} haircut=${params.incentiveHaircut}), engine only, data floor ${iso(HOLDOUT2_MIN_DATA_TS)}`);
  const rep = await runEarnReplay({
    db,
    window: asWindow(HOLDOUT2),
    mode: 'replay-test',
    params,
    costs: fz.costs,
    provider,
    anonymize: true,
    callPolicy: fz.callPolicy,
    label: `HOLDOUT-2 · earning agent ${EARN_ENGINE_VERSION}, engine only (frozen ${fz.frozenAt ?? '?'})`,
    runId: H2_EARN10_RUN,
    replace: flags.has('force-rerun'),
    minDataTs: HOLDOUT2_MIN_DATA_TS,
    ...(fz.feeCalibration !== undefined ? { feeCalibration: fz.feeCalibration } : {}),
    includeBaselines: true,
    log: c.out,
    extra: { holdout2: true, configKey: key, frozenFrom: fz.tuneRunId ?? null, frozenAt: fz.frozenAt ?? null },
  });
  const m = rep.strategies[rep.agentKey];
  c.out(`done ${H2_EARN10_RUN}: vs hold ${m?.excessVsHoldUsd.toFixed(2)}, vs unmanaged ${m?.excessVsUnmanagedUsd?.toFixed(2)}, switches ${m?.switches}, ${rep.cycles} cycles, ${rep.runtimeSec.toFixed(0)} s`);
  regen(c, db);
  return 0;
}

// ───────────────────────────── LLM runs (guarded) ─────────────────────────────

interface LlmPlan {
  env: ProviderEnv;
  model: string;
  provider: ToolLoopProvider;
  fz: FrozenAgentParams;
  budget: { dailyCapUsd: number; runCapUsd: number };
}

/** Estimate first, then the guards (stub / key / --yes), then the provider. Null = refused (message printed). */
function planLlm(flags: Flags, c: Ctx, what: string, sessions: number, basis: string): LlmPlan | null {
  const e = (c.deps.env ?? (() => loadEnv() as unknown as ProviderEnv))();
  let fz: FrozenAgentParams;
  try {
    fz = readFrozenAgent(c.deps.frozenFile ?? FROZEN_AGENT_JSON);
  } catch (x) {
    c.err(String(x instanceof Error ? x.message : x));
    return null;
  }
  const model = strFlag(flags, 'model', estimateModelOf(e));
  const priceOverride = parsePriceOverride(process.env) ?? (model.includes('gpt-6-luna') ? DEV_MODEL_DEFAULT.price : undefined);
  // 1. the estimate first
  c.out(`${what} estimate (${basis}):`);
  c.out(`  configured: ${sessionCostLine({ model, sessions, ...(priceOverride ? { priceOverride } : {}) })}`);
  for (const r of agentCostTable(sessions)) if (r.model !== model) c.out(`  for reference: ${r.line}`);
  // 2. guards
  const g = agentLlmProviderGuard(e, what);
  if (!g.ok) {
    c.err(g.message);
    return null;
  }
  const y = confirmGuard(flags.has('yes'), what);
  if (!y.ok) {
    c.err(y.message);
    return null;
  }
  const budget = { dailyCapUsd: numFlag(flags, 'daily-cap', fz.providerDefaults.budget.dailyCapUsd), runCapUsd: numFlag(flags, 'cap', fz.providerDefaults.budget.runCapUsd) };
  const provider = c.deps.provider
    ? c.deps.provider(model)
    : createLoopProvider(e, {
        model,
        timeoutMs: numFlag(flags, 'timeout-ms', 120_000), // reasoning models on shared endpoints: ~15-40 s per request
        ...(priceOverride ? { priceOverride } : {}),
        ...(e.LLM_PROVIDER === 'anthropic'
          ? /haiku/.test(model)
            ? { thinking: 'disabled' as const }
            : /sonnet/.test(model)
              ? { thinking: 'between_tools' as const }
              : {}
          : // reasoning effort: OPENAI_COMPAT_REASONING_EFFORT, else the factory default 'low'
            flags.has('no-parallel-param')
            ? { parallelToolCallsParam: false }
            : {}),
      });
  return { env: e, model, provider, fz, budget };
}

async function cmdDev(flags: Flags, c: Ctx, repeat = 0, fixedRunId?: string): Promise<number> {
  let w: NamedWindow;
  try {
    w = devWindow(strFlag(flags, 'window', 'validate'));
  } catch (e) {
    c.err(`refusing agent dev: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const db = c.db();
  const engineRun = DEV_ENGINE_RUN(w.name, DEFAULT_APPETITE);
  const wantSessions = numFlag(flags, 'sessions', 0);
  const days = wantSessions > 0 ? daysForSessions(db, db.prepare('SELECT 1 FROM runs WHERE id = ?').get(engineRun) ? engineRun : null, wantSessions, windowDays(w)) : windowDays(w);
  const end = Math.min(w.end, w.start + Math.ceil(days) * 86_400);
  const est = sessionEstimate(db, db.prepare('SELECT 1 FROM runs WHERE id = ?').get(engineRun) ? engineRun : null, (end - w.start) / 86_400);
  const sessions = wantSessions > 0 ? Math.min(wantSessions, est.sessions) || wantSessions : est.sessions;
  const plan = planLlm(flags, c, `agent dev (${w.name}${wantSessions ? `, ≤ ${wantSessions} sessions` : ''})`, sessions, `${est.basis}; window ${w.startIso} → ${iso(end)}`);
  if (!plan) return 2;
  const runId = fixedRunId ?? DEV_AGENT_RUN(w.name, plan.model, repeat);
  if (db.prepare('SELECT 1 FROM runs WHERE id = ?').get(runId) && !flags.has('replace')) {
    c.err(`refusing agent dev: run ${runId} already exists (no silent re-runs); pass --replace`);
    return 2;
  }
  const rep = await runAgentReplay({
    db,
    window: asWindow(w, end),
    decider: 'agent',
    appetite: plan.fz.appetite,
    provider: plan.provider,
    budget: plan.budget,
    minDataTs: DEV_MIN_DATA_TS,
    runId,
    replace: flags.has('replace'),
    repeat,
    ...(wantSessions > 0 ? { maxSessions: wantSessions } : {}),
    mode: 'replay-test',
    label: `AGENT ${w.name.toUpperCase()} · LLM ${plan.model}${repeat ? ` (repeat ${repeat})` : ''}`,
    params: plan.fz.earnParams,
    costs: plan.fz.costs,
    mandate: plan.fz.mandate,
    limits: plan.fz.sessionLimits,
    maxSessionsPerDay: plan.fz.maxSessionsPerDay,
    triggers: plan.fz.triggers,
    log: c.out,
    extra: { configKey: agentConfigKey(plan.fz, 'agent', plan.fz.appetite, plan.model), devSample: wantSessions || null },
    ...(c.deps.runOverrides ?? {}),
  });
  printSummary(rep, c.out);
  c.out(`LLM cost $${rep.process.cost.usd.toFixed(4)} (${rep.process.sessions} sessions), budget ${JSON.stringify(rep.budget)}`);
  regen(c, db);
  return 0;
}

async function cmdH2Agent(flags: Flags, c: Ctx): Promise<number> {
  if (!holdout2Ack(flags, c, 'agent holdout2 agent')) return 2;
  const db = c.db();
  let hw: ReturnType<typeof h2Window>;
  try {
    hw = h2Window(flags);
  } catch (e) {
    c.err(`refusing agent holdout2 agent: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const engRun = `${H2_ENGINE_RUN(DEFAULT_APPETITE)}${hw.suffix}`;
  const est = sessionEstimate(db, db.prepare('SELECT 1 FROM runs WHERE id = ?').get(engRun) ? engRun : null, windowDays(hw.w));
  const plan = planLlm(flags, c, 'agent holdout2 agent', est.sessions, `${est.basis}; ${hw.w.name} ${hw.w.startIso} → ${hw.w.endIso}`);
  if (!plan) return 2;
  const mism = frozenMismatches(plan.fz);
  if (mism.length) {
    c.err(`refusing agent holdout2 agent: the code no longer matches the frozen configuration (${mism.join('; ')})`);
    return 2;
  }
  // --repeat N (≥ 1): another pass of the SAME frozen configuration on the same week (LLM noise floor / consistency);
  // the configuration is never changed between passes, so repeats measure the model's run-to-run variation.
  const repeat = Math.max(0, Math.floor(numFlag(flags, 'repeat', 0)));
  const runId = `${H2_AGENT_RUN(plan.model)}${hw.suffix}${repeat ? `-r${repeat}` : ''}`;
  const baseKey = agentConfigKey(plan.fz, 'agent', plan.fz.appetite, plan.model);
  const weekKey = hw.week ? hashObject({ base: baseKey, week: hw.week }) : baseKey; // whole-window key unchanged
  const key = repeat ? hashObject({ base: weekKey, repeat }) : weekKey;
  if (refusePrior(holdout2RunsOf(db, key, runId), flags, c, 'agent holdout2 agent')) return 2;
  const rep = await runAgentReplay({
    db,
    window: asWindow(hw.w),
    decider: 'agent',
    appetite: plan.fz.appetite,
    provider: plan.provider,
    budget: plan.budget,
    minDataTs: HOLDOUT2_MIN_DATA_TS,
    allowHoldout2: true,
    runId,
    repeat,
    replace: flags.has('force-rerun'),
    mode: 'replay-test',
    label: `HOLDOUT-2${hw.week ? ` week ${hw.week}` : ''} · LLM agent ${plan.model} (frozen ${plan.fz.frozenAt})${repeat ? ` (repeat ${repeat})` : ''}`,
    params: plan.fz.earnParams,
    costs: plan.fz.costs,
    mandate: plan.fz.mandate,
    limits: plan.fz.sessionLimits,
    maxSessionsPerDay: plan.fz.maxSessionsPerDay,
    triggers: plan.fz.triggers,
    log: c.out,
    extra: { holdout2: true, configKey: key, frozenAt: plan.fz.frozenAt, week: hw.week, repeat },
    ...(c.deps.runOverrides ?? {}),
  });
  printSummary(rep, c.out);
  regen(c, db);
  return 0;
}

/** Decision flip rate across repeats on the sessions whose snapshot hash appears in every repeat. */
export function repeatStability(db: DB, runIds: readonly string[]): { common: number; flips: number; flipRate: number | null; perRun: Array<{ runId: string; sessions: number; excessVsHoldUsd: number | null }> } {
  const maps = runIds.map((id) => {
    const rows = db.prepare(`SELECT snapshot_hash AS h, chosen, action FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') = 'session'`).all(id) as Array<{ h: string; chosen: string; action: string }>;
    return new Map(rows.map((r) => [r.h, r.action === 'EXECUTE' ? r.chosen : 'HOLD']));
  });
  const first = maps[0] ?? new Map<string, string>();
  let common = 0;
  let flips = 0;
  for (const [h, d] of first) {
    if (!maps.every((m) => m.has(h))) continue;
    common += 1;
    if (maps.some((m) => m.get(h) !== d)) flips += 1;
  }
  return {
    common,
    flips,
    flipRate: common ? flips / common : null,
    perRun: runIds.map((id, i) => {
      const r = readAgentReport(db, id);
      return { runId: id, sessions: maps[i]?.size ?? 0, excessVsHoldUsd: r ? (r.strategies[r.agentKey]?.excessVsHoldUsd ?? null) : null };
    }),
  };
}

async function cmdRepeat(flags: Flags, c: Ctx): Promise<number> {
  const k = Math.max(2, Math.min(numFlag(flags, 'k', 3), 5));
  const ids: string[] = [];
  for (let i = 1; i <= k; i++) {
    const code = await cmdDev(flags, c, i);
    if (code !== 0) return code;
    const e = (c.deps.env ?? (() => loadEnv() as unknown as ProviderEnv))();
    ids.push(DEV_AGENT_RUN(devWindow(strFlag(flags, 'window', 'validate')).name, strFlag(flags, 'model', estimateModelOf(e)), i));
  }
  const s = repeatStability(c.db(), ids);
  c.out(`repeat stability: ${s.common} sessions in all ${k} repeats, ${s.flips} flipped (${s.flipRate === null ? '–' : (s.flipRate * 100).toFixed(1)}%); per run ${s.perRun.map((p) => `${p.runId}: ${p.sessions} sessions, vs hold ${p.excessVsHoldUsd?.toFixed(2) ?? '–'}`).join('; ')}`);
  writeJson(resolve(ROOT, 'data', 'replay', `agent-repeat-${Date.now().toString(36)}.json`), { label: 'REPLAY', kind: 'agent-repeat', createdAt: new Date().toISOString(), runs: ids, ...s });
  return 0;
}

function cmdReport(pos: string[], c: Ctx): number {
  const id = pos[0];
  if (!id) {
    c.err('usage: report <runId>');
    return 1;
  }
  const db = c.db();
  const r = readAgentReport(db, id);
  if (!r) {
    const raw = db.prepare('SELECT report_json FROM runs WHERE id = ?').get(id) as { report_json: string | null } | undefined;
    if (!raw?.report_json) {
      c.err(`no report for ${id}`);
      return 1;
    }
    c.out(raw.report_json);
    return 0;
  }
  printSummary(r, c.out);
  c.out(JSON.stringify({ process: r.process, worstWeek: r.worstWeek[r.agentKey], budget: r.budget }, null, 1));
  return 0;
}

// ───────────────────────────── dispatch ─────────────────────────────

export const AGENT_HELP = `AGENT-MODE REPLAY CLI — npx tsx scripts/replay-agent.ts <agent|holdout2|report> …
  agent kappa [--days 77]                                κ_fee calibration on DEV weeks (data/replay/kappa-fee.json)
  agent freeze [--appetite balanced]                     write config/frozen-agent-params.json
  agent engine --window tune|validate[,…] [--days n] [--replace]   engine decider (earn-1.1.0, no LLM) on a DEV window
  agent baselines --window tune|validate|holdout2 [--holdout2]   earning baselines as replay-baseline runs
  agent holdout2 engine --holdout2 [--force-rerun]       frozen engine-1.1 policy on HOLDOUT-2 (once)
  agent dev --window validate --sessions <n> [--model m] [--cap USD] --yes   LLM agent sample (estimate first, guarded)
  agent holdout2 agent --holdout2 [--model m] --yes      final LLM run on HOLDOUT-2 (estimate first, guarded, once)
  agent repeat --k 3 --window validate --sessions <n> --yes   stability noise floor (LLM, guarded)
  agent results | agent rereport <runId> [--window w]    AGENT_RESULTS.md / recompute a report from the run's rows
  holdout2 base|earn10|baselines --holdout2 [--force-rerun]   frozen base / earn-1.0.0 / baselines on HOLDOUT-2 (once)
  report <runId>`;

export async function runAgentCli(argv: readonly string[], deps: AgentCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  let dbc: DB | null = null;
  const { cmd, pos, flags } = parseArgs(argv);
  // --no-regen: skip the AGENT_RESULTS.md rewrite at the end of a run (it peaks at several GB; regenerate once with
  // `agent results` after parallel runs).
  const runDeps: AgentCliDeps = flags.has('no-regen') ? { ...deps, noResults: true } : deps;
  const c: Ctx = { out, err, deps: runDeps, db: () => (dbc ??= (deps.db ?? openReplayDb)()) };
  const sub = pos[0] ?? '';
  if (cmd === 'report') return cmdReport(pos, c);
  if (cmd === 'holdout2') {
    if (sub === 'base') return cmdH2Base(flags, c);
    if (sub === 'earn10') return cmdH2Earn10(flags, c);
    if (sub === 'baselines') return cmdBaselines(flags, c, 'holdout2');
    if (sub === 'engine') return cmdH2Engine(flags, c);
    if (sub === 'agent') return cmdH2Agent(flags, c);
    err('usage: holdout2 base|earn10|baselines|engine|agent --holdout2');
    return 1;
  }
  if (cmd !== 'agent') {
    out(AGENT_HELP);
    return cmd === 'help' || cmd === '--help' ? 0 : 1;
  }
  switch (sub) {
    case 'kappa':
      return cmdKappa(flags, c);
    case 'freeze':
      return cmdFreeze(flags, c);
    case 'engine':
      return cmdEngine(flags, c);
    case 'baselines':
      return cmdBaselines(flags, c);
    case 'holdout2': {
      const what = pos[1];
      if (what === 'engine') return cmdH2Engine(flags, c);
      if (what === 'agent') return cmdH2Agent(flags, c);
      err('usage: agent holdout2 engine|agent --holdout2');
      return 1;
    }
    case 'dev':
      // --repeat N: pass N of the same configuration on the same window (run id suffix -rN)
      return cmdDev(flags, c, Math.max(0, Math.floor(numFlag(flags, 'repeat', 0))));
    case 'repeat':
      return cmdRepeat(flags, c);
    case 'results': {
      regen({ ...c, deps: { ...deps, noResults: false } }, c.db());
      return 0;
    }
    case 'rereport': {
      const id = pos[1];
      if (!id) {
        err('usage: agent rereport <runId>');
        return 1;
      }
      const wn = strFlag(flags, 'window', '');
      const w = wn === 'holdout2' ? HOLDOUT2 : wn ? devWindow(wn) : null;
      const r = rebuildAgentReport(c.db(), id, { log: out, ...(w ? { window: asWindow(w), minDataTs: w === HOLDOUT2 ? HOLDOUT2_MIN_DATA_TS : DEV_MIN_DATA_TS } : {}) });
      printSummary(r, out);
      regen(c, c.db());
      return 0;
    }
    default:
      out(AGENT_HELP);
      return sub === '' || sub === 'help' ? 0 : 1;
  }
}

/**
 * Memory watchdog (2026-12-06 incident: two week-long replays grew to ~35 GB RSS each). Every replay process checks its
 * RSS every 10 s and exits (code 3, logged) above REPLAY_MAX_RSS_GB (default 4). Runs are resumable / re-runnable.
 */
export function startMemoryWatchdog(log: (s: string) => void, maxGb = Number(process.env.REPLAY_MAX_RSS_GB ?? 4)): NodeJS.Timeout {
  const t = setInterval(() => {
    const rss = process.memoryUsage().rss;
    if (rss > maxGb * 2 ** 30) {
      log(`memory watchdog: rss ${(rss / 2 ** 30).toFixed(2)} GB > ${maxGb} GB — exiting (code 3)`);
      process.exit(3);
    }
  }, 10_000);
  t.unref();
  return t;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  mkdirSync(dirname(AGENT_LOG), { recursive: true });
  const tag = `[${new Date().toISOString()} pid ${process.pid}]`;
  const log = (s: string) => appendFileSync(AGENT_LOG, `${tag} ${s}\n`);
  log(`$ replay-agent ${process.argv.slice(2).join(' ')}`);
  // --llm-profile <name>: one of the LLM_PROFILE_<NAME>_* provider profiles in .env (src/config/llm-profile.ts)
  const prof = applyLlmProfile(process.argv.slice(2));
  if (prof) {
    const m = `LLM profile ${prof.name}: ${prof.provider} ${prof.model}${prof.host ? ` @ ${prof.host}` : ''}`;
    console.log(m);
    log(m);
  }
  startMemoryWatchdog((m) => {
    console.error(m);
    log(m);
  });
  runAgentCli(process.argv.slice(2), {
    out: (s) => {
      console.log(s);
      log(s);
    },
    err: (s) => {
      console.error(s);
      log(`ERR ${s}`);
    },
  }).then(
    (code) => {
      log(`exit ${code}`);
      process.exitCode = code;
    },
    (e: unknown) => {
      const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
      console.error(msg);
      log(`FAILED ${msg}`);
      process.exitCode = 1;
    },
  );
}

export { DEV_MIN_DATA_TS, HOLDOUT2_MIN_DATA_TS };
