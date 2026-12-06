// Landing sections that need no run files: hero, proof strip, the idea, how it works, verify, side by side, CTA.
import { ext, h, s } from '../dom.js';
import { DASH, money, pct, usd, usd0 } from '../fmt.js';
import { DEFAULT_TOPIC, REPO_URL, compareHref, topicUrl } from '../links.js';
import { modelColor, shortModel } from '../theme.js';
import { lineIcon } from '../ui.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** Section heading: eyebrow, headline, lead. */
export function lpHead(eyebrow, title, lead = null, { left = false, id = null } = {}) {
  return h(
    'header',
    { class: `lp-head reveal${left ? ' left' : ''}` },
    eyebrow ? h('span', { class: 'lp-eyebrow' }, eyebrow) : null,
    h('h2', { class: 'lp-title', id }, title),
    lead ? h('p', { class: 'lp-lead' }, lead) : null,
  );
}

// Midnight bloom: a static base gradient plus soft colour blobs that drift, turn and squash independently (CSS only),
// so the field flows like liquid. Transform-only animation, composited; stops under prefers-reduced-motion.
const bloomLayers = () => [
  h('div', { class: 'bloom-flow', 'aria-hidden': 'true' }, h('div', { class: 'bloom-field' }), ['b1', 'b2', 'b3', 'b4', 'b5'].map((b) => h('div', { class: `bloom-blob ${b}` }))),
  h('div', { class: 'bloom-grain', 'aria-hidden': 'true' }),
];

// ───────────────────────────── 1. hero ─────────────────────────────

export function hero(f, onSeeResults) {
  const topic = f.live?.hcsTopic ?? DEFAULT_TOPIC;
  let liveLine = null;
  if (f.verified) {
    liveLine = [h('span', { class: 'live-dot', 'aria-hidden': 'true' }), h('span', null, 'Live on Hedera testnet'), h('span', { 'aria-hidden': 'true' }, '·'), ext(topicUrl(topic, f.live?.explorerBase), `receipt #${f.verified.seq} verified ${f.verifiedChecks?.text ?? ''}`.trim())];
  } else if (f.latest) {
    liveLine = [h('span', { class: 'live-dot', 'aria-hidden': 'true' }), h('span', null, 'Live on Hedera testnet'), h('span', { 'aria-hidden': 'true' }, '·'), ext(topicUrl(topic, f.live?.explorerBase), `${f.receipts.length} receipts on HCS`)];
  }
  return h(
    'section',
    { class: 'lp-hero bloom', 'aria-labelledby': 'hero-title' },
    bloomLayers(),
    h('p', { class: 'hero-eyebrow' }, 'Built on Hedera'),
    h('h1', { class: 'hero-title', id: 'hero-title' }, 'LiquidityOS'),
    h('p', { class: 'hero-sub' }, h('span', null, 'An AI that manages liquidity.'), h('span', null, 'And proves every move.')),
    h(
      'div',
      { class: 'hero-ctas' },
      h(
        'a',
        {
          class: 'btn white large',
          href: '#/overview',
          onclick: (e) => {
            e.preventDefault();
            onSeeResults();
          },
        },
        'See the results',
      ),
      h('a', { class: 'more', href: '#/runs' }, 'Explore decisions'),
    ),
    liveLine ? h('p', { class: 'hero-live' }, liveLine) : null,
  );
}

// ───────────────────────────── 2. proof strip ─────────────────────────────

export function proofStrip(f) {
  const items = [];
  const b = f.best;
  const e = f.engine;
  if (b && isNum(b.mean)) items.push([usd0(b.mean), [h('b', null, shortModel(b.label)), ` over ${f.weeks ?? 'the'} held-out weeks, above simply holding.`]]);
  if (b && e && isNum(b.mean) && isNum(e.mean) && e.mean > 0) {
    const up = Math.round(((b.mean - e.mean) / e.mean) * 100);
    items.push([`+${up}%`, ['Better than the engine alone, which made ', h('b', null, usd0(e.mean)), ' on the same weeks.']]);
  }
  if (isNum(f.worstAi)) items.push([pct(Math.max(0, f.worstAi), 1), ['Worst week for any AI, against a ', h('b', null, pct(f.budget, 0)), ' weekly limit.']]);
  if (f.verifiedChecks) items.push([f.verifiedChecks.text, ['Checks pass when anyone re-verifies receipt ', h('b', null, `#${f.verified.seq}`), '.']]);
  else if (f.receipts.length) items.push([String(f.receipts.length), ['Decision receipts on Hedera Consensus Service.']]);
  if (!items.length) return null;
  return h(
    'section',
    { class: 'lp-section proof-section', 'aria-label': 'Key results' },
    h('div', { class: 'lp-wrap' }, h('div', { class: 'proof reveal' }, items.map(([num, cap]) => h('div', { class: 'proof-item' }, h('div', { class: 'proof-num' }, num), h('p', { class: 'proof-cap' }, cap))))),
  );
}

