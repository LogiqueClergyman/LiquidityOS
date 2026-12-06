// Overview (landing): pitch, held-out headline cards, how it decides, why it is smart.
import { gauge, hbars } from '../charts.js';
import { loadRun } from '../data.js';
import { chip, ext, h } from '../dom.js';
import { DASH, compact, dateRange, days, int, money, pct, share, signCls, usd } from '../fmt.js';
import { DEFAULT_TOPIC, REPO_URL, accountUrl, compareHref, runHref, topicUrl, txUrl } from '../links.js';
import { costPerWeek, farmerExcess, isAgentRun, isEngineRun, modelLabel, modelOf, modelsOnWindow, stats, unmanagedExcess, vsEngine, windowsWithRuns } from '../model.js';
import { COLORS, modelColor } from '../theme.js';
import { kpi, sectionHead, windowExcessChart } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const firstNum = (xs) => xs.find(isNum) ?? null;

export async function render(root, ctx) {
  const { index } = ctx;
  const charts = [];
  const wins = windowsWithRuns(index);
  const held = wins.filter((w) => w.heldOut);
  const weekly = (w) => {
    const r = index.runs.find((x) => x.window === w.key);
    return r && r.days <= 10;
  };
  const heroWin = held.find((w) => weekly(w) && modelsOnWindow(index, w.key).length >= 2) ?? held[0] ?? wins[0];

  // ── hero ──
  const heroChart = h('div', { class: 'chart' });
  const topic = index.live?.hcsTopic ?? DEFAULT_TOPIC;
  root.append(
    h(
      'section',
      { class: 'hero' },
      h(
        'div',
        { class: 'hero-text' },
        h('div', { class: 'eyebrow' }, 'ETHGlobal Agentic Markets · Hedera “Smartest DeFi Agent”'),
        h('h1', null, 'An LLM agent that runs a liquidity pot on Hedera — and proves every move.'),
        h(
          'p',
          { class: 'lede' },
          'LiquidityOS manages a $2,000 paper pot of HBAR / USDC / SAUCE across four SaucerSwap pools. The LLM decides — ',
          h('b', null, 'HOLD'),
          ', or ',
          h('b', null, 'PROPOSE'),
          ' a pool, range width, size and re-centre rule. A deterministic engine checks every proposal against a weekly risk budget and the mandate. Every executed decision is mirrored on Hedera testnet with an HCS receipt anyone can verify.',
        ),
        h('div', { class: 'hero-links' }, h('a', { class: 'btn primary', href: heroWin ? compareHref() : '#/runs' }, 'Compare models →'), h('a', { class: 'btn', href: '#/runs' }, 'Explore a run'), ext(REPO_URL, 'GitHub', 'btn ghost'), ext(topicUrl(topic, index.live?.explorerBase), `HCS topic ${topic}`, 'btn ghost')),
        h('p', { class: 'label-key' }, chip('REPLAY', 'replay'), ' simulated on historical mainnet data with the live agent loop, no lookahead · ', chip('TESTNET', 'testnet'), ' real Hedera testnet transactions · never profit'),
      ),
      h(
        'div',
        { class: 'hero-card panel' },
        h('header', { class: 'panel-head' }, h('h3', null, heroWin ? `${heroWin.title}: every decider on the same week` : 'Excess vs hold'), heroWin ? h('span', { class: 'muted small' }, `${dateRange(heroWin.start, heroWin.end)} · excess vs hold (USD)`) : null),
        h('div', { class: 'panel-body' }, heroChart),
      ),
    ),
  );

  // ── KPI strip ──
  const heldKeys = new Set(held.map((w) => w.key));
  const heldRuns = index.runs.filter((r) => heldKeys.has(r.window) && r.kind !== 'live');
  const heldAgent = heldRuns.filter(isAgentRun);
  const decided = heldRuns.filter((r) => isAgentRun(r) || isEngineRun(r));
  const withWorst = decided.filter((r) => isNum(r.worstWeekPct) && isNum(r.riskBudgetPct));
  const inside = withWorst.filter((r) => r.worstWeekPct <= r.riskBudgetPct);
  const sess = heldAgent.reduce((a, r) => a + (r.sessions ?? 0), 0);
  const exec = heldAgent.reduce((a, r) => a + (r.executed ?? 0), 0);
  const models = new Set(heldAgent.map((r) => r.model));
  const cpw = [...models].map((m) => ({ m, c: stats(heldAgent.filter((r) => r.model === m).map(costPerWeek)).mean }));
  const receipts = index.live?.receipts?.length ?? 0;
  root.append(
    h(
      'div',
      { class: 'kpis' },
      kpi('Held-out LLM runs', int(heldAgent.length), `${models.size} model${models.size === 1 ? '' : 's'} · ${held.length} held-out window${held.length === 1 ? '' : 's'}`),
      kpi('Inside the weekly risk budget', withWorst.length ? `${inside.length}/${withWorst.length}` : DASH, withWorst.length ? (Math.max(...withWorst.map((r) => r.worstWeekPct)) <= 0 ? `no losing week (budget: loss ≤ ${pct(withWorst[0].riskBudgetPct, 0)})` : `worst weekly loss ${pct(Math.max(...withWorst.map((r) => r.worstWeekPct)))} vs ${pct(withWorst[0].riskBudgetPct, 0)} budget`) : 'no data', inside.length === withWorst.length && withWorst.length ? 'good' : ''),
      kpi('LLM sessions (held-out)', int(sess), sess ? `${int(exec)} executed moves · ${share(exec / sess)} acted` : null),
      kpi(
        'Max LLM cost per week',
        cpw.length ? money(Math.max(...cpw.map((x) => x.c ?? 0))) : DASH,
        cpw.map((x) => `${modelLabel(index, x.m)} ${x.c === 0 && modelOf(index, x.m).costNote ? modelOf(index, x.m).costNote : money(x.c)}`).join(' · ') || null,
      ),
      kpi('Testnet HCS receipts', receipts ? int(receipts) : DASH, receipts ? `topic ${topic}` : 'live evidence not exported'),
    ),
  );

  // ── held-out headline cards ──
  root.append(sectionHead('Held-out results', 'Windows never used for tuning. Excess = NAV − value of the initial tokens held untouched (REPLAY, USD).', h('a', { href: compareHref() }, 'All windows & passes →')));
  const cards = h('div', { class: 'cards' });
  for (const w of held.length ? held : wins) cards.append(windowCard(ctx, w));
  const lc = liveCard(ctx);
  if (lc) cards.append(lc);
  if (!wins.length) cards.append(h('div', { class: 'empty' }, 'No runs in the data yet.'));
  root.append(cards);

  // ── how it decides ──
  root.append(sectionHead('How it decides', 'The LLM is the decision-maker; the engine is its calculator and validator. Hard limits cannot be overridden.'));
  root.append(pipeline(topic));

  // ── why this is smart ──
  root.append(sectionHead('Why this is smart', 'Derived from the held-out sessions in the data (REPLAY).'));
  const smart = h('div', { class: 'smart-grid' }, h('div', { class: 'empty' }, 'Reading sessions…'));
  root.append(smart);

  if (heroWin) {
    windowExcessChart(heroChart, ctx, heroWin.key, { height: 270 })
      .then((c) => {
        if (!c) return;
        if (ctx.alive()) charts.push(c);
        else c.destroy();
      })
      .catch(() => heroChart.append(h('div', { class: 'empty' }, 'Could not load the run series.')));
  } else heroChart.append(h('div', { class: 'empty' }, 'No runs yet.'));

  smartFacts(ctx, heldAgent, decided).then((items) => {
    if (!ctx.alive()) return;
    smart.replaceChildren(...items);
  });

  return () => charts.forEach((c) => c.destroy());
}

