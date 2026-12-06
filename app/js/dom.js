// Tiny DOM helpers. Data is always inserted as text (never innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';

function setAttrs(el, attrs, isSvg) {
  if (!attrs) return;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') isSvg ? el.setAttribute('class', v) : (el.className = v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
}

/** Append children, skipping null / undefined / false (native append would print "null"). */
export function append(el, ...children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** h('div', { class: 'x', onclick }, child, 'text', [more]) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  setAttrs(el, attrs, false);
  append(el, ...children);
  return el;
}

export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs, true);
  append(el, ...children);
  return el;
}

export const clear = (el) => {
  el.replaceChildren();
  return el;
};

/** External link (new tab). Only http(s) URLs are rendered as links. */
export function ext(href, text, cls) {
  if (!href || !/^https?:\/\//i.test(href)) return h('span', { class: cls }, text);
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls }, text, h('span', { class: 'ext', 'aria-hidden': 'true' }, '↗'));
}

/** Small uppercase label; use only where it carries meaning (REPLAY / TESTNET, status). */
export const tag = (text, cls = '') => h('span', { class: `tag ${cls}`.trim() }, text);
export const chip = tag;

/** A card: title + optional aside, then the body. */
export function panel(title, body, opts = {}) {
  return h(
    'section',
    { class: `card ${opts.class ?? ''}`.trim(), 'aria-label': typeof title === 'string' ? title : null },
    title || opts.aside ? h('header', { class: 'card-head' }, title ? h('h3', { class: 'card-title' }, title) : h('span'), opts.aside ? h('div', { class: 'card-aside' }, opts.aside) : null) : null,
    h('div', { class: 'card-body' }, body),
  );
}

export const empty = (text) => h('div', { class: 'empty' }, text);
