// Run explorer: #/runs/<runId>[/<sessionIndex>]
import { gauge, hbars, miniBars, stackBar, swatch, timeChart, waterfall } from '../charts.js';
import { dataState, loadRun, runById } from '../data.js';
import { clear, h, panel, tag } from '../dom.js';
import { DASH, compact, dateRange, days, dur, int, money, pct, shortDateTime, signCls, usd } from '../fmt.js';
import { runHref } from '../links.js';
import { costPerWeek, engineRunFor, farmerExcess, isAgentRun, isEngineRun, kindLabel, modelLabel, modelOf, modelsOnWindow, selfStrategy, sessionKind, strategyRole, triggerCounts, unmanagedExcess, vsEngine, windowOf, windowsWithRuns } from '../model.js';
import { COLORS, KINDS, KIND_ORDER, kindColor, modelColor, roleColor, shortModel } from '../theme.js';
import { joinDot, kv, pageHeader, segmented, stat } from '../ui.js';
import { mainChart } from './run-timeline.js';
import { windowShort } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

function defaultRun(index) {
  const held = new Set(index.windows.filter((w) => w.heldOut).map((w) => w.key));
  const rs = index.runs;
  return rs.find((r) => held.has(r.window) && isAgentRun(r) && !r.pass) ?? rs.find((r) => isAgentRun(r)) ?? rs[0] ?? null;
}

export async function render(root, ctx, route) {
  const { index } = ctx;
  if (!index.runs.length) {
    root.append(pageHeader({ eyebrow: 'Run explorer', title: 'No runs yet' }), h('div', { class: 'empty big' }, 'There are no runs in the data yet.'));
    return;
  }
  const askedId = route.parts[0] ?? null;
  let summary = askedId ? runById(askedId) : null;
  let missing = null;
  if (!summary) {
    summary = defaultRun(index);
    history.replaceState(null, '', runHref(summary.runId));
    if (askedId) missing = h('div', { class: 'banner warn', style: 'margin-top:24px' }, `Run “${askedId}” is not in the data; showing ${summary.runId}.`);
  }
  const cleanups = [];
  root.append(...[missing, header(index, summary), selector(index, summary)].filter(Boolean));

  const body = h('div', { class: 'run-body' }, h('div', { class: 'loading' }, 'Loading run…'));
  root.append(body);
  let detail;
  try {
    detail = await loadRun(summary);
  } catch (e) {
    clear(body).append(h('div', { class: 'banner error' }, `Could not load ${summary.file}: ${e.message}`));
    return;
  }
  if (!ctx.alive()) return;

  const eng = isAgentRun(summary) ? engineRunFor(index, summary.window) : null;
  const engDetail = eng ? await loadRun(eng).catch(() => null) : null;
  if (!ctx.alive()) return;

  clear(body);
  body.append(statsRow(index, summary, detail));
  const explorer = h('div', { class: 'explorer' });
  body.append(explorer);
  cleanups.push(mainChart(explorer, ctx, summary, detail, engDetail, route.parts[1]));

  const nav = h('div', { class: 'chart' });
  body.append(
    h('h2', { class: 'section-title' }, 'Inside the run'),
    h('p', { class: 'section-sub' }, 'Risk, where the result came from, and where the money sat.'),
    h('div', { class: 'grid3', style: 'margin-top:0' }, riskPanel(index, summary, detail), attributionPanel(index, summary, detail), panel('Where the money sat', stackBar(Object.entries(detail.poolShare)), { aside: 'share of deployed value' })),
    h('div', { class: 'grid1' }, panel('NAV against holding', nav, { aside: `USD · ${kindLabel(summary)}` })),
    h('div', { class: 'grid1' }, processPanel(summary, detail)),
    h('div', { class: 'grid1' }, strategiesPanel(index, summary, detail)),
    movesPanel(summary, detail),
  );
  if (detail.series.t.length > 1) {
    const unm = detail.series.unmanaged;
    const c = timeChart(nav, {
      t: detail.series.t,
      height: 240,
      sync: `run-${summary.runId}`,
      valFmt: (x) => money(x),
      series: [
        { label: 'NAV', color: modelColor(summary.model, index), values: detail.series.nav, width: 2.25 },
        { label: 'Holding', color: COLORS.hold, values: detail.series.hold, width: 1.25, dash: [4, 3] },
        ...(unm.some(isNum) ? [{ label: 'Passive pool', color: COLORS.unmanaged, values: unm, width: 1.25 }] : []),
      ],
    });
    cleanups.push(() => c.destroy());
  } else nav.append(h('div', { class: 'empty' }, 'No hourly series.'));

  return () => cleanups.forEach((f) => f && f());
}

// ───────────────────────────── header + selector ─────────────────────────────

