/**
 * Anonymization of everything the model sees (live AND replay; research/17 §2, research/13 §4):
 *   POOL_1 = v2:9, POOL_2 = v1:160, POOL_3 = v2:2, POOL_4 = v1:156; TOKEN_A = HBAR, TOKEN_B = USDC, TOKEN_C = SAUCE.
 * Prices only as relative changes; no dates, ids, venue names or price levels (the briefing renderer never emits levels;
 * this module is the string/key safety net for code-generated tool outputs, plus the strict alias parser and the
 * de-anonymization of the model's `submit_decision` input back to real keys).
 */
import type { Asset, PoolKey, V2PoolKey } from '../../earn/contract.ts';
import { sha256OfJcs } from './canonical.ts';

export const POOL_ALIASES = ['POOL_1', 'POOL_2', 'POOL_3', 'POOL_4'] as const;
export type PoolAlias = (typeof POOL_ALIASES)[number];
export const V2_POOL_ALIASES = ['POOL_1', 'POOL_3'] as const;
export type V2PoolAlias = (typeof V2_POOL_ALIASES)[number];
export const TOKEN_ALIASES = ['TOKEN_A', 'TOKEN_B', 'TOKEN_C'] as const;
export type TokenAlias = (typeof TOKEN_ALIASES)[number];

export const POOL_TO_ALIAS: Readonly<Record<PoolKey, PoolAlias>> = Object.freeze({
  'v2:9': 'POOL_1',
  'v1:160': 'POOL_2',
  'v2:2': 'POOL_3',
  'v1:156': 'POOL_4',
});
export const ALIAS_TO_POOL: Readonly<Record<PoolAlias, PoolKey>> = Object.freeze({
  POOL_1: 'v2:9',
  POOL_2: 'v1:160',
  POOL_3: 'v2:2',
  POOL_4: 'v1:156',
});
export const TOKEN_TO_ALIAS: Readonly<Record<Asset, TokenAlias>> = Object.freeze({ HBAR: 'TOKEN_A', USDC: 'TOKEN_B', SAUCE: 'TOKEN_C' });

/** The alias map (hashed into the transcript header as `aliasMapHash`). */
export const ALIAS_MAP = Object.freeze({ pools: POOL_TO_ALIAS, tokens: TOKEN_TO_ALIAS, prices: { S: 'TOKEN_A in TOKEN_B', R: 'TOKEN_C in TOKEN_A' } });
export const ALIAS_MAP_HASH = sha256OfJcs(ALIAS_MAP);

export function poolAlias(pool: PoolKey): PoolAlias {
  return POOL_TO_ALIAS[pool];
}

export function isPoolAlias(s: unknown): s is PoolAlias {
  return typeof s === 'string' && (POOL_ALIASES as readonly string[]).includes(s);
}

export function isV2PoolAlias(s: unknown): s is V2PoolAlias {
  return typeof s === 'string' && (V2_POOL_ALIASES as readonly string[]).includes(s);
}

/** Strict alias → real key (exact match only; case and whitespace matter). */
export function poolFromAlias(s: unknown): PoolKey | null {
  return isPoolAlias(s) ? ALIAS_TO_POOL[s] : null;
}

export function v2PoolFromAlias(s: unknown): V2PoolKey | null {
  return isV2PoolAlias(s) ? (ALIAS_TO_POOL[s] as V2PoolKey) : null;
}

// ───────────────────────────────── string / key anonymization ─────────────────────────────────

/** Real pool keys, also inside ids like `v2:2_W1.2_F25` (not when preceded by a letter/digit or followed by a digit). */
const POOL_KEY_RE = /(?<![A-Za-z0-9])(v2:9|v1:160|v2:2|v1:156)(?!\d)/g;
const VENUE_RE = /saucer\s?swap|hedera|hashgraph|hashpack|bonzo|hiero/gi;
const HEDERA_ID_RE = /\b0\.0\.\d+\b/g;
const EVM_ADDR_RE = /\b0x[0-9a-fA-F]{40}\b/g;
const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
/** Token names inside words (keys like `sauceShare`, `hbarPerDay`) and as words. Order: WHBAR/xSAUCE before HBAR/SAUCE. */
const TOKEN_RES: Array<[RegExp, TokenAlias]> = [
  [/w?hbar/gi, 'TOKEN_A'],
  [/usdc/gi, 'TOKEN_B'],
  [/x?sauce/gi, 'TOKEN_C'],
];
const LARI_RES: RegExp[] = [/\bLARI\b/g, /^lari(?=[A-Z_0-9]|$)/, /(?<=[a-z])Lari(?=[A-Z_0-9]|$)/g];

function tokenReplacement(match: string, alias: TokenAlias): string {
  // keep keys readable: all-caps names (HBAR, xSAUCE) → TOKEN_X, otherwise (camelCase keys) tokX
  return /[A-Z]{4}/.test(match) ? alias : `tok${alias.slice(-1)}`;
}

/** Replace real pool keys, token/venue names, ledger ids, addresses and ISO dates in a string. Idempotent. */
export function anonymizeString(s: string): string {
  let out = s.replace(POOL_KEY_RE, (m) => POOL_TO_ALIAS[m as PoolKey]);
  out = out.replace(VENUE_RE, 'DEX');
  out = out.replace(HEDERA_ID_RE, '[id]');
  out = out.replace(EVM_ADDR_RE, '[addr]');
  out = out.replace(ISO_DATE_RE, '[date]');
  for (const [re, alias] of TOKEN_RES) out = out.replace(re, (m) => tokenReplacement(m, alias));
  for (const re of LARI_RES) out = out.replace(re, (m) => (m === 'LARI' ? 'INC' : m === 'lari' ? 'inc' : 'Inc'));
  return out;
}

/** Deep anonymization of a JSON-able value: object keys and string values (numbers untouched). Pure. */
export function anonymizeValue(v: unknown): unknown {
  if (typeof v === 'string') return anonymizeString(v);
  if (Array.isArray(v)) return v.map(anonymizeValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val === undefined) continue;
      out[anonymizeString(k)] = anonymizeValue(val);
    }
    return out;
  }
  return v;
}

/** Leak scan over model-facing text: the names of whatever real identifiers are present (empty = clean). */
export function leakScan(text: string, extraLiterals: readonly string[] = []): string[] {
  const found: string[] = [];
  const check = (name: string, re: RegExp): void => {
    re.lastIndex = 0;
    if (re.test(text)) found.push(name);
  };
  check('pool key', new RegExp(POOL_KEY_RE.source));
  check('token name', /hbar|usdc|sauce/i);
  check('venue', new RegExp(VENUE_RE.source, 'i'));
  check('ledger id', /\b0\.0\.\d+/);
  check('address', new RegExp(EVM_ADDR_RE.source));
  check('ISO date', /\b\d{4}-\d{2}-\d{2}\b/);
  for (const lit of extraLiterals) if (lit !== '' && text.includes(lit)) found.push(`literal ${lit}`);
  return found;
}
