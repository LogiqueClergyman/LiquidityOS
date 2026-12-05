/**
 * AGENT-MODE live hooks (research/17 §1–§2, §6): the earning live hooks (src/live/hooks-earn.ts: preDecision, check,
 * receipts, grades and the earning execute, reused as they are) plus
 *
 *   execute(AgentExecuteRequest)   a session decision or a standing-rule fire (src/core/loop-agent.ts):
 *     portfolioRailSnapshot → shapeFromPortfolio(target, S, R) → planPortfolioMirror (slippage = policy.maxSlippageBps,
 *     gas reserve ≥ policy.minHotHbarReserve) → checkPortfolioPlan at REAL-WORLD prices (HBAR at the cycle's Chainlink
 *     read, SAUCE at mainnet R·S, USDC $1) with turnoverToday →
 *       other gate reasons        → 'rejected' (a top-up / approval is never proposed for a rejected action)
 *       empty plan                → 'executed' (the rail already matches) | 'failed' (RAIL_NO_CAPITAL)
 *       co-sign needed            (request.requiresCosign — above the autonomy cap — or the executor's PER_ACTION_CAP):
 *                                 an unconsumed owner APPROVAL for this decision → consumed, executed with the per-action
 *                                 cap of this one plan raised to the approved notional; else the owner-approval path: a
 *                                 scheduled treasury → hot transfer (memo / reason `lqos:approve:<key>`; amount = the
 *                                 top-up the plan needs, at least `approvalHbar`) → 'needs-cosign' (the pot does not
 *                                 switch; `npm run cosign -- <scheduleId>` printed). The co-signed (executed) schedule
 *                                 IS the approval: the next proposal of the same decision (same target + rule; a fire:
 *                                 same rule id / version / action) within `approvalTtlSec` executes.
 *       needs a top-up only       → proposeTopUp (or reuse an unexpired pending one) → 'needs-cosign'
 *       ok                        → executePortfolioMirror via the Agent Kit route ('agentkit' by default) → 'executed'
 *                                   | 'failed'
 *     dry-run: everything up to the gate, then 'rejected' with DRY_RUN (+ COSIGN_NEEDED / TOPUP_NEEDED notes; nothing
 *     submitted, nothing recorded).
 *   publishReceiptV2              v2 receipt (src/ledger/receipts-v2.ts) on the SAME HCS topic, receipts row with
 *                                 decision_id = cycleId; dry-run: built and logged, not published.
 *
 * Grading needs a synchronous realize source: `LiveGradeSource` is a HistoricalPortfolioSource over the live DB (the
 * live source syncs candles / swaps into it) with its clock at the wall clock, rebuilt at most every `reloadSec`.
 */
import type { AgentExecuteRequest } from '../core/loop-agent.ts';
import { isAgentExecuteRequest, specLabel } from '../core/loop-agent.ts';
import type { EarnExecuteRequest, ExecuteRequest, ExecuteResult, PreDecisionArgs } from '../core/loop.ts';
import type { PortfolioMarket, RealizedPortfolioMarket } from '../earn/contract.ts';
import type { RealizeSource } from '../earn/policy/realize.ts';
import { HistoricalPortfolioSource, type HistoricalPortfolioOptions } from '../earn/source.ts';
import { checkPortfolioPlan, planPortfolioMirror, portfolioNotionalUsd, shapeFromPortfolio, type PortfolioPlan } from '../exec/mirror-portfolio.ts';
import { buildReceiptV2, type ReceiptV2Fields } from '../ledger/receipts-v2.ts';
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import type { PolicyConfig } from '../policy/config.ts';
import { cosignPolicy, type OwnerSigningMode } from '../config/owner-signing.ts';
import { formatPolicy, turnoverToday, utcDayStart, type PreDecisionResult } from '../policy/gate.ts';
import { getState, setState, type DB } from '../store/db.ts';
import { listScheduleRows, type ScheduleRow } from '../treasury/schedule.ts';
import { createEarnLiveHooks, portfolioPlanView, portfolioSnapshotView, type EarnLiveHookConfig, type EarnLiveIO } from './hooks-earn.ts';
import { insertPlanRow, jsonSafe, updatePlanRow, type ExecuteVia, type LiveHooks, type LivePreResult, type OracleRead, type PublishOutcome } from './hooks.ts';

