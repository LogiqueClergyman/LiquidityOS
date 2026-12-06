/**
 * Owner-managed live agent configuration (the web app's Config view → PUT /api/agent-config).
 *
 * Stored in fetch_state ('agent_config': {version, overrides, updatedAt, updatedBy, history}); `paused` is the existing
 * emergency-pause key ('paused' = '1'), applied by the worker at the next cycle. Every other field is applied at the
 * next worker start (explicit CLI flags still win): appetite, mandate, max sessions per day, owner signing (auto is
 * testnet-only), LLM profile. The worker records the version it applied ('agent_config_applied').
 *
 * Hard limits are enforced HERE (server side), never only in the UI: the mandate stays inside the research bounds,
 * the appetite is one of the risk budgets, owner signing 'auto' is refused off testnet, the LLM profile must exist.
 */
import { RISK_BUDGETS, type RiskAppetite } from '../agentic/contract.ts';
import { DEFAULT_MANDATE, type Mandate } from '../earn/contract.ts';
import { getState, setState, type DB } from '../store/db.ts';

export interface AgentConfig {
  paused: boolean;
  appetite: RiskAppetite;
  mandate: Mandate;
  maxSessionsPerDay: number;
  ownerSigning: 'manual' | 'auto';
  llmProfile: string | null;
}

export type AgentConfigOverrides = Partial<Omit<AgentConfig, 'paused' | 'mandate'>> & { mandate?: Partial<Mandate> };

interface Range {
  min: number;
  max: number;
  step: number;
}

export interface ConfigLimits {
  appetite: { options: RiskAppetite[]; budgets: Record<string, { worstWeekPctNav: number; stressPctNav: number }> };
  mandate: { usdTarget: Range; usdBand: Range; sauceCap: Range };
  maxSessionsPerDay: Range;
  ownerSigning: { options: Array<'manual' | 'auto'> };
  llmProfile: { options: Array<string | null> };
}

export interface StoredAgentConfig {
  version: number;
  overrides: AgentConfigOverrides;
  updatedAt: string | null;
  updatedBy: string | null;
  history: Array<{ version: number; at: string; by: string; changes: Record<string, { from: unknown; to: unknown }> }>;
}

export interface ConfigContext {
  network: string;
  profiles: string[];
  defaults: Omit<AgentConfig, 'paused'>;
}

export interface Violation {
  field: string;
  message: string;
}

const KEY = 'agent_config';
const APPLIED_KEY = 'agent_config_applied';
const HISTORY_MAX = 50;

export function configLimits(ctx: ConfigContext): ConfigLimits {
  const options = Object.keys(RISK_BUDGETS) as RiskAppetite[];
  return {
    appetite: { options, budgets: Object.fromEntries(options.map((a) => [a, { worstWeekPctNav: RISK_BUDGETS[a].worstWeekPctNav, stressPctNav: RISK_BUDGETS[a].stressPctNav }])) },
    mandate: { usdTarget: { min: 0.3, max: 0.7, step: 0.05 }, usdBand: { min: 0.05, max: 0.2, step: 0.01 }, sauceCap: { min: 0, max: 0.35, step: 0.01 } },
    maxSessionsPerDay: { min: 1, max: 24, step: 1 },
    ownerSigning: { options: ctx.network === 'testnet' ? ['manual', 'auto'] : ['manual'] },
    llmProfile: { options: [null, ...ctx.profiles] },
  };
}

export function readStoredAgentConfig(db: DB): StoredAgentConfig {
  const raw = getState(db, KEY);
  if (!raw) return { version: 0, overrides: {}, updatedAt: null, updatedBy: null, history: [] };
  try {
    const j = JSON.parse(raw) as Partial<StoredAgentConfig>;
    return { version: j.version ?? 0, overrides: j.overrides ?? {}, updatedAt: j.updatedAt ?? null, updatedBy: j.updatedBy ?? null, history: Array.isArray(j.history) ? j.history : [] };
  } catch {
    return { version: 0, overrides: {}, updatedAt: null, updatedBy: null, history: [] };
  }
}

