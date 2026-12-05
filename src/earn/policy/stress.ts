/**
 * Deterministic stress weeks for the weekly risk budget (research 16 §0 item 3, §6), evaluated with the same
 * accounting as simulate_policy (src/earn/policy/simulate.ts runVariant) on a single 7-day path:
 *   'trend-day'      — S +30% (HBAR vs USD) over 8 h while R (HBAR per SAUCE) falls 16.6% over the same 8 h, then flat;
 *   'worst-dev-week' — the realized relative path of S and R over DEV 2026-09-24 00:00 → 10-01 00:00 UTC
 *                      (168 hourly log returns, hard-coded below; source: the DEV PolicyHistory fixture
 *                      tests/agentic/fixtures/analysis-history-20261015.json, data ≥ the 2026-09-12 floor);
 *                      each hour is spread evenly over its 12 five-minute steps.
 * Volumes: the history mean 5-minute volume per pool (unscaled), constant over the week.
 */
import type { PolicyHistory } from '../../agentic/contract.ts';
import type { PoolKey } from '../contract.ts';
import { POOL_KEYS, STEPS_PER_DAY, type Paths7d } from './paths7d.ts';

export const STRESS_IDS = ['trend-day', 'worst-dev-week'] as const;
export type StressId = (typeof STRESS_IDS)[number];
export const STRESS_STEPS = 7 * STEPS_PER_DAY;

/** DEV 2026-09-24 → 10-01 hourly log returns of S (USD per HBAR). Week total ×1.159; 09-28 ×1.273. */
export const WORST_DEV_WEEK_HOURLY_S: readonly number[] = [
  -0.00576, -0.00308, 0.01282, -0.00085, 0.00413, 0.00335, 0.00154, -0.00047, -0.01696, -0.01036, 0.01046, -0.00463, 0.01203, 0.01869, 0.00216, -0.00497, 0.00957, -0.00577, 0.00775, -0.00538, 0.0032, 0.00969, -0.00884, 0.00072,
  0.00239, -0.00124, -0.00774, -0.00314, 0.00428, -0.00243, -0.00378, -0.00083, 0.00915, 0.00271, 0.00545, 0.01408, 0.00246, -0.00756, -0.00355, -0.00991, -0.00091, -0.00011, 0.01115, 0.00184, 0.00672, -0.00804, 0.01225, 0.00313,
  -0.00704, 0.00125, -0.00358, -0.00349, -0.00181, -0.00463, 0.0005, 0.00553, 0.00228, -0.00916, 0.00855, -0.00259, -0.00526, -0.00386, 0.00787, 0.01048, 0.00085, -0.01157, -0.00661, -0.00007, -0.01189, 0.007, 0.00197, 0.0041,
  -0.00752, 0.0029, 0.00139, 0.0012, -0.00723, 0.01069, 0.00725, 0.01171, -0.00158, -0.00431, -0.00095, -0.00188, 0.00044, -0.00575, -0.00767, -0.00143, 0.00182, 0.0042, 0.01163, -0.00019, -0.00466, 0.00397, -0.0067, 0.01679,
  0.00634, 0.00096, -0.01602, 0.00196, 0.00892, 0.01324, 0.00103, -0.00451, 0.10435, 0.03917, 0.03265, 0.01399, 0.01563, 0.00973, -0.02154, 0.06422, 0.00399, 0.02845, -0.01885, -0.04506, 0.01111, -0.01174, 0.01124, -0.00819,
  -0.00998, -0.00801, -0.01268, 0.00078, 0.01681, -0.00921, -0.01227, -0.00785, 0.00908, 0.00069, -0.00709, 0.00955, -0.03748, -0.00551, 0.00627, -0.01765, -0.06187, -0.01684, 0.01406, -0.00546, -0.00358, -0.00015, -0.00727, 0.003,
  -0.00815, 0.00229, 0.00196, 0.0121, -0.00832, 0.0073, 0.00373, 0.01239, 0.00048, -0.00114, 0.00447, 0.01943, 0.0027, -0.00877, -0.0036, 0.00553, -0.00172, -0.01425, 0.00527, 0.01237, 0.00269, -0.01757, -0.01289, -0.00537,
];

