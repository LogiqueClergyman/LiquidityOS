// UI building blocks shared by the app pages: page header, segmented control, stat row, icons.
import { h, s } from './dom.js';

/** Large page title with an eyebrow and a short subtitle. */
export function pageHeader({ eyebrow = null, title, sub = null, color = null }) {
  return h(
    'header',
    { class: 'page-header' },
    eyebrow ? h('span', { class: 'eyebrow' }, eyebrow) : null,
    h('h1', null, color ? h('i', { class: 'sw big', style: `--c:${color}`, 'aria-hidden': 'true' }) : null, title),
    sub ? h('p', { class: 'page-sub' }, sub) : null,
  );
}

/** Join parts with a quiet separator: ['a', 'b'] → a · b */
export function joinDot(parts) {
  const out = [];
  for (const p of parts.filter((x) => x !== null && x !== undefined && x !== false && x !== '')) {
    if (out.length) out.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'));
    out.push(p);
  }
  return out;
}

let pendingFocus = null;

/**
 * Segmented control (radio group). options: [{ value, label, color?, sub? }]. Selecting calls onChange(value).
 * Arrow keys move focus, Enter / Space selects. On small screens (collapse) it becomes a native select.
 */
export function segmented({ label, options, value, onChange, collapse = true }) {
  const id = `seg-${label.replace(/\W+/g, '-').toLowerCase()}`;
  const pick = (v) => {
    if (v === value) return;
    pendingFocus = label;
    onChange(v);
  };
  const buttons = options.map((o) =>
    h(
      'button',
      {
        type: 'button',
        role: 'radio',
        'aria-checked': String(o.value === value),
        tabindex: o.value === value ? '0' : '-1',
        title: o.title ?? null,
        onclick: () => pick(o.value),
      },
      o.color ? h('i', { class: 'dot', style: `--c:${o.color}`, 'aria-hidden': 'true' }) : null,
      o.label,
      o.sub ? h('small', null, o.sub) : null,
    ),
  );
  if (!buttons.some((b) => b.tabIndex === 0) && buttons[0]) buttons[0].tabIndex = 0;
  const group = h('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': `${id}-l` }, buttons);
  group.addEventListener('keydown', (e) => {
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    let j = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % buttons.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + buttons.length) % buttons.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = buttons.length - 1;
    if (j === null) return;
    e.preventDefault();
    buttons.forEach((b, k) => (b.tabIndex = k === j ? 0 : -1));
    buttons[j].focus();
  });
  const select = h(
    'select',
    { class: 'seg-select', 'aria-label': label, onchange: (e) => pick(options[Number(e.target.value)]?.value) },
    options.map((o, i) => h('option', { value: String(i), selected: o.value === value ? true : null }, `${o.label}${o.sub ? ` ${o.sub}` : ''}`)),
  );
  const field = h('div', { class: `seg-field${collapse ? ' collapse' : ''}` }, h('span', { class: 'seg-label', id: `${id}-l` }, label), group, select);
  if (pendingFocus === label) {
    pendingFocus = null;
    requestAnimationFrame(() => {
      const on = buttons.find((b) => b.getAttribute('aria-checked') === 'true');
      if (on && on.offsetParent) on.focus({ preventScroll: true });
      else if (select.offsetParent) select.focus({ preventScroll: true });
    });
  }
  return field;
}

/** One figure in a stat row: small label, big value, quiet sub-line. */
export function stat(label, value, sub = null, cls = '') {
  return h('div', { class: `stat ${cls}`.trim() }, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), sub ? h('div', { class: 'stat-sub' }, sub) : null);
}

/** Small key / value pair (dense grids inside cards). */
export const kv = (label, value, cls = '') => h('div', { class: `kv ${cls}`.trim() }, h('span', null, label), h('b', null, value));

// ───────────────────────────── line icons ─────────────────────────────

const ICONS = {
  // AI investigates: a sparkle
  decides: ['M24 6c1.2 8.4 4.6 11.8 13 13-8.4 1.2-11.8 4.6-13 13-1.2-8.4-4.6-11.8-13-13 8.4-1.2 11.8-4.6 13-13Z', 'M38 30c.5 3.4 1.9 4.8 5.3 5.3-3.4.5-4.8 1.9-5.3 5.3-.5-3.4-1.9-4.8-5.3-5.3 3.4-.5 4.8-1.9 5.3-5.3Z'],
  // engine checks: shield + tick
  checks: ['M24 5 39 10.5v11.2c0 9.6-6.3 17.6-15 20.8-8.7-3.2-15-11.2-15-20.8V10.5L24 5Z', 'm17.5 24 4.6 4.6 8.6-9.2'],
  // executes: two arrows, a swap
  executes: ['M10 17h26', 'm30 10.5 6.5 6.5-6.5 6.5', 'M38 31H12', 'm18 24.5-6.5 6.5 6.5 6.5'],
  // proves: a receipt with a check
  proves: ['M13 6h22v36l-3.7-2.6-3.6 2.6-3.7-2.6-3.7 2.6-3.6-2.6L13 42V6Z', 'M19 15h10', 'M19 21h10', 'm19.5 29 3 3 6-6.5'],
  plug: ['M18 8v8', 'M30 8v8', 'M14 16h20v6a10 10 0 0 1-20 0v-6Z', 'M24 32v8'],
};

/** A 48×48 line icon with the plum → pink gradient stroke. */
export function lineIcon(name, cls = 'how-icon') {
  const gid = `ig-${name}-${Math.random().toString(36).slice(2, 7)}`;
  return s(
    'svg',
    { viewBox: '0 0 48 48', class: cls, 'aria-hidden': 'true', fill: 'none' },
    // userSpaceOnUse: an objectBoundingBox gradient would not paint perfectly horizontal / vertical strokes
    s('defs', null, s('linearGradient', { id: gid, gradientUnits: 'userSpaceOnUse', x1: '4', y1: '4', x2: '44', y2: '44' }, s('stop', { offset: '0', 'stop-color': '#B387E8' }), s('stop', { offset: '1', 'stop-color': '#F6C6E2' }))),
    (ICONS[name] ?? []).map((d) => s('path', { d, stroke: `url(#${gid})`, 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })),
  );
}
