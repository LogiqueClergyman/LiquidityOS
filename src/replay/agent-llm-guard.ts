/**
 * Guards and cost estimates of the LLM AGENT-MODE replays (research/17 §7; research/13 §6 session cost model).
 *
 * Every LLM path of scripts/replay-agent.ts goes through here, in this order:
 *   1. the estimate (sessions × per-session cost of the model) is printed FIRST, from the engine-decider run of the same
 *      window when it exists (its session count = the trigger count an agent run sees until the first deviation),
 *   2. `agentLlmProviderGuard` refuses the stub, a missing key / base URL / model (the provider config comes from
 *      src/config/env.ts; values are never printed),
 *   3. `confirmGuard` needs `--yes`.
 *
 * Session cost model (research/13 §6, history resent per request, prompt caching):
 *   request i of n reads the static prefix S (system + tools, cached 1 h) and the conversation so far (briefing B +
 *   (i−2) tool rounds of k = turn + result tokens, cached 5 m by the automatic cache point), writes the new suffix
 *   (B on request 1, one round k after), outputs a tool-call turn (≈ 200 tokens) + thinking T, the last one the
 *   decision (≈ 600 tokens) + T. A cold session also writes S at the 1 h rate. Replays run back to back: warm.
 * Prices: src/agent/llm/pricing.ts (Claude 5.5) or a PriceOverride (OpenAI-compatible dev models; default the
 * gpt-6-luna-class sheet of research/13 §7: 0.10 / 0.50 / cache read 0.01 / write 0.125 USD per MTok).
 */
import type { ProviderEnv } from '../agent/llm/factory.ts';
import { computeCost, type PriceOverride } from '../agent/llm/pricing.ts';
import type { LlmUsage } from '../agent/llm/types.ts';
import { canonicalTools, NUDGE_TEXT, promptVersion, SYSTEM_PROMPT } from '../agentic/session/prompt.ts';
import { createAgentTools } from '../agentic/tools/registry.ts';
import type { ToolImpls } from '../agentic/tools/types.ts';
import type { LoopToolDef } from '../agentic/contract.ts';
import type { DB } from '../store/db.ts';
import { confirmGuard, type GuardResult } from './llm-dev.ts';

export { confirmGuard };
export type { GuardResult };

/** The cheap development model (research/13 §7 "first choice") and its price sheet (OpenRouter 2026-12-05). */
export const DEV_MODEL_DEFAULT = Object.freeze({
  model: 'openai/gpt-6-luna',
  price: Object.freeze({ inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125 }) as PriceOverride,
  reasoningEffort: 'low' as const,
});

/** The final-run Claude models (src/agent/llm/pricing.ts). Sonnet with thinking between tools, Haiku without. */
export const CLAUDE_MODELS = Object.freeze({ sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' });

/** research/13 §6 token sizes (estimates; the static prefix is measured from the actual prompt + tools). */
export const SESSION_SIZES = Object.freeze({
  briefingTokens: 1100,
  toolRoundTokens: 500, // a tool-call turn (≈ 200) + its result (≈ 300)
  toolTurnOutputTokens: 200,
  finalOutputTokens: 600,
  requestsTypical: 5,
  requestsHeavy: 8,
  /** Thinking tokens per request: Sonnet between_tools ≈ 150, adaptive ≈ 800, none for Haiku / dev models at low effort. */
  thinkingSonnet: 150,
});

/** The tool definitions as sent to the model (implementation-independent). */
export function agentLoopTools(): LoopToolDef[] {
  return createAgentTools({} as ToolImpls).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputJsonSchema, strict: true }));
}

/** promptVersion = sha256(system ‖ canonical tools ‖ nudge) of the session prompt (research/17 §2). */
export function agentPromptVersion(): string {
  return promptVersion(agentLoopTools(), SYSTEM_PROMPT, NUDGE_TEXT);
}

/** Static prefix tokens (system + tools), chars / 4. */
export function staticPrefixTokens(): number {
  return Math.ceil((SYSTEM_PROMPT.length + canonicalTools(agentLoopTools()).length) / 4);
}