function header(index, r) {
  const w = windowOf(index, r.window);
  const m = modelOf(index, r.model);
  return pageHeader({
    eyebrow: 'Run explorer',
    title: m.label,
    color: modelColor(r.model, index),
    sub: [
      ...joinDot([w.title, dateRange(r.start, r.end), days(r.days), r.status !== 'done' ? r.status : null]),
      ' ',
      tag(kindLabel(r), r.kind === 'live' ? 'testnet' : 'replay'),
      w.heldOut ? [' ', tag('Held out', 'accent')] : null,
      w.description ? h('span', { style: 'display:block;margin-top:6px;font-size:14px;color:var(--text-3)' }, w.description) : null,
      h('span', { class: 'mono', style: 'display:block;margin-top:4px;font-size:12px;color:var(--text-3)', title: 'run id' }, r.runId),
    ],
  });
}

function passLabel(r, all) {
  const dup = all.filter((x) => (x.pass ?? 0) === (r.pass ?? 0)).length > 1;
  return dup ? shortDateTime(r.start) : `Pass ${(r.pass ?? 0) + 1}`;
}

function selector(index, summary) {
  const wins = windowsWithRuns(index);
  const groups = modelsOnWindow(index, summary.window);
  const passes = groups.find((g) => g.model === summary.model)?.runs ?? [summary];
  const go = (id) => {
    if (id) location.hash = runHref(id);
  };
  return h(
    'div',
    { class: 'toolbar' },
    segmented({
      label: 'Window',
      value: summary.window,
      options: wins.map((w) => ({ value: w.key, label: windowShort(w), title: w.title })),
      onChange: (k) => {
        const gs = modelsOnWindow(index, k);
        const pickG = gs.find((g) => g.model === summary.model) ?? gs.find((g) => isAgentRun(g.runs[0])) ?? gs[0];
        go(pickG?.runs[0]?.runId);
      },
    }),
    segmented({
      label: 'Decider',
      value: summary.model,
      options: groups.map((g) => ({ value: g.model, label: shortModel(modelLabel(index, g.model)), color: modelColor(g.model, index) })),
      onChange: (m) => go(groups.find((g) => g.model === m)?.runs[0]?.runId),
    }),
    passes.length > 1
      ? segmented({
          label: passes.every((r) => (r.pass ?? 0) === 0) ? 'Run' : 'Pass',
          value: summary.runId,
          options: passes.map((r) => ({ value: r.runId, label: passLabel(r, passes), sub: r.status !== 'done' ? r.status : null })),
          onChange: go,
        })
      : null,
  );
}

function statsRow(index, r, detail) {
  const ve = vsEngine(index, r);
  const e = engineRunFor(index, r.window);
  const m = modelOf(index, r.model);
  const eng = isEngineRun(r);
  return h(
    'div',
    { class: 'stats' },
    stat('Above holding', h('span', { class: signCls(r.excessVsHoldUsd) }, usd(r.excessVsHoldUsd)), `${kindLabel(r)} · NAV minus the tokens held`, 'hero'),
    stat('vs engine alone', eng ? h('span', { class: 'dim' }, '—') : h('span', { class: signCls(ve) }, usd(ve)), e && !eng ? `engine ${usd(e.excessVsHoldUsd)}` : eng ? 'this run is the engine' : 'no engine run here'),
    stat('vs naive farmer', h('span', { class: signCls(r.vsFarmerUsd) }, usd(r.vsFarmerUsd)), isNum(farmerExcess(r)) ? `farmer ${usd(farmerExcess(r))}` : null),
    stat('vs passive pool', h('span', { class: signCls(r.excessVsUnmanagedUsd) }, usd(r.excessVsUnmanagedUsd)), isNum(unmanagedExcess(r)) ? `pool ${usd(unmanagedExcess(r))}` : null),
    stat('Worst week', gauge(r.worstWeekPct, r.riskBudgetPct, { compact: true }), 'rolling 7 days, vs holding'),
    stat('Sessions', int(r.sessions), `${int(r.executed)} executed · ${int(r.deviating)} overruled · ${int(detail.fires.length || r.ruleFires)} rule fires`),
    stat(
      'LLM cost',
      eng ? h('span', { class: 'dim' }, '$0') : money(r.llmCostUsd),
      eng ? 'no LLM' : [r.llmCostUsd === 0 && m.costNote ? m.costNote.replace(/^\$0\s*\((.*)\)$/, '$1') : `${money(costPerWeek(r))} a week`, ` · ${compact((r.tokens?.input ?? 0) + (r.tokens?.output ?? 0))} tokens`],
    ),
  );
}

// ───────────────────────────── lower panels ─────────────────────────────

