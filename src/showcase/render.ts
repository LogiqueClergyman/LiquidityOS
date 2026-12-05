/**
 * Showcase charts (standalone SVG) and the one-page index.html. Visual first, one short line of text per chart.
 * The message is decisions and discipline (when it acts, when it refuses, staying inside the risk budget,
 * verifiability), not profit: everything is REPLAY / LIVE TESTNET and labelled so.
 */
import { C, callout, esc, legend, line, marker, n, scale, svgDoc, text, ticks } from './svg.ts';
import { displayLabel, maxDropPct, type ShowRun, type ShowSession, type ShowWeek } from './data.ts';

const DAY = 86_400;
const usd = (x: number | null | undefined, d = 0): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${x < 0 ? '−' : x > 0 ? '+' : ''}$${Math.abs(x).toFixed(d)}`);
const pct = (x: number | null | undefined, d = 1): string => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${Math.abs(x).toFixed(d)}%`);
const dayLabel = (t: number): string => new Date(t * 1000).toISOString().slice(5, 10);

/** The most informative sessions to annotate: executed actions first, then deep investigations, then refusals. */
export function notable(sessions: readonly ShowSession[], max = 3): ShowSession[] {
  const score = (s: ShowSession): number => (s.executed ? 100 : 0) + (s.deviated ? 40 : 0) + (s.rejected ? 20 : 0) + (s.blockedBy ? 30 : 0) + Math.min(s.tools, 8) * 3 + (s.trigger.includes('MANDATE_DRIFT') ? 15 : 0);
  const ranked = [...sessions].filter((s) => s.why).sort((a, b) => score(b) - score(a));
  const out: ShowSession[] = [];
  for (const s of ranked) {
    if (out.length >= max) break;
    if (out.some((o) => Math.abs(o.t - s.t) < 0.9 * DAY)) continue; // spread over the week
    out.push(s);
  }
  return out.sort((a, b) => a.t - b.t);
}

function wrap(s: string, width: number, maxLines: number): string[] {
  const words = s.split(' ');
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > width) {
      out.push(cur.trim());
      cur = w;
      if (out.length === maxLines) break;
    } else cur = `${cur} ${w}`;
  }
  if (out.length < maxLines && cur.trim()) out.push(cur.trim());
  if (out.length === maxLines && words.join(' ').length > out.join(' ').length) out[maxLines - 1] = `${out[maxLines - 1]!.replace(/[.,;]?$/, '')}…`;
  return out;
}

function sessionShape(s: ShowSession): { shape: 'dot' | 'up' | 'x' | 'ring'; color: string; size: number } {
  if (s.executed) return { shape: 'up', color: C.good, size: 7 };
  if (s.decision === 'PROPOSE') return { shape: 'x', color: C.bad, size: 5 }; // accepted by the model, blocked by code
  if (s.end !== 'HOLD' && s.end !== 'ACCEPTED') return { shape: 'x', color: C.warn, size: 5 }; // forced HOLD
  return s.tools > 0 ? { shape: 'ring', color: C.agent, size: 4.5 } : { shape: 'dot', color: '#c3cad3', size: 3.5 };
}

