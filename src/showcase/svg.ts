/**
 * Minimal SVG chart primitives for the judge-facing showcase (no dependencies). Every chart is a standalone SVG with
 * its own white card background, so it renders the same in a browser, in GitHub's light and dark README themes and in
 * a screen recording. Hover tooltips use <title> (browsers only; GitHub shows SVGs as images).
 */

export const C = {
  ink: '#1f2933',
  muted: '#6b7785',
  grid: '#e6e9ee',
  card: '#ffffff',
  agent: '#2563eb', // the LLM agent
  engine: '#94a3b8', // engine-only decider
  farmer: '#f59e0b', // naive farmer
  unmanaged: '#ef4444', // unmanaged LP
  hold: '#111827',
  good: '#16a34a',
  warn: '#d97706',
  bad: '#dc2626',
  rule: '#7c3aed',
  band: 'rgba(220,38,38,0.08)',
} as const;

export const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function n(x: number, d = 1): string {
  return Number.isFinite(x) ? x.toFixed(d) : '0';
}

export function svgDoc(w: number, h: number, body: string, label: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}" font-family="${FONT}">`,
    `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="${C.card}" stroke="${C.grid}"/>`,
    body,
    '</svg>',
  ].join('\n');
}

export function text(x: number, y: number, s: string, o: { size?: number; weight?: number | string; fill?: string; anchor?: 'start' | 'middle' | 'end'; italic?: boolean } = {}): string {
  return `<text x="${n(x)}" y="${n(y)}" font-size="${o.size ?? 13}" font-weight="${o.weight ?? 400}" fill="${o.fill ?? C.ink}" text-anchor="${o.anchor ?? 'start'}"${o.italic ? ' font-style="italic"' : ''}>${esc(s)}</text>`;
}

export interface Scale {
  (v: number): number;
  d0: number;
  d1: number;
}

export function scale(d0: number, d1: number, r0: number, r1: number): Scale {
  const span = d1 - d0 || 1;
  const f = ((v: number) => r0 + ((v - d0) / span) * (r1 - r0)) as Scale;
  f.d0 = d0;
  f.d1 = d1;
  return f;
}

/** "Nice" ticks for a numeric range (≈ count ticks). */
export function ticks(lo: number, hi: number, count = 5): number[] {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.abs(v) < 1e-9 ? 0 : v);
  return out;
}

export function path(points: ReadonlyArray<readonly [number, number]>): string {
  return points.map(([x, y], i) => `${i ? 'L' : 'M'}${n(x)} ${n(y)}`).join(' ');
}

export function line(points: ReadonlyArray<readonly [number, number]>, o: { stroke: string; width?: number; dash?: string; opacity?: number }): string {
  if (points.length < 2) return '';
  return `<path d="${path(points)}" fill="none" stroke="${o.stroke}" stroke-width="${o.width ?? 2}" stroke-linejoin="round" stroke-linecap="round"${o.dash ? ` stroke-dasharray="${o.dash}"` : ''}${o.opacity !== undefined ? ` opacity="${o.opacity}"` : ''}/>`;
}

export type MarkerShape = 'dot' | 'up' | 'x' | 'ring' | 'bar';

export function marker(x: number, y: number, shape: MarkerShape, fill: string, size = 6, title?: string): string {
  const t = title ? `<title>${esc(title)}</title>` : '';
  switch (shape) {
    case 'up':
      return `<path d="M${n(x)} ${n(y - size * 1.2)} L${n(x + size)} ${n(y + size * 0.8)} L${n(x - size)} ${n(y + size * 0.8)} Z" fill="${fill}" stroke="#fff" stroke-width="1.5">${t}</path>`;
    case 'x':
      return `<g stroke="${fill}" stroke-width="2.6" stroke-linecap="round">${t}<path d="M${n(x - size)} ${n(y - size)} L${n(x + size)} ${n(y + size)} M${n(x + size)} ${n(y - size)} L${n(x - size)} ${n(y + size)}"/></g>`;
    case 'ring':
      return `<circle cx="${n(x)}" cy="${n(y)}" r="${size}" fill="#fff" stroke="${fill}" stroke-width="2">${t}</circle>`;
    case 'bar':
      return `<rect x="${n(x - 1.5)}" y="${n(y - size)}" width="3" height="${n(size * 2)}" fill="${fill}" rx="1">${t}</rect>`;
    default:
      return `<circle cx="${n(x)}" cy="${n(y)}" r="${size}" fill="${fill}" stroke="#fff" stroke-width="1.5">${t}</circle>`;
  }
}

/** A rounded label box with a leader line to (px, py). */
export function callout(px: number, py: number, bx: number, by: number, lines: readonly string[], color: string, width = 210): string {
  const h = 10 + lines.length * 16;
  const lead = `<path d="M${n(px)} ${n(py)} L${n(bx + width / 2)} ${n(by + (by > py ? 0 : h))}" stroke="${color}" stroke-width="1.2" fill="none" stroke-dasharray="3 3"/>`;
  const box = `<rect x="${n(bx)}" y="${n(by)}" width="${width}" height="${h}" rx="8" fill="#fff" stroke="${color}" stroke-width="1.5"/>`;
  const body = lines.map((l, i) => text(bx + 10, by + 19 + i * 16, l, { size: 12, weight: i === 0 ? 700 : 400, fill: i === 0 ? color : C.ink })).join('');
  return lead + box + body;
}

/** Legend row: [color, label, kind]. */
export function legend(x: number, y: number, items: ReadonlyArray<{ color: string; label: string; kind: 'line' | 'dash' | 'dot' | 'up' | 'x' | 'ring' | 'bar' }>, gap = 22): string {
  let cx = x;
  const out: string[] = [];
  for (const it of items) {
    if (it.kind === 'line' || it.kind === 'dash') out.push(line([[cx, y - 4], [cx + 22, y - 4]], { stroke: it.color, width: it.kind === 'line' ? 3 : 2, ...(it.kind === 'dash' ? { dash: '5 4' } : {}) }));
    else out.push(marker(cx + 11, y - 4, it.kind, it.color, 5));
    out.push(text(cx + 28, y, it.label, { size: 12, fill: C.muted }));
    cx += 28 + it.label.length * 6.6 + gap;
  }
  return out.join('');
}
