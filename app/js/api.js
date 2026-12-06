// Live agent API (Hono server, src/api/app.ts). Base URL: ?api=<url> (saved in localStorage), else the same origin
// when GET api/health (relative) returns { ok: true }. The owner token lives in sessionStorage only.

const LS_API = 'lqos.apiBase';
const SS_TOKEN = 'lqos.ownerToken';

const store = {
  get(k, session = false) {
    try {
      return (session ? sessionStorage : localStorage).getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v, session = false) {
    try {
      (session ? sessionStorage : localStorage).setItem(k, v);
    } catch {
      /* storage unavailable */
    }
  },
  del(k, session = false) {
    try {
      (session ? sessionStorage : localStorage).removeItem(k);
    } catch {
      /* storage unavailable */
    }
  },
};

/** 'https://host:8787/api/' → 'https://host:8787/'; '' = same origin (relative); null = invalid. */
export function normBase(u) {
  const v = String(u ?? '').trim();
  if (!v) return '';
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(v)) return null;
  return `${v.replace(/\/+$/, '').replace(/\/api$/i, '')}/`;
}

let cache = null;
const STATIC_HOST = /\.github\.io$|\.pages\.dev$|\.netlify\.app$|\.vercel\.app$/i;

async function fetchT(url, init = {}, ms = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { cache: 'no-store', ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function probe(base) {
  try {
    const res = await fetchT(`${base}api/health`, {}, 5000);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const j = await res.json().catch(() => null);
    return j && j.ok === true ? { ok: true, health: j } : { ok: false, error: 'unexpected /api/health response' };
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? 'network error') };
  }
}

/** Resolve the API base. Cached for 60 s unless forced. */
export async function discover({ force = false } = {}) {
  if (cache && !force && Date.now() - cache.checkedAt < 60_000) return cache;
  const q = new URLSearchParams(location.search).get('api');
  if (q !== null) {
    const b = normBase(q);
    if (q === '' || q === 'off') store.del(LS_API);
    else if (b) store.set(LS_API, b);
  }
  const saved = store.get(LS_API);
  const tried = [];
  if (saved) {
    const r = await probe(saved);
    tried.push({ base: saved, ...r });
    if (r.ok) return (cache = { ok: true, base: saved, source: q ? 'query' : 'saved', health: r.health, checkedAt: Date.now() });
  }
  // Static hosts never serve the API: skip the same-origin probe there (avoids a pointless 404).
  if (STATIC_HOST.test(location.hostname) || location.protocol === 'file:') {
    tried.push({ base: '(same origin)', ok: false, error: 'static host' });
    return (cache = { ok: false, base: saved ?? null, tried, checkedAt: Date.now() });
  }
  const same = await probe('');
  tried.push({ base: '(same origin)', ...same });
  if (same.ok) return (cache = { ok: true, base: '', source: 'same origin', health: same.health, checkedAt: Date.now() });
  return (cache = { ok: false, base: saved ?? null, tried, checkedAt: Date.now() });
}

export function setApiBase(u) {
  const b = normBase(u);
  if (b === null) return false;
  if (b) store.set(LS_API, b);
  else store.del(LS_API);
  cache = null;
  return true;
}
export const savedApiBase = () => store.get(LS_API);
export const apiLabel = (base) => (base ? base.replace(/\/$/, '') : 'same origin');

export async function apiGet(base, path) {
  try {
    const res = await fetchT(`${base}${path}`);
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? 'network error') };
  }
}

/** Authenticated write. status 0 = network / CORS failure. */
export async function apiSend(base, method, path, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetchT(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, 15000);
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e?.name === 'AbortError' ? 'timeout' : (e?.message ?? 'network error') };
  }
}

export const getToken = () => store.get(SS_TOKEN, true) ?? '';
export const setToken = (t) => (t ? store.set(SS_TOKEN, t, true) : store.del(SS_TOKEN, true));
