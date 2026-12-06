// Run explorer: #/runs/<runId>[/<sessionIndex>]
import { drawKind, gauge, hbars, kindIcon, miniBars, stackBar, swatch, timeChart, waterfall } from '../charts.js';
import { dataState, loadRun, runById } from '../data.js';
import { chip, clear, h, panel } from '../dom.js';
import { DASH, compact, dateRange, dateTime, days, dur, int, money, pct, shortDateTime, signCls, usd } from '../fmt.js';
import { runHref } from '../links.js';
import {
  costPerWeek,
  engineRunFor,
  farmerExcess,
  isAgentRun,
  isEngineRun,
  kindLabel,
  modelLabel,
  modelOf,
  modelsOnWindow,
  selfStrategy,
  sessionKind,
  strategyRole,
  triggerCounts,
  unmanagedExcess,
  vsEngine,
  windowOf,
  windowsWithRuns,
} from '../model.js';
import { COLORS, KINDS, KIND_ORDER, modelColor, roleColor } from '../theme.js';
import { dailyOnGrid, excessOf, kpi, onGrid } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

function defaultRun(index) {
  const held = new Set(index.windows.filter((w) => w.heldOut).map((w) => w.key));
  const rs = index.runs;
  return rs.find((r) => held.has(r.window) && isAgentRun(r) && !r.pass) ?? rs.find((r) => isAgentRun(r)) ?? rs[0] ?? null;
}

export async function render(root, ctx, route) {
  const { index } = ctx;
  if (!index.runs.length) {
    root.append(h('div', { class: 'empty big' }, 'No runs in the data yet.'));
    return;
  }
  const askedId = route.parts[0] ?? null;
  let summary = askedId ? runById(askedId) : null;
  if (!summary) {
    summary = defaultRun(index);
    history.replaceState(null, '', runHref(summary.runId));
    if (askedId) root.append(h('div', { class: 'banner warn' }, `Run “${askedId}” is not in the data; showing ${summary.runId}.`));
  }
  const cleanups = [];
  root.append(selector(index, summary));
  root.append(header(index, summary));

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
  body.append(kpis(index, summary, detail));
  const explorer = h('div', { class: 'explorer' });
  body.append(explorer);
  cleanups.push(mainChart(explorer, ctx, summary, detail, engDetail, route.parts[1]));

  // lower panels
  const nav = h('div', { class: 'chart' });
  body.append(
    h(
      'div',
      { class: 'grid3' },
      riskPanel(summary, detail),
      attributionPanel(summary, detail),
      panel('Where the money was deployed', stackBar(Object.entries(detail.poolShare)), { aside: h('span', { class: 'muted small' }, 'share of deployed value over the run') }),
    ),
    h('div', { class: 'grid2' }, panel('NAV vs hold (USD)', nav, { aside: h('span', { class: 'muted small' }, kindLabel(summary)) }), processPanel(summary, detail)),
    strategiesPanel(summary, detail),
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
        { label: 'NAV', color: modelColor(summary.model, index), values: detail.series.nav, width: 2 },
        { label: 'Hold', color: COLORS.hold, values: detail.series.hold, width: 1.2, dash: [4, 3] },
        ...(unm.some(isNum) ? [{ label: 'Unmanaged LP', color: COLORS.unmanaged, values: unm, width: 1.2, dash: [2, 3] }] : []),
      ],
    });
    cleanups.push(() => c.destroy());
  } else nav.append(h('div', { class: 'empty' }, 'No hourly series.'));

  return () => cleanups.forEach((f) => f && f());
}

// ───────────────────────────── selector + header ─────────────────────────────