// ───────────────────────────── window card ─────────────────────────────

function windowCard(ctx, w) {
  const { index } = ctx;
  const groups = modelsOnWindow(index, w.key);
  const all = groups.flatMap((g) => g.runs);
  const farmer = firstNum(all.map(farmerExcess));
  const unmanaged = firstNum(all.map(unmanagedExcess));
  const budget = firstNum(all.map((r) => r.riskBudgetPct)) ?? 3;
  const rows = groups.map((g) => {
    const st = stats(g.runs.map((r) => r.excessVsHoldUsd));
    const multi = g.runs.length > 1;
    return {
      label: modelLabel(index, g.model),
      sub: multi ? `mean of ${g.runs.length} passes` : isEngineRun(g.runs[0]) ? 'no LLM' : null,
      value: st.mean,
      dots: multi ? g.runs.map((r) => r.excessVsHoldUsd) : null,
      err: multi && isNum(st.sd) ? [st.mean - st.sd, st.mean + st.sd] : null,
      color: modelColor(g.model, index),
      href: runHref(g.runs[0].runId),
      title: multi ? `passes: ${g.runs.map((r) => usd(r.excessVsHoldUsd)).join(', ')} · sd ${money(st.sd)}` : null,
    };
  });
  if (isNum(farmer)) rows.push({ label: 'Naive farmer', sub: 'baseline', value: farmer, color: COLORS.farmer, dashed: true });
  if (isNum(unmanaged)) rows.push({ label: 'Unmanaged LP', sub: 'baseline', value: unmanaged, color: COLORS.unmanaged, dashed: true });

  const table = h(
    'table',
    { class: 'mini-table' },
    h('thead', null, h('tr', null, h('th', null, 'Decider'), h('th', { class: 'num' }, 'vs engine'), h('th', { class: 'num' }, 'vs farmer'), h('th', null, `Worst week vs ${pct(budget, 0)} budget`), h('th', { class: 'num' }, 'LLM $/week'))),
    h(
      'tbody',
      null,
      groups.map((g) => {
        const eng = isEngineRun(g.runs[0]);
        const ve = stats(g.runs.map((r) => vsEngine(index, r))).mean;
        const vf = stats(g.runs.map((r) => r.vsFarmerUsd)).mean;
        const worst = g.runs.map((r) => r.worstWeekPct).filter(isNum);
        const cost = stats(g.runs.map(costPerWeek)).mean;
        const m = modelOf(index, g.model);
        return h(
          'tr',
          null,
          h('td', null, h('a', { href: runHref(g.runs[0].runId), class: 'model-link' }, h('i', { class: 'sw', style: `--c:${modelColor(g.model, index)}` }), m.label)),
          h('td', { class: `num ${signCls(ve)}` }, eng ? h('span', { class: 'muted' }, 'reference') : usd(ve)),
          h('td', { class: `num ${signCls(vf)}` }, usd(vf)),
          h('td', null, gauge(worst.length ? Math.max(...worst) : null, budget, { compact: true })),
          h('td', { class: 'num' }, eng ? h('span', { class: 'muted' }, 'no LLM') : cost === 0 && m.costNote ? h('span', { title: m.costNote }, '$0 ', h('small', { class: 'muted' }, m.costNote.replace(/^\$0\s*/, '').replace(/^\((.*)\)$/, '$1').replace(/ credits$/, ''))) : money(cost)),
        );
      }),
    ),
  );
  const runsN = all.length;
  return h(
    'article',
    { class: 'panel wcard' },
    h(
      'header',
      { class: 'panel-head' },
      h('div', null, h('h3', null, w.title), h('div', { class: 'muted small' }, `${dateRange(w.start, w.end)} · ${days(all[0]?.days)} · ${runsN} run${runsN === 1 ? '' : 's'}`)),
      h('div', { class: 'chips' }, w.heldOut ? chip('held-out', 'held') : chip('development', 'dev'), chip('REPLAY', 'replay')),
    ),
    h('div', { class: 'panel-body' }, h('div', { class: 'card-sub' }, 'Excess vs hold'), hbars(rows, { labelWidth: 150 }), table, h('a', { class: 'card-link', href: compareHref(w.key) }, 'Compare this window →')),
  );
}

