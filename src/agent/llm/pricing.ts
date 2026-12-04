/**
 * LLM price table (USD per million tokens) and cost accounting.
 *
 * Source: research/05 §1.1 (Anthropic `about-claude/pricing`, global routing), verified 2026-12-05.
 * Cost per call = (uncached input × in + 5m writes × w5m + 1h writes × w1h + cache reads × read
 *                  + output × out) / 1e6. Output includes thinking tokens.
 */
import type { LlmUsage } from './types.ts';

export const PRICES_VERIFIED_AT = '2026-12-05';
export const PRICES_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing.md';

export interface PriceSheet {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWrite5mPerMTok: number;
  cacheWrite1hPerMTok: number;
}

export interface ModelPrice extends PriceSheet {
  /** Higher tier applied to the whole request when total prompt tokens exceed the threshold (Haiku 5.5). */
  longContext?: { thresholdTokens: number; price: PriceSheet };
}

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWrite5mPerMTok: 2.5, cacheWrite1hPerMTok: 4 },
  'claude-haiku-5-5': {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    cacheReadPerMTok: 0.01,
    cacheWrite5mPerMTok: 0.125,
    cacheWrite1hPerMTok: 0.2,
    longContext: {
      thresholdTokens: 100_000,
      price: { inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWrite5mPerMTok: 0.625, cacheWrite1hPerMTok: 1 },
    },
  },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWrite5mPerMTok: 5, cacheWrite1hPerMTok: 8 },
};

/** Prices for a model that is not in the table (e.g. an OpenRouter/Groq model), from env or config. */
export interface PriceOverride {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

/**
 * Normalize provider-specific ids to the table key: lower-case, strip a vendor prefix
 * (`anthropic/claude-…`, `anthropic.claude-…`) and a trailing date snapshot (`-20261001`).
 */
export function normalizeModelId(model: string): string {
  let m = model.trim().toLowerCase();
  const slash = m.lastIndexOf('/');
  if (slash >= 0) m = m.slice(slash + 1);
  m = m.replace(/^anthropic\./, '');
  m = m.replace(/-\d{8}$/, '');
  m = m.replace(/-v\d+(:\d+)?$/, ''); // bedrock-style version suffix
  return m;
}

export function lookupPrice(model: string, override?: PriceOverride): { price: ModelPrice; priced: boolean } | { price: null; priced: false } {
  const known = MODEL_PRICES[normalizeModelId(model)];
  if (known) return { price: known, priced: true };
  if (override) {
    const w = override.cacheWritePerMTok ?? override.inputPerMTok;
    return {
      price: {
        inputPerMTok: override.inputPerMTok,
        outputPerMTok: override.outputPerMTok,
        cacheReadPerMTok: override.cacheReadPerMTok ?? override.inputPerMTok,
        cacheWrite5mPerMTok: w,
        cacheWrite1hPerMTok: w,
      },
      priced: true,
    };
  }
  return { price: null, priced: false };
}

function sheetFor(price: ModelPrice, totalPromptTokens: number): PriceSheet {
  if (price.longContext && totalPromptTokens > price.longContext.thresholdTokens) return price.longContext.price;
  return price;
}

const nz = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) && v > 0 ? v : 0);

/** Exact cost of one call from reported usage. Unknown model without override → `{usd: 0, priced: false}`. */
export function computeCost(model: string, usage: LlmUsage, override?: PriceOverride): { usd: number; priced: boolean } {
  const found = lookupPrice(model, override);
  if (!found.price) return { usd: 0, priced: false };
  const input = nz(usage.inputTokens);
  const read = nz(usage.cacheReadTokens);
  const writeAll = nz(usage.cacheWriteTokens);
  const write5m = Math.min(nz(usage.cacheWrite5mTokens), writeAll);
  const write1h = writeAll - write5m;
  const out = nz(usage.outputTokens);
  const p = sheetFor(found.price, input + read + writeAll);
  const usd =
    (input * p.inputPerMTok + write5m * p.cacheWrite5mPerMTok + write1h * p.cacheWrite1hPerMTok + read * p.cacheReadPerMTok + out * p.outputPerMTok) /
    1e6;
  return { usd, priced: true };
}

export function costUsd(model: string, usage: LlmUsage, override?: PriceOverride): number {
  return computeCost(model, usage, override).usd;
}

/**
 * Upper bound for a reservation: every input token at the most expensive input rate
 * (1h cache write) plus `maxOutputTokens` at the output rate. 0 for unpriced models.
 */
export function worstCaseCostUsd(model: string, inputTokensEstimate: number, maxOutputTokens: number, override?: PriceOverride): number {
  const found = lookupPrice(model, override);
  if (!found.price) return 0;
  const input = nz(inputTokensEstimate);
  const out = nz(maxOutputTokens);
  const p = sheetFor(found.price, input);
  const inRate = Math.max(p.inputPerMTok, p.cacheWrite1hPerMTok, p.cacheWrite5mPerMTok);
  return (input * inRate + out * p.outputPerMTok) / 1e6;
}

/**
 * Optional price override for unknown models from environment variables (not part of the
 * validated Env schema): LLM_PRICE_INPUT_PER_MTOK, LLM_PRICE_OUTPUT_PER_MTOK,
 * LLM_PRICE_CACHE_READ_PER_MTOK, LLM_PRICE_CACHE_WRITE_PER_MTOK. Input and output are required.
 */
export function parsePriceOverride(vars: Record<string, string | undefined>): PriceOverride | undefined {
  const num = (k: string): number | undefined => {
    const raw = vars[k];
    if (raw === undefined || raw.trim() === '') return undefined;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const inputPerMTok = num('LLM_PRICE_INPUT_PER_MTOK');
  const outputPerMTok = num('LLM_PRICE_OUTPUT_PER_MTOK');
  if (inputPerMTok === undefined || outputPerMTok === undefined) return undefined;
  const out: PriceOverride = { inputPerMTok, outputPerMTok };
  const cr = num('LLM_PRICE_CACHE_READ_PER_MTOK');
  const cw = num('LLM_PRICE_CACHE_WRITE_PER_MTOK');
  if (cr !== undefined) out.cacheReadPerMTok = cr;
  if (cw !== undefined) out.cacheWritePerMTok = cw;
  return out;
}

/** Conservative token estimate (newer Claude tokenizers produce ~30% more tokens than older ones). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
