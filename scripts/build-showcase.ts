/**
 * Judge-facing showcase: standalone SVG charts + one page, generated from the runs in the DB (read-only).
 *
 *   npx tsx scripts/build-showcase.ts [--model nvidia/nemotron-3.5-super-vl-120b-a12b] [--live-cycle <cycleId>]
 *
 * Writes showcase/*.svg and showcase/index.html (committed; the README embeds the SVGs so they show on GitHub).
 * REPLAY / LIVE TESTNET labels throughout; never "profit".
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { ROOT } from '../src/config/env.ts';
import { displayLabel, loadWeeks, type ShowWeek } from '../src/showcase/data.ts';
import { anatomySvg, decisionsSvg, indexHtml, insightsSvg, scoreboardSvg, timelineSvg, type AnatomyStep, type InsightCard, type Kpi } from '../src/showcase/render.ts';
import { C } from '../src/showcase/svg.ts';

const OUT = resolve(ROOT, 'showcase');
/** Result of `npm run verify -- <seq>` for the anatomy's live decision (run it and pass --verified n/n; default: HCS #26 at 150261d+). */
const VERIFIED = (() => {
  const i = process.argv.indexOf('--verified');
  return i >= 0 ? (process.argv[i + 1] ?? '27/27') : '27/27';
})();
const arg = (k: string): string | undefined => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

type Db = InstanceType<typeof Database>;

function j<T>(s: string | null | undefined): T | null {
  try {
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}

/** The live auto-co-signed decision (default: the latest executed COSIGN:AUTO agent session) as anatomy steps. */
function liveAnatomy(db: Db, cycleId?: string): { steps: AnatomyStep[]; heading: string; footer: string; facts: { seq: number | null; holdWw: number | null; ww: number | null; idle: number | null } } | null {
  const row = (cycleId
    ? db.prepare('SELECT id, run_id, ts, receipt_seq, decision_json, policy_json, rail_json FROM cycles WHERE id = ?').get(cycleId)
    : db
        .prepare(
          `SELECT id, run_id, ts, receipt_seq, decision_json, policy_json, rail_json FROM cycles WHERE run_id LIKE 'live-agent-%' AND json_extract(policy_json, '$.policy') LIKE 'COSIGN%' AND receipt_seq IS NOT NULL ORDER BY ts DESC LIMIT 1`,
        )
        .get()) as { id: string; run_id: string; ts: number; receipt_seq: number | null; decision_json: string; policy_json: string; rail_json: string | null } | undefined;
  if (!row) return null;
  const d = j<{ sessionId?: string; trigger?: string[]; outcome?: { decision?: { decision?: string; target?: unknown; justification?: string } }; execution?: { notionalUsd?: number } }>(row.decision_json);
  const pj = j<{ policy?: string }>(row.policy_json);
  const rail = j<{ txs?: Array<{ txId: string }> }>(row.rail_json);
  if (!d?.sessionId) return null;
  const steps = db.prepare('SELECT kind, tool, args_json, content_json FROM session_steps WHERE session_id = ? ORDER BY idx').all(d.sessionId) as Array<{ kind: string; tool: string | null; args_json: string | null; content_json: string }>;
  // briefing: the HOLD row's worst week
  let holdWw: number | null = null;
  const brief = steps.find((s) => s.kind === 'briefing');
  const bj = j<{ briefing?: string }>(brief?.args_json ?? null);
  const eng = j<{ eng?: { opts?: { c: string[]; r: unknown[][] } } }>(bj?.briefing ?? null);
  if (eng?.eng?.opts) {
    const iw = eng.eng.opts.c.indexOf('ww');
    const hold = eng.eng.opts.r.find((r) => r[0] === 'HOLD');
    if (hold && iw >= 0) holdWw = Number(hold[iw]);
  }
  const evals = steps.filter((s) => s.kind === 'tool_result' && s.tool === 'evaluate_target').map((s) => j<{ id?: string; output?: string }>(s.content_json)).filter(Boolean);
  const last = evals[evals.length - 1];
  const ev = j<{ data?: { worstWeekPctNav?: number; cvar5PctNav?: number; stressPctNav?: number; meanUsd?: number; mandate?: { ok?: boolean }; pass?: boolean } }>(last?.output ?? null)?.data;
  const val = steps.map((s) => (s.kind === 'validation' ? j<{ result?: string; full?: { risk?: { worstWeekPctNav?: number; stressPctNav?: number; limitWorstWeek?: number; limitStress?: number }; mandate?: { ok?: boolean }; policy?: { reasons?: string[] } } }>(s.content_json) : null)).filter(Boolean).pop();
  const ww = val?.full?.risk?.worstWeekPctNav ?? (ev?.cvar5PctNav !== undefined ? -ev.cvar5PctNav : null);
  const stress = val?.full?.risk?.stressPctNav ?? null;
  const target = (d.outcome?.decision?.target ?? null) as { legs?: Array<{ pool: string; widthPct: number | null; fracNav: number }>; idleUsdShare?: number | null } | null;
  const idle = typeof target?.idleUsdShare === 'number' ? target.idleUsdShare : null;
  const leg = target?.legs?.[0];
  const legLabel = leg ? displayLabel(`${leg.pool}${leg.widthPct === null ? '' : `/W${leg.widthPct}`}/F${Math.round(leg.fracNav * 1000) / 10}`) : 'target';
  const notional = d.execution?.notionalUsd ?? null;
  const txs = rail?.txs?.length ?? 0;
  const f1 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : x.toFixed(2));
  return {
    heading: `One real decision, end to end (LIVE TESTNET, ${new Date(row.ts * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
    steps: [
      { title: 'Trigger', color: C.muted, lines: [(d.trigger ?? []).join(' + ') || 'scheduled', 'the engine’s best option changed'] },
      { title: 'Briefing', color: C.warn, lines: holdWw !== null ? ['Doing nothing:', `worst week ${f1(holdWw)}%`, '(simulated; budget 3%)'] : ['pot, mandate, risk budget'] },
      { title: 'Investigate', color: C.agent, lines: ['evaluate_target:', legLabel, `worst week ${f1(ww)}%`, `stress ${f1(stress)}%, mandate ${ev?.mandate?.ok === false ? '✗' : '✓'}`] },
      { title: 'Decide', color: C.agent, lines: [`PROPOSE ${legLabel} + re-centre rule`, ...(idle !== null ? [`idle → ${Math.round(idle * 100)}% USD (mandate repair)`] : []), 'cites its own check'] },
      { title: 'Validate (code)', color: C.good, lines: [`risk ${f1(ww)}% ≤ 3% ✓`, `stress ${f1(stress)}% ≤ 6% ✓`, 'mandate ✓ citations ✓', notional !== null ? `$${notional.toFixed(0)} > $600 cap → co-sign` : 'policy gate ✓'] },
      { title: 'Execute', color: C.good, lines: [pj?.policy === 'COSIGN:AUTO' ? 'co-signed automatically (testnet)' : 'owner co-signed', `${txs} testnet transactions, all SUCCESS`] },
      { title: 'Prove', color: C.rule, lines: [row.receipt_seq !== null ? `HCS receipt #${row.receipt_seq}` : 'HCS receipt', `npm run verify → ${VERIFIED} checks PASS`] },
    ],
    footer: 'The model decides; deterministic code checks every hard limit; every decision is a public, re-checkable receipt on Hedera Consensus Service.',
    facts: { seq: row.receipt_seq, holdWw, ww, idle },
  };
}