// ───────────────────────────── live card ─────────────────────────────

function liveCard(ctx) {
  const { index } = ctx;
  const L = index.live;
  const lr = index.runs.find((r) => r.kind === 'live');
  if (!L && !lr) return null;
  const topic = L?.hcsTopic ?? DEFAULT_TOPIC;
  const stat = (label, value, cls = '') => h('div', { class: `st ${cls}`.trim() }, h('span', null, label), h('b', null, value));
  return h(
    'article',
    { class: 'panel wcard live-card' },
    h(
      'header',
      { class: 'panel-head' },
      h('div', null, h('h3', null, 'Live on Hedera testnet'), h('div', { class: 'muted small' }, lr ? `${modelLabel(index, lr.model)} · ${dateRange(lr.start, lr.end)} · ${lr.status}` : 'testnet evidence')),
      h('div', { class: 'chips' }, chip('TESTNET', 'testnet'), lr?.status === 'running' ? chip('● running', 'live') : null),
    ),
    h(
      'div',
      { class: 'panel-body' },
      lr
        ? h(
            'div',
            { class: 'stat-grid' },
            stat('Excess vs hold (paper)', h('span', { class: signCls(lr.excessVsHoldUsd) }, usd(lr.excessVsHoldUsd))),
            stat('Sessions', int(lr.sessions)),
            stat('Executed moves', int(lr.executed)),
            stat('LLM cost', money(lr.llmCostUsd)),
          )
        : null,
      L?.receipts?.length
        ? [
            h('div', { class: 'card-sub', style: 'margin-top:14px' }, 'Latest HCS receipts'),
            h(
              'ul',
              { class: 'receipts compact' },
              L.receipts.slice(0, 3).map((r) =>
                h(
                  'li',
                  null,
                  h('div', { class: 'rc-top' }, h('span', { class: 'mono rc-seq' }, `#${r.seq ?? '?'}`), h('span', { class: 'rc-label' }, r.label ?? DASH), r.verified ? chip(`verified ${r.verified}`, 'agree') : null, (r.txIds ?? [])[0] ? ext(txUrl(r.txIds[0], L.explorerBase), 'tx', 'small') : null),
                ),
              ),
            ),
          ]
        : null,
      h(
        'p',
        { class: 'small', style: 'margin:12px 0 0' },
        ext(topicUrl(topic, L?.explorerBase), `HCS topic ${topic}`),
        L?.hotAccount ? [' · ', ext(accountUrl(L.hotAccount, L.explorerBase), `agent ${L.hotAccount}`)] : null,
        L?.treasuryAccount ? [' · ', ext(accountUrl(L.treasuryAccount, L.explorerBase), `treasury ${L.treasuryAccount}`)] : null,
      ),
      h('div', { class: 'row', style: 'margin-top:10px' }, h('a', { class: 'card-link', href: '#/live' }, 'Live dashboard →'), lr ? h('a', { class: 'card-link', href: runHref(lr.runId) }, 'Every live session →') : null),
    ),
  );
}