export interface AgentLiveIO extends EarnLiveIO {
  /** Submit a v2 receipt (canonical JSON, ≤ 1,000 bytes) to the receipts topic; never called in dry-run. */
  publishReceiptV2(json: string, decisionId: string): Promise<PublishOutcome>;
}

export interface AgentLiveHookConfig extends EarnLiveHookConfig {
  /** How long a co-signed approval stays usable after its schedule executed (default 24 h). */
  approvalTtlSec?: number;
  /** HBAR amount of an approval-only schedule (the plan needs no top-up; default 1). */
  approvalHbar?: number;
  /**
   * Owner-signing mode (src/config/owner-signing.ts). 'auto' (testnet only): the IO co-signs every schedule with the
   * owner key, so an approval or top-up executes at creation and the action proceeds in the same cycle; executed
   * co-signed actions carry the policy 'COSIGN:AUTO'. Default 'manual'.
   */
  ownerSigning?: OwnerSigningMode;
}

export interface AgentLiveHooks extends LiveHooks {
  execute(x: ExecuteRequest | EarnExecuteRequest | AgentExecuteRequest): Promise<ExecuteResult>;
  publishReceiptV2(fields: ReceiptV2Fields, cycleId: string): Promise<{ sequence?: number; txId?: string } | null>;
}

export const APPROVAL_PREFIX = 'lqos:approve:';
export const DEFAULT_APPROVAL_TTL_SEC = 86_400;
export const DEFAULT_APPROVAL_HBAR = 1;
/** An approval covers a re-proposal whose notional is at most this factor (+ $1) of the approved one. */
export const APPROVAL_NOTIONAL_SLACK = 1.2;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const r2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : String(x));
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const toMs = (x: number): number => (x > 1e12 ? x : x * 1000);

// ───────────────────────────────── pure parts (tests) ─────────────────────────────────

/** Human label of the action (shape candidate id and logs). */
export function agentActionLabel(x: AgentExecuteRequest): string {
  const d = x.decision;
  if ('ruleId' in d) return `${d.ruleId}:${d.action}`;
  return specLabel(d.decision, d.target, d.rule);
}

/**
 * Approval key of an action: a session decision = sha256(target + rule)[0..16]; a rule fire = (rule id, version,
 * action) — its spec drifts with prices, so the approval is for that rule's next fire of that kind.
 */
export function approvalKey(x: AgentExecuteRequest): string {
  const d = x.decision;
  const body = 'ruleId' in d ? { kind: 'rule-fire', ruleId: d.ruleId, version: d.version, action: d.action } : { kind: 'session', target: d.target, rule: d.rule };
  return sha256Hex(canonicalJson(body)).slice(0, 16);
}

/** Real-world notional of a plan: HBAR at Chainlink, SAUCE at mainnet R·S, USDC at $1. */
export function agentPrices(oracle: OracleRead, S: number, R: number): { hbarUsd: number; sauceUsd: number } {
  return { hbarUsd: oracle.priceUsd, sauceUsd: R * S };
}

export function agentNotionalUsd(plan: Pick<PortfolioPlan, 'steps'>, oracle: OracleRead, S: number, R: number): number {
  return portfolioNotionalUsd(plan, agentPrices(oracle, S, R));
}

const approvedNotional = (reason: string | null): number | null => {
  const m = /notional=([0-9.]+)/.exec(reason ?? '');
  return m ? Number(m[1]) : null;
};

/** Owner approvals of `key`: an executed, unexpired, unconsumed one (granted) and an open one (pending). */
export function findApproval(db: DB, key: string, nowSec: number, ttlSec = DEFAULT_APPROVAL_TTL_SEC): { granted: ScheduleRow | null; pending: ScheduleRow | null } {
  const tag = `${APPROVAL_PREFIX}${key}`;
  const mine = (r: ScheduleRow) => (r.reason ?? '').startsWith(tag);
  const nowMs = nowSec * 1000;
  const granted =
    listScheduleRows(db, ['executed']).find((r) => mine(r) && r.executed_at !== null && nowMs - toMs(r.executed_at) <= ttlSec * 1000 && getState(db, `agent_approval_used:${r.id}`) === undefined) ?? null;
  const pending = listScheduleRows(db, ['pending', 'submitting', 'unknown']).find((r) => mine(r) && r.expires_at !== null && toMs(r.expires_at) > nowMs + 60_000) ?? null;
  return { granted, pending };
}

