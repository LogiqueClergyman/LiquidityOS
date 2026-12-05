/**
 * research/16 — library-free volatility models: GARCH(1,1) Gaussian QMLE with variance targeting (Nelder–Mead on a
 * reparametrization that enforces α, β ≥ 0, α + β < 1), and log-HAR-RV by OLS with the log-normal bias correction.
 */

export interface GarchParams {
  omega: number;
  alpha: number;
  beta: number;
}

const logistic = (x: number) => 1 / (1 + Math.exp(-x));
const logit = (p: number) => Math.log(p / (1 - p));
const PMAX = 0.9995; // persistence cap (half-life ≤ ~1386 steps)

/** Negative Gaussian quasi-log-likelihood (constants dropped) of zero-mean returns r with variance targeting. */
export function garchNll(r: ArrayLike<number>, alpha: number, beta: number, v: number): number {
  const omega = v * (1 - alpha - beta);
  let h = v;
  let nll = 0;
  for (let t = 0; t < r.length; t++) {
    const x = r[t] as number;
    nll += Math.log(h) + (x * x) / h;
    h = omega + alpha * x * x + beta * h;
    if (!(h > 0)) return Infinity;
  }
  return 0.5 * nll;
}

/** Nelder–Mead minimizer (n-dim), deterministic. */
export function nelderMead(f: (x: number[]) => number, x0: number[], step = 0.5, tol = 1e-9, maxIter = 600): { x: number[]; fx: number; iters: number } {
  const n = x0.length;
  let simplex: Array<{ x: number[]; f: number }> = [{ x: x0.slice(), f: f(x0) }];
  for (let i = 0; i < n; i++) {
    const x = x0.slice();
    x[i] = (x[i] as number) + step;
    simplex.push({ x, f: f(x) });
  }
  let it = 0;
  for (; it < maxIter; it++) {
    simplex.sort((a, b) => a.f - b.f);
    const best = simplex[0]!, worst = simplex[n]!;
    if (Math.abs(worst.f - best.f) <= tol * (Math.abs(best.f) + 1e-12)) break;
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += simplex[i]!.x[j]! / n;
    const at = (t: number) => c.map((cj, j) => cj + t * (worst.x[j]! - cj));
    const xr = at(-1), fr = f(xr);
    if (fr < best.f) {
      const xe = at(-2), fe = f(xe);
      simplex[n] = fe < fr ? { x: xe, f: fe } : { x: xr, f: fr };
    } else if (fr < simplex[n - 1]!.f) {
      simplex[n] = { x: xr, f: fr };
    } else {
      const xc = fr < worst.f ? at(-0.5) : at(0.5);
      const fc = f(xc);
      if (fc < Math.min(fr, worst.f)) simplex[n] = { x: xc, f: fc };
      else simplex = simplex.map((s, i) => (i === 0 ? s : { x: s.x.map((v, j) => best.x[j]! + 0.5 * (v - best.x[j]!)), f: NaN })).map((s) => (Number.isNaN(s.f) ? { x: s.x, f: f(s.x) } : s));
    }
  }
  simplex.sort((a, b) => a.f - b.f);
  return { x: simplex[0]!.x, fx: simplex[0]!.f, iters: it };
}

/**
 * Fit GARCH(1,1) to zero-mean returns (demeaned here) by QMLE with variance targeting ω = v(1 − α − β), v = sample
 * variance. θ = (logit(p/PMAX), logit(α/p)), p = α + β. Multi-start over p ∈ {0.80, 0.95, 0.99}, α/p ∈ {0.05, 0.2}.
 */
export function fitGarch(raw: ArrayLike<number>): GarchParams & { nll: number; v: number } {
  const n = raw.length;
  let m = 0;
  for (let i = 0; i < n; i++) m += raw[i] as number;
  m /= n;
  const r = new Float64Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) {
    r[i] = (raw[i] as number) - m;
    v += (r[i] as number) ** 2;
  }
  v /= n;
  const obj = (th: number[]) => {
    const p = PMAX * logistic(th[0]!);
    const alpha = p * logistic(th[1]!);
    return garchNll(r, alpha, p - alpha, v);
  };
  let best: { x: number[]; fx: number } | null = null;
  for (const p of [0.8, 0.95, 0.99]) {
    for (const a of [0.05, 0.2]) {
      const res = nelderMead(obj, [logit(p / PMAX), logit(a)]);
      if (!best || res.fx < best.fx) best = res;
    }
  }
  const p = PMAX * logistic(best!.x[0]!);
  const alpha = p * logistic(best!.x[1]!);
  return { omega: v * (1 - p), alpha, beta: p - alpha, nll: best!.fx, v };
}

/** Σ_{k=1..H} E[h_{t+k}] given h1 = h_{t+1}. */
export function garchForecast(g: GarchParams & { h1: number }, H: number): number {
  const p = g.alpha + g.beta;
  const v = g.omega / (1 - p);
  return H * v + (g.h1 - v) * ((1 - p ** H) / (1 - p));
}

export interface HarRow {
  x: number[];
  y: number;
}

/** OLS of y on [1, x] (normal equations, Gaussian elimination). Returns [β..., s²] (residual variance last). */
export function harFit(rows: HarRow[]): number[] {
  const k = rows[0]!.x.length + 1;
  const A = Array.from({ length: k }, () => new Array(k).fill(0));
  const b = new Array(k).fill(0);
  for (const { x, y } of rows) {
    const z = [1, ...x];
    for (let i = 0; i < k; i++) {
      b[i] += z[i]! * y;
      for (let j = 0; j < k; j++) A[i]![j] += z[i]! * z[j]!;
    }
  }
  for (let i = 0; i < k; i++) A[i]![i] += 1e-9; // ridge epsilon
  // solve
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < k; c++) {
    let p = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / M[c]![c]!;
      for (let j = c; j <= k; j++) M[r]![j] -= f * M[c]![j]!;
    }
  }
  const beta = M.map((row, i) => row[k]! / row[i]!);
  let ss = 0;
  for (const { x, y } of rows) {
    const yh = beta[0]! + x.reduce((a, xi, i) => a + xi * beta[i + 1]!, 0);
    ss += (y - yh) ** 2;
  }
  return [...beta, ss / Math.max(1, rows.length - k)];
}

/** E[RV per day] = exp(x·β + s²/2). */
export function harPredict(fit: number[], x: number[]): number {
  const k = x.length;
  const yh = fit[0]! + x.reduce((a, xi, i) => a + xi * fit[i + 1]!, 0);
  return Math.exp(yh + 0.5 * fit[k + 1]!);
}