// ───────────────────────────── pipeline ─────────────────────────────

function pipeline(topic) {
  const steps = [
    ['sys', 'Trigger', 'Heartbeat every 6 h, large move, out of range, mandate drift, LARI epoch change'],
    ['llm', 'LLM investigates', 'Tools: evaluate_target, simulate_policy, vol_forecasts, quick_check'],
    ['llm', 'Proposes', 'HOLD — or pool, range ±%, % of NAV, re-centre rule, with citations'],
    ['engine', 'Engine validates', 'Risk budget, mandate, policy gate, citations (earn-1.1.0)'],
    ['chain', 'Execute on testnet', 'SaucerSwap moves mirrored as real Hedera testnet transactions'],
    ['chain', 'HCS receipt', `Decision hash, checks and tx ids on topic ${topic}`],
    ['chain', 'Anyone verifies', 'HashScan + mirror node: recompute the hash, match the txs'],
  ];
  return h(
    'div',
    { class: 'panel flow-panel' },
    h(
      'div',
      { class: 'flow', role: 'list', 'aria-label': 'Decision pipeline' },
      h('div', { class: 'flow-loop', 'aria-hidden': 'true' }, h('span', null, '↺ rejected → the LLM revises or holds')),
      steps.map(([cls, title, text], i) => h('div', { class: `step ${cls}`, role: 'listitem' }, h('div', { class: 'step-n' }, String(i + 1)), h('div', { class: 'step-title' }, title), h('div', { class: 'step-text' }, text))),
    ),
    h(
      'div',
      { class: 'limits' },
      h('span', { class: 'limits-title' }, 'Hard limits'),
      chip('Mandate: USD share 50% ± 10%, SAUCE ≤ 25%'),
      chip('Weekly risk budget (Balanced): worst week ≤ 3% of NAV, stress ≤ 6%'),
      chip('Policy gate'),
      chip('Every claim must cite a tool result'),
      chip('Owner co-sign above the autonomy cap'),
    ),
    h('div', { class: 'flow-key' }, h('span', { class: 'k llm' }, 'LLM'), h('span', { class: 'k engine' }, 'Deterministic engine'), h('span', { class: 'k chain' }, 'Hedera testnet'), h('span', { class: 'k sys' }, 'Scheduler')),
  );
}