/** Week timeline: excess vs holding, every agent decision as a marker, three annotated decisions. */
export function timelineSvg(w: ShowWeek): string {
  const W = 1100;
  const H = 480;
  const L = 70;
  const R = W - 30;
  const T = 120;
  const B = H - 70;
  const main = w.passes[0] ?? null;
  const all: number[] = [0];
  for (const r of [...w.passes, ...(w.engine ? [w.engine] : [])]) for (const [, v] of r.series) all.push(v);
  for (const [, v] of w.farmer) all.push(v);
  for (const [, v] of w.unmanagedDaily) all.push(v);
  for (const r of [...w.passes, ...(w.engine ? [w.engine] : [])]) for (const [, v] of r.unmanaged) all.push(v);
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const pad = Math.max(10, (hi - lo) * 0.12);
  const x = scale(w.start, w.end, L, R);
  const y = scale(lo - pad, hi + pad, B, T);
  const out: string[] = [];
  out.push(text(24, 36, `${w.title}${w.heldOut ? ' (held out)' : ''} · ${dayLabel(w.start)} → ${dayLabel(w.end)} · REPLAY on mainnet data`, { size: 18, weight: 700 }));
  out.push(text(24, 58, 'Value vs simply holding the tokens. Every marker is one decision by the LLM agent.', { size: 13, fill: C.muted }));
  // grid
  for (const v of ticks(lo - pad, hi + pad, 5)) {
    out.push(`<line x1="${L}" x2="${R}" y1="${n(y(v))}" y2="${n(y(v))}" stroke="${v === 0 ? '#9aa4b1' : C.grid}" stroke-width="${v === 0 ? 1.2 : 1}"/>`);
    out.push(text(L - 8, y(v) + 4, usd(v), { size: 11, fill: C.muted, anchor: 'end' }));
  }
  for (let t = w.start; t <= w.end + 1; t += DAY) {
    out.push(`<line x1="${n(x(t))}" x2="${n(x(t))}" y1="${T}" y2="${B}" stroke="${C.grid}"/>`);
    if (t < w.end) out.push(text(x(t + DAY / 2), B + 18, dayLabel(t), { size: 11, fill: C.muted, anchor: 'middle' }));
  }
  out.push(text(R, T - 8, 'hold = $0', { size: 11, fill: C.muted, anchor: 'end' }));
  // lines (back to front)
  const unm = (main?.unmanaged.length ? main.unmanaged : w.engine?.unmanaged.length ? w.engine.unmanaged : w.unmanagedDaily) as Array<[number, number]>;
  out.push(line(unm.map(([t, v]) => [x(t), y(v)] as const), { stroke: C.unmanaged, width: 2, dash: '2 5' }));
  out.push(line(w.farmer.map(([t, v]) => [x(t), y(v)] as const), { stroke: C.farmer, width: 2, dash: '7 5' }));
  if (w.engine) out.push(line(w.engine.series.map(([t, v]) => [x(t), y(v)] as const), { stroke: C.engine, width: 2 }));
  for (const p of w.passes.slice(1)) out.push(line(p.series.map(([t, v]) => [x(t), y(v)] as const), { stroke: C.agent, width: 1.5, opacity: 0.3 }));
  if (main) out.push(line(main.series.map(([t, v]) => [x(t), y(v)] as const), { stroke: C.agent, width: 3.2 }));
  // markers on the main pass
  if (main) {
    const at = (t: number): number => {
      let best = main.series[0]?.[1] ?? 0;
      for (const [ts, v] of main.series) {
        if (ts > t) break;
        best = v;
      }
      return best;
    };
    for (const f of main.fires) if (f.executed) out.push(marker(x(f.t), y(at(f.t)), 'bar', C.rule, 6, `standing rule fired: ${f.action}`));
    for (const s of main.sessions) {
      const sh = sessionShape(s);
      out.push(marker(x(s.t), y(at(s.t)), sh.shape, sh.color, sh.size, `${dayLabel(s.t)} ${s.trigger.join('+')}: ${s.decision === 'HOLD' ? 'HOLD' : displayLabel(s.chosen)} — ${s.why}`));
    }
    // callouts
    const picks = notable(main.sessions, 3);
    picks.forEach((s, i) => {
      const px = x(s.t);
      const py = y(at(s.t));
      const bw = 300;
      const bx = Math.min(Math.max(L + 4, px - bw / 2), R - bw - 4);
      const by = i % 2 === 0 ? 74 : B - 112;
      const head = s.executed ? `Acted: ${displayLabel(s.chosen)}` : s.decision === 'PROPOSE' ? 'Proposed, blocked by a guardrail' : `Held (${s.tools} check${s.tools === 1 ? '' : 's'})`;
      const color = s.executed ? C.good : s.decision === 'PROPOSE' ? C.bad : C.agent;
      out.push(callout(px, py, bx, by, [head.slice(0, 44), ...wrap(s.why, 46, 2)], color, bw));
    });
  }
  // legend + stats
  out.push(
    legend(24, H - 22, [
      { color: C.agent, label: `LLM agent${w.passes.length > 1 ? ` (${w.passes.length} passes)` : ''}`, kind: 'line' },
      { color: C.engine, label: 'engine only', kind: 'line' },
      { color: C.farmer, label: 'naive farmer', kind: 'dash' },
      { color: C.unmanaged, label: 'unmanaged LP', kind: 'dash' },
      { color: C.good, label: 'acted', kind: 'up' },
      { color: C.agent, label: 'held after checking', kind: 'ring' },
      { color: C.bad, label: 'blocked', kind: 'x' },
      { color: C.rule, label: 'rule fired', kind: 'bar' },
    ], 14),
  );
  return svgDoc(W, H, out.join('\n'), `${w.title} decision timeline`);
}

