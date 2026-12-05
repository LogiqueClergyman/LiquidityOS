/**
 * Historical SaucerSwap liquidity incentives per registered pool → table `incentives` (migration 6).
 *
 * Programs
 * ─ 'lari'   V2 Liquidity-Aligned Reward Initiative. Two-week epochs starting every second Monday 17:00 UTC.
 *            Source of truth: `GET /v2/rewards` (WITHOUT `display=true`), which returns EVERY epoch with its
 *            inputs (per-pool weights in % of each currency's budget, and the budgets). research/08 assumed only
 *            the current epoch was available (`?display=true`); the full list was found while building this.
 *            Whole-pool allocation of epoch e, pool p, currency c:  A = budget_c · weight_{p,c} / 100,
 *            rate_per_sec = A / (end − start). Stored with quality 'exact' (the programme's own parameters).
 *            Fallback when an epoch is missing from the API: reconstruction from the published per-account
 *            payouts (github.com/saucerswaplabs/saucerswap-epoch-results/Epoch_N.csv), quality 'reconstructed'
 *            (method and measured error: `reconstructEpochBudgets`). Every completed epoch is cross-checked
 *            against its CSV (hard payout bounds, previous-epoch-weight reconstruction, blind fit) in the row notes.
 * ─ 'v1farm' V1 MasterChef farm (0.0.1077627) emissions for a pair's LP token (pid = REST /farms id):
 *            rate = saucePerSecond · allocPoint(pid) / totalAllocPoint (+ the same for HBAR). Read from on-chain
 *            state with historical eth_call on a daily grid; every change between two samples is located to
 *            the exact block by bisection. Quality 'exact'. Paid to STAKED LP only (v1_reserves.farm_staked).
 *
 * LARI eligibility rule implemented downstream (research/08 §1, §4.4, §10.1 open question):
 *   every second, the pool's rate is split pro rata by RAW LIQUIDITY among positions whose [tickLower, tickUpper)
 *   contains the active tick:  own_rate = rate_pool · ℓ / L_active   (L_active includes ℓ; see `lariShare`).
 *   This is the docs' "liquidity-hours in the active tick" rule; it magnitude-checks against real payouts
 *   (research/08 §4.4). OPEN: the docs also mention a per-position metric "L/(b−a)"; if SaucerSwap divides L by
 *   the range width again, narrow positions earn more than this model says. Not proven either way.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Decimal } from 'decimal.js';
import { MAINNET } from '../config/constants.ts';
import { ContractReader } from '../lib/mirror.ts';
import type { DB } from '../store/db.ts';
import { blockAtCached, politeJson, politeMainnetMirror, politeText } from './polite.ts';
import { MASTERCHEF, MASTERCHEF_ABI, POOLS, TOKENS, getPool, tokenUsdAt, type PoolMeta } from './pools.ts';

export const EPOCH_SEC = 14 * 86_400;
/** Epoch 80 started 2026-11-30T17:00:00Z (API id 84); epochs are contiguous 14-day windows. */
export const EPOCH80_START = 1_796_058_000;
export const epochStart = (n: number): number => EPOCH80_START + (n - 80) * EPOCH_SEC;
/** Epoch number whose [start, end) contains ts. */
export const epochAt = (ts: number): number => 80 + Math.floor((ts - EPOCH80_START) / EPOCH_SEC);

export type IncentiveProgram = 'lari' | 'v1farm';
export type IncentiveQuality = 'exact' | 'reconstructed' | 'assumed';

export interface IncentiveRow {
  pool: string;
  program: IncentiveProgram;
  epoch: number | null;
  startTs: number;
  endTs: number;
  token: string; // HTS id or 'HBAR'
  amountRaw: string;
  decimals: number;
  ratePerSec: number; // whole pool, token units / s
  source: string;
  quality: IncentiveQuality;
  notes: string | null;
}

/** LARI currency → paid token. HBAR LARI is paid in native HBAR (CSV token address "hbar"). */
export const LARI_CURRENCIES: Record<string, { token: string; decimals: number; usdSymbol: string }> = {
  SAUCE: { token: TOKENS.SAUCE!.id, decimals: TOKENS.SAUCE!.decimals, usdSymbol: 'SAUCE' },
  HBAR: { token: 'HBAR', decimals: 8, usdSymbol: 'WHBAR' },
};
/** USD route symbol of an incentive token. */
export function usdSymbolOfToken(token: string): string | undefined {
  if (token === 'HBAR') return 'WHBAR';
  return Object.values(TOKENS).find((t) => t.id === token)?.symbol;
}

// ───────────────────────────── storage ─────────────────────────────

/**
 * Upsert rows. An 'exact' row is never overwritten by a non-exact one (so a later CSV fallback cannot
 * replace API data); otherwise the newer row wins (e.g. a farm segment whose end grows as time passes).
 */
