import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TESTNET } from '../../src/config/constants.ts';
import { liquidityForCapital, liquidityV1ForCapital, navUsd, valueV1, valueV2 } from '../../src/engine/clmm.ts';
import type { BookState } from '../../src/engine/contract.ts';
import { tickForUsdPerHbar } from '../../src/engine/uniswap.ts';
import {
  appendEvidence,
  checkPlan,
  hbarShareOfRange,
  planMirror,
  rangeTicks,
  sForTestnetTick,
  shapeFromBook,
  tickForTestnetS,
  type RailShape,
  type RailSnapshot,
} from '../../src/exec/mirror.ts';
import type { TxOutcome } from '../../src/exec/tx.ts';
import { DEFAULT_ALLOWLIST, DEFAULT_POLICY } from '../../src/policy/config.ts';

const S = 0.05; // mainnet book price
const book = (over: Partial<BookState> = {}): BookState => ({ ts: 0, hbar: 0, usdc: 0, feesHbar: 0, feesUsdc: 0, costsUsd: 0, ...over });

describe('shapeFromBook', () => {
  it('V2 range: rels, deploy fraction and HBAR share', () => {
    const pos = liquidityForCapital(S, S * 0.9, S * 1.1, 900);
    const b = book({ hbar: 1000, usdc: 50, v2: { Sa: S * 0.9, Sb: S * 1.1, L: pos.L } });
    const nav = navUsd(b, S);
    const sh = shapeFromBook(b, S, 'V2_W10_F100');
    expect(sh.kind).toBe('V2_RANGE');
    expect(sh.lowerRel).toBeCloseTo(0.9, 12);
    expect(sh.upperRel).toBeCloseTo(1.1, 12);
    expect(sh.deployFraction).toBeCloseTo(valueV2(b.v2!, S) / nav, 10);
    expect(sh.hbarValueShare).toBeCloseTo(((1000 + pos.x) * S) / nav, 10);
    expect(shapeFromBook(b, S).kind).toBe('V2_RANGE'); // inferred
  });

  it('V1 full range', () => {
    const p = liquidityV1ForCapital(S, 100);
    const b = book({ hbar: 0, usdc: 0, v1: { L: p.L } });
    const sh = shapeFromBook(b, S, 'V1_FULL_F100');
    expect(sh.kind).toBe('V1_FULL');
    expect(sh.deployFraction).toBeCloseTo(1, 10);
    expect(sh.hbarValueShare).toBeCloseTo(0.5, 10);
    expect(sh.lowerRel).toBeUndefined();
    expect(valueV1(b.v1!, S)).toBeCloseTo(100, 8);
  });

  it('RESERVE: nothing deployed, share from idle tokens', () => {
    const b = book({ hbar: 1000, usdc: 50 }); // 50 USD of HBAR + 50 USDC
    const sh = shapeFromBook(b, S, 'RESERVE');
    expect(sh.kind).toBe('RESERVE');
    expect(sh.deployFraction).toBe(0);
    expect(sh.hbarValueShare).toBeCloseTo(0.5, 12);
    expect(shapeFromBook(b, S).kind).toBe('RESERVE');
  });

  it('range order (sell HBAR above) is inferred when S is outside the range', () => {
    const Sa = S * 1.001;
    const Sb = S * 1.05;
    const pos = liquidityForCapital(S, Sa, Sb, 40);
    const b = book({ hbar: 200, usdc: 60, v2: { Sa, Sb, L: pos.L } });
    const nav = navUsd(b, S);
    for (const sh of [shapeFromBook(b, S, 'V2_RO_SELL_F50'), shapeFromBook(b, S)]) {
      expect(sh.kind).toBe('V2_RANGE_ORDER');
      expect(sh.lowerRel).toBeCloseTo(1.001, 12);
      expect(sh.upperRel).toBeCloseTo(1.05, 12);
      expect(sh.deployFraction).toBeCloseTo(40 / nav, 8);
      expect(sh.hbarValueShare).toBeCloseTo(((200 + pos.x) * S) / nav, 10);
    }
  });

  it('partial deploy fraction', () => {
    const pos = liquidityForCapital(S, S * 0.95, S * 1.05, 50);
    const b = book({ hbar: 500, usdc: 25, v2: { Sa: S * 0.95, Sb: S * 1.05, L: pos.L } });
    const sh = shapeFromBook(b, S, 'V2_W5_F50');
    expect(sh.deployFraction).toBeCloseTo(0.5, 8);
    expect(shapeFromBook(b, S, 'HOLD').kind).toBe('HOLD');
  });

  it('throws when the kind hint needs a position the book lacks', () => {
    expect(() => shapeFromBook(book({ hbar: 10 }), S, 'V2_W10_F100')).toThrow();
  });
});

