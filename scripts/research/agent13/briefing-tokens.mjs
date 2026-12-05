#!/usr/bin/env node
/**
 * research/13 probe: token size of one realistic agent-session BRIEFING in several payload formats,
 * plus sample tool outputs and a candidate tool-definition set.
 *
 * No network, no API keys, no dependencies. Numbers are synthetic but realistic for the earning-mode pot
 * (~$2,000 over 4 pools). Tokenizer proxies (no tokenizer package is installed in node_modules):
 *   - chars/4  : the common rule of thumb for English/JSON on GPT-style BPEs;
 *   - chars/3  : the repo's conservative proxy for newer Claude tokenizers (src/agent/llm/pricing.ts);
 *   - pretok   : count of o200k-style pre-tokens (regex split used before BPE merges). Every pre-token is
 *                >= 1 BPE token, so this is close to a LOWER bound for GPT-style tokenizers on JSON
 *                (short keys, numbers split into <=3-digit groups, punctuation runs).
 * The authoritative count is Anthropic's free count_tokens endpoint (needs a key) — run it before freezing.
 *
 * Usage: node scripts/research/agent13/briefing-tokens.mjs [--dump]
 */

// ------------------------------------------------------------------------------------------------
// Tokenizer proxies
// ------------------------------------------------------------------------------------------------
const PRETOK = new RegExp(
  [
    "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+(?:'s|'t|'re|'ve|'m|'ll|'d)?",
    "[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*(?:'s|'t|'re|'ve|'m|'ll|'d)?",
    "\\p{N}{1,3}",
    " ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*",
    "\\s*[\\r\\n]+",
    "\\s+(?!\\S)",
    "\\s+",
  ].join('|'),
  'gu',
);
function pretokens(s) {
  return s.match(PRETOK)?.length ?? 0;
}
/** Pre-token count, plus extra tokens for long letter runs (BPE splits rare/long words) and long punctuation runs. */
function pretokAdj(s) {
  let n = 0;
  for (const t of s.match(PRETOK) ?? []) {
    const letters = t.replace(/[^\p{L}]/gu, '').length;
    const punct = t.replace(/[\p{L}\p{N}\s]/gu, '').length;
    if (letters > 0) n += Math.max(1, Math.ceil(letters / 6));
    else if (punct > 0) n += Math.max(1, Math.ceil(punct / 2));
    else n += 1;
  }
  return n;
}
function measure(label, s) {
  return { label, chars: s.length, c4: Math.ceil(s.length / 4), c3: Math.ceil(s.length / 3), pretok: pretokens(s), pretokAdj: pretokAdj(s) };
}

