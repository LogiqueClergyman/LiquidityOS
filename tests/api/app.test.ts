import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { calibration, createApp, mirrorTxId, policyView, positionView, railView, realizedMap } from '../../src/api/app.ts';
import { getState, migrate, type DB } from '../../src/store/db.ts';

const NOW_MS = Date.UTC(2026, 11, 5, 12, 0, 0);
const NOW_SEC = NOW_MS / 1000;
const DAY = '2026-12-05';
const T0 = NOW_SEC - 6 * 3600; // live run start (unix s)
const R0 = NOW_SEC - 40 * 86_400; // replay window start
const TOKEN = 'test-control-token-123';

const BOOK = { ts: T0, hbar: 10, usdc: 5, v2: { Sa: 0.044, Sb: 0.0486, L: 189_000 }, feesHbar: 2, feesUsdc: 0.4, costsUsd: 1.3 };

// ---------------------------------------------------------------------------------------------
// Fixtures (shapes follow src/engine/contract.ts Evaluation and src/agent/decide.ts DecisionRecord)
// ---------------------------------------------------------------------------------------------

function evaluation(bestId: string, recommendation: 'HOLD' | 'SWITCH', ts: number) {
  const row = (candidateId: string, score: number, extra: Record<string, unknown> = {}) => ({
    candidateId,
    feasible: true,
    meanRelPnlUsd: score + 0.2,
    cvar5RelPnlUsd: score - 6,
    p05: score - 5,
    p50: score + 0.1,
    p95: score + 4,
    pExit: 0.25,
    expectedFeesUsd: 3.1,
    switchCostUsd: candidateId === 'HOLD' ? 0 : 0.9,
    score,
    notes: [],
    targetState: { ts, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0 },
    ...extra,
  });
  return {
    engineVersion: 'engine-0.3.0',
    seed: 'a'.repeat(64),
    ts,
    sigma24h: 0.042,
    sigmaSources: { ewma5m: 0.041, hourly30d: 0.045, note: 'not a number' },
    confidence: 'high',
    noiseUsd: 0.25,
    bufferUsd: 0.8,
    candidates: [
      { id: 'HOLD', kind: 'HOLD', deployFraction: 1, description: 'Keep the current position' },
      { id: 'RESERVE', kind: 'RESERVE', deployFraction: 0, description: 'Everything idle' },
      { id: 'V2_W5_F100', kind: 'V2_RANGE', widthPct: 0.05, deployFraction: 1, description: 'Re-center ±5%' },
      { id: 'V2_W10_F100', kind: 'V2_RANGE', widthPct: 0.1, deployFraction: 1, description: 'Widen to ±10%' },
      { id: 'V1_FULL_F100', kind: 'V1_FULL', deployFraction: 1, description: 'V1 full range' },
    ],
    scores: [
      row('HOLD', -1.0, { pExit: 0.31 }),
      row('RESERVE', -0.6, { pExit: 0, expectedFeesUsd: 0 }),
      row('V2_W5_F100', -0.7),
      row('V2_W10_F100', bestId === 'V2_W10_F100' ? 0.4 : -0.5, { pExit: 0.08 }),
      { ...row('V1_FULL_F100', Number.NaN), feasible: false, infeasibleReason: 'V1 pool depth too low', score: null },
    ],
    holdId: 'HOLD',
    bestId,
    recommendation,
  };
}

function decisionRecord(action: 'HOLD' | 'EXECUTE', candidateId: string, source: 'llm' | 'stub' | 'fallback-hold', engineChoiceId: string) {
  return {
    output: {
      action,
      candidateId,
      justification:
        action === 'EXECUTE'
          ? 'Widen to ±10%: score 0.4 vs HOLD -1.0 clears the 0.8 buffer; pExit falls from 0.31 to 0.08.'
          : 'HOLD: no candidate beats HOLD by more than the 0.8 USD buffer.',
      riskNotes: action === 'EXECUTE' ? ['Fees may fall if volume drops'] : [],
      anomalyFlags: source === 'fallback-hold' ? ['LOW_CONFIDENCE'] : [],
      citedFigures: { 'HOLD.score': -1, 'engine.bufferUsd': 0.8 },
    },
    source,
    provider: source === 'llm' ? 'anthropic' : 'stub',
    model: source === 'llm' ? 'claude-sonnet-5-5' : 'stub',
    promptHash: 'b'.repeat(64),
    outputHash: 'c'.repeat(64),
    usage: { inputTokens: 1800, outputTokens: 140, cacheReadTokens: 1500, cacheWriteTokens: 0 },
    costUsd: source === 'llm' ? 0.012 : 0,
    latencyMs: 2100,
    validation: source === 'fallback-hold' ? { ok: false, reasons: ['PROVIDER_ERROR (anthropic) timeout'], warnings: [] } : { ok: true, reasons: [], warnings: [] },
    engineBestId: 'V2_W10_F100',
    engineChoiceId,
    agreedWithEngine: candidateId === engineChoiceId,
    rawText: '{"action":"HOLD"}',
    stopReason: 'end_turn',
    prompt: { system: 'You are the decision step of LiquidityOS', user: '{"engine":{}}' },
    calls: [{ provider: 'anthropic', model: 'claude-sonnet-5-5', status: 'ok', costUsd: 0.012, latencyMs: 2100 }],
  };
}

const PASS_POLICY = {
  policy: 'PASS',
  pre: { pass: true, reasons: [], flags: [], metrics: { snapshotAgeSec: 12, mirrorLagSec: 2.1, oracleDivergenceBps: 14, cooldownRemainingSec: 0 } },
  action: { pass: true, reasons: [], requiresTopUp: false, topUpHbar: 0 },
};
const REJECT_POLICY = {
  policy: 'REJECT:COOLDOWN',
  pre: { pass: false, reasons: ['COOLDOWN: 600s of 900s remaining'], flags: ['COOLDOWN'], metrics: { snapshotAgeSec: 9, mirrorLagSec: 1.8, cooldownRemainingSec: 600 } },
};

