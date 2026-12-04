import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { TESTNET } from '../../src/config/constants.ts';
import { DEFAULT_ALLOWLIST, DEFAULT_POLICY, policyConfig, PolicyConfigSchema, type PolicyConfig } from '../../src/policy/config.ts';
import {
  actionChecks,
  formatPolicy,
  normalizeContractId,
  preDecisionChecks,
  turnoverToday,
  utcDayStart,
  type ActionCheckInput,
  type PreDecisionInput,
} from '../../src/policy/gate.ts';
import { migrate, type DB } from '../../src/store/db.ts';

const NOW = 1_796_421_000; // unix seconds
const cfg: PolicyConfig = DEFAULT_POLICY;

const okPre = (over: Partial<PreDecisionInput> = {}): PreDecisionInput => ({
  now: NOW,
  snapshotTs: NOW - 30,
  mirrorLagSec: 2,
  oracle: { priceUsd: 0.0464, updatedAt: NOW - 120 },
  poolS: 0.0465,
  paused: false,
  lastActionTs: NOW - 3600,
  hotHbar: 100,
  ...over,
});

const okAction = (over: Partial<ActionCheckInput> = {}): ActionCheckInput => ({
  notionalUsd: 200,
  turnoverTodayUsd: 500,
  contractIds: [TESTNET.saucer.v2.positionManager, TESTNET.saucer.v2.swapRouter],
  minOutsPositive: true,
  slippageBps: 50,
  needsHbar: 40,
  ...over,
});

function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

describe('policy config', () => {
  it('has the testnet defaults', () => {
    expect(cfg).toMatchObject({
      perActionMaxUsd: 600,
      dailyTurnoverMaxUsd: 3000,
      maxSlippageBps: 100,
      minHotHbarReserve: 20,
      maxSnapshotAgeSec: 180,
      maxMirrorLagSec: 15,
      maxOracleDivergenceBps: 200,
      maxOracleAgeSec: 3600,
      cooldownSec: 900,
      hotCapHbar: 150,
      scheduleExpirySec: 21_600,
    });
  });

  it('allowlists the SaucerSwap testnet contracts and never the WHBAR contract', () => {
    for (const id of ['0.0.1308184', '0.0.1414040', '0.0.1390002', '0.0.19264', '0.0.9283328', '0.0.2661044', '0.0.1197038', '0.0.9959']) {
      expect(cfg.allowlistContracts).toContain(id);
    }
    expect(cfg.allowlistContracts).not.toContain('0.0.15057');
    expect(DEFAULT_ALLOWLIST).not.toContain(TESTNET.whbarContractForbidden);
  });

  it('rejects a config that allowlists 0.0.15057', () => {
    expect(() => policyConfig({ allowlistContracts: [...DEFAULT_ALLOWLIST, '0.0.15057'] })).toThrow(/forbidden/);
    expect(PolicyConfigSchema.safeParse({ allowlistContracts: ['0.0.15057'] }).success).toBe(false);
  });

  it('applies partial overrides and validates values', () => {
    expect(policyConfig({ cooldownSec: 60 }).cooldownSec).toBe(60);
    expect(policyConfig({ cooldownSec: 60 }).perActionMaxUsd).toBe(600);
    expect(() => policyConfig({ perActionMaxUsd: -1 })).toThrow();
    expect(() => policyConfig({ scheduleExpirySec: 5_356_801 })).toThrow();
  });
});

