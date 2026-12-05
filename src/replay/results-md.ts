/**
 * REPLAY_RESULTS.md: an honest summary of the walk-forward replay, generated from the stored run reports,
 * data/replay/tune.json and config/frozen-params.json. Every number is REPLAY (simulated on historical
 * mainnet data, $2,000 paper book) — never "profit".
 */
import { writeFileSync } from 'node:fs';
import type { DB } from '../store/db.ts';
import type { StrategyMetrics } from './metrics.ts';
import type { ReplayReport } from './run.ts';
import { comboLabel, type FeeCalibrationDecision, type FeeCalibrationScan } from './tune.ts';
import { iso } from './windows.ts';

interface TuneLike {
  window: { start: number; end: number; days: number };
  objective: string;
  paths: number;
  jobs: number;
  runtimeSec: number;
  grid: { combos: number };
  feeCalibration: { scan: FeeCalibrationScan; decision: FeeCalibrationDecision; gradeCrossCheck: number | null; gradeCrossCheckAll?: { ratio: number; n: number; forecastUsd: number; realizedUsd: number } };
  results: Array<{ rank: number; runId: string; index: number; lambda: number; bufferUsdFloor: number; widths: number[]; objectiveUsdPerDay: number; meanDailyUsd: number; cvar5DailyUsd: number; excessVsHoldUsd: number; excessVsUnmanagedUsd: number | null; feesUsd: number; costsUsd: number; switches: number; timeInRangeShare: number; maxDrawdownUsd: number; runtimeSec: number }>;
}

interface FrozenLike {
  frozenAt: string;
  params: { lambda: number; bufferUsdFloor: number; widths: number[]; paths: number; deployFractions: number[]; horizonSteps: number; bufferNoiseMult: number; reserveFloorUsd: number };
  feeCalibration: number;
  feeCalibrationDecision: FeeCalibrationDecision;
  combo: { index: number; lambda: number; bufferUsdFloor: number; widths: number[] };
  objectiveUsdPerDay: number;
  tuneRunId: string;
}

export interface ResultsInput {
  db: DB;
  file?: string;
  tune: TuneLike | null;
  frozen: FrozenLike | null;
  engineOnly: ReplayReport | null;
  llm: ReplayReport | null;
  /** TEST runs of non-frozen TUNE combos (sensitivity only). */
  sensitivity?: ReplayReport[];
}

const f2 = (x: number | null | undefined, d = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const usd = (x: number | null | undefined, d = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(d)}`);
const sUsd = (x: number | null | undefined, d = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(d)}`);
const pct = (x: number | null | undefined, d = 0): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${(x * 100).toFixed(d)}%`);
const bp = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(0)} bp`);

export const STRATEGY_NAMES: Record<string, string> = {
  agent_engine_only: '**Agent, engine only** (stub decision step)',
  agent_llm: '**Agent + LLM**',
  hold: 'Hold initial tokens',
  unmanaged_w5: 'Unmanaged ±5% (D1 start)',
  static_v2_w5: 'Static V2 ±5% (minted at start)',
  static_v2_w10: 'Static V2 ±10% (minted at start)',
  static_v1_full: 'Static V1 full range',
  naive_recenter_w5: 'Naive re-centre ±5% when out of range',
};

const ORDER = ['agent_llm', 'agent_engine_only', 'hold', 'unmanaged_w5', 'static_v2_w5', 'static_v2_w10', 'static_v1_full', 'naive_recenter_w5'];

function strategyRows(reports: Array<ReplayReport | null>): Array<[string, StrategyMetrics]> {
  const all = new Map<string, StrategyMetrics>();
  for (const r of reports) if (r) for (const [k, v] of Object.entries(r.strategies)) if (!all.has(k)) all.set(k, v);
  return [...all.entries()].sort((a, b) => ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]));
}

export function strategyTableMd(reports: Array<ReplayReport | null>): string {
  const head = '| Strategy | vs hold | vs unmanaged | Fees | Costs | IL (approx.) | Switches | Turnover | Time in range | Max DD NAV | Max DD vs hold | Daily excess mean / CVaR5 | Positive days |';
  const sep = '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|';
  const rows = strategyRows(reports).map(([k, m]) =>
    [
      STRATEGY_NAMES[k] ?? k,
      `${sUsd(m.excessVsHoldUsd)} (${bp(m.excessVsHoldBps)})`,
      `${sUsd(m.excessVsUnmanagedUsd)} (${bp(m.excessVsUnmanagedBps)})`,
      usd(m.feesUsd),
      usd(m.costsUsd),
      sUsd(m.impermanentLossUsd),
      String(m.switches),
      usd(m.turnoverUsd, 0),
      pct(m.timeInRangeShare),
      `${usd(m.maxDrawdownUsd)} (${pct(m.maxDrawdownPct, 1)})`,
      usd(m.maxExcessDrawdownUsd),
      `${sUsd(m.dailyExcessMeanUsd)} / ${sUsd(m.dailyExcessCvar5Usd)}`,
      pct(m.dailyPositiveShare),
    ].join(' | '),
  );
  return [head, sep, ...rows.map((r) => `| ${r} |`)].join('\n');
}

