#!/usr/bin/env node
/**
 * Generates SAMPLE fixture data for the web app, matching src/export/contract.ts (SITE_DATA_VERSION 1):
 *   app/fixtures/index.json         SiteIndex
 *   app/fixtures/runs/<runId>.json  RunDetail
 *
 * The headline numbers are taken from AGENT_RESULTS.md for flavour; the hourly paths, sessions and grades are
 * synthetic (seeded, deterministic). Real data comes from scripts/export-data.ts → app/data/.
 *
 *   node app/fixtures/make-fixtures.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const H = 3600;
const D = 86400;
const ts = (iso) => Math.floor(Date.parse(iso) / 1000);
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedOf = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
const gauss = (rand) => {
  const u = Math.max(rand(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
};
const pick = (rand, xs) => xs[Math.floor(rand() * xs.length) % xs.length];

// ───────────────────────────── windows / models ─────────────────────────────

const WINDOWS = [
  {
    key: 'h2_week_a',
    title: 'HOLDOUT-2 · week A',
    start: ts('2026-04-05T00:00:00Z'),
    end: ts('2026-04-12T00:00:00Z'),
    heldOut: true,
    description: 'Pre-registered held-out week (never used for tuning). Prompt and parameters frozen before the first LLM run.',
  },
  {
    key: 'h2_week_b',
    title: 'HOLDOUT-2 · week B',
    start: ts('2026-05-10T00:00:00Z'),
    end: ts('2026-05-17T00:00:00Z'),
    heldOut: true,
    description: 'Second pre-registered held-out week; same frozen configuration as week A.',
  },
  {
    key: 'holdout2',
    title: 'HOLDOUT-2 · full window',
    start: ts('2026-03-08T00:00:00Z'),
    end: ts('2026-06-05T00:00:00Z'),
    heldOut: true,
    description: '89-day held-out window (backward holdout); frozen engine configuration run once.',
  },
  {
    key: 'dev_week',
    title: 'Development week',
    start: ts('2026-11-18T00:00:00Z'),
    end: ts('2026-11-25T00:00:00Z'),
    heldOut: false,
    description: 'Development window: the prompt was tuned here (a sharp HBAR drawdown week).',
  },
];

const MODELS = [
  {
    id: 'engine-earn-1.1.0',
    label: 'Engine only (no LLM)',
    provider: 'liquidityos',
    decider: 'engine',
    priceInPerMTok: null,
    priceOutPerMTok: null,
    costNote: '$0 (no LLM)',
  },
  {
    id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    label: 'Nemotron 3.5 Super',
    provider: 'nvidia',
    decider: 'agent',
    priceInPerMTok: null,
    priceOutPerMTok: null,
    costNote: '$0 (NVIDIA trial credits)',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    provider: 'google',
    decider: 'agent',
    priceInPerMTok: 1.5,
    priceOutPerMTok: 6,
    costNote: '$0.58',
  },
];

// ───────────────────────────── run specs ─────────────────────────────
// excess / vsUnmanaged / vsFarmer / attribution / worst week from AGENT_RESULTS.md where available.

const NEM = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const GEM = 'gemini-4-hydrogen';
const ENG = 'engine-earn-1.1.0';

const RUNS = [
  // week A
  { runId: 'holdout2-engine-1.1-balanced-wA', window: 'h2_week_a', model: ENG, pass: 0, ex: 35.84, vsU: 11.66, vsF: 2.34, att: [4.69, 33.04, 0.17, 2.6], ww: 1.86, sessions: 32, executed: 2, fires: 1, runtime: 360 },
  { runId: 'holdout2-agent-gemini-4-hydrogen-wA', window: 'h2_week_a', model: GEM, pass: 0, ex: 37.01, vsU: 12.83, vsF: 3.52, att: [5.93, 33.32, 0.11, 2.87], ww: 1.92, sessions: 32, executed: 2, fires: 1, dev: [{ kind: 'different-target', exec: true, d7: 1.77, d1: 0.11 }], rej: 0, cost: 0.5382, tok: [312835, 7394, 180127], req: { failed: 2, retries: 3, unrecovered: 0 }, runtime: 600, prompt: '83550d8dcb76' },
  { runId: 'holdout2-agent-nvidia-nemotron-3.5-super-vl-120b-a12b-wA', window: 'h2_week_a', model: NEM, pass: 0, ex: 31.98, vsU: 7.8, vsF: -1.51, att: [4.38, 30.3, 0.18, 3.38], ww: 1.67, sessions: 33, executed: 3, fires: 1, dev: [{ kind: 'act-engine-hold', exec: true, d7: -3.82, d1: -2.27 }], rej: 1, rejCode: 'CITATION', cost: 0, tok: [176053, 186339, 555008], req: { failed: 7, retries: 11, unrecovered: 0 }, runtime: 1800, prompt: '83550d8dcb76' },
  { runId: 'holdout2-agent-nvidia-nemotron-3.5-super-vl-120b-a12b-wA-p1', window: 'h2_week_a', model: NEM, pass: 1, ex: 34.42, vsU: 10.24, vsF: 0.93, att: [4.61, 31.88, 0.17, 2.93], ww: 1.79, sessions: 33, executed: 2, fires: 1, dev: [], rej: 0, forced: [{ kind: 'fallback' }], cost: 0, tok: [168220, 171402, 538114], req: { failed: 6, retries: 9, unrecovered: 1 }, runtime: 1740, prompt: '83550d8dcb76' },
  // week B
  { runId: 'holdout2-engine-1.1-balanced-wB', window: 'h2_week_b', model: ENG, pass: 0, ex: 32.6, vsU: 3.62, vsF: 2.13, att: [4.48, 28.37, 0.16, 2.94], ww: 1.71, sessions: 30, executed: 1, fires: 1, runtime: 300 },
  { runId: 'holdout2-agent-gemini-4-hydrogen-wB', window: 'h2_week_b', model: GEM, pass: 0, ex: 22.26, vsU: -6.71, vsF: -8.21, att: [3.67, 22.7, 0.18, 6.36], ww: 1.2, sessions: 32, executed: 5, fires: 1, dev: [{ kind: 'act-engine-hold', exec: true, d7: -1.4, d1: -0.3 }, { kind: 'act-engine-hold', exec: true, d7: 0.9, d1: 0.12 }, { kind: 'act-engine-hold', exec: true, d7: -2.6, d1: -0.71 }, { kind: 'different-target', exec: true, d7: 0.89, d1: 0.02 }], rej: 1, rejCode: 'CITATION', cost: 0.5953, tok: [348485, 8292, 138221], req: { failed: 3, retries: 4, unrecovered: 0 }, runtime: 660, prompt: '83550d8dcb76' },
  { runId: 'holdout2-agent-gemini-4-hydrogen-wB-p1', window: 'h2_week_b', model: GEM, pass: 1, ex: 27.4, vsU: -1.57, vsF: -3.07, att: [4.02, 25.9, 0.17, 4.71], ww: 1.38, sessions: 31, executed: 3, fires: 1, dev: [{ kind: 'act-engine-hold', exec: true, d7: -0.8, d1: 0.05 }, { kind: 'hold-engine-act', exec: false, d7: 0, d1: 0 }], rej: 1, rejCode: 'RISK_BUDGET', cost: 0.5617, tok: [331902, 7911, 151020], req: { failed: 1, retries: 1, unrecovered: 0 }, runtime: 640, prompt: '83550d8dcb76' },
  { runId: 'holdout2-agent-nvidia-nemotron-3.5-super-vl-120b-a12b-wB', window: 'h2_week_b', model: NEM, pass: 0, ex: 32.6, vsU: 3.62, vsF: 2.13, att: [4.48, 28.37, 0.16, 2.94], ww: 1.71, sessions: 30, executed: 1, fires: 1, dev: [], rej: 0, cost: 0, tok: [111673, 139055, 355552], req: { failed: 4, retries: 5, unrecovered: 0 }, runtime: 1380, prompt: '83550d8dcb76' },
  // full holdout (engine only)
  { runId: 'holdout2-engine-1.1-balanced-full', window: 'holdout2', model: ENG, pass: 0, ex: 262.4, vsU: 132.42, vsF: -112.18, att: [41.7, 236.9, 2.31, 21.84], ww: 1.15, sessions: 384, executed: 11, fires: 14, runtime: 2580, blocked: 2 },
  // dev week
  { runId: 'agent-engine-dev_week', window: 'dev_week', model: ENG, pass: 0, ex: -101.55, vsU: 6.35, vsF: -129.69, att: [10.46, 17.1, 0.37, 6.65], ww: 5.08, sessions: 35, executed: 4, fires: 4, runtime: 300 },
  { runId: 'agent-nvidia-nemotron-3.5-super-vl-120b-a12b-dev_week', window: 'dev_week', model: NEM, pass: 0, ex: -98.46, vsU: 9.44, vsF: -126.6, att: [9.88, 16.2, 0.4, 5.92], ww: 4.93, sessions: 35, executed: 3, fires: 3, dev: [{ kind: 'hold-engine-act', exec: false, d7: 0, d1: 0 }], rej: 2, rejCode: 'RISK_BUDGET', forced: [{ kind: 'truncated' }], cost: 0, tok: [190410, 201877, 602311], req: { failed: 9, retries: 14, unrecovered: 1 }, runtime: 1920, prompt: '33a4337c' },
];

// farmer / static baselines per window (excess vs hold, worst week, attribution)
const BASE = {
  h2_week_a: { farmer: { ex: 33.49, ww: 1.74, att: [5.63, 29.49, 0.17, 2.62] }, unmanaged: { ex: 24.18, ww: 1.21, att: [25.28, 0, 0, 0] }, static: { ex: 17.79, ww: 0.96, att: [3.87, 13.86, 0.17, 1.35] } },
  h2_week_b: { farmer: { ex: 30.47, ww: 1.59, att: [4.72, 26.11, 0.17, 2.72] }, unmanaged: { ex: 28.97, ww: 1.45, att: [31.91, 0, 0, 0] }, static: { ex: 5.2, ww: 0.33, att: [0.56, 4.62, 0.16, 1.39] } },
  holdout2: { farmer: { ex: 374.58, ww: 0.29, att: [78.17, 387.1, 2.02, 58.96] }, unmanaged: { ex: 129.98, ww: 4.25, att: [233.08, 0, 0, 0] }, static: { ex: 6.86, ww: 0.04, att: [0.71, 4.49, 1.84, 1.41] } },
  dev_week: { farmer: { ex: 28.14, ww: -1.47, att: [6.64, 30.6, 0.14, 4.55] }, unmanaged: { ex: -107.9, ww: 5.39, att: [8.27, 0, 0, 0] }, static: { ex: 33.37, ww: -1.73, att: [6.5, 28.3, 0.14, 1.18] } },
};

// ───────────────────────────── price paths (shared per window) ─────────────────────────────

const pricePaths = new Map();
function pricePath(win) {
  if (pricePaths.has(win.key)) return pricePaths.get(win.key);
  const rand = mulberry32(seedOf(`price:${win.key}`));
  const n = Math.round((win.end - win.start) / H) + 1;
  const hb = [1];
  const sc = [1];
  const drift = win.key === 'dev_week' ? -0.0012 : 0.00004;
  let shockAt = Math.floor(n * (0.35 + rand() * 0.3));
  for (let i = 1; i < n; i++) {
    const z = gauss(rand);
    let dh = drift + 0.0055 * z;
    if (Math.abs(i - shockAt) < 3) dh += win.key === 'dev_week' ? -0.012 : 0.006 * (rand() < 0.5 ? -1 : 1);
    if (win.key === 'holdout2' && i % 600 === 0) shockAt = i + 5;
    const ds = 0.75 * dh + 0.0065 * gauss(rand);
    hb.push(hb[i - 1] * Math.exp(dh));
    sc.push(sc[i - 1] * Math.exp(ds));
  }
  const hold = hb.map((h, i) => 1000 + 750 * h + 250 * sc[i]);
  const t = Array.from({ length: n }, (_, i) => win.start + i * H);
  const out = { t, hb, sc, hold, n };
  pricePaths.set(win.key, out);
  return out;
}

/** Brownian bridge 0 → 0 over n points with per-step sd. */
function bridge(rand, n, sd) {
  const w = [0];
  for (let i = 1; i < n; i++) w.push(w[i - 1] + sd * gauss(rand));
  const last = w[n - 1];
  return w.map((x, i) => x - (last * i) / (n - 1));
}

