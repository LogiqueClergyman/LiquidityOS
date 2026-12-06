// Compare models: #/compare[/<windowKey>]
import { hbars } from '../charts.js';
import { h, panel, tag } from '../dom.js';
import { DASH, compact, dateRange, days, int, money, pct, signCls, usd } from '../fmt.js';
import { compareHref, runHref } from '../links.js';
import { costPerWeek, farmerExcess, isEngineRun, kindLabel, modelLabel, modelOf, modelsOnWindow, stats, unmanagedExcess, vsEngine, windowOf, windowsWithRuns } from '../model.js';
import { COLORS, modelColor, shortModel } from '../theme.js';
import { joinDot, pageHeader, segmented } from '../ui.js';
import { sectionHead, windowExcessChart, windowShort } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const firstNum = (xs) => xs.find(isNum) ?? null;

export async function render(root, ctx, route) {
  const { index } = ctx;
  const charts = [];
  const wins = windowsWithRuns(index);
  const focus = route.parts[0] ?? null;
  const shown = focus ? wins.filter((w) => w.key === focus) : wins.filter((w) => w.key !== 'live');

  root.append(
    pageHeader({
      eyebrow: 'Compare models',
      title: 'Same week. Different minds.',
      sub: 'Same $2,000 pot, same data, triggers, ledger and costs: only the decider changes. Values are above simply holding the tokens (REPLAY, USD). One week is one observation, so a few dollars apart is noise.',
    }),
    h(
      'div',
      { class: 'toolbar' },
      segmented({
        label: 'Window',
        value: focus ?? '',
        options: [{ value: '', label: 'All' }, ...wins.map((w) => ({ value: w.key, label: windowShort(w), title: w.title }))],
        onChange: (k) => (location.hash = compareHref(k || null)),
      }),
    ),
  );
  if (focus && !shown.length) root.append(h('div', { class: 'banner warn' }, `No runs on window “${focus}”.`));
  if (!wins.length) root.append(h('div', { class: 'empty big' }, 'No runs in the data yet.'));

  for (const w of shown) {
    const chartEl = h('div', { class: 'chart' });
    root.append(windowSection(ctx, w, chartEl));
    windowExcessChart(chartEl, ctx, w.key, { height: 280 })
      .then((c) => {
        if (!c) return;
        if (ctx.alive()) charts.push(c);
        else c.destroy();
      })
      .catch(() => chartEl.append(h('div', { class: 'empty' }, 'Could not load the run series.')));
  }

  const runs = index.runs.filter((r) => (focus ? r.window === focus : true));
  if (runs.length) {
    root.append(sectionHead('Every run', 'Sort by any column; open a row to explore the run.'));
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
  const name = (g) => shortModel(modelLabel(index, g.model));

  const exRows = groups.map((g) => {
    const st = stats(g.runs.map((r) => r.excessVsHoldUsd));
    const multi = g.runs.length > 1;
    return {
      label: name(g),
      sub: multi ? `${g.runs.length} runs · mean ± sd` : isEngineRun(g.runs[0]) ? 'no LLM' : null,
      value: st.mean,
      dots: multi ? g.runs.map((r) => r.excessVsHoldUsd) : null,
      err: multi && isNum(st.sd) ? [st.mean - st.sd, st.mean + st.sd] : null,
      color: color(g),
      href: runHref(g.runs[0].runId),
    };
  });
  if (isNum(farmer)) exRows.push({ label: 'Naive farmer', sub: 'reference', value: farmer, color: COLORS.farmer, dashed: true });
  if (isNum(unmanaged)) exRows.push({ label: 'Passive pool', sub: 'reference', value: unmanaged, color: COLORS.unmanaged, dashed: true });

  const wwRows = groups.map((g) => {
    const ws = g.runs.map((r) => r.worstWeekPct).filter(isNum);
    return { label: name(g), sub: ws.length > 1 ? 'worst of runs' : null, value: ws.length ? Math.max(...ws) : null, dots: ws.length > 1 ? ws : null, color: color(g), valueText: ws.length ? pct(Math.max(...ws)) : DASH, valueCls: ws.length && Math.max(...ws) > budget ? 'neg' : '' };
  });
  const costRows = groups.map((g) => {
    const m = modelOf(index, g.model);
    const c = stats(g.runs.map(costPerWeek)).mean;
    const eng = isEngineRun(g.runs[0]);
    const note = c === 0 && m.costNote ? m.costNote.replace(/^\$0\s*/, '').replace(/^\((.*)\)$/, '$1') : null;
    return { label: name(g), sub: eng ? 'no LLM' : note, value: eng ? 0 : c, color: color(g), valueText: eng ? '$0' : money(c), valueCls: '' };
  });

  const multi = groups.filter((g) => g.runs.length > 1);
  const kind = all[0]?.kind === 'live' ? 'testnet' : 'replay';
  return h(
    'section',
    { class: 'wsection', 'aria-label': w.title },
    h(
      'div',
      { class: 'wsection-head' },
      h('div', null, h('h2', null, w.title), h('p', null, ...joinDot([dateRange(w.start, w.end), days(all[0]?.days), `limit ${pct(budget, 0)} a week`]), w.description ? h('span', { style: 'display:block;margin-top:4px;color:var(--text-3)' }, w.description) : null)),
      h('div', { class: 'tags' }, tag(kindLabel(all[0]), kind), w.heldOut ? tag('Held out', 'accent') : w.key === 'live' ? null : tag('Development')),
    ),
    h('div', { class: 'grid-cmp' }, panel('Value above holding, over time', chartEl), panel('Where each one ended', hbars(exRows, { labelWidth: 140 }), { aside: 'USD' })),
    h(
      'div',
      { class: 'grid2' },
      panel('Worst week vs the limit', hbars(wwRows, { fmt: (x) => pct(x), refs: [{ label: 'limit', value: budget, color: COLORS.budget, valueText: pct(budget, 0) }], labelWidth: 150, valueWidth: 64, minHi: budget }), { aside: 'negative = the worst week was a gain' }),
      panel('LLM cost per week', hbars(costRows, { fmt: (x) => money(x), labelWidth: 150, valueWidth: 64 })),
    ),
    h('div', { class: 'grid1' }, panel('Decisions', decisionsTable(index, groups), { aside: 'mean per run' })),
    multi.length ? h('div', { class: 'grid1' }, panel('Consistency across repeated runs', consistency(index, multi), { aside: 'same frozen configuration' })) : null,
  );
}

function decisionsTable(index, groups) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: 'table compact' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Decider'), h('th', { class: 'num', scope: 'col' }, 'Sessions'), h('th', { scope: 'col' }, 'Acted'), h('th', { class: 'num', scope: 'col', title: 'Overruled the engine' }, 'Overr.'), h('th', { class: 'num', scope: 'col', title: 'Rejections corrected' }, 'Rej.'), h('th', { class: 'num', scope: 'col', title: 'Forced holds' }, 'Forced'))),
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
            { title: n > 1 ? `mean over ${n} runs` : null },
            h('td', { title: modelLabel(index, g.model) }, h('span', { class: 'name' }, h('i', { class: 'sw', style: `--c:${modelColor(g.model, index)}` }), shortModel(modelLabel(index, g.model)))),
            h('td', { class: 'num' }, r1(sessions)),
            h('td', { class: 'nowrap' }, h('span', { class: 'acted', title: `${Math.round(share * 100)}% of sessions` }, h('span', { class: 'acted-bar', style: `width:${Math.max(2, share * 100)}%` })), h('small', { class: 'dim' }, ` ${r1(executed)}`)),
            h('td', { class: 'num' }, isEngineRun(g.runs[0]) ? DASH : r1(avg('deviating'))),
            h('td', { class: 'num' }, r1(avg('rejections'))),
            h('td', { class: 'num' }, r1(avg('forcedHolds'))),
          );
        }),
      ),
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
        h('div', { class: 'cons-model' }, h('i', { class: 'sw', style: `--c:${modelColor(g.model, index)}` }), shortModel(modelLabel(index, g.model))),
        h('div', { class: 'cons-stat' }, h('span', null, 'Above holding'), h('b', null, `${usd(st.mean)} ± ${money(st.sd)}`), h('span', null, `range ${usd(st.min)} to ${usd(st.max)}`)),
        h('div', { class: 'cons-stat' }, h('span', null, 'Worst week'), h('b', null, `${pct(ws.mean)} ± ${pct(ws.sd)}`)),
        h('ul', { class: 'passes' }, g.runs.map((r, i) => h('li', null, h('a', { href: runHref(r.runId) }, `Run ${i + 1}`), ' ', h('span', { class: signCls(r.excessVsHoldUsd) }, usd(r.excessVsHoldUsd)), h('small', null, ` · ${int(r.executed)} moves · ${int(r.deviating)} overruled`)))),
      );
    }),
  );
}

