/**
 * Faithful per-swap LP scan (research/08 §2b). Holdout-safe: only swaps with ts ≥ 2026-09-05 are read.
 *   npx tsx scripts/research/pools08/faithful.ts 9 3 49 6 2 24 ...
 *
 * For every hour t0 in the window: open a fresh position worth $2,000 centred on the pool price
 * (±w in S, ticks rounded OUTWARD to the pool's tick spacing; also full range), hold 24 h, accrue fees on
 * every real swap whose post-swap tick is inside [tickLower, tickUpper):
 *     fee_i += amount_i_in · fee · lpShare · ℓraw / (L_swap + ℓraw)        (input token, raw units)
 * then compare the end value with holding the initial tokens (both valued at the end pool price).
 *
 * Orientation: S = quote per base in human units, quote = USDC if present, else WHBAR, else SAUCE.
 *   p_raw = (sqrtPriceX96/2^96)^2 = token1_raw/token0_raw
 *   quote = token0: S = 10^(dec1−dec0)/p_raw  (S falls as tick rises)
 *   quote = token1: S = p_raw·10^(dec0−dec1)  (S rises with tick)
 *   L_human (clmm.ts formulas in S) = L_raw / 10^((dec0+dec1)/2)  — orientation independent.
 * USD: quote USD price at window end (USDC = 1; HBAR from pool-9 HOUR closes; SAUCE via pool-2 HOUR × HBAR).
 * Output: data/cache/pools08/faithful.json (+ per-window rows in faithful-windows-<pool>.json)
 */
import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { liquidityForCapital, v2ValuePerL, amountsV2 } from '../../../src/engine/clmm.ts';
import { DAY, HOLDOUT_END, NOW, ROOT, fetchCandlesCached, iso, loadCandles, loadJson, mean, openCache, quantile, saveJson } from './lib08.ts';

const CAPITAL_USD = Number(process.env.CAPITAL_USD ?? 2000);
const COST_USD_PER_WINDOW = 0.25; // mint fee $0.05 + mint/exit gas ≈ 3.3 HBAR at mainnet prices (research/03 §10)
const WIDTHS = [0.001, 0.0025, 0.005, 0.01, 0.02, 0.05, 0.1, Infinity];
const HOUR = 3600;
const LN_B = Math.log(1.0001);
const Q96 = 2 ** 96;

const uni = loadJson<any>('universe.json', null);
const db = openCache();
const lastDay = Math.floor(NOW / DAY) * DAY;

interface PoolCfg {
  key: string;
  id: number;
  pair: string;
  dec0: number;
  dec1: number;
  sym0: string;
  sym1: string;
  quoteIs0: boolean;
  quoteSym: string;
  baseSym: string;
  fee: number;
  lpShare: number;
  spacing: number;
}

function cfgFor(id: number): PoolCfg {
  const u = uni.v2.find((r: any) => r.id === id);
  if (!u) throw new Error(`pool ${id} not in universe`);
  const a0 = u.tokenAIsToken0 !== false;
  const t0 = a0 ? u.tokenA : u.tokenB;
  const t1 = a0 ? u.tokenB : u.tokenA;
  const rank = (s: string) => (s === 'USDC' ? 3 : s === 'HBAR' || s === 'WHBAR' ? 2 : s === 'SAUCE' ? 1 : 0);
  const quoteIs0 = rank(t0.symbol) >= rank(t1.symbol);
  return {
    key: `v2:${id}`,
    id,
    pair: `${u.tokenA.symbol}/${u.tokenB.symbol}`,
    dec0: t0.decimals,
    dec1: t1.decimals,
    sym0: t0.symbol,
    sym1: t1.symbol,
    quoteIs0,
    quoteSym: quoteIs0 ? t0.symbol : t1.symbol,
    baseSym: quoteIs0 ? t1.symbol : t0.symbol,
    fee: u.fee,
    lpShare: u.lpShare,
    spacing: u.tickSpacing,
  };
}

