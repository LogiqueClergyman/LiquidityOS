// Pieces shared by several views.
import { sparseOnGrid, timeChart } from '../charts.js';
import { loadRun } from '../data.js';
import { h } from '../dom.js';
import { dailyOf, modelLabel, modelsOnWindow, windowOf } from '../model.js';
import { COLORS, modelColor } from '../theme.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

export function kpi(label, value, sub = null, cls = '') {
  return h('div', { class: `kpi ${cls}`.trim() }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null);
}

export const excessOf = (d) => d.series.nav.map((n, j) => (isNum(n) && isNum(d.series.hold[j]) ? n - d.series.hold[j] : null));

/** Values of a run on a grid (same grid → as-is, else nearest-point mapping). */
export function onGrid(grid, t, values) {
  if (t.length === grid.length && t[0] === grid[0] && t[t.length - 1] === grid[grid.length - 1]) return values;
  return sparseOnGrid(grid, t, values);
}

/** A daily cumulative series with a 0 at the window start, mapped onto a grid. */
export function dailyOnGrid(grid, detail, role) {
  const v = dailyOf(detail, role);
  if (!v) return null;
  const t = detail.dailyCumulative.t;
  const start = detail.summary?.start ?? grid[0];
  return sparseOnGrid(grid, [start, ...t], [0, ...v]);
}

/** Excess vs hold of every run on one window + the farmer / unmanaged baselines. */
export async function windowExcessChart(el, ctx, windowKey, { height = 280, sync = null } = {}) {
  const groups = modelsOnWindow(ctx.index, windowKey);
  const runs = groups.flatMap((g) => g.runs);
  const details = await Promise.all(runs.map((r) => loadRun(r).catch(() => null)));
  const base = details.find((d) => d && d.series.t.length > 1);
  if (!base) {
    el.append(h('div', { class: 'empty' }, `No series for ${windowOf(ctx.index, windowKey).title}`));
    return null;
  }
  const grid = base.series.t;
  const series = [];
  details.forEach((d, i) => {
    if (!d || d.series.t.length < 2) return;
    const r = runs[i];
    const multi = groups.find((g) => g.model === r.model)?.runs.length > 1;
    series.push({
      label: `${modelLabel(ctx.index, r.model)}${multi ? ` · pass ${(r.pass ?? 0) + 1}` : ''}`,
      color: modelColor(r.model, ctx.index),
      values: onGrid(grid, d.series.t, excessOf(d)),
      width: r.pass ? 1.4 : 2.2,
      dash: r.pass ? [5, 4] : undefined,
    });
  });
  const farmer = dailyOnGrid(grid, base, 'farmer');
  if (farmer) series.push({ label: 'Naive farmer (daily)', color: COLORS.farmer, values: farmer, spanGaps: true, dash: [7, 5], points: true, width: 1.6 });
  const um = base.series.unmanaged;
  if (um.some(isNum)) series.push({ label: 'Unmanaged LP', color: COLORS.unmanaged, values: onGrid(grid, base.series.t, um.map((u, j) => (isNum(u) && isNum(base.series.hold[j]) ? u - base.series.hold[j] : null))), dash: [3, 4], width: 1.4 });
  series.push({ label: 'Hold (= 0)', color: COLORS.hold, values: grid.map(() => 0), width: 1 });
  return timeChart(el, { t: grid, series, height, sync });
}

export const sectionHead = (title, sub = null, aside = null) => h('div', { class: 'section-head' }, h('div', null, h('h2', null, title), sub ? h('p', { class: 'muted' }, sub) : null), aside);
