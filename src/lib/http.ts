/** Small fetch wrapper: JSON, timeout, retry with backoff on 429/5xx, per-host throttle. */

const USER_AGENT = 'LiquidityOS/0.1 (+hackathon; read-only data client)';

class Throttle {
  private next = 0;
  constructor(private readonly minIntervalMs: number) {}
  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.minIntervalMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
}

const throttles = new Map<string, Throttle>();

/** Requests per second per host (conservative defaults; mirror allows 50 rps per IP). */
const HOST_RPS: Record<string, number> = {
  'testnet.mirrornode.hedera.com': 25,
  'mainnet-public.mirrornode.hedera.com': 25,
  'api.saucerswap.finance': 8,
  'test-api.saucerswap.finance': 8,
};

function throttleFor(url: string): Throttle {
  const host = new URL(url).host;
  let t = throttles.get(host);
  if (!t) {
    t = new Throttle(1000 / (HOST_RPS[host] ?? 10));
    throttles.set(host, t);
  }
  return t;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 300)}`);
  }
}

export interface FetchJsonOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
}

export async function fetchJson<T = unknown>(url: string, opts: FetchJsonOptions = {}): Promise<T> {
  const { method = 'GET', body, headers = {}, timeoutMs = 20_000, retries = 4 } = opts;
  let attempt = 0;
  for (;;) {
    await throttleFor(url).wait();
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : null) as T;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= retries) throw new HttpError(res.status, url, text);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (attempt >= retries) throw err;
    }
    attempt += 1;
    await new Promise((r) => setTimeout(r, 400 * 2 ** attempt + Math.random() * 200));
  }
}
