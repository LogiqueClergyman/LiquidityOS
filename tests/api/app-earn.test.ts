import { beforeAll, describe, expect, it } from 'vitest';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import type { LlmProvider, LlmRequest, LlmResult } from '../../src/agent/llm/types.ts';
import { createApp } from '../../src/api/app.ts';
import { AgentLoop } from '../../src/core/loop.ts';
import type { EarnParams } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import type { EngineParams } from '../../src/engine/contract.ts';
import { DEFAULT_PARAMS } from '../../src/engine/evaluate.ts';
import { createEarnLiveHooks } from '../../src/live/hooks-earn.ts';
import { DEFAULT_POLICY } from '../../src/policy/config.ts';
import { DAY, EARN_SERIES, earnHistory, earnSource, HOUR, type EarnSynth } from '../core/synthetic-earn.ts';
import { HistoricalDataSource } from '../../src/data/source.ts';
import { fakeEarnIO } from '../live/fakes-earn.ts';

const H0 = 1_790_006_400;
const RUN_START = H0 + 2 * DAY;
const BASE: EngineParams = { ...DEFAULT_PARAMS, paths: 200, horizonSteps: 24 };
const EPARAMS: EarnParams = { ...DEFAULT_EARN_PARAMS, base: BASE };

class AdjustingProvider implements LlmProvider {
  readonly name = 'stub' as const;
  readonly model = 'stub-adjusting';
  private readonly inner = new StubProvider();
  async complete(req: LlmRequest): Promise<LlmResult> {
    const r = await this.inner.complete(req);
    const j = JSON.parse(r.text) as Record<string, unknown>;
    j.adjustments = { incentiveHaircut: 0.25, rVolMultiplier: 1, sVolMultiplier: 1, crowdingMultiplier: 1.5, excludePools: [] };
    j.adjustmentReason = 'Crowding on the SAUCE/HBAR pool.';
    return { ...r, text: JSON.stringify(j), parsed: j };
  }
}

let hist: EarnSynth;
let app: ReturnType<typeof createApp>;
const get = async (path: string): Promise<any> => (await app.request(path)).json();

beforeAll(async () => {
  hist = earnHistory({ startTs: H0, days: 3 });
  // a base replay run and an earning LIVE run (earning hooks over a fake rail) on the same DB
  const base = AgentLoop.create({
    db: hist.db,
    source: new HistoricalDataSource(hist.db, { ...EARN_SERIES, now: RUN_START }),
    runId: 'base-replay',
    mode: 'replay-test',
    params: BASE,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: true },
  });
  await base.runWindow(RUN_START, RUN_START + 2 * HOUR);
  const psrc = earnSource(hist, RUN_START);
  const io = fakeEarnIO({ db: hist.db, now: () => psrc.now() + 2, oracle: () => ({ priceUsd: psrc.base.priceAtSync(psrc.now()), updatedAt: psrc.now() - 60 }) });
  const loop = AgentLoop.create({
    db: hist.db,
    source: psrc.base,
    runId: 'live-earn-api',
    mode: 'live',
    params: BASE,
    policy: DEFAULT_POLICY,
    decider: { provider: new AdjustingProvider(), anonymize: false },
    storeFullSnapshot: true,
    hooks: createEarnLiveHooks({ db: hist.db, runId: 'live-earn-api', policy: DEFAULT_POLICY, dryRun: false }, io),
    earning: { params: EPARAMS, source: psrc },
  });
  await loop.runWindow(RUN_START, RUN_START + 8 * HOUR);
  app = createApp(hist.db, { controlToken: null, llmDailyBudgetUsd: 3, accountsFile: '/nonexistent', now: () => (RUN_START + 8 * HOUR) * 1000 });
}, 120_000);

