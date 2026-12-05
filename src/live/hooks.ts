/**
 * Live LoopHooks (PRD §3 "Flow", mirror mode D2; §6 guardrails; §7 receipts and grades).
 *
 *   preDecision  real gate inputs → preDecisionChecks: Chainlink HBAR/USD (+ updatedAt; the SAME read the
 *                snapshot used when the LiveDataSource diagnostics match the cycle), mirror lag (mainnet and
 *                testnet, the larger), the emergency pause (fetch_state 'paused'), the last action (latest
 *                book switch or rail transaction of this run) and the hot HBAR balance. Open (unreconciled)
 *                actions block new actions too. The raw inputs are stored with the result (`pre.inputs`) so
 *                `verify` can recompute the gate exactly (`livePreDecision`).
 *   check        cheap intra-cycle check: pool-9 price + oracle staleness / divergence anomalies.
 *   execute      railSnapshot → shapeFromBook(target, S, candidateId) → planMirror (slippage =
 *                policy.maxSlippageBps, gas reserve ≥ policy.minHotHbarReserve) → policy notional at
 *                REAL-WORLD prices (see `railNotionalUsd`) → checkPlan(turnoverToday(db)) →
 *                  fail          → 'rejected' (reasons; a top-up is never proposed for a rejected action)
 *                  empty plan    → 'executed' (the rail already matches) | 'failed' (RAIL_NO_CAPITAL)
 *                  needs top-up  → proposeTopUp (treasury → hot, expiry = policy.scheduleExpirySec; an unexpired
 *                                  pending top-up is reused) → 'needs-cosign' (the book does not switch)
 *                  ok            → executeMirror → 'executed' | 'failed' (partial = failed for the book); every rail
 *                                  transaction goes through the liquidityos-saucerswap Agent Kit plugin by default
 *                                  (`executeVia`, src/adapters/agentkit)
 *                dry-run: everything up to the gate, then 'rejected' with DRY_RUN (nothing submitted).
 *   publishReceipt / publishGrade  HCS (single chunk, ≤ 1000 bytes); dry-run: built, not published.
 *
 * Policy notional (book USD). planMirror values rail movements at the testnet V2 pool price St, which
 * is far from the real HBAR price (testnet HBAR trades ~40× above mainnet), so its `notionalRailUsdc` would
 * overstate HBAR legs ~40×. The caps are in real USD, so the notional is RECOMPUTED from the plan's token
 * movements: every HBAR leg at the Chainlink HBAR/USD price of this cycle, every USDC leg at $1
 * (`railNotionalUsd`). This equals planMirror's own sum (exits + swap input + deployment) with St replaced by
 * the oracle price; the implied scale (notionalUsd / notionalRailUsdc) is recorded in rail_json.
 *
 * All I/O is behind `LiveIO` (network implementation in ./io.ts; fakes in tests).
 */
import { randomUUID } from 'node:crypto';
import type { EarnExecuteRequest, ExecuteRequest, ExecuteResult, LoopHooks, PreDecisionArgs } from '../core/loop.ts';
import type { MirrorExecution, RailPlan, RailShape, RailSnapshot } from '../exec/mirror.ts';
import { checkPlan, planMirror, shapeFromBook } from '../exec/mirror.ts';
import type { DecisionGrade } from '../grading/grade.ts';
import { buildReceipt, roundReceiptNumber, type ReceiptFields } from '../ledger/receipts.ts';
import { canonicalJson } from '../lib/hash.ts';
import type { PolicyConfig } from '../policy/config.ts';
import { formatPolicy, preDecisionChecks, turnoverToday, utcDayStart, type PreDecisionInput, type PreDecisionResult } from '../policy/gate.ts';
import { getState, type DB } from '../store/db.ts';
import { listScheduleRows } from '../treasury/schedule.ts';
import { lastRailActionTs, openActionCount, PLAN_ACTION_KIND } from './reconcile.ts';

// ---------------------------------------------------------------------------------------------
// I/O and configuration
// ---------------------------------------------------------------------------------------------

export interface OracleRead {
  priceUsd: number;
  /** Round update time, unix seconds. */
  updatedAt: number;
}

