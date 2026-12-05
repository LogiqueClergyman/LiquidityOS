/**
 * Native HBAR staking reward rate (earning mode: idle HBAR is staked to a node; staking never locks funds).
 *
 * Units: the network pays `rate` tinybar per whole staked HBAR per 24 h staking period (UTC days);
 * APR = rate · 365 / 1e8 (simple, not compounded — the engine accrues apr × dt / year on idle HBAR).
 *
 * Live: mirror `GET /api/v1/network/stake` → max_staking_reward_rate_per_hbar, capped by the effective rate the
 * reward pool can pay (staking_reward_rate tinybar per period over max_stake_rewarded); cached 1 h.
 *
 * History (investigated 2026-12-05): `/network/stake` and `/network/nodes` ignore `timestamp` (they always return the
 * current period), so the mirror exposes no past per-HBAR rates directly. It does expose every account's reward
 * payouts (`/accounts/{id}/rewards`) and historical balances (`/balances?account.id&timestamp`). A payout pays all
 * complete periods since the previous payout, each at (whole HBAR staked at the period start) × rate, so for a large
 * account that is paid about daily: rate = amount / Σ_periods ⌊balance_at_period_start / 1e8⌋. Check: account
 * 0.0.4504372 (node 4), payout 2026-12-05 08:28 UTC, 5.01756406 HBAR for period 2026-12-04 on 101,018 HBAR →
 * 4,967.0 tinybar/HBAR/day = the current max_staking_reward_rate_per_hbar (101,018 × 4,967 = 501,756,406 exactly).
 * `fetchStakingHistory` builds that daily series and stores it as JSON under data/cache/staking/ (no DB migration).
 * Measurement noise: a balance change between the ≈15-min balance snapshot and the period start, or a node change,
 * gives isolated outliers (TUNE: 2,756 and 3,900 vs a smooth 5,168 → 4,967 drift), so `HistoricalStakingApr` serves
 * the MEDIAN of the last 7 measured periods that ENDED at or before t (a period's rate is set at its end), else the
 * constant DEFAULT_STAKING_RATE (quality 'assumed').
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ROOT } from '../config/env.ts';
import { politeMainnetMirror } from '../data/polite.ts';
import type { MirrorClient } from '../lib/mirror.ts';

const DAY = 86_400;
const TINYBAR = 1e8;

/** max_staking_reward_rate_per_hbar observed on mainnet 2026-12-05 (tinybar per HBAR per day ≈ 1.813 %/yr). */
export const DEFAULT_STAKING_RATE = 4967;
/** Large, about-daily-paid staked account used for the rate history (node 4). */
export const DEFAULT_STAKING_REFERENCE_ACCOUNT = '0.0.4504372';
export const STAKING_HISTORY_FILE = resolve(ROOT, 'data', 'cache', 'staking', 'rate-history.json');

export type StakingQuality = 'exact' | 'measured' | 'assumed';

export interface StakingApr {
  /** Fraction per year. */
  apr: number;
  /** tinybar per HBAR per day. */
  ratePerHbarDay: number;
  quality: StakingQuality;
  source: string;
  /** Staking period (start, unix s) the rate belongs to, when known. */
  periodStart?: number;
}

export const aprFromRate = (tinybarPerHbarDay: number): number => (tinybarPerHbarDay * 365) / TINYBAR;

export function defaultStakingApr(note = 'constant'): StakingApr {
  return { apr: aprFromRate(DEFAULT_STAKING_RATE), ratePerHbarDay: DEFAULT_STAKING_RATE, quality: 'assumed', source: `assumed ${DEFAULT_STAKING_RATE} tinybar/HBAR/day (${note})` };
}

// ───────────────────────────── live ─────────────────────────────

export interface NetworkStake {
  max_staking_reward_rate_per_hbar: number;
  staking_reward_rate: number;
  max_stake_rewarded: number;
  staking_period: { from: string; to: string };
}

/** Pure: the per-HBAR rate a staker earns this period = min(max rate, staking_reward_rate / (max_stake_rewarded / 1e8)). */
export function rateFromNetworkStake(s: NetworkStake): { ratePerHbarDay: number; maxRate: number; effectiveRate: number; periodStart: number } {
  const maxRate = Number(s.max_staking_reward_rate_per_hbar);
  const pool = Number(s.staking_reward_rate);
  const maxStake = Number(s.max_stake_rewarded);
  const effectiveRate = maxStake > 0 && Number.isFinite(pool) ? (pool * TINYBAR) / maxStake : maxRate;
  if (!(maxRate >= 0) || !Number.isFinite(maxRate)) throw new Error(`network/stake: invalid max_staking_reward_rate_per_hbar ${s.max_staking_reward_rate_per_hbar}`);
  return { ratePerHbarDay: Math.min(maxRate, effectiveRate), maxRate, effectiveRate, periodStart: Math.floor(Number(s.staking_period.from)) };
}