export interface SessionCostInput {
  model: string;
  sessions: number;
  priceOverride?: PriceOverride;
  /** Requests per session (default 5 typical). */
  requests?: number;
  thinkingPerRequest?: number;
  /** Share of sessions with a cold static prefix (default 0: replays are back to back). */
  coldShare?: number;
  staticTokens?: number;
}

export interface SessionCostEstimate {
  model: string;
  sessions: number;
  priced: boolean;
  perSessionUsd: number;
  totalUsd: number;
  usage: LlmUsage;
  notes: string[];
}

/** Per-session usage of the research/13 §6 model (warm or cold). */
export function sessionUsage(i: { requests: number; thinkingPerRequest: number; staticTokens: number; cold: boolean }): LlmUsage {
  const n = Math.max(1, Math.floor(i.requests));
  const S = i.staticTokens;
  const B = SESSION_SIZES.briefingTokens;
  const k = SESSION_SIZES.toolRoundTokens;
  let read = 0;
  let write5m = 0;
  let write1h = 0;
  let out = 0;
  for (let r = 1; r <= n; r++) {
    if (r === 1) {
      if (i.cold) write1h += S;
      else read += S;
      write5m += B;
    } else {
      read += S + B + (r - 2) * k;
      write5m += k;
    }
    out += (r < n ? SESSION_SIZES.toolTurnOutputTokens : SESSION_SIZES.finalOutputTokens) + i.thinkingPerRequest;
  }
  return { inputTokens: 0, outputTokens: out, cacheReadTokens: read, cacheWriteTokens: write5m + write1h, cacheWrite5mTokens: write5m };
}

export function estimateSessionCost(i: SessionCostInput): SessionCostEstimate {
  const notes: string[] = [];
  const requests = i.requests ?? SESSION_SIZES.requestsTypical;
  const think = i.thinkingPerRequest ?? (/sonnet/.test(i.model) ? SESSION_SIZES.thinkingSonnet : 0);
  const staticTokens = i.staticTokens ?? staticPrefixTokens();
  const cold = Math.min(1, Math.max(0, i.coldShare ?? 0));
  const warmU = sessionUsage({ requests, thinkingPerRequest: think, staticTokens, cold: false });
  const coldU = sessionUsage({ requests, thinkingPerRequest: think, staticTokens, cold: true });
  const w = computeCost(i.model, warmU, i.priceOverride);
  const c = computeCost(i.model, coldU, i.priceOverride);
  if (!w.priced) notes.push(`model ${i.model} has no price (table or override): cost reported as 0`);
  const per = (1 - cold) * w.usd + cold * c.usd;
  notes.push(`${requests} requests/session, thinking ${think} tokens/request, static prefix ${staticTokens} tokens (${cold === 0 ? 'warm' : `${Math.round(cold * 100)}% cold`})`);
  const sessions = Math.max(0, Math.floor(i.sessions));
  return { model: i.model, sessions, priced: w.priced, perSessionUsd: per, totalUsd: per * sessions, usage: warmU, notes };
}

const usd = (x: number): string => (x === 0 ? '0' : x < 0.01 ? x.toFixed(4) : x < 100 ? x.toFixed(2) : x.toFixed(0));

/** "N sessions ≈ $X on <model> ($Y/session; heavy ≈ $Z)". */
export function sessionCostLine(i: SessionCostInput): string {
  const t = estimateSessionCost(i);
  const h = estimateSessionCost({ ...i, requests: SESSION_SIZES.requestsHeavy });
  return `${t.sessions} sessions ≈ $${t.priced ? usd(t.totalUsd) : '?'} on ${t.model} ($${t.priced ? usd(t.perSessionUsd) : '?'}/session typical, ≤ $${h.priced ? usd(h.totalUsd) : '?'} if every session is heavy)`;
}

/**
 * Refuse an LLM agent-mode run without a usable tool-loop provider: the stub, Anthropic without a key, an
 * OpenAI-compatible endpoint without base URL / model. Never echoes values.
 */