export interface TopUpRequest {
  amountHbar: number;
  expirySec: number;
  memo: string;
  reason: string;
}

export interface TopUpProposal {
  scheduleId: string;
  /** The ScheduleCreate transaction id. */
  txId: string;
  scheduledTxId: string;
  expiresAtSec: number;
  /** IDENTICAL_SCHEDULE_ALREADY_CREATED: an existing schedule was returned (txId did not succeed). */
  identical: boolean;
  hashscan: string;
  rowId?: string;
  /** OWNER_SIGNING=auto: the worker co-signed with the owner key; status = inner transfer status ('SUCCESS'). */
  autoCosigned?: { status: string; signTxId?: string; executedAtMs: number | null; error?: string };
}

export interface PublishOutcome {
  status: string;
  sequence?: number;
  txId?: string;
  error?: string;
}

export interface LiveIO {
  /** Wall clock, unix seconds. */
  nowSec(): number;
  /** Chainlink HBAR/USD, read now. */
  oracle(): Promise<OracleRead>;
  /** now − latest mirror block end, seconds (the larger of mainnet and testnet). */
  mirrorLagSec(): Promise<number>;
  /** Hot account HBAR balance. */
  hotHbar(): Promise<number>;
  railSnapshot(): Promise<RailSnapshot>;
  /** `opts.via`: submission path (see LiveHookConfig.executeVia); `opts.policy`: the policy the plugin route enforces. */
  executeMirror(plan: RailPlan, decisionId: string, opts?: ExecuteMirrorOptions): Promise<MirrorExecution>;
  proposeTopUp(req: TopUpRequest): Promise<TopUpProposal>;
  /** OWNER_SIGNING=auto only: co-sign an existing pending schedule with the owner key (absent in manual mode). */
  cosignSchedule?(row: { scheduleId: string; scheduledTxId: string; rowId: string }): Promise<NonNullable<TopUpProposal['autoCosigned']>>;
  publishReceipt(json: string, decisionId: string): Promise<PublishOutcome>;
  publishGrade(json: string, decisionId: string, cycle: number): Promise<PublishOutcome>;
}

export type ExecuteVia = 'agentkit' | 'direct';

export interface ExecuteMirrorOptions {
  via?: ExecuteVia;
  policy?: PolicyConfig;
}

export interface LiveHookConfig {
  db: DB;
  runId: string;
  policy: PolicyConfig;
  /** Everything except submitting transactions / HCS messages. */
  dryRun: boolean;
  /**
   * How rail transactions are submitted. Default 'agentkit': each one is a call of a `liquidityos-saucerswap`
   * Hedera Agent Kit tool (src/adapters/agentkit) with the LiquidityOS policy + recorder hooks, handed by the kit's
   * CUSTOM_EXECUTE_TX strategy to the same Executor.run (persisted intent, pre-generated tx id, signed bytes).
   * 'direct': Executor.run straight from the rail (identical transactions, no Agent Kit hooks).
   */
  executeVia?: ExecuteVia;
  /** Gas reserve kept on the rail; the effective reserve is max(this, policy.minHotHbarReserve). */
  gasReserveHbar?: number;
  /** LiveDataSource.lastDiagnostics: lets the gate use the oracle read of the snapshot itself. */
  diagnostics?: () => { ts: number; oracleUpdatedAt?: number } | undefined;
  /** Pool-9 price for the cheap check (LiveDataSource.priceAt). Without it there is no check hook. */
  priceAt?: (t: number) => Promise<number>;
  log?: (msg: string) => void;
}

// ---------------------------------------------------------------------------------------------
// Pure parts (shared with verify)
// ---------------------------------------------------------------------------------------------

/** Raw gate inputs as stored in policy_json.pre.inputs (NaN is stored as null by JSON). */
export interface LivePreInputs extends PreDecisionInput {
  /** Actions without a final outcome (blocks new actions). */
  openActions: number;
}

