// App shell + hash router (#/overview, #/runs/<runId>[/<session>], #/compare[/<window>], #/live, #/config).
import { dataState, loadIndex } from './data.js';
import { chip, clear, ext, h } from './dom.js';
import { date } from './fmt.js';
import { DEFAULT_TOPIC, REPO_URL, topicUrl } from './links.js';
import * as compare from './views/compare.js';
import * as config from './views/config.js';
import * as live from './views/live.js';
import * as overview from './views/overview.js';
import * as runs from './views/run.js';

const ROUTES = { overview, runs, compare, live, config };
const main = document.getElementById('main');
const banners = document.getElementById('banners');
const badges = document.getElementById('badges');
const footer = document.getElementById('footer');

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

function renderChrome() {
  const st = dataState();
  clear(badges);
  if (st.sample) {
    badges.append(h('span', { class: 'badge sample', title: `Showing the bundled sample fixtures (${st.reason}). Real exports go to app/data/.` }, 'sample data'));
  }
  const ix = st.index;
  clear(footer);
  footer.append(
    h(
      'div',
      { class: 'footer-inner' },
      h('p', { class: 'disclaimer' }, chip('REPLAY', 'replay'), ' ', chip('TESTNET', 'testnet'), ' ', ix?.disclaimer ?? 'REPLAY numbers are simulated; TESTNET numbers are real testnet transactions. None of these numbers are profit.'),
      h(
        'p',
        { class: 'meta' },
        ix?.generatedAt ? `Data generated ${date(Date.parse(ix.generatedAt))}` : null,
        ix?.gitCommit ? ` · commit ${String(ix.gitCommit).slice(0, 10)}` : null,
        ` · data: ${st.root ?? '–'}`,
        ' · ',
        ext(REPO_URL, 'GitHub'),
        ' · ',
        ext(topicUrl(ix?.live?.hcsTopic ?? DEFAULT_TOPIC, ix?.live?.explorerBase), `HCS topic ${ix?.live?.hcsTopic ?? DEFAULT_TOPIC}`),
        ' · charts: uPlot (MIT)',
      ),
    ),
  );
}

async function route() {
  const r = parseHash();
  const view = ROUTES[r.name];
  const my = ++seq;
  if (cleanup) {
    try {
      cleanup();
    } catch {
      /* ignore */
    }
    cleanup = null;
  }
  for (const a of document.querySelectorAll('.tabs a')) {
    const on = a.dataset.route === (view ? r.name : 'overview');
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  clear(main);
  const host = h('div', { class: `view view-${view ? r.name : 'overview'}` });
  main.append(host);
  if (!view) host.append(h('div', { class: 'banner info' }, `Unknown page “${r.name}”. `, h('a', { href: '#/overview' }, 'Go to the overview')));
  if (lastName !== r.name) window.scrollTo(0, 0);
  lastName = r.name;
  const alive = () => my === seq;
  try {
    const c = await (view ?? overview).render(host, { ...ctx, alive }, r);
    if (typeof c === 'function') {
      if (alive()) cleanup = c;
      else c();
    }
  } catch (e) {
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
        { class: 'banner error', role: 'alert' },
        h('b', null, 'No data found. '),
        `Neither data/index.json nor fixtures/index.json could be loaded (${e?.message ?? e}). `,
        'Serve the app/ folder over HTTP (file:// does not allow fetch).',
      ),
    );
    ctx = { index: { windows: [], models: [], runs: [], live: null }, root: null, sample: false };
  }
  renderChrome();
  window.addEventListener('hashchange', route);
  await route();
}

start();