function selector(index, summary) {
  const wins = windowsWithRuns(index);
  const groups = modelsOnWindow(index, summary.window);
  const passes = groups.find((g) => g.model === summary.model)?.runs ?? [summary];
  const go = (id) => {
    if (id) location.hash = runHref(id);
  };
  const sel = (label, options, value, onchange) =>
    h('label', { class: 'sel' }, h('span', null, label), h('select', { onchange: (e) => onchange(e.target.value) }, options.map(([v, t]) => h('option', { value: v, selected: v === value }, t))));
  return h(
    'div',
    { class: 'selector' },
    sel(
      'Window',
      wins.map((w) => [w.key, `${w.title}${w.heldOut ? ' · held-out' : ''}`]),
      summary.window,
      (k) => {
        const gs = modelsOnWindow(index, k);
        const pickG = gs.find((g) => g.model === summary.model) ?? gs.find((g) => isAgentRun(g.runs[0])) ?? gs[0];
        go(pickG?.runs[0]?.runId);
      },
    ),
    sel(
      'Decider',
      groups.map((g) => [g.model, `${modelLabel(index, g.model)}${g.runs.length > 1 ? ` (${g.runs.length} passes)` : ''}`]),
      summary.model,
      (m) => go(groups.find((g) => g.model === m)?.runs[0]?.runId),
    ),
    sel(
      'Pass',
      passes.map((r) => [r.runId, `pass ${(r.pass ?? 0) + 1}${r.status !== 'done' ? ` · ${r.status}` : ''}`]),
      summary.runId,
      go,
    ),
    h('span', { class: 'sel-id muted small', title: 'run id' }, summary.runId),
  );
}

function header(index, r) {
  const w = windowOf(index, r.window);
  const m = modelOf(index, r.model);
  return h(
    'div',
    { class: 'run-head' },
    h('h1', null, h('i', { class: 'sw big', style: `--c:${modelColor(r.model, index)}` }), m.label, h('span', { class: 'muted' }, ` · ${w.title}`)),
    h(
      'div',
      { class: 'chips' },
      chip(kindLabel(r), r.kind === 'live' ? 'testnet' : 'replay'),
      w.heldOut ? chip('held-out', 'held') : r.kind === 'live' ? null : chip('development', 'dev'),
      chip(isEngineRun(r) ? 'engine only (no LLM)' : 'LLM decides · engine validates'),
      chip(`appetite: ${r.appetite ?? DASH}`),
      chip(`risk budget ${pct(r.riskBudgetPct, 0)} / week`),
      r.promptVersion ? chip(`prompt ${String(r.promptVersion).slice(0, 8)}`) : null,
      r.status !== 'done' ? chip(r.status, r.status === 'failed' ? 'bad' : 'live') : null,
    ),
    h('p', { class: 'muted small' }, `${dateRange(r.start, r.end)} · ${days(r.days)} · NAV ${money(r.navStartUsd)} → ${money(r.navEndUsd)} · ${w.description ?? ''}`),
  );
}

function kpis(index, r, detail) {
  const ve = vsEngine(index, r);
  const e = engineRunFor(index, r.window);
  return h(
    'div',
    { class: 'kpis' },
    kpi('Excess vs hold', h('span', { class: signCls(r.excessVsHoldUsd) }, usd(r.excessVsHoldUsd)), `${kindLabel(r)} · NAV − initial tokens held`, 'hero-kpi'),
    kpi('vs engine only', isEngineRun(r) ? h('span', { class: 'muted' }, '—') : h('span', { class: signCls(ve) }, usd(ve)), e && !isEngineRun(r) ? `engine ${usd(e.excessVsHoldUsd)} on the same window` : isEngineRun(r) ? 'this run is the engine (no LLM)' : 'no engine run on this window'),
    kpi('vs naive farmer', h('span', { class: signCls(r.vsFarmerUsd) }, usd(r.vsFarmerUsd)), isNum(farmerExcess(r)) ? `farmer ${usd(farmerExcess(r))}` : null),
    kpi('vs unmanaged LP', h('span', { class: signCls(r.excessVsUnmanagedUsd) }, usd(r.excessVsUnmanagedUsd)), isNum(unmanagedExcess(r)) ? `unmanaged ${usd(unmanagedExcess(r))}` : null),
    kpi('Worst week vs budget', gauge(r.worstWeekPct, r.riskBudgetPct, { compact: true }), 'rolling 7-day Δ(NAV − hold)'),
    kpi('Sessions', `${int(r.sessions)}`, `${int(r.executed)} executed · ${int(r.deviating)} deviated · ${int(detail.fires.length || r.ruleFires)} rule fires`),
    kpi('LLM cost', isEngineRun(r) ? h('span', { class: 'muted' }, '$0') : r.llmCostUsd === 0 && modelOf(index, r.model).costNote ? h('span', { class: 'small-val' }, modelOf(index, r.model).costNote) : money(r.llmCostUsd), isEngineRun(r) ? 'no LLM' : `${money(costPerWeek(r))}/week · ${compact((r.tokens?.input ?? 0) + (r.tokens?.output ?? 0))} tokens`),
  );
}