/** The policy one approved plan executes under (the per-action cap raised to the plan's notional). */
export function approvedPolicy(policy: PolicyConfig, notionalUsd: number): PolicyConfig {
  return { ...policy, perActionMaxUsd: Math.max(policy.perActionMaxUsd, Math.ceil(notionalUsd * 100) / 100 + 0.01) };
}

// ───────────────────────────────── grading source ─────────────────────────────────

export interface LiveGradeSourceOptions extends Omit<HistoricalPortfolioOptions, 'now'> {
  /** Wall clock in unix seconds (default Date.now()/1000). */
  nowSec?: () => number;
  /** Rebuild the in-memory view (picks up synced rows) at most this often (default 300 s). */
  reloadSec?: number;
  /** Data floor = now − lookbackSec (default 10 days: a day-7 grade + the price before its start). */
  lookbackSec?: number;
}

/**
 * Synchronous realize source for live grading (`earning.gradeSource`): a HistoricalPortfolioSource over the live DB
 * with its clock at now. Day-1 / day-7 grades read realized data the live source has already synced into the DB.
 */
export class LiveGradeSource implements RealizeSource {
  private hist: HistoricalPortfolioSource | null = null;
  private builtAt = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly db: DB,
    private readonly opts: LiveGradeSourceOptions = {},
  ) {}

  now(): number {
    return this.opts.nowSec ? this.opts.nowSec() : Date.now() / 1000;
  }

  /** The underlying source with its clock at now (rebuilt every reloadSec). */
  source(): HistoricalPortfolioSource {
    const now = this.now();
    if (!this.hist || now - this.builtAt >= (this.opts.reloadSec ?? 300)) {
      const { nowSec: _n, reloadSec: _r, lookbackSec, ...hopts } = this.opts;
      const floor = Math.floor(now - (lookbackSec ?? 10 * 86_400));
      this.hist = new HistoricalPortfolioSource(this.db, { ...hopts, now, minDataTs: Math.max(hopts.minDataTs ?? floor, floor) });
      this.builtAt = now;
    } else this.hist.setNow(now);
    return this.hist;
  }

  realizedBetweenSync(t0: number, t1: number): RealizedPortfolioMarket {
    return this.source().realizedBetweenSync(t0, t1);
  }

  pricesAtSync(t: number): { S: number; R: number } {
    return this.source().pricesAtSync(t);
  }

  portfolioMarketSync(t: number): PortfolioMarket {
    return this.source().portfolioMarketSync(t);
  }
}

// ───────────────────────────────── hooks ─────────────────────────────────