/** Plain-text table for the CLI. */
export function formatStrategyTable(r: ReplayReport): string {
  const lines = [`REPLAY ${r.runId} (${r.window}, ${iso(r.windowStart)} → ${iso(r.windowEnd)}, ${r.cycles} cycles, ${r.executed} switches, ${r.graded} graded, ${r.runtimeSec.toFixed(0)} s)`];
  lines.push('strategy              vs hold   vs unmanaged    fees   costs  switches  in range   maxDD  daily mean  CVaR5');
  for (const [k, m] of strategyRows([r])) {
    lines.push(
      `${k.padEnd(20)} ${f2(m.excessVsHoldUsd).padStart(8)} ${f2(m.excessVsUnmanagedUsd).padStart(13)} ${f2(m.feesUsd).padStart(7)} ${f2(m.costsUsd).padStart(7)} ${String(m.switches).padStart(9)} ${pct(m.timeInRangeShare).padStart(9)} ${f2(m.maxDrawdownUsd).padStart(7)} ${f2(m.dailyExcessMeanUsd, 3).padStart(11)} ${f2(m.dailyExcessCvar5Usd).padStart(6)}`,
    );
  }
  return lines.join('\n');
}

function dataCounts(db: DB): { candles9: number; candles160: number; swaps: number } {
  const q = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    candles9: q(`SELECT COUNT(*) AS n FROM candles WHERE pool = 'v2:9' AND interval = 'FIVEMIN'`),
    candles160: q(`SELECT COUNT(*) AS n FROM candles WHERE pool = 'v1:160' AND interval = 'FIVEMIN'`),
    swaps: q(`SELECT COUNT(*) AS n FROM swaps WHERE pool = 'v2:9'`),
  };
}

function verdict(agentKey: string, r: ReplayReport): string[] {
  const a = r.strategies[agentKey];
  if (!a) return [];
  const out: string[] = [];
  const others = Object.entries(r.strategies).filter(([k]) => k !== agentKey);
  const beat = others.filter(([, m]) => a.excessVsHoldUsd > m.excessVsHoldUsd).map(([k]) => STRATEGY_NAMES[k]?.replace(/\*\*/g, '') ?? k);
  const lost = others.filter(([, m]) => a.excessVsHoldUsd <= m.excessVsHoldUsd).map(([k]) => STRATEGY_NAMES[k]?.replace(/\*\*/g, '') ?? k);
  out.push(
    `- Over the TEST window the engine-only agent ended **${sUsd(a.excessVsHoldUsd)} vs hold** (${bp(a.excessVsHoldBps)} of the $${a.initialNavUsd.toFixed(0)} book) and **${sUsd(a.excessVsUnmanagedUsd)} vs the unmanaged ±5% start**, with ${a.switches} switch(es), ${usd(a.costsUsd)} of costs and ${usd(a.feesUsd)} of fees.`,
  );
  if (beat.length) out.push(`- It finished ahead of: ${beat.join('; ')}.`);
  if (lost.length) out.push(`- It finished behind (or level with): ${lost.join('; ')}.`);
  const unm = r.strategies.unmanaged_w5;
  if (unm) {
    out.push(
      `- Daily risk: the agent's worst day was ${sUsd(a.worstDayUsd)} vs hold (CVaR5 ${sUsd(a.dailyExcessCvar5Usd)}), against ${sUsd(unm.worstDayUsd)} (CVaR5 ${sUsd(unm.dailyExcessCvar5Usd)}) for the unmanaged ±5%; max drawdown of the excess-vs-hold series ${usd(a.maxExcessDrawdownUsd)} vs ${usd(unm.maxExcessDrawdownUsd)}.`,
    );
  }
  return out;
}