// ───────────────────────────── sortable table ─────────────────────────────

function runTable(ctx, runs) {
  const { index } = ctx;
  const cols = [
    { key: 'window', label: 'Window', get: (r) => windowShort(windowOf(index, r.window)), render: (v, r) => h('span', { class: 'nowrap', title: windowOf(index, r.window).title }, v, windowOf(index, r.window).heldOut ? h('small', { class: 'dim' }, ' · held out') : null) },
    { key: 'model', label: 'Decider', get: (r) => shortModel(modelLabel(index, r.model)), render: (v, r) => h('span', { class: 'name' }, h('i', { class: 'sw', style: `--c:${modelColor(r.model, index)}` }), v) },
    { key: 'pass', label: 'Pass', num: true, get: (r) => (r.pass ?? 0) + 1 },
    { key: 'kind', label: 'Kind', get: (r) => kindLabel(r), render: (v) => (v === 'TESTNET' ? tag('Testnet', 'testnet') : h('span', { class: 'dim' }, 'Replay')) },
    { key: 'ex', label: 'Above holding', num: true, money: true, get: (r) => r.excessVsHoldUsd },
    { key: 've', label: 'vs engine', num: true, money: true, get: (r) => vsEngine(index, r) },
    { key: 'vf', label: 'vs farmer', num: true, money: true, get: (r) => r.vsFarmerUsd },
    { key: 'vu', label: 'vs passive', num: true, money: true, get: (r) => r.excessVsUnmanagedUsd },
    { key: 'ww', label: 'Worst week', num: true, get: (r) => r.worstWeekPct, render: (v, r) => h('span', { class: isNum(v) && v > r.riskBudgetPct ? 'neg' : '' }, pct(v)) },
    { key: 'sessions', label: 'Sessions', num: true, get: (r) => r.sessions },
    { key: 'executed', label: 'Executed', num: true, get: (r) => r.executed },
    { key: 'deviating', label: 'Overruled', num: true, get: (r) => (isEngineRun(r) ? null : r.deviating) },
    { key: 'rejections', label: 'Rejections', num: true, get: (r) => r.rejections },
    { key: 'forced', label: 'Forced holds', num: true, get: (r) => r.forcedHolds },
    { key: 'cpw', label: 'LLM $ / week', num: true, get: (r) => (isEngineRun(r) ? null : costPerWeek(r)), render: (v) => (isNum(v) ? money(v) : DASH) },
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
      th.querySelector('.sort-ind').textContent = on ? (dir > 0 ? '▲' : '▼') : '';
    });
    tbody.replaceChildren(
      ...sorted.map((r) =>
        h(
          'tr',
          { class: 'clickable', tabindex: '0', 'aria-label': `Open ${modelLabel(index, r.model)} on ${windowOf(index, r.window).title}`, onclick: () => (location.hash = runHref(r.runId)), onkeydown: (e) => e.key === 'Enter' && (location.hash = runHref(r.runId)) },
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
  return h('div', { class: 'card' }, h('div', { class: 'table-wrap' }, h('table', { class: 'table sortable' }, h('thead', null, h('tr', null, ths)), tbody)));
}