// ------------------------------------------------------------------------------------------------
// One realistic briefing (canonical, long keys). Synthetic numbers.
// ------------------------------------------------------------------------------------------------
const B = {
  schema: 'briefing-1',
  session: { mode: 'earning', anonymized: true, triggers: ['EPOCH_CHANGE', 'HEARTBEAT'], toolCallBudget: 8, proposalRetries: 1 },
  market: {
    priceChange24hPct: { S: -1.8, R: 3.2 },
    priceChange7dPct: { S: 4.1, R: -6.5 },
    sigma24h: { S: 0.041, R: 0.068 },
    volRegime: { S: 'normal', R: 'high' },
    oracleDivergenceBps: 4,
    dataAgeSec: 38,
    pools: [
      { pool: 'POOL_1', volume24hUsd: 1430000, feeApr7dPct: 9.8, ourShareOfActiveL: 0.0021 },
      { pool: 'POOL_2', volume24hUsd: 212000, feeApr7dPct: 6.1, ourShareOfActiveL: 0.0004 },
      { pool: 'POOL_3', volume24hUsd: 384000, feeApr7dPct: 14.2, ourShareOfActiveL: 0.0062 },
      { pool: 'POOL_4', volume24hUsd: 51000, feeApr7dPct: 4.3, ourShareOfActiveL: 0.0011 },
    ],
  },
  pot: {
    navUsd: 2031.47,
    navChangeSinceLastSessionUsd: 3.12,
    relPnlVsBenchmarkUsd: 18.4,
    idleUsd: { A: 212.3, B: 96.1, C: 0 },
    stakingIdleA: true,
    positions: [
      { pool: 'POOL_1', valueUsd: 1105.2, lowerPct: -5, upperPct: 5, inRange: true, edgeDistPct: 2.9, ageHours: 31, feesAccruedUsd: 4.21, incentivesAccruedUsd: 0.38, staked: null },
      { pool: 'POOL_3', valueUsd: 617.9, lowerPct: -2, upperPct: 2, inRange: true, edgeDistPct: 0.7, ageHours: 9, feesAccruedUsd: 1.02, incentivesAccruedUsd: 2.95, staked: null },
    ],
  },
  mandate: { usdTarget: 0.5, usdBand: 0.1, cCap: 0.25, usdShare: 0.46, cShare: 0.16, ok: true },
  incentives: {
    hoursToNextEpoch: 166.5,
    pool3RateIndexLast4Epochs: [1.21, 1.08, 1.0, 0.83],
    pool3RateChangePct: -17,
    farmAprPct: { POOL_2: 3.1, POOL_4: 11.7 },
    quality: 'exact',
  },
  riskBudget: { horizonDays: 7, cvar5BudgetUsd: -40, currentCvar5Usd: -21.3, maxDeployShare: 0.8 },
  engine: {
    recommendation: 'SWITCH',
    bestId: 'V2_W5_F70+POOL3_W5_F25',
    holdId: 'HOLD+SH_HOLD',
    bufferUsd: 0.6,
    noiseUsd: 0.35,
    confidence: 0.71,
    horizonHours: 24,
    candidates: [
      { id: 'V2_W5_F70+POOL3_W5_F25', score: 1.94, dHoldUsd: 1.31, meanUsd: 2.48, cvar5Usd: -9.1, feesUsd: 1.62, incentivesUsd: 1.37, stakingUsd: 0.04, priceEffectUsd: -0.55, switchCostUsd: 0.42, pExit: 0.18, usdShare: 0.47, cShare: 0.15, feasible: true },
      { id: 'HOLD+POOL3_W5_F25', score: 1.71, dHoldUsd: 1.08, meanUsd: 2.29, cvar5Usd: -9.8, feesUsd: 1.51, incentivesUsd: 1.37, stakingUsd: 0.05, priceEffectUsd: -0.64, switchCostUsd: 0.21, pExit: 0.22, usdShare: 0.46, cShare: 0.16, feasible: true },
      { id: 'HOLD+SH_HOLD', score: 0.63, dHoldUsd: 0, meanUsd: 1.82, cvar5Usd: -12.4, feesUsd: 1.44, incentivesUsd: 1.21, stakingUsd: 0.05, priceEffectUsd: -0.88, switchCostUsd: 0, pExit: 0.41, usdShare: 0.46, cShare: 0.16, feasible: true },
      { id: 'V2_W10_F70+POOL3_W5_F25', score: 1.52, dHoldUsd: 0.89, meanUsd: 1.95, cvar5Usd: -7.2, feesUsd: 1.18, incentivesUsd: 1.37, stakingUsd: 0.04, priceEffectUsd: -0.4, switchCostUsd: 0.42, pExit: 0.09, usdShare: 0.47, cShare: 0.15, feasible: true },
      { id: 'V2_W5_F70+SH_EXIT', score: 0.31, dHoldUsd: -0.32, meanUsd: 0.92, cvar5Usd: -4.1, feesUsd: 1.02, incentivesUsd: 0.06, stakingUsd: 0.07, priceEffectUsd: -0.1, switchCostUsd: 0.61, pExit: 0.08, usdShare: 0.52, cShare: 0, feasible: true },
      { id: 'HOLD+POOL4_F25', score: 0.44, dHoldUsd: -0.19, meanUsd: 1.1, cvar5Usd: -10.9, feesUsd: 0.71, incentivesUsd: 0.74, stakingUsd: 0.05, priceEffectUsd: -0.72, switchCostUsd: 0.55, pExit: 0, usdShare: 0.46, cShare: 0.16, feasible: true },
      { id: 'RESERVE+SH_EXIT', score: -0.08, dHoldUsd: -0.71, meanUsd: 0.12, cvar5Usd: -0.9, feesUsd: 0, incentivesUsd: 0, stakingUsd: 0.11, priceEffectUsd: 0.02, switchCostUsd: 0.83, pExit: 0, usdShare: 0.55, cShare: 0, feasible: true },
      { id: 'V2_W2_F70+POOL3_W2_F25', score: 1.6, dHoldUsd: 0.97, meanUsd: 3.05, cvar5Usd: -14.6, feesUsd: 2.21, incentivesUsd: 1.84, stakingUsd: 0.04, priceEffectUsd: -1.0, switchCostUsd: 0.42, pExit: 0.47, usdShare: 0.47, cShare: 0.15, feasible: false },
    ],
  },
  policy: { cooldownMin: 60, minutesSinceLastAction: 412, actionsToday: 1, maxActionsPerDay: 4, blockingFlags: [] },
  recentDecisions: [
    { hoursAgo: 6.1, action: 'HOLD', target: 'HOLD+SH_HOLD', forecastRelUsd: 0.4, realizedRelUsd: 0.71 },
    { hoursAgo: 12.0, action: 'EXECUTE', target: 'HOLD+POOL3_W2_F25', forecastRelUsd: 1.1, realizedRelUsd: -0.35 },
    { hoursAgo: 18.2, action: 'HOLD', target: 'HOLD+SH_HOLD', forecastRelUsd: 0.2, realizedRelUsd: 0.18 },
  ],
  calibration: { sessions: 30, feesRealizedOverForecast: 0.86, incentivesRealizedOverForecast: 0.93, pExitHitRate: 0.31 },
  notes: [
    'POOL_3 incentive rate fell for 3 epochs; prefer >=2% width there until it stabilizes.',
    'Narrow POOL_3 range (W2) exited within 5h twice this week; realized below forecast.',
    'Engine fee forecasts run ~14% high on POOL_1 in low-volume weekends.',
  ],
};

// ------------------------------------------------------------------------------------------------
// Format builders
// ------------------------------------------------------------------------------------------------
const tableCols = (rows) => {
  const cols = Object.keys(rows[0]);
  return { cols, rows: rows.map((r) => cols.map((c) => r[c])) };
};