/** A bridge on 6-hour knots, linearly interpolated (smooth, like accruals + slow price effects). */
function smoothBridge(rand, n, sd, every = 6) {
  const k = Math.max(2, Math.ceil((n - 1) / every) + 1);
  const knots = bridge(rand, k, sd * Math.sqrt(every));
  return Array.from({ length: n }, (_, i) => {
    const x = i / every;
    const a = Math.min(k - 1, Math.floor(x));
    const b = Math.min(k - 1, a + 1);
    const f = x - a;
    const v = knots[a] * (1 - f) + knots[b] * f;
    return i === n - 1 ? 0 : v;
  });
}

/** An excess path that ends at E: accrual after a deploy point + window-shared and own noise + an IL-like term. */
function excessPath(win, E, seed, { deploy = 0.06, own = 0.35, il = 0, shared = 1 } = {}) {
  const p = pricePath(win);
  const n = p.n;
  const rs = mulberry32(seedOf(`shared:${win.key}`));
  const ro = mulberry32(seedOf(seed));
  const scale = Math.max(3, Math.abs(E) * 0.03) * Math.sqrt(168 / n);
  const sb = smoothBridge(rs, n, scale * 0.45);
  const ob = smoothBridge(ro, n, scale * own * 0.45);
  const d = Math.floor(n * deploy);
  const ilRaw = p.hb.map((h) => -il * 2000 * (h - 1) ** 2);
  const ilEnd = ilRaw[n - 1];
  return Array.from({ length: n }, (_, i) => {
    const acc = i <= d ? 0 : (i - d) / (n - 1 - d);
    const ilv = ilRaw[i] - (ilEnd * i) / (n - 1);
    // dev week: price effect dominates (the pot follows the drawdown), not a linear accrual
    const shape = win.key === 'dev_week' ? (1 - p.hb[i]) / (1 - p.hb[n - 1] || 1) : acc;
    return E * shape + sb[i] * shared + ob[i] + ilv;
  });
}