const EXEC_TX_1 = '0.0.11735398@1796421394.827730898';
const EXEC_TX_2 = '0.0.11735398@1796421425.861931055';

interface CycleSeed {
  id: string;
  run: string;
  seq: number;
  ts: number;
  action: 'HOLD' | 'EXECUTE';
  chosen: string;
  nav: number;
  hold: number;
  unmanaged: number;
  evaluation: unknown;
  decision: unknown;
  policy?: unknown;
  rail?: unknown;
  receiptSeq?: number;
  triggered?: number;
}

function insertCycle(db: DB, c: CycleSeed): void {
  db.prepare(
    `INSERT INTO cycles (id, run_id, seq, ts, s, oracle_s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action,
       nav_usd, hold_nav_usd, unmanaged_nav_usd, rail_json, receipt_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.id,
    c.run,
    c.seq,
    c.ts,
    0.0463,
    0.0464,
    `snap-${c.id}`,
    JSON.stringify({ market: { S: 0.0463, oracleS: 0.0464 }, book: BOOK }),
    JSON.stringify(c.evaluation),
    c.decision === undefined ? null : JSON.stringify(c.decision),
    c.policy === undefined ? null : JSON.stringify(c.policy),
    c.triggered ?? 1,
    c.chosen,
    c.action,
    c.nav,
    c.hold,
    c.unmanaged,
    c.rail === undefined ? null : JSON.stringify(c.rail),
    c.receiptSeq ?? null,
  );
}

function insertGrade(db: DB, g: { cycle: string; run: string; chosen: string; chosenUsd: number; holdUsd: number; unmanagedUsd?: number | null; best: string; bestUsd: number; regret: number; pct: number | null; exited: number | null; pExit: number | null; json?: unknown }): void {
  db.prepare(
    `INSERT INTO grades (cycle_id, run_id, graded_at, horizon_end, chosen, chosen_realized_usd, hold_realized_usd, unmanaged_realized_usd, best_hindsight_id, best_hindsight_usd,
       regret_usd, forecast_percentile, exited_range, forecast_p_exit, json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(g.cycle, g.run, NOW_MS, NOW_SEC, g.chosen, g.chosenUsd, g.holdUsd, g.unmanagedUsd ?? null, g.best, g.bestUsd, g.regret, g.pct, g.exited, g.pExit, JSON.stringify(g.json ?? {}));
}

function seed(db: DB): void {
  db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'live-1',
    'live',
    'Live agent',
    T0,
    T0,
    null,
    JSON.stringify({ bookStartUsd: 2000, model: 'claude-sonnet-5-5', provider: 'anthropic', policy: { perActionMaxUsd: 500 }, anthropicApiKey: 'sk-should-never-leak' }),
    'running',
    null,
  );
  db.prepare(`INSERT INTO runs (id, mode, label, created_at, window_start, window_end, params_json, status, report_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'rp-test',
    'replay-test',
    'Days 61-90 test window',
    T0 - 3600,
    R0,
    R0 + 30 * 86_400,
    JSON.stringify({ bookStartUsd: 2000 }),
    'done',
    JSON.stringify({ agent: { netVsHoldUsd: 12.5, feesUsd: 40.1, costsUsd: 9.2, maxDrawdownPct: 0.031, rebalances: 7 }, unmanaged: { netVsHoldUsd: -8.4 }, hold: { netVsHoldUsd: 0 } }),
  );

  // Live cycles: HOLD (graded), EXECUTE (receipt + action + rail), fallback HOLD (policy reject) — latest.
  insertCycle(db, { id: 'c1', run: 'live-1', seq: 1, ts: T0 + 600, action: 'HOLD', chosen: 'HOLD', nav: 2000.5, hold: 2001, unmanaged: 2000.5, evaluation: evaluation('V2_W5_F100', 'HOLD', T0 + 600), decision: decisionRecord('HOLD', 'HOLD', 'llm', 'HOLD'), policy: PASS_POLICY, receiptSeq: 6 });
  insertCycle(db, {
    id: 'c2',
    run: 'live-1',
    seq: 2,
    ts: T0 + 3600,
    action: 'EXECUTE',
    chosen: 'V2_W10_F100',
    nav: 1999.2,
    hold: 1998.1,
    unmanaged: 1997.0,
    evaluation: evaluation('V2_W10_F100', 'SWITCH', T0 + 3600),
    decision: decisionRecord('EXECUTE', 'V2_W10_F100', 'llm', 'V2_W10_F100'),
    policy: PASS_POLICY,
    rail: { status: 'confirmed', txs: [{ kind: 'v2_exit', txId: EXEC_TX_1, status: 'SUCCESS' }, { kind: 'v2_mint', txId: EXEC_TX_2, status: 'SUCCESS' }] },
    receiptSeq: 7,
  });
  insertCycle(db, {
    id: 'c3',
    run: 'live-1',
    seq: 3,
    ts: T0 + 7200,
    action: 'HOLD',
    chosen: 'HOLD',
    nav: 2003.4,
    hold: 2001.0,
    unmanaged: 1999.9,
    evaluation: evaluation('V2_W10_F100', 'SWITCH', T0 + 7200),
    decision: decisionRecord('HOLD', 'HOLD', 'fallback-hold', 'V2_W10_F100'),
    policy: REJECT_POLICY,
    receiptSeq: 8,
  });
  insertGrade(db, {
    cycle: 'c1',
    run: 'live-1',
    chosen: 'HOLD',
    chosenUsd: -1.2,
    holdUsd: -1.2,
    unmanagedUsd: -1.2,
    best: 'V2_W10_F100',
    bestUsd: -0.6,
    regret: 0.6,
    pct: 0.42,
    exited: 0,
    pExit: 0.31,
    json: { realized: { HOLD: -1.2, RESERVE: -0.4, V2_W5_F100: -1.1, V2_W10_F100: -0.6 } },
  });

  // Live marks (the latest is newer than the latest cycle).
  const markIns = db.prepare(
    'INSERT INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (let i = 0; i <= 4; i += 1) markIns.run('live-1', T0 + i * 1800, 0.0463, 2000 + i, 2000 + i * 0.5, 2000 + i * 0.2, i * 0.4, 1.3, 1, JSON.stringify(BOOK));
  markIns.run('live-1', T0 + 7200 + 900, 0.0465, 2004.1, 2001.6, 2000.4, 2.4, 1.3, 1, JSON.stringify(BOOK));

  // Replay: 3000 marks (downsampled to ≤ 2000), 10 cycles and grades with known calibration.
  const many = db.transaction(() => {
    for (let i = 0; i < 3000; i += 1) {
      markIns.run('rp-test', R0 + i * 300, 0.046 + 0.001 * Math.sin(i / 50), 2000 + i * 0.004, 2000 + Math.sin(i / 80), 2000 - i * 0.002, i * 0.01, i * 0.002, i % 7 === 0 ? 0 : 1, '{}');
    }
  });
  many();
  const pcts = [0.02, 0.1, 0.3, 0.5, 0.5, 0.7, 0.9, 0.97, 0.6, 0.4];
  const exits: Array<[number, number]> = [
    [0.1, 0],
    [0.15, 0],
    [0.3, 1],
    [0.35, 0],
    [0.5, 1],
    [0.55, 0],
    [0.7, 1],
    [0.9, 1],
    [0.05, 0],
    [0.25, 0],
  ];
  const regrets = [0, 0.5, 1, 0, 2, 0, 0.3, 0.2, 0, 1];
  for (let i = 0; i < 10; i += 1) {
    const id = `r${i}`;
    const exec = i % 3 === 0;
    insertCycle(db, { id, run: 'rp-test', seq: i + 1, ts: R0 + i * 86_400, action: exec ? 'EXECUTE' : 'HOLD', chosen: exec ? 'V2_W10_F100' : 'HOLD', nav: 2000 + i, hold: 2000, unmanaged: 1999, evaluation: evaluation('V2_W10_F100', exec ? 'SWITCH' : 'HOLD', R0 + i * 86_400), decision: decisionRecord(exec ? 'EXECUTE' : 'HOLD', exec ? 'V2_W10_F100' : 'HOLD', 'stub', exec ? 'V2_W10_F100' : 'HOLD') });
    const [pExit, exited] = exits[i] ?? [0, 0];
    const regret = regrets[i] ?? 0;
    insertGrade(db, { cycle: id, run: 'rp-test', chosen: exec ? 'V2_W10_F100' : 'HOLD', chosenUsd: i % 2 ? 1 : -1, holdUsd: 0, unmanagedUsd: -0.5, best: regret === 0 ? (exec ? 'V2_W10_F100' : 'HOLD') : 'RESERVE', bestUsd: 1 + regret, regret, pct: pcts[i] ?? null, exited, pExit });
  }

  // Evidence.
  const rIns = db.prepare('INSERT INTO receipts (id, created_at, cycle, decision_id, topic_id, sequence, tx_id, json, decision_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  rIns.run('rc-6', (T0 + 610) * 1000, 1, 'c1', '0.0.11735401', 6, '0.0.11735398@1796424156.624562130', JSON.stringify({ v: 1, cycle: 1, chosen: 'HOLD', policy: 'PASS', model: 'claude-sonnet-5-5', txIds: [], bookNavUsd: 2000.5, decisionHash: 'd'.repeat(64) }), 'd'.repeat(64), 'published');
  rIns.run('rc-7', (T0 + 3700) * 1000, 2, 'c2', '0.0.11735401', 7, '0.0.11735398@1796424164.854894370', JSON.stringify({ v: 1, cycle: 2, chosen: 'V2_W10_F100', policy: 'PASS', model: 'claude-sonnet-5-5', txIds: [EXEC_TX_1, EXEC_TX_2], bookNavUsd: 1999.2, decisionHash: 'e'.repeat(64) }), 'e'.repeat(64), 'published');
  db.prepare('INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, signed_bytes_hex, status, result_json, error, gas_used, fee_tinybar) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'a1',
    (T0 + 3650) * 1000,
    (T0 + 3660) * 1000,
    'c2',
    'v2_mint',
    'saucerswap-v2',
    JSON.stringify({ notionalUsd: 120, tickLower: -1200, tickUpper: 1200 }),
    EXEC_TX_2,
    'ff00',
    'confirmed',
    JSON.stringify({ status: 'SUCCESS', gasUsed: 709_956, feeTinybar: 128_502_036, hashscan: 'https://hashscan.io/testnet/transaction/0.0.11735398-1796421425-861931055' }),
    null,
    709_956,
    128_502_036,
  );
  const sIns = db.prepare('INSERT INTO schedules (id, created_at, schedule_id, scheduled_tx_id, amount_hbar, expires_at, status, executed_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  sIns.run('s1', NOW_MS - 600_000, '0.0.11735969', '0.0.11735398@1796424171.876809327?scheduled', 40, NOW_MS + 5 * 3600_000, 'pending', null, 'top-up for V2 re-center');
  sIns.run('s0', NOW_MS - 86_400_000, '0.0.11735000', null, 2, NOW_MS - 80_000_000, 'executed', NOW_MS - 86_000_000, 'smoke');

  const lIns = db.prepare('INSERT INTO llm_calls (id, day, created_at, provider, model, reserved_usd, actual_usd, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  lIns.run('l1', DAY, NOW_MS - 7_200_000, 'anthropic', 'claude-sonnet-5-5', 0.05, 0.012, 'ok');
  lIns.run('l2', DAY, NOW_MS - 3_600_000, 'anthropic', 'claude-sonnet-5-5', 0.05, 0.01, 'ok');
  lIns.run('l3', DAY, NOW_MS - 60_000, 'anthropic', 'claude-sonnet-5-5', 0.05, null, 'reserved');
  lIns.run('l4', DAY, NOW_MS - 30_000, 'anthropic', 'claude-sonnet-5-5', 0.05, 0, 'denied');
  lIns.run('l5', '2026-12-04', NOW_MS - 86_400_000, 'anthropic', 'claude-sonnet-5-5', 0.5, 0.5, 'ok');
}

function freshDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

async function getJson(app: ReturnType<typeof createApp>, path: string, init?: RequestInit): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await app.request(path, init);
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body, headers: res.headers };
}

// ---------------------------------------------------------------------------------------------

describe('api: seeded database', () => {
  let db: DB;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    db = freshDb();
    seed(db);
    app = createApp(db, { controlToken: TOKEN, llmDailyBudgetUsd: 3, now: () => NOW_MS });
  });

  it('GET /api/health', async () => {
    const { status, body } = await getJson(app, '/api/health');
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.schemaVersion).toBeGreaterThanOrEqual(5);
    expect(body.labels.shadow).toBe('MAINNET SHADOW (PAPER)');
  });

  it('GET /api/state summarizes the live run', async () => {
    const { status, body } = await getJson(app, '/api/state');
    expect(status).toBe(200);
    expect(body.run).toMatchObject({ id: 'live-1', mode: 'live', bookStartUsd: 2000, model: 'claude-sonnet-5-5' });
    expect(body.paused).toBe(false);

    // NAV comes from the latest mark (newer than the latest cycle).
    expect(body.nav).toMatchObject({ source: 'mark', navUsd: 2004.1, holdNavUsd: 2001.6, unmanagedNavUsd: 2000.4, startUsd: 2000, label: 'MAINNET SHADOW (PAPER)' });
    expect(body.nav.vsHoldUsd).toBeCloseTo(2.5, 9);
    expect(body.nav.vsUnmanagedUsd).toBeCloseTo(3.7, 9);
    expect(body.nav.changeUsd).toBeCloseTo(4.1, 9);

    // Position: V2 range around S = 0.0465 → in range, composition from closed-form amounts.
    expect(body.position.kind).toBe('V2');
    expect(body.position.inRange).toBe(true);
    expect(body.position.range.low).toBe(0.044);
    expect(body.position.range.high).toBe(0.0486);
    expect(body.position.positionHbar).toBeGreaterThan(0);
    expect(body.position.positionUsdc).toBeGreaterThan(0);
    expect(body.position.valueUsd).toBeGreaterThan(1900);
    expect(body.position.valueUsd).toBeLessThan(2100);
    expect(body.position.description).toContain('V2 range');

    // Latest decision: the fallback HOLD of cycle 3.
    expect(body.decision).toMatchObject({ cycleId: 'c3', seq: 3, action: 'HOLD', candidateId: 'HOLD', source: 'fallback-hold', agreedWithEngine: false });
    expect(body.decision.validation.ok).toBe(false);
    expect(body.decision.validation.reasons[0]).toContain('PROVIDER_ERROR');
    expect(body.decision.anomalyFlags).toEqual(['LOW_CONFIDENCE']);
    expect(body.decision.prompt).toBeUndefined(); // compact view in /api/state

    expect(body.engine).toMatchObject({ bestId: 'V2_W10_F100', holdId: 'HOLD', recommendation: 'SWITCH', engineChoiceId: 'V2_W10_F100', bufferUsd: 0.8 });
    expect(body.engine.sigmaSources).toEqual({ ewma5m: 0.041, hourly30d: 0.045 });
    expect(body.candidates).toHaveLength(5);
    const best = body.candidates.find((c: any) => c.isBest);
    const hold = body.candidates.find((c: any) => c.isHold);
    const v1 = body.candidates.find((c: any) => c.id === 'V1_FULL_F100');
    expect(best.id).toBe('V2_W10_F100');
    expect(best.dHoldUsd).toBeCloseTo(1.4, 9);
    expect(best.clearsBuffer).toBe(true);
    expect(hold.isChosen).toBe(true);
    expect(v1).toMatchObject({ feasible: false, infeasibleReason: 'V1 pool depth too low', score: null });

    expect(body.policy).toMatchObject({ status: 'REJECT', label: 'REJECT:COOLDOWN', flags: ['COOLDOWN'] });
    expect(body.policy.checks[0].pass).toBe(false);
    expect(body.policyLimits.source).toBe('run');
    expect(body.policyLimits.limits.perActionMaxUsd).toBe(500);
    expect(body.policyLimits.limits.cooldownSec).toBeGreaterThan(0);

    expect(body.latestCycle).toMatchObject({ id: 'c3', action: 'HOLD', policy: { status: 'REJECT' } });
    expect(body.stats).toMatchObject({ cycles: 3, executed: 1, holds: 2, llmDecisions: 2, fallbackHolds: 1 });
    expect(body.stats.lastExecuted).toMatchObject({ id: 'c2', chosen: 'V2_W10_F100' });
    expect(body.stats.inRangeShare).toBe(1);

    expect(body.pendingSchedules).toHaveLength(1);
    expect(body.pendingSchedules[0]).toMatchObject({ scheduleId: '0.0.11735969', amountHbar: 40, expired: false, cosignHint: 'npm run cosign -- 0.0.11735969' });
    expect(body.pendingSchedules[0].hashscan).toBe('https://hashscan.io/testnet/schedule/0.0.11735969');

    // Today's committed LLM spend = settled actuals + open reservation; denied and yesterday's rows excluded.
    expect(body.llm.day).toBe(DAY);
    expect(body.llm.spentTodayUsd).toBeCloseTo(0.012 + 0.01 + 0.05, 9);
    expect(body.llm.settledTodayUsd).toBeCloseTo(0.022, 9);
    expect(body.llm.callsToday).toBe(3);
    expect(body.llm.deniedToday).toBe(1);
    expect(body.llm.dailyBudgetUsd).toBe(3);

    expect(body.accounts.hcsTopic.hashscan).toMatch(/^https:\/\/hashscan\.io\/testnet\/topic\//);
    expect(JSON.stringify(body)).not.toContain('sk-should-never-leak');
  });

  it('GET /api/runs and /api/runs/:id', async () => {
    const list = await getJson(app, '/api/runs');
    expect(list.status).toBe(200);
    expect(list.body.runs.map((r: any) => r.id)).toEqual(['live-1', 'rp-test']);
    const live = list.body.runs[0];
    expect(live).toMatchObject({ cycles: 3, executed: 1, graded: 1, labels: ['MAINNET SHADOW (PAPER)', 'LIVE TESTNET'], lastNavUsd: 2004.1 }); // latest mark wins over the latest cycle
    expect(list.body.runs[1].lastNavUsd).toBeCloseTo(2000 + 2999 * 0.004, 9);
    expect(live.createdAtMs).toBe(T0 * 1000);
    expect(list.body.runs[1].labels).toEqual(['REPLAY']);

    const one = await getJson(app, '/api/runs/rp-test');
    expect(one.status).toBe(200);
    expect(one.body.run.report.agent.netVsHoldUsd).toBe(12.5);
    expect(one.body.run.marksSummary.n).toBe(3000);
    expect(one.body.run.bookStartUsd).toBe(2000);
    expect(one.body.run.windowStartMs).toBe(R0 * 1000);

    const liveDetail = await getJson(app, '/api/runs/live-1');
    expect(liveDetail.body.run.params.anthropicApiKey).toBe('[redacted]');

    const missing = await getJson(app, '/api/runs/nope');
    expect(missing.status).toBe(404);

    const replay = await getJson(app, '/api/replay');
    expect(replay.body.runs.map((r: any) => r.id)).toEqual(['rp-test']);
    expect(replay.body.runs[0].report.unmanaged.netVsHoldUsd).toBe(-8.4);
  });

  it('GET /api/cycles lists compact cycles with filters and paging', async () => {
    const all = await getJson(app, '/api/cycles?run=live-1');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ runId: 'live-1', total: 3 });
    expect(all.body.items.map((c: any) => c.seq)).toEqual([3, 2, 1]);
    const c2 = all.body.items[1];
    expect(c2).toMatchObject({
      id: 'c2',
      action: 'EXECUTE',
      chosen: 'V2_W10_F100',
      receiptSeq: 7,
      txCount: 2,
      policy: { status: 'PASS', label: 'PASS' },
      decision: { source: 'llm', model: 'claude-sonnet-5-5', action: 'EXECUTE', validationOk: true, agreedWithEngine: true },
      engine: { recommendation: 'SWITCH', bestId: 'V2_W10_F100', confidence: 'high' },
    });
    expect(c2.vsHoldUsd).toBeCloseTo(1.1, 9);
    expect(c2.grade).toBeNull();
    expect(all.body.items[2].grade).toMatchObject({ regretUsd: 0.6, forecastPercentile: 0.42, withinBand: true });
    expect(all.body.items[0].decision.anomalyFlags).toEqual(['LOW_CONFIDENCE']);
    expect(JSON.stringify(all.body)).not.toContain('targetState'); // compact: no big blobs

    const exec = await getJson(app, '/api/cycles?executed=1');
    expect(exec.body.runId).toBe('live-1'); // default = latest live run
    expect(exec.body.items.map((c: any) => c.id)).toEqual(['c2']);

    const page = await getJson(app, '/api/cycles?run=live-1&limit=1&offset=1');
    expect(page.body.items.map((c: any) => c.id)).toEqual(['c2']);
    expect(page.body.total).toBe(3);

    const everything = await getJson(app, '/api/cycles?run=all&limit=100');
    expect(everything.body.total).toBe(13);

    const unknown = await getJson(app, '/api/cycles?run=nope');
    expect(unknown.body).toMatchObject({ runId: 'nope', total: 0, items: [] });

    const alias = await getJson(app, '/api/decisions?run=live-1');
    expect(alias.body.total).toBe(3);
  });

  it('GET /api/cycles/:id returns the full detail with grade and counterfactuals', async () => {
    const { status, body } = await getJson(app, '/api/cycles/c1');
    expect(status).toBe(200);
    expect(body.cycle).toMatchObject({ id: 'c1', seq: 1, action: 'HOLD' });
    expect(body.run).toMatchObject({ id: 'live-1', mode: 'live' });
    expect(body.snapshot.book.v2.L).toBe(189_000);
    expect(body.decision.prompt.system).toContain('LiquidityOS');
    expect(body.decision.citedFigures).toEqual({ 'HOLD.score': -1, 'engine.bufferUsd': 0.8 });
    expect(body.grade).toMatchObject({ regretUsd: 0.6, bestHindsightId: 'V2_W10_F100', exitedRange: false, withinBand: true });
    expect(body.grade.json.realized.RESERVE).toBe(-0.4);
    expect(body.forecast).toMatchObject({ candidateId: 'HOLD', realizedUsd: -1.2, percentile: 0.42, withinBand: true, pExit: 0.31 });
    expect(body.forecast.p05).toBeCloseTo(-6, 9);
    expect(body.forecast.p95).toBeCloseTo(3, 9);

    const cf = new Map(body.counterfactual.map((r: any) => [r.id, r]));
    expect(cf.size).toBe(5);
    expect(cf.get('HOLD')).toMatchObject({ isChosen: true, isHold: true, realizedUsd: -1.2, inBand: true });
    expect(cf.get('V2_W10_F100')).toMatchObject({ isHindsightBest: true, realizedUsd: -0.6 });
    expect(cf.get('V1_FULL_F100')).toMatchObject({ realizedUsd: null, inBand: null });
    expect((cf.get('RESERVE') as any).errorUsd).toBeCloseTo(-0.4 - -0.4, 9);

    expect(body.receipts).toHaveLength(1);
    expect(body.receipts[0].sequence).toBe(6);

    const c2 = await getJson(app, '/api/cycles/c2');
    expect(c2.body.grade).toBeNull();
    expect(c2.body.counterfactual).toEqual([]);
    expect(c2.body.actions).toHaveLength(1);
    expect(c2.body.actions[0].hashscan).toContain('0.0.11735398-1796421425-861931055');
    expect(c2.body.rail.txs.map((t: any) => t.url)).toEqual([
      'https://hashscan.io/testnet/transaction/0.0.11735398-1796421394-827730898',
      'https://hashscan.io/testnet/transaction/0.0.11735398-1796421425-861931055',
    ]);
    expect(c2.body.policy.checks.length).toBeGreaterThanOrEqual(2);

    const snap = await getJson(app, '/api/decisions/c2/snapshot');
    expect(snap.body).toMatchObject({ cycleId: 'c2', snapshotHash: 'snap-c2' });

    const missing = await getJson(app, '/api/cycles/missing');
    expect(missing.status).toBe(404);
  });

  it('GET /api/marks downsamples to ≤ 2000 points and keeps both ends', async () => {
    const { status, body } = await getJson(app, '/api/marks?run=rp-test');
    expect(status).toBe(200);
    expect(body).toMatchObject({ runId: 'rp-test', mode: 'replay-test', total: 3000, labels: ['REPLAY'] });
    expect(body.points.length).toBeLessThanOrEqual(2000);
    expect(body.points.length).toBeGreaterThan(1000);
    expect(body.points[0].ts).toBe(R0);
    expect(body.points.at(-1).ts).toBe(R0 + 2999 * 300);
    for (let i = 1; i < body.points.length; i += 1) expect(body.points[i].ts).toBeGreaterThan(body.points[i - 1].ts);
    expect(body.points[0]).toMatchObject({ navUsd: 2000, holdNavUsd: 2000, unmanagedNavUsd: 2000 });
    expect(body.events.map((e: any) => e.cycleId)).toEqual(['r0', 'r3', 'r6', 'r9']);
    expect(body.summary.inRangeShare).toBeCloseTo(1 - 429 / 3000, 9);

    const small = await getJson(app, '/api/marks?run=rp-test&limit=100');
    expect(small.body.points.length).toBeLessThanOrEqual(100);
    expect(small.body.points.at(-1).ts).toBe(R0 + 2999 * 300);

    const live = await getJson(app, '/api/marks');
    expect(live.body.runId).toBe('live-1');
    expect(live.body.points).toHaveLength(6);
    expect(live.body.step).toBe(1);

    const all = await getJson(app, '/api/marks?run=all');
    expect(all.status).toBe(400);
  });

  it('GET /api/grades returns rows and a calibration summary', async () => {
    const { status, body } = await getJson(app, '/api/grades?run=rp-test');
    expect(status).toBe(200);
    expect(body.total).toBe(10);
    expect(body.items).toHaveLength(10);
    expect(body.items[0].cycle).toMatchObject({ seq: 10, action: 'EXECUTE' });
    const cal = body.calibration;
    expect(cal.n).toBe(10);
    expect(cal.regret.meanUsd).toBeCloseTo(0.5, 9);
    expect(cal.regret.maxUsd).toBe(2);
    expect(cal.band.withinShare).toBeCloseTo(0.8, 9);
    expect(cal.band.belowShare).toBeCloseTo(0.1, 9);
    expect(cal.band.aboveShare).toBeCloseTo(0.1, 9);
    expect(cal.percentileHistogram).toEqual([1, 1, 0, 1, 1, 2, 1, 1, 0, 2]);
    expect(cal.exit.n).toBe(10);
    expect(cal.exit.observedRate).toBeCloseTo(0.4, 9);
    expect(cal.exit.bins.map((b: any) => b.n)).toEqual([3, 3, 2, 1, 1]);
    expect(cal.exit.bins[0].observedRate).toBe(0);
    expect(cal.exit.bins[4].observedRate).toBe(1);
    expect(cal.exit.brier).toBeGreaterThan(0);
    expect(cal.vsHold.n).toBe(10);
    expect(cal.vsHold.notWorseShare).toBeCloseTo(0.5, 9);
    expect(cal.hindsightBestShare).toBeCloseTo(0.4, 9);

    const all = await getJson(app, '/api/grades');
    expect(all.body).toMatchObject({ runId: 'all', total: 11 });
    const live = await getJson(app, '/api/grades?run=live');
    expect(live.body).toMatchObject({ runId: 'live-1', total: 1 });
  });

  it('GET /api/receipts includes HashScan topic/message links', async () => {
    const { status, body } = await getJson(app, '/api/receipts?limit=10');
    expect(status).toBe(200);
    expect(body.total).toBe(2);
    expect(body.topic).toEqual({ id: '0.0.11735401', hashscan: 'https://hashscan.io/testnet/topic/0.0.11735401' });
    const [latest] = body.items;
    expect(latest).toMatchObject({ sequence: 7, chosen: 'V2_W10_F100', policy: 'PASS', status: 'published', txIds: [EXEC_TX_1, EXEC_TX_2] });
    expect(latest.links).toEqual({
      topic: 'https://hashscan.io/testnet/topic/0.0.11735401',
      message: 'https://hashscan.io/testnet/transaction/0.0.11735398-1796424164-854894370',
      mirror: 'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11735401/messages/7',
    });
  });

  it('GET /api/actions includes HashScan, gas and fee', async () => {
    const { status, body } = await getJson(app, '/api/actions');
    expect(status).toBe(200);
    expect(body).toMatchObject({ label: 'LIVE TESTNET', total: 1, confirmed: 1 });
    expect(body.totalFeeHbar).toBeCloseTo(1.28502036, 9);
    expect(body.items[0]).toMatchObject({ kind: 'v2_mint', status: 'confirmed', resultStatus: 'SUCCESS', gasUsed: 709_956, feeTinybar: 128_502_036, decisionId: 'c2' });
    expect(body.items[0].feeHbar).toBeCloseTo(1.28502036, 9);
    expect(body.items[0].hashscan).toBe('https://hashscan.io/testnet/transaction/0.0.11735398-1796421425-861931055');
    expect(body.items[0].params.notionalUsd).toBe(120);
    expect(JSON.stringify(body)).not.toContain('signed_bytes');
  });

  it('control endpoints require the bearer token', async () => {
    const none = await getJson(app, '/api/control/pause', { method: 'POST' });
    expect(none.status).toBe(401);
    const wrong = await getJson(app, '/api/control/pause', { method: 'POST', headers: { authorization: 'Bearer wrong-token' } });
    expect(wrong.status).toBe(401);
    const basic = await getJson(app, '/api/control/pause', { method: 'POST', headers: { authorization: `Basic ${TOKEN}` } });
    expect(basic.status).toBe(401);
    expect(getState(db, 'paused')).toBeUndefined();

    const ok = await getJson(app, '/api/control/pause', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, paused: true });
    expect(getState(db, 'paused')).toBe('1');
    expect((await getJson(app, '/api/state')).body.paused).toBe(true);

    const resume = await getJson(app, '/api/control/resume', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(resume.body).toEqual({ ok: true, paused: false });
    expect(getState(db, 'paused')).toBe('0');

    const get = await getJson(app, '/api/control/pause');
    expect(get.status).toBe(404);
  });

  it('control endpoints return 403 when CONTROL_TOKEN is unset', async () => {
    const off = createApp(db, { controlToken: null, llmDailyBudgetUsd: 3, now: () => NOW_MS });
    const res = await getJson(off, '/api/control/pause', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(403);
    const resume = await getJson(off, '/api/control/resume', { method: 'POST' });
    expect(resume.status).toBe(403);
  });

  it('CORS allows GET only', async () => {
    const res = await app.request('/api/health', { headers: { origin: 'https://example.org' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const pre = await app.request('/api/control/pause', { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'POST' } });
    expect(pre.headers.get('access-control-allow-methods') ?? '').not.toContain('POST');
  });

  it('serves the web app at /, the classic dashboard at /classic, and refuses traversal', async () => {
    const index = await app.request('/');
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    expect(await index.text()).toContain('LiquidityOS');
    const classic = await app.request('/classic');
    expect(classic.status).toBe(200);
    expect(await classic.text()).toContain('MAINNET SHADOW (PAPER)');
    const mod = await app.request('/js/main.js');
    expect(mod.status).toBe(200);
    expect(mod.headers.get('content-type')).toContain('javascript');
    expect((await app.request('/showcase/')).status).toBe(302);
    expect((await app.request('/js/../../package.json')).status).toBe(404);

    const js = await app.request('/app.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');
    const css = await app.request('/styles.css');
    expect(css.headers.get('content-type')).toContain('text/css');

    expect((await app.request('/../package.json')).status).toBe(404);
    expect((await app.request('/%2e%2e/package.json')).status).toBe(404);
    expect((await app.request('/.env')).status).toBe(404);
    expect((await app.request('/nope.html')).status).toBe(404);
    const apiMissing = await getJson(app, '/api/nope');
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.body.error).toBe('not found');
  });
});

describe('api: empty and malformed data', () => {
  it('works on an empty database (empty states, no errors)', async () => {
    const db = freshDb();
    const app = createApp(db, { controlToken: null, llmDailyBudgetUsd: null, now: () => NOW_MS });
    const state = await getJson(app, '/api/state');
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({ run: null, nav: null, position: null, decision: null, latestCycle: null, candidates: [], pendingSchedules: [], paused: false });
    expect(state.body.llm.spentTodayUsd).toBe(0);
    expect(state.body.policyLimits.source).toBe('default');
    for (const path of ['/api/runs', '/api/cycles', '/api/marks', '/api/grades', '/api/receipts', '/api/actions', '/api/replay']) {
      const r = await getJson(app, path);
      expect(r.status, path).toBe(200);
    }
    const grades = await getJson(app, '/api/grades');
    expect(grades.body.calibration).toMatchObject({ n: 0, regret: { meanUsd: null }, band: { withinShare: null } });
    expect((await getJson(app, '/api/marks')).body.points).toEqual([]);
  });

  it('survives malformed and partial JSON columns', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO runs (id, mode, created_at, params_json, status) VALUES ('L', 'live', 1, 'not json', 'running')`).run();
    db.prepare(
      `INSERT INTO cycles (id, run_id, seq, ts, s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action, nav_usd, hold_nav_usd, unmanaged_nav_usd, rail_json)
       VALUES ('x1', 'L', 1, 100, 0.05, 'h', '{}', 'not json', '{"output": 5, "validation": "bad"}', '[1,2', 0, 'HOLD', 'HOLD', 2000, 2000, 2000, 'null')`,
    ).run();
    db.prepare(
      `INSERT INTO cycles (id, run_id, seq, ts, s, snapshot_hash, snapshot_json, evaluation_json, decision_json, policy_json, triggered, chosen, action, nav_usd, hold_nav_usd, unmanaged_nav_usd)
       VALUES ('x2', 'L', 2, 200, 0.05, 'h', '{"book": {"hbar": 100, "usdc": 5}}', '{"scores": [{"candidateId": "HOLD", "score": "oops"}, 7], "holdId": "HOLD"}', NULL, '"PASS"', 0, 'HOLD', 'HOLD', 2000, 2000, 2000)`,
    ).run();
    db.prepare(`INSERT INTO book_marks (run_id, ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range, state_json) VALUES ('L', 50, 0.05, 1, 1, 1, 0, 0, NULL, '{{{')`).run();
    db.prepare(`INSERT INTO grades (cycle_id, run_id, graded_at, horizon_end, chosen, chosen_realized_usd, hold_realized_usd, best_hindsight_id, best_hindsight_usd, regret_usd, json) VALUES ('x1', 'L', 1, 2, 'HOLD', 0, 0, 'HOLD', 0, 0, 'broken')`).run();
    db.prepare(`INSERT INTO receipts (id, json, decision_hash, status) VALUES ('rx', '{bad', 'h', 'submitting')`).run();
    db.prepare(`INSERT INTO actions (id, created_at, updated_at, kind, venue, params_json, status, result_json) VALUES ('ax', 1, 1, 'swap', 'v1', '{', 'unknown', '{')`).run();
    const app = createApp(db, { controlToken: null, llmDailyBudgetUsd: null, now: () => NOW_MS });

    const state = await getJson(app, '/api/state');
    expect(state.status).toBe(200);
    expect(state.body.decision).toBeNull(); // decision_json NULL on the latest cycle
    expect(state.body.candidates).toEqual([{ ...state.body.candidates[0], id: 'HOLD', score: null, isHold: true }]);
    expect(state.body.policy).toMatchObject({ status: 'PASS', label: 'PASS' });
    expect(state.body.position).toMatchObject({ kind: 'IDLE', idleHbar: 100, idleUsdc: 5 });
    expect(state.body.position.valueUsd).toBeCloseTo(100 * 0.05 + 5, 9);

    const d1 = await getJson(app, '/api/cycles/x1');
    expect(d1.status).toBe(200);
    expect(d1.body.candidates).toEqual([]);
    expect(d1.body.policy).toBeNull();
    expect(d1.body.rail).toBeNull();
    expect(d1.body.decision.action).toBeNull();
    expect(d1.body.decision.validation).toEqual({ ok: null, reasons: [], warnings: [] });
    expect(d1.body.grade.json).toBeNull();

    for (const path of ['/api/cycles?run=L', '/api/grades?run=L', '/api/marks?run=L', '/api/receipts', '/api/actions', '/api/runs/L']) {
      const r = await getJson(app, path);
      expect(r.status, path).toBe(200);
    }
    expect((await getJson(app, '/api/receipts')).body.items[0]).toMatchObject({ receipt: null, links: { topic: null, message: null, mirror: null } });
    expect((await getJson(app, '/api/actions')).body.items[0]).toMatchObject({ hashscan: null, params: null });
  });
});

