/**
 * Human-readable cycle summary for the worker console (decision, engine table, policy, rail, receipt, book).
 * Reads only what the loop persisted (cycles row), so it shows exactly what `verify` will check.
 */
import type { AgentDecision, EnginePolicyChoice, SessionSnapshot, StandingRule, TargetSpec } from '../agentic/contract.ts';
import { specLabel, type AgentDecider, type AgentExecuteRequest } from '../core/loop-agent.ts';
import type { PortfolioMarket } from '../earn/contract.ts';
import { engineMenu } from '../earn/policy/engine-policy.ts';
import { buildTarget } from '../earn/policy/targets.ts';
import { policyGateDryRun } from '../earn/policy/validate.ts';
import type { CandidateScore, Evaluation } from '../engine/contract.ts';
import type { DB } from '../store/db.ts';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const f = (v: unknown, d = 2): string => {
  const x = n(v);
  return x === null ? '—' : x.toFixed(d);
};
const usd = (v: unknown, d = 2): string => {
  const x = n(v);
  return x === null ? '—' : `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(d)}`;
};
const pct = (v: unknown, d = 1): string => {
  const x = n(v);
  return x === null ? '—' : `${(x * 100).toFixed(d)}%`;
};
const iso = (t: number): string => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

function parse(s: unknown): unknown {
  if (typeof s !== 'string') return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

interface CycleRow {
  id: string;
  run_id: string;
  seq: number;
  ts: number;
  s: number;
  oracle_s: number | null;
  snapshot_hash: string;
  evaluation_json: string;
  decision_json: string | null;
  policy_json: string | null;
  rail_json: string | null;
  triggered: number;
  chosen: string;
  action: string;
  nav_usd: number;
  hold_nav_usd: number;
  unmanaged_nav_usd: number;
  receipt_seq: number | null;
}

/** Candidate table: HOLD, the engine best and the top feasible candidates by score. */
export function candidateTable(ev: Evaluation, top = 8): string[] {
  const rows = [...ev.scores].filter((s) => s.feasible).sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId));
  const pick: CandidateScore[] = [];
  for (const id of [ev.holdId, ev.bestId]) {
    const s = ev.scores.find((x) => x.candidateId === id);
    if (s && !pick.includes(s)) pick.push(s);
  }
  for (const s of rows) {
    if (pick.length >= top) break;
    if (!pick.includes(s)) pick.push(s);
  }
  const hold = ev.scores.find((x) => x.candidateId === ev.holdId)?.score ?? 0;
  const out = [`    ${'candidate'.padEnd(18)} ${'score'.padStart(9)} ${'vs HOLD'.padStart(9)} ${'mean'.padStart(9)} ${'CVaR5'.padStart(9)} ${'P(exit)'.padStart(8)} ${'switch$'.padStart(8)} ${'fees$'.padStart(8)}`];
  for (const s of pick) {
    const tag = s.candidateId === ev.bestId ? ' ← best' : s.candidateId === ev.holdId ? ' (hold)' : '';
    out.push(
      `    ${s.candidateId.padEnd(18)} ${f(s.score, 3).padStart(9)} ${(s.feasible ? f(s.score - hold, 3) : '—').padStart(9)} ${f(s.meanRelPnlUsd, 3).padStart(9)} ${f(s.cvar5RelPnlUsd, 2).padStart(9)} ${pct(s.pExit, 0).padStart(8)} ${f(s.switchCostUsd, 2).padStart(8)} ${f(s.expectedFeesUsd, 2).padStart(8)}${tag}`,
    );
  }
  const infeasible = ev.scores.filter((s) => !s.feasible).length;
  if (infeasible) out.push(`    (${infeasible} infeasible candidate(s) not shown)`);
  return out;
}

