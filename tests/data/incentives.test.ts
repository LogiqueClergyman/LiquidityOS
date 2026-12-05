import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EPOCH_SEC,
  epochAt,
  epochStart,
  farmRows,
  incentiveCoverage,
  incentiveRateAt,
  incentiveUsdRateAt,
  lariRowsFromEpoch,
  lariShare,
  parseEpochCsv,
  parseLariEpochs,
  reconstructEpochBudgets,
  reconstructedLariRows,
  recordSnapshot,
  upsertIncentives,
  type IncentiveRow,
} from '../../src/data/incentives.ts';
import { getPool } from '../../src/data/pools.ts';
import { migrate, type DB } from '../../src/store/db.ts';

const P2 = '0.0.3951117';
const P9 = '0.0.3964804';
const P6 = '0.0.3964790';
const SAUCE = '0.0.731861';
const CSV = readFileSync(fileURLToPath(new URL('./fixtures/lari/Epoch_99.csv', import.meta.url)), 'utf8');

const newDb = (): DB => {
  const db = new Database(':memory:');
  migrate(db);
  return db;
};

/** /v2/rewards excerpt: a pre-2025 entry (array inputs, skipped), epoch 79 (no epochNumber field) and epoch 80. */
const REWARDS = [
  { id: 1, startTimestamp: 1700256600, endTimestamp: 1701466200, totalRewards: '1600000', inputsJson: [{ rewards: 15, contractId: P2 }] },
  {
    id: 83,
    startTimestamp: 1794848400,
    endTimestamp: 1796058000,
    totalRewards: '0',
    inputsJson: {
      pools: [
        { weight: 17.08, currency: 'SAUCE', contractId: P2 },
        { weight: 20.79, currency: 'SAUCE', contractId: P9 },
        { weight: 2.72, currency: 'SAUCE', contractId: P6 },
        { weight: 50, currency: 'HBAR', contractId: P2 },
        { weight: 50, currency: 'HBAR', contractId: P9 },
        { weight: 10, currency: 'PACK', contractId: P2 },
      ],
      rewards: { HBAR: 34970, SAUCE: 894983, PACK: 1000 },
    },
    lastSyncedAt: 1794852310,
    isActiveEpoch: false,
    isDisplayed: false,
    version: 2,
  },
  {
    id: 84,
    epochNumber: 80,
    startTimestamp: 1796058000,
    endTimestamp: 1797267600,
    totalRewards: '0',
    inputsJson: {
      pools: [
        { weight: 19.24, currency: 'SAUCE', contractId: P2 },
        { weight: 0, currency: 'SAUCE', contractId: P9 },
        { weight: 50, currency: 'HBAR', contractId: P2 },
      ],
      rewards: { HBAR: 38540, PRSM: 200000, SAUCE: 774701 },
    },
    lastSyncedAt: 1796067117,
    isActiveEpoch: false,
    isDisplayed: true,
    version: 2,
    epochNumberExtra: 'ignored',
  },
];

describe('epoch grid', () => {
  it('epoch 80 starts 2026-11-30 17:00 UTC and epoch 67 covers 2026-06-06', () => {
    expect(new Date(epochStart(80) * 1000).toISOString()).toBe('2026-11-30T17:00:00.000Z');
    expect(new Date(epochStart(67) * 1000).toISOString()).toBe('2026-06-01T17:00:00.000Z');
    expect(new Date(epochStart(67) * 1000).getUTCDay()).toBe(1); // Monday
    expect(epochAt(Date.UTC(2026, 5, 6) / 1000)).toBe(67);
    expect(epochAt(epochStart(74))).toBe(74);
    expect(epochAt(epochStart(74) - 1)).toBe(73);
    expect(EPOCH_SEC).toBe(1_209_600);
  });
});

