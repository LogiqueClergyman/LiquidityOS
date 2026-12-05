/**
 * Showcase helpers (src/showcase): alias → display text, spec labels, the drop metric, annotation picks and that every
 * chart is a well-formed standalone SVG. Synthetic data, no DB.
 */
import { describe, expect, it } from 'vitest';
import { displayLabel, displayText, maxDropPct, type ShowRun, type ShowSession, type ShowWeek } from '../../src/showcase/data.ts';
import { anatomySvg, decisionsSvg, indexHtml, notable, scoreboardSvg, timelineSvg } from '../../src/showcase/render.ts';

const T0 = 1_775_347_200;
const H = 3600;

function sess(h: number, over: Partial<ShowSession> = {}): ShowSession {
  return { t: T0 + h * H, trigger: ['HEARTBEAT'], decision: 'HOLD', executed: false, end: 'HOLD', why: 'HOLD: engine menu shows HOLD best (B)', tools: 0, requests: 1, chosen: 'HOLD', engine: 'HOLD', deviated: false, rejected: 0, blockedBy: null, ...over };
}

function run(over: Partial<ShowRun> = {}): ShowRun {
  const series: Array<[number, number]> = Array.from({ length: 169 }, (_, i) => [T0 + i * H, Math.sin(i / 20) * 20 - i * 0.05]);
  return { runId: 'r', decider: 'agent', model: 'm', pass: 0, series, unmanaged: series.map(([t, v]) => [t, v * 2]), finalUsd: -8, worstPct: -1.2, navStart: 2000, sessions: [sess(1), sess(30, { decision: 'PROPOSE', executed: true, chosen: 'v2:2/W0.6/F10/R', engine: 'v2:2/W0.6/F10/R', tools: 2, why: 't1 passes risk (ww 1.4% <= 3%) POOL_3 incentive 77 BpD' }), sess(80, { tools: 4, trigger: ['MANDATE_DRIFT'], why: 'USD share 34.7% outside 50±10; TOKEN_A↔TOKEN_B swap impossible' })], fires: [{ t: T0 + 50 * H, action: 'recentre', executed: true }], costUsd: 0, provider: 'openai-compatible', ...over };
}

const week: ShowWeek = { key: 'h2a', title: 'Held-out week A', heldOut: true, start: T0, end: T0 + 7 * 86_400, budgetPct: 3, passes: [run(), run({ pass: 1, finalUsd: -4 })], engine: run({ decider: 'engine', finalUsd: -6 }), farmer: [[T0, 0], [T0 + 7 * 86_400, 12]], unmanagedDaily: [[T0, 0], [T0 + 7 * 86_400, -30]], farmerFinal: 12, unmanagedFinal: -30, farmerWorstPct: null, unmanagedWorstPct: -1.5 };

const wellFormed = (svg: string) => {
  expect(svg.startsWith('<svg')).toBe(true);
  expect(svg.trim().endsWith('</svg>')).toBe(true);
  expect(svg).not.toMatch(/NaN|undefined/);
  expect((svg.match(/<text/g) ?? []).length).toBe((svg.match(/<\/text>/g) ?? []).length);
};

describe('showcase', () => {
  it('translates aliases and spec labels for display; strips citation tags', () => {
    expect(displayText('t1: POOL_3 leg (B; t2) keeps TOKEN_B share; tokC 5%')).toBe('SAUCE/HBAR V2 leg keeps USDC share; SAUCE 5%');
    expect(displayText('x'.repeat(200), 20)).toHaveLength(20);
    expect(displayLabel('v2:2/W0.6/F10/R')).toBe('SAUCE/HBAR V2 ±0.6% 10% + re-centre rule');
    expect(displayLabel('v2:9/W2.4/F50+v1:156/F25')).toBe('USDC/HBAR V2 ±2.4% 50% + SAUCE/HBAR V1 25%');
    expect(displayLabel('HOLD')).toBe('hold');
  });

  it('largest drop vs holding (peak to trough, % of the start NAV)', () => {
    expect(maxDropPct([[0, 0], [1, 20], [2, -20], [3, 10]], 2000)).toBeCloseTo(2, 9);
    expect(maxDropPct([[0, 0], [1, 5]], 2000)).toBe(0);
    expect(maxDropPct([[0, 0]], 2000)).toBeNull();
  });

  it('annotates executed and deep-investigation sessions first, spread over the week', () => {
    const picks = notable(week.passes[0]!.sessions, 3);
    expect(picks[0]!.executed || picks.some((p) => p.executed)).toBe(true);
    expect(picks.some((p) => p.trigger.includes('MANDATE_DRIFT'))).toBe(true);
  });

  it('every chart is a well-formed standalone SVG; the page embeds them with KPI tiles', () => {
    const svgs = [timelineSvg(week), scoreboardSvg([week]), decisionsSvg([week]), anatomySvg('h', [{ title: 'a', lines: ['b'], color: '#000' }], 'f')];
    for (const s of svgs) wellFormed(s);
    expect(svgs[0]).toMatch(/Acted: SAUCE\/HBAR V2/);
    const html = indexHtml('t', 'tag', [{ big: '2/2', label: 'weeks' }], svgs.map((svg) => ({ svg, caption: 'c' })), 'foot');
    expect(html).toMatch(/<div class="big"[^>]*>2\/2<\/div>/);
    expect((html.match(/<svg/g) ?? []).length).toBe(4);
  });
});