export function upsertIncentives(db: DB, rows: readonly IncentiveRow[]): number {
  const st = db.prepare(
    `INSERT INTO incentives (pool, program, epoch, start_ts, end_ts, token, amount_raw, decimals, rate_per_sec, source, quality, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(pool, program, start_ts, token) DO UPDATE SET epoch=excluded.epoch, end_ts=excluded.end_ts,
       amount_raw=excluded.amount_raw, decimals=excluded.decimals, rate_per_sec=excluded.rate_per_sec, source=excluded.source,
       quality=excluded.quality, notes=excluded.notes
     WHERE excluded.quality = 'exact' OR incentives.quality <> 'exact'`,
  );
  let n = 0;
  db.transaction(() => {
    for (const r of rows) n += st.run(r.pool, r.program, r.epoch, r.startTs, r.endTs, r.token, r.amountRaw, r.decimals, r.ratePerSec, r.source, r.quality, r.notes).changes;
  })();
  return n;
}

export interface IncentiveRate {
  program: IncentiveProgram;
  token: string;
  decimals: number;
  ratePerSec: number;
  epoch: number | null;
  startTs: number;
  endTs: number;
  quality: IncentiveQuality;
  source: string;
}

/**
 * Whole-pool incentive rates in force at `ts` (start_ts ≤ ts < end_ts), one entry per (program, token).
 * At an epoch boundary ts = end(e) = start(e+1) the NEW epoch is returned. An empty array means no stored
 * incentive covers ts; within a program's covered span (incentiveCoverage) a missing token means rate 0.
 */
export function incentiveRateAt(db: DB, pool: string, ts: number, program?: IncentiveProgram): IncentiveRate[] {
  const rows = db
    .prepare(
      `SELECT program, token, decimals, rate_per_sec, epoch, start_ts, end_ts, quality, source FROM incentives
       WHERE pool = ? AND start_ts <= ? AND end_ts > ? ${program ? 'AND program = ?' : ''} ORDER BY program, token, start_ts DESC`,
    )
    .all(...(program ? [pool, ts, ts, program] : [pool, ts, ts])) as Array<{
    program: IncentiveProgram;
    token: string;
    decimals: number;
    rate_per_sec: number;
    epoch: number | null;
    start_ts: number;
    end_ts: number;
    quality: IncentiveQuality;
    source: string;
  }>;
  const seen = new Set<string>();
  const out: IncentiveRate[] = [];
  for (const r of rows) {
    const k = `${r.program}|${r.token}`;
    if (seen.has(k)) continue; // overlapping rows should not exist; keep the latest-starting one
    seen.add(k);
    out.push({ program: r.program, token: r.token, decimals: r.decimals, ratePerSec: r.rate_per_sec, epoch: r.epoch, startTs: r.start_ts, endTs: r.end_ts, quality: r.quality, source: r.source });
  }
  return out;
}

/**
 * USD value per second of all incentives of `pool` at `ts`, priced with route-pool candles at ts (no lookahead).
 * Returns undefined if a needed price is missing.
 */
export function incentiveUsdRateAt(db: DB, pool: string, ts: number, program?: IncentiveProgram): number | undefined {
  let usd = 0;
  for (const r of incentiveRateAt(db, pool, ts, program)) {
    if (r.ratePerSec === 0) continue;
    const sym = usdSymbolOfToken(r.token);
    const px = sym ? tokenUsdAt(db, sym, ts) : undefined;
    if (px === undefined) return undefined;
    usd += r.ratePerSec * px;
  }
  return usd;
}

/**
 * Own share of a pool-level LARI rate for one interval (the eligibility rule above): in range → ℓ/(L_others + ℓ).
 * `activeL` is the pool's active liquidity EXCLUDING our position (e.g. from the latest Swap log).
 */
export function lariShare(ownL: number, activeLExclOwn: number, inRange: boolean): number {
  if (!inRange || ownL <= 0) return 0;
  return ownL / (Math.max(0, activeLExclOwn) + ownL);
}

export interface CoverageRow {
  pool: string;
  program: IncentiveProgram;
  fromTs: number;
  toTs: number;
  rows: number;
  qualities: Record<string, number>;
}

export function incentiveCoverage(db: DB): CoverageRow[] {
  const agg = db
    .prepare(`SELECT pool, program, MIN(start_ts) a, MAX(end_ts) b, COUNT(*) n FROM incentives GROUP BY pool, program ORDER BY pool, program`)
    .all() as Array<{ pool: string; program: IncentiveProgram; a: number; b: number; n: number }>;
  return agg.map((r) => {
    const q = db.prepare('SELECT quality, COUNT(*) n FROM incentives WHERE pool = ? AND program = ? GROUP BY quality').all(r.pool, r.program) as Array<{ quality: string; n: number }>;
    return { pool: r.pool, program: r.program, fromTs: r.a, toTs: r.b, rows: r.n, qualities: Object.fromEntries(q.map((x) => [x.quality, x.n])) };
  });
}

/** Store a raw API payload once per distinct content (idempotent audit trail). */
export function recordSnapshot(db: DB, source: string, payload: unknown, now = Math.floor(Date.now() / 1000)): void {
  const json = JSON.stringify(payload);
  const hash = createHash('sha256').update(json).digest('hex');
  db.prepare(
    `INSERT INTO incentive_snapshots (source, hash, first_seen, last_seen, json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source, hash) DO UPDATE SET last_seen = excluded.last_seen`,
  ).run(source, hash, now, now, json);
}

// ───────────────────────────── LARI: API epochs ─────────────────────────────