describe('LARI API epochs', () => {
  it('parses version-2 epochs, derives missing epoch numbers and skips the old format', () => {
    const eps = parseLariEpochs(REWARDS);
    expect(eps.map((e) => [e.apiId, e.epoch])).toEqual([
      [83, 79],
      [84, 80],
    ]);
    expect(eps[0]!.rewards).toEqual({ HBAR: 34970, SAUCE: 894983, PACK: 1000 });
  });

  it('builds exact whole-pool rows (amount = budget × weight / 100) for registered LARI pools only', () => {
    const [e79, e80] = parseLariEpochs(REWARDS);
    const { rows, warnings } = lariRowsFromEpoch(e79!, 'api:/v2/rewards');
    expect(warnings).toEqual(['epoch 79: v2:2 currency PACK not mapped (skipped)']);
    expect(rows.map((r) => `${r.pool}/${r.token}`).sort()).toEqual(['v2:2/0.0.731861', 'v2:2/HBAR', 'v2:9/0.0.731861', 'v2:9/HBAR']); // pool 6 is not registered
    const s2 = rows.find((r) => r.pool === 'v2:2' && r.token === SAUCE)!;
    expect(s2).toMatchObject({ program: 'lari', epoch: 79, startTs: 1794848400, endTs: 1796058000, amountRaw: '152863096400', decimals: 6, quality: 'exact' });
    expect(s2.ratePerSec).toBeCloseTo(152863.0964 / 1_209_600, 12);
    const h2 = rows.find((r) => r.pool === 'v2:2' && r.token === 'HBAR')!;
    expect(h2).toMatchObject({ amountRaw: '1748500000000', decimals: 8 });
    const r80 = lariRowsFromEpoch(e80!, 'x').rows;
    expect(r80.find((r) => r.pool === 'v2:9' && r.token === SAUCE)).toMatchObject({ amountRaw: '0', ratePerSec: 0 }); // explicit zero weight
    expect(r80.find((r) => r.pool === 'v2:2' && r.token === SAUCE)!.amountRaw).toBe('149052472400');
  });
});

describe('epoch-results CSV reconstruction', () => {
  it('parses Epoch_N.csv rows (hbar token, &-joined pools, payout time)', () => {
    const rows = parseEpochCsv(CSV);
    expect(rows).toHaveLength(9);
    expect(rows[3]).toMatchObject({ account: '0.0.1004', amount: 30, state: 'SUCCESS', token: SAUCE, pools: [P2, P9], paidAt: 1796107204 });
    expect(rows[6]).toMatchObject({ token: 'HBAR', pools: [P2] });
    expect(rows[4]!.state).toBe('FAILED');
    expect(() => parseEpochCsv('a,b\n1,2')).toThrow(/missing column/);
  });

  it('gives exact single-pool bounds and the proportional-fit fixed point for multi-pool accounts', () => {
    const rec = reconstructEpochBudgets(parseEpochCsv(CSV));
    expect(rec.method).toBe('proportional-fit');
    expect(rec.totals.get(SAUCE)).toBeCloseTo(400, 9); // FAILED row excluded
    expect(rec.notPaid.get(SAUCE)).toBe(10);
    const a = rec.byPool.get(P2)!.get(SAUCE)!;
    const b = rec.byPool.get(P9)!.get(SAUCE)!;
    expect([a.single, a.multi, a.lower, a.upper, a.accountsSingle, a.accountsMulti]).toEqual([150, 30, 150, 180, 2, 1]);
    // fixed point B_A = 150 + 30·B_A/(B_A+B_B), B_A + B_B = 380 → B_A = 150·380/350
    expect(a.estimate).toBeCloseTo((150 * 380) / 350, 6);
    expect(b.estimate).toBeCloseTo(380 - (150 * 380) / 350, 6);
    expect(rec.byPool.get(P6)!.get(SAUCE)!.estimate).toBe(20);
    const ha = rec.byPool.get(P2)!.get('HBAR')!;
    expect(ha.estimate).toBeCloseTo(6.25, 6); // 5 + 3·B_A/15 → B_A = 6.25
    for (const m of rec.byPool.values()) {
      for (const e of m.values()) {
        expect(e.estimate).toBeGreaterThanOrEqual(e.lower - 1e-9);
        expect(e.estimate).toBeLessThanOrEqual(e.upper + 1e-9);
      }
    }
  });

  it('with a prior: neighbouring-epoch weight × token total paid, clamped to the hard bounds', () => {
    const prior = new Map([
      [P2, new Map([[SAUCE, 40]])],
      [P9, new Map([[SAUCE, 55]])],
      [P6, new Map([[SAUCE, 1]])],
    ]);
    const rec = reconstructEpochBudgets(parseEpochCsv(CSV), prior);
    expect(rec.method).toBe('prior-weights');
    expect(rec.methodByToken.get(SAUCE)).toBe('prior-weights');
    expect(rec.byPool.get(P2)!.get(SAUCE)!.estimate).toBeCloseTo(0.4 * 400, 9); // 160 ∈ [150, 180]
    expect(rec.byPool.get(P9)!.get(SAUCE)!.estimate).toBeCloseTo(0.55 * 400, 9); // 220 ∈ [200, 230]
    expect(rec.byPool.get(P6)!.get(SAUCE)!.estimate).toBe(20); // 4 clamped up to the single-pool payouts
    // no HBAR weights in the prior → that token falls back to the proportional fit
    expect(rec.methodByToken.get('HBAR')).toBe('proportional-fit');
    expect(rec.byPool.get(P2)!.get('HBAR')!.estimate).toBeCloseTo(6.25, 6);
    const clampHigh = reconstructEpochBudgets(parseEpochCsv(CSV), new Map([[P2, new Map([[SAUCE, 90]])]]));
    expect(clampHigh.byPool.get(P2)!.get(SAUCE)!.estimate).toBe(180); // 360 clamped to single + multi
    expect(clampHigh.byPool.get(P9)!.get(SAUCE)!.estimate).toBe(200); // weight 0 → lower bound
  });

  it('turns a reconstruction into reconstructed incentive rows on the epoch grid', () => {
    const rows = reconstructedLariRows(79, parseEpochCsv(CSV), 'github:test');
    const s2 = rows.find((r) => r.pool === 'v2:2' && r.token === SAUCE)!;
    expect(s2).toMatchObject({ quality: 'reconstructed', epoch: 79, startTs: epochStart(79), endTs: epochStart(80), decimals: 6 });
    expect(Number(s2.amountRaw) / 1e6).toBeCloseTo((150 * 380) / 350, 5);
    expect(s2.notes).toMatch(/bounds \[150\.00, 180\.00\]/);
  });
});