/** "Static SAUCE/HBAR V2 ±1% (25%)" → "Static ±1% (25%)"; baselines by their role name. */
function shortStrategy(st, role) {
  if (role === 'farmer') return 'Naive farmer';
  if (role === 'unmanaged') return 'Passive pool';
  if (role === 'engine') return 'Engine alone';
  return String(st.label)
    .replace(/^Agent · /, '')
    .replace(/SAUCE\/HBAR /, '')
    .replace(/\s+V\d\s+farm/, ' farm')
    .replace(/\s*\(\d+%\)$/, '');
}

function riskPanel(index, r, detail) {
  const rows = detail.strategies
    .filter((st) => isNum(st.worstWeekPct) && strategyRole(st, r) !== 'hold')
    .map((st) => {
      const role = strategyRole(st, r);
      return { label: role === 'self' ? 'This run' : shortStrategy(st, role), title: st.label, value: st.worstWeekPct, color: role === 'self' ? modelColor(r.model, index) : roleColor(role), valueText: pct(st.worstWeekPct), valueCls: st.worstWeekPct > r.riskBudgetPct ? 'neg' : '' };
    });
  return panel(
    'Worst week vs the limit',
    [
      gauge(r.worstWeekPct, r.riskBudgetPct),
      rows.length ? h('div', { class: 'card-sub' }, 'Every strategy on this window (positive = a loss, % of NAV)') : null,
      rows.length ? hbars(rows, { fmt: (x) => pct(x), refs: [{ label: 'limit', value: r.riskBudgetPct, color: COLORS.budget, valueText: pct(r.riskBudgetPct, 0) }], labelWidth: 132, valueWidth: 56 }) : null,
    ],
    { aside: r.appetite ?? null },
  );
}

const ATTR = { fees: '#B387E8', incentives: '#F6C6E2', staking: '#7D6BD1', costs: '#FF453A', price: '#8E8E93' };

function attributionPanel(index, r, detail) {
  const self = selfStrategy(detail);
  const a = self ? { feesUsd: self.feesUsd, incentivesUsd: self.incentivesUsd, stakingUsd: self.stakingUsd, costsUsd: self.costsUsd } : (r.attribution ?? {});
  const vals = [a.feesUsd, a.incentivesUsd, a.stakingUsd, a.costsUsd];
  if (!vals.some(isNum)) return panel('Where the result came from', h('div', { class: 'empty' }, 'No attribution data.'));
  const earned = (a.feesUsd ?? 0) + (a.incentivesUsd ?? 0) + (a.stakingUsd ?? 0) - Math.abs(a.costsUsd ?? 0);
  const ex = r.excessVsHoldUsd;
  const steps = [
    { label: 'Swap fees', value: a.feesUsd ?? 0, color: ATTR.fees },
    { label: 'Incentives', value: a.incentivesUsd ?? 0, color: ATTR.incentives },
    { label: 'HBAR staking', value: a.stakingUsd ?? 0, color: ATTR.staking },
    { label: 'Costs', value: -Math.abs(a.costsUsd ?? 0), color: ATTR.costs },
  ];
  if (isNum(ex)) steps.push({ label: 'Price effect', value: ex - earned, color: ATTR.price });
  return panel(
    'Where the result came from',
    [waterfall(steps, isNum(ex) ? { label: 'Above holding', value: ex, color: modelColor(r.model, index) } : null), h('p', { class: 'card-note' }, 'Price effect = result − (fees + incentives + staking − costs): what holding tokens in pools did, compared with holding them.')],
    { aside: 'USD · REPLAY' },
  );
}