interface Swaps {
  ts: Float64Array;
  tick: Int32Array;
  L: Float64Array;
  a0: Float64Array;
  a1: Float64Array;
  S: Float64Array;
}

function loadSwaps(cfg: PoolCfg): Swaps {
  let rows: Array<{ ts: number; amount0: string; amount1: string; sqrt_price_x96: string; liquidity: string; tick: number }>;
  const sql = 'SELECT ts, amount0, amount1, sqrt_price_x96, liquidity, tick FROM swaps WHERE pool = ? AND ts >= ? AND ts < ? ORDER BY ts, log_index';
  if (cfg.id === 9) {
    // Reuse the project's pool-9 swaps read-only (never written here).
    const main = new Database(resolve(ROOT, 'data/liquidityos.db'), { readonly: true, fileMustExist: true });
    rows = main.prepare(sql).all('v2:9', HOLDOUT_END, lastDay) as typeof rows;
    main.close();
  } else rows = db.prepare(sql).all(cfg.key, HOLDOUT_END, lastDay) as typeof rows;
  const n = rows.length;
  const s: Swaps = { ts: new Float64Array(n), tick: new Int32Array(n), L: new Float64Array(n), a0: new Float64Array(n), a1: new Float64Array(n), S: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    if (r.ts < HOLDOUT_END) throw new Error('holdout violation');
    s.ts[i] = r.ts;
    s.tick[i] = r.tick;
    s.L[i] = Number(r.liquidity);
    s.a0[i] = Number(r.amount0);
    s.a1[i] = Number(r.amount1);
    const sp = Number(BigInt(r.sqrt_price_x96)) / Q96;
    const p = sp * sp;
    s.S[i] = cfg.quoteIs0 ? 10 ** (cfg.dec1 - cfg.dec0) / p : p * 10 ** (cfg.dec0 - cfg.dec1);
  }
  return s;
}

/** Index of the last swap with ts <= t (or -1). */
function lastAtOrBefore(ts: Float64Array, t: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (ts[m]! <= t) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans;
}

function tickOfS(cfg: PoolCfg, S: number): number {
  return cfg.quoteIs0 ? Math.log(10 ** (cfg.dec1 - cfg.dec0) / S) / LN_B : Math.log(S * 10 ** (cfg.dec1 - cfg.dec0)) / LN_B;
}
function sOfTick(cfg: PoolCfg, t: number): number {
  return cfg.quoteIs0 ? 10 ** (cfg.dec1 - cfg.dec0) / Math.exp(t * LN_B) : Math.exp(t * LN_B) * 10 ** (cfg.dec0 - cfg.dec1);
}

/** LARI per-second token rates for a pool from the current epoch (epoch 80 weights × budget / 14 d). */
function lariRates(contractId: string): { sauce: number; hbar: number } {
  const ep = loadJson<any[]>('lari-current.json', [])[0];
  if (!ep) return { sauce: 0, hbar: 0 };
  const dur = ep.endTimestamp - ep.startTimestamp;
  let sauce = 0;
  let hbar = 0;
  for (const p of ep.inputsJson.pools) {
    if (p.contractId !== contractId) continue;
    if (p.currency === 'SAUCE') sauce += (ep.inputsJson.rewards.SAUCE * p.weight) / 100 / dur;
    if (p.currency === 'HBAR') hbar += (ep.inputsJson.rewards.HBAR * p.weight) / 100 / dur;
  }
  return { sauce, hbar };
}

