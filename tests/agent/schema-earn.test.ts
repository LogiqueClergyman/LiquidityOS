import { describe, expect, it } from 'vitest';
import { DECISION_JSON_SCHEMA } from '../../src/agent/schema.ts';
import {
  ADJUSTMENT_BOUNDS,
  adjustmentIssues,
  EARN_ANOMALY_FLAGS,
  EARN_DECISION_JSON_SCHEMA,
  EarnDecisionWireSchema,
  hasAdjustments,
  normalizeAdjustments,
  NUMERIC_ADJUSTMENTS,
  parseEarnDecision,
  poolKeyFromWire,
  POOL_LABELS,
} from '../../src/agent/schema-earn.ts';
import { adjWire, earnWire } from './earn-fixtures.ts';

type Node = Record<string, unknown>;

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((x) => walk(x, visit));
  else if (node && typeof node === 'object') {
    visit(node as Node);
    for (const v of Object.values(node as Node)) walk(v, visit);
  }
}

const parseAdj = (adj: unknown) => parseEarnDecision(earnWire({ adjustments: adj, adjustmentReason: 'test' }));

describe('EarnDecision schema: base fields', () => {
  it('parses a valid wire decision without adjustments', () => {
    const r = parseEarnDecision(earnWire());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.decision.adjustments).toEqual({});
    expect(r.decision.adjustmentReason).toBe('');
    expect(r.decision.citedFigures).toEqual({ 'HOLD+P2_W2_F25.score': 4.2, 'HOLD+P2_W2_F25.dHoldUsd': 3.7, 'engine.bufferUsd': 0.8 });
    expect(EarnDecisionWireSchema.safeParse(earnWire()).success).toBe(true);
  });

  it('keeps the base limits (justification length, list limits, unknown action)', () => {
    expect(parseEarnDecision(earnWire({ justification: 'x'.repeat(601) })).ok).toBe(false);
    expect(parseEarnDecision(earnWire({ justification: 'x'.repeat(600) })).ok).toBe(true);
    expect(parseEarnDecision(earnWire({ action: 'BUY' })).ok).toBe(false);
    expect(parseEarnDecision(earnWire({ riskNotes: ['a', 'b', 'c', 'd', 'e', 'f'] })).ok).toBe(false);
    expect(parseEarnDecision(null).ok).toBe(false);
  });

  it('accepts earning flags and maps unknown flags to OTHER', () => {
    const r = parseEarnDecision(earnWire({ anomalyFlags: ['mandate drift', 'INCENTIVE_UNRELIABLE', 'moon-phase'] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.decision.anomalyFlags).toEqual(['MANDATE_DRIFT', 'INCENTIVE_UNRELIABLE', 'OTHER']);
  });

  it('missing adjustments / adjustmentReason (json_object mode) default to none / ""', () => {
    const w = earnWire();
    delete w.adjustments;
    delete w.adjustmentReason;
    const r = parseEarnDecision(w);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.decision).toMatchObject({ adjustments: {}, adjustmentReason: '' });
  });

  it('adjustmentReason is capped at 300 characters', () => {
    expect(parseEarnDecision(earnWire({ adjustmentReason: 'y'.repeat(300) })).ok).toBe(true);
    expect(parseEarnDecision(earnWire({ adjustmentReason: 'y'.repeat(301) })).ok).toBe(false);
    expect(parseEarnDecision(earnWire({ adjustmentReason: 7 })).ok).toBe(false);
  });
});