/** DEV 2026-09-24 → 10-01 hourly log returns of R (HBAR per SAUCE). Week total ×0.835; 09-28 ×0.847. */
export const WORST_DEV_WEEK_HOURLY_R: readonly number[] = [
  -0.01509, 0.00085, 0.00432, -0.0029, 0.00004, -0.00016, -0.00239, -0.00071, 0.00078, 0.0043, -0.0002, 0.00077, -0.00043, -0.00228, -0.00338, 0.00037, 0.00026, -0.00019, 0, 0, -0.00359, 0.00519, -0.00252, 0,
  0, -0.00024, -0.00053, 0, 0.00003, 0, 0, 0.00056, 0.00006, -0.00015, -0.00204, -0.00279, -0.0033, 0.00215, 0.00034, 0.00043, 0, -0.00004, -0.0006, 0.00012, -0.00388, 0.00022, 0, 0,
  0, 0.00113, 0.00044, 0, -0.0012, 0.00005, -0.00041, 0.00034, 0, 0.00004, -0.00012, 0.00026, 0.00009, -0.00015, 0, -0.00028, 0, -0.00094, 0.00007, 0.00004, 0.00087, 0.00079, 0, 0.00019,
  -0.00231, 0.00085, 0.00001, 0, 0, 0.00072, -0.00039, -0.00059, -0.00014, -0.00025, -0.0001, 0, -0.00007, 0.00035, 0, 0.002, -0.0001, -0.00016, -0.00033, -0.00013, -0.0013, 0, 0.0002, -0.00118,
  -0.00049, -0.00283, 0.00197, 0.00046, -0.00087, -0.0014, -0.00371, -0.00008, -0.02473, -0.01548, 0.00272, -0.02339, -0.00674, 0.00081, -0.00599, -0.02745, -0.06479, -0.00266, 0.00306, 0.00694, 0.00101, -0.00112, -0.00245, 0.00127,
  -0.0056, 0.00138, 0.00242, -0.00029, -0.00193, -0.00028, 0.00066, 0, 0.00151, 0.00132, -0.00001, 0.00044, 0.00284, 0.00252, 0.00182, 0.0004, 0.00975, -0.00326, 0.0012, 0.0028, 0.00015, 0.00059, 0.0021, 0.0015,
  0.00019, 0.00002, 0.00001, 0, 0.00234, 0, 0.00086, -0.0008, -0.005, 0, 0.00013, -0.00097, -0.00639, 0.00214, 0, -0.00001, -0.00001, 0.00003, 0.00079, -0.00045, -0.00136, -0.00006, 0.00085, 0.00014,
];

const TREND_STEPS = 96; // 8 h
const TREND_S = Math.log(1.3);
const TREND_R = Math.log(1 - 0.166);

/** Relative log paths (length STRESS_STEPS + 1, starting at 0) of a stress week. */
export function stressLogPath(id: StressId): { ls: Float64Array; lr: Float64Array } {
  const W = STRESS_STEPS + 1;
  const ls = new Float64Array(W);
  const lr = new Float64Array(W);
  if (id === 'trend-day') {
    for (let t = 1; t < W; t++) {
      const u = Math.min(1, t / TREND_STEPS);
      ls[t] = u * TREND_S;
      lr[t] = u * TREND_R;
    }
    return { ls, lr };
  }
  let s = 0;
  let r = 0;
  for (let t = 0; t < STRESS_STEPS; t++) {
    const h = Math.floor(t / 12);
    s += (WORST_DEV_WEEK_HOURLY_S[h] ?? 0) / 12;
    r += (WORST_DEV_WEEK_HOURLY_R[h] ?? 0) / 12;
    ls[t + 1] = s;
    lr[t + 1] = r;
  }
  return { ls, lr };
}

/** History mean 5-minute USD volume per pool. */
export function meanVolumes(h: PolicyHistory): Record<PoolKey, number> {
  const out = {} as Record<PoolKey, number>;
  for (const k of POOL_KEYS) {
    const v = h.vol[k] ?? [];
    let a = 0;
    let n = 0;
    for (const x of v) {
      if (Number.isFinite(x) && x > 0) a += x;
      n++;
    }
    out[k] = n > 0 ? a / n : 0;
  }
  return out;
}

/** A one-path, 7-day path set for a stress week at (S0, R0). */
export function stressPaths(id: StressId, S0: number, R0: number, h: PolicyHistory): Pick<Paths7d, 'N' | 'T' | 'S' | 'R' | 'idx' | 'volRows'> {
  const { ls, lr } = stressLogPath(id);
  const T = STRESS_STEPS;
  const S = new Float64Array(T + 1);
  const R = new Float64Array(T + 1);
  for (let t = 0; t <= T; t++) {
    S[t] = S0 * Math.exp(ls[t] as number);
    R[t] = R0 * Math.exp(lr[t] as number);
  }
  const idx = new Int32Array(T);
  for (let t = 0; t < T; t++) idx[t] = t;
  const mv = meanVolumes(h);
  const volRows = {} as Record<PoolKey, Float64Array>;
  for (const k of POOL_KEYS) volRows[k] = new Float64Array(T).fill(mv[k]);
  return { N: 1, T, S, R, idx, volRows };
}