// ───────────────────────────── 3. the idea ─────────────────────────────

function rangeFigure() {
  const path = 'M0,132 C40,106 82,152 130,141 S212,96 262,113 S344,161 402,138 S482,92 542,118 S612,152 664,122 S724,58 766,42 S866,22 1000,32';
  const gid = 'rg-in';
  return s(
    'svg',
    { class: 'range-fig', viewBox: '0 0 1000 200', role: 'img', 'aria-label': 'A price line moves inside a shaded range, then leaves it: inside the range the position earns, outside it earns nothing.' },
    s(
      'defs',
      null,
      s('linearGradient', { id: gid, x1: '0', y1: '0', x2: '1', y2: '0' }, s('stop', { offset: '0', 'stop-color': '#B387E8' }), s('stop', { offset: '1', 'stop-color': '#F6C6E2' })),
      s('clipPath', { id: 'rg-clip' }, s('rect', { x: 0, y: 70, width: 1000, height: 100 })),
    ),
    s('rect', { x: 0, y: 70, width: 1000, height: 100, fill: 'rgba(179,135,232,0.10)' }),
    s('path', { d: 'M0 70H1000M0 170H1000', stroke: 'rgba(179,135,232,0.4)', 'stroke-width': 1.5, 'stroke-dasharray': '4 7' }),
    s('text', { x: 18, y: 96, fill: 'rgba(214,194,242,0.85)', 'font-size': 17, 'font-weight': 600, class: 'rf-label' }, 'Your range'),
    s('path', { d: path, fill: 'none', stroke: '#8E8E93', 'stroke-width': 2.5, 'stroke-dasharray': '7 8', 'stroke-linecap': 'round' }),
    s('path', { d: path, fill: 'none', stroke: `url(#${gid})`, 'stroke-width': 4, 'stroke-linecap': 'round', 'clip-path': 'url(#rg-clip)' }),
    s('circle', { cx: 703, cy: 70, r: 6.5, fill: '#fff' }),
  );
}

export function idea() {
  return h(
    'section',
    { class: 'lp-section', 'aria-labelledby': 'idea-title' },
    h(
      'div',
      { class: 'lp-wrap' },
      h('span', { class: 'lp-eyebrow reveal' }, 'The idea'),
      h('h2', { class: 'idea-statement reveal', id: 'idea-title' }, 'You hold $2,000 of HBAR, USDC and SAUCE. ', h('span', null, 'You can leave it alone, or put it to work.')),
      h(
        'div',
        { class: 'idea-split' },
        h('article', { class: 'idea-col reveal' }, h('span', { class: 'idea-k' }, 'Option one'), h('h3', null, 'Hold.'), h('p', null, 'Safe and simple. ', h('b', null, 'It earns nothing extra.'))),
        h(
          'article',
          { class: 'idea-col reveal' },
          h('span', { class: 'idea-k' }, 'Option two'),
          h('h3', null, 'Provide liquidity.'),
          h('p', null, 'Lend your tokens to a pool and earn fees and rewards. But if the price leaves your range, ', h('b', null, 'you stop earning, and can lose more than you made.')),
        ),
        h(
          'figure',
          { class: 'idea-col wide reveal', style: 'margin:0' },
          rangeFigure(),
          h(
            'figcaption',
            { class: 'range-legend' },
            h('span', null, h('i', { class: 'band' }), 'Your range'),
            h('span', null, h('i'), 'In range: earning fees and rewards'),
            h('span', null, h('i', { class: 'out' }), 'Out of range: earning nothing'),
          ),
        ),
      ),
      h('p', { class: 'idea-close reveal' }, 'LiquidityOS makes that call ', h('span', { class: 'grad-text' }, 'every hour.')),
    ),
  );
}

// ───────────────────────────── 4. how it works ─────────────────────────────

