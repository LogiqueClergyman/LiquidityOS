// Colour-blind-safe palette (Okabe–Ito based), consistent across views.

export const COLORS = {
  engine: '#56B4E9', // sky blue
  farmer: '#F0E442', // yellow
  unmanaged: '#A3ACB9', // grey
  hold: '#E6EDF3', // the 0 line
  static: '#B79FE0',
  grid: 'rgba(148,163,184,0.12)',
  axis: '#8B98A9',
  pos: '#3DD6A3',
  neg: '#FF8A65',
};

const MODEL_PALETTE = ['#009E73', '#CC79A7', '#E69F00', '#D55E00', '#4A9FE0', '#C9C35A'];
const KNOWN = [
  [/nemotron|nvidia/i, '#009E73'], // bluish green
  [/gemini|google/i, '#CC79A7'], // reddish purple
  [/opus/i, '#D55E00'], // vermillion
  [/claude|anthropic|sonnet|haiku/i, '#E69F00'], // orange
  [/gpt|openai/i, '#4A9FE0'], // blue
];

/** Stable colour per model id (engine = sky blue). */
export function modelColor(id, index) {
  if (!id) return COLORS.unmanaged;
  if (/^engine|earn-\d/i.test(id)) return COLORS.engine;
  const m = index?.models?.find((x) => x.id === id);
  if (m?.decider === 'engine') return COLORS.engine;
  if (m?.decider === 'baseline') return /farmer/i.test(id) ? COLORS.farmer : COLORS.unmanaged;
  for (const [re, c] of KNOWN) if (re.test(id)) return c;
  const agents = (index?.models ?? []).filter((x) => x.decider === 'agent').map((x) => x.id);
  const i = agents.indexOf(id);
  return MODEL_PALETTE[(i >= 0 ? i : [...id].reduce((a, ch) => a + ch.charCodeAt(0), 0)) % MODEL_PALETTE.length];
}

/** Colour of a baseline / strategy role. */
export const roleColor = (role) => COLORS[role] ?? COLORS.static;

/** Session kinds on the run timeline (colour + shape, never colour alone). */
export const KINDS = {
  executed: { label: 'Executed proposal', color: '#FFFFFF', shape: 'circle' },
  deviated: { label: 'Deviated from engine', color: '#E69F00', shape: 'diamond' },
  rejected: { label: 'Rejected → corrected', color: '#FF7043', shape: 'triangle' },
  forced: { label: 'Forced hold / blocked', color: '#F0E442', shape: 'square' },
  hold: { label: 'HOLD', color: '#6B7486', shape: 'dot' },
};
export const KIND_ORDER = ['executed', 'deviated', 'rejected', 'forced', 'hold'];