describe('preDecisionChecks', () => {
  it('passes on fresh, consistent data', () => {
    const r = preDecisionChecks(okPre(), cfg);
    expect(r).toMatchObject({ pass: true, reasons: [], flags: [] });
    expect(r.metrics.oracleDivergenceBps).toBeCloseTo(21.55, 1);
  });

  it('PAUSED', () => {
    const r = preDecisionChecks(okPre({ paused: true }), cfg);
    expect(r.pass).toBe(false);
    expect(r.flags).toEqual(['PAUSED']);
  });

  it('STALE_DATA: snapshot age', () => {
    expect(preDecisionChecks(okPre({ snapshotTs: NOW - 180 }), cfg).pass).toBe(true); // boundary inclusive
    const r = preDecisionChecks(okPre({ snapshotTs: NOW - 181 }), cfg);
    expect(r.pass).toBe(false);
    expect(r.flags).toEqual(['STALE_DATA']);
    expect(r.reasons[0]).toMatch(/^SNAPSHOT_STALE/);
  });

  it('STALE_DATA: snapshot from the future', () => {
    const r = preDecisionChecks(okPre({ snapshotTs: NOW + 120 }), cfg);
    expect(r.flags).toEqual(['STALE_DATA']);
    expect(r.reasons[0]).toMatch(/^SNAPSHOT_FUTURE/);
  });

  it('STALE_DATA: mirror lag', () => {
    const r = preDecisionChecks(okPre({ mirrorLagSec: 15.5 }), cfg);
    expect(r.flags).toEqual(['STALE_DATA']);
    expect(r.reasons[0]).toMatch(/^MIRROR_LAG/);
    expect(preDecisionChecks(okPre({ mirrorLagSec: Number.NaN }), cfg).flags).toEqual(['STALE_DATA']);
  });

  it('ORACLE_DIVERGENCE above the threshold', () => {
    expect(preDecisionChecks(okPre({ poolS: 0.0464 * 1.0199 }), cfg).pass).toBe(true);
    const r = preDecisionChecks(okPre({ poolS: 0.0464 * 1.025 }), cfg);
    expect(r.flags).toEqual(['ORACLE_DIVERGENCE']);
    const below = preDecisionChecks(okPre({ poolS: 0.0464 * 0.97 }), cfg);
    expect(below.flags).toEqual(['ORACLE_DIVERGENCE']);
  });

  it('ORACLE_STALE and ORACLE_UNAVAILABLE', () => {
    const stale = preDecisionChecks(okPre({ oracle: { priceUsd: 0.0464, updatedAt: NOW - 3601 } }), cfg);
    expect(stale.flags).toEqual(['ORACLE_STALE']);
    const missing = preDecisionChecks(okPre({ oracle: undefined }), cfg);
    expect(missing.pass).toBe(false);
    expect(missing.flags).toEqual(['ORACLE_UNAVAILABLE']);
    const bad = preDecisionChecks(okPre({ oracle: { priceUsd: 0, updatedAt: NOW } }), cfg);
    expect(bad.flags).toEqual(['ORACLE_UNAVAILABLE']);
  });

  it('COOLDOWN until cooldownSec has elapsed since the last action', () => {
    const r = preDecisionChecks(okPre({ lastActionTs: NOW - 899 }), cfg);
    expect(r.flags).toEqual(['COOLDOWN']);
    expect(r.metrics.cooldownRemainingSec).toBe(1);
    expect(preDecisionChecks(okPre({ lastActionTs: NOW - 900 }), cfg).pass).toBe(true);
    expect(preDecisionChecks(okPre({ lastActionTs: undefined }), cfg).pass).toBe(true);
    expect(preDecisionChecks(okPre({ lastActionTs: null }), cfg).pass).toBe(true);
  });

  it('LOW_GAS below the hot HBAR reserve', () => {
    expect(preDecisionChecks(okPre({ hotHbar: 20 }), cfg).pass).toBe(true);
    const r = preDecisionChecks(okPre({ hotHbar: 19.99 }), cfg);
    expect(r.flags).toEqual(['LOW_GAS']);
  });

  it('invalid pool price fails closed', () => {
    const r = preDecisionChecks(okPre({ poolS: Number.NaN }), cfg);
    expect(r.pass).toBe(false);
    expect(r.flags).toContain('INVALID_INPUT');
  });

  it('reports every failing check at once', () => {
    const r = preDecisionChecks(okPre({ paused: true, hotHbar: 1, lastActionTs: NOW - 10, snapshotTs: NOW - 1000 }), cfg);
    expect(new Set(r.flags)).toEqual(new Set(['PAUSED', 'LOW_GAS', 'COOLDOWN', 'STALE_DATA']));
    expect(formatPolicy(r)).toBe('REJECT:PAUSED,SNAPSHOT_STALE,COOLDOWN,LOW_GAS');
  });
});