/** Rail section (plan, valuation, gate, top-up, outcomes). `rail` is ExecuteResult.rail as stored. */
export function railLines(rail: unknown, indent = '  '): string[] {
  if (!isObj(rail)) return [];
  const out: string[] = [];
  const plan = isObj(rail.plan) ? rail.plan : null;
  const before = isObj(rail.before) ? rail.before : null;
  const portfolio = rail.kind === 'portfolio';
  if (before && portfolio) {
    const hot = isObj(before.hot) ? before.hot : {};
    const stk = isObj(before.staking) ? before.staking : {};
    out.push(
      `${indent}rail before (earning, four twins): idle ${f(hot.HBAR, 2)} HBAR + ${f(hot.USDC, 2)} USDC + ${f(hot.SAUCE, 2)} SAUCE, ${Array.isArray(before.v2) ? before.v2.length : 0} V2 / ${Array.isArray(before.v1) ? before.v1.length : 0} V1 position(s); testnet St ${f(before.St, 6)} USDC/HBAR, Rt ${f(before.Rt, 6)} HBAR/SAUCE; staked node ${String(stk.stakedNodeId ?? 'none')}; NAV ≈ ${f(before.navUsdc, 2)} USDC (rail terms)`,
    );
  } else if (before) {
    const v2 = Array.isArray(before.v2) ? before.v2.length : 0;
    out.push(`${indent}rail before: ${f(before.hotHbar, 2)} HBAR + ${f(before.hotUsdc, 2)} USDC idle, ${v2} V2 position(s), V1 LP ${String(before.v1Lp ?? 0)}; testnet St ${f(before.St, 6)} USDC/HBAR; NAV ≈ ${f(before.navUsdc, 2)} USDC (rail terms)`);
  }
  if (plan) out.push(`${indent}plan: ${String(plan.summary ?? '')}`);
  if (plan && portfolio && Array.isArray(plan.stepLines)) for (const l of plan.stepLines as unknown[]) out.push(`${indent}  - ${String(l)}`);
  const val = isObj(rail.valuation) ? rail.valuation : null;
  if (val && portfolio) {
    out.push(`${indent}notional: ${usd(val.notionalUsd)} real-world (HBAR @ Chainlink ${f(val.hbarUsd, 5)}, SAUCE @ mainnet R·S ${f(val.sauceUsd, 6)}, USDC $1) vs ${f(val.notionalRailUsdc, 2)} USDC at the testnet twin prices`);
  } else if (val) {
    out.push(`${indent}notional: ${usd(val.notionalUsd)} real-world (HBAR @ Chainlink ${f(val.hbarUsd, 5)}, USDC $1) vs ${f(val.notionalRailUsdc, 2)} USDC at the testnet price St ${f(val.railSt, 4)}`);
  }
  if (plan) out.push(`${indent}needs ${f(plan.needsHbar, 2)} HBAR (fees ≈ ${f(plan.estFeesHbar, 2)}), reserve ${f(plan.gasReserveHbar, 0)} HBAR, slippage ${String(plan.slippageBps)} bps, contracts [${Array.isArray(plan.contractIds) ? plan.contractIds.join(', ') : ''}]`);
  const gate = isObj(rail.gate) ? rail.gate : null;
  if (gate) {
    const reasons = Array.isArray(gate.reasons) ? (gate.reasons as unknown[]).map(String) : [];
    out.push(`${indent}executor gate: ${gate.pass ? 'PASS' : `REJECT ${reasons.join('; ')}`} (turnover today ${usd(gate.turnoverTodayUsd)})${gate.requiresTopUp ? `; top-up needed ${f(gate.topUpHbar, 2)} HBAR` : ''}`);
  }
  const top = isObj(rail.topUp) ? rail.topUp : null;
  if (top) {
    const id = String(top.scheduleId ?? '?');
    if (top.auto === true) {
      // OWNER_SIGNING=auto (testnet): the worker co-signed with the owner key; the schedule executed at creation.
      const ac = isObj(top.autoCosigned) ? top.autoCosigned : isObj(top.autoCosign) ? top.autoCosign : null;
      out.push(`${indent}approval / top-up: schedule ${id} co-signed automatically (OWNER_SIGNING=auto), inner transfer ${ac ? String(ac.status) : '?'}${top.hashscan ? ` ${String(top.hashscan)}` : ''}`);
    } else {
      out.push(`${indent}top-up: ${top.reused ? 'existing pending' : 'proposed'} schedule ${id}${top.hashscan ? ` ${String(top.hashscan)}` : ''}`);
      out.push(`${indent}>>> owner co-sign: npm run cosign -- ${id}`);
    }
  }
  const ex = isObj(rail.execution) ? rail.execution : null;
  if (ex) {
    out.push(`${indent}execution: ${String(ex.status)}`);
    for (const o of Array.isArray(ex.outcomes) ? ex.outcomes : []) {
      if (!isObj(o)) continue;
      out.push(`${indent}  ${String(o.status).padEnd(8)} ${String(o.step).padEnd(24)} ${String(o.hashscan || o.txId || '')}${o.error ? `  (${String(o.error).slice(0, 120)})` : ''}`);
    }
    const after = isObj(ex.after) ? ex.after : null;
    if (after && portfolio) {
      const hot = isObj(after.hot) ? after.hot : {};
      out.push(`${indent}rail after: idle ${f(hot.HBAR, 2)} HBAR + ${f(hot.USDC, 2)} USDC + ${f(hot.SAUCE, 2)} SAUCE, ${Array.isArray(after.v2) ? after.v2.length : 0} V2 / ${Array.isArray(after.v1) ? after.v1.length : 0} V1 position(s)`);
    } else if (after) out.push(`${indent}rail after: ${f(after.hotHbar, 2)} HBAR + ${f(after.hotUsdc, 2)} USDC idle, ${Array.isArray(after.v2) ? after.v2.length : 0} V2 position(s)`);
  }
  if (typeof rail.note === 'string') out.push(`${indent}note: ${rail.note}`);
  if (typeof rail.error === 'string') out.push(`${indent}error: ${rail.error}`);
  return out;
}

