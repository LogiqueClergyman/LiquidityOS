/**
 * κ_fee of the 7-day simulator (src/earn/policy/simulate.ts): the calibrated constants (regression), the frozen
 * agent configuration agrees with the code, and the calibration scan (src/replay/run-agent.ts kappaFeeScan) on a
 * synthetic history: SIM is reported at κ = 1 whatever the constant, LEDGER = the per-swap fee rule.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HistoricalStakingApr } from '../../src/earn/staking.ts';
import { KAPPA_FEE, KAPPA_FEE_V1 } from '../../src/earn/policy/simulate.ts';
import { kappaFeeScan } from '../../src/replay/run-agent.ts';
import { buildFrozenAgentParams, FROZEN_AGENT_JSON, frozenMismatches, KAPPA_JSON, readFrozenAgent } from '../../scripts/replay-agent.ts';
import { DATA_FLOOR, DAY, RUN_START, agentHistory } from '../core/agent-fixtures.ts';
import { EARN_SERIES } from '../core/synthetic-earn.ts';

describe('κ_fee constants (regression)', () => {
  it('pool 9 = 0.84 (DEV calibration 2026-12-06), pool 2 = 0.7 (research 16 §1.5), V1 = 1', () => {
    expect(KAPPA_FEE).toEqual({ 'v2:2': 0.7, 'v2:9': 0.84 });
    expect(KAPPA_FEE_V1).toEqual({ 'v1:160': 1, 'v1:156': 1 });
    expect(Object.isFrozen(KAPPA_FEE)).toBe(true);
  });

  it('the stored DEV scan (when present) supports the constant: pooled pool-9 ratio rounds to it', () => {
    if (!existsSync(KAPPA_JSON)) return;
    const k = JSON.parse(readFileSync(KAPPA_JSON, 'utf8')) as { pooledPool9: { ratio: number }; byVariant: Record<string, { ratio: number }>; start: number; minDataTs: number };
    expect(Math.round(k.pooledPool9.ratio * 100) / 100).toBe(KAPPA_FEE['v2:9']);
    expect(k.start).toBeGreaterThanOrEqual(Date.parse('2026-09-12T00:00:00Z') / 1000); // DEV weeks only
    expect(Math.round(k.byVariant.v160_full!.ratio * 10) / 10).toBe(1);
  });

  it('the frozen agent configuration (config/frozen-agent-params.json) matches the code', () => {
    if (!existsSync(FROZEN_AGENT_JSON)) return;
    const fz = readFrozenAgent();
    expect(fz.kappaFee).toEqual({ ...KAPPA_FEE, ...KAPPA_FEE_V1 });
    expect(frozenMismatches(fz)).toEqual([]);
    expect(fz.engineVersion).toBe('earn-1.1.0');
    expect(fz.appetite).toBe('balanced');
    expect(buildFrozenAgentParams(null).promptVersion).toBe(fz.promptVersion);
  });
});

describe('kappaFeeScan on a synthetic history', () => {
  it('reports SIM at κ = 1 and LEDGER per-swap fees for every week and leg', async () => {
    const h = agentHistory(13);
    const r = await kappaFeeScan(h.db, { start: RUN_START, end: RUN_START + 9 * DAY, minDataTs: DATA_FLOOR, sourceOptions: { ...EARN_SERIES, hourlySteps: 30 * 24, returnSteps: 30 * 288, staking: new HistoricalStakingApr(undefined) } });
    expect(r.kind).toBe('kappa-fee-scan');
    expect(r.weeks).toBe(3);
    expect(Object.keys(r.byVariant).sort()).toEqual(['p9_w2.4', 'p9_w4.8', 'v156_full', 'v160_full']);
    for (const v of Object.values(r.byVariant)) {
      expect(v.n).toBe(3);
      expect(v.simUsd).toBeGreaterThan(0);
      expect(v.ledgerUsd).toBeGreaterThan(0);
      expect(v.ratio).toBeCloseTo(v.ledgerUsd / v.simUsd, 12);
    }
    expect(r.pooledPool9.ratio).toBeCloseTo((r.byVariant['p9_w2.4']!.ledgerUsd + r.byVariant['p9_w4.8']!.ledgerUsd) / (r.byVariant['p9_w2.4']!.simUsd + r.byVariant['p9_w4.8']!.simUsd), 12);
    // (the synthetic swaps and candle volumes are generated independently: the ratio itself is meaningless here)
    expect(r.pooledPool9.ratio).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.start >= DATA_FLOOR && x.start + 7 * DAY <= RUN_START + 9 * DAY)).toBe(true);
    await expect(kappaFeeScan(h.db, { start: DATA_FLOOR - DAY, end: DATA_FLOOR + 8 * DAY, minDataTs: DATA_FLOOR })).rejects.toThrow(/data floor/);
  }, 240_000);
});
