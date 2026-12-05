/**
 * research/16 §4 — backtest_rule prototype: run several pool-2 management rules over REAL data with the EXISTING earning
 * ledger (accruePortfolioLedgerDetailed / applyPortfolioTarget / engine targets via earnTargetById), one shared realized
 * fetch per 5-minute interval, no lookahead (the rule sees only the price at the interval end). Rolling 7-day windows
 * (daily starts) on DEV; also the matching simulate_policy forecasts at each start (rule ranking check).
 *   npx tsx scripts/research/quant16/backtest.ts <firstIdx> <lastIdx>
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_PARAMS } from '../../../src/engine/evaluate.ts';
import type { EarnParams, V2Position } from '../../../src/earn/contract.ts';
import { DEFAULT_EARN_PARAMS } from '../../../src/earn/evaluate.ts';
import { accruePortfolioLedgerDetailed, applyPortfolioTarget, initPortfolioLedger, markPortfolioLedger, withPortfolioMarket, type PortfolioLedgerState } from '../../../src/earn/ledger.ts';
import { HistoricalPortfolioSource } from '../../../src/earn/source.ts';
import { v2ActiveAt } from '../../../src/earn/valuation.ts';
import { EARN_BASELINE_SOURCE_OPTIONS, PERMISSIVE_MANDATE, earnTargetById, seedV2State } from '../../../src/replay/baselines-earn.ts';
import { buildInputs } from './inputs.ts';
import { DAY, DEV_END, DEV_START, TUNE_START, cvar, fmt, mean, openDb, rng } from './lib.ts';
import { makePaths, runRule, type Rule } from './sim.ts';

export interface BtRule {
  name: string;
  w: number;
  kind: 'static' | 'recentre';
  checkSec?: number; // default 300
  delaySec?: number; // re-centre only after being out of range this long
  thresholdPct?: number; // re-centre only when beyond the band by this much
}
export const BT_RULES: BtRule[] = [
  { name: 'farmer_w1', w: 0.01, kind: 'recentre' },
  { name: 'farmer_w0.5', w: 0.005, kind: 'recentre' },
  { name: 'farmer_w2', w: 0.02, kind: 'recentre' },
  { name: 'w1_delay1h', w: 0.01, kind: 'recentre', delaySec: 3600 },
  { name: 'w1_thr0.5', w: 0.01, kind: 'recentre', thresholdPct: 0.005 },
  { name: 'w1_check1h', w: 0.01, kind: 'recentre', checkSec: 3600 },
  { name: 'static_w1', w: 0.01, kind: 'static' },
  { name: 'static_w5', w: 0.05, kind: 'static' },
];
const F = 0.25;
const wid = (w: number) => String(Number((w * 100).toFixed(4)));
const params = (w: number): EarnParams => ({
  ...DEFAULT_EARN_PARAMS,
  base: { ...DEFAULT_PARAMS, widths: [0.05], deployFractions: [1], reserveFloorUsd: 0 },
  p2Widths: [w],
  shDeployFractions: [F],
  includeV156: false,
  stakeIdleHbar: true,
  mandate: { ...PERMISSIVE_MANDATE },
});

const first = Number(process.argv[2] ?? 0), last = Number(process.argv[3] ?? 0);
if (process.argv[1]?.endsWith('backtest.ts')) {
  mkdirSync('data/cache/quant16', { recursive: true });
  const out = `data/cache/quant16/backtest-${first}-${last}.jsonl`;
  writeFileSync(out, '');
  const db = openDb();
  for (let k = first; k <= last; k++) {
    const start = TUNE_START + k * DAY, end = start + 7 * DAY;
    if (end > DEV_END) break;
    const source = new HistoricalPortfolioSource(db, { ...EARN_BASELINE_SOURCE_OPTIONS, minDataTs: DEV_START, now: start });
    const t0 = performance.now();
    source.setNow(start);
    const { S: S0, R: R0 } = source.pricesAtSync(start);
    const m0 = source.portfolioMarketSync(start);
    let l0 = initPortfolioLedger(S0, R0, start, { navUsd: 2000, widthPct: 0.05, v1PoolLraw: m0.base.v1.poolLraw, stakeIdleHbar: true });
    l0 = withPortfolioMarket(l0, m0);
    l0 = seedV2State(l0, source, start, 86_400);
    const st = BT_RULES.map((r) => {
      const tgt = earnTargetById(l0.book, m0, `RESERVE+P2_W${wid(r.w)}_F${Math.round(F * 100)}`, params(r.w));
      if (!tgt.feasible) throw new Error(`entry infeasible ${r.name}`);
      return { r, ledger: applyPortfolioTarget(l0, tgt.state, start) as PortfolioLedgerState, outSince: -1, rc: 0, costs: tgt.costUsd };
    });
    let lastRefresh = start;
    for (let t = start; t < end; t += 300) {
      const t1 = t + 300;
      source.setNow(t1);
      const rm = source.realizedBetweenSync(t, t1);
      for (const s of st) s.ledger = accruePortfolioLedgerDetailed(s.ledger, rm).ledger;
      let mkt: ReturnType<typeof source.portfolioMarketSync> | undefined;
      const market = () => (mkt ??= source.portfolioMarketSync(t1));
      if (t1 < end && t1 - lastRefresh >= 3600) {
        lastRefresh = t1;
        for (const s of st) s.ledger = withPortfolioMarket(s.ledger, market());
      }
      if (t1 >= end) continue;
      for (const s of st) {
        if (s.r.kind !== 'recentre') continue;
        if (((t1 - start) % (s.r.checkSec ?? 300)) !== 0) continue;
        const pos = s.ledger.book.positions.find((p) => p.pool === 'v2:2' && p.kind === 'V2' && p.L > 0) as V2Position | undefined;
        if (!pos) continue;
        const R = rm.R_end;
        const th = s.r.thresholdPct ?? 0;
        const beyond = th > 0 ? R < pos.Pa * (1 - th) || R > pos.Pb * (1 + th) : !v2ActiveAt(pos, R);
        if (!beyond) {
          s.outSince = -1;
          continue;
        }
        if (s.outSince < 0) s.outSince = t1;
        if (t1 - s.outSince < (s.r.delaySec ?? 0)) continue;
        const tgt = earnTargetById(s.ledger.book, market(), `HOLD+P2_W${wid(s.r.w)}_F${Math.round(F * 100)}`, params(s.r.w));
        if (!tgt.feasible) continue;
        s.ledger = applyPortfolioTarget(s.ledger, tgt.state, t1);
        s.rc++;
        s.costs += tgt.costUsd;
        s.outSince = -1;
      }
    }
    const { S: S1, R: R1 } = source.pricesAtSync(end);
    const rec: Record<string, unknown> = { k, start, ms: performance.now() - t0 };
    for (const s of st) {
      const m = markPortfolioLedger(s.ledger, S1, R1, end);
      rec[s.r.name] = { excess: m.navUsd - m.holdNavUsd, rc: s.rc, costs: s.costs };
    }
    // simulate_policy forecasts at the same start (30-day history, daily stationary blocks, jump overlay)
    const b = buildInputs(db, start, { histDays: 30, sigma: 'ewma3d', restUsdc: 1000, restHbar: 500 / S0, horizonSteps: 2016 });
    const ps = makePaths(b.inp, { T: 2016, N: 2000, blockLen: 288, stationary: true, rng: rng(9000 + k), jump: { perStep: 1 / 90 / 288, size: 0.16, negativeOnly: false } });
    for (const r of BT_RULES) {
      const rule: Rule = { name: r.name, kind: r.kind, widthPct: r.w, fraction: F, checkSteps: (r.checkSec ?? 300) / 300, delaySteps: (r.delaySec ?? 0) / 300, thresholdPct: r.thresholdPct ?? 0 };
      const res = runRule(b.inp, ps, rule);
      (rec[r.name] as Record<string, number>).simMean = mean(res.excess);
      (rec[r.name] as Record<string, number>).simCvar = cvar(res.excess);
      (rec[r.name] as Record<string, number>).simRc = res.recentres;
    }
    appendFileSync(out, JSON.stringify(rec) + '\n');
    console.log(`${k} ${new Date(start * 1000).toISOString().slice(0, 10)} ${fmt((rec.ms as number) / 1000, 1)}s ` + BT_RULES.map((r) => `${r.name} ${fmt((rec[r.name] as { excess: number }).excess, 1)}`).join(' '));
  }
}
