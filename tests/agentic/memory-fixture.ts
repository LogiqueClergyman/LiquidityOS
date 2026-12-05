import Database from 'better-sqlite3';
import { migrate, type DB } from '../../src/store/db.ts';
import { MemoryStore, type EpisodeInput, type MemEvent } from '../../src/agentic/memory/store.ts';
import type { StandingRule } from '../../src/agentic/contract.ts';

export const T0 = 1_760_000_000; // unix s (arbitrary)
export const H = 3600;
export const DAY = 86_400;

export function memDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

export function newStore(runId = 'run-test'): MemoryStore {
  return new MemoryStore(memDb(), runId);
}

export function episode(over: Partial<EpisodeInput> & { ts: number }): EpisodeInput {
  return {
    kind: 'SESSION',
    cycleId: `c-${over.ts}`,
    sessionId: `run-test:S${over.sessionN ?? 1}`,
    sessionN: 1,
    ruleId: null,
    trigger: ['HEARTBEAT'],
    fp: { inRange: 'all', dist: 'gt2', volS: 'mid', volR: 'mid', volRegime: 'mid', epochPhase: 'gt48h', incentiveTrend: 'flat', mandateOk: 'y', engine: 'HOLD', edge: 'lt1', trig: 'HEARTBEAT' },
    engineChoice: 'HOLD',
    action: 'HOLD',
    chosen: 'HOLD',
    family: 'HOLD',
    accepted: true,
    end: 'HOLD',
    confidence: 'medium',
    fcst1: { mean: 0, p05: -1, p95: 1 },
    fcst7: { mean: 0, p05: -5, p95: 5 },
    pExit: 0.2,
    fcstInc7: 10,
    fcstFee7: 5,
    engine7Mean: 0,
    justification: 'engine edge below buffer on POOL_3',
    ...over,
  };
}

/** n sessions every 4 h, each graded at day 1 and day 7 with a deterministic outcome pattern. */
export function seedGraded(store: MemoryStore, n: number, opts: { family?: string; action?: 'HOLD' | 'PROPOSE'; real?: (i: number) => number; startN?: number } = {}): MemEvent[] {
  const evs: MemEvent[] = [];
  for (let i = 0; i < n; i += 1) {
    const sessionN = (opts.startN ?? 1) + i;
    const ts = T0 + i * 4 * H;
    const action = opts.action ?? (i % 2 === 0 ? 'PROPOSE' : 'HOLD');
    const e = store.appendEpisode(
      episode({
        ts,
        sessionN,
        sessionId: `run-test:S${sessionN}`,
        action,
        chosen: action === 'PROPOSE' ? 'v2:2_W1.2_F25' : 'HOLD',
        family: opts.family ?? (action === 'PROPOSE' ? 'POOL_3_RANGE' : 'HOLD'),
        trigger: [i % 3 === 0 ? 'OUT_OF_RANGE' : 'HEARTBEAT'],
        fp: { inRange: i % 2 ? 'all' : 'none', dist: 'gt2', volS: 'mid', volR: i % 3 ? 'low' : 'high', volRegime: i % 3 ? 'mid' : 'high', epochPhase: 'gt48h', incentiveTrend: 'flat', mandateOk: 'y', engine: 'HOLD', edge: 'lt1', trig: 'HEARTBEAT' },
      }),
    );
    evs.push(e);
  }
  // outcomes appended later (in horizon order), as the grader would
  for (let i = 0; i < n; i += 1) {
    const id = `D${i + 1}`;
    const real = opts.real ? opts.real(i) : ((i * 37) % 11) - 4;
    store.appendOutcome({ id, day: 1, realUsd: real / 5, regretUsd: Math.abs(real) / 4, pct: ((i * 13) % 10) / 10 + 0.05, devVsEngineUsd: null, best: null, exited: null, incRatio: null, feeRatio: null });
  }
  for (let i = 0; i < n; i += 1) {
    const id = `D${i + 1}`;
    const real = opts.real ? opts.real(i) : ((i * 37) % 11) - 4;
    store.appendOutcome({
      id,
      day: 7,
      realUsd: real,
      regretUsd: Math.abs(real) + 1,
      pct: ((i * 7) % 10) / 10 + 0.05,
      devVsEngineUsd: real / 2,
      best: 'v2:9_W2.4_F25',
      exited: i % 4 === 0,
      incRatio: 0.8 + ((i % 5) - 2) * 0.02,
      feeRatio: 0.9,
    });
  }
  return evs;
}

export const RULE: StandingRule = {
  pool: 'v2:2',
  kind: 'recentre',
  widthPct: 1.2,
  checkSec: 300,
  delaySec: 1800,
  thresholdPct: 0.5,
  minIncentiveUsdPerDay: null,
  exitIfIncentiveBelowUsdPerDay: null,
  stopLossPctNav: null,
  maxFiresPer24h: 2,
  expiresInH: 48,
};

export function dumpCaches(db: DB, runId: string): unknown {
  return {
    episodes: db.prepare('SELECT * FROM mem_episodes WHERE run_id = ? ORDER BY id').all(runId),
    notes: db.prepare('SELECT * FROM mem_notes WHERE run_id = ? ORDER BY id, version').all(runId),
    rules: db.prepare('SELECT * FROM mem_rules WHERE run_id = ? ORDER BY id, version').all(runId),
  };
}