// ───────────────────────────── sessions ─────────────────────────────

const TRIGGERS = ['LARGE_MOVE', 'SWITCH', 'RULE_EXPIRING', 'EPOCH_CHANGE', 'RULE_EXPIRED', 'OUT_OF_RANGE', 'MANDATE_DRIFT'];
const T = {
  p2narrow: 'SAUCE/HBAR V2 ±0.6% 10% + re-centre rule',
  p2: 'SAUCE/HBAR V2 ±1.2% 25% + re-centre rule',
  p2wide: 'SAUCE/HBAR V2 ±1.2% 20%',
  p9: 'USDC/HBAR V2 ±2.4% 50%',
  p9wide: 'USDC/HBAR V2 ±4.8% 40%',
  v156: 'SAUCE/HBAR V1 farm 25%',
  v160: 'USDC/HBAR V1 full range 30%',
  reserve: 'RESERVE (idle HBAR staked)',
  hold: 'hold',
};
const EXEC_TARGETS = [T.p2, T.p9, T.p2narrow, T.v160, T.p9wide, T.p2, T.v156];

const fmtPct = (x) => `${x.toFixed(1)}`;
function holdWhy(rand, trigger, pos) {
  const x = (rand() * 0.45 + 0.04).toFixed(2);
  switch (trigger) {
    case 'LARGE_MOVE':
      return `Large move: HBAR ${rand() < 0.5 ? '−' : '+'}${fmtPct(2 + rand() * 3)}% in 2 h; the ${pos === 'hold' ? 'idle pot is unaffected' : 'band still covers the price'} and re-centring costs $${(0.5 + rand()).toFixed(2)} vs $${(0.1 + rand() * 0.4).toFixed(2)} of expected extra fees — hold.`;
    case 'RULE_EXPIRING':
      return `Re-centre rule on SAUCE/HBAR V2 expires in 3 h; it fired once (+$${(0.2 + rand() * 0.5).toFixed(2)} vs hold) — let it renew, no new target.`;
    case 'EPOCH_CHANGE':
      return `LARI epoch changed: SAUCE/HBAR V2 weight ${Math.round(30 + rand() * 15)}% (was ${Math.round(30 + rand() * 15)}%); incentives still lead the menu — keep the current allocation.`;
    case 'RULE_EXPIRED':
      return `Rule expired without firing; evaluate_target shows renewing adds < $${x} — hold.`;
    case 'MANDATE_DRIFT':
      return `Mandate drift: USD share ${Math.round(56 + rand() * 3)}% (band 40–60%) after the HBAR move; still inside the band — hold, re-check next heartbeat.`;
    case 'OUT_OF_RANGE':
      return `Out of range for ${Math.round(1 + rand() * 3)} h; the standing re-centre rule handles it within its budget — hold.`;
    default:
      return pick(rand, [
        `Heartbeat. ${pos === 'hold' ? 'Pot idle' : pos.split(' + ')[0] + ' in range'}, LARI epoch unchanged; best engine variant beats HOLD by $${x} < max($0.50, 2 se) — hold.`,
        `Heartbeat. 6 h realized vol ${fmtPct(1.5 + rand() * 2)}%/day, below the 7-day forecast; fees accruing as simulated, no rule near expiry — hold.`,
        `Heartbeat. Mandate USD share ${Math.round(47 + rand() * 6)}% inside 50% ± 10%, SAUCE ${Math.round(12 + rand() * 10)}% ≤ 25%; nothing to fix — hold.`,
        `Heartbeat. evaluate_target on a wider band shows −$${x} vs the current position after re-entry costs — keep position.`,
      ]);
  }
}
const execWhy = (rand, target) =>
  `LARI on SAUCE/HBAR V2 at ${Math.round(35 + rand() * 15)}% APR vs ${Math.round(6 + rand() * 6)}% fee APR on USDC/HBAR V2; evaluate_target: +$${(2 + rand() * 4).toFixed(2)} mean over 7 d, worst week ${fmtPct(1 + rand() * 0.9)}% < 3% budget — deploy ${target}.`;
