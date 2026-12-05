import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { readEnvFile } from './envfile.ts';

/** Repository root (this file lives in src/config). */
export const ROOT = resolve(import.meta.dirname, '..', '..');

let loaded = false;

/** Load .env from the repo root once (Node's built-in loader, no dependency). */
export function loadEnv(): void {
  if (loaded) return;
  const file = resolve(ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
  loaded = true;
}

const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

/**
 * Agent runtime environment (.env). Deliberately has NO owner/operator key: the owner's key
 * lives only in .env.owner and is read only by owner scripts (setup, co-sign). That keeps the
 * 2-of-2 treasury meaningful — the agent process can never produce the owner's signature —
 * unless OWNER_SIGNING=auto (testnet only, src/config/owner-signing.ts): then the worker reads
 * .env.owner itself and every action it co-signs is labelled COSIGN:AUTO on-chain.
 */
const EnvSchema = z.object({
  HEDERA_NETWORK: z.enum(['testnet']).default('testnet'),
  HOT_ID: optional,
  AGENT_KEY: optional,
  TREASURY_ID: optional,
  HCS_TOPIC_ID: optional,
  OWNER_ID: optional,
  OWNER_PUBLIC_KEY: optional,
  /** manual (default) | auto — testnet only; see src/config/owner-signing.ts. */
  OWNER_SIGNING: z.enum(['manual', 'auto']).default('manual'),
  LLM_PROVIDER: z.enum(['anthropic', 'openai-compatible', 'stub']).default('stub'),
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_BASE_URL: optional,
  OPENAI_COMPAT_BASE_URL: optional,
  OPENAI_COMPAT_API_KEY: optional,
  LLM_MODEL: optional,
  LLM_FALLBACK_MODEL: optional,
  LLM_DAILY_BUDGET_USD: z.coerce.number().positive().default(3),
  BOOK_START_USD: z.coerce.number().positive().default(2000),
  REPLAY_DAYS: z.coerce.number().int().positive().default(90),
  API_PORT: z.coerce.number().int().positive().default(8787),
  CONTROL_TOKEN: optional,
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    loadEnv();
    cached = EnvSchema.parse(process.env);
  }
  return cached;
}

export const ENV_FILE = resolve(ROOT, '.env');
export const OWNER_ENV_FILE = resolve(ROOT, '.env.owner');

/** Owner credentials (Portal account). Only setup and co-sign scripts may call this. */
export function ownerEnv(): { OPERATOR_ID: string; OPERATOR_KEY: string } {
  const vals = readEnvFile(OWNER_ENV_FILE);
  const id = vals.OPERATOR_ID;
  const key = vals.OPERATOR_KEY;
  if (!id || !key) throw new Error('Owner credentials missing: put OPERATOR_ID and OPERATOR_KEY in .env.owner');
  return { OPERATOR_ID: id, OPERATOR_KEY: key };
}

/** Reset the cached env (after a setup script rewrites .env in the same process). */
export function reloadEnv(): void {
  cached = undefined;
  loaded = false;
  for (const k of Object.keys(EnvSchema.shape)) delete process.env[k];
}

/** Throw a clear error (without echoing values) when a required secret is missing. */
export function requireEnv<K extends keyof Env>(...keys: K[]): { [P in K]: NonNullable<Env[P]> } {
  const e = env();
  const missing = keys.filter((k) => e[k] === undefined || e[k] === null);
  if (missing.length) {
    throw new Error(`Missing required env vars: ${missing.join(', ')} (set them in .env; see .env.example)`);
  }
  return Object.fromEntries(keys.map((k) => [k, e[k]])) as { [P in K]: NonNullable<Env[P]> };
}