export function howItWorks(f) {
  const rc = f.verified;
  const tiles = [
    ['decides', 'Decides', 'The AI looks before it leaps. It simulates pools, forecasts volatility and tests its own plan, then proposes: hold, enter, re-centre or exit.', '11', 'tools to investigate before it decides'],
    ['checks', 'Checks', `A deterministic engine re-runs every proposal. If the worst simulated week could lose more than ${pct(f.budget, 0)}, or the move breaks the owner’s mandate, it is rejected.`, pct(f.budget, 0), 'weekly risk budget, on every move'],
    ['executes', 'Executes', 'Approved moves become real Hedera testnet transactions from a 2-of-2 treasury. Big moves wait for the owner’s co-signature.', '2-of-2', 'treasury, owner co-signs big moves'],
    ['proves', 'Proves', 'Every decision, even a hold, gets a receipt on Hedera Consensus Service. Anyone can re-check it with one command.', rc ? `#${rc.seq}` : 'HCS', rc ? `latest verified receipt, ${f.verifiedChecks?.text ?? ''} checks` : 'a receipt for every decision'],
  ];
  return h(
    'section',
    { class: 'lp-section', 'aria-labelledby': 'how-title' },
    h(
      'div',
      { class: 'lp-wrap' },
      lpHead('How it works', 'Four steps. Every hour.', 'The AI makes the call. Everything around it is built so that nobody has to take its word for it.', { id: 'how-title' }),
      h(
        'div',
        { class: 'how-grid' },
        tiles.map(([icon, title, text, big, small], i) =>
          h('article', { class: 'how-tile reveal', style: `transition-delay:${i * 60}ms` }, lineIcon(icon), h('div', { class: 'how-step' }, `Step ${i + 1}`), h('h3', { class: 'how-title' }, title), h('p', { class: 'how-text' }, text), h('div', { class: 'how-stat' }, h('b', null, big), h('span', null, small))),
        ),
      ),
    ),
  );
}

// ───────────────────────────── 8. verify ─────────────────────────────