let hbarUsdAtCache: ((t: number) => number) | null = null;
let sauceUsdAtCache: ((t: number) => number) | null = null;
async function hbarUsdAt(): Promise<(t: number) => number> {
  if (hbarUsdAtCache) return hbarUsdAtCache;
  await fetchCandlesCached(db, 'v2:9', HOLDOUT_END, lastDay, 'HOUR');
  const p9 = loadCandles(db, 'v2:9', 'HOUR', HOLDOUT_END, lastDay); // close = HBAR per USDC
  const m = new Map(p9.map((c) => [c.end_ts, 1 / c.close]));
  hbarUsdAtCache = (t: number) => {
    const h = Math.floor(t / HOUR) * HOUR;
    for (let k = 0; k < 48; k++) {
      const v = m.get(h - k * HOUR);
      if (v) return v;
    }
    throw new Error(`no HBAR price near ${iso(t)}`);
  };
  return hbarUsdAtCache;
}
async function sauceUsdAt(): Promise<(t: number) => number> {
  if (sauceUsdAtCache) return sauceUsdAtCache;
  const hb = await hbarUsdAt();
  await fetchCandlesCached(db, 'v2:2', HOLDOUT_END, lastDay, 'HOUR');
  const p2 = loadCandles(db, 'v2:2', 'HOUR', HOLDOUT_END, lastDay); // HBAR per SAUCE
  const m = new Map(p2.map((c) => [c.end_ts, c.close]));
  sauceUsdAtCache = (t: number) => {
    const h = Math.floor(t / HOUR) * HOUR;
    for (let k = 0; k < 48; k++) {
      const v = m.get(h - k * HOUR);
      if (v) return v * hb(t);
    }
    throw new Error(`no SAUCE price near ${iso(t)}`);
  };
  return sauceUsdAtCache;
}

/** Hourly USD price series of the quote token (close at hour end), from HOUR candles (≥ holdout only). */
async function quoteUsdSeries(cfg: PoolCfg): Promise<(t: number) => number> {
  if (cfg.quoteSym === 'USDC') return () => 1;
  if (cfg.quoteSym === 'HBAR' || cfg.quoteSym === 'WHBAR') return hbarUsdAt();
  if (cfg.quoteSym === 'SAUCE') return sauceUsdAt();
  await fetchCandlesCached(db, 'v2:9', HOLDOUT_END, lastDay, 'HOUR');
  const p9 = loadCandles(db, 'v2:9', 'HOUR', HOLDOUT_END, lastDay); // close = HBAR per USDC
  const hbar = new Map(p9.map((c) => [c.end_ts, 1 / c.close]));
  const hbarAt = (t: number) => {
    const h = Math.floor(t / HOUR) * HOUR;
    for (let k = 0; k < 48; k++) {
      const v = hbar.get(h - k * HOUR);
      if (v) return v;
    }
    throw new Error(`no HBAR price near ${iso(t)}`);
  };
  if (cfg.quoteSym === 'HBAR' || cfg.quoteSym === 'WHBAR') return hbarAt;
  if (cfg.quoteSym === 'SAUCE') {
    await fetchCandlesCached(db, 'v2:2', HOLDOUT_END, lastDay, 'HOUR');
    const p2 = loadCandles(db, 'v2:2', 'HOUR', HOLDOUT_END, lastDay); // tokenA SAUCE, tokenB HBAR → HBAR per SAUCE
    const sauce = new Map(p2.map((c) => [c.end_ts, c.close]));
    return (t: number) => {
      const h = Math.floor(t / HOUR) * HOUR;
      for (let k = 0; k < 48; k++) {
        const v = sauce.get(h - k * HOUR);
        if (v) return v * hbarAt(t);
      }
      throw new Error(`no SAUCE price near ${iso(t)}`);
    };
  }
  throw new Error(`no USD route for ${cfg.quoteSym}`);
}

interface WinRow {
  t0: number;
  w: number;
  relBp: number;
  feeBp: number;
  lariBp: number;
  relUsd: number;
  feeUsd: number;
  tir: number;
  rebalBp: number;
  swapsInWindow: number;
}

function cvar(sorted: number[], q = 0.05): number {
  const k = Math.max(1, Math.ceil(sorted.length * q));
  return mean(sorted.slice(0, k));
}

