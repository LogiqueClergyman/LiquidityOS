import { Interface, type InterfaceAbi, type Result } from 'ethers';
import { fetchJson } from './http.ts';

/** Thin client for the Hedera mirror node REST API (read-only). */
export class MirrorClient {
  constructor(readonly baseUrl: string) {}

  get<T = unknown>(path: string): Promise<T> {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path.startsWith('/api') ? '' : '/api/v1'}${path}`;
    return fetchJson<T>(url);
  }

  /** Follow `links.next` pages and collect `key` arrays. Stops after maxPages. */
  async paginate<T>(path: string, key: string, maxPages = 10_000): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    let pages = 0;
    while (next && pages < maxPages) {
      const page: Record<string, unknown> & { links?: { next?: string | null } } = await this.get(next);
      const items = page[key];
      if (Array.isArray(items)) out.push(...(items as T[]));
      next = page.links?.next ?? null;
      pages += 1;
    }
    return out;
  }

  /** eth_call through the mirror node (free). `block` may be a number for historical state. */
  async ethCall(to: string, data: string, opts: { from?: string; value?: bigint; block?: number | 'latest' } = {}): Promise<string> {
    const body: Record<string, unknown> = { to, data, estimate: false, block: opts.block === undefined ? 'latest' : String(opts.block) };
    if (opts.from) body.from = opts.from;
    if (opts.value !== undefined) body.value = Number(opts.value);
    const res = await fetchJson<{ result: string }>(`${this.baseUrl}/api/v1/contracts/call`, { method: 'POST', body });
    return res.result;
  }

  async contractEvmAddress(contractId: string): Promise<string> {
    const c = await this.get<{ evm_address: string }>(`/contracts/${contractId}`);
    return c.evm_address;
  }

  /** Latest block number and its end timestamp (seconds, float). */
  async latestBlock(): Promise<{ number: number; timestampTo: number }> {
    const r = await this.get<{ blocks: Array<{ number: number; timestamp: { to: string } }> }>('/blocks?limit=1&order=desc');
    const b = r.blocks[0];
    if (!b) throw new Error('mirror: no blocks');
    return { number: b.number, timestampTo: Number(b.timestamp.to) };
  }

  /** Block number at or before a unix timestamp (seconds). */
  async blockAt(tsSec: number): Promise<number> {
    const r = await this.get<{ blocks: Array<{ number: number }> }>(`/blocks?timestamp=lte:${tsSec.toFixed(9)}&limit=1&order=desc`);
    const b = r.blocks[0];
    if (!b) throw new Error(`mirror: no block at ${tsSec}`);
    return b.number;
  }

  async exchangeRate(): Promise<{ current: { cent: number; hbar: number; expiry: number }; next: { cent: number; hbar: number; expiry: number } }> {
    type Rate = { cent_equivalent: number; hbar_equivalent: number; expiration_time: number };
    const r = await this.get<{ current_rate: Rate; next_rate: Rate }>('/network/exchangerate');
    const map = (x: Rate) => ({ cent: x.cent_equivalent, hbar: x.hbar_equivalent, expiry: x.expiration_time });
    return { current: map(r.current_rate), next: map(r.next_rate) };
  }
}

/** Typed contract reader over the mirror node using an ethers Interface. */
export class ContractReader {
  readonly iface: Interface;
  constructor(
    readonly mirror: MirrorClient,
    readonly address: string,
    abi: InterfaceAbi,
  ) {
    this.iface = new Interface(abi);
  }

  async call(fn: string, args: unknown[] = [], opts: { from?: string; value?: bigint; block?: number | 'latest' } = {}): Promise<Result> {
    const data = this.iface.encodeFunctionData(fn, args);
    const raw = await this.mirror.ethCall(this.address, data, opts);
    return this.iface.decodeFunctionResult(fn, raw);
  }
}
