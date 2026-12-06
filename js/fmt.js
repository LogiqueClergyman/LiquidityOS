// Number and time formatting. Times in the data are Unix seconds (UTC); everything is shown in UTC.

const MINUS = '−';
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
export const DASH = '–';

const fixed = (x, dp) => Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

/** +$37.01 / −$8.21 / $0.00 */
export function usd(x, { sign = true, dp = 2 } = {}) {
  if (!isNum(x)) return DASH;
  const r = Number(x.toFixed(dp));
  const pre = r < 0 ? MINUS : sign && r > 0 ? '+' : '';
  return `${pre}$${fixed(r, dp)}`;
}
export const money = (x, dp = 2) => usd(x, { sign: false, dp });
/** +$203 (whole dollars, for headline numbers) */
export const usd0 = (x) => usd(x, { dp: 0 });

/** Compact USD for axes: $35, $1.2k */
export function usdShort(x) {
  if (!isNum(x)) return '';
  const a = Math.abs(x);
  const pre = x < 0 ? MINUS : '';
  if (a >= 1e6) return `${pre}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e5) return `${pre}$${(a / 1e3).toFixed(0)}k`;
  if (a >= 10 || Number.isInteger(a)) return `${pre}$${Math.round(a).toLocaleString('en-US')}`;
  return `${pre}$${a.toFixed(1)}`;
}

/** 1.92% (input is already in percent) */
export function pct(x, dp = 2, sign = false) {
  if (!isNum(x)) return DASH;
  const r = Number(x.toFixed(dp));
  const pre = r < 0 ? MINUS : sign && r > 0 ? '+' : '';
  return `${pre}${fixed(r, dp)}%`;
}
/** share 0..1 → 12% */
export const share = (x, dp = 0) => (isNum(x) ? `${(x * 100).toFixed(dp)}%` : DASH);

export const int = (x) => (isNum(x) ? Math.round(x).toLocaleString('en-US') : DASH);

export function compact(x) {
  if (!isNum(x)) return DASH;
  const a = Math.abs(x);
  if (a >= 1e9) return `${(x / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(x / 1e3).toFixed(1)}k`;
  return String(Math.round(x));
}

/** Unix seconds or ms → ms. */
export function toMs(v) {
  if (!isNum(v)) return null;
  return Math.abs(v) > 1e11 ? v : v * 1000;
}
export const toSec = (v) => {
  const ms = toMs(v);
  return ms === null ? null : ms / 1000;
};

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const p2 = (n) => String(n).padStart(2, '0');
const d = (t) => {
  const ms = toMs(t);
  return ms === null ? null : new Date(ms);
};

export function date(t) {
  const x = d(t);
  return x ? `${p2(x.getUTCDate())} ${MON[x.getUTCMonth()]} ${x.getUTCFullYear()}` : DASH;
}
export function dateTime(t) {
  const x = d(t);
  return x ? `${DAY[x.getUTCDay()]} ${p2(x.getUTCDate())} ${MON[x.getUTCMonth()]} ${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())} UTC` : DASH;
}
export function shortDateTime(t) {
  const x = d(t);
  return x ? `${p2(x.getUTCDate())} ${MON[x.getUTCMonth()]} ${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())}` : DASH;
}
/** Axis tick: "8 Mar" on multi-day spans, "14:00" within a day or two. */
export function axisDate(t, span) {
  const x = d(t);
  if (!x) return '';
  if (span > 2.5 * 86400) return `${x.getUTCDate()} ${MON[x.getUTCMonth()]}`;
  return `${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())}`;
}
/** "Sun 6 Dec 2026, 11:27 UTC" */
export function longDateTime(t) {
  const x = d(t);
  return x ? `${DAY[x.getUTCDay()]} ${x.getUTCDate()} ${MON[x.getUTCMonth()]} ${x.getUTCFullYear()}, ${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())} UTC` : DASH;
}
export function time(t) {
  const x = d(t);
  return x ? `${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())}:${p2(x.getUTCSeconds())} UTC` : DASH;
}
/** 05 → 12 Apr 2026 */
export function dateRange(a, b) {
  const x = d(a);
  const y = d(b);
  if (!x || !y) return DASH;
  if (x.getUTCFullYear() === y.getUTCFullYear() && x.getUTCMonth() === y.getUTCMonth() && x.getUTCDate() === y.getUTCDate()) return date(a);
  if (x.getUTCFullYear() === y.getUTCFullYear() && x.getUTCMonth() === y.getUTCMonth()) return `${p2(x.getUTCDate())} → ${p2(y.getUTCDate())} ${MON[y.getUTCMonth()]} ${y.getUTCFullYear()}`;
  if (x.getUTCFullYear() === y.getUTCFullYear()) return `${p2(x.getUTCDate())} ${MON[x.getUTCMonth()]} → ${p2(y.getUTCDate())} ${MON[y.getUTCMonth()]} ${y.getUTCFullYear()}`;
  return `${date(a)} → ${date(b)}`;
}

export function ago(ms, now = Date.now()) {
  if (!isNum(ms)) return DASH;
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function dur(sec) {
  if (!isNum(sec)) return DASH;
  if (sec < 90) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  if (m < 90) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export const days = (n) => (isNum(n) ? `${Number.isInteger(n) ? n : n.toFixed(1)} d` : DASH);

/** Sign class for coloring values. */
export const signCls = (x) => (!isNum(x) ? '' : x > 0.004 ? 'pos' : x < -0.004 ? 'neg' : 'zero');

/** "0.0.x@s.n" (SDK) or "0.0.x-s-n" → HashScan / mirror form "0.0.x-s-nnnnnnnnn"; null if not a tx id. */
export function mirrorTxId(txId) {
  if (typeof txId !== 'string') return null;
  const base = txId.trim().replace(/\?scheduled.*$/, '').replace(/\/\d+$/, '');
  const sdk = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(base);
  if (sdk) return `${sdk[1]}-${sdk[2]}-${sdk[3].padStart(9, '0')}`;
  const mir = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(base);
  if (mir) return `${mir[1]}-${mir[2]}-${mir[3].padStart(9, '0')}`;
  return null;
}
export const shortId = (x, n = 10) => (typeof x === 'string' && x.length > n + 6 ? `${x.slice(0, n)}…${x.slice(-4)}` : (x ?? DASH));