describe('api: view helpers', () => {
  it('mirrorTxId normalizes SDK and mirror forms', () => {
    expect(mirrorTxId('0.0.5@1796421379.1234')).toBe('0.0.5-1796421379-000001234');
    expect(mirrorTxId('0.0.5@1796421379.739414154?scheduled')).toBe('0.0.5-1796421379-739414154');
    expect(mirrorTxId('0.0.5-1796421379-739414154')).toBe('0.0.5-1796421379-739414154');
    expect(mirrorTxId('javascript:alert(1)')).toBeNull();
  });

  it('policyView handles flag records and bare strings', () => {
    const v = policyView({ flags: { paused: false, staleData: true, newActionsAllowed: false } });
    expect(v?.status).toBe('REJECT');
    expect(v?.checks.find((c) => c.name === 'Fresh data')?.pass).toBe(false);
    expect(v?.flags).toEqual(['staleData']);
    expect(policyView('REJECT:SLIPPAGE')?.pass).toBe(false);
    expect(policyView(null)).toBeNull();
  });

  it('railView accepts plain tx id lists and rejects unsafe links', () => {
    const r = railView({ txIds: ['0.0.1@1.2'], actions: [{ txId: '0.0.1@3.4', hashscan: 'javascript:alert(1)' }] });
    expect(r?.txs.map((t) => t.url).sort()).toEqual(['https://hashscan.io/testnet/transaction/0.0.1-1-000000002', 'https://hashscan.io/testnet/transaction/0.0.1-3-000000004']);
  });

  it('positionView marks out-of-range V2 positions', () => {
    const p = positionView({ hbar: 0, usdc: 0, v2: { Sa: 0.05, Sb: 0.06, L: 1000 } }, 0.04, 1);
    expect(p?.inRange).toBe(false);
    expect(p?.positionUsdc).toBe(0);
    expect(p?.positionHbar).toBeCloseTo(1000 * (1 / Math.sqrt(0.05) - 1 / Math.sqrt(0.06)), 9);
    expect(p?.range?.distToLowerPct).toBeCloseTo(-0.25, 9);
  });

  it('realizedMap reads arrays, nested maps and known-id top-level maps', () => {
    const known = new Set(['HOLD', 'V2_W5_F100']);
    expect([...realizedMap([{ candidateId: 'HOLD', realizedUsd: -1 }], known)]).toEqual([['HOLD', -1]]);
    expect([...realizedMap({ perCandidate: { X: { realized: 2 } } }, known)]).toEqual([['X', 2]]);
    expect([...realizedMap({ HOLD: 1, horizonSteps: 288 }, known)]).toEqual([['HOLD', 1]]);
  });

  it('calibration of no rows is all nulls', () => {
    const c = calibration([]);
    expect(c.exit.brier).toBeNull();
    expect(c.vsHold.meanUsd).toBeNull();
    expect(c.percentileHistogram).toEqual(Array(10).fill(0));
  });
});