const engineWhy = (rand, target) =>
  target === 'hold'
    ? `Engine: HOLD — best variant ${pick(rand, ['SAUCE/HBAR V2 ±1.2%', 'USDC/HBAR V2 ±2.4%', 'SAUCE/HBAR V1 farm'])} beats HOLD by $${(rand() * 0.45).toFixed(2)} < max($0.50, 2 se).`
    : `Engine: PROPOSE ${target} — +$${(2 + rand() * 3).toFixed(2)} mean over 7 d (2 se $${(0.4 + rand() * 0.6).toFixed(2)}), worst week ${fmtPct(1 + rand() * 0.9)}% inside the 3% budget.`;

function makeSessions(spec, win, rand, isEngine) {
  const days = (win.end - win.start) / D;
  const hb = [];
  for (let h = 2; h < days * 24; h += 6) hb.push(win.start + h * H + Math.floor(rand() * 40) * 60);
  let items = hb.map((t) => ({ t, trigger: ['HEARTBEAT'] }));
  while (items.length > spec.sessions) items.splice(1 + Math.floor(rand() * (items.length - 2)), 1);
  while (items.length < spec.sessions) {
    const t = win.start + Math.floor((0.03 + rand() * 0.94) * (win.end - win.start));
    const trig = [pick(rand, TRIGGERS)];
    if (rand() < 0.15) trig.push('HEARTBEAT');
    items.push({ t, trigger: trig });
  }
  items.sort((a, b) => a.t - b.t);
  // the opening deployment is a SWITCH on the 2nd session
  items[1].trigger = ['SWITCH'];

  const n = items.length;
  const used = new Set();
  const spread = (k, from = 2) => {
    const out = [];
    for (let j = 0; j < k; j++) {
      let idx = Math.min(n - 2, Math.max(from, Math.floor(from + ((n - 2 - from) * (j + 0.5 + (rand() - 0.5) * 0.6)) / k)));
      while (used.has(idx) && idx < n - 2) idx++;
      while (used.has(idx) && idx > from) idx--;
      used.add(idx);
      out.push(idx);
    }
    return out;
  };
  used.add(1);
  const devs = spec.dev ?? [];
  const forced = spec.forced ?? [];
  const blockedN = spec.blocked ?? 0;
  const execDevN = devs.filter((d) => d.exec).length;
  const plainExec = Math.max(0, spec.executed - 1 - execDevN);
  const execIdx = [1, ...spread(plainExec, 3)];
  const devIdx = spread(devs.length, 4);
  const rejIdx = spread(spec.rej ?? 0, 3);
  const forcedIdx = spread(forced.length, 5);
  const blockedIdx = spread(blockedN, 6);

  let pos = 'hold';
  const sessions = items.map((it, i) => {
    const s = {
      t: it.t,
      trigger: it.trigger,
      decision: 'HOLD',
      executed: false,
      end: isEngine ? 'ENGINE' : 'ACCEPTED',
      chosen: 'hold',
      engine: 'hold',
      deviated: false,
      why: '',
      tools: isEngine ? 0 : rand() < 0.55 ? 0 : 1 + Math.floor(rand() * 2),
      requests: isEngine ? 0 : 1,
      rejected: 0,
      blockedBy: null,
      gradeD1Usd: 0,
      gradeD7Usd: 0,
    };
    if (!isEngine && s.tools > 0) s.requests = 1 + (rand() < 0.4 ? 1 : 0);
    s.why = isEngine ? engineWhy(rand, 'hold') : holdWhy(rand, it.trigger[0], pos);

    const execNow = (target) => {
      s.decision = 'PROPOSE';
      s.executed = true;
      s.chosen = target;
      s.engine = target;
      s.tools = isEngine ? 0 : 2 + Math.floor(rand() * 3);
      s.requests = isEngine ? 0 : s.tools + (rand() < 0.5 ? 1 : 0);
      s.why = isEngine ? engineWhy(rand, target) : execWhy(rand, target);
      s.gradeD1Usd = r2(0.1 + rand() * 1.2);
      s.gradeD7Usd = r2(0.8 + rand() * 4.5);
      pos = target;
    };

    if (execIdx.includes(i)) {
      const target = i === 1 ? (win.key === 'dev_week' ? T.p9 : T.p2) : EXEC_TARGETS[(i * 7) % EXEC_TARGETS.length];
      execNow(target);
      if (win.key === 'dev_week' && i !== 1) s.gradeD7Usd = r2(-2 - rand() * 6);
    }
    const dj = devIdx.indexOf(i);
    if (dj >= 0) {
      const dv = devs[dj];
      if (dv.kind === 'different-target') {
        execNow(T.p2wide);
        s.engine = T.p2narrow;
        s.why = `Engine picks ±0.6% at 10%; simulate_policy shows ±1.2% at 20% keeps ${Math.round(88 + rand() * 8)}% time-in-range vs ${Math.round(64 + rand() * 10)}% with a similar mean and fewer re-centres — choose ±1.2% 20%.`;
      } else if (dv.kind === 'act-engine-hold') {
        execNow(pick(rand, [T.v156, T.p9wide, T.v160]));
        s.engine = 'hold';
        s.why = `Engine holds, but vol_forecasts project a calm 24 h and ${s.chosen.split(' ').slice(0, 3).join(' ')} pays ${Math.round(18 + rand() * 20)}% APR; worst week stays at ${fmtPct(1.1 + rand() * 0.6)}% of NAV — move.`;
      } else {
        s.engine = T.p9;
        s.why = `Engine wants USDC/HBAR V2 ±2.4% 50%, but HBAR moved ${fmtPct(3 + rand() * 3)}% in 4 h and quick_check gives a ${Math.round(35 + rand() * 20)}% chance of exiting the band within 24 h — wait one heartbeat, hold.`;
        s.tools = 3;
        s.requests = 3;
      }
      s.deviated = true;
      s.gradeD1Usd = dv.d1;
      s.gradeD7Usd = dv.d7;
    }
    if (rejIdx.includes(i)) {
      const code = spec.rejCode ?? 'CITATION';
      if (s.decision === 'HOLD') execNow(pick(rand, [T.p2, T.p9]));
      s.rejected = 1;
      s.requests += 2;
      s.tools += 1;
      s.why =
        code === 'RISK_BUDGET'
          ? `First submission rejected (RISK_BUDGET: worst week ${fmtPct(3.2 + rand() * 0.6)}% > 3%); re-sized to ${Math.round(15 + rand() * 10)}% of NAV, worst week ${fmtPct(1.4 + rand() * 0.8)}% — resubmitted and accepted.`
          : `First submission rejected (CITATION: claim not backed by a tool result); re-ran evaluate_target and resubmitted citing it — accepted.`;
    }
    const fj = forcedIdx.indexOf(i);
    if (fj >= 0 && !isEngine) {
      const f = forced[fj];
      Object.assign(s, { decision: 'HOLD', executed: false, chosen: 'hold', deviated: false, gradeD1Usd: 0, gradeD7Usd: 0 });
      if (f.kind === 'truncated') {
        s.end = 'HOLD_TRUNCATED';
        s.requests = 7;
        s.tools = 6;
        s.why = 'Session hit its request cap before submitting a valid decision — forced HOLD (no action taken).';
      } else {
        s.end = 'HOLD_FALLBACK';
        s.requests = 1;
        s.tools = 0;
        s.why = 'LLM request failed after 3 retries (HTTP 503, model overloaded) — session fell back to HOLD.';
      }
    }
    if (blockedIdx.includes(i)) {
      s.decision = 'PROPOSE';
      s.executed = false;
      s.chosen = T.v156;
      s.engine = T.v156;
      s.blockedBy = 'MANDATE';
      s.why = 'Proposal blocked by the mandate gate: SAUCE share would reach 27% > 25% cap — held.';
      s.gradeD1Usd = 0;
      s.gradeD7Usd = 0;
    }
    if (isEngine) {
      s.engine = s.chosen;
      s.deviated = false;
    }
    // last day: day-7 grade not yet available, last session not graded at all
    if (it.t > win.end - 7 * D + 6 * D && i > n - 3) s.gradeD7Usd = null;
    if (i === n - 1) s.gradeD1Usd = null;
    return s;
  });
  return sessions;
}