describe('incentives table', () => {
  const row = (over: Partial<IncentiveRow>): IncentiveRow => ({
    pool: 'v2:2',
    program: 'lari',
    epoch: 79,
    startTs: epochStart(79),
    endTs: epochStart(80),
    token: SAUCE,
    amountRaw: '1209600000000',
    decimals: 6,
    ratePerSec: 1,
    source: 'test',
    quality: 'exact',
    notes: null,
    ...over,
  });

  it('incentiveRateAt: start inclusive, end exclusive; the new epoch wins at the boundary', () => {
    const db = newDb();
    upsertIncentives(db, [
      row({}),
      row({ token: 'HBAR', decimals: 8, ratePerSec: 0.5, amountRaw: '60480000000000' }),
      row({ epoch: 80, startTs: epochStart(80), endTs: epochStart(81), ratePerSec: 2, amountRaw: '2419200000000' }),
      row({ pool: 'v1:156', program: 'v1farm', epoch: null, startTs: epochStart(79) + 100, endTs: epochStart(81), ratePerSec: 0.113 }),
    ]);
    expect(incentiveRateAt(db, 'v2:2', epochStart(79) - 1)).toEqual([]);
    const first = incentiveRateAt(db, 'v2:2', epochStart(79));
    expect(first.map((r) => [r.token, r.epoch, r.ratePerSec]).sort()).toEqual([
      [SAUCE, 79, 1],
      ['HBAR', 79, 0.5],
    ].sort());
    expect(incentiveRateAt(db, 'v2:2', epochStart(80) - 1).find((r) => r.token === SAUCE)!.epoch).toBe(79);
    const atBoundary = incentiveRateAt(db, 'v2:2', epochStart(80));
    expect(atBoundary).toHaveLength(1); // HBAR row of epoch 80 not stored → only SAUCE
    expect(atBoundary[0]).toMatchObject({ epoch: 80, ratePerSec: 2, program: 'lari' });
    expect(incentiveRateAt(db, 'v2:2', epochStart(81))).toEqual([]);
    expect(incentiveRateAt(db, 'v1:156', epochStart(79) + 99)).toEqual([]);
    expect(incentiveRateAt(db, 'v1:156', epochStart(80), 'v1farm')[0]).toMatchObject({ ratePerSec: 0.113, epoch: null });
    expect(incentiveRateAt(db, 'v1:156', epochStart(80), 'lari')).toEqual([]);
    const cov = incentiveCoverage(db);
    expect(cov.find((c) => c.pool === 'v2:2')).toMatchObject({ program: 'lari', fromTs: epochStart(79), toTs: epochStart(81), rows: 3, qualities: { exact: 3 } });
  });

  it('never lets a reconstructed row overwrite an exact one, but exact rows refresh', () => {
    const db = newDb();
    upsertIncentives(db, [row({ ratePerSec: 1 })]);
    upsertIncentives(db, [row({ ratePerSec: 9, quality: 'reconstructed' })]);
    expect(incentiveRateAt(db, 'v2:2', epochStart(79))[0]).toMatchObject({ ratePerSec: 1, quality: 'exact' });
    upsertIncentives(db, [row({ ratePerSec: 1.5, endTs: epochStart(80) + 10 })]);
    expect(incentiveRateAt(db, 'v2:2', epochStart(80) + 5)[0]).toMatchObject({ ratePerSec: 1.5 });
    expect((db.prepare('SELECT COUNT(*) n FROM incentives').get() as { n: number }).n).toBe(1);
  });

  it('values incentives in USD with route-pool candles at ts', () => {
    const db = newDb();
    upsertIncentives(db, [row({ ratePerSec: 2 }), row({ token: 'HBAR', decimals: 8, ratePerSec: 10 })]);
    const t = epochStart(79) + 1000;
    const ins = db.prepare(`INSERT INTO candles (pool, interval, start_ts, end_ts, open, high, low, close, volume_usd, liquidity_usd) VALUES (?, 'FIVEMIN', ?, ?, ?, ?, ?, ?, 0, 0)`);
    ins.run('v2:9', t - 300, t, 20, 20, 20, 20); // HBAR $0.05
    expect(incentiveUsdRateAt(db, 'v2:2', t)).toBeUndefined(); // no SAUCE price yet
    ins.run('v2:2', t - 300, t, 0.16, 0.16, 0.16, 0.16); // SAUCE = 0.16 HBAR = $0.008
    expect(incentiveUsdRateAt(db, 'v2:2', t)).toBeCloseTo(2 * 0.008 + 10 * 0.05, 12);
  });

  it('recordSnapshot is idempotent per distinct payload', () => {
    const db = newDb();
    recordSnapshot(db, 'api', { a: 1 }, 100);
    recordSnapshot(db, 'api', { a: 1 }, 200);
    recordSnapshot(db, 'api', { a: 2 }, 300);
    const rows = db.prepare('SELECT first_seen, last_seen FROM incentive_snapshots ORDER BY first_seen').all();
    expect(rows).toEqual([
      { first_seen: 100, last_seen: 200 },
      { first_seen: 300, last_seen: 300 },
    ]);
  });
});