/**
 * Dry-run rail preview of an AGENT-MODE cycle (informational, not a decision): the engine choice's target, or — when
 * the engine holds — its best passing non-HOLD menu variant (else the best non-HOLD variant), built on the cycle's pot
 * and market (full live snapshot) into an AgentExecuteRequest.
 */
export function previewAgentRequest(db: DB, cycleId: string, decider: AgentDecider): { request: AgentExecuteRequest; label: string; what: string } | null {
  const c = db.prepare('SELECT id, seq, ts, snapshot_json, evaluation_json FROM cycles WHERE id = ?').get(cycleId) as { id: string; seq: number; ts: number; snapshot_json: string; evaluation_json: string } | undefined;
  if (!c) return null;
  const choice = parse(c.evaluation_json) as EnginePolicyChoice | null;
  const snap = parse(c.snapshot_json) as Partial<SessionSnapshot> | null;
  if (!choice || !Array.isArray(choice.menu) || !snap?.pot || !snap.market || !isObj(snap.market.base)) return null;
  const pot = snap.pot;
  const market = snap.market as PortfolioMarket;
  let spec: TargetSpec | null = null;
  let rule: StandingRule | null = null;
  let id = choice.id;
  let what = "the engine's choice";
  if (choice.decision === 'PROPOSE' && choice.target) {
    spec = choice.target;
    rule = choice.rule;
  } else {
    const menu = new Map(engineMenu().map((v) => [v.id, v]));
    const ranked = choice.menu.filter((m) => m.id !== 'HOLD' && menu.has(m.id)).sort((a, b) => Number(b.pass) - Number(a.pass) || b.meanPctNav - a.meanPctNav);
    const best = ranked[0];
    if (!best) return null;
    const v = menu.get(best.id)!;
    spec = v.target;
    rule = v.rule;
    id = best.id;
    what = `the engine's best ${best.pass ? 'passing ' : ''}non-HOLD menu variant`;
  }
  const S = market.base.S;
  const b = buildTarget(pot, spec, market, { hbarUsd: S });
  if (!b.ok) return null;
  const gate = policyGateDryRun(pot, b.state, b.costUsd, market, { turnoverTodayUsd: 0 });
  const decision: AgentDecision = { decision: 'PROPOSE', target: spec, rule, justification: `preview of ${id}`, cites: [], confidence: 'low', memory: null };
  const request: AgentExecuteRequest = { mode: 'agent', decider, kind: 'session', cycleId: `${c.id}:preview`, seq: c.seq, t: c.ts, decision, validation: null, pot, target: b.state, costUsd: b.costUsd, notionalUsd: gate.notionalUsd, S, R: market.R, requiresCosign: gate.requiresCosign };
  return { request, label: `${id} (${specLabel('PROPOSE', spec, rule)})`, what };
}