describe('testnet tick helpers', () => {
  it('round-trips S ↔ tick', () => {
    for (const s of [0.01, 0.0367, 0.05, 0.2]) expect(sForTestnetTick(tickForTestnetS(s))).toBeCloseTo(s, 12);
    for (const t of [-120, 0, 60, 30_000, 41_220]) expect(tickForTestnetS(sForTestnetTick(t))).toBeCloseTo(t, 6);
  });

  it('S falls as the tick rises and matches the engine helper', () => {
    expect(sForTestnetTick(30_060)).toBeLessThan(sForTestnetTick(30_000));
    const s = 0.04;
    const aligned = Math.round(tickForTestnetS(s) / 60) * 60;
    expect(tickForUsdPerHbar(s, 6, 8, 60)).toBe(aligned);
  });

  it('rangeTicks: multiples of 60, ordered, covering the S band', () => {
    for (const St of [0.0123, 0.04, 0.05, 0.3]) {
      const r = rangeTicks(St, 0.9, 1.1);
      expect(r.tickLower % 60).toBe(0);
      expect(r.tickUpper % 60).toBe(0);
      expect(r.tickLower).toBeLessThan(r.tickUpper);
      // orientation: tickUpper is the LOW S end, tickLower the HIGH S end
      expect(sForTestnetTick(r.tickUpper)).toBeLessThanOrEqual(St * 0.9 + 1e-15);
      expect(sForTestnetTick(r.tickLower)).toBeGreaterThanOrEqual(St * 1.1 - 1e-15);
      // covering by at most one spacing on each side
      expect(sForTestnetTick(r.tickUpper - 60)).toBeGreaterThan(St * 0.9);
      expect(sForTestnetTick(r.tickLower + 60)).toBeLessThan(St * 1.1);
      const t = tickForTestnetS(St);
      expect(r.tickLower).toBeLessThan(t);
      expect(r.tickUpper).toBeGreaterThan(t);
    }
  });

  it('rangeTicks agrees with smoke-exec ±10% (symmetric tick half-width 960) within one spacing', () => {
    const St = 0.04;
    const tick = Math.floor(tickForTestnetS(St));
    const center = Math.round(tick / 60) * 60;
    const half = Math.round(Math.log(1.1) / Math.log(1.0001) / 60) * 60;
    const r = rangeTicks(St, 1 / 1.1, 1.1);
    expect(Math.abs(r.tickLower - (center - half))).toBeLessThanOrEqual(60);
    expect(Math.abs(r.tickUpper - (center + half))).toBeLessThanOrEqual(60);
  });

  it('range orders stay single-sided', () => {
    const St = 0.04;
    const tick = Math.floor(tickForTestnetS(St));
    const sell = rangeTicks(St, 1.001, 1.05); // S above → ticks below the price → HBAR only
    expect(sell.tickUpper).toBeLessThanOrEqual(tick);
    expect(sell.tickLower).toBeLessThan(sell.tickUpper);
    expect(hbarShareOfRange(St, sell.tickLower, sell.tickUpper)).toBe(1);
    const buy = rangeTicks(St, 0.95, 0.999); // S below → ticks above the price → USDC only
    expect(buy.tickLower).toBeGreaterThan(tick);
    expect(buy.tickLower).toBeLessThan(buy.tickUpper);
    expect(hbarShareOfRange(St, buy.tickLower, buy.tickUpper)).toBe(0);
  });
});

const St = 0.04;
const snap = (over: Partial<RailSnapshot> = {}): RailSnapshot => {
  const s: RailSnapshot = { St, tick: Math.floor(tickForTestnetS(St)), spacing: 60, hotHbar: 1000, hotUsdc: 10, v2: [], v1Lp: 0n, v1Usdc: 0, v1Hbar: 0, S1: 0.05, navUsdc: 0, fetchedAt: 0, ...over };
  s.navUsdc = (s.hotHbar + s.v1Hbar + s.v2.reduce((a, p) => a + p.amount1, 0)) * St + s.hotUsdc + s.v1Usdc + s.v2.reduce((a, p) => a + p.amount0, 0);
  return s;
};
const V2_10: RailShape = { kind: 'V2_RANGE', lowerRel: 0.9, upperRel: 1.1, deployFraction: 1, hbarValueShare: 0.5 };
const OPTS = { slippageBps: 100, gasReserveHbar: 25 };
const kinds = (p: { steps: Array<{ kind: string }> }) => p.steps.map((s) => s.kind);

