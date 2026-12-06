// Derived data on top of the contract (src/export/contract.ts). Pure functions, null-tolerant.

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

export function windowOf(index, key) {
  const w = index?.windows?.find((x) => x.key === key);
  if (w) return w;
  if (key === 'live') return { key, title: 'Live (testnet-mirrored)', start: null, end: null, heldOut: false, description: 'The running agent: paper NAV priced on mainnet, executed decisions mirrored on Hedera testnet.' };
  return { key, title: key ?? 'unknown window', start: null, end: null, heldOut: false, description: '' };
}

export function modelOf(index, id) {
  const m = index?.models?.find((x) => x.id === id);
  if (m) return m;
  const engine = /^engine|earn-\d/i.test(id ?? '');
  return { id, label: id ?? 'unknown model', provider: '', decider: engine ? 'engine' : 'agent', priceInPerMTok: null, priceOutPerMTok: null, costNote: null };
}

export const modelLabel = (index, id) => modelOf(index, id).label || id;
export const isEngineRun = (r) => r?.decider === 'engine';
export const isAgentRun = (r) => r?.decider === 'agent';
export const kindLabel = (r) => (r?.kind === 'live' ? 'TESTNET' : 'REPLAY');

/** Session kind for the timeline: forced > rejected > deviated > executed > hold. */
export function sessionKind(s) {
  if (!s) return 'hold';
  if (s.blockedBy || (typeof s.end === 'string' && /^HOLD_/.test(s.end))) return 'forced';
  if ((s.rejected ?? 0) > 0) return 'rejected';
  if (s.deviated) return 'deviated';
  if (s.executed) return 'executed';
  return 'hold';
}

/** Role of a strategy row: self | hold | farmer | unmanaged | engine | static | other. */
export function strategyRole(st, summary) {
  const k = String(st?.key ?? '');
  const txt = `${k} ${st?.label ?? ''}`;
  if (['agent', 'self', 'run'].includes(k) || (summary && (k === summary.runId || k === summary.model))) return 'self';
  if (/farmer/i.test(txt)) return 'farmer';
  if (/unmanaged/i.test(txt)) return 'unmanaged';
  if (/^hold$/i.test(k) || /^hold\b/i.test(st?.label ?? '')) return 'hold';
  if (/static/i.test(txt)) return 'static';
  if (/engine/i.test(txt)) return 'engine';
  return 'other';
}

/** The run's own strategy row (by key, else by matching excess). */
export function selfStrategy(detail) {
  const list = detail?.strategies ?? [];
  const sum = detail?.summary;
  return list.find((x) => strategyRole(x, sum) === 'self') ?? list.find((x) => sum && isNum(x.excessVsHoldUsd) && Math.abs(x.excessVsHoldUsd - sum.excessVsHoldUsd) < 0.01) ?? null;
}

/** dailyCumulative series of a role (farmer / unmanaged / engine / self). */
export function dailyOf(detail, role) {
  const dc = detail?.dailyCumulative;
  if (!dc?.byStrategy) return null;
  const st = (detail.strategies ?? []).find((x) => strategyRole(x, detail.summary) === role);
  if (st && Array.isArray(dc.byStrategy[st.key])) return dc.byStrategy[st.key];
  for (const [k, v] of Object.entries(dc.byStrategy)) if (strategyRole({ key: k, label: k }, detail.summary) === role && Array.isArray(v)) return v;
  return null;
}

export const farmerExcess = (r) => (isNum(r?.excessVsHoldUsd) && isNum(r?.vsFarmerUsd) ? r.excessVsHoldUsd - r.vsFarmerUsd : null);
export const unmanagedExcess = (r) => (isNum(r?.excessVsHoldUsd) && isNum(r?.excessVsUnmanagedUsd) ? r.excessVsHoldUsd - r.excessVsUnmanagedUsd : null);
export const costPerWeek = (r) => (isNum(r?.llmCostUsd) && isNum(r?.days) && r.days > 0 ? (r.llmCostUsd * 7) / r.days : null);

/** Engine-only run on the same window (pass 0 / finished preferred). */
export function engineRunFor(index, windowKey) {
  const c = (index?.runs ?? []).filter((r) => r.window === windowKey && isEngineRun(r));
  c.sort((a, b) => (a.status === 'done' ? 0 : 1) - (b.status === 'done' ? 0 : 1) || (a.pass ?? 0) - (b.pass ?? 0));
  return c[0] ?? null;
}

export const vsEngine = (index, r) => {
  if (!r || isEngineRun(r)) return null;
  const e = engineRunFor(index, r.window);
  return e && isNum(e.excessVsHoldUsd) && isNum(r.excessVsHoldUsd) ? r.excessVsHoldUsd - e.excessVsHoldUsd : null;
};

export function stats(xs) {
  const v = xs.filter(isNum);
  const n = v.length;
  if (!n) return { n: 0, mean: null, sd: null, min: null, max: null };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null;
  return { n, mean, sd, min: Math.min(...v), max: Math.max(...v) };
}

/** Windows that have runs, in index order (plus any unknown window keys at the end). */
export function windowsWithRuns(index) {
  const keys = new Set((index?.runs ?? []).map((r) => r.window));
  const out = (index?.windows ?? []).filter((w) => keys.has(w.key));
  for (const k of keys) if (!out.some((w) => w.key === k)) out.push(windowOf(index, k));
  return out;
}

/** Models with runs on a window: [{ model, runs (sorted by pass) }], engine first. */
export function modelsOnWindow(index, windowKey) {
  const runs = (index?.runs ?? []).filter((r) => r.window === windowKey);
  const by = new Map();
  for (const r of runs) {
    if (!by.has(r.model)) by.set(r.model, []);
    by.get(r.model).push(r);
  }
  const order = (index?.models ?? []).map((m) => m.id);
  return [...by.entries()]
    .map(([model, rs]) => ({ model, runs: rs.sort((a, b) => (a.pass ?? 0) - (b.pass ?? 0)) }))
    .sort((a, b) => {
      const ea = isEngineRun(a.runs[0]) ? 0 : 1;
      const eb = isEngineRun(b.runs[0]) ? 0 : 1;
      if (ea !== eb) return ea - eb;
      const ia = order.indexOf(a.model);
      const ib = order.indexOf(b.model);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
}

/** Risk budget use: share of the budget (0..∞), null when unknown; a negative worst week (a gain) uses 0. */
export function budgetUse(worstPct, budgetPct) {
  if (!isNum(worstPct) || !isNum(budgetPct) || budgetPct <= 0) return null;
  return Math.max(0, worstPct) / budgetPct;
}

/** Count of trigger names over sessions. */
export function triggerCounts(sessions) {
  const m = new Map();
  for (const s of sessions ?? []) for (const t of s.trigger ?? []) m.set(t, (m.get(t) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/** Sum of a nullable field. */
export const sumOf = (xs, f) => xs.reduce((a, x) => a + (isNum(f(x)) ? f(x) : 0), 0);