interface Row {
  label: string;
  value: number | null;
  color: string;
  spread?: [number, number] | null;
}

function agentSpread(w: ShowWeek, f: (r: ShowRun) => number | null): { mean: number | null; spread: [number, number] | null } {
  const v = w.passes.map(f).filter((x): x is number => x !== null && Number.isFinite(x));
  if (!v.length) return { mean: null, spread: null };
  return { mean: v.reduce((a, b) => a + b, 0) / v.length, spread: v.length > 1 ? [Math.min(...v), Math.max(...v)] : null };
}

/** Scoreboard: worst week vs the risk budget (the headline) and value vs holding, per week. */
export function scoreboardSvg(weeks: readonly ShowWeek[]): string {
  const W = 1100;
  const rowH = 30;
  const groupH = rowH * 4 + 34;
  const H = 110 + weeks.length * groupH + 30;
  const out: string[] = [];
  out.push(text(24, 36, 'Risk first: the largest drop vs holding during the week, then the value added', { size: 18, weight: 700 }));
  out.push(text(24, 58, 'Same pot, same data, same costs. Agent bars = mean over passes, whiskers = range. Weekly risk budget: 3% of the pot.', { size: 13, fill: C.muted }));
  const L1 = 210;
  const R1 = 560;
  const L2 = 690;
  const R2 = W - 40;
  const nav0 = (w: ShowWeek): number => w.passes[0]?.navStart ?? w.engine?.navStart ?? 2000;
  const unmSeries = (w: ShowWeek): Array<[number, number]> => (w.passes[0]?.unmanaged.length ? w.passes[0].unmanaged : w.engine?.unmanaged.length ? w.engine.unmanaged : w.unmanagedDaily);
  const drop = (s: ReadonlyArray<readonly [number, number]>, w: ShowWeek): number | null => maxDropPct(s, nav0(w));
  const worstMax = Math.max(4, ...weeks.flatMap((w) => [...w.passes.map((p) => drop(p.series, w) ?? 0), drop(w.engine?.series ?? [], w) ?? 0, drop(w.farmer, w) ?? 0, drop(unmSeries(w), w) ?? 0]));
  const xw = scale(0, worstMax * 1.1, L1, R1);
  const vals = weeks.flatMap((w) => [...w.passes.map((p) => p.finalUsd), w.engine?.finalUsd ?? 0, w.farmerFinal ?? 0, w.unmanagedFinal ?? 0]);
  const vmax = Math.max(20, ...vals.map(Math.abs)) * 1.15;
  const xv = scale(-vmax, vmax, L2, R2);
  out.push(text((L1 + R1) / 2, 92, 'Largest drop vs holding (% of the pot)', { size: 12, weight: 700, fill: C.muted, anchor: 'middle' }));
  out.push(text((L2 + R2) / 2, 92, 'Value vs holding over the week ($)', { size: 12, weight: 700, fill: C.muted, anchor: 'middle' }));
  weeks.forEach((w, gi) => {
    const top = 110 + gi * groupH;
    out.push(text(24, top + 16, `${w.title}${w.heldOut ? ' · held out' : ''}`, { size: 14, weight: 700 }));
    const ag = agentSpread(w, (p) => drop(p.series, w));
    const av = agentSpread(w, (p) => p.finalUsd);
    const rows: Array<{ label: string; worst: Row; value: Row }> = [
      { label: 'LLM agent', worst: { label: '', value: ag.mean, color: C.agent, spread: ag.spread }, value: { label: '', value: av.mean, color: C.agent, spread: av.spread } },
      { label: 'engine only', worst: { label: '', value: w.engine ? drop(w.engine.series, w) : null, color: C.engine }, value: { label: '', value: w.engine?.finalUsd ?? null, color: C.engine } },
      { label: 'naive farmer', worst: { label: '', value: drop(w.farmer, w), color: C.farmer }, value: { label: '', value: w.farmerFinal, color: C.farmer } },
      { label: 'unmanaged LP', worst: { label: '', value: drop(unmSeries(w), w), color: C.unmanaged }, value: { label: '', value: w.unmanagedFinal, color: C.unmanaged } },
    ];
    rows.forEach((r, i) => {
      const yy = top + 28 + i * rowH;
      out.push(text(L1 - 12, yy + 15, r.label, { size: 13, anchor: 'end', weight: i === 0 ? 700 : 400 }));
      // worst week
      if (r.worst.value !== null) {
        const over = r.worst.value > w.budgetPct + 1e-9;
        out.push(`<rect x="${L1}" y="${yy + 4}" width="${n(Math.max(1.5, xw(r.worst.value) - L1))}" height="16" rx="4" fill="${r.worst.color}" opacity="${i === 0 ? 1 : 0.75}"/>`);
        if (r.worst.spread) out.push(`<line x1="${n(xw(r.worst.spread[0]))}" x2="${n(xw(r.worst.spread[1]))}" y1="${yy + 12}" y2="${yy + 12}" stroke="${C.ink}" stroke-width="1.5"/>`);
        out.push(text(xw(r.worst.value) + 6, yy + 16, `${pct(r.worst.value)}${over ? '  over budget' : ''}`, { size: 12, fill: over ? C.bad : C.ink, weight: over ? 700 : 400 }));
      }
      // value vs hold
      if (r.value.value !== null) {
        const x0 = xv(0);
        const x1 = xv(r.value.value);
        out.push(`<rect x="${n(Math.min(x0, x1))}" y="${yy + 4}" width="${n(Math.max(1.5, Math.abs(x1 - x0)))}" height="16" rx="4" fill="${r.value.color}" opacity="${i === 0 ? 1 : 0.75}"/>`);
        if (r.value.spread) out.push(`<line x1="${n(xv(r.value.spread[0]))}" x2="${n(xv(r.value.spread[1]))}" y1="${yy + 12}" y2="${yy + 12}" stroke="${C.ink}" stroke-width="1.5"/>`);
        out.push(text(r.value.value >= 0 ? x1 + 6 : x1 - 6, yy + 16, usd(r.value.value), { size: 12, anchor: r.value.value >= 0 ? 'start' : 'end' }));
      }
    });
    // budget line + zero line
    out.push(`<line x1="${n(xw(w.budgetPct))}" x2="${n(xw(w.budgetPct))}" y1="${top + 24}" y2="${top + 28 + 4 * rowH}" stroke="${C.bad}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
    out.push(text(xw(w.budgetPct) + 4, top + 22, `risk budget ${w.budgetPct}%`, { size: 11, fill: C.bad }));
    out.push(`<line x1="${n(xv(0))}" x2="${n(xv(0))}" y1="${top + 24}" y2="${top + 28 + 4 * rowH}" stroke="#9aa4b1"/>`);
  });
  out.push(text(24, H - 14, 'REPLAY on historical Hedera mainnet data (SaucerSwap). Not profit, not a forecast. Farmer drop from daily values (others hourly).', { size: 11, fill: C.muted }));
  return svgDoc(W, H, out.join('\n'), 'risk and value scoreboard');
}

/** What the agent decided, per week: held vs acted vs blocked, how much it checked first. */
export function decisionsSvg(weeks: readonly ShowWeek[]): string {
  const W = 1100;
  const rowH = 54;
  const H = 120 + weeks.length * rowH + 40;
  const out: string[] = [];
  out.push(text(24, 36, 'How it decides: holds unless an option clearly beats holding after costs', { size: 18, weight: 700 }));
  out.push(text(24, 58, 'Every session of the first pass. "Checked" = investigated with tools before deciding.', { size: 13, fill: C.muted }));
  const L = 220;
  const R = 820;
  const cats = [
    { key: 'acted', label: 'acted', color: C.good },
    { key: 'checked', label: 'held after checking', color: C.agent },
    { key: 'quick', label: 'held (engine view clear)', color: '#c3cad3' },
    { key: 'blocked', label: 'blocked by a guardrail', color: C.bad },
  ] as const;
  out.push(legend(L, 92, cats.map((c) => ({ color: c.color, label: c.label, kind: 'dot' as const })), 18));
  weeks.forEach((w, i) => {
    const p = w.passes[0];
    const yy = 112 + i * rowH;
    out.push(text(L - 12, yy + 22, `${w.title}${w.heldOut ? ' · held out' : ''}`, { size: 13, anchor: 'end', weight: 700 }));
    if (!p) {
      out.push(text(L, yy + 22, 'no LLM run yet', { size: 12, fill: C.muted }));
      return;
    }
    const cnt = { acted: 0, checked: 0, quick: 0, blocked: 0 };
    for (const s of p.sessions) {
      if (s.executed) cnt.acted += 1;
      else if (s.decision === 'PROPOSE' || (s.end !== 'HOLD' && s.end !== 'ACCEPTED')) cnt.blocked += 1;
      else if (s.tools > 0) cnt.checked += 1;
      else cnt.quick += 1;
    }
    const total = p.sessions.length || 1;
    let cx = L;
    for (const c of cats) {
      const v = cnt[c.key];
      if (!v) continue;
      const wdt = ((R - L) * v) / total;
      out.push(`<rect x="${n(cx)}" y="${yy + 6}" width="${n(wdt)}" height="26" fill="${c.color}"><title>${esc(`${c.label}: ${v}`)}</title></rect>`);
      if (wdt > 22) out.push(text(cx + wdt / 2, yy + 24, String(v), { size: 12, weight: 700, fill: c.key === 'quick' ? C.ink : '#fff', anchor: 'middle' }));
      cx += wdt;
    }
    const tools = p.sessions.reduce((a, s) => a + s.tools, 0);
    const dev = p.sessions.filter((s) => s.deviated).length;
    const fires = p.fires.filter((f) => f.executed).length;
    out.push(text(R + 16, yy + 16, `${p.sessions.length} sessions · ${tools} tool checks`, { size: 12 }));
    out.push(text(R + 16, yy + 32, `${dev} differed from the engine · ${fires} rule fires`, { size: 12, fill: C.muted }));
  });
  return svgDoc(W, H, out.join('\n'), 'decision mix');
}

export interface AnatomyStep {
  title: string;
  lines: string[];
  color: string;
}

/** One real decision end to end (left → right). */
export function anatomySvg(heading: string, steps: readonly AnatomyStep[], footer: string): string {
  const W = 1100;
  const H = 256;
  const out: string[] = [];
  out.push(text(24, 36, heading, { size: 18, weight: 700 }));
  const L = 24;
  const gap = 14;
  const bw = (W - 2 * L - gap * (steps.length - 1)) / steps.length;
  steps.forEach((s, i) => {
    const bx = L + i * (bw + gap);
    const by = 62;
    out.push(`<rect x="${n(bx)}" y="${by}" width="${n(bw)}" height="150" rx="10" fill="#f8fafc" stroke="${s.color}" stroke-width="2"/>`);
    out.push(`<rect x="${n(bx)}" y="${by}" width="${n(bw)}" height="6" rx="3" fill="${s.color}"/>`);
    out.push(text(bx + 10, by + 28, `${i + 1}. ${s.title}`, { size: 13, weight: 700, fill: s.color }));
    let ly = by + 50;
    for (const l of s.lines) {
      for (const part of wrap(l, Math.floor(bw / 7.1), 3)) {
        out.push(text(bx + 10, ly, part, { size: 11.5 }));
        ly += 15;
      }
      ly += 4;
    }
    if (i < steps.length - 1) out.push(`<path d="M${n(bx + bw + 2)} ${by + 75} l${gap - 4} 0" stroke="${C.muted}" stroke-width="2" marker-end="url(#arr)"/>`);
  });
  out.push(text(24, H - 20, footer, { size: 12, fill: C.muted }));
  const defs = `<defs><marker id="arr" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="${C.muted}"/></marker></defs>`;
  return svgDoc(W, H, defs + out.join('\n'), 'anatomy of one decision');
}

export interface InsightCard {
  title: string;
  quote: string;
  /** true = the agent's own words (shown in quotes, italic); false = a fact from the record. */
  verbatim: boolean;
  evidence: string;
  color: string;
}

/** "What the agent caught": a strip of cards, each one real moment (a quote from the agent or the code) + evidence. */
export function insightsSvg(heading: string, cards: readonly InsightCard[]): string {
  const W = 1100;
  const cols = Math.min(cards.length, 4);
  const gap = 14;
  const L = 24;
  const cw = (W - 2 * L - gap * (cols - 1)) / cols;
  const ch = 150;
  const rows = Math.ceil(cards.length / cols);
  const H = 64 + rows * (ch + gap) + 10;
  const out: string[] = [text(24, 36, heading, { size: 18, weight: 700 })];
  cards.forEach((c, i) => {
    const bx = L + (i % cols) * (cw + gap);
    const by = 56 + Math.floor(i / cols) * (ch + gap);
    out.push(`<rect x="${n(bx)}" y="${n(by)}" width="${n(cw)}" height="${ch}" rx="12" fill="#fff" stroke="${c.color}" stroke-width="2"/>`);
    out.push(`<circle cx="${n(bx + 20)}" cy="${n(by + 24)}" r="7" fill="${c.color}"/>`);
    let ly = by + 29;
    for (const part of wrap(c.title, Math.floor(cw / 8.2), 2)) {
      out.push(text(bx + 36, ly, part, { size: 14, weight: 700, fill: c.color }));
      ly += 18;
    }
    ly += 6;
    for (const part of wrap(c.verbatim ? `“${c.quote}”` : c.quote, Math.floor(cw / 6.6), 4)) {
      out.push(text(bx + 14, ly, part, { size: 12, italic: c.verbatim }));
      ly += 16;
    }
    out.push(text(bx + 14, by + ch - 14, c.evidence.slice(0, Math.floor(cw / 6.2)), { size: 11, fill: C.muted }));
  });
  return svgDoc(W, H, out.join('\n'), heading);
}

export interface Kpi {
  big: string;
  label: string;
  sub?: string;
  color?: string;
}

export function indexHtml(title: string, tagline: string, kpis: readonly Kpi[], sections: ReadonlyArray<{ svg: string; caption: string }>, foot: string): string {
  const tile = (k: Kpi) =>
    `<div class="kpi"><div class="big" style="color:${k.color ?? C.agent}">${esc(k.big)}</div><div class="lbl">${esc(k.label)}</div>${k.sub ? `<div class="sub">${esc(k.sub)}</div>` : ''}</div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
body{margin:0;background:#f3f5f8;color:${C.ink};font-family:${esc("system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif")}}
main{max-width:1140px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:30px;margin:0 0 6px} .tag{color:${C.muted};font-size:16px;margin:0 0 22px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-bottom:26px}
.kpi{background:#fff;border:1px solid ${C.grid};border-radius:14px;padding:16px 18px}
.big{font-size:30px;font-weight:800;line-height:1.1} .lbl{font-size:14px;margin-top:6px;font-weight:600} .sub{font-size:12px;color:${C.muted};margin-top:4px}
figure{margin:0 0 22px} figure svg{width:100%;height:auto;display:block} figcaption{font-size:13px;color:${C.muted};margin:6px 4px 0}
.foot{font-size:12px;color:${C.muted};margin-top:26px}
</style></head><body><main>
<h1>${esc(title)}</h1><p class="tag">${esc(tagline)}</p>
<div class="kpis">${kpis.map(tile).join('')}</div>
${sections.map((s) => `<figure>${s.svg}<figcaption>${esc(s.caption)}</figcaption></figure>`).join('\n')}
<p class="foot">${esc(foot)}</p>
</main></body></html>`;
}
