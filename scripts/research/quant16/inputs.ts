/**
 * research/16 — simulate_policy inputs at decision time t from the DEV DB (nothing at or after t; nothing before
 * DEV_START): aligned 5-minute history rows (S, R returns, pool-2 volume), σ targets (hourly-RV level), LARI rates,
 * the pool-2 liquidity share function from trailing-week swaps, costs.
 */
import type Database from 'better-sqlite3';
import { DEFAULT_COSTS } from '../../../src/engine/costs.ts';
import { DAY, DEV_START, HOUR, STEP, assertDev, ffill, loadGrid, loadIncentives, loadSwaps } from './lib.ts';
import type { SimInputs } from './sim.ts';

export type SigmaMethod = 'ewma3d' | 'ewma1d' | 'rv7d' | 'blend';

export interface InputOpts {
  histDays: number; // bootstrap history length (floored at DEV_START)
  sigma: SigmaMethod;
  /** Extra multiplier on the R and S σ targets (e.g. a horizon VR inflation). */
  rMult?: number;
  sMult?: number;
  restUsdc: number;
  restHbar: number;
  horizonSteps: number;
}

const SAUCE = '0.0.731861';

function hourlyFrom5m(P: Float64Array): Float64Array {
  const n = Math.floor((P.length - 1) / 12);
  const r = new Float64Array(n);
  for (let i = 0; i < n; i++) r[i] = Math.log((P[(i + 1) * 12] as number) / (P[i * 12] as number));
  return r;
}

function ewmaVarHourly(r: Float64Array, hlHours: number): number {
  const lam = 0.5 ** (1 / hlHours);
  let num = 0, den = 0, w = 1;
  for (let i = r.length - 1; i >= 0 && w > 1e-7; i--) {
    num += w * (r[i] as number) ** 2;
    den += w;
    w *= lam;
  }
  return num / den;
}

export function sigmaHourly(rh: Float64Array, m: SigmaMethod): number {
  const last = (k: number) => rh.subarray(Math.max(0, rh.length - k));
  const rv = (a: Float64Array) => a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length);
  switch (m) {
    case 'ewma3d':
      return Math.sqrt(ewmaVarHourly(rh, 72));
    case 'ewma1d':
      return Math.sqrt(ewmaVarHourly(rh, 24));
    case 'rv7d':
      return Math.sqrt(rv(last(168)));
    case 'blend':
      return Math.sqrt(0.5 * ewmaVarHourly(rh, 24) + 0.5 * ewmaVarHourly(rh, 168));
  }
}

export interface Built {
  inp: SimInputs;
  sigmaR24: number; // σ₂₄ₕ(R) target (RV level)
  sigmaS24: number;
  lariUsdPerDayPool: number;
  leffRaw: number;
  histRows: number;
}