export function agentLlmProviderGuard(env: Pick<ProviderEnv, 'LLM_PROVIDER'> & Partial<Pick<ProviderEnv, 'ANTHROPIC_API_KEY' | 'OPENAI_COMPAT_BASE_URL' | 'OPENAI_COMPAT_API_KEY' | 'LLM_MODEL'>>, what: string): GuardResult {
  if (env.LLM_PROVIDER === 'stub') {
    return { ok: false, code: 'STUB_PROVIDER', message: `refusing ${what}: LLM_PROVIDER=stub has no tool-loop provider (the engine decider is \`agent engine\`). Configure LLM_PROVIDER=openai-compatible (OPENAI_COMPAT_BASE_URL, OPENAI_COMPAT_API_KEY, LLM_MODEL) or anthropic (ANTHROPIC_API_KEY) in .env.` };
  }
  if (env.LLM_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) return { ok: false, code: 'MISSING_KEY', message: `refusing ${what}: LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set (put it in .env).` };
  if (env.LLM_PROVIDER === 'openai-compatible' && (!env.OPENAI_COMPAT_BASE_URL || !env.LLM_MODEL || !env.OPENAI_COMPAT_API_KEY)) {
    return { ok: false, code: 'MISSING_KEY', message: `refusing ${what}: LLM_PROVIDER=openai-compatible needs OPENAI_COMPAT_BASE_URL, OPENAI_COMPAT_API_KEY and LLM_MODEL in .env.` };
  }
  return { ok: true };
}

/** The model an estimate is for: the configured one, else the dev default. */
export function estimateModelOf(env: Pick<ProviderEnv, 'LLM_PROVIDER'> & Partial<Pick<ProviderEnv, 'LLM_MODEL'>>): string {
  if (env.LLM_MODEL) return env.LLM_MODEL;
  return env.LLM_PROVIDER === 'anthropic' ? CLAUDE_MODELS.sonnet : DEV_MODEL_DEFAULT.model;
}

/**
 * Sessions an agent run would hold on a window: the engine-decider run of that window (same triggers until the first
 * deviation), scaled to `days`; else the heartbeat floor (4/day) + 25%.
 */
export function sessionEstimate(db: DB, engineRunId: string | null, days: number): { sessions: number; basis: string } {
  if (engineRunId) {
    const r = db.prepare(`SELECT window_start AS s, window_end AS e FROM runs WHERE id = ? AND status = 'done'`).get(engineRunId) as { s: number | null; e: number | null } | undefined;
    if (r && r.s !== null && r.e !== null && r.e > r.s) {
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM cycles WHERE run_id = ? AND json_extract(decision_json, '$.kind') = 'session'`).get(engineRunId) as { n: number }).n;
      const perDay = n / ((r.e - r.s) / 86_400);
      return { sessions: Math.ceil(perDay * days), basis: `${n} sessions of ${engineRunId} (${perDay.toFixed(2)}/day) × ${days} d` };
    }
  }
  return { sessions: Math.ceil(4 * days * 1.25), basis: `no engine-decider run: heartbeat floor 4/day + 25% × ${days} d` };
}

/** Days of a sub-window holding about `sessions` sessions at the engine run's session rate (≥ 1, ≤ maxDays). */
export function daysForSessions(db: DB, engineRunId: string | null, sessions: number, maxDays: number): number {
  const perDay = sessionEstimate(db, engineRunId, 1).sessions || 5;
  return Math.max(1, Math.min(maxDays, Math.ceil(sessions / Math.max(1, perDay))));
}

/** Estimate lines for the cheap dev model and the Claude models (the document's cost table). */
export function agentCostTable(sessions: number, opts: { devPrice?: PriceOverride; devModel?: string } = {}): Array<{ model: string; line: string; totalUsd: number; perSessionUsd: number }> {
  const devModel = opts.devModel ?? DEV_MODEL_DEFAULT.model;
  const rows: SessionCostInput[] = [
    { model: devModel, sessions, priceOverride: opts.devPrice ?? DEV_MODEL_DEFAULT.price },
    { model: CLAUDE_MODELS.haiku, sessions },
    { model: CLAUDE_MODELS.sonnet, sessions },
  ];
  return rows.map((r) => {
    const e = estimateSessionCost(r);
    return { model: r.model, line: sessionCostLine(r), totalUsd: e.totalUsd, perSessionUsd: e.perSessionUsd };
  });
}
