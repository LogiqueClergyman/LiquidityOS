/**
 * Test fixtures for the agent-mode analysis tools (src/agentic/analysis):
 *   - devSnapshot(): a real DEV SessionSnapshot at 2026-10-15 00:00 UTC — the PolicyHistory dumped by
 *     scripts/agentic-analysis-fixture.ts (history from 2026-09-15, ≥ the 2026-09-12 floor) + the earning engine's
 *     real PortfolioMarket at the same time (tests/earn/fixtures/tune-20261015.json) + a $2,000 pot;
 *   - syntheticSnapshot(): GBM 5-minute paths with known σ, constant volumes and a synthetic liquidity histogram.
 * Engine/memory/risk fields are inert stubs (the analysis tools do not read them).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capacity } from '../../src/agentic/analysis/capacity.ts';
import { canonicalJson } from '../../src/agentic/analysis/format.ts';
import { INSPECT_LOOKBACKS_H, inspectPool, type InspectView } from '../../src/agentic/analysis/inspect-pool.ts';
import { quickCheck } from '../../src/agentic/analysis/quick-check.ts';
import { AGENT_ENGINE_VERSION, RISK_BUDGETS, WIDTHS_PCT, type IncentiveContext, type LiquidityObs, type PolicyHistory, type SessionSnapshot } from '../../src/agentic/contract.ts';
import { hourlyFrom5m, volForecasts } from '../../src/agentic/analysis/vol-forecasts.ts';
import { DEFAULT_MANDATE, type IncentiveStream, type PortfolioMarket, type PortfolioState, type PoolKey } from '../../src/earn/contract.ts';
import { makeRng } from '../../src/engine/prng.ts';
import { REAL_P2_LARI, loadTuneFixture, syntheticMarket } from '../earn/fixtures.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

interface HistoryDoc {
  t: number;
  floorTs: number;
  endTs: number;
  encoding: { ret: number; vol: number };
  sRet: number[];
  rRet: number[];
  vol: Record<PoolKey, number[]>;
  liquidity: Record<'v2:9' | 'v2:2', LiquidityObs>;
  containsJump: boolean;
}

export function loadDevHistory(name = 'analysis-history-20261015.json'): { t: number; history: PolicyHistory } {
  const d = JSON.parse(readFileSync(resolve(HERE, 'fixtures', name), 'utf8')) as HistoryDoc;
  const sRet = d.sRet.map((x) => x * d.encoding.ret);
  const rRet = d.rRet.map((x) => x * d.encoding.ret);
  const vol = Object.fromEntries(Object.entries(d.vol).map(([k, v]) => [k, v.map((x) => x * d.encoding.vol)])) as Record<PoolKey, number[]>;
  const history: PolicyHistory = {
    stepSec: 300,
    endTs: d.endTs,
    sRet,
    rRet,
    vol,
    hourlyS: hourlyFrom5m(sRet).slice(-720),
    hourlyR: hourlyFrom5m(rRet).slice(-720),
    liquidity: d.liquidity,
    containsJump: d.containsJump,
    floorTs: d.floorTs,
  };
  return { t: d.t, history };
}

export function potUsd(S: number, ts: number, usdc = 1000, hbarUsd = 1000): PortfolioState {
  return { ts, idle: { USDC: usdc, HBAR: hbarUsd / S, SAUCE: 0 }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true };
}

function incentiveContext(market: PortfolioMarket, t: number): IncentiveContext {
  const ctx = market.context;
  const S = market.base.S;
  const R = market.R;
  const hist = ctx?.p2LariHistory ?? [];
  const usd = hist.map((e) => e.saucePerDay * R * S + e.hbarPerDay * S);
  const cur = usd[usd.length - 1];
  return {
    epoch: ctx?.lariEpoch ?? null,
    hoursToEpoch: ctx?.nextEpochStartTs !== undefined ? (ctx.nextEpochStartTs - t) / 3600 : null,
    usdPerDayPer1k: {},
    trend: cur && cur > 0 ? { 'v2:2': usd.map((x) => x / cur) } : {},
  };
}

export function makeSnapshot(market: PortfolioMarket, history: PolicyHistory, pot: PortfolioState, t: number, incentives?: IncentiveContext): SessionSnapshot {
  return {
    v: 1,
    engineVersion: AGENT_ENGINE_VERSION,
    sessionId: 'test:S1',
    runId: 'test',
    seq: 1,
    t,
    mode: 'replay',
    trigger: ['HEARTBEAT'],
    pot,
    market,
    history,
    incentives: incentives ?? incentiveContext(market, t),
    mandate: { ...DEFAULT_MANDATE },
    risk: RISK_BUDGETS.balanced,
    engine: { id: 'HOLD', decision: 'HOLD', target: null, rule: null, meanPctNav: 0, worstWeekPctNav: 0, menu: [], reason: 'stub' },
    activeRules: [],
    memory: { head: '', digestJson: '{}' },
    stats: { hoursSinceLastSession: null, sessionsSoFar: 0 },
  };
}

/** Real DEV snapshot at 2026-10-15 00:00 UTC ($2,000 pot: $1,000 USDC + $1,000 HBAR, staked). */
export function devSnapshot(): SessionSnapshot {
  const { t, history } = loadDevHistory();
  const market = loadTuneFixture();
  if (market.ts !== t) throw new Error(`fixture time mismatch ${market.ts} vs ${t}`);
  return makeSnapshot(market, history, potUsd(market.base.S, t), t);
}

