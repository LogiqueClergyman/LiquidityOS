/**
 * Named LLM provider profiles: several providers / models configured side by side in .env, one selected per command
 * (`--llm-profile <name>` on the worker, the replay CLI and the probe), so models can be switched and compared without
 * editing the active settings. Each run still records its provider, model and settings (run ids carry the model).
 *
 *   LLM_PROFILE_<NAME>_PROVIDER      openai-compatible (default) | anthropic
 *   LLM_PROFILE_<NAME>_BASE_URL      OpenAI-compatible base URL (→ OPENAI_COMPAT_BASE_URL; anthropic: ANTHROPIC_BASE_URL)
 *   LLM_PROFILE_<NAME>_API_KEY       → OPENAI_COMPAT_API_KEY (anthropic: ANTHROPIC_API_KEY)
 *   LLM_PROFILE_<NAME>_MODEL         → LLM_MODEL
 *   LLM_PROFILE_<NAME>_PRICE_INPUT_PER_MTOK / _PRICE_OUTPUT_PER_MTOK / _PRICE_CACHE_READ_PER_MTOK / _PRICE_CACHE_WRITE_PER_MTOK
 *   LLM_PROFILE_<NAME>_REASONING_EFFORT / _PARALLEL_TOOL_CALLS_PARAM / _STRICT_TOOLS / _TOKEN_PARAM / _RATE_LIMIT_RETRIES
 *   LLM_PROFILE_<NAME>_TRANSIENT_RETRIES / _SERVICE_TIER / _TIER_FALLBACK_MS / _TIER_FALLBACK_PRICE_MULT
 *                                    → the OPENAI_COMPAT_* wire knobs (src/agentic/llm/factory.ts)
 *
 * A selected profile is complete: the global LLM_PRICE_* and OPENAI_COMPAT_* knob values are cleared first, so one
 * provider's prices or knobs never leak into another's run. Without --llm-profile the global values apply as before.
 * Never logs secret values.
 */
import { loadEnv } from './env.ts';

const KNOBS = ['REASONING_EFFORT', 'PARALLEL_TOOL_CALLS_PARAM', 'STRICT_TOOLS', 'TOKEN_PARAM', 'RATE_LIMIT_RETRIES', 'TRANSIENT_RETRIES', 'SERVICE_TIER', 'TIER_FALLBACK_MS', 'TIER_FALLBACK_PRICE_MULT'] as const;
const PRICES = ['INPUT_PER_MTOK', 'OUTPUT_PER_MTOK', 'CACHE_READ_PER_MTOK', 'CACHE_WRITE_PER_MTOK'] as const;

export class LlmProfileError extends Error {}

export function profileNames(src: Readonly<Record<string, string | undefined>>): string[] {
  const out = new Set<string>();
  for (const k of Object.keys(src)) {
    const m = /^LLM_PROFILE_([A-Z0-9]+)_(?:PROVIDER|BASE_URL|API_KEY|MODEL)$/.exec(k);
    if (m && (src[k] ?? '').trim() !== '') out.add(m[1]!.toLowerCase());
  }
  return [...out].sort();
}

/**
 * The environment overlay of profile `name` (keys to set; `undefined` = delete). Pure: the caller applies it.
 * Throws LlmProfileError for an unknown profile or one without a model.
 */
export function profileOverlay(name: string, src: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const P = `LLM_PROFILE_${name.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')}_`;
  const get = (k: string): string | undefined => {
    const v = src[P + k]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };
  if (!profileNames(src).includes(name.trim().toLowerCase())) {
    const known = profileNames(src);
    throw new LlmProfileError(`unknown LLM profile '${name}'${known.length ? ` (configured: ${known.join(', ')})` : ' (none configured: add LLM_PROFILE_<NAME>_* to .env)'}`);
  }
  const provider = get('PROVIDER') ?? 'openai-compatible';
  if (provider !== 'openai-compatible' && provider !== 'anthropic') throw new LlmProfileError(`${P}PROVIDER must be openai-compatible or anthropic`);
  const model = get('MODEL');
  if (!model) throw new LlmProfileError(`${P}MODEL is not set`);
  const o: Record<string, string | undefined> = { LLM_PROVIDER: provider, LLM_MODEL: model, LLM_FALLBACK_MODEL: undefined };
  for (const p of PRICES) o[`LLM_PRICE_${p}`] = get(`PRICE_${p}`);
  for (const k of KNOBS) o[`OPENAI_COMPAT_${k}`] = get(k);
  if (provider === 'anthropic') {
    o.ANTHROPIC_API_KEY = get('API_KEY');
    o.ANTHROPIC_BASE_URL = get('BASE_URL');
  } else {
    o.OPENAI_COMPAT_BASE_URL = get('BASE_URL');
    o.OPENAI_COMPAT_API_KEY = get('API_KEY');
  }
  return o;
}

/** `--llm-profile <name>` from argv (or LLM_PROFILE in the environment), else null. */
export function profileArg(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const i = argv.indexOf('--llm-profile');
  if (i >= 0) {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new LlmProfileError('--llm-profile needs a profile name');
    return v;
  }
  const e = env.LLM_PROFILE?.trim();
  return e ? e : null;
}

/**
 * Load .env, then apply the selected profile to process.env (before anything reads env()). Returns a description safe
 * to log (name, provider, model, host), or null without a profile.
 */
export function applyLlmProfile(argv: readonly string[]): { name: string; provider: string; model: string; host: string | null } | null {
  loadEnv();
  const name = profileArg(argv);
  if (!name) return null;
  const o = profileOverlay(name, process.env);
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const base = o.OPENAI_COMPAT_BASE_URL ?? o.ANTHROPIC_BASE_URL;
  let host: string | null = null;
  try {
    host = base ? new URL(base).host : null;
  } catch {
    host = null;
  }
  return { name: name.toLowerCase(), provider: o.LLM_PROVIDER!, model: o.LLM_MODEL!, host };
}