export interface LiveStakingOptions {
  ttlSec?: number; // default 3600
  mirror?: Pick<MirrorClient, 'get'>;
  /** Wall clock in seconds (tests). */
  clock?: () => number;
}

/** Live staking APR from the mainnet mirror, cached for ttlSec; on failure the last value, else the constant. */
export class LiveStakingApr {
  private cache?: { at: number; v: StakingApr };
  private inflight?: Promise<StakingApr>;
  lastError?: string;

  constructor(private readonly opts: LiveStakingOptions = {}) {}

  private now(): number {
    return this.opts.clock ? this.opts.clock() : Date.now() / 1000;
  }

  /** Seconds since the cached value was fetched (undefined before the first fetch). */
  age(): number | undefined {
    return this.cache ? this.now() - this.cache.at : undefined;
  }

  async get(): Promise<StakingApr> {
    const ttl = this.opts.ttlSec ?? 3600;
    if (this.cache && this.now() - this.cache.at < ttl) return this.cache.v;
    this.inflight ??= (async () => {
      try {
        const mirror = this.opts.mirror ?? politeMainnetMirror();
        const s = await mirror.get<NetworkStake>('/network/stake');
        const r = rateFromNetworkStake(s);
        const v: StakingApr = {
          apr: aprFromRate(r.ratePerHbarDay),
          ratePerHbarDay: r.ratePerHbarDay,
          quality: 'exact',
          source: `mirror /network/stake: max ${r.maxRate}, reward-pool ${r.effectiveRate.toFixed(0)} tinybar/HBAR/day`,
          periodStart: r.periodStart,
        };
        this.cache = { at: this.now(), v };
        this.lastError = undefined;
        return v;
      } catch (e) {
        this.lastError = String(e);
        if (this.cache) return { ...this.cache.v, source: `${this.cache.v.source} (stale: ${this.lastError})` };
        return defaultStakingApr(`mirror unavailable: ${this.lastError}`);
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }
}

// ───────────────────────────── history ─────────────────────────────

export interface StakingPeriodRate {
  start: number; // period start (UTC midnight, unix s); the period is [start, start + 1 d)
  rate: number; // tinybar per HBAR per day
  /** Periods covered by the payout this rate came from (> 1 → average over them). */
  periods: number;
}

export interface StakingHistory {
  account: string;
  fetchedAt: number;
  fromTs: number;
  toTs: number;
  method: string;
  periods: StakingPeriodRate[];
  warnings: string[];
}

export interface RewardPayout {
  ts: number;
  amount: number; // tinybar
}

/**
 * Pure: per-period rates from consecutive payouts. A payout at time p pays the complete periods
 * [⌊prev/day⌋·day, ⌊p/day⌋·day) not paid by the previous payout at prev; rate = amount / Σ ⌊balance_k / 1e8⌋ with
 * balance_k = the account balance (tinybar) at period k's start. The first payout (no predecessor) is skipped.
 * Rates outside (0, maxPlausible] are dropped (reported in warnings).
 */
export function ratesFromPayouts(payouts: readonly RewardPayout[], balanceAt: (periodStart: number) => number | undefined, maxPlausible = 20_000): { periods: StakingPeriodRate[]; warnings: string[] } {
  const sorted = [...payouts].sort((a, b) => a.ts - b.ts);
  const out: StakingPeriodRate[] = [];
  const warnings: string[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1] as RewardPayout;
    const cur = sorted[i] as RewardPayout;
    const a = Math.floor(prev.ts / DAY) * DAY;
    const b = Math.floor(cur.ts / DAY) * DAY;
    if (b <= a || !(cur.amount > 0)) continue;
    let staked = 0;
    let missing = false;
    for (let d = a; d < b; d += DAY) {
      const bal = balanceAt(d);
      if (bal === undefined) {
        missing = true;
        break;
      }
      staked += Math.floor(bal / TINYBAR);
    }
    if (missing || staked <= 0) {
      warnings.push(`payout ${cur.ts}: balance unavailable for a covered period`);
      continue;
    }
    const rate = cur.amount / staked;
    if (!(rate > 0) || rate > maxPlausible) {
      warnings.push(`payout ${cur.ts}: implausible rate ${rate.toFixed(1)} (dropped)`);
      continue;
    }
    const k = (b - a) / DAY;
    for (let d = a; d < b; d += DAY) out.push({ start: d, rate, periods: k });
  }
  return { periods: out, warnings };
}

/**
 * Daily staking-rate history for [fromTs, toTs) from a reference account's reward payouts and historical balances
 * (network access; ≈ 1 request per period + the reward pages). Read-only against the mirror.
 */
export async function fetchStakingHistory(fromTs: number, toTs: number, opts: { account?: string; mirror?: Pick<MirrorClient, 'get'>; log?: (m: string) => void } = {}): Promise<StakingHistory> {
  const account = opts.account ?? DEFAULT_STAKING_REFERENCE_ACCOUNT;
  const mirror = opts.mirror ?? politeMainnetMirror();
  const log = opts.log ?? (() => {});
  const payouts: RewardPayout[] = [];
  // one payout before fromTs is needed as the predecessor of the first one inside
  let next: string | null = `/accounts/${account}/rewards?limit=100&order=asc&timestamp=gte:${(fromTs - 10 * DAY).toFixed(9)}&timestamp=lt:${toTs.toFixed(9)}`;
  while (next) {
    const page: { rewards: Array<{ amount: number; timestamp: string }>; links?: { next?: string | null } } = await mirror.get(next);
    for (const r of page.rewards) payouts.push({ ts: Number(r.timestamp), amount: Number(r.amount) });
    next = page.links?.next ?? null;
  }
  log(`staking history ${account}: ${payouts.length} payouts`);
  const needed = new Set<number>();
  const sorted = [...payouts].sort((a, b) => a.ts - b.ts);
  for (let i = 1; i < sorted.length; i += 1) {
    const a = Math.floor((sorted[i - 1] as RewardPayout).ts / DAY) * DAY;
    const b = Math.floor((sorted[i] as RewardPayout).ts / DAY) * DAY;
    for (let d = a; d < b; d += DAY) needed.add(d);
  }
  const balances = new Map<number, number>();
  for (const d of [...needed].sort((x, y) => x - y)) {
    const r = await mirror.get<{ balances: Array<{ account: string; balance: number }> }>(`/balances?account.id=${account}&timestamp=lte:${d.toFixed(9)}`);
    const b = r.balances.find((x) => x.account === account);
    if (b) balances.set(d, Number(b.balance));
  }
  const { periods, warnings } = ratesFromPayouts(payouts, (d) => balances.get(d));
  return {
    account,
    fetchedAt: Math.floor(Date.now() / 1000),
    fromTs,
    toTs,
    method: `mirror /accounts/${account}/rewards ÷ ⌊/balances at each period start⌋ (balance snapshot ≤ period start)`,
    periods: periods.filter((p) => p.start >= fromTs - DAY && p.start < toTs),
    warnings,
  };
}

export function saveStakingHistory(h: StakingHistory, file = STAKING_HISTORY_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(h, null, 1)}\n`);
}

export function loadStakingHistory(file = STAKING_HISTORY_FILE): StakingHistory | undefined {
  if (!existsSync(file)) return undefined;
  const h = JSON.parse(readFileSync(file, 'utf8')) as StakingHistory;
  if (!Array.isArray(h.periods)) throw new Error(`${file}: not a staking history`);
  return h;
}

/**
 * Historical staking APR: the median of the measured rates of the last `medianOf` periods that ended at or before t
 * (rates are set at the end of a period), if the latest of them is at most `maxGapDays` old; otherwise the constant
 * (quality 'assumed').
 */
export class HistoricalStakingApr {
  private readonly starts: number[];
  private readonly rates: number[];

  constructor(
    readonly history?: StakingHistory,
    private readonly maxGapDays = 7,
    private readonly medianOf = 7,
  ) {
    const ps = [...(history?.periods ?? [])].sort((a, b) => a.start - b.start);
    this.starts = ps.map((p) => p.start);
    this.rates = ps.map((p) => p.rate);
  }

  get size(): number {
    return this.starts.length;
  }

  aprAt(t: number): StakingApr {
    // latest period with start + 1 d ≤ t
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.starts[mid] as number) + DAY <= t) lo = mid + 1;
      else hi = mid;
    }
    const i = lo - 1;
    if (i >= 0 && t - ((this.starts[i] as number) + DAY) <= this.maxGapDays * DAY) {
      const window = this.rates.slice(Math.max(0, i + 1 - this.medianOf), i + 1).sort((a, b) => a - b);
      const m = window.length >> 1;
      const rate = window.length % 2 ? (window[m] as number) : ((window[m - 1] as number) + (window[m] as number)) / 2;
      return {
        apr: aprFromRate(rate),
        ratePerHbarDay: rate,
        quality: 'measured',
        source: `payouts of ${this.history?.account ?? '?'}: median of ${window.length} periods up to ${this.starts[i]}`,
        periodStart: this.starts[i] as number,
      };
    }
    return defaultStakingApr(this.starts.length ? 'no measured period within 7 days before t' : 'no staking history file');
  }
}