export interface SyntheticSnapOptions {
  S?: number;
  R?: number;
  days?: number;
  /** σ per day of the 5-minute GBM log returns. */
  sigmaSDay?: number;
  sigmaRDay?: number;
  volP2Usd5m?: number;
  vol9Usd5m?: number;
  /** Competing active L_raw histogram for pool 2 (bins around this level). */
  p2Lraw?: number;
  p9Lraw?: number;
  p2Lari?: IncentiveStream[];
  seed?: string;
  nav?: number;
}

function synthHist(level: number, rng: ReturnType<typeof makeRng>): LiquidityObs {
  const lraw: number[] = [];
  const timeWeights: number[] = [];
  const notionalWeights: number[] = [];
  for (let i = 0; i < 24; i++) {
    lraw.push(level * Math.exp(-1 + (2 * i) / 23));
    timeWeights.push(100 + Math.floor(rng.uniform() * 1000));
    notionalWeights.push(50 + Math.floor(rng.uniform() * 500));
  }
  return { lraw, timeWeights, notionalWeights };
}

/** Synthetic snapshot: GBM 5-minute returns with known σ, constant volumes, synthetic liquidity histograms. */
export function syntheticSnapshot(o: SyntheticSnapOptions = {}): SessionSnapshot {
  const S = o.S ?? 0.0734613;
  const R = o.R ?? 0.1592837;
  const days = o.days ?? 30;
  const n = days * 288;
  const rng = makeRng(o.seed ?? '5eed5eed5eed5eed5eed5eed5eed5eed');
  const sS = (o.sigmaSDay ?? 0.035) / Math.sqrt(288);
  const sR = (o.sigmaRDay ?? 0.014) / Math.sqrt(288);
  const sRet: number[] = [];
  const rRet: number[] = [];
  for (let i = 0; i < n; i++) {
    sRet.push(-0.5 * sS * sS + sS * rng.normal());
    rRet.push(-0.5 * sR * sR + sR * rng.normal());
  }
  const t = 1_792_022_400;
  const vol: Record<PoolKey, number[]> = {
    'v2:9': new Array<number>(n).fill(o.vol9Usd5m ?? 2000),
    'v1:160': new Array<number>(n).fill(50),
    'v2:2': new Array<number>(n).fill(o.volP2Usd5m ?? 300),
    'v1:156': new Array<number>(n).fill(30),
  };
  const history: PolicyHistory = {
    stepSec: 300,
    endTs: t,
    sRet,
    rRet,
    vol,
    hourlyS: hourlyFrom5m(sRet).slice(-720),
    hourlyR: hourlyFrom5m(rRet).slice(-720),
    liquidity: { 'v2:9': synthHist(o.p9Lraw ?? 4e14, rng), 'v2:2': synthHist(o.p2Lraw ?? 6e14, rng) },
    containsJump: false,
  };
  const market = syntheticMarket({ ts: t, S, R, p2Lari: o.p2Lari ?? REAL_P2_LARI, p2Lraw: o.p2Lraw ?? 6e14, p9Lraw: o.p9Lraw ?? 4e14, v156Farm: [{ program: 'v1farm', asset: 'SAUCE', ratePerSec: 0.1169, quality: 'exact' }] });
  const nav = o.nav ?? 2000;
  const incentives: IncentiveContext = { epoch: 76, hoursToEpoch: 113, usdPerDayPer1k: {}, trend: { 'v2:2': [1.2, 1.05, 1.0, 1.0] } };
  return makeSnapshot(market, history, potUsd(S, t, nav / 2, nav / 2), t, incentives);
}

