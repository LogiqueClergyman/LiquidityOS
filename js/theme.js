// One palette for every chart, legend and marker (Apple dark-mode system colours).
// Series: engine teal, Nemotron green, Gemini purple, Claude Sonnet orange, Claude Opus coral,
// naive farmer yellow (dashed), passive pool gray, hold = the 0 line in white at low opacity.

export const COLORS = {
  engine: '#64D2FF',
  nemotron: '#30D158',
  gemini: '#BF5AF2',
  sonnet: '#FF9F0A',
  opus: '#FF6961',
  farmer: '#FFD60A',
  unmanaged: '#8E8E93', // passive pool
  hold: 'rgba(255,255,255,0.38)',
  static: '#636366',
  accent: '#B387E8',
  pink: '#F6C6E2',
  grid: 'rgba(255,255,255,0.06)',
  axis: '#86868B',
  pos: '#30D158',
  neg: '#FF453A',
  warn: '#FFD60A',
  budget: '#FF453A',
};

/** The "Midnight bloom" stops (hero + closing call-to-action only). */
export const BLOOM = ['#12142E', '#4C3894', '#B387E8', '#F6C6E2'];

const KNOWN = [
  [/nemotron|nvidia/i, COLORS.nemotron],
  [/gemini|google/i, COLORS.gemini],
  [/opus/i, COLORS.opus],
  [/sonnet|claude|anthropic|haiku/i, COLORS.sonnet],
  [/gpt|openai/i, '#0A84FF'],
];
const EXTRA = ['#0A84FF', '#5E5CE6', '#FF375F', '#66D4CF', '#AC8EF0', '#FFB340'];

/** Stable colour per model id (engine = teal). */
export function modelColor(id, index) {
  if (!id) return COLORS.unmanaged;
  if (/^engine|earn-\d/i.test(id)) return COLORS.engine;
  const m = index?.models?.find((x) => x.id === id);
  if (m?.decider === 'engine') return COLORS.engine;
  if (m?.decider === 'baseline') return /farmer/i.test(id) ? COLORS.farmer : COLORS.unmanaged;
  for (const [re, c] of KNOWN) if (re.test(id)) return c;
  const agents = (index?.models ?? []).filter((x) => x.decider === 'agent').map((x) => x.id);
  const i = agents.indexOf(id);
  return EXTRA[(i >= 0 ? i : [...id].reduce((a, ch) => a + ch.charCodeAt(0), 0)) % EXTRA.length];
}

/** Colour of a baseline / strategy role. */
export const roleColor = (role) => COLORS[role] ?? COLORS.static;

/** Short display name of a model (legends, end-of-line labels). */
export function shortModel(label) {
  return String(label ?? '')
    .replace(/\s*\(no LLM\)/i, '')
    .replace(/^Engine only$/i, 'Engine alone')
    .replace(/\s*\(NVIDIA\)/i, '')
    .replace(/ 3\.5 Super/i, ' 3.5');
}

/**
 * Session kinds on the run timeline. Colour null = the run's own series colour; shape always differs, so the kind
 * never depends on colour alone.
 */
export const KINDS = {
  executed: { label: 'Executed', color: null, shape: 'circle' },
  deviated: { label: 'Overruled the engine', color: null, shape: 'diamond' },
  rejected: { label: 'Rejected, then corrected', color: '#FF453A', shape: 'triangle' },
  forced: { label: 'Forced hold', color: '#FFD60A', shape: 'square' },
  hold: { label: 'Hold', color: '#636366', shape: 'dot' },
};
export const KIND_ORDER = ['executed', 'deviated', 'rejected', 'forced', 'hold'];
export const kindColor = (kind, seriesColor) => KINDS[kind]?.color ?? seriesColor ?? '#FFFFFF';
