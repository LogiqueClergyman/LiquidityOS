// App shell + hash router (#/ and #/overview = landing, #/runs/<runId>[/<session>], #/compare[/<window>], #/live, #/config).
import { dataState, loadIndex } from './data.js';
import { clear, ext, h } from './dom.js';
import { date } from './fmt.js';
import { DEFAULT_TOPIC, REPO_URL, topicUrl } from './links.js';
import * as compare from './views/compare.js';
import * as config from './views/config.js';
import * as landing from './views/landing.js';
import * as live from './views/live.js';
import * as runs from './views/run.js';

const ROUTES = { overview: landing, runs, compare, live, config };
const main = document.getElementById('main');
const banners = document.getElementById('banners');
const badges = document.getElementById('badges');
const footer = document.getElementById('footer');
const nav = document.getElementById('gnav');
const toggle = document.getElementById('gnav-toggle');

let cleanup = null;
let seq = 0;
let ctx = null;
let lastName = null;

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, query] = raw.split('?');
  const parts = (path ?? '')
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  return { name: parts[0] || 'overview', parts: parts.slice(1), query: new URLSearchParams(query ?? '') };
}

export function renderBanners() {
  const st = dataState();
  clear(banners);
  for (const w of new Set(st.warnings)) banners.append(h('div', { class: 'banner warn', role: 'alert' }, h('b', null, 'Data warning: '), w));
}

// ── mobile menu ──
function setMenu(open) {
  nav.dataset.open = String(open);
  document.body.classList.toggle('menu-open', open);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}
toggle.addEventListener('click', () => setMenu(nav.dataset.open !== 'true'));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && nav.dataset.open === 'true') {
    setMenu(false);
    toggle.focus();
  }
});
for (const a of nav.querySelectorAll('.gnav-links a')) a.addEventListener('click', () => setMenu(false));

/** "REPLAY numbers are … TESTNET numbers are …" with the two labels emphasised. */
function disclaimerText(text) {
  return String(text)
    .split(/(REPLAY|TESTNET)/)
    .map((p) => (p === 'REPLAY' || p === 'TESTNET' ? h('b', null, p) : p));
}

function renderChrome() {
  const st = dataState();
  clear(badges);
  if (st.sample) badges.append(h('span', { class: 'badge', title: `Showing the bundled sample fixtures (${st.reason}). Real exports go to app/data/.` }, 'Sample data'));
  const ix = st.index;
  const topic = ix?.live?.hcsTopic ?? DEFAULT_TOPIC;
  clear(footer);
  footer.append(
    h(
      'div',
      { class: 'footer-inner' },
      h('p', { class: 'disclaimer' }, disclaimerText(ix?.disclaimer ?? 'REPLAY numbers are simulated on historical mainnet data; TESTNET numbers are real Hedera testnet transactions. None of these numbers are profit.')),
      h(
        'div',
        { class: 'footer-row' },
        h('p', null, ix?.generatedAt ? `Data generated ${date(Date.parse(ix.generatedAt))}` : 'Data', ix?.gitCommit ? ` · commit ${String(ix.gitCommit).slice(0, 10)}` : null, ` · source ${st.root ?? '–'}`),
        h('p', { class: 'footer-links' }, ext(REPO_URL, 'GitHub'), ext(topicUrl(topic, ix?.live?.explorerBase), `HCS topic ${topic}`), h('span', null, 'Charts: uPlot (MIT)')),
      ),
    ),
  );
}

async function route() {
  const r = parseHash();
  const view = ROUTES[r.name];
  const name = view ? r.name : 'overview';
  const my = ++seq;
  setMenu(false);
  if (cleanup) {
    try {
      cleanup();
    } catch {
      /* ignore */
    }
    cleanup = null;
  }
  for (const a of document.querySelectorAll('.gnav-links a')) {
    if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.body.dataset.route = name;
  clear(main);
  const host = h('div', { class: `view view-${view ? name : 'missing'}${view && name === 'overview' ? '' : ' app-page'}` });
  main.append(host);
  if (lastName !== r.name) window.scrollTo(0, 0);
  lastName = r.name;
  if (!view) {
    host.append(h('div', { class: 'empty big' }, h('p', null, `There is no page called “${r.name}”.`), h('p', { style: 'margin-top:12px' }, h('a', { class: 'more', href: '#/' }, 'Go to the overview'))));
    return;
  }
  const alive = () => my === seq;
  try {
    const c = await view.render(host, { ...ctx, alive }, r);
    if (typeof c === 'function') {
      if (alive()) cleanup = c;
      else c();
    }
  } catch (e) {
    console.error(e);
    if (alive()) host.append(h('div', { class: 'banner error', role: 'alert' }, h('b', null, 'Could not render this page. '), String(e?.message ?? e)));
  }
  if (alive()) renderBanners();
}

async function start() {
  try {
    const st = await loadIndex();
    ctx = { index: st.index, root: st.root, sample: st.sample };
  } catch (e) {
    clear(main);
    main.append(
      h(
        'div',
        { class: 'app-page' },
        h(
          'div',
          { class: 'banner error', role: 'alert', style: 'margin-top:32px' },
          h('b', null, 'No data found. '),
          `Neither data/index.json nor fixtures/index.json could be loaded (${e?.message ?? e}). `,
          'Serve the app/ folder over HTTP (file:// does not allow fetch).',
        ),
      ),
    );
    ctx = { index: { windows: [], models: [], runs: [], live: null }, root: null, sample: false };
  }
  renderChrome();
  window.addEventListener('hashchange', route);
  await route();
}

start();