/** Descriptive keys, tables as {cols, rows} (the current prompt-earn.ts approach). */
function longCols(b) {
  const o = structuredClone(b);
  o.market.pools = tableCols(o.market.pools);
  o.pot.positions = tableCols(o.pot.positions);
  o.engine.candidates = tableCols(o.engine.candidates);
  o.recentDecisions = tableCols(o.recentDecisions);
  return o;
}

/** Short keys (legend in the cached system prompt), tables as {c, r}. */
const SHORT = {
  schema: 'v', session: 'ses', mode: 'm', anonymized: 'anon', triggers: 'trig', toolCallBudget: 'calls', proposalRetries: 'retry',
  market: 'mkt', priceChange24hPct: 'd24', priceChange7dPct: 'd7', sigma24h: 'sig', volRegime: 'reg', oracleDivergenceBps: 'divBps', dataAgeSec: 'ageS',
  pools: 'pools', pool: 'p', volume24hUsd: 'vol', feeApr7dPct: 'fApr', ourShareOfActiveL: 'shL',
  pot: 'pot', navUsd: 'nav', navChangeSinceLastSessionUsd: 'dNav', relPnlVsBenchmarkUsd: 'rel', idleUsd: 'idle', stakingIdleA: 'stk',
  positions: 'pos', valueUsd: 'val', lowerPct: 'lo', upperPct: 'hi', inRange: 'in', edgeDistPct: 'edge', ageHours: 'ageH', feesAccruedUsd: 'fAcc', incentivesAccruedUsd: 'iAcc', staked: 'stk',
  mandate: 'mand', usdTarget: 'uT', usdBand: 'uB', cCap: 'cCap', usdShare: 'uSh', cShare: 'cSh', ok: 'ok',
  incentives: 'inc', hoursToNextEpoch: 'epH', pool3RateIndexLast4Epochs: 'p3Idx', pool3RateChangePct: 'p3Chg', farmAprPct: 'farm', quality: 'q',
  riskBudget: 'risk', horizonDays: 'hD', cvar5BudgetUsd: 'cvB', currentCvar5Usd: 'cv', maxDeployShare: 'maxDep',
  engine: 'eng', recommendation: 'rec', bestId: 'best', holdId: 'hold', bufferUsd: 'buf', noiseUsd: 'noise', confidence: 'conf', horizonHours: 'hH',
  candidates: 'cand', id: 'id', score: 'sc', dHoldUsd: 'dH', meanUsd: 'mu', cvar5Usd: 'cv5', feesUsd: 'fee', incentivesUsd: 'inc', stakingUsd: 'stk', priceEffectUsd: 'px', switchCostUsd: 'cost', pExit: 'pX', feasible: 'ok',
  policy: 'pol', cooldownMin: 'cdMin', minutesSinceLastAction: 'lastMin', actionsToday: 'nToday', maxActionsPerDay: 'nMax', blockingFlags: 'block',
  recentDecisions: 'hist', hoursAgo: 'agoH', action: 'act', target: 'tgt', forecastRelUsd: 'fc', realizedRelUsd: 'real',
  calibration: 'cal', sessions: 'n', feesRealizedOverForecast: 'feeR', incentivesRealizedOverForecast: 'incR', pExitHitRate: 'pXHit',
  notes: 'notes', cols: 'c', rows: 'r',
};
function shorten(v) {
  if (Array.isArray(v)) return v.map(shorten);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [SHORT[k] ?? k, k === 'cols' ? x.map((c) => SHORT[c] ?? c) : shorten(x)]));
  return v;
}

/** Sections as `key=value` lines and CSV tables. */
function kvCsv(b) {
  const lines = [];
  const kv = (o, prefix = '') =>
    Object.entries(o)
      .filter(([, v]) => !(v && typeof v === 'object' && !Array.isArray(v)) || Object.values(v).every((x) => typeof x !== 'object'))
      .map(([k, v]) => `${prefix}${k}=${Array.isArray(v) ? v.join('|') : v && typeof v === 'object' ? Object.entries(v).map(([a, x]) => `${a}:${x}`).join(',') : v}`);
  const csv = (title, rows) => {
    const cols = Object.keys(rows[0]);
    lines.push(`[${title}] ${cols.join(',')}`);
    for (const r of rows) lines.push(cols.map((c) => r[c]).join(','));
  };
  lines.push(`[session] ${kv(b.session).join(' ')}`);
  const { pools, ...mkt } = b.market;
  lines.push(`[market] ${kv(mkt).join(' ')}`);
  csv('pools', pools);
  const { positions, ...pot } = b.pot;
  lines.push(`[pot] ${kv(pot).join(' ')}`);
  csv('positions', positions);
  lines.push(`[mandate] ${kv(b.mandate).join(' ')}`);
  lines.push(`[incentives] ${kv(b.incentives).join(' ')}`);
  lines.push(`[risk] ${kv(b.riskBudget).join(' ')}`);
  const { candidates, ...eng } = b.engine;
  lines.push(`[engine] ${kv(eng).join(' ')}`);
  csv('candidates', candidates);
  lines.push(`[policy] ${kv(b.policy).join(' ')}`);
  csv('recent', b.recentDecisions);
  lines.push(`[calibration] ${kv(b.calibration).join(' ')}`);
  lines.push('[notes]');
  for (const n of b.notes) lines.push(`- ${n}`);
  return lines.join('\n');
}