export function resultsMarkdown(i: ResultsInput): string {
  const L: string[] = [];
  const counts = dataCounts(i.db);
  const e = i.engineOnly;
  L.push('# LiquidityOS — walk-forward REPLAY results');
  L.push('');
  L.push(
    '> **REPLAY.** Every number below is simulated by running the same agent loop that runs live on historical **mainnet** data (SaucerSwap V2 pool 9, V1 pool 160), deciding only on information available at each step, with the same fee accrual (per real swap) and cost rules as the paper book. It is a paper result for a $2,000 book in USD — **not profit**, and not a prediction of future results.',
  );
  L.push('');
  L.push(`Generated ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} by \`npx tsx scripts/replay.ts\` (tune → test → baselines → report).`);
  L.push('');

  // Windows
  L.push('## Windows');
  L.push('');
  if (e || i.tune) {
    const hs = (e ? e.windowStart - (e.firstDay - 1) * 86_400 : (i.tune as TuneLike).window.start - 7 * 86_400) as number;
    L.push('| Window | Replay days | From (UTC) | To (UTC) | What runs |');
    L.push('|---|---|---|---|---|');
    L.push(`| Warm-up | 1–7 | ${iso(hs)} | ${iso(hs + 7 * 86_400)} | nothing is decided: the engine needs 7 days of 5-minute returns |`);
    if (i.tune) L.push(`| TUNE | 8–60 | ${iso(i.tune.window.start)} | ${iso(i.tune.window.end)} | engine-only grid search (${i.tune.grid.combos} combos), fee-calibration scalar |`);
    if (e) L.push(`| TEST | ${e.firstDay}–${(e.firstDay - 1 + e.windowDays).toFixed(1)} | ${iso(e.windowStart)} | ${iso(e.windowEnd)} | frozen parameters, out of sample: engine-only run (done) and full agent with the LLM (pending API key) |`);
  }
  L.push('');
  L.push(
    `History cache: ${counts.candles9.toLocaleString('en-US')} pool-9 and ${counts.candles160.toLocaleString('en-US')} pool-160 5-minute candles, ${counts.swaps.toLocaleString('en-US')} pool-9 Swap events (2026-09-05 → 2026-12-04). Hourly decision cycles, 5-minute out-of-range checks (early cycle when the book leaves its range), 24 h grading horizon. Every strategy starts with the same $2,000 at the window's first price; "hold" = the start position's token amounts held.`,
  );
  L.push('');

  // Frozen params
  L.push('## Frozen parameters and how they were chosen');
  L.push('');
  if (i.tune && i.frozen) {
    const t = i.tune;
    const fz = i.frozen;
    L.push(
      `- **Grid (TUNE only, engine only):** λ ∈ {0, 0.1, 0.25, 0.5} × switch-buffer floor ∈ {$0.5, $2, $5} × candidate widths ∈ {±2/5/10/20%, ±5/10/20/30%} = ${t.grid.combos} full replays of the ${t.window.days}-day TUNE window, ${t.paths} Monte Carlo paths each (same as TEST, not reduced), ${t.jobs} parallel processes, ${(t.runtimeSec / 60).toFixed(1)} min wall time${t.runtimeSec > 20 * 60 ? ' (above the ≈20 min target: the 8-core machine was shared with other heavy processes, load average ≈ 26)' : ''}. Everything else at the engine defaults (24 h horizon, deploy 50%/100%, buffer = max(floor, 3 × MC noise), no reserve floor).`,
    );
    L.push(`- **Objective:** ${t.objective}. It is the engine's own risk-adjusted score at daily resolution; it does not look at grades.`);
    L.push(
      '- Tune runs use the stub decision step (it executes exactly the engine\'s SWITCH recommendations) with the hourly heartbeat off: with the stub a heartbeat never changes a decision, it only stores prompts. The TEST runs use the live trigger set (switch, out of range, anomaly, hourly heartbeat).',
    );
    L.push('');
    L.push('Top 5 of the grid (TUNE, REPLAY):');
    L.push('');
    L.push('| Rank | Combo | Objective $/day | Mean daily excess | Daily CVaR5 | vs hold | vs unmanaged | Fees | Costs | Switches | Time in range |');
    L.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of t.results.slice(0, 5)) {
      L.push(
        `| ${r.rank} | ${comboLabel({ index: r.index, lambda: r.lambda, bufferUsdFloor: r.bufferUsdFloor, widths: r.widths })} | ${f2(r.objectiveUsdPerDay, 3)} | ${sUsd(r.meanDailyUsd, 3)} | ${sUsd(r.cvar5DailyUsd)} | ${sUsd(r.excessVsHoldUsd)} | ${sUsd(r.excessVsUnmanagedUsd)} | ${usd(r.feesUsd)} | ${usd(r.costsUsd)} | ${r.switches} | ${pct(r.timeInRangeShare)} |`,
      );
    }
    const worst = t.results.filter((r) => Number.isFinite(r.objectiveUsdPerDay)).at(-1);
    if (worst) L.push(`| … | worst: ${comboLabel({ index: worst.index, lambda: worst.lambda, bufferUsdFloor: worst.bufferUsdFloor, widths: worst.widths })} | ${f2(worst.objectiveUsdPerDay, 3)} | ${sUsd(worst.meanDailyUsd, 3)} | ${sUsd(worst.cvar5DailyUsd)} | ${sUsd(worst.excessVsHoldUsd)} | ${sUsd(worst.excessVsUnmanagedUsd)} | ${usd(worst.feesUsd)} | ${usd(worst.costsUsd)} | ${worst.switches} | ${pct(worst.timeInRangeShare)} |`);
    L.push('');
    L.push(
      `- **Frozen:** λ = ${fz.params.lambda}, buffer floor = $${fz.params.bufferUsdFloor}, widths = ${fz.params.widths.map((w) => `±${Math.round(w * 100)}%`).join(', ')}, paths = ${fz.params.paths}, fee calibration = ${fz.feeCalibration} (\`config/frozen-params.json\`, frozen ${fz.frozenAt}, from run \`${fz.tuneRunId}\`).`,
    );
    const finite = t.results.filter((r) => Number.isFinite(r.objectiveUsdPerDay));
    const best = finite[0];
    const idle = finite.filter((r) => r.switches <= 1 && r.timeInRangeShare < 0.01);
    const deploying = finite.filter((r) => !(r.switches <= 1 && r.timeInRangeShare < 0.01));
    if (best && best.switches <= 1 && best.timeInRangeShare < 0.01) {
      L.push(
        `- **What the frozen configuration does:** ${idle.map((r) => `#${r.index}`).join(', ')} behave identically on TUNE — they exit the start ±5% position to idle tokens in the first cycle (cost ${usd(-best.excessVsHoldUsd)}) and never deploy again (at no later hour did any candidate beat HOLD by the switching buffer after costs), so the objective is ≈ 0; the tie is broken by the lowest index. Every configuration that deploys scored below it: their best mean daily excess (${sUsd(Math.max(...deploying.map((r) => r.meanDailyUsd)), 2)}/day) is outweighed by their worst days (daily CVaR5 between ${sUsd(Math.max(...deploying.map((r) => r.cvar5DailyUsd)))} and ${sUsd(Math.min(...deploying.map((r) => r.cvar5DailyUsd)))}). With this objective, TUNE says "do not provide liquidity"; this matches the PRD's expected regime (fees covered only ~0.64 of LVR) but it means the frozen agent is a do-nothing policy, not a range manager.`,
      );
    } else if (finite.length > 1) {
      const top = finite.slice(0, 5);
      const spread = Math.abs((top[0] as { objectiveUsdPerDay: number }).objectiveUsdPerDay - (top[top.length - 1] as { objectiveUsdPerDay: number }).objectiveUsdPerDay);
      L.push(`- The top-5 objectives span ${f2(spread, 3)} $/day over ${t.window.days} days of one market path; the choice is weakly identified.`);
    }
    L.push(
      `- **Inventory drift on TUNE:** several deploying configurations ended far from hold with only a few switches (e.g. ${deploying
        .filter((r) => Math.abs(r.excessVsHoldUsd) > 80 && r.switches <= 11)
        .slice(0, 3)
        .map((r) => `#${r.index}: ${sUsd(r.excessVsHoldUsd)} with ${r.switches} switches, ${pct(r.timeInRangeShare)} in range`)
        .join('; ')}): after a short range episode the engine exits to idle tokens with whatever HBAR/USDC mix the range left, and then carries that directional exposure for weeks. The engine scores against holding its *current* tokens, so it never sees this drift; the window-level benchmark (initial tokens) does.`,
    );
    const s = t.feeCalibration.scan;
    L.push(
      s.horizonSec
        ? `- **Fee calibration (TUNE):** at each of ${s.hours} TUNE hours a ±5% $2,000 range centred on the price was held for the ${f2(s.horizonSec / 3600, 0)} h engine horizon; the engine's fee formula on the realized path (5-minute candle volume × 0.15% × 0.75 LP share × ℓ/(L+ℓ) on in-range candle closes, with the liquidity input known at the decision hour) predicted ${usd(s.modeledUsd)}, the per-swap fees the ledger credits to the same positions were ${usd(s.realizedUsd)} → ratio **${f2(s.ratio, 3)}** (weekly ${s.weekly.map((w) => f2(w.ratio, 2)).join(', ')}; overlapping horizons). Volume and price path are the realized ones on both sides (swap input / candle volume = ${f2(s.volumeRatio, 4)}), so the ratio measures only the fee-rate model (liquidity share, in-range rule). Decision: ${t.feeCalibration.decision.reason}.`
        : `- **Fee calibration (TUNE):** the engine's fee model for an always-in-range ±5% $2,000 position (realized 5-minute candle volume × 0.15% × 0.75 LP share × ℓ/(L_active+ℓ) with the liquidity profile known at each hour's start) predicted ${usd(s.modeledUsd)} over ${s.hours} hours; the per-swap fees the ledger credits to the same ℓ were ${usd(s.realizedUsd)} → ratio **${f2(s.ratio, 3)}** (weekly ${s.weekly.map((w) => f2(w.ratio, 2)).join(', ')}). Volumes agree (swap input / candle volume = ${f2(s.volumeRatio, 4)}), so the gap is in the liquidity-share term (median-per-bucket profile vs the active liquidity at each swap). Decision: ${t.feeCalibration.decision.reason}.`,
    );
    L.push(
      '- *Disclosure:* the first draft of the decision rule required every TUNE week to be on the same side of 1; one week at 1.012 failed it although the pooled bias was −21%, so the rule was changed to a t-test on weekly log-ratios (|t| ≥ 2) before the grid ran. During development the same scan was also printed once for the TEST window (ratio ≈ 0.82); it was not used for the decision, which rests on TUNE alone.',
    );
    const xa = t.feeCalibration.gradeCrossCheckAll;
    if (xa) {
      L.push(
        `- Cross-check from the decision grades of all ${t.grid.combos} TUNE runs (calibration applied): the chosen candidate's forecast fees vs the fees it realized over the next 24 h, pooled over ${xa.n.toLocaleString('en-US')} decisions with a fee forecast: realized/forecast = **${f2(xa.ratio, 3)}** (${usd(xa.realizedUsd, 0)} vs ${usd(xa.forecastUsd, 0)}; overlapping horizons). This mixes the fee-rate calibration with the path forecast (time in range, volume) — the scalar only fixes the former.${t.feeCalibration.gradeCrossCheck !== null ? ` Frozen run alone: ${f2(t.feeCalibration.gradeCrossCheck, 3)}.` : ''}`,
      );
    }
  } else {
    L.push('_Not tuned yet: run `npx tsx scripts/replay.ts tune`._');
  }
  L.push('');

  // TEST
  L.push('## TEST results (out of sample)');
  L.push('');
  if (e) {
    L.push(`Window ${iso(e.windowStart)} → ${iso(e.windowEnd)} (${e.windowDays.toFixed(2)} days), run \`${e.runId}\`: ${e.cycles} cycles (${e.earlyCycles} early), ${e.executed} executed switch(es), ${e.triggered} decision-step calls (stub), ${e.graded} decisions graded, ${e.runtimeSec.toFixed(0)} s.`);
    L.push('');
    L.push(strategyTableMd([i.llm, e]));
    L.push('');
    L.push(
      'Columns: excess = final NAV − final value of the comparison (bp of the $2,000 start); IL (approx.) = excess vs hold − fees + costs (the price-path/LVR part); turnover = USD withdrawn from + deployed into positions; time in range counts hours without any position as not in range; daily excess = Δ(NAV − hold) per UTC day (the partial last day included). Static baselines mint from the hold tokens at the start and pay entry costs; the naive re-centre pays the engine\'s transition costs (exit, mint, protocol mint fee, approval, rebalancing swap fee + impact).',
    );
    L.push('');
    const ag = e.strategies[e.agentKey];
    const hd = e.strategies.hold;
    if (ag && hd && ag.switches <= 1 && ag.timeInRangeShare < 0.01) {
      const lp = Object.entries(e.strategies).filter(([k]) => k !== e.agentKey && k !== 'hold');
      const lpEx = lp.map(([, m]) => m.excessVsHoldUsd);
      L.push(
        `- **Reading:** the frozen agent did on TEST what it did on TUNE — it exited the start ±5% position in its first cycle (${usd(ag.costsUsd)} of costs) and held the tokens for the rest of the window. TEST was a falling market for HBAR (pool price ${f2(e.startPrice, 5)} → ${f2(e.endPrice, 5)} USD, ${pct(e.endPrice / e.startPrice - 1, 1)}; hold drawdown ${pct(hd.maxDrawdownPct, 1)}), in which every LP baseline lost to hold (${sUsd(Math.max(...lpEx))} to ${sUsd(Math.min(...lpEx))}). Its ${sUsd(ag.excessVsUnmanagedUsd)} vs the unmanaged ±5% is the value of *not* being an LP in this window; it is not evidence that the engine manages a range well (see the sensitivity run below).`,
      );
    }
    L.push(...verdict(e.agentKey, e));
    if (Number.isFinite(e.agentFinalHbarShare) && Number.isFinite(e.holdFinalHbarShare)) {
      L.push(
        `- Inventory: at the end the agent's book was ${pct(e.agentFinalHbarShare)} HBAR by value vs ${pct(e.holdFinalHbarShare)} for hold. The engine scores candidates against holding its *current* tokens; after an exit it keeps the token mix the range left it with (it does not rebalance back to the start mix), so part of any excess vs the start-of-window hold is directional HBAR exposure rather than fee income — it is inside the "IL (approx.)" column.`,
      );
    }
    if (e.unmanagedConsistencyUsd !== null) L.push(`- Consistency check: the agent ledger's unmanaged benchmark and the independently stepped unmanaged baseline differ by ${usd(e.unmanagedConsistencyUsd, 6)} at the end.`);
    L.push('');

    // Losing cases
    L.push('### Losing cases');
    L.push('');
    const agDaily = e.daily.byStrategy[e.agentKey] ?? [];
    if (agDaily.length && Math.max(...agDaily.map((x) => Math.abs(x))) < 1) {
      L.push(`The engine-only agent had no losing days beyond its exit cost: its largest daily move vs hold was ${sUsd(Math.min(...agDaily))} (day ${e.firstDay}, the first-cycle exit), every other day ${sUsd(0)} (idle tokens = hold).`);
      L.push('');
    } else {
      L.push('Worst TEST days for the engine-only agent (Δ excess vs hold over the UTC day):');
      L.push('');
      L.push('| Day | Date | Agent vs hold | Unmanaged ±5% vs hold |');
      L.push('|---:|---|---:|---:|');
      for (const d of e.worstDays) L.push(`| ${d.day} | ${d.dateUtc} | ${sUsd(d.excessVsHoldUsd)} | ${sUsd(d.unmanagedVsHoldUsd)} |`);
      L.push('');
    }
    const unmD = e.daily.byStrategy.unmanaged_w5;
    const agD = e.daily.byStrategy[e.agentKey];
    if (unmD && agD) {
      const hs = e.windowStart - (e.firstDay - 1) * 86_400;
      const rows = e.daily.dayStarts.map((d, k) => ({ d, a: agD[k] as number, u: unmD[k] as number, n: e.daily.byStrategy.naive_recenter_w5?.[k] })).sort((x, y) => x.u - y.u).slice(0, 5);
      L.push('The worst TEST days of the unmanaged ±5% start (the losses a passive LP took), with the agent and the naive re-centre on the same days:');
      L.push('');
      L.push('| Day | Date | Unmanaged ±5% vs hold | Naive re-centre vs hold | Agent vs hold |');
      L.push('|---:|---|---:|---:|---:|');
      for (const r of rows) L.push(`| ${Math.floor((r.d - hs) / 86_400) + 1} | ${iso(r.d).slice(0, 10)} | ${sUsd(r.u)} | ${sUsd(r.n)} | ${sUsd(r.a)} |`);
      L.push('');
    }
    L.push('Worst decisions by counterfactual regret (best candidate in hindsight − chosen, both re-valued on the realized next 24 h; USD relative to holding the decision-time tokens):');
    L.push('');
    L.push('| Decision | Time (UTC) | Action | Chosen | Realized | Hold | Best in hindsight | Regret | Forecast mean | Forecast pct |');
    L.push('|---|---|---|---|---:|---:|---|---:|---:|---:|');
    for (const d of e.worstDecisions) {
      L.push(`| \`${d.cycleId}\` | ${d.dateUtc} | ${d.action} | ${d.chosen} | ${sUsd(d.chosenRealizedUsd)} | ${sUsd(d.holdRealizedUsd)} | ${d.bestHindsightId} | ${usd(d.regretUsd)} | ${sUsd(d.forecastMeanUsd)} | ${pct(d.forecastPercentile)} |`);
    }
    L.push('');

    // Calibration
    L.push('### Calibration (TEST, engine-only decisions)');
    L.push('');
    const c = e.calibration;
    if (c) {
      L.push(
        `- ${c.n} decisions graded on the realized 24 h after each cycle (the last day of TEST cannot be graded: no data after it). Mean regret ${usd(c.meanRegret)} (median ${usd(c.medianRegret)}); mean realized chosen vs hold-tokens ${sUsd(c.meanChosenRel)} per decision against ${sUsd(c.meanHoldRel)} for HOLD.`,
      );
      L.push(`- Realized outcome inside the forecast 5–95% band: **${pct(c.pctWithinForecast90)}** of ${c.nWithForecast} (90% if calibrated).`);
      const nt = c.nonTrivial;
      if (nt) {
        L.push(
          `- Restricted to the ${nt.n} decisions whose chosen candidate had a real forecast spread (p95 − p05 > $0.01; an all-idle book's HOLD forecasts exactly $0 and is trivially inside its band): inside the band **${pct(nt.pctWithinForecast90)}** of ${nt.nWithForecast}, mean regret ${usd(nt.meanRegret)}, mean realized ${sUsd(nt.meanChosenRel)} vs ${sUsd(nt.meanHoldRel)} for HOLD.`,
        );
      } else {
        L.push(
          '- No chosen candidate had a non-degenerate forecast: after the first cycle the book held only idle tokens, whose HOLD forecast is exactly $0 against its own tokens (realized $0), so the band coverage above is trivially 100%. The mean regret is the hindsight value of the best candidate (typically a fresh range on a calm day) — not achievable ex ante, but it is the opportunity cost of staying idle.',
        );
      }
      L.push(`- Fees: realized / forecast for the chosen candidate = **${f2(c.feesRealizedOverForecast, 3)}** over ${c.nFeePairs} decisions with a positive fee forecast (${usd(c.realizedFeesUsd)} vs ${usd(c.forecastFeesUsd)} summed over overlapping 24 h horizons).`);
      L.push(`- Range-exit probability (decisions whose chosen book held a V2 range, n = ${c.nExit}), Brier ${f2(c.brierScore, 3)}:`);
      L.push('');
      L.push('| Forecast P(exit) bin | Decisions | Mean forecast | Observed exit rate |');
      L.push('|---|---:|---:|---:|');
      for (const b of c.exitCalibration) L.push(`| ${b.lo.toFixed(1)}–${b.hi.toFixed(1)} | ${b.count} | ${pct(b.meanForecast)} | ${pct(b.observedFreq)} |`);
    } else L.push('_No graded decisions._');
    L.push('');
    const cf = (e as { candidateForecasts?: Record<string, { n: number; meanForecastUsd: number; meanRealizedUsd: number; meanErrorUsd: number; withinBandShare: number; belowP05Share: number; aboveP95Share: number; meanPercentile: number | null; feesRealizedOverForecast?: number | null }> }).candidateForecasts;
    if (cf && Object.keys(cf).length) {
      L.push('Forecast quality of every candidate the engine evaluated (chosen or not), against its realized relative PnL on the same next 24 h (USD vs holding the decision-time tokens; 100% deploy variants and the idle options):');
      L.push('');
      const withFees = Object.values(cf).some((x) => x.feesRealizedOverForecast !== undefined && x.feesRealizedOverForecast !== null);
      L.push(`| Candidate | Decisions | Mean forecast | Mean realized | Inside p05–p95 | Below p05 | Above p95 | Mean forecast percentile |${withFees ? ' Fees realized / forecast |' : ''}`);
      L.push(`|---|---:|---:|---:|---:|---:|---:|---:|${withFees ? '---:|' : ''}`);
      for (const [id, x] of Object.entries(cf)) {
        if (!(/_F100$/.test(id) || id === 'HOLD' || id === 'RESERVE')) continue;
        const fr = x.feesRealizedOverForecast;
        L.push(`| ${id} | ${x.n} | ${sUsd(x.meanForecastUsd)} | ${sUsd(x.meanRealizedUsd)} | ${pct(x.withinBandShare)} | ${pct(x.belowP05Share)} | ${pct(x.aboveP95Share)} | ${pct(x.meanPercentile)} |${withFees ? ` ${fr === null || fr === undefined ? 'n/a' : f2(fr, 3)} |` : ''}`);
      }
      if (withFees) L.push('', 'Fees realized / forecast is pooled over every evaluation of the candidate (chosen or not), so it measures the fee model without the winner\'s curse of the chosen-candidate ratio above.');
      L.push('');
      const ranges = Object.entries(cf).filter(([id]) => /^V2_W[\d.]+_F100$/.test(id)).map(([, x]) => x);
      if (ranges.length) {
        const avg = (f: (x: (typeof ranges)[number]) => number) => ranges.reduce((a, x) => a + f(x), 0) / ranges.length;
        L.push(
          `If the forecasts were calibrated, about 90% of outcomes would fall inside p05–p95, 5% on each side, and the mean percentile would be ≈ 50%. For the centred V2 ranges: coverage ${pct(avg((x) => x.withinBandShare))} on average, ${pct(avg((x) => x.belowP05Share))} below p05 / ${pct(avg((x) => x.aboveP95Share))} above p95, mean percentile ${pct(avg((x) => x.meanPercentile ?? Number.NaN))}, mean realized − forecast ${sUsd(avg((x) => x.meanErrorUsd))} per decision. ${(() => {
            const cov = avg((x) => x.withinBandShare);
            const mp = avg((x) => x.meanPercentile ?? Number.NaN);
            const err = avg((x) => x.meanErrorUsd);
            const band = cov < 0.87 ? 'the bands are too narrow' : cov > 0.93 ? 'the bands are too wide' : 'band coverage is close to nominal';
            const centre = mp < 0.48 && err < 0 ? 'the centre is optimistic (realized below forecast on average)' : mp > 0.52 && err > 0 ? 'the centre is pessimistic (realized above forecast on average)' : 'the centre is roughly unbiased';
            return `Reading: ${band}; ${centre}.`;
          })()}`,
        );
      } else L.push('If the forecasts were calibrated, about 90% of outcomes would fall inside p05–p95, 5% on each side, and the mean percentile would be ≈ 50%.');
      L.push('');
    }
  } else {
    L.push('_Not run yet: `npx tsx scripts/replay.ts test`._');
    L.push('');
  }

  // Sensitivity
  if (i.sensitivity && i.sensitivity.length && e) {
    L.push('## Sensitivity (not frozen, not used for any decision)');
    L.push('');
    L.push(
      'The frozen configuration exits to idle tokens and never deploys, so the TEST row above says nothing about how the engine manages a range. For context only, the best-ranked TUNE combo(s) that *do* deploy were also run on TEST after the frozen run (same loop, triggers, fee calibration and paths). These runs were not looked at before freezing and do not change the frozen parameters; picking a configuration from this table would be selection on the test window.',
    );
    L.push('');
    for (const r of i.sensitivity) {
      const m = r.strategies[r.agentKey];
      if (!m) continue;
      const lastSw = i.db
        .prepare(`SELECT ts, nav_usd - hold_nav_usd AS ex, chosen FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY ts DESC LIMIT 1`)
        .get(r.runId) as { ts: number; ex: number; chosen: string } | undefined;
      const drift =
        lastSw && lastSw.chosen === 'RESERVE'
          ? ` Its last switch was an exit to idle tokens (${lastSw.chosen}, ${iso(lastSw.ts)}) with the excess vs hold at ${sUsd(lastSw.ex)}; the remaining ${sUsd(m.excessVsHoldUsd - lastSw.ex)} accrued while it held idle tokens with a different HBAR/USDC mix than hold — inventory drift, not fees.`
          : '';
      L.push(
        `- \`${r.runId}\` — λ = ${r.lambda}, buffer floor $${r.bufferUsdFloor}, widths ${r.widths}: **${sUsd(m.excessVsHoldUsd)} vs hold** (${bp(m.excessVsHoldBps)}), **${sUsd(m.excessVsUnmanagedUsd)} vs unmanaged**, fees ${usd(m.feesUsd)}, costs ${usd(m.costsUsd)}, ${m.switches} switches, turnover ${usd(m.turnoverUsd, 0)}, time in range ${pct(m.timeInRangeShare)}, max DD ${usd(m.maxDrawdownUsd)}, max DD vs hold ${usd(m.maxExcessDrawdownUsd)}, daily mean ${sUsd(m.dailyExcessMeanUsd)} / CVaR5 ${sUsd(m.dailyExcessCvar5Usd)}, objective ${f2(m.objectiveUsdPerDay, 3)} $/day; inventory at the end ${pct(r.agentFinalHbarShare)} HBAR vs ${pct(r.holdFinalHbarShare)} for hold.${drift}${r.calibration?.nonTrivial ? ` Decisions with a real forecast spread: ${r.calibration.nonTrivial.n}, inside the 5–95% band ${pct(r.calibration.nonTrivial.pctWithinForecast90)}, fees realized/forecast ${f2(r.calibration.feesRealizedOverForecast, 3)}.` : ''}`,
      );
    }
    L.push('');
  }

  // LLM
  L.push('## What the LLM run will add (pending)');
  L.push('');
  if (i.llm) {
    L.push(`The full agent ran on TEST as \`${i.llm.runId}\` (${i.llm.model}): ${i.llm.llmDecisionSteps} LLM decision steps, ${i.llm.fallbackHolds} fallback HOLDs, $${f2(i.llm.llmCostUsd)} of LLM cost. Its row is in the table above; outputs are stored verbatim in the run's cycles.`);
  } else {
    L.push(
      '- Not run in this session: it spends money and needs an Anthropic API key plus an explicit go-ahead. `npx tsx scripts/replay.ts test --llm` refuses the stub provider and a missing key, prints the call count (taken from the engine-only run\'s decision-step triggers) and the cost estimate, and needs `--yes`. It runs the same loop, frozen parameters and triggers with anonymized prompts (no dates, no asset names), stores every LLM output verbatim, and adds an `agent_llm` row to the table above.',
    );
    L.push(
      '- What it measures: the LLM can only pick a vetted candidate or veto (HOLD); an EXECUTE must still beat HOLD by the engine buffer, so the difference to the engine-only row is the value (or cost) of its vetoes and of choosing among near-equal candidates. Before that, `prompt-dev --n 150` (prompt iteration on sampled TUNE points) and `ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5` (D8: agreement with the engine, validation failures, cited-figure warnings, cost, latency) are ready and guarded the same way.',
    );
  }
  L.push('');
  L.push('## Open issues found by the replay');
  L.push('');
  L.push('- **No "rebalance to the start mix" action.** After an exit the book keeps whatever token mix the range left it with; the engine (scored vs its current tokens) never sees the resulting directional exposure, which dominated several TUNE outcomes (± $90–240 vs hold with ≤ 11 switches). A candidate that swaps back to a target mix, or scoring against the start-of-window tokens, would remove it.');
  if (i.tune?.feeCalibration.gradeCrossCheckAll) {
    const xa = i.tune.feeCalibration.gradeCrossCheckAll;
    const cal = i.tune.feeCalibration.decision.apply ? i.tune.feeCalibration.decision.value : 1;
    const calNote = cal === 1 ? 'no calibration scalar' : `the ${f2(cal, 3)} calibration scalar`;
    if (xa.ratio >= 0.9 && xa.ratio <= 1.1) {
      L.push(`- **Fee forecasts are roughly unbiased.** With ${calNote}, the chosen candidates realized ${f2(xa.ratio, 2)}× their forecast fees on TUNE. engine-1.0.0 forecast fees about 2.7× too high (a fixed-in-price liquidity profile with transient thin spots, and volumes not rescaled with volatility); the grades exposed it and engine-1.1.0 fixed it (see git history).`);
    } else {
      L.push(`- **Fee forecasts are ${xa.ratio < 1 ? 'optimistic' : 'pessimistic'}.** With ${calNote}, the chosen candidates realized ${f2(xa.ratio, 2)}× their forecast fees on TUNE (bootstrapped volume, time in range, and winner's-curse selection of high-forecast candidates).`);
    }
  }
  L.push('- **The tuning objective selects inaction.** With daily CVaR5 weighted 0.5, every deploying configuration lost to "exit and hold" on TUNE. Whether the LLM layer or a better fee/inventory model changes that can only be judged on a new out-of-sample window: the TEST window has now been used.');
  L.push('');
  L.push('## Caveats');
  L.push('');
  L.push('- Fees are computed per real swap with the active liquidity at that swap plus our own; the book is a price taker: a $2,000 ±5% position is about 0.5% of pool 9\'s active liquidity at the price (median; up to ~3.6% at the thinnest moments), and its effect on the price path (a slightly deeper pool damping other traders\' impact) is not modeled. Its own rebalancing swaps pay fee + estimated impact as a cost. Collected HBAR fees are revalued at the mark price.');
  L.push('- Costs: testnet-measured gas/HTS fees valued at the pool price (no oracle series in history), 0.15% swap fee and a linear 2 bp per $1k impact model.');
  L.push('- One 30.9-day TEST window is a single market path: a few large moves dominate the result, and the TUNE-selected parameters are weakly identified (see the top-5 spread). Treat the TEST table as evidence about behaviour, not as an expected return.');
  L.push('');
  L.push('## Reproduce');
  L.push('');
  L.push('```');
  L.push('npx tsx scripts/replay.ts tune            # TUNE grid → data/replay/tune.json, config/frozen-params.json');
  L.push('npx tsx scripts/replay.ts test            # engine-only TEST run (replay-test) + this file');
  L.push('npx tsx scripts/replay.ts baselines       # baselines as replay-baseline runs (dashboard)');
  L.push(`npx tsx scripts/replay.ts report ${e?.runId ?? 'test-engine-only'}`);
  L.push('npx tsx scripts/replay.ts test --llm      # full agent: needs ANTHROPIC_API_KEY, prints the estimate, then --yes');
  L.push('```');
  L.push('');
  return L.join('\n');
}

export function writeResultsMd(i: ResultsInput): string {
  const md = resultsMarkdown(i);
  if (i.file) writeFileSync(i.file, md);
  return md;
}
