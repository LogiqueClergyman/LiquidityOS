import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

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

const EnvSchema = z.object({
  HEDERA_NETWORK: z.enum(['testnet']).default('testnet'),
  OPERATOR_ID: optional,
  OPERATOR_KEY: optional,
  HOT_ID: optional,
  AGENT_KEY: optional,
  TREASURY_ID: optional,
  HCS_TOPIC_ID: optional,
  HUMAN_PUBLIC_KEY: optional,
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

/** Throw a clear error (without echoing values) when a required secret is missing. */
export function requireEnv<K extends keyof Env>(...keys: K[]): { [P in K]: NonNullable<Env[P]> } {
  const e = env();
  const missing = keys.filter((k) => e[k] === undefined || e[k] === null);
  if (missing.length) {
    throw new Error(`Missing required env vars: ${missing.join(', ')} (set them in .env; see .env.example)`);
  }
  return Object.fromEntries(keys.map((k) => [k, e[k]])) as { [P in K]: NonNullable<Env[P]> };
}