// ───────────────────────────── main chart + session timeline ─────────────────────────────

function nearestIdx(grid, t) {
  let lo = 0;
  let hi = grid.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (grid[m] < t) lo = m + 1;
    else hi = m;
  }
  if (lo > 0 && Math.abs(grid[lo - 1] - t) < Math.abs(grid[lo] - t)) lo--;
  return lo;
}
const alpha = (hex, a) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

function mainChart(container, ctx, summary, detail, engDetail, sessionParam) {
  const { index } = ctx;
  const sessions = detail.sessions;
  const grid = detail.series.t;
  const kinds = sessions.map(sessionKind);
  const chartEl = h('div', { class: 'chart' });
  const lane = h('div', { class: 'lane', role: 'toolbar', 'aria-label': 'Sessions on the timeline (arrow keys to step)' });
  const side = h('aside', { class: 'panel side', 'aria-live': 'polite' });
  const counts = Object.fromEntries(KIND_ORDER.map((k) => [k, kinds.filter((x) => x === k).length]));
  let selected = null;
  let u = null;
  let chartObj = null;
  let laneBtns = [];

  const legend = h(
    'div',
    { class: 'kind-legend' },
    KIND_ORDER.map((k) =>
      h(
        'button',
        { type: 'button', class: 'kl', disabled: counts[k] ? null : true, title: counts[k] ? `Jump to the next “${KINDS[k].label}” session` : null, onclick: () => jumpKind(k) },
        kindIcon(k, 12),
        `${KINDS[k].label}`,
        h('b', null, String(counts[k])),
      ),
    ),
  );

  container.append(
    h(
      'div',
      { class: 'panel main-chart' },
      h(
        'header',
        { class: 'panel-head' },
        h('div', null, h('h3', null, 'Excess vs hold over time'), h('div', { class: 'muted small' }, 'Drag to zoom · double-click to reset · click a marker to open the session')),
        h('div', { class: 'chips' }, chip(kindLabel(summary), summary.kind === 'live' ? 'testnet' : 'replay')),
      ),
      h('div', { class: 'panel-body' }, chartEl, h('div', { class: 'lane-wrap' }, h('div', { class: 'lane-labels' }, h('span', null, 'events'), h('span', null, 'holds')), lane), legend),
    ),
    side,
  );

  if (grid.length < 2) {
    chartEl.append(h('div', { class: 'empty' }, 'No hourly series in this run.'));
  } else {
    const series = [{ label: `${modelLabel(index, summary.model)} (this run)`, color: modelColor(summary.model, index), values: excessOf(detail), width: 2.4 }];
    if (engDetail && engDetail.series.t.length > 1) series.push({ label: 'Engine only (same window)', color: COLORS.engine, values: onGrid(grid, engDetail.series.t, excessOf(engDetail)), width: 1.6, dash: [6, 4] });
    else {
      const e = dailyOnGrid(grid, detail, 'engine');
      if (e && !isEngineRun(summary)) series.push({ label: 'Engine only (daily)', color: COLORS.engine, values: e, width: 1.6, dash: [6, 4], spanGaps: true, points: true });
    }
    const f = dailyOnGrid(grid, detail, 'farmer');
    if (f) series.push({ label: 'Naive farmer (daily)', color: COLORS.farmer, values: f, spanGaps: true, dash: [7, 5], points: true, width: 1.6 });
    const um = detail.series.unmanaged;
    if (um.some(isNum)) series.push({ label: 'Unmanaged LP', color: COLORS.unmanaged, values: um.map((x, j) => (isNum(x) && isNum(detail.series.hold[j]) ? x - detail.series.hold[j] : null)), width: 1.3, dash: [3, 4] });
    else {
      const ud = dailyOnGrid(grid, detail, 'unmanaged');
      if (ud) series.push({ label: 'Unmanaged LP (daily)', color: COLORS.unmanaged, values: ud, width: 1.3, dash: [3, 4], spanGaps: true, points: true });
    }
    series.push({ label: 'Hold (= 0)', color: COLORS.hold, values: grid.map(() => 0), width: 1 });

    const draw = (pl) => {
      const c = pl.ctx;
      const dpr = devicePixelRatio || 1;
      const { left, top, width, height } = pl.bbox;
      c.save();
      c.beginPath();
      c.rect(left, top, width, height);
      c.clip();
      c.lineWidth = dpr;
      c.setLineDash([3 * dpr, 4 * dpr]);
      sessions.forEach((s, i) => {
        if (kinds[i] === 'hold') return;
        const x = pl.valToPos(s.t, 'x', true);
        c.strokeStyle = alpha(KINDS[kinds[i]].color, 0.22);
        c.beginPath();
        c.moveTo(x, top);
        c.lineTo(x, top + height);
        c.stroke();
      });
      if (selected !== null && sessions[selected]) {
        const x = pl.valToPos(sessions[selected].t, 'x', true);
        c.setLineDash([]);
        c.lineWidth = 1.5 * dpr;
        c.strokeStyle = 'rgba(255,255,255,0.75)';
        c.beginPath();
        c.moveTo(x, top);
        c.lineTo(x, top + height);
        c.stroke();
      }
      c.setLineDash([]);
      if (pl.series[1]?.show) {
        const ys = pl.data[1];
        sessions.forEach((s, i) => {
          if (kinds[i] === 'hold' && i !== selected) return;
          const v = ys[nearestIdx(grid, s.t)];
          if (!isNum(v)) return;
          drawKind(c, kinds[i], pl.valToPos(s.t, 'x', true), pl.valToPos(v, 'y', true), (i === selected ? 7.5 : 5.5) * dpr);
        });
      }
      c.restore();
    };
    chartObj = timeChart(chartEl, {
      t: grid,
      series,
      height: 340,
      sync: `run-${summary.runId}`,
      hooks: { draw: [draw], setSize: [() => placeLane()], setScale: [(_u, key) => key === 'x' && placeLane()] },
    });
    u = chartObj.u;
    u.over.addEventListener('click', (e) => {
      if (!sessions.length) return;
      const t = u.posToVal(e.offsetX, 'x');
      let best = null;
      let bestD = Infinity;
      sessions.forEach((s, i) => {
        const d = Math.abs(u.valToPos(s.t, 'x') - e.offsetX) + (kinds[i] === 'hold' ? 6 : 0);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      if (best !== null && bestD < 16 && isNum(t)) select(best);
    });
  }

  // lane buttons
  laneBtns = sessions.map((s, i) =>
    h(
      'button',
      {
        type: 'button',
        class: `mk mk-${kinds[i]}`,
        tabindex: '-1',
        'aria-label': `${KINDS[kinds[i]].label} · ${dateTime(s.t)} · ${s.chosen ?? ''}`,
        title: `${KINDS[kinds[i]].label} · ${shortDateTime(s.t)}\n${s.chosen ?? ''}`,
        onclick: () => select(i),
      },
      kindIcon(kinds[i], kinds[i] === 'hold' ? 9 : 13),
    ),
  );
  lane.append(...laneBtns);
  if (!sessions.length) lane.append(h('span', { class: 'muted small lane-empty' }, 'No sessions recorded in this run.'));

  function placeLane() {
    if (!u || !laneBtns.length) return;
    const off = u.over.getBoundingClientRect().left - lane.getBoundingClientRect().left;
    const { min, max } = u.scales.x;
    sessions.forEach((s, i) => {
      const b = laneBtns[i];
      const vis = s.t >= min && s.t <= max;
      b.style.display = vis ? '' : 'none';
      if (vis) b.style.left = `${off + u.valToPos(s.t, 'x')}px`;
    });
  }

  function select(i, { focus = false, updateHash = true } = {}) {
    if (i === null || i < 0 || i >= sessions.length) return;
    selected = i;
    laneBtns.forEach((b, j) => {
      b.classList.toggle('sel', j === i);
      b.tabIndex = j === i ? 0 : -1;
    });
    if (focus) laneBtns[i].focus();
    renderSide();
    if (u) u.redraw(false, false);
    if (updateHash) history.replaceState(null, '', runHref(summary.runId, i));
  }
  function jumpKind(k) {
    const n = sessions.length;
    for (let d = 1; d <= n; d++) {
      const j = ((selected ?? -1) + d) % n;
      if (kinds[j] === k) return select(j);
    }
  }
  const nextEvent = (dir) => {
    for (let j = (selected ?? -1) + dir; j >= 0 && j < sessions.length; j += dir) if (kinds[j] !== 'hold') return select(j);
  };

  lane.addEventListener('keydown', (e) => {
    if (selected === null) return;
    if (e.key === 'ArrowRight') select(Math.min(sessions.length - 1, selected + 1), { focus: true });
    else if (e.key === 'ArrowLeft') select(Math.max(0, selected - 1), { focus: true });
    else return;
    e.preventDefault();
  });

  function renderSide() {
    clear(side);
    if (selected === null) {
      side.append(h('div', { class: 'empty' }, 'Click a marker to open a session.'));
      return;
    }
    const s = sessions[selected];
    const k = kinds[selected];
    side.append(sessionCard(s, k, selected, sessions.length, summary, index));
    side.append(
      h(
        'div',
        { class: 'sp-nav' },
        h('button', { type: 'button', class: 'btn small', disabled: selected === 0 ? true : null, onclick: () => select(selected - 1) }, '← Prev'),
        h('button', { type: 'button', class: 'btn small', onclick: () => nextEvent(-1) }, '⇠ event'),
        h('button', { type: 'button', class: 'btn small', onclick: () => nextEvent(1) }, 'event ⇢'),
        h('button', { type: 'button', class: 'btn small', disabled: selected === sessions.length - 1 ? true : null, onclick: () => select(selected + 1) }, 'Next →'),
      ),
    );
  }

  // initial selection
  const p = Number.parseInt(sessionParam ?? '', 10);
  const firstEvent = ['deviated', 'rejected', 'forced', 'executed'].map((k) => kinds.indexOf(k)).find((i) => i >= 0);
  if (Number.isInteger(p) && p >= 0 && p < sessions.length) select(p, { updateHash: false });
  else if (sessions.length) select(firstEvent ?? 0, { updateHash: false });
  else renderSide();
  requestAnimationFrame(placeLane);

  return () => chartObj?.destroy();
}

function sessionCard(s, k, i, n, summary, index) {
  const g = (v) => (isNum(v) ? h('span', { class: signCls(v) }, usd(v)) : h('span', { class: 'muted' }, 'pending'));
  const engineRun = isEngineRun(summary);
  return h(
    'div',
    { class: 'session' },
    h('div', { class: 'sp-head' }, h('span', { class: `kind-pill k-${k}` }, kindIcon(k, 12), KINDS[k].label), h('span', { class: 'muted small' }, `session ${i + 1} / ${n}`)),
    h('div', { class: 'sp-time' }, dateTime(s.t)),
    h('div', { class: 'chips' }, (s.trigger ?? []).map((t) => chip(t, 'trig'))),
    h(
      'div',
      { class: 'choice' },
      h('div', { class: 'choice-row' }, h('span', { class: 'cl' }, engineRun ? 'Engine decision' : `${modelOf(index, summary.model).label} chose`), h('b', null, s.chosen ?? DASH)),
      engineRun ? null : h('div', { class: `choice-row ${s.deviated ? 'dev' : ''}` }, h('span', { class: 'cl' }, 'Engine’s own pick'), h('span', null, s.engine ?? DASH), s.deviated ? chip('deviated', 'devchip') : s.engine ? chip('agrees', 'agree') : null),
    ),
    h(
      'dl',
      { class: 'facts' },
      h('dt', null, 'Decision'),
      h('dd', null, `${s.decision ?? DASH}${s.decision === 'PROPOSE' ? (s.executed ? ' · executed' : ' · not executed') : ''}`),
      h('dt', null, 'Session end'),
      h('dd', null, s.end ?? DASH),
      s.blockedBy ? [h('dt', null, 'Blocked by'), h('dd', { class: 'neg' }, s.blockedBy)] : null,
    ),
    h('blockquote', { class: 'why' }, s.why ? `“${s.why}”` : 'No justification recorded.'),
    h(
      'div',
      { class: 'sp-stats' },
      stat('Tools', int(s.tools)),
      stat('Requests', int(s.requests)),
      stat('Rejected', int(s.rejected), (s.rejected ?? 0) > 0 ? 'warn' : ''),
      stat('Day 1 vs HOLD', g(s.gradeD1Usd)),
      stat('Day 7 vs HOLD', g(s.gradeD7Usd)),
    ),
    h('p', { class: 'muted tiny' }, 'Grades: realized value of the choice vs HOLD on the same price path (REPLAY), USD.'),
  );
}
const stat = (label, value, cls = '') => h('div', { class: `st ${cls}`.trim() }, h('span', null, label), h('b', null, value));

// ───────────────────────────── panels ─────────────────────────────

function riskPanel(r, detail) {
  const rows = detail.strategies
    .filter((st) => isNum(st.worstWeekPct) && strategyRole(st, r) !== 'hold')
    .map((st) => {
      const role = strategyRole(st, r);
      return { label: role === 'self' ? 'This run' : st.label, value: st.worstWeekPct, color: role === 'self' ? modelColor(r.model) : roleColor(role), valueText: pct(st.worstWeekPct), valueCls: st.worstWeekPct > r.riskBudgetPct ? 'neg' : '' };
    });
  return panel(
    'Risk: worst week vs budget',
    [
      gauge(r.worstWeekPct, r.riskBudgetPct),
      rows.length ? h('div', { class: 'card-sub' }, 'Worst rolling week, all strategies (positive = loss, % of NAV)') : null,
      rows.length ? hbars(rows, { fmt: (x) => pct(x), refs: [{ label: 'budget', value: r.riskBudgetPct, color: '#FF7043', valueText: pct(r.riskBudgetPct, 0) }], labelWidth: 130, valueWidth: 60 }) : null,
    ],
    { aside: h('span', { class: 'muted small' }, `${r.appetite ?? ''} · stress limit separate`) },
  );
}

function attributionPanel(r, detail) {
  const self = selfStrategy(detail);
  const a = self ? { feesUsd: self.feesUsd, incentivesUsd: self.incentivesUsd, stakingUsd: self.stakingUsd, costsUsd: self.costsUsd } : (r.attribution ?? {});
  const vals = [a.feesUsd, a.incentivesUsd, a.stakingUsd, a.costsUsd];
  if (!vals.some(isNum)) return panel('Attribution', h('div', { class: 'empty' }, 'No attribution data.'));
  const earned = (a.feesUsd ?? 0) + (a.incentivesUsd ?? 0) + (a.stakingUsd ?? 0) - Math.abs(a.costsUsd ?? 0);
  const ex = r.excessVsHoldUsd;
  const steps = [
    { label: 'Swap fees', value: a.feesUsd ?? 0, color: '#56B4E9' },
    { label: 'Incentives (LARI / farm)', value: a.incentivesUsd ?? 0, color: '#CC79A7' },
    { label: 'HBAR staking', value: a.stakingUsd ?? 0, color: '#009E73' },
    { label: 'Costs (gas, swaps)', value: -Math.abs(a.costsUsd ?? 0), color: '#D55E00' },
  ];
  if (isNum(ex)) steps.push({ label: 'Price effect (vs hold)', value: ex - earned, color: '#A3ACB9' });
  return panel('Where the excess came from', [waterfall(steps, isNum(ex) ? { label: 'Excess vs hold', value: ex, color: modelColor(r.model) } : null), h('p', { class: 'muted tiny' }, 'Price effect = excess − (fees + incentives + staking − costs): the value change of tokens held in pools vs holding them.')], {
    aside: h('span', { class: 'muted small' }, 'USD, REPLAY'),
  });
}

function processPanel(r, detail) {
  const rs = r.requestStats;
  const kinds = detail.sessions.map(sessionKind);
  const kindItems = KIND_ORDER.map((k) => ({ label: KINDS[k].label, value: kinds.filter((x) => x === k).length, color: KINDS[k].color }));
  const trig = triggerCounts(detail.sessions)
    .slice(0, 7)
    .map(([label, value]) => ({ label, value }));
  return panel(
    'Process',
    [
      h(
        'div',
        { class: 'stat-grid' },
        stat('Sessions', int(r.sessions)),
        stat('Executed', int(r.executed)),
        stat('Rule fires', int(r.ruleFires)),
        stat('Deviated / agreed', `${int(r.deviating)} / ${int(r.agreeing)}`),
        stat('Rejections corrected', int(r.rejections)),
        stat('Forced holds', int(r.forcedHolds)),
        stat('LLM cost', isEngineRun(r) || !r.llmCostUsd ? '$0' : money(r.llmCostUsd, r.llmCostUsd < 1 ? 4 : 2)),
        stat('Cost / session', r.sessions && !isEngineRun(r) && r.llmCostUsd ? money(r.llmCostUsd / r.sessions, 4) : '$0'),
        stat('Tokens in / out', `${compact(r.tokens?.input)} / ${compact(r.tokens?.output)}`),
        stat('Cache read', compact(r.tokens?.cacheRead)),
        stat('Requests', rs ? int(rs.requests) : DASH),
        stat('Failed attempts', rs ? int(rs.failedAttempts) : DASH, rs?.failedAttempts ? 'warn' : ''),
        stat('Retries', rs ? int(rs.retries) : DASH),
        stat('Unrecovered', rs ? int(rs.unrecovered) : DASH, rs?.unrecovered ? 'bad' : ''),
        ...(rs && rs.tierFallbacks ? [stat('Flex → standard', int(rs.tierFallbacks))] : []),
        stat('Runtime', dur(r.runtimeSec)),
        stat('Prompt', r.promptVersion ? String(r.promptVersion).slice(0, 10) : DASH),
      ),
      h('div', { class: 'twocol' }, h('div', null, h('div', { class: 'card-sub' }, 'Session outcomes'), miniBars(kindItems)), h('div', null, h('div', { class: 'card-sub' }, 'Triggers'), trig.length ? miniBars(trig, { color: '#56B4E9' }) : h('div', { class: 'empty' }, 'none'))),
    ],
    { aside: rs ? h('span', { class: 'muted small' }, `request reliability ${rs.requests ? `${(((rs.requests - rs.unrecovered) / rs.requests) * 100).toFixed(1)}%` : DASH}`) : null },
  );
}

function strategiesPanel(r, detail) {
  if (!detail.strategies.length) return panel('Strategies on this window', h('div', { class: 'empty' }, 'No strategy results.'));
  const self = selfStrategy(detail);
  const rows = [...detail.strategies].sort((a, b) => (b.excessVsHoldUsd ?? -Infinity) - (a.excessVsHoldUsd ?? -Infinity));
  return panel(
    'All strategies on this window',
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'data-table' },
        h(
          'thead',
          null,
          h('tr', null, ['Strategy', 'Excess vs hold', 'This run vs it', 'Worst week', 'Fees', 'Incentives', 'Staking', 'Costs'].map((t, i) => h('th', { class: i ? 'num' : '' }, t))),
        ),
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
              h('td', null, h('span', { class: 'strat' }, swatch(isSelf ? modelColor(r.model) : roleColor(role), !isSelf), h('span', null, h('b', null, st.label), st.description ? h('small', null, st.description) : null))),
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
    { aside: h('span', { class: 'muted small' }, 'same pot, data, triggers, ledger and costs') },
  );
}

function movesPanel(r, detail) {
  const items = [...detail.switches].sort((a, b) => a.t - b.t);
  return h(
    'div',
    { class: 'grid2' },
    panel(
      `Executed position changes (${items.length})`,
      items.length
        ? h(
            'ul',
            { class: 'moves' },
            items.map((m) => h('li', null, h('span', { class: 'mono muted' }, shortDateTime(m.t)), chip(m.kind ?? 'move', m.kind === 'rule' ? 'rule' : 'trig'), h('span', null, m.chosen ?? DASH), h('span', { class: 'num muted' }, isNum(m.notionalUsd) ? money(m.notionalUsd, 0) : ''))),
          )
        : h('div', { class: 'empty' }, 'No executed moves.'),
    ),
    panel(
      'Notes',
      detail.notes.length ? h('ul', { class: 'notes' }, detail.notes.map((n) => h('li', null, n))) : h('div', { class: 'empty' }, 'No notes.'),
      { aside: dataState().sample ? chip('sample data', 'sample') : null },
    ),
  );
}
