import { describe, expect, it } from 'vitest';
import { DEFAULT_STAKING_RATE, HistoricalStakingApr, LiveStakingApr, aprFromRate, rateFromNetworkStake, ratesFromPayouts, type NetworkStake, type StakingHistory } from '../../src/earn/staking.ts';

const DAY = 86_400;

/** Mainnet /api/v1/network/stake on 2026-12-05 (trimmed). */
const STAKE: NetworkStake = {
  max_stake_rewarded: 650000000000000000,
  max_staking_reward_rate_per_hbar: 4967,
  staking_reward_rate: 44516938271107,
  staking_period: { from: '1796428800.000000000', to: '1796515200.000000000' },
} as NetworkStake;

describe('live staking rate', () => {
  it('max_staking_reward_rate_per_hbar capped by the reward-pool rate', () => {
    const r = rateFromNetworkStake(STAKE);
    expect(r.maxRate).toBe(4967);
    expect(r.effectiveRate).toBeCloseTo((44516938271107 * 1e8) / 6.5e17, 6);
    expect(r.ratePerHbarDay).toBe(4967);
    expect(aprFromRate(r.ratePerHbarDay)).toBeCloseTo(0.01813, 5);
    const starved = rateFromNetworkStake({ ...STAKE, staking_reward_rate: 2e13 });
    expect(starved.ratePerHbarDay).toBeCloseTo((2e13 * 1e8) / 6.5e17, 9);
    expect(starved.ratePerHbarDay).toBeLessThan(4967);
    expect(r.periodStart).toBe(1796428800);
  });

  it('caches for the TTL, falls back to the last value, then to the constant', async () => {
    let now = 1_000_000;
    let calls = 0;
    let fail = false;
    const mirror = {
      get: async <T>(_path: string): Promise<T> => {
        calls += 1;
        if (fail) throw new Error('down');
        return STAKE as unknown as T;
      },
    };
    const s = new LiveStakingApr({ mirror, clock: () => now, ttlSec: 3600 });
    const a = await s.get();
    expect(a.quality).toBe('exact');
    expect(a.apr).toBeCloseTo(aprFromRate(4967), 15);
    await s.get();
    expect(calls).toBe(1);
    now += 3601;
    fail = true;
    const b = await s.get();
    expect(calls).toBe(2);
    expect(b.apr).toBe(a.apr);
    expect(b.source).toMatch(/stale/);
    const fresh = new LiveStakingApr({ mirror, clock: () => now });
    const c = await fresh.get();
    expect(c.quality).toBe('assumed');
    expect(c.ratePerHbarDay).toBe(DEFAULT_STAKING_RATE);
  });
});

describe('staking rate history from reward payouts', () => {
  it('rate = payout / Σ whole HBAR staked at each covered period start (0.0.4504372, 2026-12-05)', () => {
    const balances = new Map<number, number>([
      [1796342400, 10101800011366],
      [1796256000, 10101800011366],
    ]);
    const { periods, warnings } = ratesFromPayouts(
      [
        { ts: 1796374670.699541624, amount: 369644110 },
        { ts: 1796466520.569277104, amount: 501756406 },
      ],
      (d) => balances.get(d),
    );
    expect(warnings).toEqual([]);
    expect(periods).toHaveLength(1);
    expect(periods[0]?.start).toBe(1796342400);
    expect(periods[0]?.rate).toBeCloseTo(4967, 0);
  });

  it('a payout covering k periods gives their average; missing balances and implausible rates are dropped', () => {
    const d0 = 1_790_035_200;
    const { periods, warnings } = ratesFromPayouts(
      [
        { ts: d0 + 3600, amount: 1 },
        { ts: d0 + 3 * DAY + 60, amount: 3 * 1000 * 5000 }, // 3 periods × 1000 HBAR × 5000
        { ts: d0 + 4 * DAY + 60, amount: 999 },
        { ts: d0 + 5 * DAY + 60, amount: 1e12 },
      ],
      (d) => (d === d0 + 3 * DAY ? undefined : 1000e8 + 5e7),
    );
    expect(periods.map((p) => [p.start - d0, p.rate, p.periods])).toEqual([
      [0, 5000, 3],
      [DAY, 5000, 3],
      [2 * DAY, 5000, 3],
    ]);
    expect(warnings).toHaveLength(2);
  });

  it('serves the latest period that ended at or before t, else the constant', () => {
    const d0 = 1_790_035_200;
    const h: StakingHistory = {
      account: '0.0.x',
      fetchedAt: 0,
      fromTs: d0,
      toTs: d0 + 10 * DAY,
      method: 'test',
      periods: [
        { start: d0, rate: 4000, periods: 1 },
        { start: d0 + DAY, rate: 4500, periods: 1 },
      ],
      warnings: [],
    };
    const s = new HistoricalStakingApr(h, 7, 1);
    expect(s.aprAt(d0 + DAY - 1).quality).toBe('assumed'); // period d0 not finished yet
    expect(s.aprAt(d0 + DAY).ratePerHbarDay).toBe(4000);
    expect(s.aprAt(d0 + 2 * DAY + 5).ratePerHbarDay).toBe(4500);
    expect(new HistoricalStakingApr(h).aprAt(d0 + 2 * DAY + 5).ratePerHbarDay).toBe(4250); // default: median of the last 7
    expect(s.aprAt(d0 + 2 * DAY + 5).quality).toBe('measured');
    expect(s.aprAt(d0 + 20 * DAY).quality).toBe('assumed'); // more than 7 days without a measured period
    expect(new HistoricalStakingApr().aprAt(d0).apr).toBeCloseTo(aprFromRate(DEFAULT_STAKING_RATE), 15);
  });
});

describe('trailing median', () => {
  it('ignores isolated measurement outliers', () => {
    const d0 = 1_790_035_200;
    const rates = [5168, 5168, 5160, 5660, 5674, 2755, 5167, 5153];
    const h: StakingHistory = { account: 'x', fetchedAt: 0, fromTs: d0, toTs: d0 + 9 * DAY, method: 't', periods: rates.map((rate, i) => ({ start: d0 + i * DAY, rate, periods: 1 })), warnings: [] };
    expect(new HistoricalStakingApr(h).aprAt(d0 + 8 * DAY).ratePerHbarDay).toBe(5167);
  });
});