export type LivePreResult = PreDecisionResult & {
  inputs: LivePreInputs;
  /** Where each input came from (informational). */
  inputSources: { oracle: 'snapshot' | 'fresh' | 'unavailable'; lastActionTs: { loop: number | null; rail: number | null } };
};

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * The live gate as a pure function of its stored inputs: preDecisionChecks + "no unreconciled actions".
 * `verify` calls this with the JSON-stored inputs (null for NaN), which yields the same reasons.
 */
export function livePreDecision(inputs: LivePreInputs, policy: PolicyConfig): PreDecisionResult {
  const pre = preDecisionChecks(
    {
      now: inputs.now,
      snapshotTs: inputs.snapshotTs,
      mirrorLagSec: inputs.mirrorLagSec,
      oracle: inputs.oracle ?? undefined,
      poolS: inputs.poolS,
      paused: inputs.paused === true,
      lastActionTs: inputs.lastActionTs ?? null,
      hotHbar: inputs.hotHbar,
    },
    policy,
  );
  const open = Number(inputs.openActions ?? 0);
  if (!(open === 0)) {
    pre.pass = false;
    pre.reasons.push(`UNRECONCILED_ACTIONS: ${fin(open) ? open : '?'} action(s) without a final outcome; reconcile before any new action`);
  }
  return pre;
}

/**
 * Real-world USD notional of a rail plan: each step's token movements with HBAR at `hbarUsd` (Chainlink)
 * and USDC at $1 — exits (withdrawn tokens), the swap input and the deployment (mint / add amounts).
 */
export function railNotionalUsd(plan: Pick<RailPlan, 'steps'>, hbarUsd: number): number {
  if (!(hbarUsd > 0) || !Number.isFinite(hbarUsd)) throw new Error(`railNotionalUsd: invalid HBAR/USD price ${hbarUsd}`);
  let usd = 0;
  for (const st of plan.steps) {
    switch (st.kind) {
      case 'v2-exit':
      case 'v1-remove':
        usd += st.expectedHbar * hbarUsd + st.expectedUsdc;
        break;
      case 'swap':
        usd += st.direction === 'hbar->usdc' ? st.amountIn * hbarUsd : st.amountIn;
        break;
      case 'v2-mint':
        usd += st.amount1 * hbarUsd + st.amount0;
        break;
      case 'v1-add':
        usd += st.hbar * hbarUsd + st.usdc;
        break;
      case 'v2-burn':
        break;
    }
  }
  return usd;
}

