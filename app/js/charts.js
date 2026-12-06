// Charts: uPlot (vendored, MIT) for time series; small HTML/SVG components for bars, gauges and waterfalls.
import uPlot from '../vendor/uplot/uPlot.esm.js';
import { h, s } from './dom.js';
import { DASH, pct, share, shortDateTime, signCls, usd, usdShort } from './fmt.js';
import { COLORS, KINDS } from './theme.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const AXIS_FONT = '11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/**
 * Time-series line chart. t: Unix seconds. series: [{ label, color, values, width, dash, spanGaps, points, show }].
 * Returns { u, destroy }.
 */
export function timeChart(el, opts) {
  const { t, series, height = 300, yFmt = usdShort, valFmt = usd, hooks = {}, sync = null, yRange = null } = opts;
  const data = [t, ...series.map((x) => x.values)];
  const width = Math.max(300, Math.floor(el.clientWidth || 800));
  // When the cursor is off the chart (idx == null) the legend shows the last value: the end-of-window result.
  const lastOf = (arr) => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] !== null && arr[i] !== undefined) return arr[i];
    return null;
  };
  const u = new uPlot(
    {
      width,
      height,
      tzDate: (ts) => uPlot.tzDate(new Date(ts * 1e3), 'Etc/UTC'),
      cursor: { sync: sync ? { key: sync } : undefined, points: { size: 7 }, drag: { x: true, y: false, setScale: true } },
      legend: { live: true },
      scales: { x: { time: true }, y: yRange ? { range: yRange } : {} },
      axes: [
        { stroke: COLORS.axis, font: AXIS_FONT, grid: { stroke: COLORS.grid, width: 1 }, ticks: { stroke: COLORS.grid, width: 1 } },
        { stroke: COLORS.axis, font: AXIS_FONT, size: 58, grid: { stroke: COLORS.grid, width: 1 }, ticks: { stroke: COLORS.grid, width: 1 }, values: (_u, vals) => vals.map(yFmt) },
      ],
      series: [
        { label: 'UTC', value: (u, v, _s, idx) => (idx == null ? `${shortDateTime(lastOf(u.data[0]))} (latest)` : v == null ? DASH : shortDateTime(v)) },
        ...series.map((x) => ({
          label: x.label,
          stroke: x.color,
          width: x.width ?? 2,
          dash: x.dash,
          fill: x.fill,
          spanGaps: x.spanGaps ?? false,
          show: x.show ?? true,
          points: x.points ? { show: true, size: 5, fill: x.color, stroke: x.color } : { show: false },
          value: (u, v, sidx, idx) => {
            const x = idx == null ? lastOf(u.data[sidx]) : v;
            return x == null ? DASH : valFmt(x);
          },
        })),
      ],
      hooks,
    },
    data,
    el,
  );
  const ro = new ResizeObserver(() => {
    const w = Math.floor(el.clientWidth);
    if (w > 0 && Math.abs(w - u.width) > 2) u.setSize({ width: w, height });
  });
  ro.observe(el);
  return {
    u,
    destroy() {
      ro.disconnect();
      u.destroy();
    },
  };
}

/** Map sparse (t, v) points onto an x grid: values at the nearest grid index, null elsewhere. */
export function sparseOnGrid(grid, ts, vs) {
  const out = new Array(grid.length).fill(null);
  if (!grid.length) return out;
  const t0 = grid[0];
  const step = grid.length > 1 ? grid[1] - grid[0] : 1;
  ts.forEach((t, i) => {
    if (!isNum(t) || !isNum(vs[i])) return;
    let k = Math.round((t - t0) / step);
    k = Math.max(0, Math.min(grid.length - 1, k));
    if (Math.abs(grid[k] - t) > step * 1.5) {
      // irregular grid: binary search
      let lo = 0;
      let hi = grid.length - 1;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (grid[m] < t) lo = m + 1;
        else hi = m;
      }
      k = lo;
    }
    out[k] = vs[i];
  });
  return out;
}

// ───────────────────────────── shapes ─────────────────────────────

/** Small SVG icon for a session kind (shape + colour). */
export function kindIcon(kind, size = 12) {
  const k = KINDS[kind] ?? KINDS.hold;
  const c = k.color;
  const sz = size;
  const m = sz / 2;
  let shape;
  switch (k.shape) {
    case 'diamond':
      shape = s('path', { d: `M${m} 1 L${sz - 1} ${m} L${m} ${sz - 1} L1 ${m} Z`, fill: c });
      break;
    case 'triangle':
      shape = s('path', { d: `M${m} 1 L${sz - 1} ${sz - 1.5} L1 ${sz - 1.5} Z`, fill: c });
      break;
    case 'square':
      shape = s('rect', { x: 1.5, y: 1.5, width: sz - 3, height: sz - 3, rx: 1, fill: c });
      break;
    case 'dot':
      shape = s('circle', { cx: m, cy: m, r: sz / 4, fill: c });
      break;
    default:
      shape = s('circle', { cx: m, cy: m, r: m - 1.5, fill: c });
  }
  return s('svg', { width: sz, height: sz, viewBox: `0 0 ${sz} ${sz}`, 'aria-hidden': 'true', class: 'kind-icon' }, shape);
}

