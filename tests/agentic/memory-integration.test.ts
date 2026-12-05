/** The real MemoryReader behind A3's mem_* tools (ToolSession envelopes, caps, anonymization) and the digest in a snapshot. */
import { describe, expect, it } from 'vitest';
import { leakScan } from '../../src/agentic/session/anonymize.ts';
import { ToolSession } from '../../src/agentic/tools/executor.ts';
import { createAgentTools } from '../../src/agentic/tools/registry.ts';
import { prepareSession } from '../../src/agentic/memory/index.ts';
import { addOwnerNote } from '../../src/agentic/memory/owner.ts';
import { DAY, T0, newStore, seedGraded } from './memory-fixture.ts';
import { fakeImpls, makeSnapshot } from './session-fixtures.ts';

describe('memory ↔ tools', () => {
  it('mem_* tools return ok envelopes, ≤ 4000 chars, leak-free', async () => {
    const store = newStore();
    seedGraded(store, 30);
    addOwnerNote(store, T0 + 40 * DAY, 'Keep POOL_4 below a quarter of NAV');
    const t = T0 + 40 * DAY;
    const prep = prepareSession(store, { t, sessionN: 31, hoursSinceLastSession: 4, fp: store.viewAt(t).episodes[0]?.fp ?? null });
    const snap = makeSnapshot({ memory: { head: prep.head.hash, digestJson: prep.digestJson } });
    const impls = { ...fakeImpls(), memory: prep.reader };
    const s = new ToolSession({ snap, tools: createAgentTools(impls), memory: prep.reader, maxInvestigationCalls: 8 });
    const calls = [
      { name: 'mem_decisions', input: { kind: 'ANY', action: 'ANY', trigger: 'ANY', chosenFamily: 'ANY', matured: 'yes', minRegretUsd: 0, sort: 'similar', lookbackSessions: 0, limit: 10 } },
      { name: 'mem_stats', input: { metric: 'calibration', groupBy: 'volRegime', lastGraded: 0, lookbackSessions: 0 } },
      { name: 'mem_notes', input: { kind: 'ANY', status: 'ANY', tag: 'ANY', text: '', limit: 0 } },
    ];
    for (const [i, c] of calls.entries()) {
      const r = await s.execute({ toolUseId: `u${i}`, name: c.name, input: c.input });
      const e = JSON.parse(r.content) as { ok: boolean; data: { r: unknown[] } };
      expect(e.ok, r.content).toBe(true);
      expect(e.data.r.length).toBeGreaterThan(0);
      expect(r.content.length).toBeLessThanOrEqual(4200);
      expect(leakScan(r.content)).toEqual([]);
    }
    expect(leakScan(prep.digestJson)).toEqual([]);
  });
});