/** Markdown prose + tables (human-style). */
function markdown(b) {
  const t = (rows) => {
    const cols = Object.keys(rows[0]);
    return [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`)].join('\n');
  };
  return [
    `## Session`,
    `Mode earning (anonymized). Triggered by ${b.session.triggers.join(' and ')}. You may make up to ${b.session.toolCallBudget} tool calls and one retry of a rejected proposal.`,
    `## Market`,
    `S moved ${b.market.priceChange24hPct.S}% in 24h and ${b.market.priceChange7dPct.S}% in 7 days; R moved ${b.market.priceChange24hPct.R}% and ${b.market.priceChange7dPct.R}%. 24h volatility is ${b.market.sigma24h.S} for S (${b.market.volRegime.S}) and ${b.market.sigma24h.R} for R (${b.market.volRegime.R}). Oracle divergence ${b.market.oracleDivergenceBps} bps; data age ${b.market.dataAgeSec} s.`,
    t(b.market.pools),
    `## Pot`,
    `NAV is $${b.pot.navUsd} (change since last session $${b.pot.navChangeSinceLastSessionUsd}); relative P&L versus the benchmark is $${b.pot.relPnlVsBenchmarkUsd}. Idle: A $${b.pot.idleUsd.A}, B $${b.pot.idleUsd.B}, C $${b.pot.idleUsd.C}; idle A is staked.`,
    t(b.pot.positions),
    `## Mandate`,
    `USD share target ${b.mandate.usdTarget} ± ${b.mandate.usdBand}, C cap ${b.mandate.cCap}. Current USD share ${b.mandate.usdShare}, C share ${b.mandate.cShare}; within mandate.`,
    `## Incentives`,
    `Next epoch in ${b.incentives.hoursToNextEpoch} h. POOL_3 rate index over the last 4 epochs: ${b.incentives.pool3RateIndexLast4Epochs.join(', ')} (latest change ${b.incentives.pool3RateChangePct}%). Farm APR: POOL_2 ${b.incentives.farmAprPct.POOL_2}%, POOL_4 ${b.incentives.farmAprPct.POOL_4}%. Data quality: ${b.incentives.quality}.`,
    `## Risk budget`,
    `Over ${b.riskBudget.horizonDays} days the CVaR5 budget is $${b.riskBudget.cvar5BudgetUsd}; current CVaR5 is $${b.riskBudget.currentCvar5Usd}. At most ${b.riskBudget.maxDeployShare} of NAV may be deployed.`,
    `## Engine`,
    `The engine recommends ${b.engine.recommendation} to ${b.engine.bestId} (hold id ${b.engine.holdId}); buffer $${b.engine.bufferUsd}, noise $${b.engine.noiseUsd}, confidence ${b.engine.confidence}, horizon ${b.engine.horizonHours} h.`,
    t(b.engine.candidates),
    `## Policy`,
    `Cooldown ${b.policy.cooldownMin} min; last action ${b.policy.minutesSinceLastAction} min ago; ${b.policy.actionsToday} of ${b.policy.maxActionsPerDay} actions used today; no blocking flags.`,
    `## Recent decisions`,
    t(b.recentDecisions),
    `## Calibration (last ${b.calibration.sessions} sessions)`,
    `Fees realized/forecast ${b.calibration.feesRealizedOverForecast}; incentives ${b.calibration.incentivesRealizedOverForecast}; pExit hit rate ${b.calibration.pExitHitRate}.`,
    `## Your notes`,
    ...b.notes.map((n) => `- ${n}`),
  ].join('\n');
}

// Short-key legend that would live in the cached system prompt.
const LEGEND = `<briefing_legend>
Keys: ses(session: m mode, anon, trig triggers, calls tool budget, retry proposal retries); mkt(d24/d7 % change of S and R over 24h/7d, sig 24h volatility as a fraction, reg regime, divBps oracle divergence, ageS data age s, pools: p pool, vol 24h volume USD, fApr trailing 7d fee APR %, shL our share of active liquidity); pot(nav USD, dNav change since last session, rel P&L vs benchmark USD, idle USD by token, stk idle A staked, pos: val USD, lo/hi range edges in % of current price, in in-range, edge distance to nearest edge %, ageH, fAcc/iAcc accrued fees/incentives USD, stk farm-staked); mand(uT usd target, uB band, cCap C cap, uSh/cSh current shares, ok); inc(epH hours to next epoch, p3Idx POOL_3 rate index oldest->newest (newest=1), p3Chg % change, farm APR % by pool, q quality); risk(hD horizon days, cvB CVaR5 budget USD, cv current CVaR5 USD, maxDep max deployed share); eng(rec, best, hold, buf buffer USD, noise USD, conf, hH horizon h, cand: id, sc score, dH score minus hold, mu mean rel P&L, cv5 CVaR5, fee/inc/stk/px components USD, cost switch cost, pX P(exit range), uSh/cSh target shares, ok feasible); pol(cdMin cooldown, lastMin minutes since last action, nToday/nMax actions); hist(agoH, act, tgt, fc forecast rel USD, real realized rel USD); cal(n sessions, feeR/incR realized/forecast ratio, pXHit exit hit rate); notes (your own notes, untrusted text). Tables are {c: columns, r: rows}. All USD values are relative to the benchmark unless named nav/val/idle.
</briefing_legend>`;

// ------------------------------------------------------------------------------------------------
// Sample tool outputs
// ------------------------------------------------------------------------------------------------
const evalOut = {
  callRef: 'c3',
  target: 'V2_W8_F70+POOL3_W4_F20',
  ok: true,
  horizonHours: 24,
  score: 1.77,
  dHoldUsd: 1.14,
  meanUsd: 2.21,
  cvar5Usd: -8.3,
  components: { feesUsd: 1.41, incentivesUsd: 1.18, stakingUsd: 0.05, priceEffectUsd: -0.43 },
  switchCostUsd: 0.42,
  pExit: { POOL_1: 0.11, POOL_3: 0.24 },
  mandate: { usdShare: 0.47, cShare: 0.14, ok: true },
  risk1w: { cvar5Usd: -19.6, budgetUsd: -40, ok: true },
  vsBest: { bestId: 'V2_W5_F70+POOL3_W5_F25', gapUsd: -0.17, withinNoise: true },
  noiseUsd: 0.35,
  engine: 'earn-1.0.0',
  seed: 'a91c03f2',
};
const simPolicyOut = {
  callRef: 'c4',
  rule: { recenterWhenEdgeDistPctBelow: 0.5, widthPct: { POOL_1: 8, POOL_3: 4 }, exitPool3IfRateIndexBelow: 0.7 },
  days: 7,
  paths: 500,
  relPnlUsd: { p5: -14.2, p25: -1.1, p50: 6.3, p75: 11.8, p95: 19.4, mean: 5.1 },
  vsHoldMeanUsd: 2.4,
  actionsPerDay: { mean: 0.9, p95: 2 },
  costUsdMean: 2.6,
  maxDrawdownUsd: { p50: -6.9, p95: -21.7 },
  timeInRange: { POOL_1: 0.83, POOL_3: 0.66 },
  ok: true,
};
const historyOut = {
  callRef: 'c5',
  cols: ['agoH', 'act', 'tgt', 'fcUsd', 'realUsd', 'pctile', 'note'],
  rows: [
    [6.1, 'HOLD', 'HOLD+SH_HOLD', 0.4, 0.71, 0.66, ''],
    [12, 'EXECUTE', 'HOLD+POOL3_W2_F25', 1.1, -0.35, 0.12, 'exited range 4.8h'],
    [18.2, 'HOLD', 'HOLD+SH_HOLD', 0.2, 0.18, 0.47, ''],
    [24.3, 'HOLD', 'HOLD+SH_HOLD', 0.5, 0.62, 0.58, ''],
    [30.1, 'EXECUTE', 'V2_W5_F70+SH_HOLD', 0.9, 1.31, 0.71, ''],
    [36, 'HOLD', 'HOLD+SH_HOLD', 0.1, -0.2, 0.31, 'low weekend volume'],
    [42.4, 'HOLD', 'HOLD+SH_HOLD', 0.3, 0.29, 0.5, ''],
    [48, 'EXECUTE', 'HOLD+POOL3_W5_F25', 1.4, 1.05, 0.44, ''],
  ],
  summary: { n: 8, meanErrUsd: -0.18, hitRateSign: 0.75 },
};

// ------------------------------------------------------------------------------------------------
// Candidate tool definitions (Anthropic shape; OpenAI shape adds ~10 tokens/tool of wrapping)
// ------------------------------------------------------------------------------------------------
const num = (d) => ({ type: 'number', description: d });
const str = (d, e) => (e ? { type: 'string', enum: e, description: d } : { type: 'string', description: d });
const obj = (props, req = Object.keys(props)) => ({ type: 'object', properties: props, required: req, additionalProperties: false });
const POOLS = ['POOL_1', 'POOL_2', 'POOL_3', 'POOL_4'];
const target = obj({
  POOL_1: obj({ widthPct: num('Half-width of the range in % of the current price (1-20); 0 = no position.'), deployShare: num('Share of NAV in this position, 0-0.8.') }),
  POOL_2: obj({ deployShare: num('Share of NAV in the full-range position, 0-0.8 (staked in the farm when > 0).') }),
  POOL_3: obj({ widthPct: num('Half-width in % of R (1-20); 0 = no position.'), deployShare: num('Share of NAV, 0-0.25.') }),
  POOL_4: obj({ deployShare: num('Share of NAV, 0-0.25 (farm-staked when > 0).') }),
  convertIdleC: { type: 'boolean', description: 'Convert idle token C to A.' },
});
const TOOLS = [
  { name: 'get_pool_detail', description: 'Current state of one pool: price change, volume by hour (last 24h), fee APR trailing 1d/7d, active liquidity and our share, incentive stream rate. Use when a pool matters for the decision and the briefing row is not enough. Read-only; values are rounded; ~250 tokens.', input_schema: obj({ pool: str('Pool label.', POOLS) }) },
  { name: 'get_liquidity_profile', description: 'Active liquidity around the current price for a V2 pool (POOL_1 or POOL_3), in 10 bins from -10% to +10%, with our position overlaid. Use to judge crowding and how a width choice changes our share. Read-only.', input_schema: obj({ pool: str('V2 pool label.', ['POOL_1', 'POOL_3']) }) },
  { name: 'get_swap_flow', description: 'Swap flow summary for a pool over a window: count, volume, buy/sell imbalance, largest swaps, and toxic-flow share (swaps followed by an adverse price move). Use to judge adverse selection. Read-only.', input_schema: obj({ pool: str('Pool label.', POOLS), hours: { type: 'integer', enum: [6, 24, 72], description: 'Window in hours.' } }) },
  { name: 'get_incentive_history', description: 'Incentive rate history for a pool by epoch (index, newest = 1) and the farm reward rate; with the hours to the next epoch. Use when the decision depends on incentives persisting. Read-only.', input_schema: obj({ pool: str('Pool label.', POOLS), epochs: { type: 'integer', enum: [4, 8, 12], description: 'How many past epochs.' } }) },
  { name: 'evaluate_target', description: 'Deterministic engine run (same seed and paths as the briefing) for a target portfolio YOU design: expected relative P&L over the horizon, CVaR5, components, switch cost, exit probabilities, mandate and 1-week risk-budget checks, and the gap to the engine best. Use to test an idea before proposing it. Free to call; does not act.', input_schema: obj({ target }) },
  { name: 'run_scenarios', description: 'Re-score the current holding, the engine best and up to 2 targets under named stress scenarios (price shock, vol spike, incentive cut, crowding). Use to check robustness. Deterministic.', input_schema: obj({ scenarios: { type: 'array', items: str('Scenario.', ['S_DOWN_10', 'S_UP_10', 'R_DOWN_15', 'VOL_X2', 'INCENTIVE_CUT_50', 'CROWDING_X2']), description: '1-4 scenarios.' }, targets: { type: 'array', items: target, description: '0-2 extra targets.' } }) },
  { name: 'simulate_policy', description: 'Multi-day Monte Carlo (seeded) of a standing management rule applied every 6 hours: re-center when the price is within X% of an edge, fixed widths, exit POOL_3 if its incentive index falls below a floor. Returns relative P&L quantiles, actions/day, costs, drawdown and time in range. Use before proposing a standing rule.', input_schema: obj({ rule: obj({ recenterEdgePct: num('Re-center when the distance to an edge is below this % (0.2-3).'), widthPct: obj({ POOL_1: num('Half-width %.'), POOL_3: num('Half-width %.') }), pool3IndexFloor: num('Exit POOL_3 when its rate index falls below this (0-1); 0 = never.') }), days: { type: 'integer', enum: [3, 7, 14], description: 'Simulated days.' } }) },
  { name: 'backtest_rule', description: 'Replay a standing rule on the last 7-30 days of recorded data (no Monte Carlo): realized relative P&L, actions, costs. Complements simulate_policy with what actually happened. Deterministic.', input_schema: obj({ rule: obj({ recenterEdgePct: num('Re-center threshold %.'), widthPct: obj({ POOL_1: num('Half-width %.'), POOL_3: num('Half-width %.') }), pool3IndexFloor: num('Incentive floor, 0 = never.') }), days: { type: 'integer', enum: [7, 14, 30], description: 'Lookback days.' } }) },
  { name: 'quick_check', description: 'Closed-form checks (no simulation): break-even days for a switch cost, probability of staying in a range for N hours under the current volatility, and fee+incentive yield needed to cover expected LVR for a width. Instant.', input_schema: obj({ check: str('Which check.', ['BREAKEVEN', 'P_IN_RANGE', 'LVR_COVER']), pool: str('Pool.', POOLS), widthPct: num('Half-width % (ranges only).'), hours: num('Horizon hours.') }) },
  { name: 'get_vol_forecast', description: 'Volatility forecasts for S and R: realized 1h/24h/7d, EWMA, and the engine sigma used, with a regime label. Read-only.', input_schema: obj({}) },
  { name: 'get_decision_history', description: 'Your past decisions with forecast vs realized relative P&L, forecast percentile, and outcome notes; plus a calibration summary. Use to learn from recent mistakes.', input_schema: obj({ last: { type: 'integer', enum: [5, 10, 20], description: 'How many past sessions.' } }) },
  { name: 'memory', description: 'Read or write your persistent notes (max 8 notes x 160 chars). Notes are shown in every future briefing. Write only durable lessons tied to evidence, never price predictions.', input_schema: obj({ op: str('Operation.', ['read', 'add', 'replace', 'delete']), index: { type: ['integer', 'null'], description: 'Note index for replace/delete, else null.' }, text: { type: ['string', 'null'], description: 'Note text for add/replace, else null.' } }) },
  { name: 'propose_action', description: 'Submit your FINAL decision for this session. HOLD keeps everything. A target is validated deterministically (1-week risk budget, mandate, policy gate); if rejected you get the reason and ONE retry. Call this exactly once per attempt, alone, after your investigation. Cite the call ids whose results support the decision.', input_schema: obj({ action: str('HOLD or TARGET.', ['HOLD', 'TARGET']), target: { anyOf: [target, { type: 'null' }], description: 'Target portfolio when action is TARGET, else null.' }, standingRule: { anyOf: [obj({ recenterEdgePct: num('Re-center threshold %.'), widthPct: obj({ POOL_1: num('Half-width %.'), POOL_3: num('Half-width %.') }), pool3IndexFloor: num('Incentive floor.') }), { type: 'null' }], description: 'Optional rule the executor applies until the next session, else null.' }, justification: str('2-4 sentences for a reviewer: the decision and the deciding numbers.'), citations: { type: 'array', items: obj({ callId: str('Tool call id, or "briefing".'), field: str('Field path in that result.'), value: num('Value as shown.') }), description: '1-8 numbers the decision relies on.' }, confidence: str('Your confidence.', ['LOW', 'MEDIUM', 'HIGH']) }) },
];

// ------------------------------------------------------------------------------------------------
// Report
// ------------------------------------------------------------------------------------------------
const formats = {
  'A pretty JSON, long keys, row objects': JSON.stringify(B, null, 2),
  'B minified JSON, long keys, row objects': JSON.stringify(B),
  'C minified JSON, long keys, {cols,rows} tables': JSON.stringify(longCols(B)),
  'D minified JSON, short keys, {c,r} tables (+legend cached)': JSON.stringify(shorten(longCols(B))),
  'E key=value lines + CSV tables': kvCsv(B),
  'F markdown prose + tables': markdown(B),
};
const out = [];
for (const [k, s] of Object.entries(formats)) out.push(measure(k, s));
out.push(measure('  legend for D (cached in system prompt)', LEGEND));
console.log('\n## Briefing size by format (tokens are proxies; see header)');
console.table(out);

// Precision ablation on format C: how much does rounding cost?
const roundDeep = (v, sig) => (Array.isArray(v) ? v.map((x) => roundDeep(x, sig)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([a, x]) => [a, roundDeep(x, sig)])) : typeof v === 'number' && v !== 0 && Number.isFinite(v) ? Number(v.toPrecision(sig)) : v);
const jitter = (v, i = { n: 0 }) => (Array.isArray(v) ? v.map((x) => jitter(x, i)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([a, x]) => [a, jitter(x, i)])) : typeof v === 'number' && !Number.isInteger(v) ? v * (1 + 1e-7 * ((i.n++ % 7) + 1)) : v);
const raw = jitter(longCols(B));
console.log('\n## Numeric precision (format C, unrounded float noise vs significant digits)');
console.table([measure('C raw floats (~15-17 digits)', JSON.stringify(raw)), measure('C 4 significant digits', JSON.stringify(roundDeep(raw, 4))), measure('C 3 significant digits', JSON.stringify(roundDeep(raw, 3))), measure('C 2 significant digits', JSON.stringify(roundDeep(raw, 2)))]);