export interface LariEpoch {
  apiId: number;
  epoch: number | null;
  startTs: number;
  endTs: number;
  rewards: Record<string, number>; // currency → budget (human units)
  pools: Array<{ contractId: string; currency: string; weight: number }>; // weight in % of that currency's budget
  lastSyncedAt: number | null;
}

/**
 * Parse `GET /v2/rewards` (array of epochs). Only the version-2 input format ({pools:[{weight,currency,
 * contractId}], rewards:{SAUCE,HBAR,…}}) is understood; older entries (pre-2025, inputsJson = array) are skipped.
 * epochNumber is taken from the API, or derived from the start time when it is aligned to the epoch grid.
 */
export function parseLariEpochs(json: unknown): LariEpoch[] {
  if (!Array.isArray(json)) throw new Error('LARI: /v2/rewards did not return an array');
  const out: LariEpoch[] = [];
  for (const e of json as Array<Record<string, unknown>>) {
    const ij = e.inputsJson as { pools?: unknown; rewards?: unknown } | unknown[] | undefined;
    if (!ij || Array.isArray(ij) || !Array.isArray(ij.pools) || typeof ij.rewards !== 'object' || ij.rewards === null) continue;
    const startTs = Number(e.startTimestamp);
    const endTs = Number(e.endTimestamp);
    if (!(endTs > startTs)) continue;
    const derived = (startTs - EPOCH80_START) % EPOCH_SEC === 0 && endTs - startTs === EPOCH_SEC ? epochAt(startTs) : null;
    const epochNumber = typeof e.epochNumber === 'number' ? e.epochNumber : derived;
    out.push({
      apiId: Number(e.id),
      epoch: epochNumber,
      startTs,
      endTs,
      rewards: Object.fromEntries(Object.entries(ij.rewards as Record<string, unknown>).map(([k, v]) => [k, Number(v)])),
      pools: (ij.pools as Array<Record<string, unknown>>).map((p) => ({ contractId: String(p.contractId), currency: String(p.currency), weight: Number(p.weight) })),
      lastSyncedAt: typeof e.lastSyncedAt === 'number' ? e.lastSyncedAt : null,
    });
  }
  return out.sort((a, b) => a.startTs - b.startTs);
}

function toRaw(amountHuman: Decimal.Value, decimals: number): string {
  return new Decimal(amountHuman).mul(new Decimal(10).pow(decimals)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
}

/**
 * Exact LARI rows of one epoch for the registered pools (default: registry pools with `lari`). Pools listed with
 * weight 0 get an explicit 0-rate row. Unknown currencies (e.g. PRSM) for a registered pool are reported in
 * `warnings` and skipped.
 */
export function lariRowsFromEpoch(ep: LariEpoch, source: string, pools: readonly PoolMeta[] = POOLS.filter((p) => p.lari)): { rows: IncentiveRow[]; warnings: string[] } {
  const rows: IncentiveRow[] = [];
  const warnings: string[] = [];
  const dur = ep.endTs - ep.startTs;
  for (const p of pools) {
    for (const entry of ep.pools.filter((x) => x.contractId === p.contractId)) {
      const cur = LARI_CURRENCIES[entry.currency];
      const budget = ep.rewards[entry.currency];
      if (!cur || budget === undefined) {
        warnings.push(`epoch ${ep.epoch ?? ep.apiId}: ${p.key} currency ${entry.currency} not mapped (skipped)`);
        continue;
      }
      const amount = new Decimal(budget).mul(entry.weight).div(100);
      rows.push({
        pool: p.key,
        program: 'lari',
        epoch: ep.epoch,
        startTs: ep.startTs,
        endTs: ep.endTs,
        token: cur.token,
        amountRaw: toRaw(amount, cur.decimals),
        decimals: cur.decimals,
        ratePerSec: amount.div(dur).toNumber(),
        source,
        quality: 'exact',
        notes: `weight ${entry.weight}% of ${entry.currency} budget ${budget} (API id ${ep.apiId})`,
      });
    }
  }
  return { rows, warnings };
}

// ───────────────────────────── LARI: epoch-results CSV reconstruction ─────────────────────────────

export interface EpochPayout {
  account: string;
  amount: number; // human units
  state: string;
  token: string; // 'HBAR' or HTS id
  pools: string[]; // contract ids the account farmed in the epoch ('&'-joined in the CSV)
  txId: string;
  paidAt: number | null; // consensus seconds of the payout tx (from the tx id)
}

/** Parse Epoch_N.csv: `account,amount,state,token address,pool address,tx id`. */
export function parseEpochCsv(text: string): EpochPayout[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = (lines[0] ?? '').split(',').map((h) => h.trim().toLowerCase());
  const idx = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`epoch CSV: missing column "${name}"`);
    return i;
  };
  const iA = idx('account');
  const iAmt = idx('amount');
  const iState = idx('state');
  const iTok = idx('token address');
  const iPool = idx('pool address');
  const iTx = idx('tx id');
  const out: EpochPayout[] = [];
  for (const line of lines.slice(1)) {
    const f = line.split(',').map((x) => x.trim().replace(/^"|"$/g, ''));
    const amount = Number(f[iAmt]);
    if (!Number.isFinite(amount)) continue;
    const tokRaw = (f[iTok] ?? '').toLowerCase();
    const txId = f[iTx] ?? '';
    const at = /@(\d+)(?:\.\d+)?$/.exec(txId);
    out.push({
      account: f[iA] ?? '',
      amount,
      state: (f[iState] ?? '').toUpperCase(),
      token: tokRaw === 'hbar' ? 'HBAR' : (f[iTok] ?? ''),
      pools: (f[iPool] ?? '').split('&').map((x) => x.trim()).filter(Boolean),
      txId,
      paidAt: at ? Number(at[1]) : null,
    });
  }
  return out;
}