function processPanel(r, detail) {
  const rs = r.requestStats;
  const kinds = detail.sessions.map(sessionKind);
  const color = modelColor(r.model);
  const kindItems = KIND_ORDER.map((k) => ({ label: KINDS[k].label, value: kinds.filter((x) => x === k).length, color: kindColor(k, color) }));
  const trig = triggerCounts(detail.sessions)
    .slice(0, 7)
    .map(([label, value]) => ({ label: label.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()), value }));
  const eng = isEngineRun(r);
  const left = [
    h('div', { class: 'card-sub', style: 'margin-top:0' }, 'Decisions'),
    h(
      'div',
      { class: 'kv-grid' },
      kv('Sessions', int(r.sessions)),
      kv('Executed', int(r.executed)),
      kv('Rule fires', int(r.ruleFires)),
      kv('Overruled / agreed', `${int(r.deviating)} / ${int(r.agreeing)}`),
      kv('Rejections corrected', int(r.rejections)),
      kv('Forced holds', int(r.forcedHolds)),
    ),
    h('div', { class: 'card-sub' }, 'Cost and reliability'),
    h(
      'div',
      { class: 'kv-grid' },
      kv('LLM cost', eng || !r.llmCostUsd ? '$0' : money(r.llmCostUsd, r.llmCostUsd < 1 ? 4 : 2)),
      kv('Cost / session', r.sessions && !eng && r.llmCostUsd ? money(r.llmCostUsd / r.sessions, 4) : '$0'),
      kv('Tokens in / out', `${compact(r.tokens?.input)} / ${compact(r.tokens?.output)}`),
      kv('Cache read', compact(r.tokens?.cacheRead)),
      kv('Requests', rs ? int(rs.requests) : DASH),
      kv('Failed attempts', rs ? int(rs.failedAttempts) : DASH, rs?.failedAttempts ? 'warn' : ''),
      kv('Retries', rs ? int(rs.retries) : DASH),
      kv('Unrecovered', rs ? int(rs.unrecovered) : DASH, rs?.unrecovered ? 'bad' : ''),
      ...(rs && rs.tierFallbacks ? [kv('Flex → standard', int(rs.tierFallbacks))] : []),
      kv('Runtime', dur(r.runtimeSec)),
      kv('Prompt', r.promptVersion ? String(r.promptVersion).slice(0, 10) : DASH),
    ),
  ];
  const right = [h('div', { class: 'card-sub', style: 'margin-top:0' }, 'Session outcomes'), miniBars(kindItems), h('div', { class: 'card-sub' }, 'Triggers'), trig.length ? miniBars(trig, { color: '#8E8E93' }) : h('div', { class: 'empty' }, 'none')];
  return panel('How it decided', h('div', { class: 'process-grid' }, h('div', null, left), h('div', null, right)), {
    aside: rs ? `requests answered ${rs.requests ? `${(((rs.requests - rs.unrecovered) / rs.requests) * 100).toFixed(1)}%` : DASH}` : null,
  });
}

function strategiesPanel(index, r, detail) {
  if (!detail.strategies.length) return panel('Every strategy on this window', h('div', { class: 'empty' }, 'No strategy results.'));
  const self = selfStrategy(detail);
  const rows = [...detail.strategies].sort((a, b) => (b.excessVsHoldUsd ?? -Infinity) - (a.excessVsHoldUsd ?? -Infinity));
  return panel(
    'Every strategy on this window',
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'table' },
        h('thead', null, h('tr', null, ['Strategy', 'Above holding', 'This run vs it', 'Worst week', 'Fees', 'Incentives', 'Staking', 'Costs'].map((t, i) => h('th', { class: i ? 'num' : '', scope: 'col' }, t)))),
        h(
          'tbody',
          null,
          rows.map((st) => {
            const role = strategyRole(st, r);
            const isSelf = st === self;
            const diff = isNum(r.excessVsHoldUsd) && isNum(st.excessVsHoldUsd) && !isSelf ? r.excessVsHoldUsd - st.excessVsHoldUsd : null;
            return h(
              'tr',
              { class: isSelf ? 'self' : '' },
              h('td', null, h('span', { class: 'strat' }, swatch(isSelf ? modelColor(r.model, index) : roleColor(role), !isSelf && role !== 'hold'), h('span', null, st.label, st.description ? h('small', null, st.description) : null))),
              h('td', { class: `num ${signCls(st.excessVsHoldUsd)}` }, usd(st.excessVsHoldUsd)),
              h('td', { class: `num ${signCls(diff)}` }, isSelf ? '—' : usd(diff)),
              h('td', { class: `num ${isNum(st.worstWeekPct) && st.worstWeekPct > r.riskBudgetPct ? 'neg' : ''}` }, pct(st.worstWeekPct)),
              h('td', { class: 'num' }, money(st.feesUsd)),
              h('td', { class: 'num' }, money(st.incentivesUsd)),
              h('td', { class: 'num' }, money(st.stakingUsd)),
              h('td', { class: 'num' }, money(st.costsUsd)),
            );
          }),
        ),
      ),
    ),
    { aside: 'same pot, data, triggers, ledger and costs' },
  );
}

function movesPanel(r, detail) {
  const items = [...detail.switches].sort((a, b) => a.t - b.t);
  return h(
    'div',
    { class: 'grid2' },
    panel(
      'Executed position changes',
      items.length
        ? h(
            'ul',
            { class: 'moves' },
            items.map((m) => h('li', null, h('span', { class: 'dim tnum' }, shortDateTime(m.t)), h('span', { class: 'mv-kind' }, m.kind === 'rule-fire' || m.kind === 'rule' ? 'Rule' : 'Session'), h('span', null, m.chosen ?? DASH), h('span', { class: 'num dim' }, isNum(m.notionalUsd) ? money(m.notionalUsd, 0) : ''))),
          )
        : h('div', { class: 'empty' }, 'No executed moves.'),
      { aside: `${items.length}` },
    ),
    panel('Notes', detail.notes.length ? h('ul', { class: 'notes' }, detail.notes.map((n) => h('li', null, n))) : h('div', { class: 'empty' }, 'No notes.'), { aside: dataState().sample ? tag('Sample data', 'warn') : null }),
  );
}