describe('actionChecks', () => {
  it('passes a normal action', () => {
    expect(actionChecks(okAction(), cfg)).toEqual({ pass: true, reasons: [], requiresTopUp: false, topUpHbar: 0 });
  });

  it('per-action notional cap', () => {
    expect(actionChecks(okAction({ notionalUsd: 600 }), cfg).pass).toBe(true);
    const r = actionChecks(okAction({ notionalUsd: 600.01 }), cfg);
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/^PER_ACTION_CAP/);
  });

  it('daily turnover cap', () => {
    expect(actionChecks(okAction({ turnoverTodayUsd: 2800, notionalUsd: 200 }), cfg).pass).toBe(true);
    const r = actionChecks(okAction({ turnoverTodayUsd: 2801, notionalUsd: 200 }), cfg);
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toMatch(/^DAILY_TURNOVER_CAP/);
  });

  it('rejects the WHBAR contract 0.0.15057 (entity id and long-zero EVM form), even if a config allowlists it', () => {
    const r = actionChecks(okAction({ contractIds: ['0.0.15057'] }), cfg);
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/^FORBIDDEN_CONTRACT: 0\.0\.15057/);
    expect(normalizeContractId('0x0000000000000000000000000000000000003ad1')).toBe('0.0.15057');
    expect(actionChecks(okAction({ contractIds: ['0x0000000000000000000000000000000000003AD1'] }), cfg).reasons[0]).toMatch(/^FORBIDDEN_CONTRACT/);
    // Bypass the schema on purpose: the gate still hard-denies.
    const bad = { ...cfg, allowlistContracts: [...cfg.allowlistContracts, '0.0.15057'] };
    expect(actionChecks(okAction({ contractIds: ['0.0.15057'] }), bad).reasons[0]).toMatch(/^FORBIDDEN_CONTRACT/);
  });

  it('rejects contracts outside the allowlist; accepts known pool EVM addresses', () => {
    const r = actionChecks(okAction({ contractIds: [TESTNET.saucer.v2.positionManager, '0.0.123456'] }), cfg);
    expect(r.reasons).toEqual(['NOT_ALLOWLISTED: 0.0.123456']);
    expect(actionChecks(okAction({ contractIds: [TESTNET.saucer.v2.pool.evm] }), cfg).pass).toBe(true);
    expect(actionChecks(okAction({ contractIds: ['0xdeadbeef00000000000000000000000000000001'] }), cfg).pass).toBe(false);
    // The WHBAR *token* is not a contract the executor may call either.
    expect(actionChecks(okAction({ contractIds: [TESTNET.tokens.WHBAR.id] }), cfg).pass).toBe(false);
  });

  it('requires positive minimum outputs', () => {
    const r = actionChecks(okAction({ minOutsPositive: false }), cfg);
    expect(r.reasons[0]).toMatch(/^MIN_OUT_ZERO/);
  });

  it('maximum slippage 1%', () => {
    expect(actionChecks(okAction({ slippageBps: 100 }), cfg).pass).toBe(true);
    expect(actionChecks(okAction({ slippageBps: 101 }), cfg).reasons[0]).toMatch(/^SLIPPAGE/);
    expect(actionChecks(okAction({ slippageBps: -1 }), cfg).pass).toBe(false);
  });

  it('requiresTopUp when needsHbar exceeds the hot cap (gate still passes)', () => {
    const at = actionChecks(okAction({ needsHbar: 150 }), cfg);
    expect(at.requiresTopUp).toBe(false);
    const r = actionChecks(okAction({ needsHbar: 180 }), cfg);
    expect(r.pass).toBe(true);
    expect(r.requiresTopUp).toBe(true);
    expect(r.topUpHbar).toBe(50); // 180 − 150 + 20 reserve
  });

  it('with the hot balance known, uses the actual shortfall (needs + reserve − hot)', () => {
    const r = actionChecks(okAction({ needsHbar: 90, hotHbar: 100 }), cfg);
    expect(r.requiresTopUp).toBe(true);
    expect(r.topUpHbar).toBe(10);
    expect(actionChecks(okAction({ needsHbar: 80, hotHbar: 100 }), cfg).requiresTopUp).toBe(false);
    // After an executed top-up the hot may hold more than the cap: no second top-up.
    expect(actionChecks(okAction({ needsHbar: 180, hotHbar: 205 }), cfg).requiresTopUp).toBe(false);
  });

  it('invalid numbers fail closed', () => {
    expect(actionChecks(okAction({ notionalUsd: Number.NaN }), cfg).pass).toBe(false);
    expect(actionChecks(okAction({ turnoverTodayUsd: Number.NaN }), cfg).pass).toBe(false);
    expect(actionChecks(okAction({ needsHbar: -1 }), cfg).pass).toBe(false);
  });
});

