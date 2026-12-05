/**
 * research/16 §2 — quick_check closed forms with Monte Carlo checks:
 *   LVR of a concentrated band (Milionis et al. 2022), fee/incentive yield per unit value, break-even incentive,
 *   P(stay inside a two-sided band) (images + eigen series, with drift), expected time in range (static band),
 *   expected first exit time (with drift), expected re-centres per day; plus an empirical check of band exit rates on
 *   DEV pool-2 / pool-9 data.
 *   npx tsx scripts/research/quant16/closed.ts
 */
import { DAY, DEV_END, DEV_START, Phi, fmt, ffill, loadGrid, mean, openDb, rng } from './lib.ts';

// ───────────── closed forms (the quick_check library) ─────────────

/** Value per unit L of a band [Pa, Pb] at P (quote units). */
export function vPerL(P: number, Pa: number, Pb: number): number {
  const sa = Math.sqrt(Pa), sb = Math.sqrt(Pb);
  if (P <= Pa) return (1 / sa - 1 / sb) * P;
  if (P >= Pb) return sb - sa;
  const s = Math.sqrt(P);
  return 2 * s - sa - P / sb;
}

/** Instantaneous LVR per unit value, per unit σ² (in range): √P / (4·(2√P − √Pa − P/√Pb)). Multiply by σ²·dt. */
export function lvrPerValuePerVar(P: number, Pa: number, Pb: number): number {
  if (P <= Pa || P >= Pb) return 0;
  return Math.sqrt(P) / (4 * vPerL(P, Pa, Pb));
}

/** Centred ±w band: LVR/V per σ² = 1 / (4(2 − √(1−w) − 1/√(1+w))) ≈ 1/(4w). */
export function lvrCentred(w: number): number {
  return 1 / (4 * (2 - Math.sqrt(1 - w) - 1 / Math.sqrt(1 + w)));
}

/**
 * In-range fee + incentive yield per unit position value per day:
 *   (volUsdDay·γ·s_LP + incUsdDay) · ℓ/(L_act + ℓ) / V_pos,   ℓ = V_pos / vPerL (raw: × lScale), V in the same units.
 */
export function inRangeYield(o: { volUsdDay: number; feeRate: number; lpShare: number; incUsdDay: number; lActRaw: number; posUsd: number; P: number; w: number; quoteUsd: number; lScale: number }): { fee: number; inc: number; share: number; lRaw: number } {
  const Pa = o.P * (1 - o.w), Pb = o.P * (1 + o.w);
  const L = o.posUsd / o.quoteUsd / vPerL(o.P, Pa, Pb);
  const lRaw = L * o.lScale;
  const share = lRaw / (o.lActRaw + lRaw);
  return { fee: (o.volUsdDay * o.feeRate * o.lpShare * share) / o.posUsd, inc: (o.incUsdDay * share) / o.posUsd, share, lRaw };
}

/** P(BM with drift μ, variance σ² per unit time, started at 0, stays in (−a, b) up to T): eigen series. */
export function pStayEigen(a: number, b: number, sigma: number, T: number, mu = 0, nTerms = 400): number {
  const W = a + b;
  const x0 = a; // shift to (0, W)
  const s2 = sigma * sigma;
  const c = mu / s2;
  let sum = 0;
  for (let n = 1; n <= nTerms; n++) {
    const k = (n * Math.PI) / W;
    const integ = (k * (1 - (n % 2 === 0 ? 1 : -1) * Math.exp(c * W))) / (c * c + k * k);
    const term = (2 / W) * integ * Math.sin(k * x0) * Math.exp(-0.5 * s2 * k * k * T);
    sum += term;
    if (n > 20 && Math.abs(term) < 1e-14) break;
  }
  return Math.exp(-c * x0 - (mu * mu * T) / (2 * s2)) * sum;
}

/** Driftless P(stay in (−a, b) up to T) by the method of images (fast for small T). */
export function pStayImages(a: number, b: number, sigma: number, T: number, K = 6): number {
  const W = a + b;
  const s = sigma * Math.sqrt(T);
  let p = 0;
  for (let k = -K; k <= K; k++) {
    p += Phi((b - 2 * k * W) / s) - Phi((-a - 2 * k * W) / s) - Phi((-b + 2 * k * W) / s) + Phi((-a - 2 * b + 2 * k * W) / s);
  }
  return p;
}

