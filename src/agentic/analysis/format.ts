/**
 * Display rounding for model-facing analysis outputs (research/13 §4 "Rounding and precision"). One small helper set
 * shared by the analysis tools (A3's tool layer may reuse it or define its own; validation and the risk budget always
 * use full precision — only the displayed, rounded value may be cited by the model).
 *
 * Kinds (all return a finite JSON-safe number, or null for a non-finite input):
 *   'ratio' | 'sigma' | 'share' | 'vr' | 'idx'  → 3 significant digits (σ and shares are given in % by the callers)
 *   'pctNav'                                     → at most 2 decimals
 *   'pct'                                        → at most 2 decimals (relative price distances, % changes)
 *   'usd'                                        → |x| < 100: 2 decimals; |x| ≥ 100: 1 decimal
 *   'bp'                                         → |x| > 10: integer; else 1 decimal
 *   'h'                                          → hours, 1 decimal
 *   'int'                                        → integer
 * Never emits exponent notation: results with |x| < 1e-6 become 0 and magnitudes are capped at 1e15.
 */

export type FmtKind = 'ratio' | 'sigma' | 'share' | 'vr' | 'idx' | 'pctNav' | 'pct' | 'usd' | 'bp' | 'h' | 'int';

const TINY = 1e-6;
const HUGE = 1e15;

function decimals(x: number, d: number): number {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

function sig(x: number, digits: number): number {
  if (x === 0) return 0;
  return Number(x.toPrecision(digits));
}

/** Round a value for display (research/13 §4). Non-finite → null. */
export function fmt(value: number, kind: FmtKind): number | null {
  if (!Number.isFinite(value)) return null;
  const a = Math.abs(value);
  let out: number;
  switch (kind) {
    case 'ratio':
    case 'sigma':
    case 'share':
    case 'vr':
    case 'idx':
      out = sig(value, 3);
      break;
    case 'pctNav':
    case 'pct':
      out = decimals(value, 2);
      break;
    case 'usd':
      out = a < 100 ? decimals(value, 2) : decimals(value, 1);
      break;
    case 'bp':
      out = a > 10 ? Math.round(value) : decimals(value, 1);
      break;
    case 'h':
      out = decimals(value, 1);
      break;
    case 'int':
      out = Math.round(value);
      break;
  }
  if (Math.abs(out) < TINY) return 0; // also normalizes −0
  if (out > HUGE) return HUGE;
  if (out < -HUGE) return -HUGE;
  return out;
}

/** `fmt` for optional values (null/undefined/non-finite → null). */
export function fmtN(value: number | null | undefined, kind: FmtKind): number | null {
  return value === null || value === undefined ? null : fmt(value, kind);
}

/** Compact table `{c: [...], r: [[...]]}` (research/13 §4 format D'). Every row must have one cell per column. */
export interface Table {
  c: string[];
  r: Array<Array<number | string | boolean | null>>;
}

export function table(cols: readonly string[], rows: ReadonlyArray<ReadonlyArray<number | string | boolean | null>>): Table {
  for (const [i, row] of rows.entries()) {
    if (row.length !== cols.length) throw new Error(`table: row ${i} has ${row.length} cells, expected ${cols.length}`);
  }
  return { c: [...cols], r: rows.map((row) => [...row]) };
}

/** Canonical minified JSON: object keys sorted, arrays in order, undefined properties dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/**
 * Invalid tool input. A3's tool layer maps it to `{ok:false, err:'ARG_RANGE', hint}`; `hint` is a fixed,
 * model-safe string listing the allowed values.
 */
export class AnalysisArgError extends Error {
  readonly code = 'ARG_RANGE' as const;
  constructor(readonly hint: string) {
    super(hint);
    this.name = 'AnalysisArgError';
  }
}
