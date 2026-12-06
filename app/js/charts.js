// Charts: uPlot (vendored, MIT) for time series; small HTML/SVG components for bars, gauges and waterfalls.
import uPlot from '../vendor/uplot/uPlot.esm.js';
import { h, s } from './dom.js';
import { DASH, axisDate, pct, share, shortDateTime, signCls, usd, usdShort } from './fmt.js';
import { COLORS, KINDS, kindColor } from './theme.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Inter, Arial, sans-serif';
const AXIS_FONT = `11px ${FONT}`;
const dpr = () => window.devicePixelRatio || 1;

const lastIdx = (arr, upTo = arr.length - 1) => {
  for (let i = Math.min(upTo, arr.length - 1); i >= 0; i--) if (arr[i] !== null && arr[i] !== undefined) return i;
  return -1;
};

let measureCtx = null;
function textWidth(text, font) {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/**
 * Time-series line chart. t: Unix seconds. series: [{ label, color, values, width, dash, spanGaps, points, show, endLabel }].
 * Options: legend (uPlot's, default on), tooltip (floating, default off), endLabels (direct labels at the line ends,
 * wide screens only). Returns { u, destroy, endLabels }.
 */
export function timeChart(el, opts) {
  const { t, series, height = 300, yFmt = usdShort, valFmt = usd, hooks = {}, sync = null, yRange = null, legend = true, tooltip = false } = opts;
  const endFmt = opts.endFmt ?? valFmt;
  const data = [t, ...series.map((x) => x.values)];
  const width = Math.max(280, Math.floor(el.clientWidth || 800));
  const wantEnd = Boolean(opts.endLabels) && window.matchMedia('(min-width: 735px)').matches;
  const labelFont = `600 12px ${FONT}`;
  const endText = (x) => {
    const arr = x.values;
    const i = lastIdx(arr);
    return i < 0 ? null : `${endFmt(arr[i])}  ${x.endLabel}`;
  };
  const padRight = wantEnd ? Math.ceil(Math.max(0, ...series.filter((x) => x.endLabel).map((x) => textWidth(endText(x) ?? '', labelFont))) + 26) : 22;
  const span = t.length > 1 ? t[t.length - 1] - t[0] : 0;

  const drawHooks = [...(hooks.draw ?? [])];
  if (wantEnd) drawHooks.push((u) => drawEndLabels(u, series, endFmt, labelFont));
  const allHooks = { ...hooks, draw: drawHooks };

  let tip = null;
  if (tooltip) {
    tip = h('div', { class: 'chart-tip', 'aria-hidden': 'true' });
    allHooks.setCursor = [...(hooks.setCursor ?? []), (u) => placeTip(u, tip, series, valFmt)];
  }

  const u = new uPlot(
    {
      width,
      height,
      padding: [14, padRight, 0, 4],
      tzDate: (ts) => uPlot.tzDate(new Date(ts * 1e3), 'Etc/UTC'),
      cursor: { sync: sync ? { key: sync } : undefined, points: { size: 8, width: 2 }, drag: { x: true, y: false, setScale: true } },
      legend: { show: legend, live: true },
      scales: { x: { time: true }, y: yRange ? { range: yRange } : {} },
      axes: [
        {
          stroke: COLORS.axis,
          font: AXIS_FONT,
          grid: { show: false },
          ticks: { show: false },
          gap: 8,
          size: 30,
          space: 70,
          values: (_u, vals) => vals.map((v) => axisDate(v, span)),
        },
        {
          stroke: COLORS.axis,
          font: AXIS_FONT,
          size: 52,
          gap: 8,
          grid: { stroke: COLORS.grid, width: 1 },
          ticks: { show: false },
          values: (_u, vals) => vals.map(yFmt),
        },
      ],
      series: [
        { label: 'UTC', value: (uu, v, _s, idx) => (idx == null ? `${shortDateTime(uu.data[0][lastIdx(uu.data[0])])} · latest` : v == null ? DASH : shortDateTime(v)) },
        ...series.map((x) => ({
          label: x.label,
          stroke: x.color,
          width: x.width ?? 2,
          dash: x.dash,
          fill: x.fill,
          spanGaps: x.spanGaps ?? false,
          show: x.show ?? true,
          points: x.points ? { show: true, size: 4, fill: x.color, stroke: x.color } : { show: false },
          value: (uu, v, sidx, idx) => {
            const arr = uu.data[sidx];
            const j = idx == null ? lastIdx(arr) : x.spanGaps ? lastIdx(arr, idx) : idx;
            const val = j < 0 ? null : arr[j];
            return val == null ? DASH : valFmt(val);
          },
        })),
      ],
      hooks: allHooks,
    },
    data,
    el,
  );
  if (tip) {
    u.over.append(tip);
    u.over.addEventListener('mouseleave', () => tip.classList.remove('on'));
  }
  const ro = new ResizeObserver(() => {
    const w = Math.floor(el.clientWidth);
    if (w > 0 && Math.abs(w - u.width) > 2) u.setSize({ width: w, height });
  });
  ro.observe(el);
  return {
    u,
    endLabels: wantEnd,
    destroy() {
      ro.disconnect();
      u.destroy();
    },
  };
}

/** Direct labels at the end of each line ("+$203  Gemini 4 Hydrogen"), pushed apart when they collide. */
function drawEndLabels(u, series, valFmt, font) {
  const c = u.ctx;
  const r = dpr();
  const items = [];
  series.forEach((x, i) => {
    const sIdx = i + 1;
    if (!x.endLabel || !u.series[sIdx]?.show) return;
    const arr = u.data[sIdx];
    const j = lastIdx(arr);
    if (j < 0) return;
    const px = u.valToPos(u.data[0][j], 'x', true);
    const py = u.valToPos(arr[j], 'y', true);
    items.push({ px, py, ty: py, value: valFmt(arr[j]), name: x.endLabel, color: x.color, strong: x.endStrong !== false });
  });
  if (!items.length) return;
  items.sort((a, b) => a.py - b.py);
  const gap = 17 * r;
  const top = u.bbox.top + 6 * r;
  const bottom = u.bbox.top + u.bbox.height - 4 * r;
  for (let i = 0; i < items.length; i++) items[i].ty = Math.max(items[i].ty, i ? items[i - 1].ty + gap : top);
  for (let i = items.length - 1; i >= 0; i--) items[i].ty = Math.min(items[i].ty, i < items.length - 1 ? items[i + 1].ty - gap : bottom);
  c.save();
  c.font = font.replace(/(\d+)px/, (_m, n) => `${n * r}px`);
  c.textBaseline = 'middle';
  c.textAlign = 'left';
  for (const it of items) {
    const x0 = it.px + 10 * r;
    c.fillStyle = it.color;
    c.beginPath();
    c.arc(it.px, it.py, 3.5 * r, 0, Math.PI * 2);
    c.fill();
    if (Math.abs(it.ty - it.py) > 2 * r) {
      c.strokeStyle = 'rgba(255,255,255,0.22)';
      c.lineWidth = r;
      c.beginPath();
      c.moveTo(it.px + 4 * r, it.py);
      c.lineTo(x0 - 2 * r, it.ty);
      c.stroke();
    }
    c.fillStyle = it.strong ? '#f5f5f7' : '#a1a1a6';
    c.fillText(it.value, x0, it.ty);
    const w = c.measureText(`${it.value}  `).width;
    c.fillStyle = it.color;
    c.fillText(it.name, x0 + w, it.ty);
  }
  c.restore();
}

function placeTip(u, tip, series, valFmt) {
  const idx = u.cursor.idx;
  if (idx == null || u.cursor.left < 0) {
    tip.classList.remove('on');
    return;
  }
  const rows = [];
  series.forEach((x, i) => {
    const sIdx = i + 1;
    if (!u.series[sIdx]?.show || x.tip === false) return;
    const arr = u.data[sIdx];
    const j = x.spanGaps ? lastIdx(arr, idx) : idx;
    const v = j < 0 ? null : arr[j];
    if (!isNum(v)) return;
    rows.push({ x, v });
  });
  rows.sort((a, b) => b.v - a.v);
  tip.replaceChildren(
    h('div', { class: 'tt-time' }, `${shortDateTime(u.data[0][idx])} UTC`),
    ...rows.map(({ x, v }) => h('div', { class: 'tt-row' }, swatch(x.color, Boolean(x.dash), true), h('span', null, x.tipLabel ?? x.label), h('b', null, valFmt(v)))),
  );
  tip.classList.add('on');
  const w = tip.offsetWidth;
  const left = u.cursor.left + 16 + w > u.over.clientWidth ? u.cursor.left - w - 16 : u.cursor.left + 16;
  tip.style.transform = `translate(${Math.max(0, left)}px, 8px)`;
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

// ───────────────────────────── session shapes ─────────────────────────────

/** Small SVG icon for a session kind (shape + colour; colour defaults to the run's series colour). */
export function kindIcon(kind, size = 12, seriesColor = '#FFFFFF') {
  const k = KINDS[kind] ?? KINDS.hold;
  const c = kindColor(kind, seriesColor);
  const sz = size;
  const m = sz / 2;
  let shape;
  switch (k.shape) {
    case 'diamond':
      shape = s('path', { d: `M${m} 0.8 L${sz - 0.8} ${m} L${m} ${sz - 0.8} L0.8 ${m} Z`, fill: c });
      break;
    case 'triangle':
      shape = s('path', { d: `M${m} 1 L${sz - 1} ${sz - 1.5} L1 ${sz - 1.5} Z`, fill: c });
      break;
    case 'square':
      shape = s('rect', { x: 1.5, y: 1.5, width: sz - 3, height: sz - 3, rx: 2, fill: c });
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
export function drawKind(ctx, kind, x, y, r, seriesColor) {
  const k = KINDS[kind] ?? KINDS.hold;
  ctx.fillStyle = kindColor(kind, seriesColor);
  ctx.strokeStyle = '#121215';
  ctx.lineWidth = 2 * dpr();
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
  ctx.stroke();
  ctx.fill();
}

export const swatch = (color, dashed = false, line = false) => h('i', { class: `sw${line ? ' line' : ''}${dashed ? ' dashed' : ''}`, style: `--c:${color}`, 'aria-hidden': 'true' });

// ───────────────────────────── horizontal bars ─────────────────────────────

/**
 * Horizontal bars with a zero line (negative values go left).
 * rows: [{ label, sub, value, color, dots: number[], err: [lo, hi], valueText, title, href, dashed }]
 * refs: [{ label, value, color }] vertical reference lines (budget, farmer…).
 */
export function hbars(rows, { fmt = usd, refs = [], domain = null, labelWidth = 170, valueWidth = 84, minHi = null } = {}) {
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
  const pad = (hi - lo) * 0.04;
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
      track.append(h('div', { class: `hb-bar${r.dashed ? ' outline' : ''}`, style: `left:${a}%;width:${Math.max(b - a, 0.8)}%;--c:${r.color}` }));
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
  if (!isNum(budgetPct)) return h('div', { class: 'gauge na' }, h('div', { class: 'g-text' }, 'no risk budget'));
  if (!isNum(worstPct)) return h('div', { class: 'gauge na' }, h('div', { class: 'g-track' }), h('div', { class: 'g-text' }, `not enough data · limit ${pct(budgetPct, 0)}`));
  const used = Math.max(0, worstPct);
  const max = Math.max(budgetPct * 1.25, used * 1.08);
  const ratio = used / budgetPct;
  const cls = ratio >= 1 ? 'over' : ratio >= 0.75 ? 'warn' : 'ok';
  const text =
    worstPct <= 0
      ? [h('b', null, 'No losing week'), compact ? null : h('small', null, ` · limit ${pct(budgetPct, 0)}`)]
      : [h('b', null, pct(worstPct)), ` of ${pct(budgetPct, 0)} limit`, compact ? null : h('small', null, ratio >= 1 ? ` · over (${Math.round(ratio * 100)}%)` : ` · ${Math.round(ratio * 100)}% used`)];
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
    h('div', { class: 'g-track' }, h('div', { class: 'g-fill', style: `width:${(used / max) * 100}%` }), h('div', { class: 'g-budget', style: `left:${(budgetPct / max) * 100}%`, title: `limit ${pct(budgetPct, 0)}` })),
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
  return h('div', { class: 'waterfall' }, segs.map((x) => row(x.label, x.a, x.b, x.color, x.value)), total ? row(total.label, 0, total.value, total.color, total.value, 'wf-total') : null);
}

// ───────────────────────────── stacked share bar ─────────────────────────────

const POOL_COLORS = ['#B387E8', '#F6C6E2', '#7D6BD1', '#D9D9DE', '#5E5CE6', '#E0B0F0', '#8E8E93'];
export function stackBar(entries) {
  const parts = entries.filter(([, v]) => isNum(v) && v > 0);
  const sum = parts.reduce((a, [, v]) => a + v, 0);
  if (sum < 0.999 && sum > 0) parts.push(['Idle / staked', 1 - sum]);
  if (!parts.length) return h('div', { class: 'empty' }, 'No pool share data');
  const colorOf = (name, i) => (/idle|other|reserve/i.test(name) ? '#3a3a40' : POOL_COLORS[i % POOL_COLORS.length]);
  return h(
    'div',
    { class: 'stackwrap' },
    h(
      'div',
      { class: 'stack', role: 'img', 'aria-label': parts.map(([k, v]) => `${k} ${share(v)}`).join(', ') },
      parts.map(([k, v], i) => h('div', { class: 'stack-seg', style: `flex:${v} 0 0;--c:${colorOf(k, i)}${/idle|other|reserve/i.test(k) ? ';color:#a1a1a6' : ''}`, title: `${k}: ${share(v, 1)}` }, v >= 0.09 ? share(v) : '')),
    ),
    h(
      'ul',
      { class: 'stack-legend' },
      parts.map(([k, v], i) => h('li', null, swatch(colorOf(k, i)), h('span', null, k), h('b', null, share(v, 1)))),
    ),
  );
}

/** Small inline bar list: [{ label, value, color }] with a shared max. */
export function miniBars(items, { color = COLORS.accent, fmt = (x) => String(x) } = {}) {
  const max = Math.max(1, ...items.map((x) => x.value ?? 0));
  return h(
    'ul',
    { class: 'minibars' },
    items.map((x) => h('li', null, h('span', { class: 'mb-label', title: x.label }, x.label), h('span', { class: 'mb-track' }, h('span', { class: 'mb-bar', style: `width:${((x.value ?? 0) / max) * 100}%;--c:${x.color ?? color}` })), h('b', null, fmt(x.value)))),
  );
}