export function verify(f) {
  const rc = f.verified;
  const seq = rc?.seq ?? 44;
  const n = f.verifiedChecks?.pass ?? 30;
  const topic = f.live?.hcsTopic ?? DEFAULT_TOPIC;
  const checks = [
    ['receipt', 'hash and author match the HCS message'],
    ['snapshot', 'market snapshot rebuilt, hash matches'],
    ['request bytes', 'every request to the model, byte for byte'],
    ['tool outputs', 'every tool result recomputed'],
    ['validation re-run', 'every engine check re-run'],
    ['loop replay', 'the whole session replayed'],
    ['session decision', 'same choice, same target'],
    ['policy', 'risk and mandate gate recomputed'],
    ['transactions', 'found on the mirror node'],
  ];
  const line = (...parts) => h('span', null, ...parts, '\n');
  const body = h(
    'pre',
    { class: 'term-body', tabindex: '0', 'aria-label': `Output of npm run verify -- ${seq}` },
    line(h('span', { class: 'p' }, '$ '), h('span', { class: 'c' }, `npm run verify -- ${seq}`)),
    line(h('span', { class: 'd' }, `verify receipt #${seq} · topic ${topic}`)),
    '\n',
    checks.map(([name, detail]) => line(h('span', { class: 'ok' }, '✓ '), name.padEnd(19), h('span', { class: 'd det' }, detail))),
    '\n',
    h('span', { class: 'res' }, `RESULT: PASS (${n} checks)`),
  );
  return h(
    'section',
    { class: 'lp-section', 'aria-labelledby': 'verify-title' },
    h(
      'div',
      { class: 'lp-wrap' },
      lpHead('Verification', 'Don’t trust. Verify.', 'Every decision leaves a receipt on Hedera Consensus Service. One command rebuilds it from public data and re-checks everything except the model’s thinking.', { id: 'verify-title' }),
      h('div', { class: 'term reveal' }, h('div', { class: 'term-bar', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('span', null, 'Terminal')), body),
      h('p', { class: 'verify-links reveal' }, ext(topicUrl(topic, f.live?.explorerBase), 'Every receipt on HashScan', 'more'), ext(`${REPO_URL}`, 'Run it yourself', 'more')),
    ),
  );
}

// ───────────────────────────── 9. side by side ─────────────────────────────

const shortWindow = (w, weeks) => {
  const days = isNum(w.end) && isNum(w.start) ? (w.end - w.start) / 86400 : 0;
  if (days > 14) return `${weeks ?? Math.round(days / 7)} weeks`;
  const m = /week\s+([A-Z0-9]+)/i.exec(w.title ?? '');
  return m ? `Week ${m[1]}` : w.title;
};

export function sideBySide(ctx, f) {
  const { index } = ctx;
  const order = index.models.map((m) => m.id);
  const models = [...new Set(f.heldGroups.flatMap((x) => x.groups.map((g) => g.model)))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (!models.length) return null;
  const longKey = f.long?.key;
  const cell = (w, m) => f.heldGroups.find((x) => x.w.key === w.key)?.groups.find((g) => g.model === m) ?? null;
  const best = new Map(f.heldGroups.map((x) => [x.w.key, Math.max(...x.groups.map((g) => g.mean).filter(isNum))]));
  const fmtDate = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const table = h(
    'table',
    { class: 'table' },
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', { scope: 'col' }, 'Decider'),
        f.heldGroups.map((x) => h('th', { class: 'num', scope: 'col' }, shortWindow(x.w, f.weeks), h('small', null, `${fmtDate(x.w.start)} – ${fmtDate(x.w.end)}`))),
        h('th', { class: 'num', scope: 'col' }, 'Worst week', h('small', null, longKey ? shortWindow(f.long, f.weeks) : '')),
        h('th', { class: 'num', scope: 'col' }, 'Cost / week', h('small', null, 'LLM, held-out')),
      ),
    ),
    h(
      'tbody',
      null,
      models.map((m) => {
        const info = index.models.find((x) => x.id === m);
        const cells = f.heldGroups.map((x) => cell(x.w, m));
        const any = cells.find(Boolean);
        const lg = longKey ? cell(f.long, m) : null;
        const costs = cells.filter(Boolean).map((g) => g.cost).filter(isNum);
        const cost = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
        const costTxt = any?.engine ? 'No LLM' : cost === 0 && info?.costNote ? '$0 · credits' : isNum(cost) ? money(cost) : DASH;
        return h(
          'tr',
          null,
          h('td', null, h('span', { class: 'name' }, h('i', { class: 'sw', style: `--c:${modelColor(m, index)}` }), shortModel(info?.label ?? m))),
          f.heldGroups.map((x, i) => {
            const g = cells[i];
            const label = shortWindow(x.w, f.weeks);
            if (!g || !isNum(g.mean)) return h('td', { class: 'num na', 'data-label': label }, 'not run');
            return h('td', { class: `num${Math.abs(g.mean - best.get(x.w.key)) < 0.005 ? ' best' : ''}`, 'data-label': label, title: g.runs.length > 1 ? `mean of ${g.runs.length} passes` : null }, usd(g.mean));
          }),
          h('td', { class: `num${lg && isNum(lg.worst) ? '' : ' na'}`, 'data-label': 'Worst week' }, lg && isNum(lg.worst) ? pct(Math.max(0, lg.worst)) : 'not run'),
          h('td', { class: `num${any?.engine || !isNum(cost) ? ' na' : ''}`, 'data-label': 'Cost / week' }, costTxt),
        );
      }),
    ),
  );
  return h(
    'section',
    { class: 'lp-section', 'aria-labelledby': 'sbs-title' },
    h(
      'div',
      { class: 'lp-wrap' },
      lpHead('Every model', 'Side by side.', 'Same pot, same data, same held-out weeks. Value above simply holding the tokens, REPLAY. A single week is one observation: a few dollars apart is noise.', { id: 'sbs-title' }),
      h('div', { class: 'sbs reveal' }, h('div', { class: 'table-wrap' }, table)),
      h('p', { class: 'lp-foot reveal' }, h('a', { class: 'more', href: compareHref() }, 'Compare every model and pass')),
    ),
  );
}

// ───────────────────────────── 10. closing CTA ─────────────────────────────

export function closingCta() {
  return h(
    'section',
    { class: 'lp-cta bloom cta', 'aria-labelledby': 'cta-title' },
    bloomLayers(),
    h('h2', { id: 'cta-title', class: 'reveal' }, 'Explore every decision.'),
    h('p', { class: 'reveal' }, 'Every session, every tool call, every receipt. Open to anyone.'),
    h(
      'div',
      { class: 'hero-ctas reveal' },
      h('a', { class: 'btn white large', href: '#/runs' }, 'Open the explorer'),
      h('a', { class: 'btn glass large', href: compareHref() }, 'Compare models'),
      ext(REPO_URL, 'View on GitHub', 'more'),
    ),
  );
}
