import { describe, expect, it } from 'vitest';
import { ANOMALY_FLAGS, DECISION_JSON_SCHEMA, DecisionSchema, DecisionWireSchema, parseDecision } from '../../src/agent/schema.ts';
import { wireDecision } from './fixtures.ts';

type Node = Record<string, unknown>;

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((x) => walk(x, visit));
  else if (node && typeof node === 'object') {
    visit(node as Node);
    for (const v of Object.values(node as Node)) walk(v, visit);
  }
}

describe('DecisionSchema', () => {
  it('parses a valid wire decision and converts citedFigures to a record', () => {
    const r = parseDecision(wireDecision());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.decision.citedFigures).toEqual({ 'V2_W5_F100.score': 3.2, 'V2_W5_F100.dHoldUsd': 2.7, 'engine.bufferUsd': 0.8 });
    expect(DecisionWireSchema.safeParse(wireDecision()).success).toBe(true);
  });

  it('rejects an oversized justification (601 chars) and accepts exactly 600', () => {
    expect(parseDecision(wireDecision({ justification: 'x'.repeat(601) })).ok).toBe(false);
    expect(parseDecision(wireDecision({ justification: 'x'.repeat(600) })).ok).toBe(true);
    expect(parseDecision(wireDecision({ justification: '' })).ok).toBe(false);
  });

  it('enforces list limits', () => {
    expect(parseDecision(wireDecision({ riskNotes: ['a', 'b', 'c', 'd', 'e', 'f'] })).ok).toBe(false);
    expect(parseDecision(wireDecision({ riskNotes: ['y'.repeat(201)] })).ok).toBe(false);
    expect(parseDecision(wireDecision({ anomalyFlags: ['STALE_DATA', 'OTHER', 'LOW_CONFIDENCE', 'THIN_LIQUIDITY', 'UNUSUAL_VOLUME', 'OUT_OF_RANGE'] })).ok).toBe(false);
    const many = Array.from({ length: 13 }, (_, i) => ({ name: `k${i}`, value: i }));
    expect(parseDecision(wireDecision({ citedFigures: many })).ok).toBe(false);
  });

  it('normalizes enum casing and maps unknown flags to OTHER', () => {
    const r = parseDecision(wireDecision({ action: 'execute', anomalyFlags: ['stale data', 'moon-phase', 'OTHER'] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.decision.action).toBe('EXECUTE');
    expect(r.decision.anomalyFlags).toEqual(['STALE_DATA', 'OTHER']);
  });

  it('rejects wrong types and unknown actions', () => {
    expect(parseDecision(wireDecision({ action: 'BUY' })).ok).toBe(false);
    expect(parseDecision(wireDecision({ citedFigures: [{ name: 'x', value: 'not-a-number' }] })).ok).toBe(false);
    expect(parseDecision(null).ok).toBe(false);
    expect(DecisionSchema.safeParse({ action: 'HOLD' }).success).toBe(false);
  });
});

describe('DECISION_JSON_SCHEMA (provider wire schema)', () => {
  it('is strict: every object closed, all properties required, no unsupported keywords', () => {
    const forbidden = ['maxLength', 'minLength', 'maxItems', 'minimum', 'maximum', 'oneOf', 'not', 'propertyNames', '$schema'];
    walk(DECISION_JSON_SCHEMA, (n) => {
      if (n.type === 'object') {
        expect(n.additionalProperties).toBe(false);
        expect(Object.keys(n.properties as Node).sort()).toEqual([...(n.required as string[])].sort());
      }
      for (const k of forbidden) expect(Object.prototype.hasOwnProperty.call(n, k), `keyword ${k}`).toBe(false);
    });
  });

  it('uses an array (not an open map) for citedFigures and a fixed flag enum', () => {
    const props = DECISION_JSON_SCHEMA.properties as Record<string, Node>;
    expect(props.citedFigures?.type).toBe('array');
    const flagsItems = (props.anomalyFlags as Node).items as Node;
    expect(flagsItems.enum).toEqual([...ANOMALY_FLAGS]);
    expect(Object.keys(props).sort()).toEqual(['action', 'anomalyFlags', 'candidateId', 'citedFigures', 'justification', 'riskNotes']);
  });

  it('does not ask for reasoning (refusal trap)', () => {
    const s = JSON.stringify(DECISION_JSON_SCHEMA).toLowerCase();
    for (const w of ['reasoning', 'thinking', 'scratchpad', 'chain of thought', 'step by step']) expect(s).not.toContain(w);
  });
});
