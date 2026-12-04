/**
 * xoshiro128** (Blackman & Vigna) with 32-bit integer math only, so the integer stream is
 * bit-exact across platforms. Seeded from a hex string (e.g. SHA-256 of `engineVersion|snapshotHash`):
 * the first 32 hex chars give the four uint32 state words. Shorter strings are right-padded with '0'.
 * An all-zero state (invalid for xoshiro) is replaced by a fixed splitmix32-derived state.
 */

export interface Rng {
  /** Next raw uint32. */
  nextUint32(): number;
  /** Uniform in [0, 1). */
  uniform(): number;
  /** Standard normal (Box–Muller, second value cached). */
  normal(): number;
  /** Uniform integer in [0, n). */
  int(n: number): number;
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

/** splitmix32 step: returns [nextState, output]. */
function splitmix32(state: number): [number, number] {
  const s = (state + 0x9e3779b9) | 0;
  let z = s;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  z ^= z >>> 16;
  return [s, z >>> 0];
}

export function seedWords(hex: string): [number, number, number, number] {
  let h = hex.trim().toLowerCase();
  if (h.startsWith('0x')) h = h.slice(2);
  if (!/^[0-9a-f]*$/.test(h)) throw new Error('seed must be a hex string');
  h = h.slice(0, 32).padEnd(32, '0');
  const w: [number, number, number, number] = [
    parseInt(h.slice(0, 8), 16) >>> 0,
    parseInt(h.slice(8, 16), 16) >>> 0,
    parseInt(h.slice(16, 24), 16) >>> 0,
    parseInt(h.slice(24, 32), 16) >>> 0,
  ];
  if ((w[0] | w[1] | w[2] | w[3]) === 0) {
    let st = 0;
    for (let i = 0; i < 4; i++) {
      const [ns, out] = splitmix32(st);
      st = ns;
      w[i] = out;
    }
  }
  return w;
}

const INV_2_32 = 1 / 4294967296;

export class Xoshiro128ss implements Rng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;
  private spare: number | null = null;

  constructor(seedHex: string) {
    const [a, b, c, d] = seedWords(seedHex);
    this.s0 = a | 0;
    this.s1 = b | 0;
    this.s2 = c | 0;
    this.s3 = d | 0;
  }

  nextUint32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9);
    const t = this.s1 << 9;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result >>> 0;
  }

  uniform(): number {
    return this.nextUint32() * INV_2_32;
  }

  normal(): number {
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return v;
    }
    const u1 = 1 - this.uniform(); // (0, 1]: log is finite
    const u2 = this.uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    const th = 2 * Math.PI * u2;
    this.spare = r * Math.sin(th);
    return r * Math.cos(th);
  }

  int(n: number): number {
    if (!Number.isInteger(n) || n <= 0 || n > 4294967296) throw new Error(`int(n) needs an integer 1..2^32, got ${n}`);
    return Math.floor(this.uniform() * n);
  }
}

export function makeRng(seedHex: string): Rng {
  return new Xoshiro128ss(seedHex);
}
