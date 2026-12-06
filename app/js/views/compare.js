// Compare models: #/compare[/<windowKey>]
import { hbars } from '../charts.js';
import { chip, h, panel } from '../dom.js';
import { DASH, compact, dateRange, days, int, money, pct, signCls, usd } from '../fmt.js';
import { compareHref, runHref } from '../links.js';
import { costPerWeek, farmerExcess, isEngineRun, kindLabel, modelLabel, modelOf, modelsOnWindow, stats, unmanagedExcess, vsEngine, windowOf, windowsWithRuns } from '../model.js';
import { COLORS, modelColor } from '../theme.js';
import { sectionHead, windowExcessChart } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const firstNum = (xs) => xs.find(isNum) ?? null;

export async function render(root, ctx, route) {
  const { index } = ctx;
  const charts = [];
  const wins = windowsWithRuns(index);
  const focus = route.parts[0] ?? null;
  const shown = focus ? wins.filter((w) => w.key === focus) : wins.filter((w) => w.key !== 'live');

  root.append(
    h('div', { class: 'page-head' }, h('h1', null, 'Compare models'), h('p', { class: 'muted' }, 'Same window, same $2,000 pot, same data, triggers, ledger and costs — only the decider changes. Excess = NAV − value of the initial tokens (REPLAY, USD). One week ≈ one independent observation: differences of a few dollars are within week-to-week noise.')),
    h(
      'nav',
      { class: 'filter', 'aria-label': 'Window filter' },
      h('a', { href: compareHref(), class: !focus ? 'on' : '' }, 'All windows'),
      wins.map((w) => h('a', { href: compareHref(w.key), class: focus === w.key ? 'on' : '' }, w.title, w.heldOut ? h('small', null, ' held-out') : null)),
    ),
  );
  if (focus && !shown.length) root.append(h('div', { class: 'banner warn' }, `No runs on window “${focus}”.`));
  if (!wins.length) root.append(h('div', { class: 'empty big' }, 'No runs in the data yet.'));

  for (const w of shown) {
    const chartEl = h('div', { class: 'chart' });
    root.append(windowSection(ctx, w, chartEl));
    windowExcessChart(chartEl, ctx, w.key, { height: 250 })
      .then((c) => {
        if (!c) return;
        if (ctx.alive()) charts.push(c);
        else c.destroy();
      })
      .catch(() => chartEl.append(h('div', { class: 'empty' }, 'Could not load the run series.')));
  }

  const runs = index.runs.filter((r) => (focus ? r.window === focus : true));
  if (runs.length) {
    root.append(sectionHead('All runs', 'Click a column to sort; click a row to open the run.'));
    root.append(runTable(ctx, runs));
  }
  return () => charts.forEach((c) => c.destroy());
}

function windowSection(ctx, w, chartEl) {
  const { index } = ctx;
  const groups = modelsOnWindow(index, w.key);
  const all = groups.flatMap((g) => g.runs);
  const budget = firstNum(all.map((r) => r.riskBudgetPct)) ?? 3;
  const farmer = firstNum(all.map(farmerExcess));
  const unmanaged = firstNum(all.map(unmanagedExcess));
  const color = (g) => modelColor(g.model, index);

  const exRows = groups.map((g) => {
    const st = stats(g.runs.map((r) => r.excessVsHoldUsd));
    const multi = g.runs.length > 1;
    return {
      label: modelLabel(index, g.model),
      sub: multi ? `${g.runs.length} passes · mean ± sd` : isEngineRun(g.runs[0]) ? 'no LLM' : '1 pass',
      value: st.mean,
      dots: multi ? g.runs.map((r) => r.excessVsHoldUsd) : null,
      err: multi && isNum(st.sd) ? [st.mean - st.sd, st.mean + st.sd] : null,
      color: color(g),
      href: runHref(g.runs[0].runId),
    };
  });
  if (isNum(farmer)) exRows.push({ label: 'Naive farmer', sub: 'baseline', value: farmer, color: COLORS.farmer, dashed: true });
  if (isNum(unmanaged)) exRows.push({ label: 'Unmanaged LP', sub: 'baseline', value: unmanaged, color: COLORS.unmanaged, dashed: true });

  const wwRows = groups.map((g) => {
    const ws = g.runs.map((r) => r.worstWeekPct).filter(isNum);
    return { label: modelLabel(index, g.model), sub: ws.length > 1 ? 'worst of passes' : null, value: ws.length ? Math.max(...ws) : null, dots: ws.length > 1 ? ws : null, color: color(g), valueText: ws.length ? pct(Math.max(...ws)) : DASH, valueCls: ws.length && Math.max(...ws) > budget ? 'neg' : '' };
  });
  const costRows = groups.map((g) => {
    const m = modelOf(index, g.model);
    const c = stats(g.runs.map(costPerWeek)).mean;
    const eng = isEngineRun(g.runs[0]);
    const note = c === 0 && m.costNote ? m.costNote.replace(/^\$0\s*/, '').replace(/^\((.*)\)$/, '$1') : null;
    return { label: m.label, sub: eng ? 'no LLM' : note, value: eng ? 0 : c, color: color(g), valueText: eng ? '$0' : money(c), valueCls: '' };
  });

  const multi = groups.filter((g) => g.runs.length > 1);
  return h(
    'section',
    { class: 'wsection' },
    h(
      'div',
      { class: 'wsection-head' },
      h('div', null, h('h2', null, w.title), h('p', { class: 'muted small' }, `${dateRange(w.start, w.end)} · ${days(all[0]?.days)} · ${w.description ?? ''}`)),
      h('div', { class: 'chips' }, w.heldOut ? chip('held-out', 'held') : w.key === 'live' ? chip('TESTNET', 'testnet') : chip('development', 'dev'), chip(kindLabel(all[0]), all[0]?.kind === 'live' ? 'testnet' : 'replay'), chip(`budget ${pct(budget, 0)} / week`)),
    ),
    h(
      'div',
      { class: 'grid-cmp' },
      panel('Excess vs hold over time', chartEl, { class: 'span2' }),
      panel('Excess vs hold (end of window)', hbars(exRows, { labelWidth: 150 })),
    ),
    h(
      'div',
      { class: 'grid3 cmp3' },
      panel('Worst week vs risk budget', hbars(wwRows, { fmt: (x) => pct(x), refs: [{ label: 'budget', value: budget, color: '#FF7043', valueText: pct(budget, 0) }], labelWidth: 150, valueWidth: 64, minHi: budget })),
      panel('LLM cost per week', hbars(costRows, { fmt: (x) => money(x), labelWidth: 150, valueWidth: 64 })),
      panel('Decisions', decisionsTable(index, groups)),
    ),
    multi.length ? panel('Consistency across passes (same frozen configuration)', consistency(index, multi)) : null,
  );
}