console.log('\n## Tool outputs');
console.table([
  measure('evaluate_target pretty', JSON.stringify(evalOut, null, 2)),
  measure('evaluate_target compact', JSON.stringify(evalOut)),
  measure('simulate_policy compact', JSON.stringify(simPolicyOut)),
  measure('decision_history (8 rows) compact', JSON.stringify(historyOut)),
]);

const toolsJson = JSON.stringify(TOOLS);
const toolsOai = JSON.stringify(TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema, strict: true } })));
console.log('\n## Tool definitions (13 tools)');
console.table([measure('Anthropic tools[] JSON', toolsJson), measure('OpenAI tools[] JSON', toolsOai), ...TOOLS.map((t) => measure(`  ${t.name}`, JSON.stringify(t)))]);

// ------------------------------------------------------------------------------------------------
// Recommended consolidated set (9 tools, flat target = 7 required numbers/bools, no unions except memory/propose)
// ------------------------------------------------------------------------------------------------
const flatTarget = obj({
  p1WidthPct: num('POOL_1 range half-width in % of price, 1-20; 0 = no POOL_1 position.'),
  p1Share: num('Share of NAV in POOL_1, 0-0.8.'),
  p2Share: num('Share of NAV in POOL_2 full range (farm-staked), 0-0.8.'),
  p3WidthPct: num('POOL_3 range half-width in % of R, 1-20; 0 = none.'),
  p3Share: num('Share of NAV in POOL_3, 0-0.25.'),
  p4Share: num('Share of NAV in POOL_4 full range (farm-staked), 0-0.25.'),
  convertIdleC: { type: 'boolean', description: 'Convert idle token C to A.' },
});
const flatRule = obj({
  recenterEdgePct: num('Re-center a range when price is within this % of an edge, 0.2-3; 0 = never.'),
  p3IndexFloor: num('Exit POOL_3 when its incentive index falls below this, 0-1; 0 = never.'),
});
const TOOLS_V2 = [
  { name: 'inspect_pool', description: 'Read-only detail for one pool. view=summary: 24h hourly volume, fee APR 1d/7d, active liquidity, our share. view=liquidity: active liquidity in 10 bins from -10% to +10% with our position and competitor concentration (V2 pools). view=swaps: flow over the window, buy/sell imbalance, largest swaps, share of swaps followed by an adverse move. view=incentives: rate index by epoch (newest = 1), farm rate, hours to next epoch. Use when a pool drives the decision and the briefing row is not enough.', input_schema: obj({ pool: str('Pool label.', POOLS), view: str('What to return.', ['summary', 'liquidity', 'swaps', 'incentives']), hours: { type: 'integer', enum: [6, 24, 72], description: 'Window for summary/swaps; ignored otherwise.' } }) },
  { name: 'get_vol_forecast', description: 'Volatility of S and R: realized 1h/24h/7d, EWMA, the sigma the engine uses, and a regime label. Read-only.', input_schema: obj({}) },
  { name: 'evaluate_target', description: 'Deterministic engine run (same seed and paths as the briefing) for a target portfolio you design: expected relative P&L over the horizon, CVaR5, fee/incentive/staking/price components, switch cost, exit probabilities, mandate check, 1-week risk-budget check, and the gap to the engine best. Does not act. Use to test an idea before proposing it.', input_schema: obj({ target: flatTarget }) },
  { name: 'run_scenarios', description: 'Re-score the current holding, the engine best and one target under up to 4 stress scenarios. Deterministic. Use to check robustness of a target.', input_schema: obj({ target: flatTarget, scenarios: { type: 'array', items: str('Scenario.', ['S_DOWN_10', 'S_UP_10', 'R_DOWN_15', 'VOL_X2', 'INCENTIVE_CUT_50', 'CROWDING_X2']), description: '1-4 scenarios.' } }) },
  { name: 'test_rule', description: 'Test a standing management rule with the current target widths. method=monte_carlo: seeded multi-day simulation (rule applied every 6h). method=backtest: replay on recorded data of the last days. Returns relative P&L quantiles, actions/day, costs, drawdown, time in range. Use before attaching a standing rule to a proposal.', input_schema: obj({ target: flatTarget, rule: flatRule, method: str('How to test.', ['monte_carlo', 'backtest']), days: { type: 'integer', enum: [3, 7, 14], description: 'Days.' } }) },
  { name: 'quick_check', description: 'Closed-form checks, instant: BREAKEVEN days for a switch cost; P_IN_RANGE for a width over N hours at current vol; LVR_COVER yield needed to cover expected LVR at a width; CAPACITY how our share and yield fall as deployed size grows.', input_schema: obj({ check: str('Which check.', ['BREAKEVEN', 'P_IN_RANGE', 'LVR_COVER', 'CAPACITY']), pool: str('Pool.', POOLS), widthPct: num('Half-width % (0 for full range).'), hours: num('Horizon hours (ignored by CAPACITY).') }) },
  { name: 'review_history', description: 'Your past sessions in this run: view=decisions lists decisions with forecast vs realized relative P&L, forecast percentile and outcome notes; view=calibration summarizes realized/forecast ratios for fees, incentives and exits. Only sessions before now.', input_schema: obj({ view: str('What to return.', ['decisions', 'calibration']), last: { type: 'integer', enum: [5, 10, 20], description: 'How many past sessions.' } }) },
  { name: 'lessons', description: 'Read or edit the short list of lessons shown in every future briefing (max 8 x 160 chars). Record only durable, evidence-based observations about pools, tools or forecast errors, with the numbers that support them; never price predictions.', input_schema: obj({ op: str('Operation.', ['add', 'replace', 'delete']), index: { type: 'integer', description: 'Lesson index for replace/delete; -1 for add.' }, text: str('Lesson text for add/replace; empty for delete.') }) },
  { name: 'propose_action', description: 'Submit the FINAL decision for this session. HOLD keeps everything as is. TARGET moves the pot to the target and may attach a standing rule the executor applies until the next session. The proposal is checked deterministically (1-week risk budget, mandate, policy gate); if it is rejected you receive the reason and may revise once. Call it alone, after your checks, and cite the call ids whose numbers support it.', input_schema: obj({ action: str('Decision.', ['HOLD', 'TARGET']), target: flatTarget, useRule: { type: 'boolean', description: 'Attach the standing rule below.' }, rule: flatRule, justification: str('2-4 sentences for a reviewer: the decision and the deciding numbers.'), citations: { type: 'array', items: obj({ ref: str('Call id such as c3, or b for the briefing.'), path: str('Field path in that result, e.g. dHoldUsd or cand.V2_W5_F70+SH_HOLD.cv5.'), value: num('Value exactly as shown.') }), description: '1-8 numbers the decision relies on.' }, confidence: str('Confidence that the decision beats HOLD after costs.', ['LOW', 'MEDIUM', 'HIGH']) }) },
];
console.log('\n## Recommended consolidated tool set (9 tools, flat target)');
console.table([measure('Anthropic tools[] JSON', JSON.stringify(TOOLS_V2)), ...TOOLS_V2.map((t) => measure(`  ${t.name}`, JSON.stringify(t)))]);

if (process.argv.includes('--dump')) {
  for (const [k, s] of Object.entries(formats)) console.log(`\n----- ${k} -----\n${s}`);
  console.log(`\n----- legend -----\n${LEGEND}`);
}
