/**
 * Briefing (format D'), system prompt, anonymization and the canonical/display serializer (src/agentic/session).
 * Includes the anonymization leak test over briefing + prompt + tool definitions, and the prompt/briefing size report.
 */
import { describe, expect, it } from 'vitest';
import { anonymizeString, anonymizeValue, leakScan, poolFromAlias, v2PoolFromAlias } from '../../src/agentic/session/anonymize.ts';
import { buildBriefing, renderBriefing } from '../../src/agentic/session/briefing.ts';
import { fmtNumber, jcs, numClass, render, renderCapped } from '../../src/agentic/session/canonical.ts';
import { canonicalTools, NUDGE_TEXT, promptVersion, SYSTEM_PROMPT } from '../../src/agentic/session/prompt.ts';
import { createAgentTools } from '../../src/agentic/tools/registry.ts';
import type { LoopToolDef } from '../../src/agentic/contract.ts';
import { fakeImpls, FIX_EPOCH, FIX_R, FIX_S, FIX_T, makeSnapshot } from './session-fixtures.ts';

const loopTools = (): LoopToolDef[] => createAgentTools(fakeImpls()).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputJsonSchema, strict: true }));

/** Literals from the fixture that identify the market or the time: price levels (raw and as rounded), timestamps, epoch. */
const FIXTURE_LITERALS = [String(FIX_S), String(FIX_R), FIX_S.toPrecision(3), FIX_R.toPrecision(3), String(FIX_T), String(FIX_T * 1000), String(FIX_EPOCH)];

