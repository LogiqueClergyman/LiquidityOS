// Pieces shared by several views.
import { sparseOnGrid, timeChart } from '../charts.js';
import { loadRun } from '../data.js';
import { h } from '../dom.js';
import { dailyOf, isEngineRun, modelLabel, modelsOnWindow, windowOf } from '../model.js';
import { COLORS, modelColor, shortModel } from '../theme.js';
import { stat } from '../ui.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

export const kpi = (label, value, sub = null, cls = '') => stat(label, value, sub, cls);

/** Short window name for controls: "Week A", "13 weeks", "Dev week", "Live". */
export function windowShort(w) {
  if (!w) return '';
  if (w.key === 'live') return 'Live';
  const m = /week\s+([A-Z0-9]+)\b/i.exec(w.title ?? '');
  if (m && w.heldOut) return `Week ${m[1]}`;
  const d = isNum(w.end) && isNum(w.start) ? (w.end - w.start) / 86400 : 0;
  if (d > 14) return `${Math.round(d / 7)} weeks`;
  if (/develop/i.test(w.title ?? '')) return 'Dev week';
  return w.title ?? w.key;
}

export const excessOf = (d) => d.series.nav.map((n, j) => (isNum(n) && isNum(d.series.hold[j]) ? n - d.series.hold[j] : null));
export const unmanagedExcessSeries = (d) => d.series.unmanaged.map((u, j) => (isNum(u) && isNum(d.series.hold[j]) ? u - d.series.hold[j] : null));

/** Sorted union of several time grids. */
export function unionGrid(grids) {
  const set = new Set();
  for (const g of grids) for (const t of g) if (isNum(t)) set.add(t);
  return [...set].sort((a, b) => a - b);
}

/** Values of a series on another grid: exact time matches, null elsewhere (draw with spanGaps). */
export function onGrid(grid, t, values) {
  if (t.length === grid.length && t[0] === grid[0] && t[t.length - 1] === grid[grid.length - 1]) return values;
  const m = new Map();
  t.forEach((x, i) => m.set(x, values[i]));
  if (t.some((x) => !m.has(x))) return sparseOnGrid(grid, t, values);
  const out = grid.map((x) => (m.has(x) ? m.get(x) : null));
  return out.some(isNum) ? out : sparseOnGrid(grid, t, values);
}

/** A daily cumulative series with a 0 at the window start, mapped onto a grid. */
export function dailyOnGrid(grid, detail, role) {
  const v = dailyOf(detail, role);
  if (!v) return null;
  const t = detail.dailyCumulative.t;
  const start = detail.summary?.start ?? grid[0];
  return sparseOnGrid(grid, [start, ...t], [0, ...v]);
}

/**
 * Excess vs hold of every run on one window + the farmer / passive pool baselines.
 * Returns { grid, series } (null when no run has a series).
 */
export async function windowSeries(ctx, windowKey, { models = null, dailyPassive = false } = {}) {
  const groups = modelsOnWindow(ctx.index, windowKey).filter((g) => !models || models.includes(g.model));
  const runs = groups.flatMap((g) => g.runs);
  const details = await Promise.all(runs.map((r) => loadRun(r).catch(() => null)));
  const ok = details.map((d, i) => ({ d, r: runs[i] })).filter((x) => x.d && x.d.series.t.length > 1);
  if (!ok.length) return null;
  const grid = unionGrid(ok.map((x) => x.d.series.t));
  const base = ok.find((x) => isEngineRun(x.r))?.d ?? ok[0].d;
  const series = [];
  for (const { d, r } of ok) {
    const multi = groups.find((g) => g.model === r.model)?.runs.length > 1;
    const sameModel = ok.filter((x) => x.r.model === r.model);
    const passLabel = multi ? (sameModel.every((x) => (x.r.pass ?? 0) === 0) ? ` · run ${sameModel.indexOf(sameModel.find((x) => x.r === r)) + 1}` : ` · pass ${(r.pass ?? 0) + 1}`) : '';
    const second = multi && sameModel.indexOf(sameModel.find((x) => x.r === r)) > 0;
    const label = shortModel(modelLabel(ctx.index, r.model));
    series.push({
      key: r.runId,
      model: r.model,
      label: `${label}${passLabel}`,
      color: modelColor(r.model, ctx.index),
      values: onGrid(grid, d.series.t, excessOf(d)),
      width: second ? 1.5 : 2.25,
      dash: second ? [5, 4] : undefined,
      spanGaps: true,
      endLabel: second ? null : label,
    });
  }
  const farmer = dailyOnGrid(grid, base, 'farmer');
  if (farmer) series.push({ key: 'farmer', label: 'Naive farmer', color: COLORS.farmer, values: farmer, spanGaps: true, dash: [6, 5], width: 1.6, endLabel: 'Naive farmer', endStrong: false });
  const umDaily = dailyPassive ? dailyOnGrid(grid, base, 'unmanaged') : null;
  const um = unmanagedExcessSeries(base);
  if (umDaily) series.push({ key: 'passive', label: 'Passive pool', color: COLORS.unmanaged, values: umDaily, spanGaps: true, width: 1.75, endLabel: 'Passive pool', endStrong: false });
  else if (um.some(isNum)) series.push({ key: 'passive', label: 'Passive pool', color: COLORS.unmanaged, values: onGrid(grid, base.series.t, um), spanGaps: true, width: 1.25, endLabel: 'Passive pool', endStrong: false });
  series.push({ key: 'hold', label: 'Holding', color: COLORS.hold, values: grid.map(() => 0), width: 1, tip: false });
  return { grid, series };
}

/** Chart of windowSeries() into el. */
export async function windowExcessChart(el, ctx, windowKey, { height = 280, sync = null, legend = true, endLabels = false, tooltip = false } = {}) {
  const ws = await windowSeries(ctx, windowKey);
  if (!ws) {
    el.append(h('div', { class: 'empty' }, `No series for ${windowOf(ctx.index, windowKey).title}`));
    return null;
  }
  return timeChart(el, { t: ws.grid, series: ws.series, height, sync, legend, endLabels, tooltip });
}

export const sectionHead = (title, sub = null, aside = null) =>
  h('div', { class: 'section-row' }, h('div', null, h('h2', { class: 'section-title' }, title), sub ? h('p', { class: 'section-sub' }, sub) : null), aside);