export interface PoolBudgetEstimate {
  contractId: string;
  token: string;
  /** Paid to accounts that farmed ONLY this pool (exact lower bound). */
  single: number;
  /** Paid to accounts that farmed this pool AND others (split unknown). */
  multi: number;
  lower: number;
  upper: number;
  estimate: number;
  accountsSingle: number;
  accountsMulti: number;
}

export type ReconstructionMethod = 'prior-weights' | 'proportional-fit';

export interface Reconstruction {
  byPool: Map<string, Map<string, PoolBudgetEstimate>>; // contract → token → estimate
  totals: Map<string, number>; // token → Σ paid (SUCCESS rows)
  notPaid: Map<string, number>; // token → Σ amount of non-SUCCESS rows
  method: ReconstructionMethod; // 'prior-weights' when a prior was given (tokens without prior weights fall back to the fit)
  methodByToken: Map<string, ReconstructionMethod>;
}

/**
 * Per-pool budget reconstruction from per-account payouts (Epoch_N.csv).
 * The CSV gives, per account and token, ONE amount plus the SET of pools the account farmed, so only bounds are
 * certain: single_p ≤ B_p ≤ single_p + multi_p (single = accounts that farmed only p; multi = accounts that farmed p
 * and other pools; the per-pool split of a multi-pool account is not published). Point estimates:
 *   - 'prior-weights' (used for fallback rows): B_p = w_p/100 · (Σ paid in that token), clamped to the bounds, with
 *     w_p = the pool's weight in a neighbouring epoch from the API (`prior`, see priorFromEpoch). Weights rarely
 *     change between epochs; budgets do, and the CSV total captures that. Leave-one-out on epochs 67–79 (prior =
 *     previous epoch) against the exact API allocation: HBAR ≈ 0% error, SAUCE −9…+3% (mean |5%|), the SAUCE bias
 *     being the 3–9% of the SAUCE budget that is never paid out.
 *   - 'proportional-fit' (no prior): split each multi-pool amount ∝ the current estimates, iterated to the fixed point
 *     B_p = single_p + Σ_r amount_r · B_p / Σ_{q∈pools(r)} B_q. Same test: errors up to +170% (SAUCE) / ±48% (HBAR)
 *     because large multi-pool farmers dominate several pools — reported as a diagnostic only.
 * Unpaid (non-SUCCESS) rows are excluded and reported in `notPaid`. Estimates are PAID amounts, not allocations.
 */
export function reconstructEpochBudgets(payouts: readonly EpochPayout[], prior?: Map<string, Map<string, number>>, iterations = 500): Reconstruction {
  const ok = payouts.filter((p) => p.state === 'SUCCESS');
  const notPaid = new Map<string, number>();
  for (const p of payouts) if (p.state !== 'SUCCESS') notPaid.set(p.token, (notPaid.get(p.token) ?? 0) + p.amount);
  const totals = new Map<string, number>();
  const methodByToken = new Map<string, ReconstructionMethod>();
  const byPool = new Map<string, Map<string, PoolBudgetEstimate>>();
  const get = (c: string, t: string): PoolBudgetEstimate => {
    let m = byPool.get(c);
    if (!m) byPool.set(c, (m = new Map()));
    let e = m.get(t);
    if (!e) m.set(t, (e = { contractId: c, token: t, single: 0, multi: 0, lower: 0, upper: 0, estimate: 0, accountsSingle: 0, accountsMulti: 0 }));
    return e;
  };
  const tokens = [...new Set(ok.map((p) => p.token))];
  for (const token of tokens) {
    const rows = ok.filter((p) => p.token === token && p.pools.length > 0);
    totals.set(token, rows.reduce((s, r) => s + r.amount, 0));
    const multiRows = rows.filter((r) => r.pools.length > 1);
    for (const r of rows) {
      if (r.pools.length === 1) {
        const e = get(r.pools[0]!, token);
        e.single += r.amount;
        e.accountsSingle += 1;
      } else
        for (const c of r.pools) {
          const e = get(c, token);
          e.multi += r.amount;
          e.accountsMulti += 1;
        }
    }
    const pools = [...byPool.entries()].filter(([, m]) => m.has(token)).map(([c]) => c);
    const split = (weights: (c: string) => number) => {
      const next = new Map<string, number>(pools.map((c) => [c, get(c, token).single]));
      for (const r of multiRows) {
        const w = r.pools.map((c) => Math.max(0, weights(c)));
        const sum = w.reduce((s, x) => s + x, 0);
        r.pools.forEach((c, i) => next.set(c, (next.get(c) ?? 0) + (sum > 0 ? (r.amount * w[i]!) / sum : r.amount / r.pools.length)));
      }
      return next;
    };
    const usePrior = prior !== undefined && [...prior.values()].some((m) => (m.get(token) ?? 0) > 0);
    methodByToken.set(token, usePrior ? 'prior-weights' : 'proportional-fit');
    let est: Map<string, number>;
    if (usePrior) {
      const total = totals.get(token) ?? 0;
      est = new Map(pools.map((c) => [c, ((prior!.get(c)?.get(token) ?? 0) / 100) * total]));
    } else {
      est = split(() => 1); // equal split start
      for (let k = 0; k < iterations; k++) {
        const cur = est;
        const next = split((c) => cur.get(c) ?? 0);
        let delta = 0;
        for (const c of pools) delta = Math.max(delta, Math.abs((next.get(c) ?? 0) - (cur.get(c) ?? 0)));
        est = next;
        if (delta <= 1e-9 * Math.max(1, totals.get(token) ?? 1)) break;
      }
    }
    for (const c of pools) {
      const e = get(c, token);
      e.lower = e.single;
      e.upper = e.single + e.multi;
      e.estimate = Math.min(e.upper, Math.max(e.lower, est.get(c) ?? e.single));
    }
  }
  return { byPool, totals, notPaid, method: prior ? 'prior-weights' : 'proportional-fit', methodByToken };
}