// ───────────────────────────── why this is smart ─────────────────────────────

function fact(value, title, text, extra = null, cls = '') {
  return h('article', { class: `fact ${cls}`.trim() }, h('div', { class: 'fact-value' }, value), h('div', { class: 'fact-title' }, title), h('p', null, text), extra);
}
const quote = (why, href) => h('blockquote', null, h('span', null, `“${why}”`), href ? h('a', { href }, 'open session →') : null);

async function smartFacts(ctx, heldAgent, decided) {
  const { index } = ctx;
  const loaded = (await Promise.all(heldAgent.map((r) => loadRun(r).then((d) => ({ r, d })).catch(() => null)))).filter(Boolean);
  const out = [];

  // risk discipline
  const ww = decided.filter((r) => isNum(r.worstWeekPct) && isNum(r.riskBudgetPct));
  if (ww.length) {
    const inside = ww.filter((r) => r.worstWeekPct <= r.riskBudgetPct).length;
    const worst = Math.max(...ww.map((r) => r.worstWeekPct));
    out.push(fact(`${inside}/${ww.length}`, 'Inside the risk budget', `held-out runs kept the worst week within the ${pct(ww[0].riskBudgetPct, 0)} loss budget (${worst <= 0 ? 'no 7-day window lost money vs hold' : `worst loss ${pct(worst)}`}). The engine rejects any plan whose simulated worst week breaks it.`, gauge(worst, ww[0].riskBudgetPct, { compact: true }), inside === ww.length ? 'good' : 'warn'));
  }

  // selectivity
  const sess = heldAgent.reduce((a, r) => a + (r.sessions ?? 0), 0);
  const exec = heldAgent.reduce((a, r) => a + (r.executed ?? 0), 0);
  if (sess) out.push(fact(share(exec / sess), 'Selective', `of ${int(sess)} LLM sessions ended in an executed move. HOLD is the default; it acts when the simulated edge clears costs inside the budget.`));

  // independent judgement: deviations from the engine
  const devs = [];
  for (const { r, d } of loaded) d.sessions.forEach((s, i) => s.deviated && devs.push({ r, s, i }));
  if (devs.length || heldAgent.length) {
    const graded = devs.filter((x) => isNum(x.s.gradeD7Usd));
    const val = graded.reduce((a, x) => a + x.s.gradeD7Usd, 0);
    const best = [...graded].sort((a, b) => b.s.gradeD7Usd - a.s.gradeD7Usd)[0] ?? devs[0];
    out.push(
      fact(
        int(devs.length),
        'Overrules the engine',
        devs.length
          ? `deviations from the engine's own pick on held-out runs; realized day-7 value of those choices vs HOLD: ${usd(val)} (${graded.length} graded). The engine still validated each one.`
          : 'deviations from the engine on held-out runs: the LLM agreed with the engine every time.',
        best ? quote(best.s.why, runHref(best.r.runId, best.i)) : null,
      ),
    );
  }

  // investigates before acting
  const allS = loaded.flatMap(({ d }) => d.sessions);
  if (allS.length) {
    const tools = allS.reduce((a, s) => a + (s.tools ?? 0), 0);
    const avg = (xs) => (xs.length ? xs.reduce((a, s) => a + (s.tools ?? 0), 0) / xs.length : null);
    const acts = avg(allS.filter((s) => s.decision === 'PROPOSE'));
    const holds = avg(allS.filter((s) => s.decision !== 'PROPOSE'));
    out.push(
      fact(
        int(tools),
        'Investigates before acting',
        `tool calls (evaluate_target, simulate_policy, vol_forecasts…) behind ${int(allS.length)} held-out decisions${isNum(acts) && isNum(holds) ? `: ${acts.toFixed(1)} per proposal vs ${holds.toFixed(1)} per hold` : ''}. Every justification must cite a tool result.`,
      ),
    );
  }

  // self-correction
  const rej = heldAgent.reduce((a, r) => a + (r.rejections ?? 0), 0);
  const rejEx = loaded.flatMap(({ r, d }) => d.sessions.map((s, i) => ({ r, s, i }))).find((x) => (x.s.rejected ?? 0) > 0);
  out.push(fact(int(rej), 'Self-correcting', 'submissions rejected by the validator (citation, risk budget or mandate) were revised or turned into HOLD — nothing invalid was executed.', rejEx ? quote(rejEx.s.why, runHref(rejEx.r.runId, rejEx.i)) : null));

  // fail-safe
  const forced = heldAgent.reduce((a, r) => a + (r.forcedHolds ?? 0), 0);
  const rs = heldAgent.map((r) => r.requestStats).filter(Boolean);
  const req = rs.reduce((a, x) => a + (x.requests ?? 0), 0);
  const failed = rs.reduce((a, x) => a + (x.failedAttempts ?? 0), 0);
  const unrec = rs.reduce((a, x) => a + (x.unrecovered ?? 0), 0);
  out.push(fact(int(forced), 'Fails safe', `forced holds: when a request failed for good or a session ran out of budget, it fell back to HOLD. ${req ? `${int(req)} LLM requests, ${int(failed)} hit a 429/5xx, ${int(failed - unrec)} recovered by retry.` : ''}`));

  // cost
  const byModel = new Map();
  for (const r of heldAgent) {
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(costPerWeek(r));
  }
  if (byModel.size) {
    const parts = [...byModel.entries()].map(([m, cs]) => {
      const c = stats(cs).mean;
      const note = modelOf(index, m).costNote;
      return `${modelLabel(index, m)}: ${c === 0 && note ? note : `${money(c)}/week`}`;
    });
    const tok = heldAgent.reduce((a, r) => a + (r.tokens?.input ?? 0) + (r.tokens?.output ?? 0), 0);
    out.push(fact(money(Math.max(...[...byModel.values()].map((cs) => stats(cs).mean ?? 0))), 'Cheap to run', `max LLM cost per week across models. ${parts.join(' · ')}. ${compact(tok)} tokens in/out over all held-out runs.`));
  }

  // verifiable
  const rc = index.live?.receipts ?? [];
  const topic = index.live?.hcsTopic ?? DEFAULT_TOPIC;
  out.push(
    fact(
      rc.length ? int(rc.length) : '✓',
      'Verifiable',
      rc.length ? `latest testnet HCS receipts exported; every executed live decision is mirrored on Hedera testnet and receipted on topic ${topic}.` : `every executed live decision is mirrored on Hedera testnet and receipted on HCS topic ${topic}.`,
      h('div', { class: 'fact-links' }, ext(topicUrl(topic, index.live?.explorerBase), 'Topic on HashScan'), ' ', h('a', { href: '#/live' }, 'Live evidence →')),
      'chain',
    ),
  );

  if (!loaded.length && heldAgent.length) out.push(h('div', { class: 'empty' }, 'Session details could not be loaded; counts above come from the run summaries.'));
  if (!out.length) out.push(h('div', { class: 'empty' }, 'No held-out agent runs in the data yet.'));
  return out;
}

