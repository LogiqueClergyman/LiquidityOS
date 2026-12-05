/**
 * Diagnostic (DEV data only): why does the frozen earning engine not (re-)enter pool 2?
 * From an idle 50/50 pot (D1 exited, HBAR staked) at one hour per day in TUNE + VALIDATE, evaluate
 * with the frozen params and print the pool-2 entry candidates' mean, CVaR5, penalty and components
 * against HOLD and the buffer. Also: the same with lambda = 0 and with incentiveHaircut = 0.
 *   npx tsx scripts/diag-earn-entry.ts
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { initialPosition } from '../src/book/ledger.ts';
import type { EarnParams, PortfolioState } from '../src/earn/contract.ts';
import { evaluatePortfolio } from '../src/earn/evaluate.ts';
import { holdingsOf, portfolioFromBook } from '../src/earn/portfolio.ts';
import { HistoricalPortfolioSource } from '../src/earn/source.ts';

const DEV_FLOOR = Date.UTC(2026, 8, 5) / 1000; // 2026-09-05: never read holdout data
const START = Date.UTC(2026, 8, 12, 12) / 1000;
const END = Date.UTC(2026, 11, 4, 12) / 1000;

const frozen = JSON.parse(readFileSync('config/frozen-earn-params.json', 'utf8')) as { params: EarnParams };
const db = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
const src = new HistoricalPortfolioSource(db, { minDataTs: DEV_FLOOR, now: END + 3600 });

function idlePot(t: number, S: number, R: number): PortfolioState {
  const d1 = portfolioFromBook(initialPosition(S, t), true);
  const h = holdingsOf(d1, S, R);
  return { ts: t, idle: { USDC: h.USDC, HBAR: h.HBAR, SAUCE: 0 }, positions: [], accrued: { USDC: 0, HBAR: 0, SAUCE: 0 }, costsUsd: 0, stakeIdleHbar: true };
}

const variants: Array<[string, EarnParams]> = [
  ['frozen', frozen.params],
  ['lambda0', { ...frozen.params, base: { ...frozen.params.base, lambda: 0 } }],
  ['haircut0', { ...frozen.params, incentiveHaircut: 0 }],
];
const IDS = ['HOLD+P2_W1_F25', 'HOLD+P2_W2_F25', 'HOLD+P2_W5_F25', 'HOLD+V156_F25'];
const agg: Record<string, { n: number; switchToP2: number; mean: Record<string, number>; cvar: Record<string, number>; inc: Record<string, number>; fees: Record<string, number>; price: Record<string, number>; edge: Record<string, number> }> = {};

for (let t = START; t <= END; t += 86_400) {
  src.setNow(t);
  let m;
  try {
    m = src.portfolioMarketSync(t);
  } catch (e) {
    console.log(new Date(t * 1000).toISOString(), 'skip', (e as Error).message.slice(0, 80));
    continue;
  }
  const pot = idlePot(t, m.base.S, m.R);
  for (const [name, params] of variants) {
    const ev = evaluatePortfolio(pot, m, params);
    const a = (agg[name] ??= { n: 0, switchToP2: 0, mean: {}, cvar: {}, inc: {}, fees: {}, price: {}, edge: {} });
    a.n += 1;
    if (ev.recommendation === 'SWITCH' && /P2_|V156/.test(ev.bestId)) a.switchToP2 += 1;
    const hold = ev.scores.find((s) => s.candidateId === ev.holdId);
    for (const id of IDS) {
      const s = ev.scores.find((x) => x.candidateId === id);
      if (!s || !s.feasible) continue;
      a.mean[id] = (a.mean[id] ?? 0) + s.meanRelPnlUsd;
      a.cvar[id] = (a.cvar[id] ?? 0) + s.cvar5RelPnlUsd;
      a.inc[id] = (a.inc[id] ?? 0) + (s.components?.incentivesUsd ?? 0);
      a.fees[id] = (a.fees[id] ?? 0) + (s.components?.feesUsd ?? 0);
      a.price[id] = (a.price[id] ?? 0) + (s.components?.priceEffectUsd ?? 0);
      a.edge[id] = (a.edge[id] ?? 0) + (s.score - (hold?.score ?? 0) - ev.bufferUsd);
    }
  }
}

for (const [name, a] of Object.entries(agg)) {
  console.log(`\n== ${name}: ${a.n} daily samples (idle 50/50 pot, $2,000), engine picked a SAUCE-family entry ${a.switchToP2} times`);
  console.log('candidate          mean$   CVaR5$  incent$   fees$  priceEff$  score-hold-buffer$');
  for (const id of IDS) {
    if (a.mean[id] === undefined) continue;
    const f = (x: number | undefined) => ((x ?? 0) / a.n).toFixed(2).padStart(8);
    console.log(`${id.padEnd(17)}${f(a.mean[id])}${f(a.cvar[id])}${f(a.inc[id])}${f(a.fees[id])}${f(a.price[id])}${f(a.edge[id])}`);
  }
}