describe('planMirror', () => {
  it('HOLD → empty plan', () => {
    const p = planMirror(snap({ v2: [{ serial: 1, tickLower: 0, tickUpper: 60, liquidity: 5n, amount0: 1, amount1: 1 }] }), { kind: 'HOLD', deployFraction: 0.5, hbarValueShare: 0.5 }, OPTS);
    expect(p.steps).toEqual([]);
    expect(p.notionalUsd).toBe(0);
    expect(p.needsHbar).toBe(0);
    expect(p.contractIds).toEqual([]);
  });

  it('orders exit/burn → V1 remove → swap → mint, and targets the HBAR share', () => {
    const s = snap({
      hotHbar: 100,
      hotUsdc: 1,
      v2: [{ serial: 7, tickLower: 20_000, tickUpper: 21_000, liquidity: 10n ** 9n, amount0: 0, amount1: 800 }],
      v1Lp: 1000n,
      v1Usdc: 2,
      v1Hbar: 40,
    });
    const p = planMirror(s, V2_10, OPTS);
    expect(kinds(p)).toEqual(['v2-exit', 'v2-burn', 'v1-remove', 'swap', 'v2-mint']);
    const swap = p.steps[3]!;
    expect(swap.kind === 'swap' && swap.direction).toBe('hbar->usdc');
    const mint = p.steps[4]!;
    if (mint.kind !== 'v2-mint') throw new Error('expected mint');
    const r = rangeTicks(St, 0.9, 1.1);
    expect([mint.tickLower, mint.tickUpper]).toEqual([r.tickLower, r.tickUpper]);
    expect(mint.amount0).toBeGreaterThan(0);
    expect(mint.amount1).toBeGreaterThan(0);
    expect(p.target.hbarShare).toBeGreaterThan(0.45);
    expect(p.target.hbarShare).toBeLessThan(0.55);
    // all deployable value is deployed (deployFraction 1), reserve kept out
    expect(p.target.deployUsd).toBeCloseTo(p.target.workingUsd, 6);
    expect(p.hbarInflow).toBeCloseTo(840, 9); // exits only (the swap sells HBAR)
    expect(p.notionalUsd).toBe(p.notionalRailUsdc);
    expect(planMirror(s, V2_10, { ...OPTS, notionalScale: 0.5 }).notionalUsd).toBeCloseTo(p.notionalRailUsdc * 0.5, 9);
    expect(p.minOutsPositive).toBe(true);
    expect(p.notionalUsd).toBeGreaterThan(0);
    expect(p.needsHbar).toBeGreaterThan(p.estFeesHbar);
  });

  it('a USDC→HBAR swap counts as HBAR inflow for the gate top-up check', () => {
    const p = planMirror(snap({ hotHbar: 40, hotUsdc: 200 }), V2_10, OPTS);
    expect(kinds(p)).toEqual(['swap', 'v2-mint']);
    const swap = p.steps[0]!;
    if (swap.kind !== 'swap') throw new Error('expected swap');
    expect(swap.direction).toBe('usdc->hbar');
    expect(p.hbarInflow).toBeCloseTo(swap.expectedOut, 9);
    const g = checkPlan(p, DEFAULT_POLICY, 0, 40);
    expect(g.requiresTopUp).toBe(false);
  });

  it('keeps a position that already matches the target ticks', () => {
    const r = rangeTicks(St, 0.9, 1.1);
    const s = snap({
      hotHbar: 30,
      hotUsdc: 0.2,
      v2: [
        { serial: 3, tickLower: r.tickLower, tickUpper: r.tickUpper, liquidity: 123n, amount0: 20, amount1: 500 },
        { serial: 4, tickLower: r.tickLower - 60, tickUpper: r.tickUpper, liquidity: 9n, amount0: 1, amount1: 10 },
      ],
    });
    const p = planMirror(s, V2_10, OPTS);
    expect(p.kept).toEqual({ kind: 'v2', serial: 3 });
    expect(kinds(p).filter((k) => k === 'v2-mint')).toEqual([]);
    expect(p.steps.filter((x) => x.kind === 'v2-exit').map((x) => (x.kind === 'v2-exit' ? x.serial : -1))).toEqual([4]);
  });

  it('skips a dust swap when the split already matches', () => {
    // 25 HBAR reserve + fees kept; the rest is ~50/50 at St → no swap.
    const fees = 1.75 + 0.26 + 1.07 + 1.36 + 1.07 * 1.03 + 1.07;
    const hbar = 25 + fees + 500;
    const p = planMirror(snap({ hotHbar: hbar, hotUsdc: 500 * St * 0.98 }), { kind: 'V2_RANGE', lowerRel: 0.95, upperRel: 1.05, deployFraction: 1, hbarValueShare: 0.5 }, { ...OPTS, dustUsdc: 1 });
    expect(kinds(p)).toEqual(['v2-mint']);
  });

  it('RESERVE exits everything and does not mint', () => {
    const s = snap({ hotHbar: 50, hotUsdc: 3, v2: [{ serial: 9, tickLower: 20_000, tickUpper: 21_000, liquidity: 77n, amount0: 10, amount1: 300 }] });
    const p = planMirror(s, { kind: 'RESERVE', deployFraction: 0, hbarValueShare: 0.5 }, OPTS);
    expect(kinds(p).slice(0, 2)).toEqual(['v2-exit', 'v2-burn']);
    expect(kinds(p)).not.toContain('v2-mint');
    expect(kinds(p)).not.toContain('v1-add');
  });

  it('range order: HBAR-only mint above the price', () => {
    const p = planMirror(snap({ hotHbar: 600, hotUsdc: 10 }), { kind: 'V2_RANGE_ORDER', lowerRel: 1.001, upperRel: 1.05, deployFraction: 0.5, hbarValueShare: 0.8 }, OPTS);
    const mint = p.steps.find((x) => x.kind === 'v2-mint');
    if (!mint || mint.kind !== 'v2-mint') throw new Error('expected mint');
    expect(mint.amount0).toBe(0);
    expect(mint.amount1).toBeGreaterThan(0);
    expect(mint.tickUpper).toBeLessThanOrEqual(Math.floor(tickForTestnetS(St)));
  });

  it('V1 target adds at the V1 ratio and keeps an existing V1 position', () => {
    const p = planMirror(snap({ hotHbar: 600, hotUsdc: 10 }), { kind: 'V1_FULL', deployFraction: 1, hbarValueShare: 0.5 }, OPTS);
    const add = p.steps.find((x) => x.kind === 'v1-add');
    if (!add || add.kind !== 'v1-add') throw new Error('expected v1-add');
    expect(add.hbar).toBeCloseTo(add.usdc / 0.05, 9);
    expect(p.contractIds).toContain(TESTNET.saucer.v1.router);
    const kept = planMirror(snap({ v1Lp: 5n, v1Usdc: 10, v1Hbar: 200 }), { kind: 'V1_FULL', deployFraction: 1, hbarValueShare: 0.5 }, OPTS);
    expect(kept.kept).toEqual({ kind: 'v1' });
    expect(kinds(kept)).not.toContain('v1-remove');
    expect(kinds(kept)).not.toContain('v1-add');
  });

  it('min-outs, contract ids and the policy gate', () => {
    const s = snap({ hotHbar: 100, hotUsdc: 1, v2: [{ serial: 7, tickLower: 20_000, tickUpper: 21_000, liquidity: 10n ** 9n, amount0: 0, amount1: 800 }], v1Lp: 1000n, v1Usdc: 2, v1Hbar: 40 });
    const plans = [
      planMirror(s, V2_10, OPTS),
      planMirror(s, { kind: 'V1_FULL', deployFraction: 1, hbarValueShare: 0.5 }, OPTS),
      planMirror(snap({ hotHbar: 100, hotUsdc: 50 }), { kind: 'V2_RANGE_ORDER', lowerRel: 0.95, upperRel: 0.999, deployFraction: 1, hbarValueShare: 0 }, OPTS),
    ];
    for (const p of plans) {
      expect(p.minOutsPositive).toBe(true);
      expect([...p.contractIds, ...p.tokenIds]).not.toContain(TESTNET.whbarContractForbidden);
      for (const id of p.contractIds) expect(DEFAULT_ALLOWLIST).toContain(id);
      const g = checkPlan(p, DEFAULT_POLICY, 0, s.hotHbar);
      expect(g.reasons.filter((r) => /NOT_ALLOWLISTED|FORBIDDEN|MIN_OUT|SLIPPAGE/.test(r))).toEqual([]);
    }
    expect(plans[0]!.tokenIds).toContain(TESTNET.tokens.USDC.id);
    // A swap whose output would be zero is not min-out positive.
    const zero = planMirror(snap({ hotHbar: 100, hotUsdc: 50 }), { kind: 'RESERVE', deployFraction: 0, hbarValueShare: 1 }, { ...OPTS, slippageBps: 10_000 });
    expect(zero.minOutsPositive).toBe(false);
    expect(checkPlan(zero, DEFAULT_POLICY, 0, 100).pass).toBe(false);
  });
});

describe('appendEvidence', () => {
  it('writes the smoke-exec row format', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lqos-mirror-'));
    try {
      const file = join(dir, 'evidence.jsonl');
      const o: TxOutcome = { actionId: 'a', txId: '0.0.1@1.2', mirrorTxId: '0.0.1-1-2', status: 'SUCCESS', gasUsed: 10, feeTinybar: 12_345_678, hashscan: 'https://hashscan.io/testnet/transaction/0.0.1-1-2' };
      appendEvidence('mirror_v2_mint', o, { liquidity: 5n }, file);
      const row = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown>;
      expect(row).toMatchObject({ step: 'mirror_v2_mint', status: 'SUCCESS', txId: '0.0.1@1.2', gasUsed: 10, feeHbar: 0.12345678, liquidity: '5' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