/** Console summary of an AGENT-MODE cycles row (cycle / session / rule fire). */
export function describeAgentCycle(db: DB, c: CycleRow, d: Record<string, unknown>): string[] {
  const out: string[] = [];
  const p = (parse(c.policy_json) ?? {}) as Record<string, unknown>;
  const pre = isObj(p.pre) ? p.pre : {};
  const m = isObj(pre.metrics) ? pre.metrics : {};
  const inputs = isObj(pre.inputs) ? pre.inputs : {};
  const ev = (parse(c.evaluation_json) ?? {}) as Record<string, unknown>;
  const railJ = parse(c.rail_json) as Record<string, unknown> | null;
  out.push(`== cycle ${c.id} @ ${iso(c.ts)} (AGENT MODE earn-1.1.0, decider ${String(d.decider)}, ${String(d.kind)}${d.cycleKind ? `/${String(d.cycleKind)}` : ''})`);
  out.push(`  market: mainnet pool-9 S $${c.s.toFixed(6)}/HBAR, Chainlink ${c.oracle_s === null ? '—' : `$${c.oracle_s.toFixed(6)}`} (divergence ${f(m.oracleDivergenceBps, 1)} bps, oracle age ${f(m.oracleAgeSec, 0)} s), snapshot age ${f(m.snapshotAgeSec, 1)} s, mirror lag ${f(m.mirrorLagSec, 1)} s, hot ${f(inputs.hotHbar, 2)} HBAR${inputs.paused ? ', PAUSED' : ''}`);
  if (d.kind === 'rule-fire') {
    const rule = isObj(d.rule) ? d.rule : {};
    out.push(`  rule fire: ${String(rule.id)} v${String(rule.version)} ${String(d.action)}${d.reason ? ` (${String(d.reason)})` : ''}; notional ${usd(ev.notionalUsd)}, cost ${usd(ev.costUsd)}${d.requiresCosign ? ', owner co-sign required' : ''}; executed ${String(d.executed)}`);
  } else if (Array.isArray(ev.menu)) {
    const menu = (ev.menu as Array<Record<string, unknown>>).filter(isObj);
    const hold = menu.find((x) => x.id === 'HOLD');
    out.push(`  engine policy: ${String(ev.id)} (${String(ev.decision)}) mean ${f(ev.meanPctNav, 3)}% NAV / 7 d, worst week ${f(ev.worstWeekPctNav, 2)}% — ${String(ev.reason ?? '').slice(0, 200)}`);
    const top = [...menu].sort((a, b) => (n(b.meanPctNav) ?? -1e9) - (n(a.meanPctNav) ?? -1e9)).slice(0, 6);
    out.push(`    ${'variant'.padEnd(24)} ${'mean%'.padStart(8)} ${'vs HOLD%'.padStart(9)} ${'p05%'.padStart(8)} ${'worstWk%'.padStart(9)} ${'cost$'.padStart(7)} pass`);
    for (const x of top) out.push(`    ${String(x.id).padEnd(24)} ${f(x.meanPctNav, 3).padStart(8)} ${f(n(x.meanPctNav) !== null && hold ? (x.meanPctNav as number) - (n(hold.meanPctNav) ?? 0) : null, 3).padStart(9)} ${f(x.p05PctNav, 3).padStart(8)} ${f(x.worstWeekPctNav, 2).padStart(9)} ${f(x.costUsd, 2).padStart(7)} ${x.pass ? 'yes' : 'no'}`);
  }
  if (d.kind === 'session') {
    const o = isObj(d.outcome) ? d.outcome : {};
    const dec = isObj(o.decision) ? o.decision : {};
    const v = isObj(o.validation) ? o.validation : null;
    const ex = isObj(d.execution) ? d.execution : {};
    out.push(`  session ${String(d.sessionId)}: triggers ${Array.isArray(d.trigger) ? d.trigger.join('+') : '—'}; ${String(o.provider)}/${String(o.model)}; end ${String(o.end)}; ${String(o.requests ?? 0)} request(s), ${String(o.toolCalls ?? 0)} tool call(s), $${f(o.costUsd, 4)}`);
    out.push(`  decision: ${String(dec.decision)}${dec.target ? ` ${JSON.stringify(dec.target)}` : ''}${dec.rule ? ' + rule' : ''} — ${String(dec.justification ?? '').slice(0, 300)}`);
    if (v) out.push(`  validation: ${v.accepted ? 'ACCEPTED' : `REJECTED ${Array.isArray(v.codes) ? v.codes.join(',') : ''}`}${v.requiresCosign ? ' (requires co-sign)' : ''}`);
    out.push(`  execution: executed ${String(ex.executed)}${ex.blockedBy ? ` (blocked by ${String(ex.blockedBy)})` : ''}${ex.notionalUsd !== null && ex.notionalUsd !== undefined ? `, notional ${usd(ex.notionalUsd)}` : ''}`);
  } else if (d.kind === 'cycle') out.push(`  no session (${d.triggered ? 'triggered' : 'no trigger'})${d.error ? `; data failure: ${String(d.error).slice(0, 200)}` : ''}`);
  out.push(`  policy: ${String(p.policy)}${p.blockedBy ? ` (blocked by ${String(p.blockedBy)})` : ''}`);
  const preReasons = Array.isArray(pre.reasons) ? (pre.reasons as unknown[]).map(String) : [];
  if (preReasons.length) out.push(`    pre-decision: ${preReasons.join('; ')}`);
  out.push(`  applied: ${c.action} ${c.chosen}`);
  if (railJ) {
    out.push(`  rail (LIVE TESTNET mirror): ${String(railJ.status)}${Array.isArray(railJ.reasons) && railJ.reasons.length ? ` — ${(railJ.reasons as unknown[]).map(String).join('; ').slice(0, 300)}` : ''}`);
    out.push(...railLines(railJ.rail, '    '));
  }
  const receipt = isObj(d.receipt) ? d.receipt : null;
  if (receipt) {
    const bytes = Buffer.byteLength(JSON.stringify(receipt), 'utf8');
    out.push(`  receipt v2: decision ${String(receipt.decision).slice(0, 24)}, policy ${String(receipt.policy)}, ${Array.isArray(receipt.txIds) ? receipt.txIds.length : 0} tx id(s), ~${bytes} bytes, decisionHash ${String(receipt.decisionHash).slice(0, 16)}…, HCS seq ${c.receipt_seq ?? 'not published'}`);
  }
  out.push(`  pot (MAINNET SHADOW, PAPER): NAV ${usd(c.nav_usd)} | hold ${usd(c.hold_nav_usd)} | unmanaged ${usd(c.unmanaged_nav_usd)} | vs hold ${usd(c.nav_usd - c.hold_nav_usd)}`);
  return out;
}