function bootstrapCi(rows: WinRow[], f: (r: WinRow) => number, reps = 1000): [number, number] {
  const byDay = new Map<number, number[]>();
  for (const r of rows) {
    const d = Math.floor(r.t0 / DAY);
    const a = byDay.get(d) ?? [];
    a.push(f(r));
    byDay.set(d, a);
  }
  const days = [...byDay.values()];
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const means: number[] = [];
  for (let k = 0; k < reps; k++) {
    let s = 0;
    let n = 0;
    for (let j = 0; j < days.length; j++) {
      const d = days[Math.floor(rnd() * days.length)]!;
      for (const x of d) {
        s += x;
        n++;
      }
    }
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  return [quantile(means, 0.05), quantile(means, 0.95)];
}

async function scanPool(id: number) {
  const cfg = cfgFor(id);
  const sw = loadSwaps(cfg);
  const usdAt = await quoteUsdSeries(cfg);
  const u = uni.v2.find((r: any) => r.id === cfg.id);
  const lr = lariRates(u.contractId);
  const sUsd = lr.sauce > 0 ? await sauceUsdAt() : () => 0;
  const hUsd = lr.hbar > 0 ? await hbarUsdAt() : () => 0;
  const scaleL = 10 ** ((cfg.dec0 + cfg.dec1) / 2);
  const k = cfg.fee * cfg.lpShare;
  const rows: WinRow[] = [];
  const first = sw.ts[0] ?? Infinity;
  for (let t0 = Math.ceil(Math.max(HOLDOUT_END + HOUR, first) / HOUR) * HOUR; t0 + DAY <= lastDay; t0 += HOUR) {
    const i0 = lastAtOrBefore(sw.ts, t0);
    if (i0 < 0) continue;
    const iEnd = lastAtOrBefore(sw.ts, t0 + DAY);
    const S0 = sw.S[i0]!;
    const Send = sw.S[iEnd]!;
    const q0 = usdAt(t0);
    const qEnd = usdAt(t0 + DAY);
    const V0 = CAPITAL_USD / q0; // in quote units
    const lariUsdPerSec = lr.sauce * sUsd(t0) + lr.hbar * hUsd(t0); // pool-level LARI rate, USD/s
    for (const w of WIDTHS) {
      let tl: number;
      let tu: number;
      let x0: number;
      let y0: number;
      let Lh: number;
      let Sa = 0;
      let Sb = Infinity;
      if (w === Infinity) {
        Lh = V0 / (2 * Math.sqrt(S0));
        x0 = Lh / Math.sqrt(S0);
        y0 = Lh * Math.sqrt(S0);
        tl = -Infinity;
        tu = Infinity;
      } else {
        const ta = tickOfS(cfg, S0 * (1 - w));
        const tb = tickOfS(cfg, S0 * (1 + w));
        const lo = Math.min(ta, tb);
        const hi = Math.max(ta, tb);
        tl = Math.floor(lo / cfg.spacing) * cfg.spacing;
        tu = Math.ceil(hi / cfg.spacing) * cfg.spacing;
        if (tu === tl) tu = tl + cfg.spacing;
        const s1 = sOfTick(cfg, tl);
        const s2 = sOfTick(cfg, tu);
        Sa = Math.min(s1, s2);
        Sb = Math.max(s1, s2);
        const pos = liquidityForCapital(S0, Sa, Sb, V0);
        Lh = pos.L;
        x0 = pos.x;
        y0 = pos.y;
      }
      const lraw = Lh * scaleL;
      let f0 = 0;
      let f1 = 0;
      let inT = 0;
      let lariUsd = 0;
      let prevT = t0;
      let prevTick = sw.tick[i0]!;
      let prevL = sw.L[i0]!;
      for (let i = i0 + 1; i <= iEnd; i++) {
        const tk = sw.tick[i]!;
        if (prevTick >= tl && prevTick < tu) {
          const dt = sw.ts[i]! - prevT;
          inT += dt;
          lariUsd += lariUsdPerSec * dt * (lraw / (Math.max(0, prevL) + lraw));
        }
        prevT = sw.ts[i]!;
        prevTick = tk;
        prevL = sw.L[i]!;
        if (tk >= tl && tk < tu) {
          const share = lraw / (Math.max(0, sw.L[i]!) + lraw);
          const a0 = sw.a0[i]!;
          const a1 = sw.a1[i]!;
          if (a0 > 0) f0 += a0 * k * share;
          if (a1 > 0) f1 += a1 * k * share;
        }
      }
      if (prevTick >= tl && prevTick < tu) {
        inT += t0 + DAY - prevT;
        lariUsd += lariUsdPerSec * (t0 + DAY - prevT) * (lraw / (Math.max(0, prevL) + lraw));
      }
      // fees → human base/quote
      const fee0h = f0 / 10 ** cfg.dec0;
      const fee1h = f1 / 10 ** cfg.dec1;
      const feeQuote = cfg.quoteIs0 ? fee0h + fee1h * Send : fee1h + fee0h * Send;
      let lpEnd: number;
      let xEnd: number;
      if (w === Infinity) {
        lpEnd = 2 * Lh * Math.sqrt(Send);
        xEnd = Lh / Math.sqrt(Send);
      } else {
        const a = amountsV2({ Sa, Sb, L: Lh }, Send);
        lpEnd = a.x * Send + a.y;
        xEnd = a.x;
      }
      const hodlEnd = x0 * Send + y0;
      const rel = lpEnd + feeQuote - hodlEnd;
      // rebalancing swap for the next fresh centred position of the same value: |base value held − base value needed| × fee
      const need = w === Infinity ? lpEnd / 2 : (() => {
        const ta = tickOfS(cfg, Send * (1 - w));
        const tb = tickOfS(cfg, Send * (1 + w));
        const lo = Math.floor(Math.min(ta, tb) / cfg.spacing) * cfg.spacing;
        const hi = Math.ceil(Math.max(ta, tb) / cfg.spacing) * cfg.spacing;
        const s1 = sOfTick(cfg, lo);
        const s2 = sOfTick(cfg, hi === lo ? lo + cfg.spacing : hi);
        const p = liquidityForCapital(Send, Math.min(s1, s2), Math.max(s1, s2), lpEnd);
        return p.x * Send;
      })();
      const rebal = Math.abs(xEnd * Send - need) * cfg.fee;
      rows.push({
        t0,
        w,
        relBp: (rel / V0) * 1e4,
        feeBp: (feeQuote / V0) * 1e4,
        lariBp: (lariUsd / CAPITAL_USD) * 1e4,
        relUsd: rel * qEnd,
        feeUsd: feeQuote * qEnd,
        tir: inT / DAY,
        rebalBp: (rebal / V0) * 1e4,
        swapsInWindow: iEnd - i0,
      });
    }
  }
  const summary = WIDTHS.map((w) => {
    const r = rows.filter((x) => x.w === w);
    const rel = r.map((x) => x.relBp).sort((a, b) => a - b);
    const costBp = (COST_USD_PER_WINDOW / CAPITAL_USD) * 1e4;
    const ci = bootstrapCi(r, (x) => x.relBp);
    return {
      w: w === Infinity ? 'full' : w,
      windows: r.length,
      meanRelBp: mean(rel),
      ci90RelBp: ci,
      medianRelBp: quantile(rel, 0.5),
      posShare: rel.filter((x) => x > 0).length / rel.length,
      cvar5RelBp: cvar(rel),
      meanFeeBp: mean(r.map((x) => x.feeBp)),
      meanLariBp: mean(r.map((x) => x.lariBp)),
      meanRelPlusLariBp: mean(r.map((x) => x.relBp + x.lariBp)),
      ci90RelPlusLariBp: bootstrapCi(r, (x) => x.relBp + x.lariBp),
      posSharePlusLari: r.filter((x) => x.relBp + x.lariBp > 0).length / r.length,
      medianRelPlusLariBp: quantile(r.map((x) => x.relBp + x.lariBp).sort((a, b) => a - b), 0.5),
      cvar5RelPlusLariBp: cvar(r.map((x) => x.relBp + x.lariBp).sort((a, b) => a - b)),
      meanIlBp: mean(r.map((x) => x.relBp - x.feeBp)),
      meanTir: mean(r.map((x) => x.tir)),
      meanRelUsd: mean(r.map((x) => x.relUsd)),
      meanFeeUsd: mean(r.map((x) => x.feeUsd)),
      meanRebalBp: mean(r.map((x) => x.rebalBp)),
      meanNetBp: mean(rel) - costBp,
      meanNetInclRebalBp: mean(rel) - costBp - mean(r.map((x) => x.rebalBp)),
      meanNetInclRebalPlusLariBp: mean(rel) - costBp - mean(r.map((x) => x.rebalBp)) + mean(r.map((x) => x.lariBp)),
      posShareNet: rel.filter((x) => x - costBp > 0).length / rel.length,
    };
  });
  return { cfg, swaps: sw.ts.length, firstSwap: sw.ts.length ? iso(Math.floor(sw.ts[0]!)) : null, lastSwap: sw.ts.length ? iso(Math.floor(sw.ts[sw.ts.length - 1]!)) : null, summary, rows };
}

async function main() {
  const ids = process.argv.slice(2).map(Number);
  const outName = CAPITAL_USD === 2000 ? 'faithful.json' : `faithful-cap${CAPITAL_USD}.json`;
  const prev = loadJson<any>(outName, { pools: {} });
  for (const id of ids) {
    const t = Date.now();
    const r = await scanPool(id);
    prev.pools[r.cfg.key] = { cfg: r.cfg, swaps: r.swaps, firstSwap: r.firstSwap, lastSwap: r.lastSwap, capitalUsd: CAPITAL_USD, costUsdPerWindow: COST_USD_PER_WINDOW, window: [iso(HOLDOUT_END), iso(lastDay)], summary: r.summary };
    if (CAPITAL_USD === 2000) saveJson(`faithful-windows-v2-${id}.json`, r.rows);
    console.log(`\n${r.cfg.key} ${r.cfg.pair} (quote ${r.cfg.quoteSym}, fee ${r.cfg.fee}, lp ${r.cfg.lpShare.toFixed(3)}, spacing ${r.cfg.spacing}) swaps ${r.swaps} ${r.firstSwap}..${r.lastSwap} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    console.log(`LARI rates (epoch-80): ${JSON.stringify(lariRates(uni.v2.find((x: any) => x.id === r.cfg.id).contractId))} tokens/s`);
    console.log('w        n    mean   [ci90]          median  pos%   CVaR5   fee    IL     TIR   $mean  $fee  rebal  net   | lari  rel+lari [ci90]   pos%');
    for (const s of r.summary) {
      console.log(
        `${String(s.w).padEnd(7)} ${String(s.windows).padStart(5)} ${s.meanRelBp.toFixed(2).padStart(7)} [${s.ci90RelBp[0].toFixed(1)},${s.ci90RelBp[1].toFixed(1)}] ${s.medianRelBp.toFixed(2).padStart(7)} ${(s.posShare * 100).toFixed(0).padStart(4)} ${s.cvar5RelBp.toFixed(1).padStart(7)} ${s.meanFeeBp.toFixed(2).padStart(6)} ${s.meanIlBp.toFixed(2).padStart(6)} ${s.meanTir.toFixed(2)} ${s.meanRelUsd.toFixed(2).padStart(6)} ${s.meanFeeUsd.toFixed(2).padStart(5)} ${s.meanRebalBp.toFixed(2).padStart(5)} ${s.meanNetInclRebalBp.toFixed(2).padStart(6)} | ${s.meanLariBp.toFixed(2).padStart(5)} ${s.meanRelPlusLariBp.toFixed(2).padStart(7)} [${s.ci90RelPlusLariBp[0].toFixed(1)},${s.ci90RelPlusLariBp[1].toFixed(1)}] ${(s.posSharePlusLari * 100).toFixed(0)}`,
      );
    }
  }
  prev.generatedAt = iso(NOW);
  saveJson(outName, prev);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
