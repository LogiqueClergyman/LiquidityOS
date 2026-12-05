#!/usr/bin/env node
/**
 * research/13 probe: expected cost of ONE agent session (multi-call tool loop) per model, with prompt caching.
 * Pure arithmetic, no network. Prices: see PRICES (sources + retrieval date in research/13 §5).
 *
 * Session model (client-held transcript, full history resent every call):
 *   call 1 input  = static prefix S (tools + tool-use system prompt + system prompt) + briefing Bf
 *   call i input  = S + Bf + sum_{j<i}(assistant output o_j incl. thinking/progress blocks + tool results r_j)
 * Anthropic caching: explicit breakpoint at the end of `system` (TTL configurable) + top-level automatic breakpoint
 * (5m) that moves to the last block, so on call i everything up to the end of call i-1's input is a cache READ, and the
 * new suffix (o_{i-1} + r_{i-1}, or Bf on call 1) is a cache WRITE. The static prefix is cold on the first call of a
 * session unless a previous session ran within the TTL (`warmStatic`).
 * OpenAI-compatible providers: automatic prefix caching; prefix of previous request read at the cache-read price when
 * >= minimum; new tokens at input price (+ write premium where the provider charges one).
 */

const PRICES = {
  // USD per MTok. Anthropic: platform.claude.com/docs/en/about-claude/pricing (2026-12-05).
  'claude-sonnet-5-5': { in: 2, out: 10, read: 0.1, w5m: 2.5, w1h: 4, kind: 'anthropic' },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, read: 0.01, w5m: 0.125, w1h: 0.2, kind: 'anthropic' },
  // OpenAI first party: developers.openai.com/api/docs/models/gpt-6-luna (2026-12-05). Auto cache, write 1.25x.
  'gpt-6-luna (OpenAI)': { in: 0.1, out: 0.5, read: 0.01, write: 0.125, kind: 'auto' },
  // DeepSeek first party: api-docs.deepseek.com/quick_start/pricing (2026-12-05), deepseek-flash, PEAK hours. Off-peak = half.
  'deepseek-flash (peak)': { in: 0.3, out: 1.2, read: 0.006, write: 0.3, kind: 'auto' },
  'deepseek-flash (off-peak)': { in: 0.15, out: 0.6, read: 0.003, write: 0.15, kind: 'auto' },
  // OpenRouter /api/v1/models (2026-12-05), first-party endpoints where listed.
  'qwen3.8-flash (OR/Alibaba)': { in: 0.15, out: 0.47, read: 0.016, write: 0.15, kind: 'auto' },
  'glm-5.3-flash (OR/Z.AI)': { in: 0.15, out: 0.5, read: 0.03, write: 0.15, kind: 'auto' },
  'gemini-3.5-flash-lite (OR/AI Studio)': { in: 0.3, out: 2.5, read: 0.03, write: 0.3, kind: 'auto' },
};

/** @param {object} m price row  @param {object} p session params */
function sessionCost(m, p) {
  const { S, Bf, calls, o, oLast, r, T, staticTtl = '5m', warmStatic = false } = p;
  let usd = 0;
  let prevInput = 0; // total input tokens of the previous call (its prefix is cached for this call)
  let inputTotal = 0;
  let outputTotal = 0;
  let hist = 0;
  for (let i = 1; i <= calls; i++) {
    const out = (i === calls ? oLast : o) + T;
    const input = S + Bf + hist;
    inputTotal += input;
    outputTotal += out;
    if (m.kind === 'anthropic') {
      if (i === 1) {
        // static prefix: read if warm, else written at its TTL rate; briefing written at 5m
        usd += warmStatic ? S * m.read : S * (staticTtl === '1h' ? m.w1h : m.w5m);
        usd += Bf * m.w5m;
      } else {
        usd += prevInput * m.read + (input - prevInput) * m.w5m;
      }
    } else {
      // automatic prefix caching (assume the previous request's prefix is hit; first call: static warm if warmStatic)
      if (i === 1) usd += warmStatic ? S * m.read + Bf * m.write : (S + Bf) * m.write;
      else usd += prevInput * m.read + (input - prevInput) * m.write;
    }
    usd += out * m.out;
    prevInput = input;
    hist += out + r; // assistant turn (incl. thinking blocks, resent as input) + tool results
  }
  return { usd: usd / 1e6, inputTotal, outputTotal };
}