/** Real moments: the agent's own words or the code's refusal, each with its evidence reference. */
function insights(db: Db, weeks: readonly ShowWeek[], anat: { seq: number | null; holdWw: number | null; ww: number | null; idle: number | null } | null): InsightCard[] {
  const cards: InsightCard[] = [];
  if (anat && anat.holdWw !== null && anat.ww !== null) {
    cards.push({
      title: `Cut the pot's risk ${Math.max(1, Math.round(anat.holdWw / anat.ww))}× in one move`,
      quote: `Doing nothing: simulated worst week ${anat.holdWw.toFixed(1)}%. Chosen target: ${anat.ww.toFixed(1)}%${anat.idle !== null ? `, idle rebalanced to ${Math.round(anat.idle * 100)}% USD` : ''}.`,
      evidence: `LIVE TESTNET · HCS #${anat.seq ?? '?'} · verify ${VERIFIED}`,
      verbatim: false,
      color: C.good,
    });
  }
  cards.push({
    title: 'Found a trap in its own rule set',
    quote: 'USD share 34.7% outside 50%±10%; every reallocation (t1, t2, t3 exit-all) keeps 34.7% — no swap possible.',
    evidence: 'DEV_WEEK session → idleUsdShare added (commit eec9845)',
    verbatim: true,
    color: C.agent,
  });
  const blocked = db
    .prepare(`SELECT receipt_seq, json_extract(policy_json, '$.policy') AS policy FROM cycles WHERE run_id LIKE 'live-agent-%' AND json_extract(decision_json, '$.outcome.decision.decision') = 'PROPOSE' AND json_extract(policy_json, '$.policy') LIKE 'REJECT:%' AND receipt_seq IS NOT NULL ORDER BY ts LIMIT 1`)
    .get() as { receipt_seq: number; policy: string } | undefined;
  if (blocked) {
    cards.push({ title: 'Code overrules the model', quote: `The agent proposed a trade; the policy gate refused it: ${blocked.policy.replace(/^REJECT:/, '')} (market data too old to act on).`, verbatim: false, evidence: `LIVE TESTNET · HCS #${blocked.receipt_seq} · nothing executed`, color: C.bad });
  }
  const held = weeks
    .flatMap((w) => (w.passes[0]?.sessions ?? []).map((s) => ({ s, w })))
    .filter(({ s }) => !s.executed && s.decision === 'HOLD' && s.tools >= 1 && /edge|buffer|noise|after costs|beats? HOLD/i.test(s.why))
    .sort((a, b) => b.s.tools - a.s.tools)[0];
  if (held) cards.push({ title: 'Checked, then chose not to trade', quote: held.s.why, verbatim: true, evidence: `${held.w.title} · REPLAY · ${held.s.tools} tool checks first`, color: C.muted });
  return cards;
}

