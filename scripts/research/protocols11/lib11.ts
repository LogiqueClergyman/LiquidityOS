/** Shared helpers for the Hedera protocol scan (research 11). Read-only. */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ContractReader } from '../../../src/lib/mirror.ts';
import { mirrorFor } from '../../../src/data/readers.ts';
import { fetchJson } from '../../../src/lib/http.ts';

export const CACHE = 'data/cache/protocols11';
mkdirSync(CACHE, { recursive: true });

export function saveJson(name: string, obj: unknown): void {
  writeFileSync(`${CACHE}/${name}`, JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}
export function loadJson<T>(name: string): T | undefined {
  const p = `${CACHE}/${name}`;
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : undefined;
}

/** Cached GET (JSON). Counts requests. */
export let requestCount = 0;
export async function cachedGet<T>(name: string, url: string, refresh = false): Promise<T> {
  if (!refresh) {
    const c = loadJson<T>(name);
    if (c !== undefined) return c;
  }
  requestCount += 1;
  const r = await fetchJson<T>(url, { timeoutMs: 60_000 });
  saveJson(name, r);
  return r;
}

export function reader(net: 'mainnet' | 'testnet', addr: string, abi: string[]): ContractReader {
  return new ContractReader(mirrorFor(net), addr, abi);
}

/** Hedera id 0.0.N -> long-zero EVM address. */
export function idToEvm(id: string): string {
  const n = BigInt(id.split('.')[2]!);
  return '0x' + n.toString(16).padStart(40, '0');
}

export const DEV_START = 1788566400; // 2026-09-05T00:00:00Z
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');

/** Daily DEV-window blocks from research 08 (2026-09-05 .. 2026-12-05). */
export function dayBlocks(): Array<[number, number]> {
  const d = JSON.parse(readFileSync('data/cache/pools08/day-blocks.json', 'utf8')) as Record<string, number>;
  return Object.entries(d)
    .map(([k, v]) => [Number(k), v] as [number, number])
    .filter(([k]) => k >= DEV_START)
    .sort((a, b) => a[0] - b[0]);
}