/** JSON-safe deep copy (bigint → decimal string). */
export function jsonSafe<T>(x: T): unknown {
  return JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

export function snapshotView(s: RailSnapshot): Record<string, unknown> {
  return jsonSafe({
    St: s.St,
    tick: s.tick,
    spacing: s.spacing,
    hotHbar: s.hotHbar,
    hotUsdc: s.hotUsdc,
    v2: s.v2,
    v1Lp: s.v1Lp,
    v1Usdc: s.v1Usdc,
    v1Hbar: s.v1Hbar,
    ...(s.S1 !== undefined ? { S1: s.S1 } : {}),
    navUsdc: s.navUsdc,
    fetchedAt: s.fetchedAt,
  }) as Record<string, unknown>;
}

export function planView(plan: RailPlan): Record<string, unknown> {
  const scale = plan.notionalRailUsdc > 0 ? plan.notionalUsd / plan.notionalRailUsdc : null;
  return jsonSafe({
    summary: plan.summary,
    shape: plan.shape,
    steps: plan.steps,
    notionalUsd: plan.notionalUsd,
    notionalRailUsdc: plan.notionalRailUsdc,
    notionalScale: scale,
    needsHbar: plan.needsHbar,
    hbarInflow: plan.hbarInflow,
    estFeesHbar: plan.estFeesHbar,
    contractIds: plan.contractIds,
    tokenIds: plan.tokenIds,
    minOutsPositive: plan.minOutsPositive,
    slippageBps: plan.slippageBps,
    gasReserveHbar: plan.gasReserveHbar,
    ...(plan.kept ? { kept: plan.kept } : {}),
    target: plan.target,
  }) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// Grade message
// ---------------------------------------------------------------------------------------------

export const GRADE_MAX_BYTES = 1000;
const ID_CAP = 64;

export interface GradeMessage {
  v: 1;
  type: 'grade';
  /** HCS sequence number of the graded decision's receipt (null when it was never published). */
  ref: number | null;
  /** Cycle number (= the receipt's `cycle`). */
  cycle: number;
  chosen: string;
  regretUsd: number | null;
  chosenRelUsd: number | null;
  holdRelUsd: number | null;
  bestHindsightId: string;
  forecastPercentile: number | null;
  /** Only for decisions that held a V2 range (null otherwise). */
  exitedRange: boolean | null;
  forecastPExit: number | null;
}

/** Compact canonical grade JSON for HCS (numbers rounded like receipts; ≤ 1000 bytes). */
export function buildGradeMessage(grade: DecisionGrade, c: { seq: number; receiptSeq?: number | null }): { message: GradeMessage; json: string; bytes: number } {
  const message: GradeMessage = {
    v: 1,
    type: 'grade',
    ref: c.receiptSeq ?? null,
    cycle: c.seq,
    chosen: String(grade.chosenId).slice(0, ID_CAP),
    regretUsd: roundReceiptNumber(grade.regret),
    chosenRelUsd: roundReceiptNumber(grade.chosenRel),
    holdRelUsd: roundReceiptNumber(grade.holdRel),
    bestHindsightId: String(grade.bestHindsightId).slice(0, ID_CAP),
    forecastPercentile: roundReceiptNumber(grade.forecastPercentile),
    exitedRange: grade.hasRange ? grade.exitedRange : null,
    forecastPExit: grade.hasRange ? roundReceiptNumber(grade.forecastPExit) : null,
  };
  const json = canonicalJson(message);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > GRADE_MAX_BYTES) throw new Error(`grade message is ${bytes} bytes (> ${GRADE_MAX_BYTES})`);
  return { message, json, bytes };
}

// ---------------------------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------------------------

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const r2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : String(x));

/** Insert the per-plan bookkeeping row (its params carry notionalUsd: turnoverToday sums it). */
export function insertPlanRow(db: DB, decisionId: string, params: Record<string, unknown>, nowMs: number): string {
  const id = randomUUID();
  const now = Math.round(nowMs);
  db.prepare(`INSERT INTO actions (id, created_at, updated_at, decision_id, kind, venue, params_json, status) VALUES (?, ?, ?, ?, ?, 'rail', ?, 'proposed')`).run(
    id,
    now,
    now,
    decisionId,
    PLAN_ACTION_KIND,
    JSON.stringify(jsonSafe(params)),
  );
  return id;
}

export function updatePlanRow(db: DB, id: string, status: string, result: unknown, error?: string): void {
  try {
    db.prepare('UPDATE actions SET status = ?, updated_at = ?, result_json = ?, error = ? WHERE id = ?').run(status, Date.now(), JSON.stringify(jsonSafe(result)), error ?? null, id);
  } catch {
    /* never lose the outcome because of a bookkeeping write */
  }
}

export interface LiveHooks extends LoopHooks {
  preDecision(a: PreDecisionArgs): Promise<PreDecisionResult>;
  execute(x: ExecuteRequest | EarnExecuteRequest): Promise<ExecuteResult>;
  publishReceipt(fields: ReceiptFields, cycleId: string): Promise<{ sequence?: number; txId?: string } | null>;
  publishGrade(grade: DecisionGrade, cycle: { id: string; seq: number; ts: number; receiptSeq?: number }): Promise<void>;
}

