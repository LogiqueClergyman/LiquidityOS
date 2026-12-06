// Landing section 5: one real live decision, step by step (situation → proposal → engine check → executed → receipt).
import { loadRun } from '../data.js';
import { ext, h } from '../dom.js';
import { longDateTime, pct } from '../fmt.js';
import { DEFAULT_TOPIC, runHref, topicUrl, txUrl } from '../links.js';
import { modelLabel } from '../model.js';
import { modelColor, shortModel } from '../theme.js';
import { decisionStory } from './landing-data.js';
import { lpHead } from './landing-sections.js';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const trimNum = (x, dp = 1) => (isNum(x) ? String(Number(x.toFixed(dp))) : '?');

/** The section shell (filled once the live run file is loaded). */
export function storySection() {
  const body = h('div', { class: 'story reveal' }, h('div', { class: 'loading' }, 'Loading the decision…'));
  const el = h('section', { class: 'lp-section', 'aria-labelledby': 'story-title' }, h('div', { class: 'lp-wrap' }, lpHead('A real decision', 'It saw the risk, and moved.', 'One live decision on Hedera testnet, from the first look to the public receipt.', { id: 'story-title' }), body));
  return { el, body };
}

export async function fillStory(body, ctx, f) {
  const { index } = ctx;
  const rc = f.verified;
  const summary = rc ? index.runs.find((r) => r.runId === rc.runId) : null;
  const detail = summary ? await loadRun(summary).catch(() => null) : null;
  if (!ctx.alive()) return;
  const st = decisionStory(index, f, detail);
  const topic = f.live?.hcsTopic ?? DEFAULT_TOPIC;
  const model = shortModel(modelLabel(index, st.model));
  const pool = `${st.chosen.pool} ±${trimNum(st.chosen.width)}%`;
  const firstTx = st.txIds.map((t) => txUrl(t, f.live?.explorerBase)).find(Boolean);

  const step = (cls, k, v, t) => h('li', { class: `story-step ${cls}`.trim() }, h('div', { class: 'story-k' }, k), h('div', { class: 'story-v' }, v), h('p', { class: 'story-t' }, t));
  const steps = h(
    'ol',
    { class: 'story-steps' },
    step('risk', 'Situation', `${Math.round(st.situationWorst)}%`, ['Simulated worst week of the position it was holding. ', h('b', null, `Far over the ${pct(f.budget, 0)} limit.`)]),
    step('', 'Proposal', `${trimNum(st.chosen.frac)}%`, ['of the pot into ', h('b', null, pool), ` with a ${trimNum(st.stopLoss)}% stop-loss. The engine’s own pick was ${trimNum(st.engine.frac)}%.`]),
    step('', 'Engine check', `${trimNum(st.proposalWorst)}%`, [`Worst simulated week, against the ${pct(f.budget, 0)} limit. `, h('b', null, 'Approved.')]),
    step('', 'Executed', 'Testnet', ['Exit, burn, two swaps and a mint, as real Hedera testnet transactions. ', firstTx ? ext(firstTx, 'See it') : null]),
    step('ok', 'Receipt', `#${st.receipt}`, ['On Hedera Consensus Service. ', h('b', null, `Verify passes ${st.checks}.`)]),
  );
  const sessionHref = st.runId ? runHref(st.runId, st.sessionIndex ?? null) : '#/live';
  body.replaceChildren(
    h(
      'div',
      { class: 'story-meta' },
      h('i', { class: 'dot', style: `--c:${modelColor(st.model, index)}`, 'aria-hidden': 'true' }),
      h('b', null, model),
      h('span', { 'aria-hidden': 'true' }, '·'),
      h('span', null, isNum(st.t) ? longDateTime(st.t) : 'live on Hedera testnet'),
      h('span', { class: 'tag testnet' }, 'Testnet'),
    ),
    steps,
    h(
      'div',
      { class: 'story-bottom' },
      h('blockquote', { class: 'story-quote' }, h('div', { class: 'story-k' }, 'In its own words'), h('p', null, st.why ?? 'Exit to a small SAUCE/HBAR leg with a stop-loss: the current position breaches the risk budget.')),
      h(
        'div',
        { class: 'story-picks' },
        h('div', { class: 'pick' }, h('span', null, `${model} chose`), h('b', null, st.chosenText)),
        h('div', { class: 'pick engine' }, h('span', null, 'Engine’s pick'), h('b', null, st.engineText)),
        h('div', { class: 'pick engine' }, h('span', null, 'Receipt'), h('b', null, ext(topicUrl(topic, f.live?.explorerBase), `HCS topic ${topic}, #${st.receipt}`))),
        h('a', { class: 'more', href: sessionHref }, 'Open this session in the explorer'),
      ),
    ),
  );
}
