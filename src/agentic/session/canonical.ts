/**
 * One canonical JSON serializer for everything the model sees (briefing, tool outputs) and everything we hash
 * (transcript records). research/13 §4 (format D') and §8 (JCS).
 *
 * - `jcs(value)`: RFC 8785-style canonical JSON for hashing: object keys sorted recursively, no whitespace, numbers in
 *   the ECMAScript shortest round-trip form (what JCS prescribes), `undefined` members dropped, non-finite → null.
 *   Same bytes as `canonicalJson` in src/lib/hash.ts (reused).
 * - `render(value)`: the model-facing form = `jcs` after the display rounding `fmtNumber` (research/13 §4):
 *     · integers are kept as they are (counts, ids, sizes);
 *     · keys ending in / containing `usd` (or `nav`, `cost`, `val`): |x| < 100 → 2 decimals, else 1 decimal;
 *     · % keys (`pct…`, `…Pct`, `…PctNav`, `mu`, `p05`, `cv5`, `ww…`, `d24`, `d7`, `lo`, `hi`, `stress…`, `limit…`): 2 decimals;
 *     · basis-point keys (`…bp…`): integer when |x| > 10, else 1 decimal;
 *     · anything else (ratios, σ, VR, shares, indices): 3 significant digits below 100, 1 decimal at or above 100.
 *   Never exponent notation (|x| < 1e-6 → 0), never -0. Tables `{"c":[cols],"r":[[cells]]}` format each cell with its
 *   column name as the key; arrays inherit the key of their parent member.
 *   Validation uses full precision; the rendered value is what the model may cite (the citation check compares at this
 *   display precision, so validators must use the rendered outputs produced here).
 */
import { canonicalJson, sha256Hex } from '../../lib/hash.ts';

/** Canonical JSON (sorted keys, minimal numbers) for hashing. */
export function jcs(value: unknown): string {
  return canonicalJson(value);
}

export function sha256OfJcs(value: unknown): string {
  return sha256Hex(jcs(value));
}

type NumClass = 'usd' | 'pct' | 'bp' | 'default';

const PCT_EXACT = new Set(['mu', 'p05', 'p50', 'p95', 'cv5', 'd24', 'd7', 'lo', 'hi', 'ww', 'level', 'limit']);

/** Display class of a numeric member from its key (case-insensitive; see the module doc). */
export function numClass(key: string | undefined): NumClass {
  if (key === undefined || key === '') return 'default';
  const k = key.toLowerCase();
  // shares, ratios and indices first: "usdShare" is a ratio, not USD
  if (/(share|ratio|frac|idx|index|prob|weight|sigma|^sig|^vr|^p(loss|stay|better)|calib|kappa)/.test(k)) return 'default';
  if (k.includes('bp')) return 'bp';
  if (PCT_EXACT.has(k) || k.startsWith('pct') || k.endsWith('pct') || k.includes('pctnav') || k.startsWith('ww') || k.startsWith('stress') || k.startsWith('limit')) {
    return 'pct';
  }
  if (k.includes('usd') || k === 'nav' || k === 'cost' || k === 'val' || k === 'acc' || k.startsWith('cost')) return 'usd';
  return 'default';
}

function roundTo(x: number, decimals: number): number {
  return Number(x.toFixed(decimals));
}

/** Display rounding of one number (research/13 §4). Returns null for non-finite input. */
export function fmtNumber(x: number, key?: string): number | null {
  if (!Number.isFinite(x)) return null;
  if (x === 0 || Object.is(x, -0)) return 0;
  if (Number.isInteger(x) && Math.abs(x) < 1e15) return x;
  const ax = Math.abs(x);
  if (ax < 1e-6) return 0;
  let r: number;
  switch (numClass(key)) {
    case 'usd':
      r = ax < 100 ? roundTo(x, 2) : roundTo(x, 1);
      break;
    case 'pct':
      r = roundTo(x, 2);
      break;
    case 'bp':
      r = ax > 10 ? Math.round(x) : roundTo(x, 1);
      break;
    default:
      r = ax < 100 ? Number(x.toPrecision(3)) : roundTo(x, 1);
  }
  if (Object.is(r, -0) || Math.abs(r) < 1e-6) return 0;
  return r;
}

function isTable(v: Record<string, unknown>): v is { c: string[]; r: unknown[][] } {
  const keys = Object.keys(v);
  if (keys.length < 2 || !('c' in v) || !('r' in v)) return false;
  const c = v.c;
  const r = v.r;
  return Array.isArray(c) && c.every((x) => typeof x === 'string') && Array.isArray(r) && r.every((row) => Array.isArray(row));
}

/** Apply `fmtNumber` throughout a JSON-able value (keys drive the class). Pure; returns a new value. */
export function formatForDisplay(value: unknown, key?: string): unknown {
  if (typeof value === 'number') return fmtNumber(value, key);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((v) => formatForDisplay(v, key));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if (isTable(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        if (k === 'r') {
          out.r = (v as unknown[][]).map((row) => row.map((cell, j) => formatForDisplay(cell, obj.c[j])));
        } else {
          out[k] = formatForDisplay(v, k);
        }
      }
      return out;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = formatForDisplay(v, k);
    }
    return out;
  }
  return value;
}

/** Model-facing canonical rendering: display rounding + canonical JSON. */
export function render(value: unknown): string {
  return jcs(formatForDisplay(value));
}

/**
 * Deterministic truncation to `maxChars` of the rendered form: repeatedly drop the last element of the longest array
 * (by rendered length) until it fits; if no array is left, replace the value by a marker object.
 */
export function renderCapped(value: unknown, maxChars: number): { text: string; value: unknown; truncated: boolean } {
  let v = formatForDisplay(value);
  let text = jcs(v);
  if (text.length <= maxChars) return { text, value: v, truncated: false };
  v = structuredClone(v);
  for (let guard = 0; guard < 100_000 && text.length > maxChars; guard++) {
    const arr = longestArray(v);
    if (!arr || arr.length === 0) {
      v = { truncated: 'output too large' };
      text = jcs(v);
      break;
    }
    arr.pop();
    text = jcs(v);
  }
  return { text, value: v, truncated: true };
}

function longestArray(v: unknown): unknown[] | null {
  let best: unknown[] | null = null;
  let bestLen = -1;
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) {
      if (x.length > 0) {
        const len = jcs(x).length;
        if (len > bestLen) {
          best = x;
          bestLen = len;
        }
      }
      for (const e of x) visit(e);
    } else if (x && typeof x === 'object') {
      const obj = x as Record<string, unknown>;
      if (isTable(obj)) {
        // whole rows only: never cut cells out of a row (and never drop column names)
        if (obj.r.length > 0) {
          const len = jcs(obj.r).length;
          if (len > bestLen) {
            best = obj.r;
            bestLen = len;
          }
        }
        for (const k of Object.keys(obj).sort()) if (k !== 'c' && k !== 'r') visit((obj as Record<string, unknown>)[k]);
        return;
      }
      for (const k of Object.keys(obj).sort()) visit(obj[k]);
    }
  };
  visit(v);
  return best;
}