/** CSV-token id ('HBAR' / HTS id) for a LARI currency. */
const tokenOfCurrency = (cur: string): string | undefined => LARI_CURRENCIES[cur]?.token;

/** Reconstructed (fallback) rows for one epoch from its payouts, for the registered LARI pools. */
export function reconstructedLariRows(
  epoch: number,
  payouts: readonly EpochPayout[],
  source: string,
  prior?: Map<string, Map<string, number>>,
  pools: readonly PoolMeta[] = POOLS.filter((p) => p.lari),
): IncentiveRow[] {
  const rec = reconstructEpochBudgets(payouts, prior);
  const startTs = epochStart(epoch);
  const endTs = startTs + EPOCH_SEC;
  const rows: IncentiveRow[] = [];
  for (const p of pools) {
    for (const [token, e] of rec.byPool.get(p.contractId) ?? new Map<string, PoolBudgetEstimate>()) {
      const cur = Object.values(LARI_CURRENCIES).find((c) => c.token === token);
      if (!cur) continue;
      rows.push({
        pool: p.key,
        program: 'lari',
        epoch,
        startTs,
        endTs,
        token,
        amountRaw: toRaw(e.estimate, cur.decimals),
        decimals: cur.decimals,
        ratePerSec: e.estimate / EPOCH_SEC,
        source,
        quality: 'reconstructed',
        notes:
          `payout reconstruction (${rec.methodByToken.get(token) ?? rec.method}): estimate ${e.estimate.toFixed(2)}, bounds [${e.lower.toFixed(2)}, ${e.upper.toFixed(2)}] ` +
          `(${e.accountsSingle} single-pool + ${e.accountsMulti} multi-pool accounts); paid amounts, not allocation`,
      });
    }
  }
  return rows;
}

export const CSV_CACHE_DIR = fileURLToPath(new URL('../../data/cache/lari', import.meta.url));
const CSV_URL = (n: number) => `https://raw.githubusercontent.com/saucerswaplabs/saucerswap-epoch-results/main/Epoch_${n}.csv`;