export function describeCycle(db: DB, cycleId: string, opts: { top?: number } = {}): string[] {
  const c = db.prepare('SELECT * FROM cycles WHERE id = ?').get(cycleId) as CycleRow | undefined;
  if (!c) return [`cycle ${cycleId} not found`];
  const out: string[] = [];
  const ev = parse(c.evaluation_json) as Evaluation & { error?: string };
  const d = (parse(c.decision_json) ?? {}) as Record<string, unknown>;
  if (d.mode === 'agent') return describeAgentCycle(db, c, d);
  const p = (parse(c.policy_json) ?? {}) as Record<string, unknown>;
  const railJ = parse(c.rail_json) as Record<string, unknown> | null;
  const pre = isObj(p.pre) ? p.pre : {};
  const m = isObj(pre.metrics) ? pre.metrics : {};
  const inputs = isObj(pre.inputs) ? pre.inputs : {};

  const earning = isObj(ev) && (ev as { engineVersion?: unknown }).engineVersion === 'earn-1.0.0';
  out.push(`== cycle ${c.id} @ ${iso(c.ts)}${earning ? ' (EARNING MODE, earn-1.0.0)' : ''}`);
  if (earning) out.push(`  market: mainnet pool-2 R ${f((ev as { R?: unknown }).R, 6)} HBAR/SAUCE (SAUCE ≈ $${f(n((ev as { R?: unknown }).R) !== null ? (n((ev as { R?: unknown }).R) as number) * c.s : null, 6)}), σ24h(R) ${pct((ev as { sigma24hR?: unknown }).sigma24hR, 2)}`);
  out.push(`  market: mainnet pool-9 S $${c.s.toFixed(6)}/HBAR, Chainlink ${c.oracle_s === null ? '—' : `$${c.oracle_s.toFixed(6)}`} (divergence ${f(m.oracleDivergenceBps, 1)} bps, oracle age ${f(m.oracleAgeSec, 0)} s), snapshot age ${f(m.snapshotAgeSec, 1)} s, mirror lag ${f(m.mirrorLagSec, 1)} s, hot ${f(inputs.hotHbar, 2)} HBAR${inputs.paused ? ', PAUSED' : ''}`);
  if (ev && Array.isArray(ev.scores)) {
    out.push(`  engine: σ24h ${pct(ev.sigma24h, 2)} (${ev.confidence}), ${ev.pathMethod ?? '?'} paths; recommendation ${ev.recommendation}; best ${ev.bestId}; buffer ${usd(ev.bufferUsd)} (noise ${usd(ev.noiseUsd, 3)})`);
    out.push(...candidateTable(ev, opts.top ?? 8));
    if (earning) out.push(...earnComponentLines(ev as unknown as EarnLike, opts.top ?? 8));
  } else out.push(`  engine: not run (${String(ev?.error ?? 'no evaluation')})`);

  const trig = isObj(d.trigger) ? d.trigger : {};
  const reasons = Array.isArray(trig.reasons) ? (trig.reasons as unknown[]).join('+') : '';
  const o = isObj(d.output) ? d.output : {};
  out.push(`  triggers: ${reasons || 'none'} → decision step: ${String(d.source)} (${String(d.provider)}/${String(d.model)})`);
  out.push(`  decision: ${String(o.action)} ${String(o.candidateId)} — ${String(o.justification ?? '').slice(0, 400)}`);
  const val = isObj(d.validation) ? d.validation : {};
  if (Array.isArray(val.reasons) && val.reasons.length) out.push(`  validation: ${(val.reasons as unknown[]).map(String).join('; ').slice(0, 300)}`);
  out.push(`  policy: ${String(p.policy)}${p.blockedBy ? ` (blocked by ${String(p.blockedBy)})` : ''}`);
  const preReasons = Array.isArray(pre.reasons) ? (pre.reasons as unknown[]).map(String) : [];
  if (preReasons.length) out.push(`    pre-decision: ${preReasons.join('; ')}`);
  const act = isObj(p.action) ? p.action : null;
  if (act && Array.isArray(act.reasons) && act.reasons.length) out.push(`    executor: ${(act.reasons as unknown[]).map(String).join('; ')}`);
  out.push(`  applied: ${c.action} ${c.chosen}`);
  if (railJ) {
    out.push(`  rail (LIVE TESTNET mirror): ${String(railJ.status)}${Array.isArray(railJ.reasons) && railJ.reasons.length ? ` — ${(railJ.reasons as unknown[]).map(String).join('; ').slice(0, 300)}` : ''}`);
    out.push(...railLines(railJ.rail, '    '));
  }
  const receipt = isObj(d.receipt) ? d.receipt : null;
  if (receipt) {
    const bytes = Buffer.byteLength(JSON.stringify(receipt), 'utf8');
    out.push(`  receipt: policy ${String(receipt.policy)}, ${Array.isArray(receipt.txIds) ? receipt.txIds.length : 0} tx id(s), ~${bytes} bytes, decisionHash ${String(receipt.decisionHash).slice(0, 16)}…, HCS seq ${c.receipt_seq ?? 'not published'}`);
  }
  out.push(`  ${earning ? 'pot' : 'book'} (MAINNET SHADOW, PAPER): NAV ${usd(c.nav_usd)} | hold ${usd(c.hold_nav_usd)} | unmanaged ${usd(c.unmanaged_nav_usd)} | vs hold ${usd(c.nav_usd - c.hold_nav_usd)} | vs unmanaged ${usd(c.nav_usd - c.unmanaged_nav_usd)}`);
  if (earning) {
    const mk = db.prepare('SELECT state_json FROM book_marks WHERE run_id = ? AND ts = ?').get(c.run_id, c.ts) as { state_json: string } | undefined;
    const st = (parse(mk?.state_json) ?? {}) as Record<string, unknown>;
    const mark = isObj(st.mark) ? st.mark : null;
    const book = isObj(st.book) ? st.book : null;
    if (book) {
      const idle = isObj(book.idle) ? book.idle : {};
      const pos = Array.isArray(book.positions) ? (book.positions as unknown[]).filter(isObj) : [];
      const pv = mark && isObj(mark.positions) ? mark.positions : {};
      const posTxt = pos.map((p) => {
        const v = isObj(pv[String(p.pool)]) ? (pv[String(p.pool)] as Record<string, unknown>) : {};
        return `${String(p.pool)} ${p.kind === 'V2' ? `[${f(p.Pa, 6)}, ${f(p.Pb, 6)}]` : `full range${p.staked ? ' + farm' : ''}`} ${usd(v.valueUsd)}${v.inRange === false ? ' OUT OF RANGE' : ''}`;
      });
      out.push(`  pot positions: ${posTxt.join(' | ') || 'none'}; idle ${f(idle.USDC, 2)} USDC + ${f(idle.HBAR, 2)} HBAR${book.stakeIdleHbar ? ' (staked)' : ''} + ${f(idle.SAUCE, 2)} SAUCE`);
    }
    if (mark) {
      const md = isObj(mark.mandate) ? mark.mandate : {};
      out.push(`  attribution (lifetime): fees ${usd(mark.feesUsd)} | incentives ${usd(mark.incentivesUsd)} | staking ${usd(mark.stakingUsd)} | costs ${usd(mark.costsUsd)}; mandate USD share ${pct(md.usdShare)}, SAUCE share ${pct(md.sauceShare)} ${md.ok === false ? 'DRIFT' : 'ok'}`);
    }
    const adj = isObj(d.adjustments) ? d.adjustments : {};
    if (Object.keys(adj).length) out.push(`  adjustments (decision step): ${JSON.stringify(adj)}${d.adjustedEvaluation ? ' → re-scored, decision validated on the adjusted evaluation' : ''}`);
  }
  return out;
}