/** Live hooks for an AGENT-MODE run (earning.decider): the earning hooks + the agent execute + v2 receipts. */
export function createAgentLiveHooks(cfg: AgentLiveHookConfig, io: AgentLiveIO): AgentLiveHooks {
  const earn = createEarnLiveHooks(cfg, io);
  const { db, policy } = cfg;
  const log = (m: string): void => cfg.log?.(m);
  let cycleOracle: { t: number; oracle: OracleRead } | null = null;

  async function executeAgent(x: AgentExecuteRequest): Promise<ExecuteResult> {
    const decisionId = x.cycleId;
    const label = agentActionLabel(x);
    const key = approvalKey(x);
    const rail: Record<string, unknown> = {
      kind: 'portfolio',
      dryRun: cfg.dryRun,
      candidateId: label,
      agent: { kind: x.kind, decider: x.decider, label, requiresCosign: x.requiresCosign, loopNotionalUsd: x.notionalUsd, loopCostUsd: x.costUsd, approvalKey: key },
    };
    try {
      if (getState(db, 'paused') === '1') {
        return { status: 'rejected', txIds: [], policy: 'REJECT:PAUSED', reasons: ['PAUSED: emergency pause became active before execution'], rail };
      }
      // 1. Rail state and the shape of the decision.
      const snap = await io.portfolioRailSnapshot();
      rail.before = portfolioSnapshotView(snap);
      const shape = shapeFromPortfolio(x.target, x.S, x.R, label);
      rail.shape = jsonSafe(shape);
      const gasReserveHbar = Math.max(policy.minHotHbarReserve, cfg.gasReserveHbar ?? 0);
      const raw = planPortfolioMirror(snap, shape, {
        slippageBps: policy.maxSlippageBps,
        gasReserveHbar,
        stakeNodeId: cfg.stakeNodeId ?? 0,
        ...(cfg.sauceSwapVenue ? { sauceSwapVenue: cfg.sauceSwapVenue } : {}),
      });

      // 2. Executor-side gate at real-world prices.
      const oracle = cycleOracle && cycleOracle.t === x.t ? cycleOracle.oracle : await io.oracle();
      const prices = agentPrices(oracle, x.S, x.R);
      const nowSec = io.nowSec();
      const turnover = turnoverToday(db, utcDayStart(nowSec));
      const gate = checkPortfolioPlan(raw, policy, turnover, snap.hot.HBAR, prices);
      const plan: PortfolioPlan = { ...raw, notionalUsd: gate.notionalUsd };
      const capReasons = gate.reasons.filter((r) => r.startsWith('PER_ACTION_CAP'));
      const other = gate.reasons.filter((r) => !r.startsWith('PER_ACTION_CAP'));
      const needsCosign = x.requiresCosign || capReasons.length > 0;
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
      rail.gate = { pass: other.length === 0, reasons: gate.reasons, requiresTopUp: gate.requiresTopUp, topUpHbar: gate.topUpHbar, turnoverTodayUsd: turnover, needsCosign };
      log(`execute ${decisionId} (agent ${x.kind}, ${x.decider}): ${label} — ${plan.summary}`);
      log(
        `execute ${decisionId} (agent): notional $${r2(gate.notionalUsd)} (real-world; rail-price $${r2(raw.notionalRailUsdc)}; loop $${r2(x.notionalUsd)}), turnover today $${r2(turnover)}, gate ${other.length === 0 ? 'PASS' : `REJECT ${other.join('; ')}`}${needsCosign ? ', owner co-sign required' : ''}${gate.requiresTopUp ? `, top-up ${gate.topUpHbar} HBAR needed` : ''}`,
      );

      if (cfg.dryRun) {
        const reasons = ['DRY_RUN: dry run, nothing submitted', ...gate.reasons];
        if (needsCosign) reasons.push(`COSIGN_NEEDED: above the autonomy / per-action cap (an owner approval schedule ${APPROVAL_PREFIX}${key} would be proposed)`);
        if (gate.requiresTopUp) reasons.push(`TOPUP_NEEDED: ${gate.topUpHbar} HBAR (a scheduled treasury → hot transfer would be proposed)`);
        return { status: 'rejected', txIds: [], policy: formatPolicy({ pass: false, reasons }), reasons, rail };
      }
      if (other.length > 0) return { status: 'rejected', txIds: [], policy: formatPolicy({ pass: false, reasons: other }), reasons: [...other], rail };

      // 3. Nothing to do on the rail.
      if (plan.steps.length === 0) {
        const needsPosition = Object.values(shape.pools).some((p) => (p?.valueShare ?? 0) > 0);
        if (needsPosition && plan.kept.length === 0) {
          return { status: 'failed', txIds: [], reasons: [`RAIL_NO_CAPITAL: working capital $${r2(plan.target.workingUsd)} (rail terms) is below dust after the gas reserve; the rail cannot mirror ${label}`], rail };
        }
        rail.note = 'the rail already matches the decision shape: no transaction needed';
        return { status: 'executed', txIds: [], rail };
      }

      // 4. Owner co-sign: an approval for this decision, else propose one.
      const nowMs = nowSec * 1000;
      let execPolicy = policy;
      const auto = cfg.ownerSigning === 'auto';
      let toppedUp = false;
      const approvalTxIds: string[] = [];
      if (auto) rail.ownerSigning = 'auto';
      if (needsCosign) {
        const { granted, pending } = findApproval(db, key, nowSec, cfg.approvalTtlSec ?? DEFAULT_APPROVAL_TTL_SEC);
        const cap = granted ? approvedNotional(granted.reason) : null;
        if (granted && (cap === null || gate.notionalUsd <= cap * APPROVAL_NOTIONAL_SLACK + 1)) {
          setState(db, `agent_approval_used:${granted.id}`, decisionId);
          execPolicy = approvedPolicy(policy, gate.notionalUsd);
          rail.approval = { granted: true, scheduleId: granted.schedule_id, rowId: granted.id, approvedNotionalUsd: cap, executedAt: granted.executed_at, key };
          log(`execute ${decisionId}: owner approval ${granted.schedule_id ?? granted.id} (co-signed) consumed for ${label}`);
        } else if (pending && auto && io.cosignSchedule && pending.schedule_id && pending.scheduled_tx_id) {
          // Auto mode: co-sign the open approval (e.g. left from a manual-mode run) and use it now.
          const c = await io.cosignSchedule({ scheduleId: pending.schedule_id, scheduledTxId: pending.scheduled_tx_id, rowId: pending.id });
          if (c.status !== 'SUCCESS') {
            rail.approval = { granted: false, auto: true, scheduleId: pending.schedule_id, rowId: pending.id, autoCosign: c, key };
            return { status: 'failed', txIds: c.signTxId ? [c.signTxId] : [], reasons: [`AUTO_COSIGN_FAILED: approval ${pending.schedule_id} inner status ${c.status}${c.error ? ` (${c.error.slice(0, 120)})` : ''}`], rail };
          }
          setState(db, `agent_approval_used:${pending.id}`, decisionId);
          execPolicy = approvedPolicy(policy, gate.notionalUsd);
          toppedUp = gate.requiresTopUp && (pending.amount_hbar ?? 0) >= gate.topUpHbar;
          rail.approval = { granted: true, auto: true, reusedPending: true, scheduleId: pending.schedule_id, rowId: pending.id, autoCosign: c, key };
          log(`execute ${decisionId}: owner approval ${pending.schedule_id} co-signed automatically (OWNER_SIGNING=auto) and consumed for ${label}`);
        } else if (pending) {
          const id = pending.schedule_id ?? pending.id;
          rail.approval = { granted: false, reused: true, scheduleId: pending.schedule_id, rowId: pending.id, expiresAt: pending.expires_at, key };
          rail.topUp = { reused: true, scheduleId: pending.schedule_id, amountHbar: pending.amount_hbar, expiresAt: pending.expires_at, status: pending.status, needHbar: gate.topUpHbar };
          log(`execute ${decisionId}: the owner approval for ${label} is waiting for the co-sign → npm run cosign -- ${id}`);
          return { status: 'needs-cosign', txIds: [], reasons: [`NEEDS_COSIGN: approval ${id} for ${label} is pending; co-sign with npm run cosign -- ${id}`], rail };
        } else {
          const amountHbar = Math.max(gate.requiresTopUp ? gate.topUpHbar : 0, cfg.approvalHbar ?? DEFAULT_APPROVAL_HBAR);
          const memo = `${APPROVAL_PREFIX}${key}`.slice(0, 100);
          const reason = `${APPROVAL_PREFIX}${key} cycle ${decisionId}: agent ${x.kind} ${label} notional=${gate.notionalUsd.toFixed(2)} (> autonomy / per-action cap); top-up ${gate.requiresTopUp ? gate.topUpHbar : 0} HBAR`;
          const p = await io.proposeTopUp({ amountHbar, expirySec: policy.scheduleExpirySec, memo, reason });
          if (auto) {
            // Auto mode: the owner key signed the ScheduleCreate; the approval executed at creation (or failed).
            const c = p.autoCosigned;
            rail.topUp = { ...p, amountHbar, auto: true };
            if (!c || c.status !== 'SUCCESS' || !p.rowId) {
              rail.approval = { granted: false, auto: true, proposed: true, scheduleId: p.scheduleId, amountHbar, autoCosign: c ?? null, key };
              return { status: 'failed', txIds: p.identical ? [] : [p.txId], reasons: [`AUTO_COSIGN_FAILED: approval schedule ${p.scheduleId} inner status ${c?.status ?? 'not co-signed'}${c?.error ? ` (${c.error.slice(0, 120)})` : ''}`], rail };
            }
            setState(db, `agent_approval_used:${p.rowId}`, decisionId);
            execPolicy = approvedPolicy(policy, gate.notionalUsd);
            toppedUp = gate.requiresTopUp;
            approvalTxIds.push(...(p.identical ? [] : [p.txId]), ...(c.signTxId ? [c.signTxId] : []));
            rail.approval = { granted: true, auto: true, proposed: true, scheduleId: p.scheduleId, rowId: p.rowId, amountHbar, approvedNotionalUsd: Number(gate.notionalUsd.toFixed(2)), autoCosign: c, key };
            log(`execute ${decisionId}: owner approval for ${label} (notional $${r2(gate.notionalUsd)}) co-signed automatically (OWNER_SIGNING=auto): schedule ${p.scheduleId} executed, ${amountHbar} HBAR treasury → hot ${p.hashscan}`);
          } else {
            rail.approval = { granted: false, proposed: true, scheduleId: p.scheduleId, amountHbar, key };
            rail.topUp = { ...p, amountHbar, cosign: `npm run cosign -- ${p.scheduleId}` };
            log(`execute ${decisionId}: owner approval proposed for ${label} (notional $${r2(gate.notionalUsd)}): schedule ${p.scheduleId} (${amountHbar} HBAR treasury → hot) ${p.hashscan}`);
            log(`>>> owner co-sign required: npm run cosign -- ${p.scheduleId}`);
            return {
              status: 'needs-cosign',
              txIds: p.identical ? [] : [p.txId],
              reasons: [`NEEDS_COSIGN: ${label} needs the owner's approval (notional $${r2(gate.notionalUsd)}); schedule ${p.scheduleId} proposed; co-sign with npm run cosign -- ${p.scheduleId}`],
              rail,
            };
          }
        }
      }

      // 5. Not enough HBAR on the hot account: scheduled treasury → hot top-up, owner co-sign.
      if (gate.requiresTopUp && !toppedUp) {
        const open = listScheduleRows(db, ['pending', 'submitting', 'unknown']).find((r) => r.expires_at !== null && toMs(r.expires_at) > nowMs + 60_000);
        if (open && auto && io.cosignSchedule && open.schedule_id && open.scheduled_tx_id && (open.amount_hbar ?? 0) >= gate.topUpHbar) {
          const c = await io.cosignSchedule({ scheduleId: open.schedule_id, scheduledTxId: open.scheduled_tx_id, rowId: open.id });
          rail.topUp = { reused: true, auto: true, scheduleId: open.schedule_id, amountHbar: open.amount_hbar, needHbar: gate.topUpHbar, autoCosign: c };
          if (c.status !== 'SUCCESS') return { status: 'failed', txIds: c.signTxId ? [c.signTxId] : [], reasons: [`AUTO_COSIGN_FAILED: top-up ${open.schedule_id} inner status ${c.status}`], rail };
          if (c.signTxId) approvalTxIds.push(c.signTxId);
          log(`execute ${decisionId}: pending top-up ${open.schedule_id} co-signed automatically (OWNER_SIGNING=auto)`);
        } else if (auto) {
          const memo = `lqos:topup:${decisionId}`.slice(0, 100);
          const reason = `cycle ${decisionId}: agent ${label} needs ${r2(plan.needsHbar)} HBAR + reserve ${gasReserveHbar}; hot ${r2(snap.hot.HBAR)} HBAR (auto co-sign)`;
          const p = await io.proposeTopUp({ amountHbar: gate.topUpHbar, expirySec: policy.scheduleExpirySec, memo, reason });
          const c = p.autoCosigned;
          rail.topUp = { ...p, amountHbar: gate.topUpHbar, auto: true };
          if (!c || c.status !== 'SUCCESS') return { status: 'failed', txIds: p.identical ? [] : [p.txId], reasons: [`AUTO_COSIGN_FAILED: top-up schedule ${p.scheduleId} inner status ${c?.status ?? 'not co-signed'}`], rail };
          approvalTxIds.push(...(p.identical ? [] : [p.txId]), ...(c.signTxId ? [c.signTxId] : []));
          log(`execute ${decisionId}: top-up ${gate.topUpHbar} HBAR co-signed automatically (OWNER_SIGNING=auto): schedule ${p.scheduleId} executed ${p.hashscan}`);
        } else if (open) {
          const id = open.schedule_id ?? open.id;
          rail.topUp = { reused: true, scheduleId: open.schedule_id, amountHbar: open.amount_hbar, expiresAt: open.expires_at, status: open.status, needHbar: gate.topUpHbar };
          log(`execute ${decisionId}: a top-up is already waiting for the owner's co-sign → npm run cosign -- ${id}`);
          return { status: 'needs-cosign', txIds: [], reasons: [`NEEDS_COSIGN: pending top-up ${id} (${open.amount_hbar ?? '?'} HBAR); co-sign with npm run cosign -- ${id}`], rail };
        } else {
          const memo = `lqos:topup:${decisionId}`.slice(0, 100);
          const reason = `cycle ${decisionId}: agent ${label} needs ${r2(plan.needsHbar)} HBAR + reserve ${gasReserveHbar}; hot ${r2(snap.hot.HBAR)} HBAR`;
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
      }

      // 6. Execute (intent row first: its notional feeds today's turnover).
      const planRow = insertPlanRow(
        db,
        decisionId,
        { kind: 'portfolio', agent: x.kind, decider: x.decider, notionalUsd: gate.notionalUsd, notionalRailUsdc: raw.notionalRailUsdc, hbarUsd: prices.hbarUsd, sauceUsd: prices.sauceUsd, shape, candidateId: label, summary: plan.summary, runId: cfg.runId, approval: rail.approval ?? null },
        nowMs,
      );
      const via: ExecuteVia = cfg.executeVia ?? 'agentkit';
      const ex = await io.executePortfolioMirror(plan, decisionId, { via, policy: execPolicy });
      rail.execution = { status: ex.status, via: ex.via ?? via, outcomes: ex.outcomes, after: ex.after ? portfolioSnapshotView(ex.after) : null };
      const firstErr = ex.outcomes.find((o) => o.status !== 'SUCCESS');
      updatePlanRow(db, planRow, ex.status === 'executed' ? 'confirmed' : ex.status, { status: ex.status, txIds: ex.txIds }, firstErr?.error ?? (firstErr ? firstErr.status : undefined));
      // Auto mode: the approval / top-up schedule transactions are part of this action's record (receipt txIds).
      if (ex.status === 'executed') return { status: 'executed', txIds: [...approvalTxIds, ...ex.txIds], ...(needsCosign ? { policy: cosignPolicy(cfg.ownerSigning) } : {}), rail };
      return {
        status: 'failed',
        txIds: [...approvalTxIds, ...ex.txIds],
        reasons: [`RAIL_${ex.status.toUpperCase()}: ${firstErr ? `${firstErr.step} ${firstErr.status}${firstErr.error ? ` (${firstErr.error.slice(0, 160)})` : ''}` : 'execution did not complete'}`],
        rail,
      };
    } catch (e) {
      const msg = errMsg(e);
      log(`execute ${decisionId} (agent): error ${msg}`);
      rail.error = msg.slice(0, 300);
      return { status: 'failed', txIds: [], reasons: [`EXECUTOR_ERROR: ${msg.slice(0, 200)}`], rail };
    }
  }

  return {
    ...earn,
    async preDecision(a: PreDecisionArgs): Promise<PreDecisionResult> {
      const pre = (await earn.preDecision(a)) as LivePreResult;
      const o = pre.inputs?.oracle;
      if (o && fin(o.priceUsd) && fin(o.updatedAt)) cycleOracle = { t: a.t, oracle: { priceUsd: o.priceUsd, updatedAt: o.updatedAt } };
      return pre;
    },
    async execute(x: ExecuteRequest | EarnExecuteRequest | AgentExecuteRequest): Promise<ExecuteResult> {
      return isAgentExecuteRequest(x) ? executeAgent(x) : earn.execute(x);
    },
    async publishReceiptV2(fields: ReceiptV2Fields, cycleId: string) {
      const built = buildReceiptV2(fields);
      if (cfg.dryRun) {
        log(`DRY RUN: receipt v2 for ${cycleId} built (${built.bytes} bytes, decisionHash ${built.receipt.decisionHash.slice(0, 16)}…), NOT published`);
        return null;
      }
      const r = await io.publishReceiptV2(built.json, cycleId);
      log(`receipt v2 ${cycleId}: ${r.status}${r.sequence !== undefined ? ` seq ${r.sequence}` : ''}${r.txId ? ` tx ${r.txId}` : ''}${r.error ? ` (${r.error})` : ''}`);
      if (r.sequence === undefined && !r.txId) return null;
      return { ...(r.sequence !== undefined ? { sequence: r.sequence } : {}), ...(r.txId ? { txId: r.txId } : {}) };
    },
  };
}