// ───────────────────────────── build ─────────────────────────────

const strategyRows = (win, self, spec, label) => {
  const b = BASE[win.key];
  const row = (key, lab, description, ex, ww, att) => ({ key, label: lab, description, excessVsHoldUsd: ex, worstWeekPct: ww, feesUsd: att[0], incentivesUsd: att[1], stakingUsd: att[2], costsUsd: att[3] });
  return [
    row('agent', label, self, spec.ex, spec.ww, spec.att),
    row('hold', 'Hold (initial tokens)', 'The initial HBAR / USDC / SAUCE amounts held untouched.', 0, 0, [0, 0, 0, 0]),
    row('farmer', 'Naive farmer', 'Always in the incentive pool SAUCE/HBAR V2 at ±1% (25% of NAV), re-centring when out of range.', b.farmer.ex, b.farmer.ww, b.farmer.att),
    row('unmanaged', 'Unmanaged LP ±5%', 'A passive wide USDC/HBAR V2 position (±5%) never touched.', b.unmanaged.ex, b.unmanaged.ww, b.unmanaged.att),
    row('static_p2', 'Static SAUCE/HBAR V2 ±1%', 'Same incentive pool at ±1% (25%), never re-centred.', b.static.ex, b.static.ww, b.static.att),
  ];
};