export function buildInputs(db: Database.Database, t: number, o: InputOpts): Built {
  const from = Math.max(DEV_START, t - o.histDays * DAY);
  assertDev(from, 'history start');
  const gS = loadGrid(db, 'v2:9', from, t);
  const gR = loadGrid(db, 'v2:2', from, t);
  if (gS.t0 !== gR.t0 || gS.n !== gR.n) throw new Error('grid mismatch');
  const PS = ffill(gS.P);
  const PR = ffill(gR.P);
  const n = PS.length - 1;
  const rS = new Float64Array(n), rR = new Float64Array(n), vP2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rS[i] = Math.log((PS[i + 1] as number) / (PS[i] as number));
    rR[i] = Math.log((PR[i + 1] as number) / (PR[i] as number));
    vP2[i] = gR.vol[i + 1] as number;
  }
  // σ targets from (up to) the last 30 days of hourly returns before t (DEV-floored)
  const fromV = Math.max(DEV_START, t - 30 * DAY);
  const PSv = ffill(loadGrid(db, 'v2:9', fromV, t).P);
  const PRv = ffill(loadGrid(db, 'v2:2', fromV, t).P);
  const rhS = hourlyFrom5m(PSv), rhR = hourlyFrom5m(PRv);
  const sigS = sigmaHourly(rhS, o.sigma) * (o.sMult ?? 1);
  const sigR = sigmaHourly(rhR, o.sigma) * (o.rMult ?? 1);
  // history σ at hourly scale (non-overlapping 12-row sums)
  const histHourSd = (r: Float64Array) => {
    let s = 0, k = 0, acc = 0;
    let mu = 0;
    for (const x of r) mu += x;
    mu /= r.length;
    for (let i = 0; i < r.length; i++) {
      acc += (r[i] as number) - mu;
      if ((i + 1) % 12 === 0) {
        s += acc * acc;
        k++;
        acc = 0;
      }
    }
    return Math.sqrt(s / Math.max(1, k));
  };
  const kS = sigS / histHourSd(rS);
  const kR = sigR / histHourSd(rR);

  // pool-2 liquidity: trailing 7 days of swaps (post-swap active L), time- and volume-weighted share functions
  const sw = loadSwaps(db, 'v2:2', Math.max(DEV_START, t - 7 * DAY), t);
  const segL: number[] = [], segDt: number[] = [], volL: number[] = [], volW: number[] = [];
  for (let i = 0; i < sw.length; i++) {
    const a = sw[i]!;
    const end = i + 1 < sw.length ? sw[i + 1]!.ts : t;
    if (a.liq > 0) {
      segL.push(a.liq);
      segDt.push(end - a.ts);
      volL.push(a.liq);
      volW.push(Math.abs(a.amount1)); // HBAR leg (token1 = WHBAR on mainnet pool 2)
    }
  }
  const mk = (Ls: number[], ws: number[]) => {
    const W = ws.reduce((s, x) => s + x, 0);
    return (l: number) => {
      let s = 0;
      for (let i = 0; i < Ls.length; i++) s += (ws[i] as number) * (l / ((Ls[i] as number) + l));
      return W > 0 ? s / W : 0;
    };
  };
  const share = mk(segL, segDt);
  const shareFee = mk(volL, volW);
  const sortedL = Float64Array.from(segL).sort();
  const leff = sortedL.length ? (sortedL[Math.floor(sortedL.length / 2)] as number) : 1e15;

  // LARI rates in force at t (rows overlapping DEV only)
  const inc = loadIncentives(db, 'v2:2', t - 1, t + 1).filter((x) => x.program === 'lari' && x.start <= t && x.end > t);
  let lariSauce = 0, lariHbar = 0, epochEnd: number | undefined;
  for (const x of inc) {
    if (x.token === SAUCE) lariSauce += x.rate;
    else if (x.token === 'HBAR') lariHbar += x.rate;
    epochEnd = x.end;
  }
  const S0 = PS[PS.length - 1] as number;
  const R0 = PR[PR.length - 1] as number;
  const c = DEFAULT_COSTS.hbar;
  const nextEpochStep = epochEnd !== undefined && epochEnd < t + o.horizonSteps * STEP ? Math.floor((epochEnd - t) / STEP) : undefined;
  const inp: SimInputs = {
    S0,
    R0,
    rS,
    rR,
    vP2,
    kS,
    kR,
    kVol: kR,
    lariSauce,
    lariHbar,
    ...(nextEpochStep !== undefined ? { nextEpochStep } : {}),
    share,
    shareFee,
    lImpactRaw: leff,
    feeRate: 0.003,
    lpShare: 5 / 6,
    lScale: 1e7,
    gas: { exit: c.v2Exit, mint: c.v2Mint, mintFee: c.v2MintFee, approve: c.approve, swap: c.swap },
    swapFee: 0.003,
    restUsdc: o.restUsdc,
    restHbar: o.restHbar,
  };
  return { inp, sigmaR24: sigR * Math.sqrt(24), sigmaS24: sigS * Math.sqrt(24), lariUsdPerDayPool: (lariSauce * R0 * S0 + lariHbar * S0) * DAY, leffRaw: leff, histRows: n };
}
void HOUR;
