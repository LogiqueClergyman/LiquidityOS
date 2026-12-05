/**
 * EARNING-MODE live hooks (research/12 §9, mirror mode D2 extended to the pot). Same hooks as the base worker
 * (src/live/hooks.ts: preDecision, check, publishReceipt, publishGrade — reused as they are) with an earning
 * `execute`:
 *
 *   portfolioRailSnapshot → shapeFromPortfolio(target, S, R) → planPortfolioMirror (slippage = policy.maxSlippageBps,
 *   gas reserve ≥ policy.minHotHbarReserve, staking node from the config, default 0) → checkPortfolioPlan at
 *   REAL-WORLD prices (HBAR at the cycle's Chainlink read, SAUCE at the mainnet R·S of the decision, USDC $1) with
 *   turnoverToday →
 *     fail          → 'rejected' (reasons; a top-up is never proposed for a rejected action)
 *     empty plan    → 'executed' (the rail already matches) | 'failed' (RAIL_NO_CAPITAL)
 *     needs top-up  → proposeTopUp (or reuse an unexpired pending one) → 'needs-cosign' (the pot does not switch)
 *     ok            → executePortfolioMirror via the Agent Kit plugin ('agentkit' by default) → 'executed' | 'failed'
 *   dry-run: everything up to the gate, then 'rejected' with DRY_RUN (nothing submitted, nothing recorded).
 *
 * A base `ExecuteRequest` is delegated to the base execute hook unchanged. rail_json.rail carries kind 'portfolio',
 * the rail before, the shape, the plan, the real-world valuation, the gate and the execution outcomes.
 */
import { isEarnExecuteRequest, type EarnExecuteRequest, type ExecuteRequest, type ExecuteResult, type PreDecisionArgs } from '../core/loop.ts';
import {
  checkPortfolioPlan,
  describeStep,
  planPortfolioMirror,
  shapeFromPortfolio,
  type PortfolioExecution,
  type PortfolioPlan,
  type PortfolioRailSnapshot,
} from '../exec/mirror-portfolio.ts';
import { formatPolicy, turnoverToday, utcDayStart, type PreDecisionResult } from '../policy/gate.ts';
import { getState } from '../store/db.ts';
import { listScheduleRows } from '../treasury/schedule.ts';
import {
  createLiveHooks,
  insertPlanRow,
  jsonSafe,
  updatePlanRow,
  type ExecuteMirrorOptions,
  type ExecuteVia,
  type LiveHookConfig,
  type LiveHooks,
  type LiveIO,
  type LivePreResult,
  type OracleRead,
} from './hooks.ts';

export interface EarnLiveIO extends LiveIO {
  /** Read-only snapshot of the hot account across the four testnet twins (+ farms and staking). */
  portfolioRailSnapshot(): Promise<PortfolioRailSnapshot>;
  /** Submit a portfolio plan (never called in dry-run). */
  executePortfolioMirror(plan: PortfolioPlan, decisionId: string, opts?: ExecuteMirrorOptions): Promise<PortfolioExecution>;
}

export interface EarnLiveHookConfig extends LiveHookConfig {
  /** Testnet node the hot account stakes to when the pot stakes idle HBAR and the account is not staked (default 0). */
  stakeNodeId?: number;
  /** SAUCE↔HBAR swap venue on the rail (default 'v2': the pool-2 twin). */
  sauceSwapVenue?: 'v2' | 'v1';
}

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const r2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : String(x));

export function portfolioSnapshotView(s: PortfolioRailSnapshot): Record<string, unknown> {
  return jsonSafe({
    St: s.St,
    Rt: s.Rt,
    hot: s.hot,
    v2: s.v2,
    v1: s.v1,
    v2Pools: s.v2Pools,
    v1Pairs: s.v1Pairs,
    associated: s.associated,
    staking: s.staking,
    unknownV2: s.unknownV2,
    navUsdc: s.navUsdc,
    fetchedAt: s.fetchedAt,
  }) as Record<string, unknown>;
}