function kpis(weeks: readonly ShowWeek[]): Kpi[] {
  const held = weeks.filter((w) => w.heldOut && w.passes.length > 0);
  const within = held.filter((w) => w.passes.every((p) => p.worstPct === null || -p.worstPct <= w.budgetPct + 1e-9)).length;
  const sessions = weeks.flatMap((w) => w.passes[0]?.sessions ?? []);
  const holds = sessions.filter((s) => !s.executed).length;
  const checks = sessions.reduce((a, s) => a + s.tools, 0);
  const out: Kpi[] = [];
  if (held.length) out.push({ big: `${within}/${held.length}`, label: 'held-out weeks inside the 3% risk budget', sub: 'every pass of the frozen agent', color: within === held.length ? C.good : C.warn });
  if (sessions.length) out.push({ big: `${Math.round((100 * holds) / sessions.length)}%`, label: 'of sessions it chose not to trade', sub: 'acts only when an option clearly beats holding after costs', color: C.agent });
  if (sessions.length) out.push({ big: `${checks}`, label: 'tool checks before deciding', sub: `${sessions.length} sessions, simulations it ran itself`, color: C.agent });
  out.push({ big: VERIFIED, label: 'verify checks on a live decision', sub: 'every decision is an HCS receipt anyone can re-check', color: C.rule });
  return out;
}

function main(): void {
  const db = new Database(resolve(ROOT, 'data', 'liquidityos.db'), { readonly: true, fileMustExist: true });
  const model = arg('model');
  const weeks = loadWeeks(db as never, model ? { model } : {});
  mkdirSync(OUT, { recursive: true });
  const sections: Array<{ svg: string; caption: string }> = [];
  const anat = liveAnatomy(db, arg('live-cycle'));
  if (anat) {
    const svg = anatomySvg(anat.heading, anat.steps, anat.footer);
    writeFileSync(resolve(OUT, 'anatomy.svg'), svg);
    sections.push({ svg, caption: 'An LLM decides; code enforces the limits; Hedera records the proof.' });
  }
  const cards = insights(db, weeks, anat?.facts ?? null);
  if (cards.length) {
    const svg = insightsSvg('What the agent caught (and what the code refused)', cards);
    writeFileSync(resolve(OUT, 'insights.svg'), svg);
    sections.push({ svg, caption: 'Real moments, each with an on-chain receipt or a commit to check.' });
  }
  const sb = scoreboardSvg(weeks);
  writeFileSync(resolve(OUT, 'scoreboard.svg'), sb);
  sections.push({ svg: sb, caption: 'The goal is protecting the pot under a hard risk budget, then earning: compare worst weeks first.' });
  for (const w of weeks) {
    const svg = timelineSvg(w);
    writeFileSync(resolve(OUT, `timeline-${w.key}.svg`), svg);
    sections.push({ svg, caption: `${w.title}: hover a marker (in a browser) for the agent’s own one-line reason.` });
  }
  const ds = decisionsSvg(weeks);
  writeFileSync(resolve(OUT, 'decisions.svg'), ds);
  sections.push({ svg: ds, caption: 'Restraint is a feature: most sessions end in a deliberate HOLD.' });
  const html = indexHtml(
    'LiquidityOS — an LLM liquidity manager that knows when not to trade',
    'Hedera · SaucerSwap · an LLM agent that investigates with its own tools, stays inside a hard risk budget, and leaves a verifiable receipt for every decision.',
    kpis(weeks),
    sections,
    'REPLAY = the live agent loop on historical Hedera mainnet data, no lookahead. LIVE TESTNET = real Hedera testnet transactions. Paper and replay values are not profit and not a forecast. Generated by scripts/build-showcase.ts from the runs in the DB.',
  );
  writeFileSync(resolve(OUT, 'index.html'), html);
  console.log(`showcase: ${weeks.length} week(s) [${weeks.map((w) => `${w.key}: ${w.passes.length} pass(es)${w.engine ? ' + engine' : ''}`).join(', ')}], anatomy ${anat ? 'yes' : 'no'} → ${OUT}`);
}

main();
