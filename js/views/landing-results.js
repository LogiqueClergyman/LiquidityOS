// Landing sections 6 + 7: thirteen held-out weeks (chart, ranked bars, worst week) and the bad week.
import { swatch, timeChart } from '../charts.js';
import { h } from '../dom.js';
import { money, pct, usd, usd0 } from '../fmt.js';
import { compareHref, runHref } from '../links.js';
import { COLORS, modelColor, shortModel } from '../theme.js';
import { numberWord } from './landing-data.js';
import { lpHead } from './landing-sections.js';
import { windowSeries } from './shared.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** Ranked bars: rows [{ name, value, color, ref, dashed, href, cls }]. neg: bars grow left from a zero on the right. */
function rank(rows, { max, neg = false, fmt = usd0 }) {
  const scale = max > 0 ? max : 1;
  return h(
    'div',
    { class: `rank${neg ? ' neg' : ''}` },
    rows.map((r) => {
      if (r.sep) return h('div', { class: 'rank-sep' }, r.sep);
      const w = isNum(r.value) ? Math.min(100, (Math.abs(r.value) / scale) * 100) : 0;
      const name = h('span', null, r.name);
      return h(
        'div',
        { class: `rank-row${r.ref ? ' ref' : ''} ${r.cls ?? ''}`.trim() },
        h('div', { class: 'rank-name' }, swatch(r.color, r.dashed), r.href ? h('a', { href: r.href, style: 'color:inherit' }, name) : name),
        h('div', { class: 'rank-track' }, h('div', { class: `rank-bar${r.dashed ? ' dashed' : ''}${w < 0.5 ? ' zero' : ''}`, style: `width:${Math.max(w, 0)}%;--c:${r.color}` })),
        h('div', { class: 'rank-val' }, fmt(r.value)),
      );
    }),
  );
}

// ───────────────────────────── 6. thirteen weeks ─────────────────────────────

export function resultsSection(f) {
  const n = f.weeks;
  const title = isNum(n) ? `${numberWord(n)} weeks it had never seen.` : 'Weeks it had never seen.';
  const chartEl = h('div', { class: 'chart', style: 'min-height:300px' });
  const legend = h('div', { class: 'chart-legend lp-legend' });
  const lower = h('div', { class: 'results-grid' });
  const el = h(
    'section',
    { class: 'lp-section', id: 'results', 'aria-labelledby': 'results-title', tabindex: '-1' },
    h(
      'div',
      { class: 'lp-wrap' },
      lpHead('Results', title, ['The prompt and every parameter were frozen before any model saw these weeks of Hedera mainnet history. Same $2,000, same data, same costs; ', h('b', null, 'only the decider changes.')], { id: 'results-title' }),
      h(
        'div',
        { class: 'lp-chart-card reveal' },
        h('div', { class: 'lp-chart-head' }, h('h3', null, 'Value above simply holding the tokens'), h('span', null, 'USD · REPLAY on historical mainnet data, no lookahead')),
        chartEl,
        legend,
      ),
      lower,
    ),
  );
  return { el, chartEl, legend, lower };
}

