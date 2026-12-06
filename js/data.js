// Loads the exported site data (app/data/) with a fallback to the sample fixtures (app/fixtures/).
// Contract: src/export/contract.ts (SITE_DATA_VERSION 1). All URLs are relative (works under a sub-path).

export const SUPPORTED_MAJOR = 1;

const state = { root: null, sample: false, reason: null, index: null, warnings: [], runs: new Map() };

const majorOf = (v) => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? Math.floor(n) : null;
};

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function normIndex(ix) {
  const index = ix && typeof ix === 'object' ? ix : {};
  index.windows = Array.isArray(index.windows) ? index.windows : [];
  index.models = Array.isArray(index.models) ? index.models : [];
  index.runs = (Array.isArray(index.runs) ? index.runs : []).filter((r) => r && typeof r.runId === 'string');
  index.live = index.live && typeof index.live === 'object' ? index.live : null;
  if (index.live) index.live.receipts = Array.isArray(index.live.receipts) ? index.live.receipts : [];
  return index;
}

function normDetail(d, summary) {
  const x = d && typeof d === 'object' ? d : {};
  x.summary = x.summary && typeof x.summary === 'object' ? { ...summary, ...x.summary } : summary;
  const s = x.series && typeof x.series === 'object' ? x.series : {};
  const arr = (a) => (Array.isArray(a) ? a : []);
  x.series = { t: arr(s.t), nav: arr(s.nav), hold: arr(s.hold), unmanaged: arr(s.unmanaged) };
  x.strategies = arr(x.strategies);
  const dc = x.dailyCumulative && typeof x.dailyCumulative === 'object' ? x.dailyCumulative : {};
  x.dailyCumulative = { t: arr(dc.t), byStrategy: dc.byStrategy && typeof dc.byStrategy === 'object' ? dc.byStrategy : {} };
  x.sessions = arr(x.sessions).filter((q) => q && typeof q.t === 'number').sort((a, b) => a.t - b.t);
  x.fires = arr(x.fires);
  x.switches = arr(x.switches);
  x.poolShare = x.poolShare && typeof x.poolShare === 'object' ? x.poolShare : {};
  x.notes = arr(x.notes);
  return x;
}

/** A safe relative path inside the data root (no scheme, no absolute path, no '..'). */
function safeRel(p, fallback) {
  if (typeof p !== 'string' || !p || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('/') || p.split('/').includes('..')) return fallback;
  return p.replace(/^\.\//, '');
}

export async function loadIndex() {
  const params = new URLSearchParams(location.search);
  const force = params.get('data');
  let index;
  if (force === 'fixtures') {
    state.root = 'fixtures/';
    state.sample = true;
    state.reason = 'forced by ?data=fixtures';
    index = await getJson('fixtures/index.json');
  } else {
    try {
      index = await getJson('data/index.json');
      state.root = 'data/';
    } catch (e) {
      if (force === 'data') throw e;
      state.root = 'fixtures/';
      state.sample = true;
      state.reason = 'data/index.json not found';
      index = await getJson('fixtures/index.json');
    }
  }
  const major = majorOf(index?.version);
  if (major !== SUPPORTED_MAJOR) state.warnings.push(`Site data version ${index?.version ?? 'missing'} is not supported by this app (expects ${SUPPORTED_MAJOR}.x); some views may be wrong.`);
  state.index = normIndex(index);
  return state;
}

export const dataState = () => state;

/** RunDetail of a summary (cached; loaded lazily from summary.file relative to the data root). */
export function loadRun(summary) {
  if (!summary) return Promise.reject(new Error('no run'));
  const id = summary.runId;
  if (state.runs.has(id)) return state.runs.get(id);
  const rel = safeRel(summary.file, `runs/${encodeURIComponent(id)}.json`);
  const p = getJson(state.root + rel)
    .then((d) => {
      const major = majorOf(d?.version);
      if (major !== null && major !== SUPPORTED_MAJOR) state.warnings.push(`Run ${id}: data version ${d.version} is not supported (expects ${SUPPORTED_MAJOR}.x).`);
      return normDetail(d, summary);
    })
    .catch((e) => {
      state.runs.delete(id);
      throw e;
    });
  state.runs.set(id, p);
  return p;
}

export const runById = (id) => state.index?.runs.find((r) => r.runId === id) ?? null;