describe('formatPolicy', () => {
  it('PASS when all pass, otherwise unique codes in order', () => {
    expect(formatPolicy({ pass: true, reasons: [] }, { pass: true, reasons: [] })).toBe('PASS');
    expect(formatPolicy({ pass: true, reasons: [] }, undefined)).toBe('PASS');
    expect(formatPolicy({ pass: false, reasons: ['COOLDOWN: 10s', 'LOW_GAS: x'] }, { pass: false, reasons: ['LOW_GAS: y', 'SLIPPAGE: 2'] })).toBe(
      'REJECT:COOLDOWN,LOW_GAS,SLIPPAGE',
    );
    expect(formatPolicy({ pass: false, reasons: [] })).toBe('REJECT:UNSPECIFIED');
  });
});

describe('turnoverToday', () => {
  const dayStart = utcDayStart(NOW);

  it('utcDayStart', () => {
    expect(dayStart % 86_400).toBe(0);
    expect(NOW - dayStart).toBeLessThan(86_400);
  });

  it('accepts a number or nothing', () => {
    expect(turnoverToday(1234.5, dayStart)).toBe(1234.5);
    expect(turnoverToday(undefined, dayStart)).toBe(0);
  });

  it('sums actions.params_json notionalUsd since the day start (ms timestamps), excluding failed rows', () => {
    const db = memDb();
    const ins = db.prepare(
      `INSERT INTO actions (id, created_at, updated_at, kind, venue, params_json, status) VALUES (?, ?, ?, 'v2_mint', 'saucerswap-v2', ?, ?)`,
    );
    ins.run('a', dayStart * 1000 + 5_000, 0, JSON.stringify({ notionalUsd: 100 }), 'confirmed');
    ins.run('b', dayStart * 1000 + 6_000, 0, JSON.stringify({ notionalUsd: 50.5 }), 'unknown');
    ins.run('c', dayStart * 1000 + 7_000, 0, JSON.stringify({ notionalUsd: 999 }), 'failed');
    ins.run('d', dayStart * 1000 - 1_000, 0, JSON.stringify({ notionalUsd: 777 }), 'confirmed'); // yesterday
    ins.run('e', dayStart * 1000 + 8_000, 0, JSON.stringify({ serial: 3 }), 'confirmed'); // no notional
    ins.run('f', dayStart * 1000 + 9_000, 0, 'not json', 'confirmed');
    expect(turnoverToday(db, dayStart)).toBeCloseTo(150.5, 9);
  });

  it('prefers a book_actions table when present (seconds timestamps)', () => {
    const db = memDb();
    db.exec('CREATE TABLE book_actions (id TEXT PRIMARY KEY, ts INTEGER, notional_usd REAL, status TEXT)');
    const ins = db.prepare('INSERT INTO book_actions (id, ts, notional_usd, status) VALUES (?, ?, ?, ?)');
    ins.run('1', dayStart + 10, 300, 'done');
    ins.run('2', dayStart + 20, -200, null); // sign does not matter for turnover
    ins.run('3', dayStart + 30, 1000, 'rejected');
    ins.run('4', dayStart - 30, 1000, 'done');
    db.prepare(`INSERT INTO actions (id, created_at, updated_at, kind, venue, params_json, status) VALUES ('x', ?, 0, 'k', 'v', ?, 'confirmed')`).run(
      dayStart * 1000 + 1,
      JSON.stringify({ notionalUsd: 5000 }),
    );
    expect(turnoverToday(db, dayStart)).toBe(500);
  });

  it('feeds actionChecks', () => {
    const db = memDb();
    db.exec('CREATE TABLE book_actions (id TEXT PRIMARY KEY, ts INTEGER, notional_usd REAL)');
    db.prepare('INSERT INTO book_actions VALUES (?, ?, ?)').run('1', dayStart + 1, 2900);
    const r = actionChecks(okAction({ turnoverTodayUsd: turnoverToday(db, dayStart), notionalUsd: 150 }), cfg);
    expect(r.reasons[0]).toMatch(/^DAILY_TURNOVER_CAP/);
  });
});