function build() {
  const outRuns = join(HERE, 'runs');
  mkdirSync(outRuns, { recursive: true });
  const summaries = [];

  for (const spec of RUNS) {
    const win = WINDOWS.find((w) => w.key === spec.window);
    const model = MODELS.find((m) => m.id === spec.model);
    const isEngine = model.decider === 'engine';
    const rand = mulberry32(seedOf(spec.runId));
    const p = pricePath(win);
    const days = (win.end - win.start) / D;

    const selfEx = excessPath(win, spec.ex, `self:${spec.runId}`, { own: isEngine ? 0.15 : 0.35, il: 0.02 });
    const uEx = spec.ex - spec.vsU;
    const unmEx = excessPath(win, uEx, `unm:${win.key}`, { deploy: 0, own: 0.6, il: 0.18, shared: 0.4 });
    const farmEx = excessPath(win, BASE[win.key].farmer.ex, `farm:${win.key}`, { deploy: 0.01, own: 0.4 });
    const statEx = excessPath(win, BASE[win.key].static.ex, `stat:${win.key}`, { deploy: 0.01, own: 0.25, shared: 0.5 });

    const nav = p.hold.map((h, i) => r2(h + selfEx[i]));
    const unmanaged = p.hold.map((h, i) => r2(h + unmEx[i]));
    // a short gap in the unmanaged baseline (missing marks) to exercise null handling
    if (win.key === 'h2_week_b') for (let i = 40; i < 44; i++) unmanaged[i] = null;

    const dayT = [];
    const by = { agent: [], hold: [], farmer: [], unmanaged: [], static_p2: [] };
    for (let d = 1; d <= days; d++) {
      const i = Math.min(p.n - 1, d * 24);
      dayT.push(win.start + d * D);
      by.agent.push(r2(selfEx[i]));
      by.hold.push(0);
      by.farmer.push(r2(farmEx[i]));
      by.unmanaged.push(r2(unmEx[i]));
      by.static_p2.push(r2(statEx[i]));
    }
    // exact end values
    by.agent[by.agent.length - 1] = spec.ex;
    by.farmer[by.farmer.length - 1] = BASE[win.key].farmer.ex;
    by.unmanaged[by.unmanaged.length - 1] = r2(uEx);
    by.static_p2[by.static_p2.length - 1] = BASE[win.key].static.ex;
    nav[nav.length - 1] = r2(p.hold[p.n - 1] + spec.ex);

    const sessions = makeSessions(spec, win, rand, isEngine);
    const fires = [];
    for (let k = 0; k < spec.fires; k++) {
      const t = win.start + Math.floor(((k + 0.6) / (spec.fires + 0.2)) * (win.end - win.start)) + 1800;
      fires.push({ t, action: rand() < 0.9 ? 're-centre SAUCE/HBAR V2 ±1.2%' : 'exit SAUCE/HBAR V2', executed: true });
    }
    const switches = [
      ...sessions.filter((s) => s.executed).map((s) => ({ t: s.t + 120, kind: 'session', chosen: s.chosen, notionalUsd: r2(300 + rand() * 700) })),
      ...fires.map((f) => ({ t: f.t + 60, kind: 'rule', chosen: f.action, notionalUsd: r2(350 + rand() * 200) })),
    ].sort((a, b) => a.t - b.t);

    const poolShare =
      win.key === 'dev_week'
        ? { 'USDC/HBAR V2': 0.58, 'SAUCE/HBAR V2': 0.31, 'USDC/HBAR V1': 0.11 }
        : isEngine
          ? { 'SAUCE/HBAR V2': 0.71, 'USDC/HBAR V2': 0.21, 'USDC/HBAR V1': 0.08 }
          : { 'SAUCE/HBAR V2': r4(0.6 + rand() * 0.1), 'USDC/HBAR V2': r4(0.18 + rand() * 0.05), 'SAUCE/HBAR V1': r4(0.05 + rand() * 0.05) };
    const psum = Object.values(poolShare).reduce((a, b) => a + b, 0);
    if (psum < 1 && !('USDC/HBAR V1' in poolShare)) poolShare['USDC/HBAR V1'] = r4(1 - psum);

    const deviating = sessions.filter((s) => s.deviated).length;
    const requests = sessions.reduce((a, s) => a + s.requests, 0);
    const forcedHolds = sessions.filter((s) => s.blockedBy || s.end.startsWith('HOLD_')).length;
    const label = isEngine ? 'Engine earn-1.1.0 (decider engine)' : `LLM agent · ${model.label}`;
    const selfDesc = isEngine
      ? 'The deterministic earn-1.1.0 engine decides alone: max simulated 7-day mean inside the risk budget, if it beats HOLD by max($0.5, 2 se).'
      : `${model.label} decides via tools; the earn-1.1.0 engine validates every proposal (risk budget, mandate, policy, citations).`;

    const summary = {
      runId: spec.runId,
      kind: 'replay',
      decider: model.decider,
      model: model.id,
      provider: model.provider,
      window: win.key,
      start: win.start,
      end: win.end,
      days,
      pass: spec.pass,
      status: 'done',
      promptVersion: spec.prompt ?? null,
      appetite: 'balanced',
      riskBudgetPct: 3,
      navStartUsd: 2000,
      navEndUsd: nav[nav.length - 1],
      excessVsHoldUsd: spec.ex,
      excessVsUnmanagedUsd: spec.vsU,
      vsFarmerUsd: spec.vsF,
      worstWeekPct: spec.ww,
      attribution: { feesUsd: spec.att[0], incentivesUsd: spec.att[1], stakingUsd: spec.att[2], costsUsd: spec.att[3] },
      sessions: sessions.length,
      executed: sessions.filter((s) => s.executed).length,
      ruleFires: fires.length,
      deviating,
      agreeing: sessions.length - deviating,
      rejections: sessions.reduce((a, s) => a + s.rejected, 0),
      forcedHolds,
      llmCostUsd: spec.cost ?? 0,
      tokens: spec.tok ? { input: spec.tok[0], output: spec.tok[1], cacheRead: spec.tok[2] } : { input: 0, output: 0, cacheRead: 0 },
      requestStats: isEngine ? null : { requests, failedAttempts: spec.req.failed, retries: spec.req.retries, unrecovered: spec.req.unrecovered },
      runtimeSec: spec.runtime ?? null,
      file: `runs/${spec.runId}.json`,
    };
    const detail = {
      version: 1,
      summary,
      series: { t: p.t, nav, hold: p.hold.map(r2), unmanaged },
      strategies: strategyRows(win, selfDesc, spec, label),
      dailyCumulative: { t: dayT, byStrategy: by },
      sessions,
      fires,
      switches,
      poolShare,
      notes: [
        'REPLAY on one historical mainnet path with the live agent loop, no lookahead. Not profit, not a forecast.',
        win.heldOut ? 'Held-out window: never used to tune prompts or parameters.' : 'Development window: prompt fixes were allowed here.',
        'Owner co-sign above the autonomy cap is assumed granted in replay (counted).',
        'SAMPLE FIXTURE: synthetic paths and sessions around the reported totals.',
      ],
    };
    writeFileSync(join(outRuns, `${spec.runId}.json`), JSON.stringify(detail));
    summaries.push(summary);
  }

  // a live (testnet-mirrored) run
  const liveStart = ts('2026-12-01T00:00:00Z');
  const liveWin = { key: 'live', title: 'Live', start: liveStart, end: liveStart + 5 * D, heldOut: false };
  {
    const rand = mulberry32(seedOf('live'));
    const p = pricePath(liveWin);
    const ex = 14.62;
    BASE.live = { farmer: { ex: 12.1, ww: 0.8, att: [2.1, 11.6, 0.06, 1.66] }, unmanaged: { ex: 9.3, ww: 0.6, att: [9.3, 0, 0, 0] }, static: { ex: 4.1, ww: 0.2, att: [0.4, 3.9, 0.06, 0.26] } };
    const spec = { runId: 'live-testnet-gemini-2026-12', ex, vsU: 5.32, vsF: 2.52, att: [2.42, 13.1, 0.07, 1.04], ww: 0.94, sessions: 21, executed: 2, fires: 1, dev: [{ kind: 'act-engine-hold', exec: true, d7: null, d1: 0.41 }], rej: 1, rejCode: 'CITATION', cost: 0.41, tok: [221044, 5120, 98022], req: { failed: 1, retries: 1, unrecovered: 0 } };
    const selfEx = excessPath(liveWin, ex, 'self:live', { il: 0.02 });
    const unmEx = excessPath(liveWin, ex - spec.vsU, 'unm:live', { deploy: 0, own: 0.6, il: 0.18, shared: 0.4 });
    const nCut = Math.floor(p.n * 0.82); // still running: marks stop "now"
    const sessions = makeSessions(spec, { ...liveWin, end: liveStart + Math.floor(5 * 0.82 * D) }, rand, false).map((s) => ({ ...s, gradeD7Usd: null }));
    const summary = {
      runId: spec.runId,
      kind: 'live',
      decider: 'agent',
      model: GEM,
      provider: 'google',
      window: 'live',
      start: liveStart,
      end: p.t[nCut - 1],
      days: r2((p.t[nCut - 1] - liveStart) / D),
      pass: 0,
      status: 'running',
      promptVersion: '83550d8dcb76',
      appetite: 'balanced',
      riskBudgetPct: 3,
      navStartUsd: 2000,
      navEndUsd: r2(p.hold[nCut - 1] + selfEx[nCut - 1]),
      excessVsHoldUsd: r2(selfEx[nCut - 1]),
      excessVsUnmanagedUsd: r2(selfEx[nCut - 1] - unmEx[nCut - 1]),
      vsFarmerUsd: null,
      worstWeekPct: null,
      attribution: { feesUsd: 2.42, incentivesUsd: 13.1, stakingUsd: 0.07, costsUsd: 1.04 },
      sessions: sessions.length,
      executed: sessions.filter((s) => s.executed).length,
      ruleFires: 1,
      deviating: sessions.filter((s) => s.deviated).length,
      agreeing: sessions.filter((s) => !s.deviated).length,
      rejections: sessions.reduce((a, s) => a + s.rejected, 0),
      forcedHolds: sessions.filter((s) => s.blockedBy || s.end.startsWith('HOLD_')).length,
      llmCostUsd: 0.41,
      tokens: { input: 221044, output: 5120, cacheRead: 98022 },
      requestStats: { requests: sessions.reduce((a, s) => a + s.requests, 0), failedAttempts: 1, retries: 1, unrecovered: 0 },
      runtimeSec: null,
      file: `runs/${spec.runId}.json`,
    };
    const days = Math.floor(summary.days);
    const dayT = [];
    const by = { agent: [], hold: [], unmanaged: [] };
    for (let d = 1; d <= days; d++) {
      dayT.push(liveStart + d * D);
      by.agent.push(r2(selfEx[d * 24]));
      by.hold.push(0);
      by.unmanaged.push(r2(unmEx[d * 24]));
    }
    const detail = {
      version: 1,
      summary,
      series: { t: p.t.slice(0, nCut), nav: p.hold.slice(0, nCut).map((h, i) => r2(h + selfEx[i])), hold: p.hold.slice(0, nCut).map(r2), unmanaged: p.hold.slice(0, nCut).map((h, i) => r2(h + unmEx[i])) },
      strategies: [
        { key: 'agent', label: 'LLM agent · Gemini 4 Hydrogen (live)', description: 'Live agent on a $2,000 paper pot priced on mainnet; executed decisions mirrored on Hedera testnet.', excessVsHoldUsd: summary.excessVsHoldUsd, worstWeekPct: null, feesUsd: 2.42, incentivesUsd: 13.1, stakingUsd: 0.07, costsUsd: 1.04 },
        { key: 'hold', label: 'Hold (initial tokens)', description: 'The initial tokens held untouched.', excessVsHoldUsd: 0, worstWeekPct: 0, feesUsd: 0, incentivesUsd: 0, stakingUsd: 0, costsUsd: 0 },
        { key: 'unmanaged', label: 'Unmanaged LP ±5%', description: 'A passive wide USDC/HBAR V2 position.', excessVsHoldUsd: r2(unmEx[nCut - 1]), worstWeekPct: null, feesUsd: 6.1, incentivesUsd: 0, stakingUsd: 0, costsUsd: 0 },
      ],
      dailyCumulative: { t: dayT, byStrategy: by },
      sessions,
      fires: [{ t: liveStart + Math.floor(2.6 * D), action: 're-centre SAUCE/HBAR V2 ±1.2%', executed: true }],
      switches: sessions.filter((s) => s.executed).map((s) => ({ t: s.t + 120, kind: 'session', chosen: s.chosen, notionalUsd: r2(400 + rand() * 300) })),
      poolShare: { 'SAUCE/HBAR V2': 0.66, 'USDC/HBAR V2': 0.24, 'USDC/HBAR V1': 0.1 },
      notes: ['LIVE: paper NAV priced on mainnet; each executed decision mirrored as Hedera TESTNET transactions with an HCS receipt.', 'SAMPLE FIXTURE.'],
    };
    writeFileSync(join(outRuns, `${spec.runId}.json`), JSON.stringify(detail));
    summaries.push(summary);
  }

  const receipts = [];
  const base = ts('2026-12-01T03:12:00Z');
  const labels = ['PROPOSE SAUCE/HBAR V2 ±1.2% 25% + re-centre rule (executed)', 'RULE re-centre SAUCE/HBAR V2 ±1.2% (executed)', 'PROPOSE SAUCE/HBAR V1 farm 25% (executed)', 'HOLD (receipt only)', 'PROPOSE USDC/HBAR V2 ±2.4% 50% (executed)'];
  for (let k = 0; k < 5; k++) {
    const t = base + k * 19 * H + k * 731;
    receipts.push({
      seq: 41 + k,
      runId: 'live-testnet-gemini-2026-12',
      ts: t,
      label: labels[k],
      verified: k === 3 ? null : `${k === 4 ? 7 : 8}/8`,
      txIds: k === 3 ? [] : [`0.0.11735398@${t}.${String(120000000 + k * 7919).padStart(9, '0')}`, `0.0.11735398@${t + 3}.${String(500000000 + k * 104729).padStart(9, '0')}`],
    });
  }

  const index = {
    version: 1,
    generatedAt: '2026-12-06T06:00:00.000Z',
    gitCommit: 'fixture',
    title: 'LiquidityOS — autonomous liquidity agent on Hedera',
    disclaimer:
      'REPLAY numbers are simulated on historical Hedera mainnet data with the live agent loop and no lookahead; TESTNET numbers are real Hedera testnet transactions mirroring a $2,000 paper pot. None of these numbers are profit or a forecast. (Sample fixture data.)',
    windows: WINDOWS,
    models: MODELS,
    runs: summaries,
    live: {
      network: 'testnet',
      hotAccount: '0.0.11735398',
      treasuryAccount: '0.0.11735399',
      hcsTopic: '0.0.11735401',
      receipts: receipts.reverse(),
      explorerBase: 'https://hashscan.io/testnet',
    },
  };
  writeFileSync(join(HERE, 'index.json'), JSON.stringify(index, null, 1));
  console.log(`wrote ${summaries.length} runs + index.json to ${HERE}`);
}

build();