interface EarnLike {
  holdId: string;
  bestId: string;
  scores: Array<{ candidateId: string; feasible: boolean; score: number; components?: { feesUsd: number; incentivesUsd: number; stakingUsd: number; priceEffectUsd: number }; mandate?: { usdShare: number; sauceShare: number } }>;
}

/** Earning: expected components (USD over the horizon) of HOLD, the best and the top feasible candidates. */
function earnComponentLines(ev: EarnLike, top: number): string[] {
  const rows = [...ev.scores].filter((s) => s.feasible).sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId));
  const pick: EarnLike['scores'] = [];
  for (const id of [ev.holdId, ev.bestId]) {
    const s = ev.scores.find((x) => x.candidateId === id);
    if (s && !pick.includes(s)) pick.push(s);
  }
  for (const s of rows) {
    if (pick.length >= top) break;
    if (!pick.includes(s)) pick.push(s);
  }
  const out = [`    ${'components'.padEnd(26)} ${'fees$'.padStart(8)} ${'incent$'.padStart(8)} ${'staking$'.padStart(8)} ${'price$'.padStart(8)} ${'USD%'.padStart(6)} ${'SAUCE%'.padStart(7)}`];
  for (const s of pick) {
    const c = s.components;
    out.push(
      `    ${s.candidateId.padEnd(26)} ${f(c?.feesUsd, 3).padStart(8)} ${f(c?.incentivesUsd, 3).padStart(8)} ${f(c?.stakingUsd, 3).padStart(8)} ${f(c?.priceEffectUsd, 3).padStart(8)} ${pct(s.mandate?.usdShare, 0).padStart(6)} ${pct(s.mandate?.sauceShare, 0).padStart(7)}`,
    );
  }
  return out;
}
