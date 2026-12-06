// Run explorer: the main chart (value above holding + session markers), the session lane and the session sheet.
import { drawKind, kindIcon, timeChart } from '../charts.js';
import { clear, h } from '../dom.js';
import { DASH, dateTime, int, shortDateTime, signCls, usd } from '../fmt.js';
import { runHref } from '../links.js';
import { isEngineRun, modelLabel, modelOf, sessionKind } from '../model.js';
import { COLORS, KINDS, KIND_ORDER, modelColor, shortModel } from '../theme.js';
import { kv } from '../ui.js';
import { dailyOnGrid, excessOf, onGrid, unmanagedExcessSeries } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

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
  const n = Number.parseInt(String(hex).replace('#', '').slice(0, 6), 16);
  return Number.isFinite(n) ? `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})` : `rgba(255,255,255,${a})`;
};
const pretty = (s) => String(s).replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

export function mainChart(container, ctx, summary, detail, engDetail, sessionParam) {
  const { index } = ctx;
  const color = modelColor(summary.model, index);
  const sessions = detail.sessions;
  const grid = detail.series.t;
  const kinds = sessions.map(sessionKind);
  const chartEl = h('div', { class: 'chart' });
  const lane = h('div', { class: 'lane', role: 'toolbar', 'aria-label': 'Sessions on the timeline (arrow keys to step)' });
  const side = h('aside', { class: 'card raised sheet', 'aria-live': 'polite', 'aria-label': 'Session detail' });
  const counts = Object.fromEntries(KIND_ORDER.map((k) => [k, kinds.filter((x) => x === k).length]));
  let selected = null;
  let u = null;
  let chartObj = null;
  let laneBtns = [];

  const legend = h(
    'div',
    { class: 'kind-legend', role: 'group', 'aria-label': 'Jump to the next session of a kind' },
    KIND_ORDER.map((k) =>
      h('button', { type: 'button', class: 'kl', disabled: counts[k] ? null : true, title: counts[k] ? `Jump to the next “${KINDS[k].label}” session` : null, onclick: () => jumpKind(k) }, kindIcon(k, 11, color), KINDS[k].label, h('b', null, String(counts[k]))),
    ),
  );

  container.append(
    h(
      'section',
      { class: 'card timeline-card', 'aria-label': 'Value above holding over time' },
      h('header', { class: 'card-head' }, h('h3', { class: 'card-title' }, 'Value above holding'), h('span', { class: 'chart-hint' }, 'Drag to zoom · double-click to reset · click a marker')),
      chartEl,
      h('div', { class: 'lane-wrap' }, lane),
      legend,
    ),
    side,
  );

  if (grid.length < 2) {
    chartEl.append(h('div', { class: 'empty' }, 'No hourly series in this run.'));
  } else {
    const series = [{ label: `${shortModel(modelLabel(index, summary.model))}`, color, values: excessOf(detail), width: 2.25 }];
    if (engDetail && engDetail.series.t.length > 1) series.push({ label: 'Engine alone', color: COLORS.engine, values: onGrid(grid, engDetail.series.t, excessOf(engDetail)), width: 1.5, dash: [6, 4], spanGaps: true });
    else {
      const e = dailyOnGrid(grid, detail, 'engine');
      if (e && !isEngineRun(summary)) series.push({ label: 'Engine alone (daily)', color: COLORS.engine, values: e, width: 1.5, dash: [6, 4], spanGaps: true, points: true });
    }
    const f = dailyOnGrid(grid, detail, 'farmer');
    if (f) series.push({ label: 'Naive farmer (daily)', color: COLORS.farmer, values: f, spanGaps: true, dash: [6, 5], width: 1.5 });
    const um = unmanagedExcessSeries(detail);
    if (um.some(isNum)) series.push({ label: 'Passive pool', color: COLORS.unmanaged, values: um, width: 1.25 });
    else {
      const ud = dailyOnGrid(grid, detail, 'unmanaged');
      if (ud) series.push({ label: 'Passive pool (daily)', color: COLORS.unmanaged, values: ud, width: 1.25, spanGaps: true });
    }
    series.push({ label: 'Holding', color: COLORS.hold, values: grid.map(() => 0), width: 1 });

    const draw = (pl) => {
      const c = pl.ctx;
      const dpr = devicePixelRatio || 1;
      const { left, top, width, height } = pl.bbox;
      c.save();
      c.beginPath();
      c.rect(left, top, width, height);
      c.clip();
      c.lineWidth = dpr;
      if (selected !== null && sessions[selected]) {
        const x = pl.valToPos(sessions[selected].t, 'x', true);
        c.strokeStyle = 'rgba(255,255,255,0.55)';
        c.beginPath();
        c.moveTo(x, top);
        c.lineTo(x, top + height);
        c.stroke();
      }
      if (pl.series[1]?.show) {
        const ys = pl.data[1];
        sessions.forEach((s, i) => {
          if (kinds[i] === 'hold' && i !== selected) return;
          const v = ys[nearestIdx(grid, s.t)];
          if (!isNum(v)) return;
          const small = width / dpr < 600;
          drawKind(c, kinds[i], pl.valToPos(s.t, 'x', true), pl.valToPos(v, 'y', true), (i === selected ? 7 : small ? 3.6 : 5) * dpr, color);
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
      kindIcon(kinds[i], kinds[i] === 'hold' ? 9 : 12, color),
    ),
  );
  lane.append(...laneBtns);
  if (!sessions.length) lane.append(h('span', { class: 'dim small lane-empty' }, 'No sessions recorded in this run.'));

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
      side.append(h('div', { class: 'empty' }, 'Choose a marker to open a session.'));
      return;
    }
    side.append(sessionSheet(sessions[selected], kinds[selected], selected, sessions.length, summary, index, color));
    side.append(
      h(
        'div',
        { class: 'sp-nav' },
        h('button', { type: 'button', class: 'btn small', disabled: selected === 0 ? true : null, onclick: () => select(selected - 1), 'aria-label': 'Previous session' }, '‹ Previous'),
        h('button', { type: 'button', class: 'btn small', onclick: () => nextEvent(-1), title: 'Previous session that was not a hold' }, '‹ Event'),
        h('button', { type: 'button', class: 'btn small', onclick: () => nextEvent(1), title: 'Next session that was not a hold' }, 'Event ›'),
        h('button', { type: 'button', class: 'btn small', disabled: selected === sessions.length - 1 ? true : null, onclick: () => select(selected + 1), 'aria-label': 'Next session' }, 'Next ›'),
      ),
    );
  }

  const p = Number.parseInt(sessionParam ?? '', 10);
  const firstEvent = ['deviated', 'rejected', 'forced', 'executed'].map((k) => kinds.indexOf(k)).find((i) => i >= 0);
  if (Number.isInteger(p) && p >= 0 && p < sessions.length) select(p, { updateHash: false });
  else if (sessions.length) select(firstEvent ?? 0, { updateHash: false });
  else renderSide();
  requestAnimationFrame(placeLane);

  return () => chartObj?.destroy();
}

function sessionSheet(s, k, i, n, summary, index, color) {
  const g = (v) => (isNum(v) ? h('span', { class: signCls(v) }, usd(v)) : h('span', { class: 'dim' }, 'pending'));
  const engineRun = isEngineRun(summary);
  const who = shortModel(modelOf(index, summary.model).label);
  return h(
    'div',
    { class: 'session' },
    h('div', { class: 'sp-head' }, h('span', { class: 'kind-label' }, kindIcon(k, 12, color), KINDS[k].label), h('span', { class: 'sp-count' }, `Session ${int(i + 1)} of ${int(n)}`)),
    h('div', { class: 'sp-time' }, dateTime(s.t)),
    s.trigger?.length ? h('div', { class: 'sp-trig' }, `Triggered by ${s.trigger.map(pretty).join(', ').toLowerCase()}`) : null,
    h(
      'div',
      { class: 'choice' },
      h('div', { class: 'choice-row' }, h('span', { class: 'cl' }, engineRun ? 'Engine decided' : `${who} chose`), h('b', null, s.chosen ?? DASH)),
      engineRun
        ? null
        : h(
            'div',
            { class: 'choice-row engine' },
            h('span', { class: 'cl' }, 'Engine’s own pick'),
            h('span', { class: 'v' }, s.engine ?? DASH),
            s.deviated ? h('span', { class: 'tag accent' }, 'Overruled') : s.engine ? h('span', { class: 'tag' }, 'Agrees') : null,
          ),
    ),
    h('blockquote', { class: `why${s.why ? '' : ' none'}` }, s.why ? `“${s.why}”` : 'No justification recorded.'),
    h(
      'dl',
      { class: 'facts' },
      h('dt', null, 'Decision'),
      h('dd', null, `${s.decision === 'PROPOSE' ? 'Propose' : s.decision === 'HOLD' ? 'Hold' : (s.decision ?? DASH)}${s.decision === 'PROPOSE' ? (s.executed ? ', executed' : ', not executed') : ''}`),
      h('dt', null, 'Session end'),
      h('dd', null, s.end ? pretty(s.end) : DASH),
      s.blockedBy ? [h('dt', null, 'Blocked by'), h('dd', { class: 'neg' }, s.blockedBy)] : null,
    ),
    h('div', { class: 'sp-stats' }, kv('Tools', int(s.tools)), kv('Requests', int(s.requests)), kv('Rejected', int(s.rejected), (s.rejected ?? 0) > 0 ? 'warn' : ''), kv('Day 1 vs hold', g(s.gradeD1Usd)), kv('Day 7 vs hold', g(s.gradeD7Usd))),
    h('p', { class: 'card-note' }, 'Grades: what the choice earned against holding over the next day and week, on the same price path (REPLAY, USD).'),
  );
}