/** Every numeric leaf of a JSON-able value. */
export function numbersIn(v: unknown, out: number[] = []): number[] {
  if (typeof v === 'number') out.push(v);
  else if (Array.isArray(v)) for (const x of v) numbersIn(x, out);
  else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) numbersIn(x, out);
  return out;
}

/** Every tool output for every argument combination (for size / leak checks). */
export function allOutputs(snap: SessionSnapshot): Array<{ label: string; out: unknown }> {
  const V2: PoolKey[] = ['v2:9', 'v2:2'];
  const V1: PoolKey[] = ['v1:160', 'v1:156'];
  const res: Array<{ label: string; out: unknown }> = [];
  for (const pool of V2) {
    for (const w of WIDTHS_PCT) {
      for (const f of [0.05, 0.25, 0.5]) res.push({ label: `qc ${pool} ${w} ${f}`, out: quickCheck(snap, { pool, widthPct: w, fracNav: f }) });
      res.push({ label: `cap ${pool} ${w}`, out: capacity(snap, { pool, widthPct: w }) });
    }
  }
  for (const pool of V1) {
    res.push({ label: `qc ${pool}`, out: quickCheck(snap, { pool, widthPct: null, fracNav: 0.25 }) });
    res.push({ label: `cap ${pool}`, out: capacity(snap, { pool, widthPct: null }) });
  }
  for (const pool of [...V2, ...V1]) for (const view of ['liquidity', 'flow', 'incentives'] as InspectView[]) for (const lookbackH of INSPECT_LOOKBACKS_H) res.push({ label: `insp ${pool} ${view} ${lookbackH}`, out: inspectPool(snap, { pool, view, lookbackH }) });
  for (const series of ['S', 'R', 'both'] as const) res.push({ label: `vol ${series}`, out: volForecasts(snap, { series }) });
  return res;
}

/** Fails when any numeric leaf is (within 2e-5 relative) a price level, or the serialized output contains one. */
export function assertNoPriceLevels(outs: Array<{ label: string; out: unknown }>, levels: number[]): void {
  const targets = levels.flatMap((x) => [x, 1 / x]);
  for (const { label, out } of outs) {
    const s = canonicalJson(out);
    for (const x of numbersIn(out)) {
      for (const p of targets) if (!(Math.abs(x - p) / p > 2e-5)) throw new Error(`${label}: number ${x} equals a price level ${p}`);
    }
    for (const p of levels) for (const k of [5, 6, 8]) if (s.includes(p.toPrecision(k))) throw new Error(`${label}: contains ${p.toPrecision(k)}`);
  }
}