describe('briefing (format D′)', () => {
  const snap = makeSnapshot();
  const text = renderBriefing(snap);

  it('is minified canonical JSON with sorted keys and {c,r} tables; deterministic', () => {
    expect(text).toBe(jcs(JSON.parse(text)));
    expect(renderBriefing(makeSnapshot())).toBe(text);
    const b = JSON.parse(text) as Record<string, any>;
    expect(b.v).toBe('brief-1');
    expect(b.pot.pos.c).toEqual(['id', 'p', 'valUsd', 'lo', 'hi', 'in', 'stk']);
    expect(b.pot.pos.r[0]).toEqual(['P1', 'POOL_3', 500, -1.2, 1.2, true, null]);
    expect(b.pot.pos.r[1]).toEqual(['P2', 'POOL_2', 300, null, null, null, true]);
    expect(b.eng.tgt).toEqual({ c: ['p', 'w', 'f'], r: [['POOL_3', 1.2, 0.25]] });
    expect(b.eng.rule).toMatchObject({ pool: 'POOL_3', minIncentiveUsdPerDay: 0, stopLossPctNav: 0, exitIfIncentiveBelowUsdPerDay: 2 });
    expect(b.mkt.pools.r.map((r: unknown[]) => r[0])).toEqual(['POOL_1', 'POOL_2', 'POOL_3', 'POOL_4']);
    expect(b.mkt.pools.r[2][2]).toBe(42); // 4.237 USD/day per $1k = 42 bp/day (integer above 10 bp)
    expect(b.inc).toEqual({ epH: 37.5 });
    expect(b.rules[0]).toMatchObject({ id: 'R3', ageH: 9, expH: 39, f24: 1, fN: 4, netUsd: 4.1 });
    expect(b.ses).toMatchObject({ n: 7, calls: 8, memCalls: 3, hLast: 4 });
  });

  it('display rounding: no long floats, no exponents', () => {
    expect(text).not.toMatch(/\d\.\d{4,}/);
    expect(text).not.toMatch(/[:,[]-?\d+(\.\d+)?e[+-]?\d/i); // no exponent notation in numbers
    const b = JSON.parse(text) as Record<string, any>;
    expect(b.eng.muPct).toBe(0.65);
    expect(b.eng.opts.r[1]).toEqual(['POOL_3_W1.2_F25_RECENTRE', 0.65, -0.91, 1.9, 0.42, true]);
  });

  it('LEAK TEST: no real names, ids, dates, price levels or timestamps in briefing, prompt or tool definitions', () => {
    const tools = canonicalTools(loopTools());
    for (const [name, s] of [
      ['briefing', text],
      ['system prompt', SYSTEM_PROMPT],
      ['tools', tools],
      ['nudge', NUDGE_TEXT],
    ] as const) {
      expect(leakScan(s, FIXTURE_LITERALS), name).toEqual([]);
      for (const word of ['HBAR', 'USDC', 'SAUCE', 'SaucerSwap', 'Hedera', '0.0.', 'LARI']) expect(s.includes(word), `${name}: ${word}`).toBe(false);
      expect(s, name).not.toMatch(/\b20\d\d-\d\d-\d\d/);
    }
    // the memory digest had a real token name in a note: scrubbed
    expect(text).toContain('TOKEN_A leg idle');
  });

  it('size: ≈ 1–1.5k tokens (chars/3) including the memory digest', () => {
    expect(text.length / 3).toBeLessThan(1500);
    const withBigDigest = renderBriefing(makeSnapshot({ memory: { head: 'ab'.repeat(32), digestJson: JSON.stringify({ notes: 'x'.repeat(2300) }) } }));
    expect(withBigDigest.length / 3).toBeLessThan(1600);
  });

  it('memory digest that is not JSON is embedded as a string', () => {
    const b = buildBriefing(makeSnapshot({ memory: { head: 'h', digestJson: 'plain text' } }));
    expect((b.mem as { digest: unknown }).digest).toBe('plain text');
  });
});

describe('system prompt', () => {
  it('has the research/13 §3 sections and is refusal-safe', () => {
    for (const tag of ['role', 'objective', 'mandate_and_risk', 'briefing_legend', 'tools_guidance', 'decision_contract', 'citation_rule', 'memory_rules', 'do_not']) {
      expect(SYSTEM_PROMPT).toContain(`<${tag}>`);
      expect(SYSTEM_PROMPT).toContain(`</${tag}>`);
    }
    expect(SYSTEM_PROMPT).not.toMatch(/reasoning|chain of thought|show your|explain your|thinking/i);
    expect(SYSTEM_PROMPT).toContain('submit_decision exactly once');
    expect(SYSTEM_PROMPT).toContain('at most 8 investigation calls');
    expect(SYSTEM_PROMPT).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('promptVersion = sha256(system ‖ tools ‖ nudge): stable, and changes with any part', () => {
    const t = loopTools();
    const v = promptVersion(t);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(promptVersion(loopTools())).toBe(v);
    expect(promptVersion(t, SYSTEM_PROMPT, `${NUDGE_TEXT} `)).not.toBe(v);
    expect(promptVersion(t, `${SYSTEM_PROMPT} `)).not.toBe(v);
    const t2 = t.map((x, i) => (i === 0 ? { ...x, description: `${x.description} ` } : x));
    expect(promptVersion(t2)).not.toBe(v);
  });

  it('size report (chars, chars/3 token proxy)', () => {
    const tools = canonicalTools(loopTools());
    const briefing = renderBriefing(makeSnapshot());
    const rows = [
      ['system prompt', SYSTEM_PROMPT.length],
      ['tools (12)', tools.length],
      ['static prefix', SYSTEM_PROMPT.length + tools.length],
      ['briefing (fixture)', briefing.length],
    ] as const;
    console.log(`[prompt size]\n${rows.map(([k, n]) => `${k.padEnd(20)} ${String(n).padStart(6)} chars ≈ ${Math.ceil(n / 3)} tok`).join('\n')}`);
    expect(SYSTEM_PROMPT.length / 3).toBeLessThan(3500);
  });
});

describe('anonymization', () => {
  it('replaces pool keys (also inside ids), tokens, venues, ids, dates; idempotent', () => {
    expect(anonymizeString('v2:2_W1.2_F25 and v1:156, v2:9; v1:160')).toBe('POOL_3_W1.2_F25 and POOL_4, POOL_1; POOL_2');
    expect(anonymizeString('v2:29 stays')).toBe('v2:29 stays');
    expect(anonymizeString('WHBAR/HBAR USDC xSAUCE SAUCE SaucerSwap Hedera 0.0.731861 2026-10-15T10:00:00Z LARI')).toBe('TOKEN_A/TOKEN_A TOKEN_B TOKEN_C TOKEN_C DEX DEX [id] [date] INC');
    expect(anonymizeString('similarity')).toBe('similarity');
    const v = anonymizeValue({ sauceShare: 0.2, hbarPerDay: 3, lariUsd: 1, pools: { 'v2:2': 1 } });
    expect(v).toEqual({ tokCShare: 0.2, tokAPerDay: 3, incUsd: 1, pools: { POOL_3: 1 } });
    expect(anonymizeValue(v)).toEqual(v);
  });

  it('strict alias parsing', () => {
    expect(poolFromAlias('POOL_3')).toBe('v2:2');
    expect(poolFromAlias('POOL_4')).toBe('v1:156');
    expect(poolFromAlias('pool_3')).toBeNull();
    expect(poolFromAlias(' POOL_3')).toBeNull();
    expect(v2PoolFromAlias('POOL_2')).toBeNull();
    expect(v2PoolFromAlias('POOL_1')).toBe('v2:9');
  });
});

describe('canonical serializer and display rounding', () => {
  it('classes by key', () => {
    expect(numClass('navUsd')).toBe('usd');
    expect(numClass('usdShare')).toBe('default');
    expect(numClass('worstWeekPctNav')).toBe('pct');
    expect(numClass('incBpD')).toBe('bp');
    expect(numClass('sig24Pct')).toBe('default');
    expect(numClass('mu')).toBe('pct');
  });

  it('rounding rules (research/13 §4)', () => {
    expect(fmtNumber(2031.4567, 'navUsd')).toBe(2031.5);
    expect(fmtNumber(12.3456, 'costUsd')).toBe(12.35);
    expect(fmtNumber(3.28123, 'worstWeekPctNav')).toBe(3.28);
    expect(fmtNumber(46.4, 'feeBpD')).toBe(46);
    expect(fmtNumber(4.37, 'feeBpD')).toBe(4.4);
    expect(fmtNumber(0.123456, 'ratio')).toBe(0.123);
    expect(fmtNumber(0.0000001, 'x')).toBe(0);
    expect(fmtNumber(-0, 'x')).toBe(0);
    expect(fmtNumber(Number.NaN, 'x')).toBeNull();
    expect(fmtNumber(7, 'x')).toBe(7);
    expect(fmtNumber(1234.56, 'x')).toBe(1234.6);
    expect(render({ b: 1.23456, a: { c: ['mu', 'n'], r: [[0.123456, 3]] } })).toBe('{"a":{"c":["mu","n"],"r":[[0.12,3]]},"b":1.23}');
  });

  it('capped rendering drops whole table rows, deterministically', () => {
    const v = { t: { c: ['a', 'b'], r: Array.from({ length: 200 }, (_, i) => [i, i * 2]) }, keep: 'x' };
    const out = renderCapped(v, 300);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(300);
    const parsed = JSON.parse(out.text) as { t: { c: string[]; r: number[][] }; keep: string };
    expect(parsed.t.c).toEqual(['a', 'b']);
    expect(parsed.t.r.every((row) => row.length === 2)).toBe(true);
    expect(parsed.keep).toBe('x');
    expect(renderCapped(v, 300).text).toBe(out.text);
  });
});
