// Facts for the landing page, computed from data/index.json (and one live run file). Pure functions, null-tolerant.
import { costPerWeek, engineRunFor, farmerExcess, isAgentRun, isEngineRun, modelOf, modelsOnWindow, stats, unmanagedExcess, windowsWithRuns } from '../model.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const firstNum = (xs) => xs.find(isNum) ?? null;
const maxOf = (xs) => {
  const v = xs.filter(isNum);
  return v.length ? Math.max(...v) : null;
};

const WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty'];
export const numberWord = (n) => WORDS[n] ?? String(n);

/** "30/30" → { pass: 30, total: 30 } */
export function parseVerified(v) {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(v ?? '').trim());
  return m ? { pass: Number(m[1]), total: Number(m[2]), text: `${m[1]}/${m[2]}` } : null;
}

/** Per-model summary on one window: mean excess of its passes, worst week, cost. */
function groupSummary(index, g) {
  const st = stats(g.runs.map((r) => r.excessVsHoldUsd));
  return {
    model: g.model,
    label: modelOf(index, g.model).label,
    engine: isEngineRun(g.runs[0]),
    agent: isAgentRun(g.runs[0]),
    runs: g.runs,
    mean: st.mean,
    worst: maxOf(g.runs.map((r) => r.worstWeekPct)),
    cost: stats(g.runs.map(costPerWeek)).mean,
  };
}

export function landingFacts(index) {
  const wins = windowsWithRuns(index).filter((w) => w.key !== 'live');
  const held = wins.filter((w) => w.heldOut);
  const dur = (w) => (isNum(w.end) && isNum(w.start) ? w.end - w.start : 0);
  const long = [...held].sort((a, b) => dur(b) - dur(a))[0] ?? null;
  const weeks = long ? Math.round(dur(long) / (7 * 86400)) : null;

  const longGroups = long ? modelsOnWindow(index, long.key).map((g) => groupSummary(index, g)) : [];
  const longRuns = longGroups.flatMap((g) => g.runs);
  const engine = longGroups.find((g) => g.engine) ?? null;
  const agents = longGroups.filter((g) => g.agent && isNum(g.mean)).sort((a, b) => b.mean - a.mean);
  const best = agents[0] ?? null;
  const budget = firstNum(longRuns.map((r) => r.riskBudgetPct)) ?? firstNum(index.runs.map((r) => r.riskBudgetPct)) ?? 3;
  const farmer = firstNum(longRuns.map(farmerExcess));
  const passive = firstNum(longRuns.map(unmanagedExcess));
  const worstAi = maxOf(agents.map((a) => a.worst));

  // live evidence
  const live = index.live ?? null;
  const receipts = [...(live?.receipts ?? [])].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  const verified = receipts.find((r) => parseVerified(r.verified)) ?? null;
  const latest = receipts[0] ?? null;

  // the bad week: the non-held-out window where the engine lost the most
  const devs = wins
    .filter((w) => !w.heldOut)
    .map((w) => ({ w, e: engineRunFor(index, w.key) }))
    .filter((x) => x.e && isNum(x.e.excessVsHoldUsd))
    .sort((a, b) => a.e.excessVsHoldUsd - b.e.excessVsHoldUsd);
  const bad = devs[0]?.w ?? null;
  const badGroups = bad ? modelsOnWindow(index, bad.key).map((g) => groupSummary(index, g)) : [];

  return {
    held,
    long,
    weeks,
    longGroups,
    engine,
    agents,
    best,
    budget,
    farmer,
    passive,
    worstAi,
    live,
    receipts,
    verified,
    verifiedChecks: parseVerified(verified?.verified),
    latest,
    bad,
    badGroups,
    heldGroups: held.map((w) => ({ w, groups: modelsOnWindow(index, w.key).map((g) => groupSummary(index, g)) })),
  };
}

/** "SAUCE/HBAR V2 ±0.6% 15% + re-centre rule" → { pool: 'SAUCE/HBAR', version: 'V2', width: 0.6, frac: 15, rule: true } */
export function parseTarget(str) {
  const m = /^(.*?)\s+±([\d.]+)%\s+(\d+(?:\.\d+)?)%/.exec(String(str ?? ''));
  if (!m) return null;
  const pool = m[1].replace(/\s+V\d+$/i, '');
  return { pool, width: Number(m[2]), frac: Number(m[3]), rule: /re-?cent/i.test(str) };
}

/**
 * The story of one live decision: the executed session behind the latest verified receipt. Numbers are read from the
 * session (chosen / engine / why); the defaults are the documented values of receipt #44 when a field can't be read.
 */
export function decisionStory(index, facts, detail) {
  const rc = facts.verified;
  const sessions = detail?.sessions ?? [];
  let s = rc ? sessions.find((x) => x.t === rc.ts) : null;
  if (!s && rc) s = [...sessions].filter((x) => x.executed).sort((a, b) => Math.abs(a.t - rc.ts) - Math.abs(b.t - rc.ts))[0] ?? null;
  if (!s) s = sessions.find((x) => x.executed && x.deviated) ?? null;
  const why = s?.why ?? '';
  const ww = [...why.matchAll(/worst week\s*([\d.]+)/gi)].map((m) => Number(m[1])).filter(isNum);
  const stop = /(\d+(?:\.\d+)?)%\s*stop-?loss/i.exec(why);
  const chosen = parseTarget(s?.chosen) ?? { pool: 'SAUCE/HBAR', width: 0.6, frac: 15, rule: true };
  const engine = parseTarget(s?.engine) ?? { pool: 'SAUCE/HBAR', width: 0.6, frac: 10, rule: true };
  const run = detail?.summary ?? index.runs.find((r) => r.runId === rc?.runId) ?? null;
  return {
    found: Boolean(s),
    runId: run?.runId ?? rc?.runId ?? null,
    sessionIndex: s ? sessions.indexOf(s) : null,
    t: s?.t ?? rc?.ts ?? null,
    model: run?.model ?? 'claude-opus-5-5',
    situationWorst: ww.length >= 2 ? ww[0] : 20,
    proposalWorst: ww.length >= 2 ? ww[1] : 1.8,
    stopLoss: stop ? Number(stop[1]) : 1,
    chosen,
    engine,
    chosenText: s?.chosen ?? 'SAUCE/HBAR V2 ±0.6% 15% + re-centre rule',
    engineText: s?.engine ?? 'SAUCE/HBAR V2 ±0.6% 10% + re-centre rule',
    deviated: s ? Boolean(s.deviated) : true,
    why: why || null,
    receipt: rc?.seq ?? 44,
    checks: facts.verifiedChecks?.text ?? '30/30',
    txIds: rc?.txIds ?? [],
  };
}
