/**
 * Command-line flags of the live worker (src/worker.ts), parsed and guarded here so the rules are testable.
 *
 *   base       (no mode flag)                       unchanged
 *   earning    --earning | EARNING_MODE=1            earn-1.0.0, unchanged
 *   agent mode --agent and/or --decider engine|agent earn-1.1.0 (research/17): --agent alone = decider 'agent';
 *              --decider implies agent mode; --appetite conservative|balanced|aggressive (default: the frozen file's
 *              appetite, else balanced). EARNING_MODE=1 in the environment is ignored in agent mode; --earning with
 *              --agent / --decider is an error (one mode per run).
 *   --default-params   only with --dry-run in earning or agent mode (a read-only demo on the code defaults)
 *   --owner-signing manual|auto   overrides OWNER_SIGNING (auto = testnet only: the worker co-signs with the owner key)
 */
import type { RiskAppetite } from '../agentic/contract.ts';
import type { AgentDecider } from '../core/loop-agent.ts';
import { APPETITES, DECIDERS } from './frozen-agent.ts';

export interface WorkerFlags {
  once: boolean;
  dryRun: boolean;
  runId?: string;
  newRun: boolean;
  keep: boolean;
  tickSec?: number;
  /** Earning mode, earn-1.0.0 (--earning or EARNING_MODE=1; false in agent mode). */
  earning: boolean;
  /** Agent mode (earn-1.1.0): the decider, or null. */
  decider: AgentDecider | null;
  /** --appetite (agent mode); undefined = the frozen file's appetite, else balanced. */
  appetite?: RiskAppetite;
  /** --dry-run (earning / agent mode) only: the code defaults instead of the frozen params. */
  defaultParams: boolean;
  /** --owner-signing manual|auto (overrides OWNER_SIGNING; auto is testnet-only, src/config/owner-signing.ts). */
  ownerSigning?: 'manual' | 'auto';
}

export function parseWorkerFlags(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): WorkerFlags {
  const val = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const agentFlag = argv.includes('--agent');
  const deciderRaw = val('--decider');
  if (argv.includes('--decider') && (deciderRaw === undefined || deciderRaw.startsWith('--'))) throw new Error('--decider needs a value: engine | agent');
  if (deciderRaw !== undefined && !(DECIDERS as readonly string[]).includes(deciderRaw)) throw new Error(`--decider must be engine or agent (got ${deciderRaw})`);
  const appetiteRaw = val('--appetite');
  if (argv.includes('--appetite') && (appetiteRaw === undefined || appetiteRaw.startsWith('--'))) throw new Error('--appetite needs a value: conservative | balanced | aggressive');
  if (appetiteRaw !== undefined && !(APPETITES as readonly string[]).includes(appetiteRaw)) throw new Error(`--appetite must be conservative, balanced or aggressive (got ${appetiteRaw})`);
  const decider: AgentDecider | null = deciderRaw !== undefined ? (deciderRaw as AgentDecider) : agentFlag ? 'agent' : null;
  if (decider && argv.includes('--earning')) throw new Error('--earning (earn-1.0.0) and --agent / --decider (agent mode, earn-1.1.0) are exclusive: one mode per run');
  if (appetiteRaw !== undefined && !decider) throw new Error('--appetite is an agent-mode flag (use it with --agent or --decider)');

  const f: WorkerFlags = {
    once: argv.includes('--once'),
    dryRun: argv.includes('--dry-run'),
    newRun: argv.includes('--new'),
    keep: argv.includes('--keep'),
    earning: !decider && (argv.includes('--earning') || env.EARNING_MODE === '1'),
    decider,
    defaultParams: argv.includes('--default-params'),
  };
  if (appetiteRaw !== undefined) f.appetite = appetiteRaw as RiskAppetite;
  const signing = val('--owner-signing');
  if (argv.includes('--owner-signing')) {
    if (signing !== 'manual' && signing !== 'auto') throw new Error('--owner-signing must be manual or auto');
    f.ownerSigning = signing;
  }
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
  if (f.defaultParams && !(f.dryRun && (f.earning || f.decider))) {
    throw new Error('--default-params is only allowed with --dry-run in earning or agent mode (the live workers run on frozen params only)');
  }
  return f;
}

/** Agent decider 'agent' needs a tool-loop provider (never the stub). Returns an error message or null. */
export function agentProviderGuard(decider: AgentDecider | null, provider: { name: string } | null, reason?: string): string | null {
  if (decider !== 'agent') return null;
  if (provider && provider.name !== 'stub') return null;
  return `decider 'agent' needs an LLM tool-loop provider (LLM_PROVIDER=anthropic with ANTHROPIC_API_KEY, or openai-compatible with OPENAI_COMPAT_BASE_URL + LLM_MODEL)${reason ? `: ${reason}` : ''}; refusing to start — run the engine policy instead with --decider engine`;
}

/** SQL filter of the runs a worker mode may resume (a run is base, earning or agent-<decider> for its whole life). */
export function runModeFilter(flags: Pick<WorkerFlags, 'earning' | 'decider'>): { sql: string; params: unknown[] } {
  const enabled = `COALESCE(CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.earning.enabled') END, 0)`;
  const decider = `CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.earning.decider') END`;
  if (flags.decider) return { sql: `${enabled} = 1 AND ${decider} = ?`, params: [flags.decider] };
  if (flags.earning) return { sql: `${enabled} = 1 AND ${decider} IS NULL`, params: [] };
  return { sql: `${enabled} = 0`, params: [] };
}
