// Landing page (#/ and #/overview). One idea per section; every number is computed from the exported data.
import { h } from '../dom.js';
import { landingFacts } from './landing-data.js';
import { badWeekSection, fillResults, resultsSection } from './landing-results.js';
import { closingCta, hero, howItWorks, idea, proofStrip, sideBySide, verify } from './landing-sections.js';
import { fillStory, storySection } from './landing-story.js';

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Scroll reveal. Elements are only hidden once the observer has actually reported them off-screen, so content stays
 * visible where IntersectionObserver never runs (no-JS-animation environments, some headless renderers).
 */
function revealer() {
  if (!('IntersectionObserver' in window) || reducedMotion()) return { observe() {}, disconnect() {} };
  const reported = new WeakSet();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const el = e.target;
        if (e.isIntersecting) {
          if (el.classList.contains('pending')) {
            // let the hidden state paint once, then animate in
            requestAnimationFrame(() => {
              el.classList.remove('pending');
              el.classList.add('in');
            });
          } else el.classList.add('in');
          io.unobserve(el);
        } else if (!reported.has(el)) el.classList.add('pending');
        reported.add(el);
      }
    },
    { rootMargin: '0px 0px -6% 0px', threshold: 0.06 },
  );
  return {
    observe(root) {
      for (const el of root.querySelectorAll('.reveal:not(.in)')) io.observe(el);
    },
    disconnect: () => io.disconnect(),
  };
}

export async function render(root, ctx) {
  const { index } = ctx;
  const f = landingFacts(index);
  const charts = [];
  const rv = revealer();
  const lp = h('div', { class: 'lp' });
  root.append(lp);

  const results = resultsSection(f);
  const story = storySection();
  const seeResults = () => {
    results.el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
    results.el.focus({ preventScroll: true });
  };

  lp.append(
    hero(f, seeResults),
    ...[proofStrip(f), idea(), howItWorks(f), story.el, results.el, badWeekSection(ctx, f), verify(f), sideBySide(ctx, f), closingCta()].filter(Boolean),
  );
  rv.observe(lp);

  // async fills (run files)
  const jobs = [
    fillStory(story.body, ctx, f).catch((e) => story.body.replaceChildren(h('div', { class: 'empty' }, `Could not load the live decision (${e?.message ?? e}).`))),
    fillResults(results, ctx, f)
      .then((c) => {
        if (!c) return;
        if (ctx.alive()) charts.push(c);
        else c.destroy();
      })
      .catch((e) => results.chartEl.append(h('div', { class: 'empty' }, `Could not load the results (${e?.message ?? e}).`))),
  ];
  Promise.all(jobs).then(() => {
    if (ctx.alive()) rv.observe(lp);
  });

  return () => {
    rv.disconnect();
    charts.forEach((c) => c.destroy());
  };
}