/** The effective configuration: defaults ⊕ stored overrides ⊕ the pause flag. */
export function effectiveAgentConfig(db: DB, defaults: Omit<AgentConfig, 'paused'>): AgentConfig {
  const o = readStoredAgentConfig(db).overrides;
  return {
    paused: getState(db, 'paused') === '1',
    appetite: o.appetite ?? defaults.appetite,
    mandate: { ...defaults.mandate, ...(o.mandate ?? {}) },
    maxSessionsPerDay: o.maxSessionsPerDay ?? defaults.maxSessionsPerDay,
    ownerSigning: o.ownerSigning ?? defaults.ownerSigning,
    llmProfile: o.llmProfile !== undefined ? o.llmProfile : defaults.llmProfile,
  };
}

const onGrid = (v: number, r: Range): boolean => Math.abs((v - r.min) / r.step - Math.round((v - r.min) / r.step)) < 1e-6;

function checkRange(field: string, v: unknown, r: Range, out: Violation[]): void {
  if (typeof v !== 'number' || !Number.isFinite(v)) out.push({ field, message: 'must be a number' });
  else if (v < r.min - 1e-9 || v > r.max + 1e-9) out.push({ field, message: `must be between ${r.min} and ${r.max}` });
  else if (!onGrid(v, r)) out.push({ field, message: `must be a multiple of ${r.step} from ${r.min}` });
}

/** Validate a patch against the hard limits (and the resulting mandate's consistency). Empty = valid. */
export function validateAgentConfigPatch(patch: unknown, current: AgentConfig, ctx: ConfigContext): Violation[] {
  const out: Violation[] = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return [{ field: 'config', message: 'must be an object' }];
  const lim = configLimits(ctx);
  const p = patch as Record<string, unknown>;
  const known = new Set(['paused', 'appetite', 'mandate', 'maxSessionsPerDay', 'ownerSigning', 'llmProfile']);
  for (const k of Object.keys(p)) if (!known.has(k)) out.push({ field: k, message: 'unknown field' });
  if ('paused' in p && typeof p.paused !== 'boolean') out.push({ field: 'paused', message: 'must be true or false' });
  if ('appetite' in p && !lim.appetite.options.includes(p.appetite as RiskAppetite)) out.push({ field: 'appetite', message: `must be one of ${lim.appetite.options.join(', ')}` });
  if ('mandate' in p) {
    const m = p.mandate;
    if (!m || typeof m !== 'object' || Array.isArray(m)) out.push({ field: 'mandate', message: 'must be an object' });
    else {
      const mm = m as Record<string, unknown>;
      for (const k of Object.keys(mm)) if (!['usdTarget', 'usdBand', 'sauceCap'].includes(k)) out.push({ field: `mandate.${k}`, message: 'unknown field' });
      if ('usdTarget' in mm) checkRange('mandate.usdTarget', mm.usdTarget, lim.mandate.usdTarget, out);
      if ('usdBand' in mm) checkRange('mandate.usdBand', mm.usdBand, lim.mandate.usdBand, out);
      if ('sauceCap' in mm) checkRange('mandate.sauceCap', mm.sauceCap, lim.mandate.sauceCap, out);
      const next = { ...current.mandate, ...(mm as Partial<Mandate>) };
      if (out.length === 0 && (next.usdTarget - next.usdBand < 0.2 || next.usdTarget + next.usdBand > 0.8)) out.push({ field: 'mandate.usdBand', message: 'the USD band must stay within 20%..80% of NAV' });
    }
  }
  if ('maxSessionsPerDay' in p) checkRange('maxSessionsPerDay', p.maxSessionsPerDay, lim.maxSessionsPerDay, out);
  if ('ownerSigning' in p) {
    if (p.ownerSigning !== 'manual' && p.ownerSigning !== 'auto') out.push({ field: 'ownerSigning', message: 'must be manual or auto' });
    else if (!lim.ownerSigning.options.includes(p.ownerSigning)) out.push({ field: 'ownerSigning', message: `'auto' is testnet-only (network ${ctx.network})` });
  }
  if ('llmProfile' in p && !lim.llmProfile.options.includes(p.llmProfile as string | null)) out.push({ field: 'llmProfile', message: `must be one of: default, ${ctx.profiles.join(', ') || '(no profiles configured)'}` });
  return out;
}