describe('EarnDecision schema: adjustments bounds (rejected, never clamped)', () => {
  for (const k of NUMERIC_ADJUSTMENTS) {
    const { min, max, neutral } = ADJUSTMENT_BOUNDS[k];
    it(`${k}: [${min}, ${max}], neutral ${neutral}`, () => {
      const atMin = parseAdj(adjWire({ [k]: min }));
      const atMax = parseAdj(adjWire({ [k]: max }));
      expect(atMin.ok).toBe(true);
      expect(atMax.ok).toBe(true);
      if (atMax.ok) expect(atMax.decision.adjustments[k]).toBe(max); // not clamped, not dropped
      if (atMin.ok && min === neutral) expect(atMin.decision.adjustments[k]).toBeUndefined(); // neutral → dropped
      for (const bad of [min - 0.01, max + 0.01, -1, 100]) {
        const r = parseAdj(adjWire({ [k]: bad }));
        expect(r.ok, `${k}=${bad}`).toBe(false);
        if (!r.ok) expect(r.issues.join(' ')).toContain(`adjustments.${k}`);
      }
      for (const bad of ['0.5', null, true, [1], { v: 1 }]) expect(parseAdj(adjWire({ [k]: bad })).ok, `${k}=${JSON.stringify(bad)}`).toBe(false);
    });
  }

  it('excludePools: labels → pool keys, deduped and sorted; unknown labels and types rejected', () => {
    const r = parseAdj(adjWire({ excludePools: ['POOL_4', 'pool 3', 'POOL_4', 'v2:9'] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.decision.adjustments).toEqual({ excludePools: ['v2:9', 'v2:2', 'v1:156'] });
    for (const bad of [['POOL_5'], ['SAUCE'], [3], 'POOL_1', { a: 1 }]) expect(parseAdj(adjWire({ excludePools: bad })).ok, JSON.stringify(bad)).toBe(false);
    const empty = parseAdj(adjWire({ excludePools: [] }));
    expect(empty.ok && empty.decision.adjustments).toEqual({});
  });

  it('rejects unknown keys, non-object adjustments, and accepts a partial object (missing = neutral)', () => {
    expect(parseAdj(adjWire({ rVolMultplier: 1.5 })).ok).toBe(false); // typo must not be dropped silently
    expect(parseAdj([0.5]).ok).toBe(false);
    expect(parseAdj(0.5).ok).toBe(false);
    expect(parseAdj('none').ok).toBe(false);
    const partial = parseAdj({ incentiveHaircut: 0.3 });
    expect(partial.ok && partial.decision.adjustments).toEqual({ incentiveHaircut: 0.3 });
  });

  it('a full set of non-neutral values survives normalization exactly', () => {
    const r = parseAdj(adjWire({ incentiveHaircut: 0.25, rVolMultiplier: 1.5, sVolMultiplier: 1.2, crowdingMultiplier: 2.5, excludePools: ['POOL_2'] }));
    expect(r.ok && r.decision.adjustments).toEqual({ incentiveHaircut: 0.25, rVolMultiplier: 1.5, sVolMultiplier: 1.2, crowdingMultiplier: 2.5, excludePools: ['v1:160'] });
  });
});

describe('adjustment helpers', () => {
  it('normalizeAdjustments / hasAdjustments / adjustmentIssues', () => {
    expect(normalizeAdjustments({ incentiveHaircut: 0, rVolMultiplier: 1, sVolMultiplier: 1, crowdingMultiplier: 1, excludePools: [] })).toEqual({});
    expect(normalizeAdjustments(null)).toEqual({});
    expect(normalizeAdjustments({ excludePools: ['v1:156', 'v2:9', 'v1:156'], crowdingMultiplier: 1.1 })).toEqual({ crowdingMultiplier: 1.1, excludePools: ['v2:9', 'v1:156'] });
    expect(hasAdjustments({ rVolMultiplier: 1 })).toBe(false);
    expect(hasAdjustments({ rVolMultiplier: 1.01 })).toBe(true);
    expect(adjustmentIssues({ incentiveHaircut: 0.9 })).toHaveLength(1);
    expect(adjustmentIssues({ incentiveHaircut: 0.75, crowdingMultiplier: 3 })).toEqual([]);
  });

  it('poolKeyFromWire', () => {
    expect(poolKeyFromWire('POOL_1')).toBe('v2:9');
    expect(poolKeyFromWire('pool-2')).toBe('v1:160');
    expect(poolKeyFromWire('V1:156')).toBe('v1:156');
    expect(poolKeyFromWire('POOL_0')).toBeUndefined();
    expect(poolKeyFromWire(2)).toBeUndefined();
  });
});

describe('EARN_DECISION_JSON_SCHEMA (provider wire schema)', () => {
  it('is strict: every object closed, all properties required, no unsupported keywords', () => {
    const forbidden = ['maxLength', 'minLength', 'maxItems', 'minimum', 'maximum', 'oneOf', 'not', 'propertyNames', '$schema'];
    let objects = 0;
    walk(EARN_DECISION_JSON_SCHEMA, (n) => {
      if (n.type === 'object') {
        objects += 1;
        expect(n.additionalProperties).toBe(false);
        expect(Object.keys(n.properties as Node).sort()).toEqual([...(n.required as string[])].sort());
      }
      for (const k of forbidden) expect(Object.prototype.hasOwnProperty.call(n, k), `keyword ${k}`).toBe(false);
    });
    expect(objects).toBe(3); // root, citedFigures item, adjustments
  });

  it('has the base fields + nullable adjustments (one union) + adjustmentReason; bounds live in descriptions', () => {
    const props = EARN_DECISION_JSON_SCHEMA.properties as Record<string, Node>;
    expect(Object.keys(props).sort()).toEqual(['action', 'adjustmentReason', 'adjustments', 'anomalyFlags', 'candidateId', 'citedFigures', 'justification', 'riskNotes']);
    const adj = props.adjustments as Node;
    const variants = adj.anyOf as Node[];
    expect(variants).toHaveLength(2);
    expect(variants[1]).toEqual({ type: 'null' });
    const obj = variants[0] as Node;
    expect(Object.keys(obj.properties as Node).sort()).toEqual(['crowdingMultiplier', 'excludePools', 'incentiveHaircut', 'rVolMultiplier', 'sVolMultiplier']);
    expect(((obj.properties as Record<string, Node>).excludePools?.items as Node).enum).toEqual([...POOL_LABELS]);
    expect(String((obj.properties as Record<string, Node>).incentiveHaircut?.description)).toMatch(/maximum: 0\.75/);
    expect(((props.anomalyFlags as Node).items as Node).enum).toEqual([...EARN_ANOMALY_FLAGS]);
    let unions = 0;
    walk(EARN_DECISION_JSON_SCHEMA, (n) => {
      if (Array.isArray(n.anyOf)) unions += 1;
    });
    expect(unions).toBe(1);
  });

  it('carries no asset, venue or pool identity (static for live and replay) and no reasoning request', () => {
    const s = JSON.stringify(EARN_DECISION_JSON_SCHEMA);
    expect(s).not.toMatch(/HBAR|USDC|SAUCE|Saucer|v2:9|v1:160|v2:2|v1:156|0\.0\./i);
    for (const w of ['reasoning', 'thinking', 'scratchpad', 'chain of thought', 'step by step']) expect(s.toLowerCase()).not.toContain(w);
  });

  it('differs from the base schema (base untouched)', () => {
    expect(JSON.stringify(EARN_DECISION_JSON_SCHEMA)).not.toBe(JSON.stringify(DECISION_JSON_SCHEMA));
    expect(Object.keys(DECISION_JSON_SCHEMA.properties as Node)).not.toContain('adjustments');
  });
});