describe('V1 farm rows', () => {
  it('rate = saucePerSecond · allocPoint / totalAllocPoint; HBAR dust leg dropped; amounts exact in raw units', () => {
    const s = { block: 1, allocPoint: 596n, totalAllocPoint: 5000n, saucePerSecond: 949_390n, hbarPerSecond: 1n };
    const rows = farmRows(getPool('v1:156'), [{ startTs: 1000, endTs: 1000 + 86_400, s }], 'test');
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r).toMatchObject({ pool: 'v1:156', program: 'v1farm', epoch: null, token: SAUCE, decimals: 6, quality: 'exact' });
    expect(r.ratePerSec * 60).toBeCloseTo(6.79, 2); // REST /farms sauceEmissions = 6.79 SAUCE/min
    expect(r.amountRaw).toBe(((949_390n * 596n * 86_400n) / 5000n).toString());
    expect(JSON.parse(r.notes!)).toMatchObject({ allocPoint: 596, totalAllocPoint: 5000, saucePerSecondRaw: '949390', stateBlock: 1 });
    const withHbar = farmRows(getPool('v1:156'), [{ startTs: 0, endTs: 10, s: { ...s, hbarPerSecond: 50_000n } }], 'test');
    expect(withHbar.map((x) => x.token)).toEqual([SAUCE, 'HBAR']);
    expect(withHbar[1]!.ratePerSec).toBeCloseTo((50_000 * 596) / 5000 / 1e8, 15);
  });
});

describe('LARI eligibility rule', () => {
  it('pays ℓ/(L_others + ℓ) only while in range', () => {
    expect(lariShare(1, 3, true)).toBe(0.25);
    expect(lariShare(1, 3, false)).toBe(0);
    expect(lariShare(0, 3, true)).toBe(0);
    expect(lariShare(2, 0, true)).toBe(1);
  });
});