export class ConfigVersionConflict extends Error {}

/**
 * Apply a VALID patch (validate first): `paused` → the pause key; the rest → stored overrides, version + 1, history.
 * Throws ConfigVersionConflict when `expectedVersion` is not the stored version.
 */
export function writeAgentConfig(db: DB, patch: Partial<Omit<AgentConfig, 'mandate'>> & { mandate?: Partial<Mandate> }, expectedVersion: number, by: string, ctx: ConfigContext, now = new Date()): { config: AgentConfig; version: number } {
  return db.transaction(() => {
    const stored = readStoredAgentConfig(db);
    if (expectedVersion !== stored.version) throw new ConfigVersionConflict(`config version is ${stored.version}, not ${expectedVersion}`);
    const before = effectiveAgentConfig(db, ctx.defaults);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (patch.paused !== undefined && patch.paused !== before.paused) {
      setState(db, 'paused', patch.paused ? '1' : '0');
      changes.paused = { from: before.paused, to: patch.paused };
    }
    const o: AgentConfigOverrides = { ...stored.overrides };
    const set = <K extends keyof AgentConfigOverrides>(k: K, v: AgentConfigOverrides[K], from: unknown): void => {
      o[k] = v;
      changes[k] = { from, to: v };
    };
    if (patch.appetite !== undefined && patch.appetite !== before.appetite) set('appetite', patch.appetite, before.appetite);
    if (patch.maxSessionsPerDay !== undefined && patch.maxSessionsPerDay !== before.maxSessionsPerDay) set('maxSessionsPerDay', patch.maxSessionsPerDay, before.maxSessionsPerDay);
    if (patch.ownerSigning !== undefined && patch.ownerSigning !== before.ownerSigning) set('ownerSigning', patch.ownerSigning, before.ownerSigning);
    if (patch.llmProfile !== undefined && patch.llmProfile !== before.llmProfile) set('llmProfile', patch.llmProfile, before.llmProfile);
    if (patch.mandate) {
      const next = { ...before.mandate, ...patch.mandate };
      if (JSON.stringify(next) !== JSON.stringify(before.mandate)) set('mandate', next, before.mandate);
    }
    const version = stored.version + 1;
    const at = now.toISOString();
    const rec: StoredAgentConfig = {
      version,
      overrides: o,
      updatedAt: at,
      updatedBy: by,
      history: [...stored.history, { version, at, by, changes }].slice(-HISTORY_MAX),
    };
    setState(db, KEY, JSON.stringify(rec));
    return { config: effectiveAgentConfig(db, ctx.defaults), version };
  }).immediate();
}

/** Worker: record the configuration version it started with. */
export function markAgentConfigApplied(db: DB, version: number, now = new Date()): void {
  setState(db, APPLIED_KEY, JSON.stringify({ version, at: now.toISOString() }));
}

export function appliedAgentConfig(db: DB): { version: number; at: string } | null {
  const raw = getState(db, APPLIED_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { version: number; at: string };
  } catch {
    return null;
  }
}

export const CONFIG_DEFAULTS_FALLBACK: Omit<AgentConfig, 'paused'> = {
  appetite: 'balanced',
  mandate: { ...DEFAULT_MANDATE },
  maxSessionsPerDay: 8,
  ownerSigning: 'manual',
  llmProfile: null,
};