function decisionsTable(index, groups) {
  return h(
    'table',
    { class: 'mini-table' },
    h('thead', null, h('tr', null, h('th', null, 'Decider'), h('th', { class: 'num' }, 'Sessions'), h('th', null, 'Acted'), h('th', { class: 'num' }, 'Dev.'), h('th', { class: 'num' }, 'Rej.'), h('th', { class: 'num' }, 'Forced'))),
    h(
      'tbody',
      null,
      groups.map((g) => {
        const n = g.runs.length;
        const avg = (f) => g.runs.reduce((a, r) => a + (r[f] ?? 0), 0) / n;
        const sessions = avg('sessions');
        const executed = avg('executed');
        const share = sessions ? executed / sessions : 0;
        const r1 = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
        return h(
          'tr',
          { title: n > 1 ? `mean over ${n} passes` : null },
          h('td', { class: 'dname', title: modelLabel(index, g.model) }, h('i', { class: 'sw', style: `--c:${modelColor(g.model, index)}` }), modelLabel(index, g.model)),
          h('td', { class: 'num' }, r1(sessions)),
          h('td', { class: 'nowrap' }, h('span', { class: 'acted', title: `${Math.round(share * 100)}% of sessions` }, h('span', { class: 'acted-bar', style: `width:${Math.max(2, share * 100)}%` })), h('small', { class: 'muted' }, ` ${r1(executed)}`)),
          h('td', { class: 'num' }, isEngineRun(g.runs[0]) ? DASH : r1(avg('deviating'))),
          h('td', { class: 'num' }, r1(avg('rejections'))),
          h('td', { class: 'num' }, r1(avg('forcedHolds'))),
        );
      }),
    ),
  );
}

function consistency(index, groups) {
  return h(
    'div',
    { class: 'consistency' },
    groups.map((g) => {
      const st = stats(g.runs.map((r) => r.excessVsHoldUsd));
      const ws = stats(g.runs.map((r) => r.worstWeekPct));
      return h(
        'div',
        { class: 'cons-row' },
        h('div', { class: 'cons-model' }, h('i', { class: 'sw', style: `--c:${modelColor(g.model, index)}` }), h('b', null, modelLabel(index, g.model))),
        h('div', { class: 'cons-stat' }, h('span', { class: 'muted small' }, 'excess vs hold'), h('b', null, `${usd(st.mean)} ± ${money(st.sd)}`), h('small', { class: 'muted' }, ` range ${usd(st.min)} … ${usd(st.max)}`)),
        h('div', { class: 'cons-stat' }, h('span', { class: 'muted small' }, 'worst week'), h('b', null, `${pct(ws.mean)} ± ${pct(ws.sd)}`)),
        h('ul', { class: 'passes' }, g.runs.map((r) => h('li', null, h('a', { href: runHref(r.runId) }, `pass ${(r.pass ?? 0) + 1}`), ' ', h('span', { class: signCls(r.excessVsHoldUsd) }, usd(r.excessVsHoldUsd)), h('small', { class: 'muted' }, ` · ${int(r.executed)} moves · ${int(r.deviating)} dev.`)))),
      );
    }),
  );
}

// ───────────────────────────── sortable table ─────────────────────────────

