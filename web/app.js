/*
 * LiquidityOS dashboard: vanilla JS, no build step. Reads the local API (src/api/app.ts) only.
 *
 * Rules:
 *  - every string from the API is inserted as text (never as HTML); links must be https://;
 *  - labels: MAINNET SHADOW (PAPER) for the paper book, LIVE TESTNET for testnet transactions,
 *    REPLAY for walk-forward runs. Paper and replay results are never called "profit";
 *  - every field may be missing: render "—" or an explanatory empty state instead of failing;
 *  - no simulated live updates: the page re-reads the API every 30 s, nothing else.
 */
'use strict';

(() => {
  const REFRESH_MS = 30_000;
  const SVGNS = 'http://www.w3.org/2000/svg';
  const COLORS = { agent: '#5eead4', hold: '#fbbf24', unmanaged: '#c084fc', info: '#60a5fa' };

  const app = {
    state: null,
    timeline: { executedOnly: false, pageSize: 25, items: [], total: 0, runId: null },
    runs: [],
    replayRunId: null,
    loading: false,
  };

  // -------------------------------------------------------------------------------------------
  // DOM helpers
  // -------------------------------------------------------------------------------------------

  function append(node, kids) {
    for (const kid of kids) {
      if (kid === null || kid === undefined || kid === false || kid === '') continue;
      if (Array.isArray(kid)) append(node, kid);
      else node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  function setAttrs(node, attrs) {
    if (!attrs) return;
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }

  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    setAttrs(n, attrs);
    return append(n, kids);
  }

  function svg(tag, attrs, ...kids) {
    const n = document.createElementNS(SVGNS, tag);
    setAttrs(n, attrs);
    return append(n, kids);
  }

  const $ = (sel) => document.querySelector(sel);
  const bodyOf = (id) => document.querySelector(`#${id} > .body`);
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const objOr = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const strOr = (v, d = '—') => (typeof v === 'string' && v !== '' ? v : d);

  // -------------------------------------------------------------------------------------------
  // Formatting
  // -------------------------------------------------------------------------------------------

  const MINUS = '\u2212';
  const fixed = (v, d) => Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtUsd = (v, d = 2) => (isNum(v) ? `${v < 0 ? MINUS : ''}$${fixed(v, d)}` : '—');
  const fmtSignedUsd = (v, d = 2) => (isNum(v) ? `${v > 0 ? '+' : v < 0 ? MINUS : '±'}$${fixed(v, d)}` : '—');
  const fmtPct = (v, d = 1) => (isNum(v) ? `${v < 0 ? MINUS : ''}${fixed(v * 100, d)}%` : '—');
  const fmtSignedPct = (v, d = 2) => (isNum(v) ? `${v > 0 ? '+' : v < 0 ? MINUS : '±'}${fixed(v * 100, d)}%` : '—');
  const fmtNum = (v, d = 2) => (isNum(v) ? `${v < 0 ? MINUS : ''}${fixed(v, d)}` : '—');
  const fmtPrice = (v) => (isNum(v) ? `$${v.toPrecision(4)}` : '—');
  const fmtHbar = (v, d = 2) => (isNum(v) ? `${fmtNum(v, d)} HBAR` : '—');
  const fmtDateTime = (ms) =>
    isNum(ms) ? new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  const fmtTime = (sec) => (isNum(sec) ? fmtDateTime(sec * 1000) : '—');
  const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const fmtHM = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  function fmtDuration(sec) {
    if (!isNum(sec)) return '—';
    const a = Math.abs(sec);
    if (a < 90) return `${Math.round(a)}s`;
    if (a < 5400) return `${Math.round(a / 60)}m`;
    if (a < 172_800) return `${(a / 3600).toFixed(1)}h`;
    return `${(a / 86_400).toFixed(1)}d`;
  }

  function fmtAgo(sec) {
    if (!isNum(sec)) return '';
    const d = Date.now() / 1000 - sec;
    return d >= 0 ? `${fmtDuration(d)} ago` : `in ${fmtDuration(-d)}`;
  }

  const short = (s, n = 10) => (typeof s === 'string' && s ? (s.length > n + 1 ? `${s.slice(0, n)}…` : s) : '—');
  const ordinal = (n) => {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
  };
  const signClass = (v) => (isNum(v) ? (v > 0 ? 'pos' : v < 0 ? 'neg' : '') : 'muted');
  const humanize = (k) =>
    String(k)
      .replace(/_/g, ' ')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/^./, (c) => c.toUpperCase());

  function fmtUnit(v, unit) {
    if (!isNum(v)) return '—';
    if (unit === 'usd') return fmtUsd(v, Math.abs(v) >= 100 ? 0 : 2);
    if (unit === 'bps') return `${fmtNum(v, Math.abs(v) < 10 ? 1 : 0)} bps`;
    if (unit === 's') return fmtDuration(v);
    if (unit === 'hbar') return fmtHbar(v, 0);
    return fmtNum(v, 2);
  }

  /** Best-effort formatting of a report metric by its key name. */
  function fmtMetric(key, v) {
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (typeof v === 'string') return v;
    if (v === null || v === undefined) return '—';
    if (!isNum(v)) return JSON.stringify(v);
    const k = String(key).toLowerCase();
    if (/(ts|time|at|start|end)$/.test(k) && v > 1e9) return fmtDateTime(v > 1e11 ? v : v * 1000);
    if (/bps/.test(k)) return `${fmtNum(v, 1)} bps`;
    if (/(pct|share|rate|ratio|percent|frac|inrange)/.test(k) && Math.abs(v) <= 2) return fmtPct(v, 2);
    if (/(usd|nav|pnl|fees?$|fees?usd|costs?|regret|turnover|il$|impermanent)/.test(k)) return fmtUsd(v, Math.abs(v) >= 1000 ? 0 : 2);
    if (/hbar/.test(k)) return fmtHbar(v);
    return Number.isInteger(v) ? v.toLocaleString('en-US') : fmtNum(v, Math.abs(v) >= 100 ? 1 : 4);
  }

  // -------------------------------------------------------------------------------------------
  // Small components
  // -------------------------------------------------------------------------------------------

  const pill = (text, cls) => el('span', { class: `pill ${cls}` }, text);
  const code = (t) => el('code', {}, t);
  const signed = (v, d = 2) => el('span', { class: signClass(v) }, fmtSignedUsd(v, d));

  function actionPill(a) {
    if (a === 'EXECUTE') return pill('EXECUTE', 'p-exec');
    if (a === 'HOLD') return pill('HOLD', 'p-hold');
    return pill(a || '—', 'p-unknown');
  }

  function sourcePill(src) {
    if (src === 'llm') return pill('LLM', 'p-llm');
    if (src === 'stub') return pill('STUB', 'p-stub');
    if (src === 'fallback-hold') return pill('FALLBACK HOLD', 'p-fallback');
    return pill(src || 'no record', 'p-unknown');
  }

  function policyPill(p) {
    if (!p || !p.status) return pill('NO POLICY RECORD', 'p-unknown');
    const text = p.label || p.status;
    if (p.status === 'PASS') return pill(text, 'p-pass');
    if (p.status === 'REJECT') return pill(text, 'p-reject');
    return pill(text, 'p-unknown');
  }

  function labelChips(labels) {
    return arr(labels).map((l) =>
      el('span', { class: `chip ${l === 'LIVE TESTNET' ? 'c-live' : l === 'REPLAY' ? 'c-replay' : 'c-shadow'}` }, l),
    );
  }

  function link(url, text, title) {
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) return el('span', { class: 'muted' }, text ?? '—');
    return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: title || url }, text ?? url);
  }

  function empty(title, hint) {
    return el('div', { class: 'empty' }, el('strong', {}, title), hint ? el('span', {}, hint) : null);
  }

  function errorBox(e) {
    return el('div', { class: 'error' }, `Could not load: ${e && e.message ? e.message : String(e)}`);
  }

  function dl(rows) {
    const d = el('dl', { class: 'kv' });
    for (const r of rows) {
      if (!r) continue;
      const v = r[1];
      d.append(el('dt', {}, r[0]), append(el('dd'), [v === null || v === undefined || v === '' ? '—' : v]));
    }
    return d;
  }

  function mark(pass) {
    if (pass === true) return el('span', { class: 'ok-mark', title: 'pass' }, '✓');
    if (pass === false) return el('span', { class: 'bad-mark', title: 'fail' }, '✗');
    return el('span', { class: 'na-mark', title: 'unknown' }, '·');
  }

  function td(content, cls) {
    return append(el('td', cls ? { class: cls } : null), [content === null || content === undefined || content === '' ? '—' : content]);
  }

  function table(headers, rows) {
    const head = el(
      'tr',
      {},
      headers.map((h) => el('th', { class: h.num ? 'num' : null, title: h.title || null }, h.label)),
    );
    return el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, rows)));
  }

  function copyBtn(text) {
    return el(
      'button',
      {
        type: 'button',
        class: 'btn small',
        onclick: (e) => {
          const btn = e.currentTarget;
          if (!navigator.clipboard) return;
          navigator.clipboard
            .writeText(text)
            .then(() => {
              btn.textContent = 'Copied';
              setTimeout(() => (btn.textContent = 'Copy'), 1500);
            })
            .catch(() => {});
        },
      },
      'Copy',
    );
  }

  function safe(host, fn) {
    if (!host) return;
    try {
      fn();
    } catch (e) {
      console.error(e);
      host.replaceChildren(errorBox(e));
    }
  }

  // -------------------------------------------------------------------------------------------
  // API
  // -------------------------------------------------------------------------------------------

  async function api(path) {
    const res = await fetch(path, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error) msg += ` (${j.error})`;
      } catch {
        /* not JSON */
      }
      throw new Error(`${path}: ${msg}`);
    }
    return res.json();
  }

  // -------------------------------------------------------------------------------------------
  // Charts (SVG, no dependencies)
  // -------------------------------------------------------------------------------------------

  function niceTicks(min, max, n) {
    if (!(max > min)) return { ticks: [min], step: 1 };
    const raw = (max - min) / Math.max(1, n);
    const mag = 10 ** Math.floor(Math.log10(raw));
    const norm = raw / mag;
    const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
    const ticks = [];
    for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-9; t += step) ticks.push(Math.abs(t) < step * 1e-9 ? 0 : t);
    return { ticks, step };
  }

  const decimalsFor = (step) => Math.min(4, Math.max(0, -Math.floor(Math.log10(step))));

  /** Nearest point by x (points sorted ascending by x). */
  function nearest(points, x) {
    if (!points.length) return null;
    let lo = 0;
    let hi = points.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (points[mid][0] < x) lo = mid;
      else hi = mid;
    }
    return Math.abs(points[lo][0] - x) <= Math.abs(points[hi][0] - x) ? points[lo] : points[hi];
  }

  /** Register a re-render function so charts follow the container width on resize. */
  function mountChart(host, render) {
    host.classList.add('chart-host');
    host._render = render;
    render();
  }

  const validPoint = (p) => Array.isArray(p) && isNum(p[0]) && isNum(p[1]);

  /**
   * Time-series line chart. series: [{ name, color, points: [[ms, value|null]], dash?, width? }],
   * events: [{ x: ms, label, onClick? }] drawn as ▲ markers on the time axis.
   */
  function lineChart(host, opts) {
    mountChart(host, () => drawLineChart(host, opts));
  }

  function drawLineChart(host, opts) {
    const { series, events = [], height = 260, zeroLine = false, ariaLabel = 'chart' } = opts;
    host.replaceChildren();
    const pts = series.flatMap((s) => s.points.filter(validPoint));
    if (pts.length < 2) {
      host.append(empty('Not enough points to draw a chart yet.'));
      return;
    }
    const legend = el(
      'div',
      { class: 'chart-legend' },
      series.map((s) => el('span', {}, el('i', { style: `background:${s.color}` }), s.name)),
      events.length ? el('span', {}, el('span', { style: `color:${COLORS.agent}` }, '▲ '), 'executed decision (click)') : null,
    );
    host.append(legend);

    const W = Math.max(300, Math.floor(host.clientWidth || 800));
    const H = height;
    const M = { l: 70, r: 14, t: 8, b: 24 };
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const [x, y] of pts) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    if (zeroLine) {
      y0 = Math.min(y0, 0);
      y1 = Math.max(y1, 0);
    }
    if (x1 === x0) x1 = x0 + 1;
    const pad = (y1 - y0) * 0.08 || Math.max(Math.abs(y1) * 0.01, 0.5);
    y0 -= pad;
    y1 += pad;
    const iw = W - M.l - M.r;
    const ih = H - M.t - M.b;
    const span = x1 - x0;
    const X = (x) => M.l + ((x - x0) / span) * iw;
    const Y = (y) => M.t + (1 - (y - y0) / (y1 - y0)) * ih;
    const { ticks, step } = niceTicks(y0, y1, 5);
    const dec = decimalsFor(step);
    const tipFmt = (v) => (zeroLine ? fmtSignedUsd(v, 2) : fmtUsd(v, 2));

    const root = svg('svg', { class: 'chart', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': ariaLabel });
    for (const t of ticks) {
      root.append(
        svg('line', { class: 'grid', x1: M.l, x2: W - M.r, y1: Y(t), y2: Y(t) }),
        svg('text', { x: M.l - 8, y: Y(t) + 4, 'text-anchor': 'end' }, zeroLine ? fmtSignedUsd(t, dec) : fmtUsd(t, dec)),
      );
    }
    if (zeroLine && y0 < 0 && y1 > 0) root.append(svg('line', { class: 'axis', x1: M.l, x2: W - M.r, y1: Y(0), y2: Y(0), 'stroke-width': 1.5 }));
    const xf = span > 2 * 86_400_000 ? fmtDate : span > 86_400_000 ? (ms) => `${fmtDate(ms)} ${fmtHM(ms)}` : fmtHM;
    const nX = Math.max(2, Math.min(6, Math.floor(iw / 130)));
    for (let i = 0; i <= nX; i += 1) {
      const x = x0 + (span * i) / nX;
      root.append(svg('text', { x: X(x), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === nX ? 'end' : 'middle' }, xf(x)));
    }
    for (const s of series) {
      let d = '';
      let pen = false;
      for (const p of s.points) {
        if (!validPoint(p)) {
          pen = false;
          continue;
        }
        d += `${pen ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`;
        pen = true;
      }
      if (d) {
        root.append(
          svg('path', { d, fill: 'none', stroke: s.color, 'stroke-width': s.width || 1.8, 'stroke-dasharray': s.dash || null, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
        );
      }
    }
    const cursor = svg('line', { class: 'cursor', x1: 0, x2: 0, y1: M.t, y2: M.t + ih, visibility: 'hidden' });
    const dots = series.map((s) => svg('circle', { r: 3.5, fill: s.color, stroke: '#0b1017', 'stroke-width': 1.5, visibility: 'hidden' }));
    const overlay = svg('rect', { x: M.l, y: M.t, width: iw, height: ih, fill: 'transparent' });
    root.append(cursor, ...dots, overlay);
    for (const ev of events) {
      if (!isNum(ev.x) || ev.x < x0 || ev.x > x1) continue;
      const cx = X(ev.x);
      const by = M.t + ih;
      const tri = svg(
        'path',
        { d: `M${(cx - 5).toFixed(1)},${by} L${(cx + 5).toFixed(1)},${by} L${cx.toFixed(1)},${by - 9} Z`, fill: COLORS.agent, opacity: 0.9, style: ev.onClick ? 'cursor:pointer' : null },
        svg('title', {}, ev.label || 'decision'),
      );
      if (ev.onClick) tri.addEventListener('click', ev.onClick);
      root.append(tri);
    }
    const tip = el('div', { class: 'tooltip', hidden: true });
    host.append(root, tip);

    const sorted = series.map((s) => s.points.filter(validPoint));
    overlay.addEventListener('mousemove', (evt) => {
      const rect = root.getBoundingClientRect();
      const xv = x0 + ((evt.clientX - rect.left - M.l) / iw) * span;
      let ax = null;
      const lines = [];
      sorted.forEach((sp, i) => {
        const p = nearest(sp, xv);
        if (!p) {
          dots[i].setAttribute('visibility', 'hidden');
          return;
        }
        if (ax === null) ax = p[0];
        dots[i].setAttribute('cx', X(p[0]));
        dots[i].setAttribute('cy', Y(p[1]));
        dots[i].setAttribute('visibility', 'visible');
        lines.push(el('div', { class: 'l' }, el('span', { style: `color:${series[i].color}` }, series[i].name), el('strong', {}, tipFmt(p[1]))));
      });
      if (ax === null) return;
      cursor.setAttribute('x1', X(ax));
      cursor.setAttribute('x2', X(ax));
      cursor.setAttribute('visibility', 'visible');
      tip.replaceChildren(el('div', { class: 't' }, fmtDateTime(ax)), ...lines);
      tip.hidden = false;
      const left = X(ax) + 14;
      const tw = tip.offsetWidth || 180;
      tip.style.left = `${left + tw > W ? Math.max(0, X(ax) - tw - 14) : left}px`;
      tip.style.top = `${legend.offsetHeight + M.t + 6}px`;
    });
    overlay.addEventListener('mouseleave', () => {
      tip.hidden = true;
      cursor.setAttribute('visibility', 'hidden');
      dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
    });
  }

  /** Reliability diagram: forecast P(exit) bin mean vs observed exit frequency (diagonal = calibrated). */
  function reliabilityChart(host, bins) {
    mountChart(host, () => {
      host.replaceChildren();
      const pts = arr(bins).filter((b) => b && b.n > 0 && isNum(b.meanForecast) && isNum(b.observedRate));
      if (!pts.length) {
        host.append(empty('No range-exit outcomes yet', 'Needs graded decisions that carried a forecast P(exit).'));
        return;
      }
      const W = Math.max(260, Math.min(560, Math.floor(host.clientWidth || 360)));
      const H = 250;
      const M = { l: 48, r: 14, t: 10, b: 40 };
      const iw = W - M.l - M.r;
      const ih = H - M.t - M.b;
      const X = (v) => M.l + v * iw;
      const Y = (v) => M.t + (1 - v) * ih;
      const root = svg('svg', { class: 'chart', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Exit-probability reliability diagram' });
      for (const t of [0, 0.25, 0.5, 0.75, 1]) {
        root.append(
          svg('line', { class: 'grid', x1: X(0), x2: X(1), y1: Y(t), y2: Y(t) }),
          svg('line', { class: 'grid', x1: X(t), x2: X(t), y1: Y(0), y2: Y(1) }),
          svg('text', { x: M.l - 6, y: Y(t) + 4, 'text-anchor': 'end' }, `${t * 100}%`),
          svg('text', { x: X(t), y: H - 24, 'text-anchor': 'middle' }, `${t * 100}%`),
        );
      }
      root.append(svg('line', { x1: X(0), y1: Y(0), x2: X(1), y2: Y(1), stroke: '#64748b', 'stroke-dasharray': '4 4' }));
      root.append(svg('text', { x: M.l + iw / 2, y: H - 6, 'text-anchor': 'middle' }, 'Forecast P(exit range), bin mean'));
      root.append(svg('text', { x: 12, y: M.t + ih / 2, 'text-anchor': 'middle', transform: `rotate(-90 12 ${M.t + ih / 2})` }, 'Observed exit rate'));
      for (const b of pts) {
        const r = Math.min(14, 4 + 2 * Math.sqrt(b.n));
        root.append(
          svg(
            'circle',
            { cx: X(b.meanForecast), cy: Y(b.observedRate), r, fill: 'rgba(96,165,250,0.35)', stroke: COLORS.info, 'stroke-width': 1.5 },
            svg('title', {}, `forecast ${fmtPct(b.meanForecast, 0)} → observed ${fmtPct(b.observedRate, 0)} (n=${b.n})`),
          ),
        );
      }
      host.append(root);
    });
  }

  /** Histogram of forecast percentiles of realized outcomes (flat = calibrated). */
  function histogramChart(host, counts) {
    mountChart(host, () => {
      host.replaceChildren();
      const c = arr(counts).map((v) => (isNum(v) ? v : 0));
      const total = c.reduce((a, b) => a + b, 0);
      if (!total || !c.length) {
        host.append(empty('No forecast percentiles yet.'));
        return;
      }
      const W = Math.max(260, Math.min(560, Math.floor(host.clientWidth || 360)));
      const H = 250;
      const M = { l: 36, r: 12, t: 14, b: 40 };
      const iw = W - M.l - M.r;
      const ih = H - M.t - M.b;
      const expected = total / c.length;
      const max = Math.max(...c, expected) * 1.18;
      const bw = iw / c.length;
      const root = svg('svg', { class: 'chart', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Forecast percentile histogram' });
      root.append(svg('line', { class: 'axis', x1: M.l, x2: W - M.r, y1: M.t + ih, y2: M.t + ih }));
      c.forEach((v, i) => {
        const h = (v / max) * ih;
        const x = M.l + i * bw;
        const tail = i === 0 || i === c.length - 1;
        root.append(
          svg(
            'rect',
            { x: x + 2, y: M.t + ih - h, width: Math.max(1, bw - 4), height: h, rx: 2, fill: tail ? 'rgba(251,191,36,0.55)' : 'rgba(96,165,250,0.55)' },
            svg('title', {}, `${i * 10}–${(i + 1) * 10}th percentile: ${v}`),
          ),
        );
        if (v) root.append(svg('text', { x: x + bw / 2, y: M.t + ih - h - 4, 'text-anchor': 'middle' }, String(v)));
      });
      const ey = M.t + ih - (expected / max) * ih;
      root.append(svg('line', { x1: M.l, x2: W - M.r, y1: ey, y2: ey, stroke: '#94a3b8', 'stroke-dasharray': '4 4' }));
      root.append(svg('text', { x: W - M.r, y: ey - 4, 'text-anchor': 'end' }, 'uniform = calibrated'));
      for (let k = 0; k <= 10; k += 2) root.append(svg('text', { x: M.l + (k / 10) * iw, y: H - 24, 'text-anchor': 'middle' }, `${k * 10}`));
      root.append(svg('text', { x: M.l + iw / 2, y: H - 6, 'text-anchor': 'middle' }, 'Realized outcome as a forecast percentile'));
      host.append(root);
    });
  }

  /** Price range bar (HTML/CSS): current price against [low, high]. */
  function rangeBar(low, high, price) {
    if (!isNum(low) || !isNum(high) || high <= low) return null;
    const w = high - low;
    let lo = low - w * 0.6;
    let hi = high + w * 0.6;
    if (isNum(price)) {
      lo = Math.min(lo, price - w * 0.1);
      hi = Math.max(hi, price + w * 0.1);
    }
    const pos = (v) => `${(((v - lo) / (hi - lo)) * 100).toFixed(2)}%`;
    const inRange = isNum(price) && price >= low && price <= high;
    return el(
      'div',
      {},
      el(
        'div',
        { class: 'rangebar', title: `Range ${fmtPrice(low)} – ${fmtPrice(high)}; price ${fmtPrice(price)}` },
        el('div', { class: 'track' }),
        el('div', { class: `band${inRange ? '' : ' out'}`, style: `left:${pos(low)};width:${((w / (hi - lo)) * 100).toFixed(2)}%` }),
        isNum(price) ? el('div', { class: 'marker', style: `left:${pos(price)}` }) : null,
      ),
      el('div', { class: 'rangebar-labels' }, el('span', {}, `low ${fmtPrice(low)}`), el('span', {}, `price ${fmtPrice(price)}`), el('span', {}, `high ${fmtPrice(high)}`)),
    );
  }

  /** Forecast band p05–p95 with median, mean and the realized outcome (relative PnL, USD). */
  function bandViz(f) {
    if (!f || !isNum(f.p05) || !isNum(f.p95)) return null;
    const vals = [f.p05, f.p50, f.p95, f.meanUsd, f.realizedUsd, 0].filter(isNum);
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    const pad = (hi - lo) * 0.08 || 1;
    lo -= pad;
    hi += pad;
    const pos = (v) => `${(((v - lo) / (hi - lo)) * 100).toFixed(2)}%`;
    const inBand = isNum(f.realizedUsd) && f.realizedUsd >= f.p05 && f.realizedUsd <= f.p95;
    return el(
      'div',
      {},
      el(
        'div',
        { class: 'bandviz' },
        el('div', { class: 'track' }),
        el('div', { class: 'zero', style: `left:${pos(0)}`, title: '0 = same result as keeping the tokens' }),
        el('div', { class: 'band', style: `left:${pos(f.p05)};width:${(((f.p95 - f.p05) / (hi - lo)) * 100).toFixed(2)}%`, title: `forecast p05–p95: ${fmtSignedUsd(f.p05)} … ${fmtSignedUsd(f.p95)}` }),
        isNum(f.p50) ? el('div', { class: 'tick', style: `left:${pos(f.p50)}`, title: `forecast median ${fmtSignedUsd(f.p50)}` }) : null,
        isNum(f.meanUsd) ? el('div', { class: 'mean', style: `left:${pos(f.meanUsd)}`, title: `forecast mean ${fmtSignedUsd(f.meanUsd)}` }) : null,
        isNum(f.realizedUsd) ? el('div', { class: `dot ${inBand ? 'in' : 'outside'}`, style: `left:${pos(f.realizedUsd)}`, title: `realized ${fmtSignedUsd(f.realizedUsd)}` }) : null,
      ),
      el(
        'div',
        { class: 'legend-inline' },
        el('span', {}, el('i', { style: 'background:rgba(96,165,250,0.5)' }), 'forecast p05–p95'),
        el('span', {}, el('i', { style: `background:${COLORS.info}` }), 'median'),
        el('span', {}, el('i', { style: 'background:#fbbf24' }), 'mean'),
        el('span', {}, el('i', { style: `background:${inBand ? '#4ade80' : '#f87171'}` }), 'realized'),
        el('span', { class: 'faint' }, `axis ${fmtSignedUsd(lo, 2)} … ${fmtSignedUsd(hi, 2)} vs keeping the tokens`),
      ),
    );
  }

  /** Equity curves with a toggle: excess vs hold (default) or absolute paper NAV. */
  function equityChart(host, marks, opts) {
    host.replaceChildren();
    const points = arr(marks && marks.points);
    if (!points.length) {
      host.append(empty(opts.emptyTitle || 'No book marks yet', opts.emptyHint || 'The book is marked to market every cycle; the curves appear after the first marks.'));
      return;
    }
    const mode = host.dataset.mode || 'excess';
    const rerender = (m) => {
      host.dataset.mode = m;
      equityChart(host, marks, opts);
    };
    host.append(
      el(
        'div',
        { class: 'row gap', style: 'margin-bottom:8px' },
        el('button', { type: 'button', class: `btn small${mode === 'excess' ? ' primary' : ''}`, onclick: () => rerender('excess') }, 'Excess vs hold'),
        el('button', { type: 'button', class: `btn small${mode === 'nav' ? ' primary' : ''}`, onclick: () => rerender('nav') }, 'NAV (USD)'),
        el(
          'span',
          { class: 'muted small' },
          mode === 'excess'
            ? 'Book and unmanaged position minus "hold the initial tokens", on the same real price path. HBAR price moves dominate NAV; this view isolates what management changed.'
            : 'Absolute paper NAV in USD. HBAR price moves dominate all three curves.',
        ),
      ),
    );
    const chartHost = el('div');
    host.append(chartHost);
    const t = (p) => (isNum(p.ts) ? p.ts * 1000 : null);
    const diff = (a, b) => (isNum(a) && isNum(b) ? a - b : null);
    const series =
      mode === 'excess'
        ? [
            { name: opts.agentName, color: COLORS.agent, width: 2.2, points: points.map((p) => [t(p), diff(p.navUsd, p.holdNavUsd)]) },
            { name: 'Unmanaged start position', color: COLORS.unmanaged, points: points.map((p) => [t(p), diff(p.unmanagedNavUsd, p.holdNavUsd)]) },
            { name: 'Hold initial tokens (= 0)', color: COLORS.hold, dash: '5 4', width: 1.2, points: points.map((p) => [t(p), isNum(p.holdNavUsd) ? 0 : null]) },
          ]
        : [
            { name: opts.agentName, color: COLORS.agent, width: 2.2, points: points.map((p) => [t(p), p.navUsd]) },
            { name: 'Unmanaged start position', color: COLORS.unmanaged, points: points.map((p) => [t(p), p.unmanagedNavUsd]) },
            { name: 'Hold initial tokens', color: COLORS.hold, dash: '5 4', points: points.map((p) => [t(p), p.holdNavUsd]) },
          ];
    const events = arr(marks.events).map((e) => ({
      x: isNum(e.ts) ? e.ts * 1000 : null,
      label: `#${e.seq ?? '?'} EXECUTE ${e.chosen ?? ''} (click for details)`,
      onClick: e.cycleId ? () => openDrill(e.cycleId) : null,
    }));
    lineChart(chartHost, { series, events, zeroLine: mode === 'excess', ariaLabel: `${opts.agentName} vs benchmarks` });
    if (isNum(marks.total) && marks.total > points.length) {
      host.append(el('p', { class: 'table-note' }, `Showing ${points.length.toLocaleString()} of ${marks.total.toLocaleString()} marks (evenly downsampled; first and last kept).`));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Header status + KPIs
  // -------------------------------------------------------------------------------------------

  function renderStatus(s, err) {
    const host = $('#status-text');
    if (!host) return;
    const now = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (err) {
      host.replaceChildren(el('span', { class: 'neg' }, `API unreachable (${err.message || err}); showing last data`));
      return;
    }
    const run = s && s.run;
    const stats = (s && s.stats) || {};
    host.replaceChildren(
      run ? `Live run ${strOr(run.label, run.id)}` : 'No live run',
      isNum(stats.lastTs) ? ` · last cycle ${fmtAgo(stats.lastTs)}` : '',
      ` · updated ${now}`,
    );
  }

  function kpi(label, value, sub, title) {
    return el(
      'div',
      { class: 'kpi', title: title || null },
      el('div', { class: 'label' }, label),
      el('div', { class: 'value' }, value),
      sub ? append(el('div', { class: 'sub' }), [sub]) : null,
    );
  }

  function renderKpis(s) {
    const host = $('#kpis');
    host.replaceChildren();
    if (!s.run) {
      host.append(
        el(
          'div',
          { class: 'kpi wide' },
          empty('No live run yet', ['Start the agent loop (', code('npm run worker'), ') to create the live MAINNET SHADOW (PAPER) book. Replay runs, if any, are below.']),
        ),
      );
      return;
    }
    const n = s.nav || {};
    const st = s.stats || {};
    const llm = s.llm || {};
    host.append(
      kpi(
        'Paper NAV',
        fmtUsd(n.navUsd),
        [`start ${fmtUsd(n.startUsd)} · change `, signed(n.changeUsd)],
        'Book value in USD on mainnet prices (MAINNET SHADOW, PAPER). A paper valuation, not profit.',
      ),
      kpi(
        'vs unmanaged start',
        el('span', { class: signClass(n.vsUnmanagedUsd) }, fmtSignedUsd(n.vsUnmanagedUsd)),
        `${fmtSignedPct(n.vsUnmanagedPct)} · unmanaged ${fmtUsd(n.unmanagedNavUsd)}`,
        'Did managing beat leaving the starting ±5% position untouched? Same real mainnet price path.',
      ),
      kpi(
        'vs hold',
        el('span', { class: signClass(n.vsHoldUsd) }, fmtSignedUsd(n.vsHoldUsd)),
        `${fmtSignedPct(n.vsHoldPct)} · hold ${fmtUsd(n.holdNavUsd)}`,
        'Book NAV minus simply holding the initial tokens.',
      ),
      kpi(
        'Decisions',
        isNum(st.cycles) ? st.cycles.toLocaleString('en-US') : '—',
        `${st.executed ?? 0} executed · ${st.holds ?? 0} hold/wait · ${st.fallbackHolds ?? 0} fallback`,
        'Every cycle publishes an HCS receipt, including HOLD and policy rejections.',
      ),
      kpi('Time in range', fmtPct(st.inRangeShare, 0), `${(st.inRangeSamples ?? 0).toLocaleString('en-US')} marks`, 'Share of book marks where the V2 position was in range.'),
      kpi(
        'LLM spend today',
        fmtUsd(llm.spentTodayUsd, 2),
        `${isNum(llm.dailyBudgetUsd) ? `of ${fmtUsd(llm.dailyBudgetUsd)} cap · ` : ''}${llm.callsToday ?? 0} calls${llm.deniedToday ? ` · ${llm.deniedToday} denied` : ''}`,
        `UTC day ${strOr(llm.day)}. Reserved worst case + settled actuals; at the cap the agent holds.`,
      ),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Position
  // -------------------------------------------------------------------------------------------

  function renderPosition(s) {
    const b = bodyOf('position-card');
    b.replaceChildren();
    const p = s.position;
    const lc = s.latestCycle || {};
    if (!p) {
      b.append(empty('No position yet', s.run ? 'The paper book appears after the first mark or cycle.' : 'Start the live run to open the $2,000 paper book.'));
      return;
    }
    const inRange = p.inRange === true ? pill('IN RANGE', 'p-in') : p.inRange === false ? pill('OUT OF RANGE', 'p-out') : pill('RANGE n/a', 'p-unknown');
    b.append(el('div', { class: 'row gap' }, pill(strOr(p.kind), 'p-unknown'), inRange), el('p', { class: 'big', style: 'margin-top:8px' }, strOr(p.description)));
    if (p.range) b.append(rangeBar(p.range.low, p.range.high, p.priceUsd));
    const oracle = lc.oracleS;
    const price = isNum(p.priceUsd) ? p.priceUsd : lc.s;
    const divBps = isNum(oracle) && isNum(price) && oracle > 0 ? (Math.abs(price - oracle) / oracle) * 10_000 : null;
    b.append(
      dl([
        ['HBAR price (mainnet pool 9)', fmtPrice(price)],
        ['Chainlink HBAR/USD', isNum(oracle) ? `${fmtPrice(oracle)} (${fmtNum(divBps, 0)} bps apart)` : '—'],
        p.range && ['Distance to edges', `${fmtPct(p.range.distToLowerPct)} above low · ${fmtPct(p.range.distToUpperPct)} below high`],
        ['In position', isNum(p.positionHbar) ? `${fmtNum(p.positionHbar, 0)} HBAR + ${fmtNum(p.positionUsdc, 2)} USDC` : '—'],
        ['Idle', `${fmtNum(p.idleHbar, 0)} HBAR + ${fmtNum(p.idleUsdc, 2)} USDC`],
        ['Accrued fees (uncollected)', fmtUsd(p.feesUsd)],
        ['Costs paid (cumulative)', fmtUsd(p.costsUsd)],
        ['Position value (paper)', fmtUsd(p.valueUsd)],
      ]),
      el('p', { class: 'table-note' }, 'Valued on real mainnet prices and swaps; testnet mirror positions are shown under On-chain evidence.'),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Latest decision
  // -------------------------------------------------------------------------------------------

  function railList(rail) {
    const txs = arr(rail && rail.txs);
    if (!txs.length) return null;
    return el(
      'ul',
      { class: 'plain small' },
      txs.map((t) => el('li', {}, link(t.url, short(t.txId || 'transaction', 34)), t.kind ? ` · ${t.kind}` : '', t.status ? ` · ${t.status}` : '')),
    );
  }

  function renderDecision(s) {
    const b = bodyOf('decision-card');
    b.replaceChildren();
    const d = s.decision;
    if (!d) {
      b.append(empty('No decision yet', s.latestCycle ? 'The latest cycle has no decision record.' : 'Decisions appear once the agent loop runs.'));
      return;
    }
    const e = s.engine || {};
    const cand = arr(s.candidates).find((c) => c.id === d.candidateId);
    const val = d.validation || {};
    b.append(
      el(
        'div',
        { class: 'row gap' },
        actionPill(d.action),
        el('strong', { class: 'mono' }, strOr(d.candidateId)),
        el('span', { class: 'muted small' }, `#${d.seq ?? '?'} · ${fmtTime(d.ts)}${isNum(d.ts) ? ` (${fmtAgo(d.ts)})` : ''}`),
      ),
      cand && cand.description ? el('div', { class: 'muted small' }, cand.description) : null,
      el('blockquote', { class: 'just' }, strOr(d.justification, 'No justification recorded.')),
      el(
        'div',
        { class: 'row gap small' },
        sourcePill(d.source),
        el('span', { class: 'muted' }, [d.provider, d.model].filter(Boolean).join(' / ') || 'model n/a'),
        isNum(d.costUsd) && d.costUsd > 0 ? el('span', { class: 'muted' }, `· ${fmtUsd(d.costUsd, 4)}`) : null,
        d.agreedWithEngine === true
          ? el('span', { class: 'pos' }, '· agrees with engine')
          : d.agreedWithEngine === false
            ? el('span', { class: 'warn' }, `· differs from engine (engine: ${strOr(d.engineChoiceId || e.engineChoiceId)})`)
            : null,
      ),
      dl([
        ['Engine recommendation', e.recommendation ? `${e.recommendation}${e.recommendation === 'SWITCH' && e.bestId ? ` → ${e.bestId}` : ''}` : '—'],
        ['Switch buffer', fmtUsd(e.bufferUsd)],
        ['σ 24h · confidence', `${fmtPct(e.sigma24h)} · ${strOr(e.confidence)}`],
        ['Policy gate', policyPill(s.latestCycle && s.latestCycle.policy)],
      ]),
    );
    if (arr(d.anomalyFlags).length) b.append(el('h3', {}, 'Anomaly flags'), el('div', {}, arr(d.anomalyFlags).map((f) => el('span', { class: 'flag' }, f))));
    if (arr(d.riskNotes).length) b.append(el('h3', {}, 'Risk notes'), el('ul', { class: 'notes' }, arr(d.riskNotes).map((r) => el('li', {}, r))));
    if (val.ok === false || arr(val.reasons).length) {
      b.append(el('h3', {}, 'Validation: rejected → automatic HOLD'), el('ul', { class: 'reasons' }, arr(val.reasons).map((r) => el('li', {}, r))));
    } else if (val.ok === true) {
      b.append(el('p', { class: 'small muted', style: 'margin:10px 0 0' }, mark(true), ' Validated in code: schema, vetted candidate, score re-check, buffer over HOLD.'));
    }
    if (arr(val.warnings).length) b.append(el('ul', { class: 'notes' }, arr(val.warnings).map((w) => el('li', {}, w))));
    const rl = railList(s.rail);
    if (rl) b.append(el('h3', {}, 'Testnet mirror (LIVE TESTNET)'), rl);
    if (d.cycleId) {
      b.append(el('div', { class: 'row gap', style: 'margin-top:12px' }, el('button', { type: 'button', class: 'btn primary', onclick: () => openDrill(d.cycleId) }, 'Drill down: forecast vs realized →')));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Guardrails & co-sign
  // -------------------------------------------------------------------------------------------

  const METRIC_NAMES = {
    snapshotAgeSec: ['Snapshot age', 's'],
    mirrorLagSec: ['Mirror lag', 's'],
    oracleAgeSec: ['Oracle age', 's'],
    oracleDivergenceBps: ['Oracle vs pool', 'bps'],
    cooldownRemainingSec: ['Cooldown remaining', 's'],
  };
  const LIMIT_NAMES = {
    perActionMaxUsd: ['Per-action cap', 'usd'],
    dailyTurnoverMaxUsd: ['Daily turnover cap', 'usd'],
    maxSlippageBps: ['Max slippage', 'bps'],
    minHotHbarReserve: ['Min hot HBAR reserve', 'hbar'],
    hotCapHbar: ['Hot-wallet cap (above → co-sign)', 'hbar'],
    maxSnapshotAgeSec: ['Max snapshot age', 's'],
    maxMirrorLagSec: ['Max mirror lag', 's'],
    maxOracleDivergenceBps: ['Max oracle divergence', 'bps'],
    maxOracleAgeSec: ['Max oracle age', 's'],
    cooldownSec: ['Cooldown between actions', 's'],
  };

  function cosignBox(sc) {
    const exp = isNum(sc.expiresAtMs) ? sc.expiresAtMs / 1000 : null;
    return el(
      'div',
      { class: 'cosign' },
      el(
        'div',
        { class: 'row gap' },
        el('strong', {}, `${fmtHbar(sc.amountHbar)} treasury → hot`),
        sc.expired ? pill('EXPIRED', 'p-reject') : exp ? el('span', { class: 'muted small' }, `expires ${fmtAgo(exp)}`) : null,
        link(sc.hashscan, sc.scheduleId || 'schedule'),
      ),
      sc.reason ? el('div', { class: 'muted small' }, sc.reason) : null,
      el('div', { class: 'cmd' }, code(sc.cosignHint || 'npm run cosign -- --list'), copyBtn(sc.cosignHint || 'npm run cosign -- --list')),
      el('div', { class: 'faint small' }, 'Owner runs this locally; the owner key never enters the agent or the browser.'),
    );
  }

  function renderGuard(s) {
    const b = bodyOf('guard-card');
    b.replaceChildren();
    const pol = s.policy;
    b.append(el('div', { class: 'row gap' }, el('span', { class: 'muted small' }, 'Latest policy result'), policyPill(pol)));
    if (pol && arr(pol.checks).length) {
      b.append(
        el(
          'ul',
          { class: 'plain checks small' },
          arr(pol.checks).map((c) => el('li', {}, mark(c.pass), el('span', {}, strOr(c.name, 'check'), c.detail ? el('span', { class: 'muted' }, ` — ${c.detail}`) : null))),
        ),
      );
    } else if (pol && arr(pol.reasons).length) {
      b.append(el('ul', { class: 'reasons' }, arr(pol.reasons).map((r) => el('li', {}, r))));
    } else if (!pol) {
      b.append(el('p', { class: 'muted small' }, 'No policy result recorded yet.'));
    }
    if (pol && pol.requiresTopUp) b.append(el('p', { class: 'warn small' }, `This action needs a co-signed treasury top-up of ${fmtHbar(pol.topUpHbar)}.`));
    const m = objOr(pol && pol.metrics);
    const mRows = Object.keys(m)
      .filter((k) => isNum(m[k]))
      .map((k) => [METRIC_NAMES[k] ? METRIC_NAMES[k][0] : humanize(k), fmtUnit(m[k], METRIC_NAMES[k] ? METRIC_NAMES[k][1] : /bps/i.test(k) ? 'bps' : /sec$/i.test(k) ? 's' : '')]);
    if (mRows.length) b.append(dl(mRows));

    b.append(el('h3', {}, 'Pending co-sign approvals'));
    if (s.ownerSigning === 'auto') {
      b.append(
        el(
          'p',
          { class: 'small', style: 'margin:0 0 6px 0' },
          el('strong', {}, 'Owner signing: AUTO (testnet only). '),
          'This worker holds the owner key and co-signs approvals and top-ups itself; such actions are labelled COSIGN:AUTO in their HCS receipts. Switch to OWNER_SIGNING=manual beyond testnet.',
        ),
      );
    }
    const pending = arr(s.pendingSchedules);
    if (!pending.length) {
      b.append(
        el(
          'p',
          { class: 'muted small', style: 'margin:0' },
          'None. A move above the hot-wallet cap becomes a scheduled treasury → hot transfer (2-of-2 key) that executes only after the owner runs ',
          code('npm run cosign -- <scheduleId>'),
          '.',
        ),
      );
    } else {
      pending.forEach((sc) => b.append(cosignBox(sc)));
    }

    const lim = objOr(s.policyLimits && s.policyLimits.limits);
    const limRows = Object.keys(LIMIT_NAMES)
      .filter((k) => isNum(lim[k]))
      .map((k) => [LIMIT_NAMES[k][0], fmtUnit(lim[k], LIMIT_NAMES[k][1])]);
    if (limRows.length) b.append(el('h3', {}, `Limits (${s.policyLimits && s.policyLimits.source === 'run' ? 'this run' : 'defaults'})`), dl(limRows));

    const acc = objOr(s.accounts);
    const hot = objOr(acc.hot);
    const tre = objOr(acc.treasury);
    b.append(
      el('h3', {}, 'Custody'),
      dl([
        ['Hot (agent key)', link(hot.hashscan, hot.id)],
        [`Treasury (${strOr(tre.threshold, '2-of-2')})`, link(tre.hashscan, tre.id)],
        ['Emergency pause', s.paused ? pill('ON: no new actions', 'p-reject') : pill('OFF', 'p-pass')],
      ]),
    );
  }


  // -------------------------------------------------------------------------------------------
  // Earning mode (research/12): one pot across four pools — shown only when the run is earning
  // -------------------------------------------------------------------------------------------

  const ASSET_LIST = ['USDC', 'HBAR', 'SAUCE'];

  function shareMeter(value, lo, hi, cap) {
    const pct = (x) => `${Math.max(0, Math.min(100, x * 100)).toFixed(1)}%`;
    const m = el('div', { class: 'meter', title: 'band = allowed range; bar = current share' });
    if (isNum(lo) && isNum(hi)) m.append(el('div', { class: 'band', style: `left:${pct(lo)};width:${pct(hi - lo)}` }));
    if (isNum(cap)) m.append(el('div', { class: 'band', style: `left:0;width:${pct(cap)}` }));
    if (isNum(value)) m.append(el('div', { class: 'val', style: `left:${pct(value)}` }));
    return m;
  }

  function earnCandidateTable(rows) {
    const score = (c) => (isNum(c.score) ? c.score : -1e18);
    const feasible = rows.filter((c) => c.feasible === true).sort((a, b) => score(b) - score(a));
    const pick = [];
    for (const c of rows) if ((c.isHold || c.isBest || c.isChosen) && !pick.includes(c)) pick.push(c);
    for (const c of feasible) {
      if (pick.length >= 12) break;
      if (!pick.includes(c)) pick.push(c);
    }
    pick.sort((a, b) => score(b) - score(a));
    const trs = pick.map((c) => {
      const comp = objOr(c.components);
      const md = objOr(c.mandate);
      const cls = [c.isBest ? 'r-best' : '', c.isHold ? 'r-hold' : '', c.isChosen ? 'r-chosen' : '', c.feasible === false ? 'r-infeasible' : ''].filter(Boolean).join(' ');
      return el(
        'tr',
        { class: cls || null },
        td(
          el(
            'span',
            {},
            el('span', { class: 'mono' }, c.id),
            c.isBest ? el('span', { class: 'tag t-best' }, '★ BEST') : null,
            c.isHold ? el('span', { class: 'tag t-hold' }, 'HOLD') : null,
            c.isChosen ? el('span', { class: 'tag t-chosen' }, '✓ APPLIED') : null,
          ),
        ),
        td(fmtNum(c.score, 2), 'num'),
        td(c.isHold ? el('span', { class: 'muted' }, '0') : el('span', { class: signClass(c.dHoldUsd) }, fmtSignedUsd(c.dHoldUsd)), 'num'),
        td(fmtUsd(comp.feesUsd), 'num'),
        td(fmtUsd(comp.incentivesUsd), 'num'),
        td(fmtUsd(comp.stakingUsd), 'num'),
        td(fmtSignedUsd(comp.priceEffectUsd), 'num'),
        td(fmtSignedUsd(c.cvar5RelPnlUsd), 'num'),
        td(fmtPct(c.pExit, 0), 'num'),
        td(`${fmtPct(md.usdShare, 0)} / ${fmtPct(md.sauceShare, 0)}`, 'num'),
        td(fmtUsd(c.switchCostUsd), 'num'),
      );
    });
    return table(
      [
        { label: 'Candidate (HBAR/USDC + SAUCE/HBAR)' },
        { label: 'Score', num: true, title: 'mean − λ·CVaR penalty (USD over the horizon, after costs)' },
        { label: 'Δ vs HOLD', num: true },
        { label: 'Fees', num: true, title: 'Expected swap fees (USD)' },
        { label: 'Incentives', num: true, title: 'Expected LARI / farm rewards after the haircut (USD)' },
        { label: 'Staking', num: true, title: 'Expected native staking on idle HBAR (USD)' },
        { label: 'Price effect', num: true, title: 'LVR, SAUCE-vs-HBAR and costs vs the benchmark (USD)' },
        { label: 'CVaR 5%', num: true },
        { label: 'P(exit)', num: true },
        { label: 'USD / SAUCE share', num: true, title: 'Target state shares (mandate)' },
        { label: 'Switch cost', num: true },
      ],
      trs,
    );
  }

  function renderEarning(s) {
    const sec = $('#earning');
    const nav = $('#earning-nav');
    const badge = $('#mode-badge');
    const on = s && s.mode === 'earning' && s.earning;
    if (badge) {
      badge.hidden = !s || !s.run;
      badge.textContent = on ? 'EARNING MODE: ON' : 'EARNING MODE: OFF';
      badge.classList.toggle('off', !on);
    }
    if (nav) nav.hidden = !on;
    if (!sec) return;
    sec.hidden = !on;
    if (!on) return;
    const e = s.earning;
    const b = bodyOf('earning');
    b.replaceChildren();
    const prices = objOr(e.prices);
    b.append(
      el(
        'p',
        { class: 'table-note', style: 'margin:0 0 10px' },
        'MAINNET SHADOW (PAPER): one paper pot valued on the real mainnet path; figures are paper results, not profit. ',
        `HBAR ${fmtPrice(prices.S)} · SAUCE/HBAR ${fmtNum(prices.R, 5)} · SAUCE ${isNum(prices.sauceUsd) ? `$${prices.sauceUsd.toPrecision(4)}` : '—'}`,
        isNum(e.asOf) ? ` · marked ${fmtAgo(e.asOf)}` : '',
        '. The mode is a run parameter (read-only here).',
      ),
    );

    // Pot per pool
    const pools = arr(e.pools);
    const poolRows = pools.map((p) => {
      const band = p.band ? `${fmtNum(p.band.low, 6)} – ${fmtNum(p.band.high, 6)} (±${fmtPct(p.band.halfWidthPct, 1)})` : 'full range';
      const amts = objOr(p.amounts);
      return el(
        'tr',
        {},
        td(el('span', {}, el('span', { class: 'mono' }, strOr(p.pool)), el('span', { class: 'desc' }, strOr(p.name, '')))),
        td(fmtUsd(p.valueUsd), 'num'),
        td(isNum(e.navUsd) && e.navUsd > 0 && isNum(p.valueUsd) ? fmtPct(p.valueUsd / e.navUsd, 0) : '—', 'num'),
        td(band),
        td(p.inRange === true ? pill('IN RANGE', 'p-in') : p.inRange === false ? pill('OUT OF RANGE', 'p-out') : '—'),
        td(p.staked === true ? 'farm' : p.staked === false ? 'not staked' : '—'),
        td(ASSET_LIST.filter((a) => isNum(amts[a]) && amts[a] > 0).map((a) => `${fmtNum(amts[a], a === 'USDC' ? 2 : 0)} ${a}`).join(' + ') || '—'),
      );
    });
    b.append(
      el('h3', { style: 'margin:0 0 6px;font-size:13px' }, 'Pot per pool'),
      poolRows.length
        ? table([{ label: 'Pool' }, { label: 'Value', num: true }, { label: 'Share', num: true }, { label: 'Band (pool price units)' }, { label: 'Range' }, { label: 'Farm' }, { label: 'Tokens' }], poolRows)
        : empty('No pool position', 'The whole pot is idle (staked HBAR / USDC / SAUCE).'),
    );

    // Idle, attribution, mandate + epoch
    const idle = objOr(e.idle);
    const acc = objOr(e.accrued);
    const at = objOr(e.attribution);
    const md = objOr(e.mandate);
    const inc = objOr(e.incentives);
    const adj = e.lastAdjustments;
    const grid = el('div', { class: 'earn-grid', style: 'margin-top:14px' });
    grid.append(
      el(
        'div',
        {},
        el('h3', {}, 'Idle per asset'),
        dl([
          ['USDC', fmtNum(idle.USDC, 2)],
          ['HBAR', `${fmtNum(idle.HBAR, 0)}${idle.hbarStaked ? ' (natively staked)' : ''}`],
          ['SAUCE', fmtNum(idle.SAUCE, 0)],
          ['Idle value', fmtUsd(idle.valueUsd)],
          ['Accrued (uncollected)', fmtUsd(acc.valueUsd)],
        ]),
      ),
      el(
        'div',
        {},
        el('h3', {}, 'Attribution (lifetime, paper)'),
        dl([
          ['Swap fees', fmtUsd(at.feesUsd)],
          ['Incentives (LARI, farms)', fmtUsd(at.incentivesUsd)],
          ['Native staking', fmtUsd(at.stakingUsd)],
          ['Costs paid', fmtUsd(at.costsUsd)],
          ['Switches', isNum(at.switches) ? String(at.switches) : '—'],
          ['vs hold · vs unmanaged', el('span', {}, signed(e.vsHoldUsd), ' · ', signed(e.vsUnmanagedUsd))],
        ]),
      ),
      el(
        'div',
        {},
        el('h3', {}, 'Owner mandate'),
        el('div', { class: 'small' }, `USD share ${fmtPct(md.usdShare, 1)} (allowed ${fmtPct(md.usdLow, 0)} – ${fmtPct(md.usdHigh, 0)})`),
        shareMeter(md.usdShare, md.usdLow, md.usdHigh, null),
        el('div', { class: 'small', style: 'margin-top:6px' }, `SAUCE share ${fmtPct(md.sauceShare, 1)} (cap ${fmtPct(md.sauceCap, 0)})`),
        shareMeter(md.sauceShare, null, null, md.sauceCap),
        el('div', { style: 'margin-top:6px' }, md.ok === false ? pill('MANDATE DRIFT', 'p-out') : md.ok === true ? pill('WITHIN MANDATE', 'p-in') : '—'),
        el('h3', { style: 'margin-top:12px' }, 'Incentive epoch'),
        dl([
          ['LARI epoch', isNum(inc.epoch) ? String(inc.epoch) : '—'],
          ['Next epoch in', isNum(inc.secondsToNextEpoch) ? fmtDuration(inc.secondsToNextEpoch) : '—'],
          [
            'Last adjustments',
            adj && adj.adjustments
              ? `${Object.entries(adj.adjustments)
                  .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join('/') : v}`)
                  .join(', ')} (cycle ${adj.seq ?? '?'}${adj.reason ? `: ${adj.reason}` : ''})`
              : 'none',
          ],
        ]),
      ),
    );
    b.append(grid);

    // Candidate components
    const rows = arr(e.candidates);
    if (rows.length) {
      b.append(
        el('h3', { style: 'margin:4px 0 6px;font-size:13px' }, 'Portfolio candidates (latest cycle): expected components over the horizon'),
        earnCandidateTable(rows),
        el(
          'p',
          { class: 'table-note' },
          'Scored against the benchmark "hold the current tokens with SAUCE counted as HBAR, never staked": the engine is never rewarded for a price bet. Incentive rates at the decision time are assumed to hold over the horizon.',
        ),
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Agent mode (research/17): shown only when the run has a decider ('engine' | 'agent'). Read-only: the
  // dashboard never triggers a trade or a session.
  // -------------------------------------------------------------------------------------------

  function legsText(target) {
    const legs = arr(objOr(target).legs);
    if (!target) return '—';
    if (!legs.length) return 'all idle (RESERVE)';
    return legs.map((l) => `${strOr(l.pool)} ${l.widthPct === null || l.widthPct === undefined ? 'full range' : `±${l.widthPct}%`} · ${fmtPct(l.fracNav, 0)} of NAV`).join(' + ');
  }

  function ruleText(rule) {
    const r = objOr(rule);
    if (!rule) return '';
    return ` + standing rule: ${strOr(r.kind)} ${strOr(r.pool)} ±${r.widthPct}% (every ${isNum(r.checkSec) ? fmtDuration(r.checkSec) : '?'}, ≤ ${r.maxFiresPer24h ?? '?'} fires/24 h, expires in ${r.expiresInH ?? '?'} h)`;
  }

  function renderAgent(s) {
    const sec = $('#agent');
    const nav = $('#agent-nav');
    const on = s && (s.decider === 'engine' || s.decider === 'agent') && s.agent;
    if (nav) nav.hidden = !on;
    if (!sec) return;
    sec.hidden = !on;
    if (!on) return;
    const a = s.agent;
    const chip = $('#agent-decider');
    if (chip) chip.textContent = `DECIDER: ${a.decider === 'agent' ? 'LLM AGENT' : 'ENGINE POLICY'} · APPETITE: ${strOr(a.appetite, 'balanced').toUpperCase()}`;
    const sub = $('#agent-subtitle');
    if (sub) sub.textContent = `(${strOr(a.engineVersion, 'earn-1.1.0')}${a.provider && a.provider.model ? ` · ${a.provider.model}` : ''}; decisions validated by the engine, executed only through the policy gate)`;
    const b = bodyOf('agent');
    b.replaceChildren();
    b.append(
      el(
        'p',
        { class: 'table-note', style: 'margin:0 0 10px' },
        'MAINNET SHADOW (PAPER): every decision below was taken on the paper pot; figures are paper results, not profit. The decider and the risk appetite are run parameters; there is no trade button on this page. ',
        a.decider === 'agent' ? 'Sessions are anonymized (POOL_n / TOKEN_x) and validated by the earn-1.1.0 engine before anything executes.' : 'The earn-1.1.0 engine policy decides (no LLM).',
      ),
    );

    // Latest session
    const ls = a.latestSession;
    if (!ls) b.append(empty('No session yet', 'Sessions start on triggers (engine wants a switch, near tie, out of range, large move, rule events, heartbeat).'));
    else {
      const d = objOr(ls.decision);
      const v = ls.validation;
      const ex = objOr(ls.execution);
      const cost = objOr(ls.cost);
      const brief = objOr(ls.briefing);
      const calls = arr(ls.toolCalls);
      const head = el(
        'div',
        { class: 'earn-grid' },
        el(
          'div',
          {},
          el('h3', {}, `Latest session ${strOr(ls.sessionId, '')}`),
          dl([
            ['When', isNum(ls.ts) ? `${fmtAgo(ls.ts)} (cycle ${ls.seq ?? '?'})` : '—'],
            ['Trigger', arr(ls.trigger).join(' + ') || '—'],
            ['Engine choice', `${strOr(brief.engineChoice)}${isNum(brief.engineMeanPctNav) ? ` (7-day mean ${fmtNum(brief.engineMeanPctNav, 3)}% NAV)` : ''}`],
            ['Model', `${strOr(ls.provider, '')} ${strOr(ls.model)}`],
            ['End', strOr(ls.end)],
            ['Cost', `${fmtUsd(cost.usd, 4)} · ${cost.requests ?? 0} request(s) · in ${cost.inputTokens ?? 0} / out ${cost.outputTokens ?? 0} tokens${cost.cacheReadTokens ? ` · cache read ${cost.cacheReadTokens}` : ''}`],
          ]),
        ),
        el(
          'div',
          {},
          el('h3', {}, 'Decision'),
          el('div', {}, d.decision === 'PROPOSE' ? pill('PROPOSE', 'p-exec') : pill(strOr(d.decision, 'HOLD'), 'p-hold'), ' ', el('span', { class: 'small' }, `${legsText(d.target)}${ruleText(d.rule)}`)),
          el('div', { class: 'agent-just' }, strOr(d.justification, '(no justification)')),
          el('div', { class: 'small muted' }, `Confidence ${strOr(d.confidence)} · cites: ${arr(d.citations).map((c) => `${c.id} → ${c.source}`).join(', ') || 'none'}`),
        ),
        el(
          'div',
          {},
          el('h3', {}, 'Validation & execution'),
          dl([
            ['Validation', v ? (v.accepted ? pill('ACCEPTED', 'p-in') : el('span', {}, pill('REJECTED', 'p-out'), ' ', arr(v.codes).join(', '))) : 'not validated (HOLD)'],
            ['Risk (worst week)', v && v.risk ? `${fmtNum(objOr(v.risk).worstWeekPctNav, 2)}% of NAV (limit ${fmtNum(objOr(v.risk).limitWorstWeek, 1)}%)` : '—'],
            ['Owner co-sign', ex.requiresCosign ? pill('REQUIRED', 'p-out') : 'not required'],
            ['Executed', ex.executed ? pill('EXECUTED', 'p-exec') : `no${ex.blockedBy ? ` (${ex.blockedBy})` : ''}`],
            ['Notional', fmtUsd(ex.notionalUsd)],
            ['Policy', strOr(ls.policy)],
          ]),
        ),
      );
      b.append(head);
      if (calls.length) {
        b.append(
          el('h3', { style: 'margin:4px 0 6px;font-size:13px' }, `Tool calls in order (${calls.length})`),
          el(
            'ol',
            { class: 'agent-calls' },
            ...calls.map((c) =>
              el(
                'li',
                {},
                el('span', { class: 'mono' }, `${strOr(c.id, '')} ${strOr(c.name)}`),
                c.isError ? el('span', {}, ' ', pill('ERROR', 'p-out')) : '',
                el('span', { class: 'out' }, strOr(c.output, '')),
              ),
            ),
          ),
        );
      }
      if (brief.excerpt) b.append(el('details', { style: 'margin:6px 0 12px' }, el('summary', { class: 'small' }, `Briefing (anonymized, ${brief.chars ?? '?'} chars)`), el('pre', { class: 'small', style: 'white-space:pre-wrap' }, brief.excerpt)));
    }

    // Rules, memory, deviation + risk budget
    const rules = objOr(a.rules);
    const mem = objOr(a.memory);
    const dg = objOr(mem.digest);
    const dev = objOr(a.deviation);
    const rb = objOr(a.riskBudget);
    const ct = objOr(a.counters);
    const ruleRows = arr(rules.active).map((r) =>
      el('tr', {}, td(el('span', { class: 'mono' }, `${r.id} v${r.version}`)), td(r.status === 'ACTIVE' ? pill('ACTIVE', 'p-in') : pill(strOr(r.status), 'p-out')), td(`${strOr(r.kind)} ${strOr(r.pool)} ±${r.widthPct}%`), td(isNum(r.expiresInH) ? `${r.expiresInH} h` : '—', 'num'), td(`${r.fires24h ?? 0} / ${r.firesTotal ?? 0}`, 'num'), td(isNum(r.netVsHoldUsd) ? signed(r.netVsHoldUsd) : '—', 'num')),
    );
    const grid = el('div', { class: 'earn-grid', style: 'margin-top:14px' });
    const devLine = (x) => {
      const o = objOr(x);
      return `${o.deviations ?? 0} deviation(s) of ${o.graded ?? 0} graded · realized value ${isNum(o.deviationValueUsd) ? fmtUsd(o.deviationValueUsd) : '—'}${isNum(o.meanDeviationUsd) ? ` (mean ${fmtUsd(o.meanDeviationUsd)}, ${o.positive ?? 0} positive)` : ''}`;
    };
    grid.append(
      el(
        'div',
        {},
        el('h3', {}, 'Standing rules'),
        ruleRows.length ? table([{ label: 'Rule' }, { label: 'Status' }, { label: 'Spec' }, { label: 'Expires', num: true }, { label: 'Fires 24 h / all', num: true }, { label: 'Net vs HOLD', num: true }], ruleRows) : empty('No active rule', 'Rules are set by accepted decisions; they expire after 48 h unless renewed.'),
        arr(rules.ended).length ? el('div', { class: 'small muted', style: 'margin-top:6px' }, `Ended: ${arr(rules.ended).map((r) => `${r.id} ${strOr(r.status)}${r.reason ? ` (${r.reason})` : ''}, ${r.fires ?? 0} fire(s)`).join(' · ')}`) : '',
      ),
      el(
        'div',
        {},
        el('h3', {}, 'Memory'),
        dl([
          ['Plan', dg.plan ? `${strOr(objOr(dg.plan).text)}${objOr(dg.plan).reviewDue ? ' (review due)' : ''}` : 'none'],
          ['Notes', arr(objOr(dg.notes).r).map((n) => `${n[0]} [${n[3]}] ${n[4]}`).join(' · ') || 'none'],
          ['Hypotheses (code-checked)', arr(objOr(dg.hyp).r).map((h) => `${h[0]} ${h[1]}: ${h[2]}${isNum(h[3]) ? ` (n=${h[3]})` : ''}`).join(' · ') || 'none'],
          ['Calibration', dg.cal ? `n=${objOr(dg.cal).n} · incentives ×${fmtNum(objOr(dg.cal).incRatio, 2)} · fees ×${fmtNum(objOr(dg.cal).feeRatio, 2)} · in 90% band ${fmtPct(objOr(dg.cal).in90, 0)}` : 'no day-7 outcome yet'],
          ['Scorecard', dg.score ? `beat HOLD ${fmtPct(objOr(dg.score).execBeatHold, 0)} · vs HOLD ${fmtUsd(objOr(dg.score).execVsHoldUsd)} · agrees with engine ${fmtPct(objOr(dg.score).agreeEngine, 0)} · deviations ${fmtUsd(objOr(dg.score).devVsEngineUsd)}` : 'no day-7 outcome yet'],
          ['Chain', `${mem.events ?? 0} event(s), head ${strOr(mem.head, '').slice(0, 12)}…`],
        ]),
      ),
      el(
        'div',
        {},
        el('h3', {}, 'Deviation from the engine'),
        dl([
          ['Day 1', devLine(dev.day1)],
          ['Day 7', devLine(dev.day7)],
          ['Engine choice now', a.engineChoice ? `${strOr(a.engineChoice.id)} (${strOr(a.engineChoice.decision)})` : '—'],
        ]),
        el('h3', { style: 'margin-top:12px' }, 'Weekly risk budget'),
        el('div', { class: 'small' }, `Held pot worst week ${isNum(rb.usedWorstWeekPctNav) ? `${fmtNum(rb.usedWorstWeekPctNav, 2)}%` : '—'} of NAV vs limit ${isNum(rb.limitWorstWeekPctNav) ? `${rb.limitWorstWeekPctNav}%` : '—'} (${strOr(rb.appetite)}; stress limit ${isNum(rb.stressLimitPctNav) ? `${rb.stressLimitPctNav}%` : '—'})`),
        // meter scaled to twice the limit: the band (allowed) ends at the middle
        isNum(rb.limitWorstWeekPctNav) && rb.limitWorstWeekPctNav > 0 ? shareMeter(isNum(rb.usedWorstWeekPctNav) ? rb.usedWorstWeekPctNav / (2 * rb.limitWorstWeekPctNav) : null, null, null, 0.5) : '',
        el('div', { class: 'small muted', style: 'margin-top:6px' }, `${ct.sessions ?? 0} session(s) · ${ct.fires ?? 0} rule fire(s) (${ct.firesBlocked ?? 0} blocked) · ${ct.cosignRequired ?? 0} co-sign(s) · LLM ${fmtUsd(ct.llmCostUsd, 4)}`),
      ),
    );
    b.append(grid);
  }

  // -------------------------------------------------------------------------------------------
  // Candidate table
  // -------------------------------------------------------------------------------------------

  function candidateTable(rows) {
    const score = (c) => (isNum(c.score) ? c.score : -1e18);
    const sorted = [...rows].sort((a, b) => score(b) - score(a));
    const trs = sorted.map((c) => {
      const cls = [c.isBest ? 'r-best' : '', c.isHold ? 'r-hold' : '', c.isChosen ? 'r-chosen' : '', c.feasible === false ? 'r-infeasible' : ''].filter(Boolean).join(' ');
      const tags = [
        c.isBest ? el('span', { class: 'tag t-best', title: 'Engine best by score' }, '★ BEST') : null,
        c.isHold ? el('span', { class: 'tag t-hold', title: 'Current state' }, 'HOLD') : null,
        c.isChosen ? el('span', { class: 'tag t-chosen', title: 'Applied this cycle' }, '✓ APPLIED') : null,
      ];
      const feas =
        c.feasible === false
          ? el('span', { class: 'neg' }, '✗ ', strOr(c.infeasibleReason, 'infeasible'))
          : c.feasible === true
            ? el('span', {}, mark(true), c.clearsBuffer === true ? el('span', { class: 'pos small' }, ' clears buffer') : c.clearsBuffer === false ? el('span', { class: 'muted small' }, ' below buffer') : null)
            : '—';
      return el(
        'tr',
        { class: cls || null },
        td(el('span', {}, el('span', { class: 'mono' }, c.id), tags, c.description ? el('span', { class: 'desc' }, c.description) : null)),
        td(fmtNum(c.score, 2), 'num'),
        td(c.isHold ? el('span', { class: 'muted' }, '0') : el('span', { class: signClass(c.dHoldUsd) }, fmtSignedUsd(c.dHoldUsd)), 'num'),
        td(fmtSignedUsd(c.meanRelPnlUsd), 'num'),
        td(fmtSignedUsd(c.cvar5RelPnlUsd), 'num'),
        td(`${fmtNum(c.p05, 2)} · ${fmtNum(c.p50, 2)} · ${fmtNum(c.p95, 2)}`, 'num'),
        td(fmtPct(c.pExit, 0), 'num'),
        td(fmtUsd(c.expectedFeesUsd), 'num'),
        td(fmtUsd(c.switchCostUsd), 'num'),
        td(feas),
      );
    });
    return table(
      [
        { label: 'Candidate' },
        { label: 'Score', num: true, title: 'mean − λ·CVaR penalty − switch cost (USD)' },
        { label: 'Δ vs HOLD', num: true, title: 'score − HOLD score' },
        { label: 'Mean', num: true, title: 'Expected relative PnL vs keeping the tokens, after costs' },
        { label: 'CVaR 5%', num: true, title: 'Mean of the worst 5% of simulated outcomes' },
        { label: 'p05 · p50 · p95', num: true },
        { label: 'P(exit)', num: true, title: 'Probability the price leaves the range within the horizon' },
        { label: 'Exp. fees', num: true },
        { label: 'Switch cost', num: true },
        { label: 'Feasible' },
      ],
      trs,
    );
  }

  function renderCandidates(s) {
    const b = bodyOf('candidates');
    b.replaceChildren();
    const rows = arr(s.candidates);
    if (!rows.length) {
      b.append(empty('No candidates yet', 'Every cycle the engine simulates and costs ~15 candidates (HOLD, RESERVE, V1 full range, V2 widths, range orders).'));
      return;
    }
    const e = s.engine || {};
    b.append(
      el(
        'p',
        { class: 'table-note', style: 'margin:0 0 10px' },
        `Engine: ${strOr(e.recommendation)}${e.recommendation === 'SWITCH' && e.bestId ? ` → ${e.bestId}` : ''}. `,
        `A switch needs Δ vs HOLD > ${fmtUsd(e.bufferUsd)} (buffer); Monte Carlo noise ${fmtUsd(e.noiseUsd)}; σ24h ${fmtPct(e.sigma24h)}; confidence ${strOr(e.confidence)}`,
        e.engineVersion ? `; engine ${e.engineVersion}` : '',
        '.',
      ),
      candidateTable(rows),
      el(
        'p',
        { class: 'table-note' },
        'USD over the 24 h horizon, relative to keeping the current tokens, after gas, fees and slippage (paper). Holding is a valid outcome when costs exceed the expected benefit.',
      ),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Live NAV chart
  // -------------------------------------------------------------------------------------------

  async function loadLiveChart(s) {
    const b = bodyOf('live-chart');
    if (!s.run || !s.run.id) {
      b.replaceChildren(empty('No live run yet', 'The paper NAV vs unmanaged and hold curves appear once the live loop marks the book.'));
      return;
    }
    const marks = await api(`/api/marks?run=${encodeURIComponent(s.run.id)}`);
    equityChart(b, marks, { agentName: 'Agent book (paper)' });
  }

  // -------------------------------------------------------------------------------------------
  // Timeline
  // -------------------------------------------------------------------------------------------

  async function loadTimeline(more) {
    const t = app.timeline;
    const limit = more ? t.pageSize : Math.max(t.pageSize, t.items.length);
    const offset = more ? t.items.length : 0;
    const q = new URLSearchParams({ limit: String(Math.min(limit, 1000)), offset: String(offset) });
    if (t.executedOnly) q.set('executed', '1');
    const data = await api(`/api/cycles?${q}`);
    t.items = more ? t.items.concat(arr(data.items)) : arr(data.items);
    t.total = isNum(data.total) ? data.total : t.items.length;
    t.runId = data.runId ?? null;
    renderTimeline();
  }

  function gradeCell(g) {
    if (!g) return el('span', { class: 'faint' }, 'pending');
    return el(
      'span',
      { class: 'nowrap' },
      `regret ${fmtUsd(g.regretUsd)}`,
      isNum(g.forecastPercentile) ? el('span', { class: g.withinBand ? 'pos' : 'neg' }, ` · p${Math.round(g.forecastPercentile * 100)}`) : null,
    );
  }

  function renderTimeline() {
    const b = bodyOf('timeline');
    b.replaceChildren();
    const t = app.timeline;
    if (!t.items.length) {
      b.append(
        t.executedOnly
          ? empty('No executed decisions yet', 'Untick "Executed only" to see HOLD/WAIT cycles; holding is often the right call when costs exceed the expected gain.')
          : empty('No cycles yet', app.state && app.state.run ? 'The live run has not completed a cycle yet.' : 'Start the agent loop to record decision cycles.'),
      );
      return;
    }
    const topicUrl = objOr(objOr(app.state && app.state.accounts).hcsTopic).hashscan;
    const rows = t.items.map((c) => {
      const d = c.decision || {};
      const tr = el(
        'tr',
        { class: `clickable${c.action === 'EXECUTE' ? ' r-chosen' : ''}`, title: 'Open the decision drill-down' },
        td(el('span', { class: 'nowrap' }, fmtTime(c.ts))),
        td(isNum(c.seq) ? `#${c.seq}` : '—', 'num'),
        td(actionPill(c.action)),
        td(el('span', { class: 'mono' }, strOr(c.chosen))),
        td(el('span', { class: 'nowrap' }, sourcePill(d.source), d.validationOk === false ? el('span', { class: 'neg small' }, ' rejected') : null)),
        td(policyPill(c.policy)),
        td(fmtUsd(c.navUsd), 'num'),
        td(el('span', { class: signClass(c.vsHoldUsd) }, fmtSignedUsd(c.vsHoldUsd)), 'num'),
        td(el('span', { class: signClass(c.vsUnmanagedUsd) }, fmtSignedUsd(c.vsUnmanagedUsd)), 'num'),
        td(gradeCell(c.grade)),
        td(isNum(c.receiptSeq) ? link(topicUrl, `#${c.receiptSeq}`, 'HCS receipt sequence on the decision topic') : el('span', { class: 'faint' }, '—')),
      );
      tr.addEventListener('click', (ev) => {
        if (ev.target.closest('a')) return;
        if (c.id) openDrill(c.id);
      });
      return tr;
    });
    b.append(
      table(
        [
          { label: 'Time' },
          { label: '#', num: true },
          { label: 'Decision' },
          { label: 'Candidate' },
          { label: 'Source' },
          { label: 'Policy' },
          { label: 'Paper NAV', num: true },
          { label: 'vs hold', num: true },
          { label: 'vs unmanaged', num: true },
          { label: 'Grade', title: 'Counterfactual regret and forecast percentile (green = inside p05–p95)' },
          { label: 'HCS' },
        ],
        rows,
      ),
    );
    const more = t.items.length < t.total;
    b.append(
      el(
        'div',
        { class: 'more' },
        el('span', { class: 'muted small' }, `Showing ${t.items.length} of ${t.total}${t.runId && t.runId !== 'all' ? ` cycles in run ${t.runId}` : ''}`),
        more
          ? el(
              'button',
              {
                type: 'button',
                class: 'btn small',
                onclick: () => loadTimeline(true).catch((e) => b.append(errorBox(e))),
              },
              'Load more',
            )
          : null,
      ),
    );
  }

  // -------------------------------------------------------------------------------------------
  // On-chain evidence
  // -------------------------------------------------------------------------------------------

  async function loadEvidence() {
    const [actions, receipts] = await Promise.all([api('/api/actions?limit=25'), api('/api/receipts?limit=25')]);
    renderEvidence(actions, receipts);
  }

  function viewBtn(id) {
    if (!id) return el('span', { class: 'faint' }, '—');
    return el('button', { type: 'button', class: 'btn small', onclick: () => openDrill(id) }, 'view');
  }

  function renderEvidence(actions, receipts) {
    const b = bodyOf('evidence');
    b.replaceChildren();
    const acc = objOr(app.state && app.state.accounts);
    const hot = objOr(acc.hot);
    const tre = objOr(acc.treasury);
    const topic = objOr(acc.hcsTopic);
    b.append(
      el(
        'div',
        { class: 'row gap small', style: 'margin-bottom:12px' },
        el('span', { class: 'muted' }, 'Accounts:'),
        el('span', {}, 'hot ', link(hot.hashscan, strOr(hot.id))),
        el('span', {}, '· treasury ', link(tre.hashscan, strOr(tre.id))),
        el('span', {}, '· decision receipts topic ', link(topic.hashscan, strOr(topic.id))),
      ),
    );

    const aItems = arr(actions && actions.items);
    const actionsPanel = el(
      'div',
      { class: 'subpanel' },
      el('h3', { style: 'margin-top:0' }, 'Testnet transactions'),
      el(
        'p',
        { class: 'table-note', style: 'margin:0 0 8px' },
        `${actions && isNum(actions.total) ? actions.total : 0} recorded · ${actions && isNum(actions.confirmed) ? actions.confirmed : 0} confirmed · ${fmtHbar(actions && actions.totalFeeHbar, 4)} fees. Testnet values are economically meaningless; the transactions are the evidence.`,
      ),
      aItems.length
        ? table(
            [{ label: 'Time' }, { label: 'Kind' }, { label: 'Status' }, { label: 'Gas', num: true }, { label: 'Fee', num: true }, { label: 'HashScan' }, { label: 'Decision' }],
            aItems.map((a) =>
              el(
                'tr',
                {},
                td(el('span', { class: 'nowrap' }, fmtDateTime(a.createdAtMs))),
                td(el('span', {}, el('span', { class: 'mono' }, strOr(a.kind)), a.venue ? el('span', { class: 'desc' }, a.venue) : null)),
                td(a.status === 'confirmed' ? pill('CONFIRMED', 'p-pass') : a.status === 'failed' ? pill('FAILED', 'p-reject') : pill(strOr(a.status).toUpperCase(), 'p-unknown'), null),
                td(isNum(a.gasUsed) ? a.gasUsed.toLocaleString('en-US') : '—', 'num'),
                td(fmtHbar(a.feeHbar, 4), 'num'),
                td(link(a.hashscan, 'tx ↗')),
                td(viewBtn(a.decisionId)),
              ),
            ),
          )
        : empty('No testnet transactions recorded yet', 'Each executed decision is mirrored on Hedera testnet with a HashScan link.'),
    );

    const rItems = arr(receipts && receipts.items);
    const receiptsPanel = el(
      'div',
      { class: 'subpanel' },
      el('h3', { style: 'margin-top:0' }, 'HCS decision receipts'),
      el('p', { class: 'table-note', style: 'margin:0 0 8px' }, `${receipts && isNum(receipts.total) ? receipts.total : 0} receipts. One per cycle, including HOLD and policy rejections; anyone can recompute decisionHash.`),
      rItems.length
        ? table(
            [{ label: 'Time' }, { label: 'Seq', num: true }, { label: 'Cycle', num: true }, { label: 'Chosen' }, { label: 'Policy' }, { label: 'Hash' }, { label: 'Links' }, { label: 'Decision' }],
            rItems.map((r) =>
              el(
                'tr',
                {},
                td(el('span', { class: 'nowrap' }, fmtDateTime(r.createdAtMs))),
                td(isNum(r.sequence) ? `#${r.sequence}` : el('span', { class: 'faint' }, strOr(r.status)), 'num'),
                td(isNum(r.cycle) ? String(r.cycle) : '—', 'num'),
                td(el('span', { class: 'mono' }, strOr(r.chosen))),
                td(r.policy ? policyPill({ status: r.policy === 'PASS' ? 'PASS' : r.policy.startsWith('REJECT') ? 'REJECT' : 'UNKNOWN', label: r.policy }) : '—'),
                td(el('span', { class: 'mono', title: r.decisionHash || '' }, short(r.decisionHash, 10))),
                td(
                  el(
                    'span',
                    { class: 'nowrap' },
                    link(r.links && r.links.message, 'message ↗', 'HashScan: the submit-message transaction'),
                    ' ',
                    link(r.links && r.links.mirror, 'mirror ↗', 'Mirror node REST record of this message'),
                  ),
                ),
                td(viewBtn(r.decisionId)),
              ),
            ),
          )
        : empty('No HCS receipts yet', 'Every cycle publishes a compact receipt (≤1 KB) to the decision topic.'),
    );
    b.append(el('div', { class: 'grid2' }, actionsPanel, receiptsPanel));
  }

  // -------------------------------------------------------------------------------------------
  // Replay & calibration
  // -------------------------------------------------------------------------------------------

  const MODE_NAMES = { live: 'Live', 'replay-test': 'Replay · test window', 'replay-tune': 'Replay · tuning', 'replay-baseline': 'Replay · baseline' };
  const modeName = (m) => MODE_NAMES[m] || (m ? humanize(m) : 'Run');

  async function loadRuns() {
    const sel = $('#run-select');
    const data = await api('/api/runs');
    app.runs = arr(data.runs);
    sel.replaceChildren(
      ...app.runs.map((r) => el('option', { value: r.id }, `${modeName(r.mode)} · ${strOr(r.label, r.id)} · ${r.cycles ?? 0} cycles${r.status ? ` · ${r.status}` : ''}`)),
    );
    if (!app.runs.length) {
      sel.disabled = true;
      bodyOf('replay').replaceChildren(
        empty('No runs yet', ['Run ', code('npm run replay'), ' for the 90-day walk-forward replay (tune on days 1–60, test once on days 61–90, plus an engine-only run on the same window).']),
      );
      return;
    }
    sel.disabled = false;
    const pick =
      app.runs.find((r) => r.id === app.replayRunId) ||
      app.runs.find((r) => r.mode === 'replay-test') ||
      app.runs.find((r) => typeof r.mode === 'string' && r.mode.startsWith('replay')) ||
      app.runs[0];
    sel.value = pick.id;
    await loadReplay(pick.id);
  }

  async function loadReplay(id) {
    if (!id) return;
    app.replayRunId = id;
    const b = bodyOf('replay');
    b.replaceChildren(el('p', { class: 'muted' }, 'Loading run…'));
    try {
      const enc = encodeURIComponent(id);
      const [runRes, marks, grades] = await Promise.all([api(`/api/runs/${enc}`), api(`/api/marks?run=${enc}`), api(`/api/grades?run=${enc}&limit=50`)]);
      if (app.replayRunId !== id) return; // a newer selection won
      renderReplay(objOr(runRes.run), marks, grades);
    } catch (e) {
      b.replaceChildren(errorBox(e));
    }
  }

  function stat(label, value, sub, title) {
    return el('div', { class: 'stat', title: title || null }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), sub ? append(el('div', { class: 'sub' }), [sub]) : null);
  }

  function matrixTable(rowsObj) {
    const names = Object.keys(rowsObj);
    const cols = [];
    for (const n of names) for (const k of Object.keys(objOr(rowsObj[n]))) if (!cols.includes(k)) cols.push(k);
    return table(
      [{ label: '' }, ...cols.map((c) => ({ label: humanize(c), num: true }))],
      names.map((n) => {
        const row = objOr(rowsObj[n]);
        return el(
          'tr',
          { class: /agent|adaptive|llm|policy/i.test(n) ? 'r-chosen' : null },
          td(el('strong', {}, humanize(n))),
          ...cols.map((c) => td(row[c] !== null && typeof row[c] === 'object' ? JSON.stringify(row[c]) : fmtMetric(c, row[c]), 'num')),
        );
      }),
    );
  }

  /** Generic report renderer: scalars → key/value, objects of objects → strategy matrix, rest → JSON. */
  function renderReport(report) {
    const host = el('div');
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      host.append(empty('No report yet', 'Aggregate metrics (net vs hold, fees, IL, costs, turnover, time in range, max drawdown, rebalances) are written when a run finishes.'));
      return host;
    }
    const isScalar = (v) => v === null || typeof v !== 'object';
    const isFlatObj = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isScalar);
    const entries = Object.entries(report);
    const scalars = entries.filter(([, v]) => isScalar(v));
    const flat = entries.filter(([, v]) => isFlatObj(v));
    const nestedMatrices = entries.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v) && !isFlatObj(v) && Object.values(v).every(isFlatObj));
    const rest = entries.filter(([k]) => !scalars.some(([s]) => s === k) && !flat.some(([s]) => s === k) && !nestedMatrices.some(([s]) => s === k));
    if (scalars.length) host.append(dl(scalars.map(([k, v]) => [humanize(k), fmtMetric(k, v)])));
    if (flat.length) {
      host.append(el('h3', {}, flat.length > 1 ? 'Agent vs baselines' : humanize(flat[0][0])));
      host.append(flat.length > 1 ? matrixTable(Object.fromEntries(flat)) : dl(Object.entries(flat[0][1]).map(([k, v]) => [humanize(k), fmtMetric(k, v)])));
    }
    for (const [k, v] of nestedMatrices) host.append(el('h3', {}, humanize(k)), matrixTable(v));
    for (const [k, v] of rest) host.append(el('details', {}, el('summary', {}, humanize(k)), el('pre', { class: 'json' }, JSON.stringify(v, null, 2))));
    return host;
  }

  function renderReplay(run, marks, grades) {
    const b = bodyOf('replay');
    b.replaceChildren();
    const isReplay = typeof run.mode === 'string' && run.mode.startsWith('replay');
    const win = isNum(run.windowStartMs) ? `${fmtDateTime(run.windowStartMs)} → ${isNum(run.windowEndMs) ? fmtDateTime(run.windowEndMs) : 'now'}` : '—';
    b.append(
      el(
        'div',
        { class: 'row gap' },
        labelChips(run.labels),
        el('strong', {}, `${modeName(run.mode)} · ${strOr(run.label, run.id)}`),
        run.status ? pill(String(run.status).toUpperCase(), run.status === 'done' ? 'p-pass' : run.status === 'failed' ? 'p-reject' : 'p-unknown') : null,
        el('span', { class: 'muted small' }, `window ${win}`),
      ),
      el(
        'p',
        { class: 'table-note' },
        isReplay
          ? 'Simulated by running the same agent loop on historical mainnet data, deciding only on information available at each step (no lookahead), with the same fee and cost rules. A simulation, not profit; losing periods are shown.'
          : 'Live paper book (MAINNET SHADOW): valued on real mainnet prices; not profit.',
      ),
    );
    const ms = objOr(run.marksSummary);
    b.append(
      el(
        'div',
        { class: 'stat-row' },
        stat(isReplay ? 'Final NAV (replay)' : 'Latest NAV (paper)', fmtUsd(run.lastNavUsd), `start ${fmtUsd(run.bookStartUsd)}`),
        stat('vs unmanaged', el('span', { class: signClass(run.lastVsUnmanagedUsd) }, fmtSignedUsd(run.lastVsUnmanagedUsd)), `unmanaged ${fmtUsd(run.lastUnmanagedNavUsd)}`),
        stat('vs hold', el('span', { class: signClass(run.lastVsHoldUsd) }, fmtSignedUsd(run.lastVsHoldUsd)), `hold ${fmtUsd(run.lastHoldNavUsd)}`),
        stat('Decisions', `${run.executed ?? 0} / ${run.cycles ?? 0}`, 'executed / cycles'),
        stat('Time in range', fmtPct(ms.inRangeShare, 0), `${(ms.n ?? 0).toLocaleString('en-US')} marks`),
        stat('Graded', String(run.graded ?? 0), 'decisions with a realized outcome'),
      ),
    );
    const chartHost = el('div');
    b.append(el('div', { class: 'grid2' }, el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Equity curves'), chartHost), el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Report'), renderReport(run.report))));
    equityChart(chartHost, marks, {
      agentName: isReplay ? 'Agent (replay)' : 'Agent book (paper)',
      emptyTitle: 'No marks for this run',
      emptyHint: isReplay ? 'The replay writes a book mark per step; none were stored for this run.' : 'The book is marked to market every cycle.',
    });
    const cal = el('div');
    b.append(el('h3', {}, 'Forecast quality & calibration'), cal);
    renderCalibration(cal, grades);
  }

  function renderCalibration(host, g) {
    const c = objOr(g && g.calibration);
    if (!c.n) {
      host.append(empty('No graded decisions yet', 'Each decision is graded after its 24 h horizon on the realized mainnet path: counterfactual regret, forecast percentile and range-exit calibration.'));
      return;
    }
    const reg = objOr(c.regret);
    const band = objOr(c.band);
    const ex = objOr(c.exit);
    const vh = objOr(c.vsHold);
    const vu = objOr(c.vsUnmanaged);
    host.append(
      el(
        'div',
        { class: 'stat-row' },
        stat('Graded decisions', String(c.n)),
        stat('Mean regret', fmtUsd(reg.meanUsd), `median ${fmtUsd(reg.medianUsd)} · max ${fmtUsd(reg.maxUsd)}`, 'Best candidate in hindsight minus the chosen one, re-valued on the same realized path (≥ 0).'),
        stat('Inside forecast band', fmtPct(band.withinShare, 0), `p05–p95 · ${fmtPct(band.expectedShare, 0)} if calibrated · n=${band.n ?? 0}`, `Below p05: ${fmtPct(band.belowShare, 0)}, above p95: ${fmtPct(band.aboveShare, 0)}`),
        stat('Range exit', `${fmtPct(ex.meanForecast, 0)} → ${fmtPct(ex.observedRate, 0)}`, `forecast vs observed · Brier ${fmtNum(ex.brier, 3)} · n=${ex.n ?? 0}`),
        stat('Chosen vs hold', el('span', { class: signClass(vh.meanUsd) }, fmtSignedUsd(vh.meanUsd)), `mean per decision · not worse ${fmtPct(vh.notWorseShare, 0)}`),
        stat('Chosen vs unmanaged', el('span', { class: signClass(vu.meanUsd) }, fmtSignedUsd(vu.meanUsd)), `mean per decision · n=${vu.n ?? 0}`),
        stat('Picked hindsight best', fmtPct(c.hindsightBestShare, 0), 'share of decisions'),
      ),
    );
    const rel = el('div');
    const hist = el('div');
    host.append(
      el(
        'div',
        { class: 'grid2' },
        el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Range-exit reliability'), rel),
        el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Forecast percentile of realized outcomes'), hist),
      ),
    );
    reliabilityChart(rel, ex.bins);
    histogramChart(hist, c.percentileHistogram);

    const items = arr(g.items);
    if (items.length) {
      host.append(
        el('h3', {}, `Recent grades (${items.length} of ${g.total ?? items.length})`),
        table(
          [
            { label: 'Decision' },
            { label: 'Chosen' },
            { label: 'Realized', num: true },
            { label: 'Hold', num: true },
            { label: 'Best in hindsight' },
            { label: 'Regret', num: true },
            { label: 'Forecast pct', num: true },
            { label: 'Exit (forecast → realized)' },
          ],
          items.map((r) => {
            const cy = objOr(r.cycle);
            const tr = el(
              'tr',
              { class: 'clickable', title: 'Open the decision drill-down' },
              td(el('span', { class: 'nowrap' }, actionPill(cy.action), ` #${cy.seq ?? '?'} · ${fmtTime(cy.ts)}`)),
              td(el('span', { class: 'mono' }, strOr(r.chosen))),
              td(fmtSignedUsd(r.chosenRealizedUsd), 'num'),
              td(fmtSignedUsd(r.holdRealizedUsd), 'num'),
              td(el('span', {}, el('span', { class: 'mono' }, strOr(r.bestHindsightId)), ` ${fmtSignedUsd(r.bestHindsightUsd)}`)),
              td(fmtUsd(r.regretUsd), 'num'),
              td(isNum(r.forecastPercentile) ? el('span', { class: r.withinBand ? 'pos' : 'neg' }, ordinal(Math.round(r.forecastPercentile * 100))) : '—', 'num'),
              td(`${fmtPct(r.forecastPExit, 0)} → ${r.exitedRange === true ? 'exited' : r.exitedRange === false ? 'stayed' : '—'}`),
            );
            tr.addEventListener('click', () => r.cycleId && openDrill(r.cycleId));
            return tr;
          }),
        ),
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Decision drill-down modal
  // -------------------------------------------------------------------------------------------

  const cycleFromHash = () => (location.hash.startsWith('#cycle=') ? decodeURIComponent(location.hash.slice(7)) : null);

  async function openDrill(id) {
    if (!id) return;
    const modal = $('#modal');
    const mb = $('#modal-body');
    $('#modal-title').textContent = 'Decision';
    mb.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    const hash = `#cycle=${encodeURIComponent(id)}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);
    try {
      const d = await api(`/api/cycles/${encodeURIComponent(id)}`);
      renderDrill(d);
    } catch (e) {
      mb.replaceChildren(errorBox(e));
    }
  }

  function closeDrill() {
    $('#modal').hidden = true;
    document.body.style.overflow = '';
    if (location.hash.startsWith('#cycle=')) history.replaceState(null, '', location.pathname + location.search);
  }

  function counterfactualTable(rows) {
    return table(
      [
        { label: 'Candidate' },
        { label: 'Score', num: true },
        { label: 'Forecast mean', num: true },
        { label: 'p05 · p50 · p95', num: true },
        { label: 'Realized', num: true, title: 'Re-valued on the same realized mainnet path, same fee and cost rules' },
        { label: 'Error', num: true, title: 'realized − forecast mean' },
        { label: 'In band', title: 'realized within forecast p05–p95' },
      ],
      [...rows]
        .sort((a, b) => (isNum(b.realizedUsd) ? b.realizedUsd : -1e18) - (isNum(a.realizedUsd) ? a.realizedUsd : -1e18))
        .map((r) =>
          el(
            'tr',
            { class: [r.isChosen ? 'r-chosen' : '', r.isHindsightBest ? 'r-best' : r.isHold ? 'r-hold' : '', r.feasible === false ? 'r-infeasible' : ''].filter(Boolean).join(' ') || null },
            td(
              el(
                'span',
                {},
                el('span', { class: 'mono' }, r.id),
                r.isChosen ? el('span', { class: 'tag t-chosen' }, 'CHOSEN') : null,
                r.isHold ? el('span', { class: 'tag t-hold' }, 'HOLD') : null,
                r.isBest ? el('span', { class: 'tag t-best' }, '★ ENGINE BEST') : null,
                r.isHindsightBest ? el('span', { class: 'tag t-hind' }, 'BEST IN HINDSIGHT') : null,
              ),
            ),
            td(fmtNum(r.score, 2), 'num'),
            td(fmtSignedUsd(r.forecastMeanUsd), 'num'),
            td(`${fmtNum(r.p05, 2)} · ${fmtNum(r.p50, 2)} · ${fmtNum(r.p95, 2)}`, 'num'),
            td(el('strong', { class: signClass(r.realizedUsd) }, fmtSignedUsd(r.realizedUsd)), 'num'),
            td(fmtSignedUsd(r.errorUsd), 'num'),
            td(r.inBand === null || r.inBand === undefined ? '—' : mark(r.inBand)),
          ),
        ),
    );
  }

  function renderDrill(d) {
    const mb = $('#modal-body');
    mb.replaceChildren();
    const c = objOr(d.cycle);
    const dec = d.decision;
    const eng = objOr(d.engine);
    const grade = d.grade;
    const f = d.forecast;
    const run = objOr(d.run);
    $('#modal-title').replaceChildren(`Decision #${c.seq ?? '?'} · ${fmtTime(c.ts)} `, ...labelChips(run.labels));

    // Decision + engine
    const decPanel = el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Decision'));
    if (dec) {
      const val = objOr(dec.validation);
      const cited = Object.entries(objOr(dec.citedFigures));
      decPanel.append(
        el('div', { class: 'row gap' }, actionPill(dec.action || c.action), el('strong', { class: 'mono' }, strOr(dec.candidateId || c.chosen)), sourcePill(dec.source)),
        el('blockquote', { class: 'just' }, strOr(dec.justification, 'No justification recorded.')),
        dl([
          ['Model', [dec.provider, dec.model].filter(Boolean).join(' / ') || '—'],
          ['Applied candidate', strOr(c.chosen)],
          ['Agrees with engine', dec.agreedWithEngine === true ? 'yes' : dec.agreedWithEngine === false ? `no (engine: ${strOr(dec.engineChoiceId)})` : '—'],
          ['Cost · latency', `${fmtUsd(dec.costUsd, 4)} · ${isNum(dec.latencyMs) ? `${Math.round(dec.latencyMs)} ms` : '—'}`],
          ['Validation', val.ok === true ? el('span', { class: 'pos' }, 'passed') : val.ok === false ? el('span', { class: 'neg' }, 'rejected → HOLD') : '—'],
        ]),
      );
      if (arr(val.reasons).length) decPanel.append(el('ul', { class: 'reasons' }, arr(val.reasons).map((r) => el('li', {}, r))));
      if (arr(dec.anomalyFlags).length) decPanel.append(el('div', {}, arr(dec.anomalyFlags).map((x) => el('span', { class: 'flag' }, x))));
      if (arr(dec.riskNotes).length) decPanel.append(el('ul', { class: 'notes' }, arr(dec.riskNotes).map((r) => el('li', {}, r))));
      if (cited.length) decPanel.append(el('details', {}, el('summary', {}, `Figures cited by the model (${cited.length})`), dl(cited.map(([k, v]) => [k, fmtNum(v, 4)]))));
    } else {
      decPanel.append(empty('No decision record', 'The decision step did not run this cycle (no trigger) or its record is missing.'));
    }
    const sigmaSrc = Object.entries(objOr(eng.sigmaSources));
    const engPanel = el(
      'div',
      { class: 'subpanel' },
      el('h3', { style: 'margin-top:0' }, 'Engine & policy at decision time'),
      dl([
        ['Recommendation', eng.recommendation ? `${eng.recommendation}${eng.recommendation === 'SWITCH' && eng.bestId ? ` → ${eng.bestId}` : ''}` : '—'],
        ['Best · hold', `${strOr(eng.bestId)} · ${strOr(eng.holdId)}`],
        ['Switch buffer · MC noise', `${fmtUsd(eng.bufferUsd)} · ${fmtUsd(eng.noiseUsd)}`],
        ['σ 24h', `${fmtPct(eng.sigma24h)}${sigmaSrc.length ? ` (${sigmaSrc.map(([k, v]) => `${k} ${fmtPct(v)}`).join(', ')})` : ''}`],
        ['Confidence', strOr(eng.confidence)],
        ['Engine · seed', `${strOr(eng.engineVersion)} · ${short(eng.seed, 12)}`],
        ['HBAR price · oracle', `${fmtPrice(c.s)} · ${fmtPrice(c.oracleS)}`],
        ['Paper NAV after decision', `${fmtUsd(c.navUsd)} (vs hold ${fmtSignedUsd(c.vsHoldUsd)}, vs unmanaged ${fmtSignedUsd(c.vsUnmanagedUsd)})`],
        ['Policy gate', policyPill(d.policy)],
      ]),
    );
    if (d.policy && arr(d.policy.checks).length) {
      engPanel.append(el('ul', { class: 'plain checks small' }, arr(d.policy.checks).map((ch) => el('li', {}, mark(ch.pass), el('span', {}, strOr(ch.name), ch.detail ? el('span', { class: 'muted' }, ` — ${ch.detail}`) : null)))));
    }
    mb.append(el('div', { class: 'grid2' }, decPanel, engPanel));

    // Forecast vs realized
    const fv = el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Forecast vs realized'));
    if (grade && f) {
      const pct = isNum(f.percentile) ? Math.round(f.percentile * 100) : null;
      fv.append(
        el(
          'p',
          { class: 'big' },
          pct !== null ? `${ordinal(pct)} percentile, ${f.withinBand ? 'inside' : 'outside'} the p05–p95 forecast band. ` : 'Forecast percentile not recorded. ',
          `Regret ${fmtUsd(grade.regretUsd)} vs the best candidate in hindsight (${strOr(grade.bestHindsightId)}).`,
        ),
        bandViz(f),
        dl([
          ['Chosen candidate', strOr(f.candidateId)],
          ['Forecast mean · p05 / p50 / p95', `${fmtSignedUsd(f.meanUsd)} · ${fmtSignedUsd(f.p05)} / ${fmtSignedUsd(f.p50)} / ${fmtSignedUsd(f.p95)}`],
          ['Realized (relative to keeping the tokens)', el('strong', { class: signClass(f.realizedUsd) }, fmtSignedUsd(f.realizedUsd))],
          ['Chosen vs hold', fmtSignedUsd(isNum(grade.chosenRealizedUsd) && isNum(grade.holdRealizedUsd) ? grade.chosenRealizedUsd - grade.holdRealizedUsd : null)],
          ['Chosen vs unmanaged', fmtSignedUsd(isNum(grade.chosenRealizedUsd) && isNum(grade.unmanagedRealizedUsd) ? grade.chosenRealizedUsd - grade.unmanagedRealizedUsd : null)],
          ['Best in hindsight', `${strOr(grade.bestHindsightId)} ${fmtSignedUsd(grade.bestHindsightUsd)}`],
          ['Range exit', `forecast ${fmtPct(f.pExit, 0)} → ${f.exitedRange === true ? 'exited' : f.exitedRange === false ? 'stayed in range' : 'n/a'}`],
          ['Graded at · horizon end', `${fmtDateTime(grade.gradedAtMs)} · ${fmtDateTime(grade.horizonEndMs)}`],
        ]),
        el('p', { class: 'table-note' }, 'A good decision can still have a bad outcome: judge the process and the calibration across many decisions, not one result.'),
      );
    } else {
      fv.append(empty('Not graded yet', 'Grades are computed after the 24 h horizon by re-valuing every candidate on the realized mainnet path.'));
    }
    mb.append(fv);

    // Counterfactuals / candidates
    if (arr(d.counterfactual).length) {
      mb.append(el('div', {}, el('h3', {}, 'Counterfactuals: every candidate on the same realized path'), counterfactualTable(arr(d.counterfactual))));
    } else if (arr(d.candidates).length) {
      mb.append(el('div', {}, el('h3', {}, 'Candidates at decision time (forecast only; not graded yet)'), candidateTable(arr(d.candidates))));
    }

    // Evidence
    const ev = el('div', { class: 'subpanel' }, el('h3', { style: 'margin-top:0' }, 'Evidence'));
    const receipts = arr(d.receipts);
    const actions = arr(d.actions);
    const rl = railList(d.rail);
    ev.append(
      dl([
        ['HCS receipt', receipts.length ? receipts.map((r) => el('span', { class: 'nowrap' }, `#${r.sequence ?? '?'} `, link(r.links && r.links.message, 'message ↗'), ' ', link(r.links && r.links.mirror, 'mirror ↗'), ' ', link(r.links && r.links.topic, 'topic ↗'), ' ')) : isNum(c.receiptSeq) ? `#${c.receiptSeq}` : 'none recorded'],
        ['Decision hash', receipts.length && receipts[0].decisionHash ? el('span', { class: 'mono' }, receipts[0].decisionHash) : '—'],
        ['Snapshot hash', el('span', { class: 'mono' }, strOr(c.snapshotHash))],
        ['Prompt · output hash', el('span', { class: 'mono' }, `${short(dec && dec.promptHash, 16)} · ${short(dec && dec.outputHash, 16)}`)],
        ['Testnet actions', actions.length ? el('ul', { class: 'plain small' }, actions.map((a) => el('li', {}, link(a.hashscan, `${strOr(a.kind)} ↗`), ` · ${strOr(a.status)} · gas ${isNum(a.gasUsed) ? a.gasUsed.toLocaleString('en-US') : '—'} · ${fmtHbar(a.feeHbar, 4)}`))) : rl || 'none (HOLD cycles execute nothing)'],
      ]),
    );
    if (actions.length && rl) ev.append(el('h3', {}, 'Testnet mirror (LIVE TESTNET)'), rl);
    mb.append(ev);

    // Raw records (the API serves the full snapshot, prompt and model output for verification)
    const raw = el('div', {});
    if (d.snapshot) raw.append(el('details', {}, el('summary', {}, 'Snapshot JSON (decision inputs)'), el('pre', { class: 'json' }, JSON.stringify(d.snapshot, null, 2))));
    if (dec && dec.prompt && (dec.prompt.system || dec.prompt.user)) {
      raw.append(el('details', {}, el('summary', {}, 'Prompt sent to the model'), el('pre', { class: 'json' }, `${strOr(dec.prompt.system, '')}\n\n----- user -----\n${strOr(dec.prompt.user, '')}`)));
    }
    if (dec && dec.rawText) raw.append(el('details', {}, el('summary', {}, 'Raw model output'), el('pre', { class: 'json' }, dec.rawText)));
    if (grade && grade.json) raw.append(el('details', {}, el('summary', {}, 'Grade record'), el('pre', { class: 'json' }, JSON.stringify(grade.json, null, 2))));
    if (raw.childNodes.length) mb.append(raw);
  }

  // -------------------------------------------------------------------------------------------
  // Refresh loop + wiring
  // -------------------------------------------------------------------------------------------

  async function refreshAll() {
    if (app.loading) return;
    app.loading = true;
    try {
      const s = await api('/api/state');
      app.state = s;
      const pb = $('#paused-badge');
      if (pb) pb.hidden = !s.paused;
      safe($('#kpis'), () => renderKpis(s));
      safe(bodyOf('position-card'), () => renderPosition(s));
      safe(bodyOf('decision-card'), () => renderDecision(s));
      safe(bodyOf('guard-card'), () => renderGuard(s));
      safe(bodyOf('candidates'), () => renderCandidates(s));
      safe(bodyOf('earning'), () => renderEarning(s));
      safe(bodyOf('agent'), () => renderAgent(s));
      await Promise.all([
        loadLiveChart(s).catch((e) => bodyOf('live-chart').replaceChildren(errorBox(e))),
        loadTimeline(false).catch((e) => bodyOf('timeline').replaceChildren(errorBox(e))),
        loadEvidence().catch((e) => bodyOf('evidence').replaceChildren(errorBox(e))),
      ]);
      renderStatus(s, null);
    } catch (e) {
      console.error(e);
      renderStatus(app.state, e);
      if (!app.state) {
        for (const id of ['position-card', 'decision-card', 'guard-card', 'candidates', 'live-chart', 'timeline', 'evidence']) {
          const b = bodyOf(id);
          if (b) b.replaceChildren(errorBox(e));
        }
      }
    } finally {
      app.loading = false;
    }
  }

  function wire() {
    const refresh = $('#refresh-btn');
    if (refresh) refresh.addEventListener('click', () => refreshAll());
    const exec = $('#executed-only');
    if (exec) {
      exec.addEventListener('change', (e) => {
        app.timeline.executedOnly = e.target.checked;
        app.timeline.items = [];
        loadTimeline(false).catch((err) => bodyOf('timeline').replaceChildren(errorBox(err)));
      });
    }
    const sel = $('#run-select');
    if (sel) sel.addEventListener('change', (e) => loadReplay(e.target.value));
    const modal = $('#modal');
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) closeDrill();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal && !modal.hidden) closeDrill();
    });
    window.addEventListener('hashchange', () => {
      const id = cycleFromHash();
      if (id) openDrill(id);
    });
    let timer;
    window.addEventListener('resize', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        document.querySelectorAll('.chart-host').forEach((h) => {
          if (h.isConnected && typeof h._render === 'function') h._render();
        });
      }, 200);
    });
  }

  async function init() {
    wire();
    await refreshAll();
    loadRuns().catch((e) => bodyOf('replay').replaceChildren(errorBox(e)));
    const id = cycleFromHash();
    if (id) openDrill(id);
    setInterval(() => {
      if (!document.hidden) refreshAll();
    }, REFRESH_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