/** Draw a kind marker on a canvas (uPlot draw hook). */
export function drawKind(ctx, kind, x, y, r) {
  const k = KINDS[kind] ?? KINDS.hold;
  ctx.fillStyle = k.color;
  ctx.strokeStyle = '#0b0f17';
  ctx.lineWidth = 1.5 * devicePixelRatio;
  ctx.beginPath();
  switch (k.shape) {
    case 'diamond':
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
      break;
    case 'triangle':
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y + r * 0.8);
      ctx.lineTo(x - r, y + r * 0.8);
      ctx.closePath();
      break;
    case 'square':
      ctx.rect(x - r * 0.8, y - r * 0.8, r * 1.6, r * 1.6);
      break;
    default:
      ctx.arc(x, y, kind === 'hold' ? r * 0.45 : r * 0.8, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.stroke();
}

export const swatch = (color, dashed = false) => h('i', { class: `sw${dashed ? ' dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' });

// ───────────────────────────── horizontal bars ─────────────────────────────

/**
 * Horizontal bars with a zero line (negative values go left).
 * rows: [{ label, sub, value, color, dots: number[], err: [lo, hi], valueText, title, href, dashed }]
 * refs: [{ label, value, color }] vertical reference lines (budget, farmer…).
 */
export function hbars(rows, { fmt = usd, refs = [], domain = null, labelWidth = 170, valueWidth = 88, minHi = null } = {}) {
  const vals = [];
  for (const r of rows) {
    if (isNum(r.value)) vals.push(r.value);
    for (const d of r.dots ?? []) if (isNum(d)) vals.push(d);
    for (const e of r.err ?? []) if (isNum(e)) vals.push(e);
  }
  for (const r of refs) if (isNum(r.value)) vals.push(r.value);
  let lo = Math.min(0, ...vals);
  let hi = Math.max(0, ...vals, minHi ?? 0);
  if (domain) {
    lo = domain[0] ?? lo;
    hi = domain[1] ?? hi;
  }
  if (hi - lo < 1e-9) hi = lo + 1;
  const pad = (hi - lo) * 0.05;
  if (lo < 0) lo -= pad;
  if (hi > 0) hi += pad;
  const X = (v) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
  const z = X(0);
  const root = h('div', { class: 'hbars', style: `--lw:${labelWidth}px;--vw:${valueWidth}px` });
  for (const r of rows) {
    const track = h('div', { class: 'hb-track' }, h('div', { class: 'hb-zero', style: `left:${z}%` }));
    for (const ref of refs) if (isNum(ref.value)) track.append(h('div', { class: 'hb-ref', style: `left:${X(ref.value)}%;--c:${ref.color}` }));
    if (isNum(r.value)) {
      const a = Math.min(z, X(r.value));
      const b = Math.max(z, X(r.value));
      track.append(h('div', { class: `hb-bar${r.dashed ? ' outline' : ''}`, style: `left:${a}%;width:${Math.max(b - a, 0.6)}%;--c:${r.color}` }));
    }
    if (r.err && isNum(r.err[0]) && isNum(r.err[1])) {
      track.append(h('div', { class: 'hb-err', style: `left:${X(r.err[0])}%;width:${Math.max(0.3, X(r.err[1]) - X(r.err[0]))}%` }));
    }
    for (const d of r.dots ?? []) if (isNum(d)) track.append(h('div', { class: 'hb-dot', style: `left:${X(d)}%`, title: fmt(d) }));
    const label = h('div', { class: 'hb-label' }, swatch(r.color, r.dashed), h('span', { class: 'hb-name' }, r.href ? h('a', { href: r.href }, r.label) : r.label, r.sub ? h('small', null, r.sub) : null));
    root.append(h('div', { class: 'hb-row', title: r.title ?? null }, label, track, h('div', { class: `hb-val ${r.valueCls ?? signCls(r.value)}` }, r.valueText ?? fmt(r.value))));
  }
  if (refs.length) {
    root.append(
      h(
        'div',
        { class: 'hb-legend' },
        refs.filter((r) => isNum(r.value)).map((r) => h('span', null, h('i', { class: 'ref-key', style: `--c:${r.color}` }), `${r.label} ${r.valueText ?? fmt(r.value)}`)),
      ),
    );
  }
  return root;
}

// ───────────────────────────── risk gauge ─────────────────────────────

/** Worst week (% of NAV, positive = a loss) vs the weekly risk budget. */
export function gauge(worstPct, budgetPct, { compact = false } = {}) {
  if (!isNum(budgetPct)) return h('div', { class: 'gauge na' }, 'no risk budget');
  if (!isNum(worstPct)) return h('div', { class: 'gauge na' }, h('div', { class: 'g-track' }), h('div', { class: 'g-text' }, `not enough data · budget ${pct(budgetPct, 0)}`));
  const used = Math.max(0, worstPct);
  const max = Math.max(budgetPct * 1.35, used * 1.08);
  const ratio = used / budgetPct;
  const cls = ratio >= 1 ? 'over' : ratio >= 0.75 ? 'warn' : 'ok';
  const text =
    worstPct <= 0
      ? [h('b', null, '0%'), ` of ${pct(budgetPct, 0)}`, compact ? null : h('small', null, ` · worst 7-day window was a gain (${pct(-worstPct, 2, true)})`)]
      : [h('b', null, pct(worstPct)), ` of ${pct(budgetPct, 0)}`, compact ? null : h('small', null, ratio >= 1 ? ` · over budget (${Math.round(ratio * 100)}%)` : ` · ${Math.round(ratio * 100)}% of budget used`)];
  return h(
    'div',
    {
      class: `gauge ${cls}${compact ? ' compact' : ''}`,
      role: 'meter',
      'aria-valuemin': 0,
      'aria-valuemax': Number(max.toFixed(2)),
      'aria-valuenow': Number(used.toFixed(2)),
      'aria-label': `Worst week ${pct(worstPct)} against a ${pct(budgetPct, 0)} weekly risk budget`,
    },
    h('div', { class: 'g-track' }, h('div', { class: 'g-fill', style: `width:${(used / max) * 100}%` }), h('div', { class: 'g-budget', style: `left:${(budgetPct / max) * 100}%`, title: `budget ${pct(budgetPct, 0)}` })),
    h('div', { class: 'g-text' }, ...text),
  );
}

// ───────────────────────────── waterfall ─────────────────────────────

/** steps: [{ label, value, color }] → bars floating from the running total; total: { label, value, color }. */
export function waterfall(steps, total, { fmt = usd } = {}) {
  let cum = 0;
  const segs = steps.map((st) => {
    const a = cum;
    cum += isNum(st.value) ? st.value : 0;
    return { ...st, a, b: cum };
  });
  const vals = [0, ...segs.flatMap((x) => [x.a, x.b]), total?.value ?? 0].filter(isNum);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi - lo < 1e-9) hi = lo + 1;
  const pad = (hi - lo) * 0.04;
  lo -= lo < 0 ? pad : 0;
  hi += pad;
  const X = (v) => ((v - lo) / (hi - lo)) * 100;
  const row = (label, a, b, color, value, cls = '') =>
    h(
      'div',
      { class: `wf-row ${cls}` },
      h('div', { class: 'wf-label' }, label),
      h('div', { class: 'wf-track' }, h('div', { class: 'wf-zero', style: `left:${X(0)}%` }), h('div', { class: 'wf-bar', style: `left:${X(Math.min(a, b))}%;width:${Math.max(0.6, X(Math.max(a, b)) - X(Math.min(a, b)))}%;--c:${color}` })),
      h('div', { class: `wf-val ${signCls(value)}` }, fmt(value)),
    );
  return h(
    'div',
    { class: 'waterfall' },
    segs.map((x) => row(x.label, x.a, x.b, x.color, x.value)),
    total ? row(total.label, 0, total.value, total.color, total.value, 'wf-total') : null,
  );
}

// ───────────────────────────── stacked share bar ─────────────────────────────

const POOL_COLORS = ['#CC79A7', '#56B4E9', '#E69F00', '#009E73', '#F0E442', '#D55E00', '#A3ACB9'];
export function stackBar(entries) {
  const parts = entries.filter(([, v]) => isNum(v) && v > 0);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  if (sum < 0.999 && sum > 0) parts.push(['other / idle', 1 - sum]);
  if (!parts.length) return h('div', { class: 'empty' }, 'No pool share data');
  const colorOf = (name, i) => (/idle|other|reserve/i.test(name) ? '#3a4352' : POOL_COLORS[i % POOL_COLORS.length]);
  return h(
    'div',
    { class: 'stackwrap' },
    h(
      'div',
      { class: 'stack', role: 'img', 'aria-label': parts.map(([k, v]) => `${k} ${share(v)}`).join(', ') },
      parts.map(([k, v], i) => h('div', { class: 'stack-seg', style: `flex:${v} 0 0;--c:${colorOf(k, i)}`, title: `${k}: ${share(v, 1)}` }, v >= 0.09 ? share(v) : '')),
    ),
    h(
      'ul',
      { class: 'stack-legend' },
      parts.map(([k, v], i) => h('li', null, swatch(colorOf(k, i)), h('span', null, k), h('b', null, share(v, 1)))),
    ),
  );
}

/** Small inline bar list: [{ label, value }] with a shared max. */
export function miniBars(items, { color = '#56B4E9', fmt = (x) => String(x) } = {}) {
  const max = Math.max(1, ...items.map((x) => x.value ?? 0));
  return h(
    'ul',
    { class: 'minibars' },
    items.map((x) => h('li', null, h('span', { class: 'mb-label' }, x.label), h('span', { class: 'mb-track' }, h('span', { class: 'mb-bar', style: `width:${((x.value ?? 0) / max) * 100}%;--c:${x.color ?? color}` })), h('b', null, fmt(x.value)))),
  );
}