const base = { S: 5000, Bf: 1500, r: 450, o: 220, oLast: 450 };
const scenarios = [
  { name: 'typical: 4 calls, no thinking', ...base, calls: 4, T: 0 },
  { name: 'typical: 4 calls, thinking 800/call', ...base, calls: 4, T: 800 },
  { name: 'heavy: 7 calls (1 rejection), thinking 800/call', ...base, calls: 7, T: 800 },
  { name: 'max: 10 calls, thinking 1500/call', ...base, calls: 10, T: 1500 },
];

const rows = [];
for (const sc of scenarios) {
  for (const [name, m] of Object.entries(PRICES)) {
    const c = sessionCost(m, sc);
    const warm = sessionCost(m, { ...sc, warmStatic: true });
    rows.push({ scenario: sc.name, model: name, usdCold: +c.usd.toFixed(5), usdWarmStatic: +warm.usd.toFixed(5), inTok: c.inputTotal, outTok: c.outputTotal });
  }
}
console.table(rows);

// No-cache comparison for Sonnet (shows the value of caching inside a session)
const noCache = (m, sc) => {
  const s = sessionCost({ ...m, read: m.in, w5m: m.in, w1h: m.in }, sc);
  return s.usd;
};
console.log('\nSonnet 5.5 typical/no-thinking: cached', sessionCost(PRICES['claude-sonnet-5-5'], scenarios[0]).usd.toFixed(4), 'vs uncached', noCache(PRICES['claude-sonnet-5-5'], scenarios[0]).toFixed(4));
console.log('Sonnet 5.5 heavy: cached', sessionCost(PRICES['claude-sonnet-5-5'], scenarios[2]).usd.toFixed(4), 'vs uncached', noCache(PRICES['claude-sonnet-5-5'], scenarios[2]).toFixed(4));

// Static-prefix TTL economics for live cadence: 1h write premium vs chance the next session starts within 1h.
const sp = PRICES['claude-sonnet-5-5'];
const premium = base.S * (sp.w1h - sp.w5m);
const saving = base.S * (sp.w5m - sp.read);
console.log(`\nStatic prefix ${base.S} tok on Sonnet: 1h-TTL premium/session $${(premium / 1e6).toFixed(4)}, saving if next session within 1h $${(saving / 1e6).toFixed(4)}; break-even P(next<1h) = ${(premium / saving).toFixed(2)}`);

// Run totals
const runs = [
  { name: 'VALIDATE 31d x 5 sessions/day', sessions: 155 },
  { name: 'HOLDOUT 84d x 5 sessions/day', sessions: 420 },
  { name: 'live 7d x 6 sessions/day', sessions: 42 },
];
const mix = (m) => 0.7 * sessionCost(m, { ...scenarios[1], warmStatic: true }).usd + 0.25 * sessionCost(m, { ...scenarios[2], warmStatic: true }).usd + 0.05 * sessionCost(m, { ...scenarios[3], warmStatic: true }).usd;
const mixNoThink = (m) => 0.7 * sessionCost(m, { ...scenarios[0], warmStatic: true }).usd + 0.3 * sessionCost(m, { ...scenarios[2], T: 0, warmStatic: true }).usd;
const totals = [];
for (const run of runs) {
  for (const name of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'deepseek-flash (peak)', 'gpt-6-luna (OpenAI)']) {
    totals.push({ run: run.name, model: name, usdThinkingMix: +(run.sessions * mix(PRICES[name])).toFixed(2), usdNoThinkingMix: +(run.sessions * mixNoThink(PRICES[name])).toFixed(2) });
  }
}
console.log('\nRun totals (mix: 70% typical, 25% heavy, 5% max; warm static prefix = back-to-back replays)');
console.table(totals);
