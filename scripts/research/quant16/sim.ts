/**
 * research/16 §1 — simulate_policy prototype: multi-day Monte Carlo of a pool-2 MANAGEMENT RULE on joint FHS paths of
 * (S, R, pool-2 volume), with the SAUCE sleeve accounted in HBAR units against the mandate benchmark (SAUCE counted as
 * HBAR at R0, held). Common random numbers: one path set, every rule evaluated on it.
 *
 * Sleeve value (HBAR units): W_t = V_pos(R_t) + sauceTok·R_t + cashH. Benchmark sleeve = B0 = f·NAV0/S0 HBAR.
 * excess_T (USD) = (W_T − B0)·S_T + staking on the rest of the pot (constant term supplied by the caller).
 * Per step in range: fees = vol·feeRate·lpShare·ℓ/(L_eff+ℓ) (USD → HBAR at S_t), LARI = (rateSAUCE SAUCE + rateHBAR HBAR)
 * ·Δt·ℓ/(L_eff+ℓ) (SAUCE kept as tokens). Re-centre: exit, pool SAUCE, swap to the new split, mint at f·NAV_t; value
 * conserved minus costs (gas in HBAR + swap fee + constant-L CLMM impact on L_impact).
 */
import type { Rng } from './lib.ts';

export interface SimInputs {
  S0: number;
  R0: number;
  /** Aligned 5-minute history rows, oldest → newest. */
  rS: Float64Array;
  rR: Float64Array;
  vP2: Float64Array; // USD volume per 5-min row
  /** Scale factors applied to the history returns (σ target / history σ) and to the volumes. */
  kS: number;
  kR: number;
  kVol: number;
  /** Whole-pool LARI rates (units/s) now and after the next epoch start (scenario). */
  lariSauce: number;
  lariHbar: number;
  nextEpochStep?: number; // step index where the epoch changes (undefined: beyond horizon)
  lariMultAfterEpoch?: number; // scenario multiplier on both rates after the epoch change (default 1)
  /** Mean share function: E[ℓ/(L_t+ℓ)] for raw ℓ (time-weighted over the trailing week; LARI). */
  share: (lraw: number) => number;
  /** Volume-weighted share (fees). */
  shareFee: (lraw: number) => number;
  /** Active L (raw) used for the swap-impact approximation. */
  lImpactRaw: number;
  feeRate: number; // 0.003
  lpShare: number; // 5/6
  lScale: number; // 1e7
  /** Gas (HBAR) per op. */
  gas: { exit: number; mint: number; mintFee: number; approve: number; swap: number };
  swapFee: number; // 0.003
  /** Rest of the pot at t (USD value of USDC + idle HBAR) for NAV-based sizing; idle HBAR amount for sizing drift. */
  restUsdc: number;
  restHbar: number;
  /** Seconds per simulation step (default 300; coarser steps aggregate history rows). */
  stepSec?: number;
  /** Martingale drifts (per step) for S and R after scaling (computed by makePaths). */
}

export interface PathSet {
  S: Float64Array; // paths × (T+1)
  R: Float64Array;
  V: Float64Array; // paths × T
  T: number;
  N: number;
}

export interface PathOpts {
  T: number;
  N: number;
  blockLen: number; // mean block length (steps)
  stationary: boolean; // Politis–Romano stationary bootstrap (geometric blocks) vs circular fixed blocks
  rng: Rng;
  /** Optional jump overlay on log R: Poisson intensity per step and fixed log-jump size (sign random 50/50 or negative). */
  jump?: { perStep: number; size: number; negativeOnly: boolean };
}

/** Martingale drift d with E[exp(B + b·d)] = 1 over circular blocks B of length b (as src/earn/paths.ts). */
function martingaleDrift(r: Float64Array, b: number): number {
  const n = r.length;
  let s = 0;
  for (let j = 0; j < b; j++) s += r[j % n] as number;
  let m = 0;
  for (let i = 0; i < n; i++) {
    m += Math.exp(s);
    s += (r[(i + b) % n] as number) - (r[i] as number);
  }
  return -Math.log(m / n) / b;
}