function runTable(ctx, runs) {
  const { index } = ctx;
  const cols = [
    { key: 'window', label: 'Window', get: (r) => windowOf(index, r.window).title, render: (v, r) => h('span', null, v, windowOf(index, r.window).heldOut ? h('small', { class: 'held-mark', title: 'held-out' }, ' ●') : null) },
    { key: 'model', label: 'Decider', get: (r) => modelLabel(index, r.model), render: (v, r) => h('span', { class: 'nowrap' }, h('i', { class: 'sw', style: `--c:${modelColor(r.model, index)}` }), v) },
    { key: 'pass', label: 'Pass', num: true, get: (r) => (r.pass ?? 0) + 1 },
    { key: 'kind', label: 'Kind', get: (r) => kindLabel(r), render: (v) => chip(v, v === 'TESTNET' ? 'testnet' : 'replay') },
    { key: 'ex', label: 'Excess vs hold', num: true, money: true, get: (r) => r.excessVsHoldUsd },
    { key: 've', label: 'vs engine', num: true, money: true, get: (r) => vsEngine(index, r) },
    { key: 'vf', label: 'vs farmer', num: true, money: true, get: (r) => r.vsFarmerUsd },
    { key: 'vu', label: 'vs unmanaged', num: true, money: true, get: (r) => r.excessVsUnmanagedUsd },
    { key: 'ww', label: 'Worst week', num: true, get: (r) => r.worstWeekPct, render: (v, r) => h('span', { class: isNum(v) && v > r.riskBudgetPct ? 'neg' : '' }, pct(v)) },
    { key: 'sessions', label: 'Sessions', num: true, get: (r) => r.sessions },
    { key: 'executed', label: 'Executed', num: true, get: (r) => r.executed },
    { key: 'deviating', label: 'Deviated', num: true, get: (r) => (isEngineRun(r) ? null : r.deviating) },
    { key: 'rejections', label: 'Rejections', num: true, get: (r) => r.rejections },
    { key: 'forced', label: 'Forced holds', num: true, get: (r) => r.forcedHolds },
    { key: 'cpw', label: 'LLM $/week', num: true, get: (r) => (isEngineRun(r) ? null : costPerWeek(r)), render: (v) => (isNum(v) ? money(v) : DASH) },
    { key: 'tok', label: 'Tokens', num: true, get: (r) => (r.tokens ? (r.tokens.input ?? 0) + (r.tokens.output ?? 0) : null), render: (v) => (v ? compact(v) : DASH) },
    { key: 'req', label: 'Requests (failed / unrec.)', num: true, get: (r) => r.requestStats?.requests ?? null, render: (v, r) => (r.requestStats ? `${int(v)} (${int(r.requestStats.failedAttempts)} / ${int(r.requestStats.unrecovered)})` : DASH) },
  ];
  let sortKey = 'window';
  let dir = 1;
  const tbody = h('tbody');
  const ths = cols.map((c) =>
    h(
      'th',
      { class: c.num ? 'num' : '', scope: 'col', 'aria-sort': 'none' },
      h(
        'button',
        {
          type: 'button',
          class: 'sort',
          onclick: () => {
            if (sortKey === c.key) dir = -dir;
            else {
              sortKey = c.key;
              dir = c.num ? -1 : 1;
            }
            fill();
          },
        },
        c.label,
        h('span', { class: 'sort-ind', 'aria-hidden': 'true' }),
      ),
    ),
  );
  const winOrder = new Map(index.windows.map((w, i) => [w.key, i]));
  function fill() {
    const c = cols.find((x) => x.key === sortKey);
    const sorted = [...runs].sort((a, b) => {
      if (sortKey === 'window') {
        const d = (winOrder.get(a.window) ?? 99) - (winOrder.get(b.window) ?? 99);
        if (d) return d * dir;
        return (isEngineRun(a) ? -1 : 0) - (isEngineRun(b) ? -1 : 0) || modelLabel(index, a.model).localeCompare(modelLabel(index, b.model)) || (a.pass ?? 0) - (b.pass ?? 0);
      }
      const va = c.get(a);
      const vb = c.get(b);
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      return (typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb))) * dir;
    });
    ths.forEach((th, i) => {
      const on = cols[i].key === sortKey;
      th.setAttribute('aria-sort', on ? (dir > 0 ? 'ascending' : 'descending') : 'none');
      th.querySelector('.sort-ind').textContent = on ? (dir > 0 ? ' ▲' : ' ▼') : '';
    });
    tbody.replaceChildren(
      ...sorted.map((r) =>
        h(
          'tr',
          { class: 'clickable', tabindex: '0', onclick: () => (location.hash = runHref(r.runId)), onkeydown: (e) => e.key === 'Enter' && (location.hash = runHref(r.runId)) },
          cols.map((c) => {
            const v = c.get(r);
            const content = c.render ? c.render(v, r) : c.money ? usd(v) : isNum(v) ? int(v) : (v ?? DASH);
            return h('td', { class: `${c.num ? 'num' : ''} ${c.money ? signCls(v) : ''}`.trim() }, content);
          }),
        ),
      ),
    );
  }
  fill();
  return h('div', { class: 'panel' }, h('div', { class: 'table-wrap' }, h('table', { class: 'data-table sortable' }, h('thead', null, h('tr', null, ths)), tbody)));
}