/** Expected first exit time of (−a, b) for BM with drift μ, variance σ² (driftless: ab/σ²). */
export function expectedExitTime(a: number, b: number, sigma: number, mu = 0): number {
  const s2 = sigma * sigma;
  if (Math.abs(mu) < 1e-12 * s2) return (a * b) / s2;
  const sc = (x: number) => Math.exp((-2 * mu * x) / s2);
  const pb = (sc(0) - sc(-a)) / (sc(b) - sc(-a));
  return (b * pb - a * (1 - pb)) / mu;
}

/** Expected fraction of [0, T] a STATIC band (−a, b) in log price contains the free BM (drift μ). */
export function expectedTimeInRange(a: number, b: number, sigma: number, T: number, mu = 0, n = 400): number {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const t = ((i + 0.5) / n) * T;
    const sd = sigma * Math.sqrt(t);
    s += Phi((b - mu * t) / sd) - Phi((-a - mu * t) / sd);
  }
  return s / n;
}

/** Log-distances of a centred ±w band in P: a = −ln(1−w), b = ln(1+w). */
export const bandLogs = (w: number) => ({ a: -Math.log(1 - w), b: Math.log(1 + w) });

// ───────────── checks ─────────────
if (process.argv[1]?.endsWith('closed.ts')) {
  console.log('=== LVR multipliers (LVR/V per σ², centred ±w) ===');
  for (const w of [0.005, 0.01, 0.02, 0.05, 0.1]) console.log(`±${w * 100}%: exact ${fmt(lvrCentred(w), 3)}  ≈1/(4w) ${fmt(1 / (4 * w), 3)}`);

  console.log('\n=== P(stay) images vs eigen vs MC (GBM, driftless log and martingale drift μ = −σ²/2) ===');
  const R = rng(12345);
  for (const [w, sigDay, Tday] of [
    [0.01, 0.014, 0.25],
    [0.01, 0.014, 1],
    [0.02, 0.014, 1],
    [0.05, 0.04, 1],
    [0.01, 0.01, 7],
    [0.05, 0.014, 7],
  ] as const) {
    const { a, b } = bandLogs(w);
    const mu = -0.5 * sigDay * sigDay;
    const pe = pStayEigen(a, b, sigDay, Tday, 0);
    const pi = pStayImages(a, b, sigDay, Tday);
    const pem = pStayEigen(a, b, sigDay, Tday, mu);
    // MC: 20k paths, 1-minute steps
    const N = 20000, steps = Math.round(Tday * 1440), dt = Tday / steps;
    const sd = sigDay * Math.sqrt(dt);
    let stay = 0, exitT = 0, exits = 0, tir = 0;
    for (let p = 0; p < N; p++) {
      let x = 0, alive = true, inSteps = 0;
      for (let k = 0; k < steps; k++) {
        x += mu * dt + sd * R.normal();
        const inR = x > -a && x < b;
        if (inR) inSteps++;
        if (alive && !inR) {
          alive = false;
          exitT += (k + 1) * dt;
          exits++;
        }
      }
      if (alive) stay++;
      tir += inSteps / steps;
    }
    const eT = expectedExitTime(a, b, sigDay, mu);
    console.log(`±${w * 100}% σ=${sigDay * 100}%/d T=${Tday}d: P(stay) images ${fmt(pi, 4)} eigen ${fmt(pe, 4)} eigen(μ) ${fmt(pem, 4)} MC ${fmt(stay / N, 4)} | E[TIR] static closed ${fmt(expectedTimeInRange(a, b, sigDay, Tday, mu), 4)} MC ${fmt(tir / N, 4)} | E[τ] closed ${fmt(eT, 3)} d`);
  }
  // E[τ] check with long horizon
  {
    const w = 0.01, sig = 0.014;
    const { a, b } = bandLogs(w);
    const N = 20000, dt = 1 / 1440, sd = sig * Math.sqrt(dt);
    let s = 0;
    for (let p = 0; p < N; p++) {
      let x = 0, k = 0;
      while (x > -a && x < b) {
        x += -0.5 * sig * sig * dt + sd * R.normal();
        k++;
      }
      s += k * dt;
    }
    console.log(`E[τ] ±1% σ=1.4%/d: closed ${fmt(expectedExitTime(a, b, sig, -0.5 * sig * sig), 4)} d, MC (1-min steps) ${fmt(s / N, 4)} d (discrete monitoring overshoot)`);
  }

  console.log('\n=== LVR: closed-form expected loss of a static ±w band vs MC (GBM martingale, quote numeraire) ===');
  for (const [w, sig, T] of [
    [0.01, 0.014, 1],
    [0.02, 0.014, 1],
    [0.05, 0.04, 1],
    [0.02, 0.014, 7],
  ] as const) {
    const P0 = 1, Pa = 1 - w, Pb = 1 + w;
    const L = 1 / vPerL(P0, Pa, Pb);
    const x0 = L * (1 / Math.sqrt(P0) - 1 / Math.sqrt(Pb)), y0 = L * (Math.sqrt(P0) - Math.sqrt(Pa));
    // closed: E[∫ LVR dt] = ∫ E[σ²/4 · L√P · 1{in}] dt with lognormal P (numerical over t and P)
    let closed = 0;
    const nt = 200, nz = 400;
    for (let i = 0; i < nt; i++) {
      const t = ((i + 0.5) / nt) * T;
      const st = sig * Math.sqrt(t);
      let e = 0;
      for (let j = 0; j < nz; j++) {
        const z = -6 + (12 * (j + 0.5)) / nz;
        const P = P0 * Math.exp(-0.5 * st * st + st * z);
        if (P > Pa && P < Pb) e += (Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)) * (12 / nz) * 0.25 * sig * sig * L * Math.sqrt(P);
      }
      closed += e * (T / nt);
    }
    // MC
    const N = 200000;
    let m = 0;
    for (let p = 0; p < N; p++) {
      const z = R.normal();
      const st = sig * Math.sqrt(T);
      const P = P0 * Math.exp(-0.5 * st * st + st * z);
      m += L * vPerL(P, Pa, Pb) - (x0 * P + y0);
    }
    console.log(`±${w * 100}% σ=${sig * 100}%/d T=${T}d: E[V_T − HODL_T] MC ${fmt((m / N) * 1e4, 2)} bp vs −∫LVR closed ${fmt(-closed * 1e4, 2)} bp; in-range rate σ²/(4w)·T = ${fmt(-sig * sig * lvrCentred(w) * T * 1e4, 2)} bp`);
  }

  // ───────────── empirical: fresh ±w band exit times on DEV ─────────────
  console.log('\n=== Empirical first exit of fresh centred ±w bands (every hour on DEV, 5-min closes) vs E[τ] = ab/σ² ===');
  const db = openDb();
  const END = Math.floor(DEV_END / DAY) * DAY;
  for (const [k, pool, ws] of [
    ['R', 'v2:2', [0.005, 0.01, 0.02, 0.05]],
    ['S', 'v2:9', [0.02, 0.05, 0.1]],
  ] as const) {
    const P = ffill(loadGrid(db, pool, DEV_START, END).P);
    // σ estimates over DEV: 5-min RV and hourly RV
    let rv5 = 0, rv1h = 0;
    for (let i = 1; i < P.length; i++) rv5 += Math.log(P[i]! / P[i - 1]!) ** 2;
    for (let i = 12; i < P.length; i += 12) rv1h += Math.log(P[i]! / P[i - 12]!) ** 2;
    const days = P.length / 288;
    const s5 = Math.sqrt(rv5 / days), s1 = Math.sqrt(rv1h / days);
    for (const w of ws) {
      const { a, b } = bandLogs(w);
      const taus: number[] = [];
      for (let i0 = 0; i0 + 288 * 14 < P.length; i0 += 12) {
        const p0 = P[i0]!;
        let j = i0 + 1;
        while (j < P.length && Math.log(P[j]! / p0) > -a && Math.log(P[j]! / p0) < b) j++;
        if (j < P.length) taus.push((j - i0) / 288);
      }
      const med = Float64Array.from(taus).sort()[Math.floor(taus.length / 2)]!;
      console.log(`${k} ±${w * 100}%: empirical E[τ] ${fmt(mean(taus), 3)} d (median ${fmt(med, 3)}, n ${taus.length}) | ab/σ² with σ5m ${fmt(s5 * 100, 2)}%: ${fmt((a * b) / (s5 * s5), 3)} d, σ1h ${fmt(s1 * 100, 2)}%: ${fmt((a * b) / (s1 * s1), 3)} d`);
    }
  }
}