export function makePaths(inp: SimInputs, o: PathOpts): PathSet & { driftS: number; driftR: number } {
  const n = inp.rS.length;
  const rs = new Float64Array(n);
  const rr = new Float64Array(n);
  let ms = 0, mr = 0;
  for (let i = 0; i < n; i++) {
    ms += inp.rS[i] as number;
    mr += inp.rR[i] as number;
  }
  ms /= n;
  mr /= n;
  for (let i = 0; i < n; i++) {
    rs[i] = ((inp.rS[i] as number) - ms) * inp.kS;
    rr[i] = ((inp.rR[i] as number) - mr) * inp.kR;
  }
  const bD = Math.max(1, Math.round(o.blockLen));
  const dS = martingaleDrift(rs, bD);
  let dR = martingaleDrift(rr, bD);
  const J = o.jump;
  if (J && J.perStep > 0) {
    // compensate the jump so R stays a martingale: E[e^J] − 1 per jump
    const ej = J.negativeOnly ? Math.exp(-J.size) : 0.5 * (Math.exp(J.size) + Math.exp(-J.size));
    dR -= J.perStep * (ej - 1);
  }
  const { T, N, rng } = o;
  const W = T + 1;
  const S = new Float64Array(N * W);
  const R = new Float64Array(N * W);
  const V = new Float64Array(N * T);
  const pNew = 1 / o.blockLen;
  for (let p = 0; p < N; p++) {
    const b = p * W;
    S[b] = inp.S0;
    R[b] = inp.R0;
    let ls = 0, lr = 0;
    let j = rng.int(n);
    let k = 0;
    for (let t = 0; t < T; t++) {
      if (o.stationary ? rng.u() < pNew : k === bD) {
        j = rng.int(n);
        k = 0;
      }
      ls += (rs[j] as number) + dS;
      lr += (rr[j] as number) + dR;
      if (J && J.perStep > 0 && rng.u() < J.perStep) lr += J.negativeOnly ? -J.size : rng.u() < 0.5 ? J.size : -J.size;
      S[b + t + 1] = inp.S0 * Math.exp(ls);
      R[b + t + 1] = inp.R0 * Math.exp(lr);
      V[p * T + t] = (inp.vP2[j] as number) * inp.kVol;
      j = j + 1 === n ? 0 : j + 1;
      k++;
    }
  }
  return { S, R, V, T, N, driftS: dS, driftR: dR };
}

export interface Rule {
  name: string;
  widthPct: number; // band half-width (e.g. 0.01)
  fraction: number; // sleeve size as a fraction of NAV
  /** 'static' never re-centres; 'recentre' re-centres when the rule fires. */
  kind: 'static' | 'recentre';
  checkSteps?: number; // check every k steps (default 1 = 5 min)
  delaySteps?: number; // fire only after being out of range this long (default 0)
  thresholdPct?: number; // fire only when beyond the band by this much (default 0)
  /** Re-centre only while the LARI value (USD/day for this position) ≥ this; else stay static. */
  minLariUsdPerDay?: number;
  /** At the epoch change: exit the sleeve to HBAR if the new LARI value < this (USD/day). */
  exitIfLariBelowUsdPerDay?: number;
  /** Exit to HBAR (and stay out) when the running excess falls below −stopUsd. */
  stopUsd?: number;
  /** Exit SAUCE to HBAR when the sleeve's SAUCE value exceeds this share of NAV. */
  sauceCap?: number;
}

export interface RuleResult {
  name: string;
  excess: Float64Array; // per path, USD
  fees: number; // means (USD)
  lari: number;
  costs: number;
  recentres: number;
  timeInRange: number;
  exits: number; // share of paths that exited (stop / cap / epoch)
  minExcess: Float64Array; // per path running minimum of the excess (checked hourly)
}

function vPerL(R: number, Pa: number, Pb: number): number {
  const sa = Math.sqrt(Pa), sb = Math.sqrt(Pb);
  if (R <= Pa) return (1 / sa - 1 / sb) * R;
  if (R >= Pb) return sb - sa;
  const s = Math.sqrt(R);
  return 2 * s - sa - R / sb;
}
function xPerL(R: number, Pa: number, Pb: number): number {
  const sa = Math.sqrt(Pa), sb = Math.sqrt(Pb);
  if (R <= Pa) return 1 / sa - 1 / sb;
  if (R >= Pb) return 0;
  return 1 / Math.sqrt(R) - 1 / sb;
}