export function createLiveHooks(cfg: LiveHookConfig, io: LiveIO): LiveHooks {
  const { db, policy } = cfg;
  const log = (m: string): void => cfg.log?.(m);
  /** Oracle read of the latest pre-decision (per cycle time t), reused to value the rail plan. */
  let cycleOracle: { t: number; oracle: OracleRead } | null = null;

  const hooks: LiveHooks = {
    log,

    async preDecision({ t, market, lastActionTs }: PreDecisionArgs): Promise<LivePreResult> {
      const diag = cfg.diagnostics?.();
      let oracle: OracleRead | undefined;
      let oracleSource: LivePreResult['inputSources']['oracle'] = 'unavailable';
      if (market.oracleS !== undefined && diag && diag.ts === market.ts && fin(diag.oracleUpdatedAt)) {
        oracle = { priceUsd: market.oracleS, updatedAt: diag.oracleUpdatedAt };
        oracleSource = 'snapshot';
      } else {
        try {
          oracle = await io.oracle();
          oracleSource = 'fresh';
        } catch (e) {
          log(`pre-decision: oracle unavailable (${errMsg(e)})`);
        }
      }
      const [lag, hot] = await Promise.all([
        io.mirrorLagSec().catch((e: unknown) => {
          log(`pre-decision: mirror lag unknown (${errMsg(e)})`);
          return Number.NaN;
        }),
        io.hotHbar().catch((e: unknown) => {
          log(`pre-decision: hot balance unknown (${errMsg(e)})`);
          return Number.NaN;
        }),
      ]);
      const railTs = lastRailActionTs(db, cfg.runId);
      const loopTs = lastActionTs ?? null;
      const last = loopTs === null ? railTs : railTs === null ? loopTs : Math.max(loopTs, railTs);
      const inputs: LivePreInputs = {
        now: io.nowSec(),
        snapshotTs: market.ts,
        mirrorLagSec: lag,
        oracle,
        poolS: market.S,
        paused: getState(db, 'paused') === '1',
        lastActionTs: last,
        hotHbar: hot,
        openActions: openActionCount(db),
      };
      const pre = livePreDecision(inputs, policy);
      if (oracle) cycleOracle = { t, oracle };
      return { ...pre, inputs, inputSources: { oracle: oracleSource, lastActionTs: { loop: loopTs, rail: railTs } } };
    },

    async execute(xIn: ExecuteRequest | EarnExecuteRequest): Promise<ExecuteResult> {
      if ((xIn as { mode?: unknown }).mode === 'earning') {
        // An earning decision needs the portfolio rail (createEarnLiveHooks); never shape a pot as a base book.
        return { status: 'failed', txIds: [], reasons: ['EARNING_PAYLOAD: the base live hooks cannot execute an earning decision (use createEarnLiveHooks)'], rail: { mode: 'earning' } };
      }
      const x = xIn as ExecuteRequest;
      const decisionId = x.cycleId;
      const rail: Record<string, unknown> = { dryRun: cfg.dryRun, candidateId: x.chosen.candidateId };
      try {
        if (getState(db, 'paused') === '1') {
          return { status: 'rejected', txIds: [], policy: 'REJECT:PAUSED', reasons: ['PAUSED: emergency pause became active before execution'], rail };
        }
        // 1. Rail state and the shape of the book decision.
        const snap = await io.railSnapshot();
        rail.before = snapshotView(snap);
        const shape: RailShape = shapeFromBook(x.target, x.S, x.chosen.candidateId);
        const gasReserveHbar = Math.max(policy.minHotHbarReserve, cfg.gasReserveHbar ?? 0);
        const raw = planMirror(snap, shape, { slippageBps: policy.maxSlippageBps, gasReserveHbar });

        // 2. Policy notional at real-world prices (HBAR at Chainlink, USDC = $1).
        const oracle = cycleOracle && cycleOracle.t === x.t ? cycleOracle.oracle : await io.oracle();
        const notionalUsd = railNotionalUsd(raw, oracle.priceUsd);
        const plan: RailPlan = { ...raw, notionalUsd };
        rail.valuation = {
          method: 'real-world: HBAR legs at Chainlink HBAR/USD, USDC legs at $1',
          hbarUsd: oracle.priceUsd,
          oracleUpdatedAt: oracle.updatedAt,
          railSt: snap.St,
          notionalUsd,
          notionalRailUsdc: raw.notionalRailUsdc,
        };
        rail.plan = planView(plan);

        // 3. Executor-side gate.
        const nowSec = io.nowSec();
        const turnover = turnoverToday(db, utcDayStart(nowSec));
        const gate = checkPlan(plan, policy, turnover, snap.hotHbar);
        rail.gate = { ...gate, turnoverTodayUsd: turnover };
        log(`execute ${decisionId}: ${plan.summary}`);
        log(`execute ${decisionId}: notional $${r2(notionalUsd)} (real-world; rail-price $${r2(raw.notionalRailUsdc)}), turnover today $${r2(turnover)}, gate ${gate.pass ? 'PASS' : `REJECT ${gate.reasons.join('; ')}`}${gate.requiresTopUp ? `, top-up ${gate.topUpHbar} HBAR needed` : ''}`);

        if (cfg.dryRun) {
          const reasons = ['DRY_RUN: dry run, nothing submitted', ...gate.reasons];
          if (gate.requiresTopUp) reasons.push(`TOPUP_NEEDED: ${gate.topUpHbar} HBAR (a scheduled treasury → hot transfer would be proposed)`);
          return { status: 'rejected', txIds: [], policy: formatPolicy({ pass: false, reasons }), reasons, rail };
        }
        if (!gate.pass) {
          return { status: 'rejected', txIds: [], policy: formatPolicy(gate), reasons: [...gate.reasons], rail };
        }

        // 4. Nothing to do on the rail (checked before the top-up: a top-up cannot help an empty plan).
        if (plan.steps.length === 0) {
          const needsPosition = shape.kind === 'V2_RANGE' || shape.kind === 'V2_RANGE_ORDER' || shape.kind === 'V1_FULL';
          if (needsPosition && !plan.kept) {
            return { status: 'failed', txIds: [], reasons: [`RAIL_NO_CAPITAL: working capital $${r2(plan.target.workingUsd)} (rail terms) is below dust after the gas reserve; the rail cannot mirror ${shape.kind}`], rail };
          }
          rail.note = 'the rail already matches the decision shape: no transaction needed';
          return { status: 'executed', txIds: [], rail };
        }

        // 5. Not enough HBAR on the hot account: scheduled treasury → hot top-up, owner co-sign.
        if (gate.requiresTopUp) {
          const nowMs = nowSec * 1000;
          const open = listScheduleRows(db, ['pending', 'submitting', 'unknown']).find((r) => r.expires_at !== null && r.expires_at > nowMs + 60_000);
          if (open) {
            const id = open.schedule_id ?? open.id;
            rail.topUp = { reused: true, scheduleId: open.schedule_id, amountHbar: open.amount_hbar, expiresAt: open.expires_at, status: open.status, needHbar: gate.topUpHbar };
            log(`execute ${decisionId}: a top-up is already waiting for the owner's co-sign → npm run cosign -- ${id}`);
            return { status: 'needs-cosign', txIds: [], reasons: [`NEEDS_COSIGN: pending top-up ${id} (${open.amount_hbar ?? '?'} HBAR); co-sign with npm run cosign -- ${id}`], rail };
          }
          const memo = `lqos:topup:${decisionId}`.slice(0, 100);
          const reason = `cycle ${decisionId}: ${shape.kind} ${x.chosen.candidateId} needs ${r2(plan.needsHbar)} HBAR + reserve ${gasReserveHbar}; hot ${r2(snap.hotHbar)} HBAR`;
          const p = await io.proposeTopUp({ amountHbar: gate.topUpHbar, expirySec: policy.scheduleExpirySec, memo, reason });
          rail.topUp = { ...p, amountHbar: gate.topUpHbar, cosign: `npm run cosign -- ${p.scheduleId}` };
          log(`execute ${decisionId}: proposed top-up ${gate.topUpHbar} HBAR (schedule ${p.scheduleId}, expires ${new Date(p.expiresAtSec * 1000).toISOString()}) ${p.hashscan}`);
          log(`>>> owner co-sign required: npm run cosign -- ${p.scheduleId}`);
          return {
            status: 'needs-cosign',
            txIds: p.identical ? [] : [p.txId],
            reasons: [`NEEDS_COSIGN: top-up ${gate.topUpHbar} HBAR proposed as schedule ${p.scheduleId}; co-sign with npm run cosign -- ${p.scheduleId}`],
            rail,
          };
        }

        // 6. Execute (intent row first: its notional feeds today's turnover).
        const planRow = insertPlanRow(db, decisionId, {
          notionalUsd,
          notionalRailUsdc: raw.notionalRailUsdc,
          hbarUsd: oracle.priceUsd,
          shape,
          candidateId: x.chosen.candidateId,
          summary: plan.summary,
          runId: cfg.runId,
        }, nowSec * 1000);
        const via: ExecuteVia = cfg.executeVia ?? 'agentkit';
        const ex = await io.executeMirror(plan, decisionId, { via, policy });
        rail.execution = { status: ex.status, via: ex.via ?? via, outcomes: ex.outcomes, ...(ex.after ? { after: snapshotView(ex.after) } : { after: null }) };
        const firstErr = ex.outcomes.find((o) => o.status !== 'SUCCESS');
        updatePlanRow(db, planRow, ex.status === 'executed' ? 'confirmed' : ex.status, { status: ex.status, txIds: ex.txIds }, firstErr?.error ?? (firstErr ? firstErr.status : undefined));
        if (ex.status === 'executed') return { status: 'executed', txIds: [...ex.txIds], rail };
        return {
          status: 'failed',
          txIds: [...ex.txIds],
          reasons: [`RAIL_${ex.status.toUpperCase()}: ${firstErr ? `${firstErr.step} ${firstErr.status}${firstErr.error ? ` (${firstErr.error.slice(0, 160)})` : ''}` : 'execution did not complete'}`],
          rail,
        };
      } catch (e) {
        const msg = errMsg(e);
        log(`execute ${decisionId}: error ${msg}`);
        rail.error = msg.slice(0, 300);
        return { status: 'failed', txIds: [], reasons: [`EXECUTOR_ERROR: ${msg.slice(0, 200)}`], rail };
      }
    },

    async publishReceipt(fields: ReceiptFields, cycleId: string) {
      const built = buildReceipt(fields);
      if (cfg.dryRun) {
        log(`DRY RUN: receipt for ${cycleId} built (${built.bytes} bytes, decisionHash ${built.receipt.decisionHash.slice(0, 16)}…), NOT published`);
        return null;
      }
      const r = await io.publishReceipt(built.json, cycleId);
      log(`receipt ${cycleId}: ${r.status}${r.sequence !== undefined ? ` seq ${r.sequence}` : ''}${r.txId ? ` tx ${r.txId}` : ''}${r.error ? ` (${r.error})` : ''}`);
      if (r.sequence === undefined && !r.txId) return null;
      return { ...(r.sequence !== undefined ? { sequence: r.sequence } : {}), ...(r.txId ? { txId: r.txId } : {}) };
    },

    async publishGrade(grade: DecisionGrade, c: { id: string; seq: number; ts: number; receiptSeq?: number }) {
      const g = buildGradeMessage(grade, { seq: c.seq, receiptSeq: c.receiptSeq ?? null });
      if (cfg.dryRun) {
        log(`DRY RUN: grade for ${c.id} built (${g.bytes} bytes), NOT published`);
        return;
      }
      const r = await io.publishGrade(g.json, `${c.id}:grade`, c.seq);
      log(`grade ${c.id} (ref receipt ${c.receiptSeq ?? '-'}): ${r.status}${r.sequence !== undefined ? ` seq ${r.sequence}` : ''}${r.error ? ` (${r.error})` : ''}`);
    },
  };

  if (cfg.priceAt) {
    const priceAt = cfg.priceAt;
    hooks.check = async (t: number) => {
      const S = await priceAt(t);
      const anomalies: string[] = [];
      try {
        const o = await io.oracle();
        const age = io.nowSec() - o.updatedAt;
        if (!(age <= policy.maxOracleAgeSec)) anomalies.push('ORACLE_STALE');
        const div = (Math.abs(S - o.priceUsd) / o.priceUsd) * 10_000;
        if (!(div <= policy.maxOracleDivergenceBps)) anomalies.push('ORACLE_DIVERGENCE');
      } catch {
        anomalies.push('ORACLE_UNAVAILABLE');
      }
      return { S, anomalies };
    };
  }
  return hooks;
}