export async function fillResults(parts, ctx, f) {
  const { chartEl, legend, lower } = parts;
  let chart = null;
  if (f.long) {
    const ws = await windowSeries(ctx, f.long.key, { dailyPassive: true }).catch(() => null);
    if (!ctx.alive()) return null;
    if (ws) {
      for (const x of ws.series) {
        if (x.key === 'farmer') {
          x.endLabel = 'Naive farmer · reference';
          x.tipLabel = 'Naive farmer (reference)';
        }
        if (x.key === 'hold') x.endLabel = null;
      }
      const small = !window.matchMedia('(min-width: 735px)').matches;
      chart = timeChart(chartEl, { t: ws.grid, series: ws.series, height: small ? 300 : 460, legend: false, tooltip: true, endLabels: true, endFmt: usd0 });
      const ends = ws.series.filter((x) => x.key !== 'hold');
      legend.replaceChildren(...ends.map((x) => h('span', null, swatch(x.color, Boolean(x.dash), true), x.label, h('b', null, usd0(x.values[lastIdx(x.values)])))));
      chartEl.setAttribute('role', 'img');
      chartEl.setAttribute('aria-label', `Line chart of value above holding over ${f.weeks ?? ''} weeks. Final values: ${ends.map((x) => `${x.label} ${usd0(x.values[lastIdx(x.values)])}`).join(', ')}.`);
    } else chartEl.append(h('div', { class: 'empty' }, 'Could not load the run series.'));
  }

  // ranked bars: holding → engine → AIs (increasing), then the references in gray
  const rows = [{ name: 'Holding', value: 0, color: 'rgba(255,255,255,0.4)' }];
  if (f.engine && isNum(f.engine.mean)) rows.push({ name: 'Engine alone', value: f.engine.mean, color: COLORS.engine, href: runHref(f.engine.runs[0].runId) });
  for (const a of [...f.agents].sort((x, y) => x.mean - y.mean)) rows.push({ name: shortModel(a.label), value: a.mean, color: modelColor(a.model, ctx.index), href: runHref(a.runs[0].runId) });
  const refs = [];
  if (isNum(f.passive)) refs.push({ name: 'Passive pool', value: f.passive, color: '#8E8E93', ref: true });
  if (isNum(f.farmer)) refs.push({ name: 'Naive farmer', value: f.farmer, color: '#8E8E93', ref: true, dashed: true });
  const max = Math.max(...[...rows, ...refs].map((r) => Math.abs(r.value ?? 0)));
  const ranked = h(
    'div',
    { class: 'reveal' },
    h('h3', null, 'Where each one ended'),
    h('p', { class: 'sub' }, `After ${f.weeks ?? ''} weeks, above holding.`),
    rank([...rows, ...(refs.length ? [{ sep: 'For reference' }, ...refs] : [])], { max }),
    isNum(f.farmer) ? h('p', { class: 'rank-note', style: 'margin-top:20px' }, 'The naive farmer concentrates in the incentive pool where the risk budget refuses to go. It is shown as a reference, not hidden.') : null,
  );

  // worst week vs the limit
  const deciders = [...f.agents, ...(f.engine ? [f.engine] : [])].filter((g) => isNum(g.worst)).sort((a, b) => b.worst - a.worst);
  const top = Math.max(f.budget, ...deciders.map((g) => g.worst));
  const ww = h(
    'div',
    { class: 'reveal' },
    h('h3', null, 'Worst week'),
    h('p', { class: 'sub' }, 'The biggest 7-day drop against holding.'),
    isNum(f.worstAi) ? h('div', { class: 'ww-big' }, pct(Math.max(0, f.worstAi), 1)) : null,
    h('p', { class: 'rank-note', style: 'margin-bottom:28px' }, `The worst any AI had, against a ${pct(f.budget, 0)} weekly limit.`),
    h(
      'div',
      { class: 'ww' },
      deciders.map((g) =>
        h(
          'div',
          { class: 'ww-row' },
          h('div', { class: 'ww-top' }, h('span', null, h('i', { class: 'sw', style: `--c:${modelColor(g.model, ctx.index)}` }), shortModel(g.label)), h('b', null, pct(Math.max(0, g.worst)))),
          h('div', { class: 'ww-track', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': f.budget, 'aria-valuenow': Math.max(0, g.worst), 'aria-label': `${g.label}: worst week ${pct(g.worst)} of a ${pct(f.budget, 0)} limit` }, h('div', { class: 'ww-fill', style: `width:${(Math.max(0, g.worst) / top) * 100}%;--c:${modelColor(g.model, ctx.index)}` }), h('div', { class: 'ww-limit', style: `left:calc(${(f.budget / top) * 100}% - 1px);right:auto` })),
        ),
      ),
      h('div', { class: 'ww-scale' }, h('span', null, '0%'), h('span', null, `${pct(f.budget, 0)} limit`)),
    ),
  );
  lower.replaceChildren(ranked, ww);
  return chart;
}

const lastIdx = (arr) => {
  for (let i = arr.length - 1; i >= 0; i--) if (isNum(arr[i])) return i;
  return -1;
};

// ───────────────────────────── 7. the bad week ─────────────────────────────

export function badWeekSection(ctx, f) {
  if (!f.bad || !f.badGroups.length) return null;
  const { index } = ctx;
  const groups = f.badGroups.filter((g) => g.engine || g.agent);
  const star = [...groups].filter((g) => g.agent).sort((a, b) => b.mean - a.mean)[0];
  const rows = [];
  for (const g of groups) {
    g.runs.forEach((r, i) => {
      rows.push({
        name: `${shortModel(g.label)}${g.runs.length > 1 ? ` · run ${i + 1}` : ''}`,
        value: r.excessVsHoldUsd,
        color: modelColor(g.model, index),
        href: runHref(r.runId),
        cls: g === star ? 'star' : 'dimmed',
      });
    });
  }
  rows.sort((a, b) => a.value - b.value);
  const max = Math.max(...rows.map((r) => Math.abs(r.value)));
  const others = groups.filter((g) => g !== star);
  const othersMin = Math.min(...others.map((g) => g.mean));
  const othersMax = Math.max(...others.map((g) => g.mean));
  const starRuns = star?.runs ?? [];
  const budget = f.budget;
  const starWorst = starRuns.map((r) => r.worstWeekPct).filter(isNum);
  const otherWorst = others.flatMap((g) => g.runs.map((r) => r.worstWeekPct)).filter(isNum);
  const inside = starWorst.length && starWorst.every((x) => x <= budget) && otherWorst.length && otherWorst.every((x) => x > budget);
  const allRuns = groups.flatMap((g) => g.runs);
  const farmer = allRuns.map((r) => (isNum(r.vsFarmerUsd) ? r.excessVsHoldUsd - r.vsFarmerUsd : null)).find(isNum);
  const passive = allRuns.map((r) => (isNum(r.excessVsUnmanagedUsd) ? r.excessVsHoldUsd - r.excessVsUnmanagedUsd : null)).find(isNum);
  const lossList = starRuns.map((r) => usd0(r.excessVsHoldUsd).replace('−', '')).join(' and ');

  return h(
    'section',
    { class: 'lp-section', 'aria-labelledby': 'bad-title' },
    h(
      'div',
      { class: 'lp-wrap' },
      lpHead(
        'The bad week',
        star ? `When the market turned, one model didn’t.` : 'When the market turned.',
        star
          ? [`Prices moved hard against liquidity providers, and every decider lost money against simply holding. The others lost between ${money(Math.abs(othersMax), 0)} and ${money(Math.abs(othersMin), 0)}. `, h('b', null, `${shortModel(star.label)} lost ${lossList}.`)]
          : 'Prices moved hard against liquidity providers.',
      ),
      h(
        'div',
        { class: 'results-grid', style: 'grid-template-columns:minmax(0,1fr)' },
        h(
          'div',
          { class: 'reveal' },
          h('h3', null, 'Value above holding, one week'),
          h('p', { class: 'sub' }, `${f.bad.title}. The prompt was developed on this week, so it is not held out.`),
          rank(rows, { max, neg: true, fmt: usd }),
          h(
            'div',
            { style: 'margin-top:28px;display:grid;gap:8px' },
            inside ? h('p', { class: 'rank-note' }, `Only ${shortModel(star.label)} stayed inside the ${pct(budget, 0)} weekly limit (${starWorst.map((x) => pct(x)).join(' and ')}). Every other decider went past it (${pct(Math.min(...otherWorst), 1)}–${pct(Math.max(...otherWorst), 1)}).`) : null,
            isNum(passive) || isNum(farmer)
              ? h('p', { class: 'lp-note' }, 'References that week: ', isNum(passive) ? `passive pool ${usd(passive)}` : null, isNum(passive) && isNum(farmer) ? ' · ' : null, isNum(farmer) ? `naive farmer ${usd(farmer)}` : null, '. ', h('a', { class: 'more', href: compareHref(f.bad.key) }, 'Compare this week'))
              : null,
          ),
        ),
      ),
    ),
  );
}