/** Epoch_N.csv from the cache or GitHub (cached once complete). Returns undefined if not published (404). */
export async function fetchEpochCsv(n: number, cacheDir = CSV_CACHE_DIR): Promise<string | undefined> {
  const file = resolve(cacheDir, `Epoch_${n}.csv`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  try {
    const text = await politeText(CSV_URL(n));
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(file, text);
    return text;
  } catch (err) {
    if (err instanceof Error && /HTTP 404/.test(err.message)) return undefined;
    throw err;
  }
}

export interface LariHistoryResult {
  epochs: number;
  rows: number;
  exactRows: number;
  reconstructedRows: number;
  /** Per (epoch, pool, token): exact allocation vs payouts-based reconstructions (blind fit, previous-epoch prior). */
  checks: Array<{ epoch: number; pool: string; token: string; exact: number; blind: number; prior: number; lower: number; upper: number; tokenPaid: number; tokenBudget: number }>;
  warnings: string[];
}

const REWARDS_ALL = `${MAINNET.saucerRest}/v2/rewards`;
const REWARDS_LIVE = `${MAINNET.saucerRest}/v2/rewards?display=true`;

/**
 * LARI history for epochs overlapping [fromTs, toTs): exact rows from `GET /v2/rewards`; for every completed epoch
 * the payouts CSV is fetched and a blind reconstruction is compared with the exact allocation (notes + `checks`);
 * epochs missing from the API are filled from the CSV (quality 'reconstructed', split prior = nearest API epoch).
 */
export async function fetchLariHistory(db: DB, fromTs: number, toTs: number, opts: { log?: (m: string) => void; validate?: boolean; cacheDir?: string } = {}): Promise<LariHistoryResult> {
  const log = opts.log ?? console.log;
  const raw = await politeJson<unknown>(REWARDS_ALL);
  recordSnapshot(db, 'api:/v2/rewards', raw);
  const all = parseLariEpochs(raw);
  const inWindow = all.filter((e) => e.endTs > fromTs && e.startTs < toTs);
  const res: LariHistoryResult = { epochs: 0, rows: 0, exactRows: 0, reconstructedRows: 0, checks: [], warnings: [] };
  const now = Math.floor(Date.now() / 1000);
  const lariPools = POOLS.filter((p) => p.lari);
  for (const ep of inWindow) {
    const { rows, warnings } = lariRowsFromEpoch(ep, 'api:/v2/rewards');
    res.warnings.push(...warnings);
    if (opts.validate !== false && ep.epoch !== null && ep.endTs <= now) {
      const text = await fetchEpochCsv(ep.epoch, opts.cacheDir);
      if (text) {
        const payouts = parseEpochCsv(text);
        const blind = reconstructEpochBudgets(payouts);
        // realistic fallback (as if this epoch were missing from the API): prior = the previous epoch's weights
        const prevEp = all.filter((x) => x.startTs < ep.startTs).at(-1) ?? all.find((x) => x.startTs > ep.startTs);
        const withPrior = prevEp ? reconstructEpochBudgets(payouts, priorFromEpoch(prevEp)) : undefined;
        for (const r of rows) {
          const p = getPool(r.pool);
          const e = blind.byPool.get(p.contractId)?.get(r.token);
          const ePrior = withPrior?.byPool.get(p.contractId)?.get(r.token);
          const exact = new Decimal(r.amountRaw).div(new Decimal(10).pow(r.decimals)).toNumber();
          if (!e) {
            r.notes += '; csv: no payouts for this pool/token';
            continue;
          }
          const tokenPaid = blind.totals.get(r.token) ?? 0;
          res.checks.push({ epoch: ep.epoch, pool: r.pool, token: r.token, exact, blind: e.estimate, prior: ePrior?.estimate ?? NaN, lower: e.lower, upper: e.upper, tokenPaid, tokenBudget: Number(budgetOf(ep, r.token)) });
          const pct = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%` : 'n/a');
          r.notes +=
            `; csv check (Epoch_${ep.epoch}.csv, payouts): hard bounds [${e.lower.toFixed(0)}, ${e.upper.toFixed(0)}] (single-pool / +multi-pool accounts); ` +
            `reconstruction with previous-epoch weights ${ePrior ? `${ePrior.estimate.toFixed(0)} (${pct(ePrior.estimate / exact - 1)})` : 'n/a'}, ` +
            `blind proportional fit ${e.estimate.toFixed(0)} (${pct(e.estimate / exact - 1)}); ${r.token === 'HBAR' ? 'HBAR' : 'SAUCE'} paid ${tokenPaid.toFixed(0)} of budget ${budgetOf(ep, r.token)}`;
        }
      } else log(`lari epoch ${ep.epoch}: Epoch_${ep.epoch}.csv not published yet`);
    }
    res.rows += upsertIncentives(db, rows);
    res.exactRows += rows.length;
    res.epochs += 1;
    log(`lari epoch ${ep.epoch ?? `api#${ep.apiId}`} ${iso(ep.startTs)} → ${iso(ep.endTs)}: ${rows.map((r) => `${r.pool} ${r.token === 'HBAR' ? 'HBAR' : 'SAUCE'} ${(r.ratePerSec * 86_400).toFixed(1)}/day`).join(', ') || 'no registered pool'}`);
  }
  // Fill epochs missing from the API (grid gaps) from the payouts CSV.
  if (inWindow.length > 0) {
    const have = new Set(inWindow.map((e) => e.epoch).filter((x): x is number => x !== null));
    const lastCompleted = epochAt(Math.min(toTs, now)) - 1;
    for (let n = epochAt(fromTs); n <= lastCompleted; n++) {
      if (have.has(n)) continue;
      const text = await fetchEpochCsv(n, opts.cacheDir);
      if (!text) {
        res.warnings.push(`epoch ${n}: missing from API and no CSV`);
        continue;
      }
      const nearest = [...inWindow].sort((a, b) => Math.abs((a.epoch ?? 0) - n) - Math.abs((b.epoch ?? 0) - n))[0]!;
      const rows = reconstructedLariRows(n, parseEpochCsv(text), `github:saucerswap-epoch-results/Epoch_${n}.csv`, priorFromEpoch(nearest), lariPools);
      res.rows += upsertIncentives(db, rows);
      res.reconstructedRows += rows.length;
      res.warnings.push(`epoch ${n}: not in API, reconstructed from CSV (${rows.length} rows)`);
    }
  }
  return res;
}

/** Split prior for `reconstructEpochBudgets`: contract → paid token → weight (% of that currency's budget). */
export function priorFromEpoch(ep: LariEpoch): Map<string, Map<string, number>> {
  const prior = new Map<string, Map<string, number>>();
  for (const e of ep.pools) {
    const tok = tokenOfCurrency(e.currency);
    if (!tok) continue;
    if (!prior.has(e.contractId)) prior.set(e.contractId, new Map());
    prior.get(e.contractId)!.set(tok, e.weight);
  }
  return prior;
}

function budgetOf(ep: LariEpoch, token: string): string {
  const cur = Object.entries(LARI_CURRENCIES).find(([, c]) => c.token === token)?.[0];
  return cur ? String(ep.rewards[cur] ?? '?') : '?';
}

/**
 * Snapshot the live LARI epoch (`/v2/rewards?display=true`) into `incentives` (exact) and the raw payload into
 * `incentive_snapshots`. Idempotent: re-running upserts the same rows. Call at least once per epoch (epochs start
 * every second Monday 17:00 UTC) so the history keeps growing even if the full-list endpoint disappears.
 */
export async function snapshotLiveLari(db: DB, log: (m: string) => void = console.log): Promise<number> {
  const raw = await politeJson<unknown>(REWARDS_LIVE);
  recordSnapshot(db, 'api:/v2/rewards?display=true', raw);
  let n = 0;
  for (const ep of parseLariEpochs(raw)) {
    const { rows } = lariRowsFromEpoch(ep, 'api:/v2/rewards?display=true');
    n += upsertIncentives(db, rows);
    log(`lari live snapshot: epoch ${ep.epoch} ${iso(ep.startTs)} → ${iso(ep.endTs)}, ${rows.length} rows`);
  }
  return n;
}

// ───────────────────────────── V1 farm (MasterChef) ─────────────────────────────

export interface FarmState {
  block: number;
  allocPoint: bigint;
  totalAllocPoint: bigint;
  saucePerSecond: bigint;
  hbarPerSecond: bigint;
}
const sameFarm = (a: FarmState, b: FarmState) =>
  a.allocPoint === b.allocPoint && a.totalAllocPoint === b.totalAllocPoint && a.saucePerSecond === b.saucePerSecond && a.hbarPerSecond === b.hbarPerSecond;

async function farmStateAt(pid: number, block: number): Promise<FarmState> {
  const mc = new ContractReader(politeMainnetMirror(), MASTERCHEF.evm, MASTERCHEF_ABI);
  const [info, total, sps, hps] = await Promise.all([
    mc.call('poolInfo', [pid], { block }),
    mc.call('totalAllocPoint', [], { block }),
    mc.call('saucePerSecond', [], { block }),
    mc.call('hbarPerSecond', [], { block }),
  ]);
  return { block, allocPoint: info[1] as bigint, totalAllocPoint: total[0] as bigint, saucePerSecond: sps[0] as bigint, hbarPerSecond: hps[0] as bigint };
}

async function blockStart(block: number): Promise<number> {
  const b = await politeMainnetMirror().get<{ timestamp: { from: string } }>(`/blocks/${block}`);
  return Math.floor(Number(b.timestamp.from));
}

/** All change points in (lo, hi]: blocks where the farm state differs from the previous block. */
async function findChanges(pid: number, lo: FarmState, hi: FarmState, out: FarmState[]): Promise<void> {
  if (sameFarm(lo, hi)) return;
  if (hi.block - lo.block <= 1) {
    out.push(hi);
    return;
  }
  const mid = await farmStateAt(pid, Math.floor((lo.block + hi.block) / 2));
  await findChanges(pid, lo, mid, out);
  await findChanges(pid, mid, hi, out);
}

/** Below this whole-farm HBAR rate (tinybar/s) the HBAR leg is dust and not stored (hbarPerSecond is 1 tinybar/s). */
const HBAR_DUST_TINYBAR_PER_SEC = 100n;

export function farmRows(p: PoolMeta, segs: Array<{ startTs: number; endTs: number; s: FarmState }>, source: string): IncentiveRow[] {
  const rows: IncentiveRow[] = [];
  for (const g of segs) {
    const dur = BigInt(Math.max(0, g.endTs - g.startTs));
    const total = g.s.totalAllocPoint === 0n ? 1n : g.s.totalAllocPoint;
    const meta = {
      allocPoint: Number(g.s.allocPoint),
      totalAllocPoint: Number(g.s.totalAllocPoint),
      saucePerSecondRaw: g.s.saucePerSecond.toString(),
      hbarPerSecondRaw: g.s.hbarPerSecond.toString(),
      stateBlock: g.s.block,
      paidTo: 'staked LP only (v1_reserves.farm_staked)',
    };
    const sauceRaw = (g.s.saucePerSecond * g.s.allocPoint * dur) / total;
    rows.push({
      pool: p.key,
      program: 'v1farm',
      epoch: null,
      startTs: g.startTs,
      endTs: g.endTs,
      token: TOKENS.SAUCE!.id,
      amountRaw: sauceRaw.toString(),
      decimals: TOKENS.SAUCE!.decimals,
      ratePerSec: (Number(g.s.saucePerSecond) * Number(g.s.allocPoint)) / Number(total) / 10 ** TOKENS.SAUCE!.decimals,
      source,
      quality: 'exact',
      notes: JSON.stringify(meta),
    });
    if ((g.s.hbarPerSecond * g.s.allocPoint) / total >= HBAR_DUST_TINYBAR_PER_SEC) {
      rows.push({
        ...rows[rows.length - 1]!,
        token: 'HBAR',
        amountRaw: ((g.s.hbarPerSecond * g.s.allocPoint * dur) / total).toString(),
        decimals: 8,
        ratePerSec: (Number(g.s.hbarPerSecond) * Number(g.s.allocPoint)) / Number(total) / 1e8,
      });
    }
  }
  return rows;
}

/**
 * V1 farm emission history of a registered V1 pair with a farm, for [fromTs, toTs). Samples MasterChef state on a
 * grid (default daily) at the block at or before each grid time, plus `toTs`, bisects every change to its block,
 * and stores one row per constant segment. Extension mode: when rows already exist that start at/before fromTs,
 * sampling resumes from the end of the last stored segment (cheap daily/at-boot refresh → `snapshotV1Farms`).
 * Caveat: a Sushi-style MasterChef accrues a pool's rewards at its next updatePool() using the allocation in force
 * then, so during a re-weighting batch (many set() calls seconds apart, e.g. 2026-09-07 18:13–18:22 UTC) the
 * stored second-long transient segments are only approximately what each farm accrued; for an active farm the error
 * is limited to those minutes.
 */
export async function syncV1Farm(db: DB, poolKey: string, fromTs: number, toTs: number, opts: { stepSec?: number; log?: (m: string) => void } = {}): Promise<{ rows: number; segments: number; changes: number; samples: number }> {
  const p = getPool(poolKey);
  if (p.kind !== 'V1' || p.farmPid === undefined) throw new Error(`syncV1Farm: ${poolKey} has no V1 farm`);
  const pid = p.farmPid;
  const log = opts.log ?? console.log;
  const step = opts.stepSec ?? 86_400;
  const source = `mirror:eth_call MasterChef ${MASTERCHEF.id} poolInfo(${pid})/totalAllocPoint/saucePerSecond/hbarPerSecond; ${step / 3600}h grid + block bisection`;
  const last = db
    .prepare(`SELECT start_ts, end_ts, notes FROM incentives WHERE pool = ? AND program = 'v1farm' AND token = ? ORDER BY start_ts DESC LIMIT 1`)
    .get(p.key, TOKENS.SAUCE!.id) as { start_ts: number; end_ts: number; notes: string } | undefined;
  const first = db.prepare(`SELECT MIN(start_ts) m FROM incentives WHERE pool = ? AND program = 'v1farm'`).get(p.key) as { m: number | null };
  const extend = last !== undefined && first.m !== null && first.m <= fromTs && last.end_ts < toTs;
  if (last && first.m !== null && first.m <= fromTs && last.end_ts >= toTs) return { rows: 0, segments: 0, changes: 0, samples: 0 };
  const t0 = extend ? last!.end_ts : fromTs;
  const times: number[] = [];
  for (let t = t0; t < toTs; t += step) times.push(t);
  times.push(toTs);
  const states: Array<{ t: number; s: FarmState }> = [];
  if (extend) {
    // the stored last segment is the first "sample": its state held at its stateBlock (where it was observed)
    const m = JSON.parse(last!.notes) as { allocPoint: number; totalAllocPoint: number; saucePerSecondRaw: string; hbarPerSecondRaw: string; stateBlock: number };
    states.push({
      t: last!.start_ts,
      s: { block: m.stateBlock, allocPoint: BigInt(m.allocPoint), totalAllocPoint: BigInt(m.totalAllocPoint), saucePerSecond: BigInt(m.saucePerSecondRaw), hbarPerSecond: BigInt(m.hbarPerSecondRaw) },
    });
  }
  const sampled: Array<{ t: number; s: FarmState }> = new Array(times.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, times.length) }, async () => {
      for (;;) {
        const i = cursor++;
        const t = times[i];
        if (t === undefined) return;
        sampled[i] = { t, s: await farmStateAt(pid, await blockAtCached(t)) };
      }
    }),
  );
  states.push(...sampled);
  const segs: Array<{ startTs: number; endTs: number; s: FarmState }> = [];
  let curStart = states[0]!.t;
  let cur = states[0]!.s;
  let changes = 0;
  for (let i = 1; i < states.length; i++) {
    const a = states[i - 1]!;
    const b = states[i]!;
    if (sameFarm(a.s, b.s)) continue;
    const ch: FarmState[] = [];
    await findChanges(pid, a.s, b.s, ch);
    for (const c of ch) {
      const ts = await blockStart(c.block);
      segs.push({ startTs: curStart, endTs: ts, s: cur });
      curStart = ts;
      cur = c;
      changes += 1;
      log(`v1farm ${p.key} pid ${pid}: change at ${iso(ts)} (block ${c.block}) → allocPoint ${c.allocPoint}/${c.totalAllocPoint}, saucePerSecond ${c.saucePerSecond}`);
    }
  }
  segs.push({ startTs: curStart, endTs: toTs, s: cur });
  const rows = farmRows(p, segs.filter((g) => g.endTs > g.startTs), source);
  const n = upsertIncentives(db, rows);
  log(`v1farm ${p.key} pid ${pid}: ${states.length} samples, ${changes} changes, ${segs.length} segments, current ${(rows.at(-1)?.ratePerSec ?? 0) * 60} SAUCE/min`);
  return { rows: n, segments: segs.length, changes, samples: states.length };
}

/** Idempotent forward snapshot of every registered V1 farm (extends the last segment to now, or adds a new one). */
export async function snapshotV1Farms(db: DB, fromTs: number, log: (m: string) => void = console.log): Promise<number> {
  let n = 0;
  const now = Math.floor(Date.now() / 1000);
  for (const p of POOLS.filter((x) => x.kind === 'V1' && x.farmPid !== undefined)) n += (await syncV1Farm(db, p.key, fromTs, now, { log })).rows;
  return n;
}

const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