export function portfolioPlanView(plan: PortfolioPlan): Record<string, unknown> {
  const scale = plan.notionalRailUsdc > 0 ? plan.notionalUsd / plan.notionalRailUsdc : null;
  return jsonSafe({
    summary: plan.summary,
    steps: plan.steps,
    stepLines: plan.steps.map(describeStep),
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
    kept: plan.kept,
    target: plan.target,
  }) as Record<string, unknown>;
}

/**
 * Live hooks for an EARNING run: the base hooks with the portfolio execute. `io` must implement the portfolio rail
 * (networkEarnLiveIO in ./io.ts; fakes in tests).
 */
export function createEarnLiveHooks(cfg: EarnLiveHookConfig, io: EarnLiveIO): LiveHooks {
  const base = createLiveHooks(cfg, io);
  const { db, policy } = cfg;
  const log = (m: string): void => cfg.log?.(m);
  /** Oracle read of the latest pre-decision (per cycle time t), reused to value the plan. */
  let cycleOracle: { t: number; oracle: OracleRead } | null = null;

  async function executeEarning(x: EarnExecuteRequest): Promise<ExecuteResult> {
    const decisionId = x.cycleId;
    const rail: Record<string, unknown> = { kind: 'portfolio', dryRun: cfg.dryRun, candidateId: x.chosen.candidateId };
    try {
      if (getState(db, 'paused') === '1') {
        return { status: 'rejected', txIds: [], policy: 'REJECT:PAUSED', reasons: ['PAUSED: emergency pause became active before execution'], rail };
      }
      // 1. Rail state and the shape of the pot decision.
      const snap = await io.portfolioRailSnapshot();
      rail.before = portfolioSnapshotView(snap);
      const shape = shapeFromPortfolio(x.target, x.S, x.R, x.chosen.candidateId);
      rail.shape = jsonSafe(shape);
      const gasReserveHbar = Math.max(policy.minHotHbarReserve, cfg.gasReserveHbar ?? 0);
      const raw = planPortfolioMirror(snap, shape, {
        slippageBps: policy.maxSlippageBps,
        gasReserveHbar,
        stakeNodeId: cfg.stakeNodeId ?? 0,
        ...(cfg.sauceSwapVenue ? { sauceSwapVenue: cfg.sauceSwapVenue } : {}),
      });

      // 2. Executor-side gate at real-world prices (HBAR at Chainlink, SAUCE at mainnet R·S, USDC $1).
      const oracle = cycleOracle && cycleOracle.t === x.t ? cycleOracle.oracle : await io.oracle();
      const prices = { hbarUsd: oracle.priceUsd, sauceUsd: x.R * x.S };
      const nowSec = io.nowSec();
      const turnover = turnoverToday(db, utcDayStart(nowSec));
      const gate = checkPortfolioPlan(raw, policy, turnover, snap.hot.HBAR, prices);
      const plan: PortfolioPlan = { ...raw, notionalUsd: gate.notionalUsd };
      rail.valuation = {
        method: 'real-world: HBAR legs at Chainlink HBAR/USD, SAUCE legs at mainnet R·S, USDC legs at $1',
        hbarUsd: prices.hbarUsd,
        sauceUsd: prices.sauceUsd,
        oracleUpdatedAt: oracle.updatedAt,
        mainnetS: x.S,
        mainnetR: x.R,
        railSt: snap.St,
        railRt: snap.Rt,
        notionalUsd: gate.notionalUsd,
        notionalRailUsdc: raw.notionalRailUsdc,
      };
      rail.plan = portfolioPlanView(plan);
      rail.gate = { pass: gate.pass, reasons: gate.reasons, requiresTopUp: gate.requiresTopUp, topUpHbar: gate.topUpHbar, turnoverTodayUsd: turnover };
      log(`execute ${decisionId} (earning): ${plan.summary}`);
      log(
        `execute ${decisionId} (earning): notional $${r2(gate.notionalUsd)} (real-world; rail-price $${r2(raw.notionalRailUsdc)}), turnover today $${r2(turnover)}, gate ${gate.pass ? 'PASS' : `REJECT ${gate.reasons.join('; ')}`}${gate.requiresTopUp ? `, top-up ${gate.topUpHbar} HBAR needed` : ''}`,
      );

      if (cfg.dryRun) {
        const reasons = ['DRY_RUN: dry run, nothing submitted', ...gate.reasons];
        if (gate.requiresTopUp) reasons.push(`TOPUP_NEEDED: ${gate.topUpHbar} HBAR (a scheduled treasury → hot transfer would be proposed)`);
        return { status: 'rejected', txIds: [], policy: formatPolicy({ pass: false, reasons }), reasons, rail };
      }
      if (!gate.pass) return { status: 'rejected', txIds: [], policy: formatPolicy(gate), reasons: [...gate.reasons], rail };

      // 3. Nothing to do on the rail.
      if (plan.steps.length === 0) {
        const needsPosition = Object.values(shape.pools).some((p) => (p?.valueShare ?? 0) > 0);
        if (needsPosition && plan.kept.length === 0) {
          return { status: 'failed', txIds: [], reasons: [`RAIL_NO_CAPITAL: working capital $${r2(plan.target.workingUsd)} (rail terms) is below dust after the gas reserve; the rail cannot mirror ${x.chosen.candidateId}`], rail };
        }
        rail.note = 'the rail already matches the decision shape: no transaction needed';
        return { status: 'executed', txIds: [], rail };
      }

      // 4. Not enough HBAR on the hot account: scheduled treasury → hot top-up, owner co-sign.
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
        const reason = `cycle ${decisionId}: earning ${x.chosen.candidateId} needs ${r2(plan.needsHbar)} HBAR + reserve ${gasReserveHbar}; hot ${r2(snap.hot.HBAR)} HBAR`;
        const p = await io.proposeTopUp({ amountHbar: gate.topUpHbar, expirySec: policy.scheduleExpirySec, memo, reason });
        rail.topUp = { ...p, amountHbar: gate.topUpHbar, cosign: `npm run cosign -- ${p.scheduleId}` };
        log(`execute ${decisionId}: proposed top-up ${gate.topUpHbar} HBAR (schedule ${p.scheduleId}) ${p.hashscan}`);
        log(`>>> owner co-sign required: npm run cosign -- ${p.scheduleId}`);
        return {
          status: 'needs-cosign',
          txIds: p.identical ? [] : [p.txId],
          reasons: [`NEEDS_COSIGN: top-up ${gate.topUpHbar} HBAR proposed as schedule ${p.scheduleId}; co-sign with npm run cosign -- ${p.scheduleId}`],
          rail,
        };
      }

      // 5. Execute (intent row first: its notional feeds today's turnover).
      const planRow = insertPlanRow(
        db,
        decisionId,
        {
          kind: 'portfolio',
          notionalUsd: gate.notionalUsd,
          notionalRailUsdc: raw.notionalRailUsdc,
          hbarUsd: prices.hbarUsd,
          sauceUsd: prices.sauceUsd,
          shape,
          candidateId: x.chosen.candidateId,
          summary: plan.summary,
          runId: cfg.runId,
        },
        nowSec * 1000,
      );
      const via: ExecuteVia = cfg.executeVia ?? 'agentkit';
      const ex = await io.executePortfolioMirror(plan, decisionId, { via, policy });
      rail.execution = { status: ex.status, via: ex.via ?? via, outcomes: ex.outcomes, after: ex.after ? portfolioSnapshotView(ex.after) : null };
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
      log(`execute ${decisionId} (earning): error ${msg}`);
      rail.error = msg.slice(0, 300);
      return { status: 'failed', txIds: [], reasons: [`EXECUTOR_ERROR: ${msg.slice(0, 200)}`], rail };
    }
  }

  return {
    ...base,
    async preDecision(a: PreDecisionArgs): Promise<PreDecisionResult> {
      const pre = (await base.preDecision(a)) as LivePreResult;
      const o = pre.inputs?.oracle;
      if (o && fin(o.priceUsd) && fin(o.updatedAt)) cycleOracle = { t: a.t, oracle: { priceUsd: o.priceUsd, updatedAt: o.updatedAt } };
      return pre;
    },
    async execute(x: ExecuteRequest | EarnExecuteRequest): Promise<ExecuteResult> {
      return isEarnExecuteRequest(x) ? executeEarning(x) : base.execute(x);
    },
  };
}
