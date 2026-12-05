/**
 * Opt-in global request budget for bulk history fetches (≤ N requests/s across ALL hosts), on top of the
 * per-host throttle in src/lib/http.ts. Default: no extra limit, so library callers (live data source,
 * pool-9 replay fetch) behave exactly as before. Bulk scripts call `setPoliteRps(5)`.
 */
import { HttpError, fetchJson, type FetchJsonOptions } from '../lib/http.ts';
import { MirrorClient } from '../lib/mirror.ts';
import { MAINNET } from '../config/constants.ts';

let minIntervalMs = 0;
let nextAt = 0;
/** Extra fetchJson options for bulk mode (longer timeout, more retries); empty = library defaults. */
let bulkOpts: FetchJsonOptions = {};
export const politeStats = { requests: 0, startedAt: Date.now() };

/**
 * Bulk mode: cap the global request rate (requests per second; `0`/`Infinity` disables the cap) and use
 * patient fetch options (60 s timeout, 6 retries). Library callers that never call this keep the exact
 * pre-existing behaviour (no extra cap, fetchJson defaults).
 */
export function setPoliteRps(rps: number, opts: FetchJsonOptions = { timeoutMs: 60_000, retries: 6 }): void {
  minIntervalMs = rps > 0 && Number.isFinite(rps) ? 1000 / rps : 0;
  bulkOpts = minIntervalMs === 0 ? {} : opts;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reserve the next request slot (serialised: concurrent callers queue behind each other). */
export async function politeGate(): Promise<void> {
  politeStats.requests += 1;
  if (minIntervalMs === 0) return;
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + minIntervalMs;
  if (at > now) await sleep(at - now);
}

export async function politeJson<T = unknown>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
  await politeGate();
  return fetchJson<T>(url, { ...bulkOpts, ...opts });
}

/** Plain-text GET (CSV files) with the same budget, timeout and retry/backoff policy as fetchJson. */
export async function politeText(url: string, retries = 6): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    await politeGate();
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'LiquidityOS/0.1 (+hackathon; read-only data client)' },
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (res.ok) return text;
      if (!(res.status === 429 || res.status >= 500) || attempt >= retries) throw new HttpError(res.status, url, text);
    } catch (err) {
      if (err instanceof HttpError || attempt >= retries) throw err;
    }
    await sleep(400 * 2 ** (attempt + 1) + Math.random() * 200);
  }
}

/** Mirror client whose every request (REST GET and contracts/call) goes through the global budget. */
export class PoliteMirrorClient extends MirrorClient {
  private url(path: string): string {
    return path.startsWith('http') ? path : `${this.baseUrl}${path.startsWith('/api') ? '' : '/api/v1'}${path}`;
  }

  override async get<T = unknown>(path: string): Promise<T> {
    return politeJson<T>(this.url(path));
  }

  override async ethCall(to: string, data: string, opts: { from?: string; value?: bigint; block?: number | 'latest' } = {}): Promise<string> {
    const body: Record<string, unknown> = { to, data, estimate: false, block: opts.block === undefined ? 'latest' : String(opts.block) };
    if (opts.from) body.from = opts.from;
    if (opts.value !== undefined) body.value = Number(opts.value);
    const res = await politeJson<{ result: string }>(`${this.baseUrl}/api/v1/contracts/call`, { method: 'POST', body });
    return res.result;
  }
}

let mainnetMirror: PoliteMirrorClient | undefined;
export function politeMainnetMirror(): PoliteMirrorClient {
  mainnetMirror ??= new PoliteMirrorClient(MAINNET.mirror);
  return mainnetMirror;
}

/** Block number at or before `ts`, memoised per process (block lookups are shared by several fetchers). */
const blockCache = new Map<number, number>();
export async function blockAtCached(ts: number): Promise<number> {
  const hit = blockCache.get(ts);
  if (hit !== undefined) return hit;
  const b = await politeMainnetMirror().blockAt(ts);
  blockCache.set(ts, b);
  return b;
}