describe('dashboard API for an EARNING run', () => {
  it('/api/runs exposes the agent mode (base | earning) and the EARNING MODE label', async () => {
    const { runs } = await get('/api/runs');
    const e = runs.find((r: any) => r.id === 'live-earn-api');
    const b = runs.find((r: any) => r.id === 'base-replay');
    expect(e).toMatchObject({ mode: 'live', agentMode: 'earning', earning: true, labels: ['MAINNET SHADOW (PAPER)', 'LIVE TESTNET', 'EARNING MODE'] });
    expect(b).toMatchObject({ mode: 'replay-test', agentMode: 'base', earning: false, labels: ['REPLAY'] });
  });

  it('/api/state: mode earning + the earning block (pot per pool, idle per asset, attribution, mandate, epoch, adjustments, components)', async () => {
    const s = await get('/api/state');
    expect(s.mode).toBe('earning');
    expect(s.run).toMatchObject({ id: 'live-earn-api', agentMode: 'earning', engineVersion: 'earn-1.0.0' });
    const e = s.earning;
    expect(e.label).toBe('MAINNET SHADOW (PAPER)');
    expect(JSON.stringify(e)).not.toMatch(/profit"/i);
    expect(e.navUsd).toBeGreaterThan(1900);
    expect(e.prices.R).toBeGreaterThan(0);
    expect(e.prices.sauceUsd).toBeCloseTo(e.prices.R * e.prices.S, 12);
    expect(Array.isArray(e.pools)).toBe(true);
    for (const p of e.pools) {
      expect(p).toHaveProperty('pool');
      expect(typeof p.valueUsd).toBe('number');
      expect(typeof p.inRange).toBe('boolean');
      expect(p.amounts).toHaveProperty('SAUCE');
    }
    expect(e.idle).toMatchObject({ USDC: expect.any(Number), HBAR: expect.any(Number), SAUCE: expect.any(Number), hbarStaked: true });
    const poolsPlusIdle = e.pools.reduce((a: number, p: any) => a + p.valueUsd, 0) + e.idle.valueUsd + e.accrued.valueUsd;
    expect(poolsPlusIdle).toBeCloseTo(e.navUsd, 6);
    expect(Object.keys(e.attribution)).toEqual(expect.arrayContaining(['feesUsd', 'incentivesUsd', 'stakingUsd', 'costsUsd']));
    expect(e.mandate).toMatchObject({ usdTarget: 0.5, usdBand: 0.1, usdLow: 0.4, usdHigh: 0.6, sauceCap: 0.25 });
    expect(typeof e.mandate.usdShare).toBe('number');
    expect(e.incentives.epoch).toBeGreaterThan(0);
    expect(e.incentives.secondsToNextEpoch).toBeGreaterThan(0);
    expect(e.lastAdjustments).toMatchObject({ adjustments: { incentiveHaircut: 0.25, crowdingMultiplier: 1.5 }, reason: 'Crowding on the SAUCE/HBAR pool.' });
    expect(e.candidates.length).toBeGreaterThan(10);
    const hold = e.candidates.find((c: any) => c.isHold);
    expect(hold.id).toBe('HOLD+SH_HOLD');
    expect(hold.components).toMatchObject({ feesUsd: expect.any(Number), incentivesUsd: expect.any(Number), stakingUsd: expect.any(Number), priceEffectUsd: expect.any(Number) });
    expect(s.position.kind).toBe('EARNING_POT');
    expect(s.candidates.length).toBe(e.candidates.length); // the generic table still works
  });

  it('/api/state?run=<id> selects a run; a base run has mode base and no earning block', async () => {
    const s = await get('/api/state?run=base-replay');
    expect(s.mode).toBe('base');
    expect(s.earning).toBeUndefined();
    expect(s.run.agentMode).toBe('base');
  });

  it('/api/marks: earning fields per point (R, incentives, staking, mandate shares); base points unchanged', async () => {
    const m = await get('/api/marks?run=live-earn-api');
    expect(m.agentMode).toBe('earning');
    expect(m.points.length).toBeGreaterThan(5);
    for (const p of m.points) {
      expect(p.r).toBeGreaterThan(0);
      expect(typeof p.incentivesUsd).toBe('number');
      expect(typeof p.stakingUsd).toBe('number');
      expect(typeof p.usdShare).toBe('number');
    }
    const b = await get('/api/marks?run=base-replay');
    expect(b.agentMode).toBeUndefined();
    expect(Object.keys(b.points[0]).sort()).toEqual(['costsUsd', 'feesUsd', 'holdNavUsd', 'inRange', 'navUsd', 's', 'ts', 'unmanagedNavUsd']);
  });

  it('/api/cycles/:id: earning drill-down (components, adjustments, adjusted verdict)', async () => {
    const id = (hist.db.prepare(`SELECT id FROM cycles WHERE run_id = 'live-earn-api' AND triggered = 1 ORDER BY seq LIMIT 1`).get() as { id: string }).id;
    const d = await get(`/api/cycles/${encodeURIComponent(id)}`);
    expect(d.run.agentMode).toBe('earning');
    expect(d.earning).toMatchObject({ mode: 'earning', decisionBasis: 'adjusted', adjustments: { incentiveHaircut: 0.25, crowdingMultiplier: 1.5 } });
    expect(d.earning.adjusted.candidates.length).toBe(d.earning.candidates.length);
  });

  it('is read-only: no trade / execute endpoint', async () => {
    for (const path of ['/api/control/execute', '/api/control/trade', '/api/execute']) {
      const res = await app.request(path, { method: 'POST' });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });
});