/** Fee + impact (HBAR) of swapping |dx| SAUCE at R on a constant-L pool (L human). */
function swapCostH(dx: number, R: number, Lh: number, fee: number): number {
  const a = Math.abs(dx);
  if (a === 0) return 0;
  const s = Math.sqrt(R);
  // buy: Δ(1/√P) = −dx/L → quote in = L(√P1 − √P); sell: Δ(1/√P) = dx/L → quote out = L(√P − √P1)
  let quote: number;
  if (dx > 0) {
    const inv1 = 1 / s - a / Lh;
    quote = inv1 > 0 ? Lh * (1 / inv1 - s) : Infinity;
    return quote / (1 - fee) - a * R;
  }
  const inv1 = 1 / s + (a * (1 - fee)) / Lh;
  quote = Lh * (s - 1 / inv1);
  return a * R - quote;
}

export function runRule(inp: SimInputs, ps: PathSet, rule: Rule, stakingConstUsd = 0): RuleResult {
  const { T, N } = ps;
  const W = T + 1;
  const STEP = inp.stepSec ?? 300;
  const fK = inp.feeRate * inp.lpShare;
  const LimpH = inp.lImpactRaw / inp.lScale;
  const g = inp.gas;
  const check = rule.checkSteps ?? 1;
  const delay = rule.delaySteps ?? 0;
  const th = rule.thresholdPct ?? 0;
  const nav0 = inp.restUsdc + inp.restHbar * inp.S0 + 0; // rest of pot only; sleeve added below
  const B0usd = (rule.fraction / (1 - rule.fraction)) * nav0; // sleeve value so that sleeve = f·NAV
  const B0 = B0usd / inp.S0; // HBAR
  const excess = new Float64Array(N);
  const minExc = new Float64Array(N);
  let feeSum = 0, lariSum = 0, costSum = 0, rcSum = 0, tirSum = 0, exitSum = 0;
  // share cache on a log grid of ℓ
  const shareCache = new Map<number, number>();
  const feeCache = new Map<number, number>();
  const shareOf = (lraw: number) => {
    const key = Math.round(Math.log(lraw) * 50);
    let v = shareCache.get(key);
    if (v === undefined) {
      v = inp.share(Math.exp(key / 50));
      shareCache.set(key, v);
    }
    return v;
  };
  const feeShareOf = (lraw: number) => {
    const key = Math.round(Math.log(lraw) * 50);
    let v = feeCache.get(key);
    if (v === undefined) {
      v = inp.shareFee(Math.exp(key / 50));
      feeCache.set(key, v);
    }
    return v;
  };
  const w = rule.widthPct;
  for (let p = 0; p < N; p++) {
    const b = p * W;
    let R = inp.R0;
    let S = inp.S0;
    // entry at t = 0: from B0 HBAR, mint centred band worth B0 − cost
    let Pa = R * (1 - w), Pb = R * (1 + w);
    const entryGasH = g.mint + g.mintFee + g.approve + g.swap;
    let L = B0 / vPerL(R, Pa, Pb);
    let dxEntry = L * xPerL(R, Pa, Pb);
    let entryCost = entryGasH + swapCostH(dxEntry, R, LimpH, inp.swapFee);
    L = (B0 - entryCost) / vPerL(R, Pa, Pb);
    let lraw = L * inp.lScale;
    let share = shareOf(lraw);
    let fshare = feeShareOf(lraw);
    let sauceTok = 0;
    let cashH = 0; // W = V_pos + sauceTok·R + cashH; at entry V_pos = B0 − cost
    let costUsd = entryCost * S;
    let feeH = 0, lariSauceTok = 0, lariHbar = 0;
    let rc = 0, tir = 0, out = 0;
    let active = true; // sleeve deployed
    let mn = 0;
    let rateS = inp.lariSauce, rateH = inp.lariHbar;
    const lariUsdDay = () => (rateS * R * S + rateH * S) * 86400 * share;
    let gateOk = rule.minLariUsdPerDay === undefined || lariUsdDay() >= rule.minLariUsdPerDay;
    for (let t = 0; t < T; t++) {
      R = ps.R[b + t + 1] as number;
      S = ps.S[b + t + 1] as number;
      if (inp.nextEpochStep !== undefined && t === inp.nextEpochStep) {
        const m = inp.lariMultAfterEpoch ?? 1;
        rateS *= m;
        rateH *= m;
        if (active && rule.exitIfLariBelowUsdPerDay !== undefined && lariUsdDay() < rule.exitIfLariBelowUsdPerDay) {
          // exit: everything to HBAR
          const x = L * xPerL(R, Pa, Pb) + sauceTok;
          const c = g.exit + g.swap + g.approve + swapCostH(-x, R, LimpH, inp.swapFee);
          cashH += L * vPerL(R, Pa, Pb) + sauceTok * R - c;
          costUsd += c * S;
          L = 0; sauceTok = 0; active = false; exitSum++;
        }
        gateOk = rule.minLariUsdPerDay === undefined || lariUsdDay() >= rule.minLariUsdPerDay;
      }
      if (!active) continue;
      const inR = R >= Pa && R <= Pb;
      if (inR) {
        tir++;
        feeH += ((ps.V[p * T + t] as number) * fK * fshare) / S;
        lariSauceTok += rateS * STEP * share;
        lariHbar += rateH * STEP * share;
        sauceTok += rateS * STEP * share;
      }
      if ((t + 1) % check !== 0) continue;
      // running excess (USD) for stop rules, checked at every check step
      const Wh = L * vPerL(R, Pa, Pb) + sauceTok * R + cashH + feeH + lariHbar;
      const exc = (Wh - B0) * S;
      if (((t + 1) * STEP) % 3600 === 0 && exc < mn) mn = exc;
      if (rule.stopUsd !== undefined && exc < -rule.stopUsd) {
        const x = L * xPerL(R, Pa, Pb) + sauceTok;
        const c = g.exit + g.swap + g.approve + swapCostH(-x, R, LimpH, inp.swapFee);
        cashH += L * vPerL(R, Pa, Pb) + sauceTok * R - c;
        costUsd += c * S;
        L = 0; sauceTok = 0; active = false; exitSum++;
        continue;
      }
      if (rule.sauceCap !== undefined) {
        const navNow = inp.restUsdc + inp.restHbar * S + Wh * S;
        const sauceUsd = (L * xPerL(R, Pa, Pb) + sauceTok) * R * S;
        if (sauceUsd > rule.sauceCap * navNow) {
          const x = L * xPerL(R, Pa, Pb) + sauceTok;
          const c = g.exit + g.swap + g.approve + swapCostH(-x, R, LimpH, inp.swapFee);
          cashH += L * vPerL(R, Pa, Pb) + sauceTok * R - c;
          costUsd += c * S;
          L = 0; sauceTok = 0; active = false; exitSum++;
          continue;
        }
      }
      if (rule.kind !== 'recentre' || !gateOk) continue;
      const beyond = R < Pa * (1 - th) || R > Pb * (1 + th);
      out = beyond ? out + check : 0;
      if (!beyond || out < delay) continue;
      // re-centre at R: value conservation minus costs; size = f·NAV_t
      const Wnow = L * vPerL(R, Pa, Pb) + sauceTok * R + cashH + feeH + lariHbar;
      const navNow = inp.restUsdc + inp.restHbar * S + Wnow * S;
      const targetH = (rule.fraction * navNow) / S;
      const nPa = R * (1 - w), nPb = R * (1 + w);
      const xOld = L * xPerL(R, Pa, Pb) + sauceTok;
      let nL = targetH / vPerL(R, nPa, nPb);
      const dx = nL * xPerL(R, nPa, nPb) - xOld;
      const c = g.exit + g.mint + g.mintFee + g.approve + g.swap + (dx < 0 ? g.approve : 0) + swapCostH(dx, R, LimpH, inp.swapFee);
      nL = (targetH - c) / vPerL(R, nPa, nPb);
      // cash absorbs: old position + SAUCE tokens + (fees/LARI HBAR stay as cash) − new position − cost
      cashH += L * vPerL(R, Pa, Pb) + sauceTok * R - nL * vPerL(R, nPa, nPb) - c;
      costUsd += c * S;
      L = nL; Pa = nPa; Pb = nPb; sauceTok = 0; out = 0; rc++;
      lraw = L * inp.lScale;
      share = shareOf(lraw);
      fshare = feeShareOf(lraw);
    }
    const WT = L * (L > 0 ? vPerL(R, Pa, Pb) : 0) + sauceTok * R + cashH + feeH + lariHbar;
    const e = (WT - B0) * S + stakingConstUsd;
    excess[p] = e;
    minExc[p] = Math.min(mn, e);
    feeSum += feeH * S;
    lariSum += lariSauceTok * R * S + lariHbar * S;
    costSum += costUsd;
    rcSum += rc;
    tirSum += tir / T;
    void dxEntry; void entryCost;
  }
  return { name: rule.name, excess, fees: feeSum / N, lari: lariSum / N, costs: costSum / N, recentres: rcSum / N, timeInRange: tirSum / N, exits: exitSum / N, minExcess: minExc };
}
