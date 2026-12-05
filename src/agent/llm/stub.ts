/**
 * STUB "provider" — NOT an LLM. Deterministic, no network, zero cost.
 *
 * It reads the decision-step user payload (built by `buildUserPayload`) and follows the engine:
 * EXECUTE `engine.bestId` when `engine.recommendation === 'SWITCH'`, otherwise HOLD `engine.holdId`.
 * The justification is assembled from the payload's own (pre-rounded) numbers and every number is
 * listed in citedFigures, so the stub output passes the same validation as a real model.
 * Used for development, CI, and as the engine-only baseline in replays. Labeled `stub-engine`.
 *
 * Earning-mode payloads (`mode: "earning"`, built by `buildEarnUserPayload`) are handled the same way
 * (follow the engine) and additionally get `adjustments: null, adjustmentReason: ""` — the stub never
 * adjusts — plus OUT_OF_RANGE / MANDATE_DRIFT flags from `pot.inRange` / `mandate.ok`. Base payloads
 * produce exactly the same output as before (pinned in tests/agent/base-regression.test.ts).
 */
import { LlmProviderError, type LlmProvider, type LlmRequest, type LlmResult } from './types.ts';

export const STUB_MODEL = 'stub-engine';

type Row = unknown[];

interface StubPayload {
  mode?: unknown;
  pot?: { inRange?: unknown };
  mandate?: { ok?: unknown };
  market?: { confidence?: unknown };
  book?: { inRange?: unknown };
  engine?: { recommendation?: unknown; bestId?: unknown; holdId?: unknown; bufferUsd?: unknown };
  candidateCols?: unknown;
  candidates?: unknown;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export class StubProvider implements LlmProvider {
  readonly name = 'stub' as const;
  readonly model = STUB_MODEL;
  readonly recommendedMaxOutputTokens = 1024;

  async complete(req: LlmRequest): Promise<LlmResult> {
    const started = Date.now();
    let payload: StubPayload;
    try {
      payload = JSON.parse(req.user) as StubPayload;
    } catch {
      throw new LlmProviderError('stub: user payload is not JSON', { kind: 'bad_response' });
    }
    const engine = payload.engine ?? {};
    const cols = Array.isArray(payload.candidateCols) ? (payload.candidateCols as unknown[]).map(String) : [];
    const rows = Array.isArray(payload.candidates) ? (payload.candidates as unknown[]).filter((r): r is Row => Array.isArray(r)) : [];
    const holdId = typeof engine.holdId === 'string' ? engine.holdId : undefined;
    const bestId = typeof engine.bestId === 'string' ? engine.bestId : undefined;
    if (!holdId || cols.length === 0) throw new LlmProviderError('stub: payload lacks engine.holdId or candidateCols', { kind: 'bad_response' });

    const idx = (name: string): number => cols.indexOf(name);
    const rowOf = (id: string | undefined): Row | undefined => (id === undefined ? undefined : rows.find((r) => r[idx('id')] === id));
    const val = (row: Row | undefined, name: string): number | undefined => (row && idx(name) >= 0 ? num(row[idx(name)]) : undefined);

    const switching = engine.recommendation === 'SWITCH' && bestId !== undefined && bestId !== holdId;
    const chosenId = switching ? bestId : holdId;
    const bestRow = rowOf(bestId);
    const holdRow = rowOf(holdId);
    const buffer = num(engine.bufferUsd);

    const cited: Array<{ name: string; value: number }> = [];
    const cite = (name: string, value: number | undefined): string => {
      if (value === undefined) return 'n/a';
      if (!cited.some((c) => c.name === name)) cited.push({ name, value });
      return String(value);
    };

    let justification: string;
    if (switching) {
      const s = cite(`${bestId}.score`, val(bestRow, 'score'));
      const h = cite(`${holdId}.score`, val(holdRow, 'score'));
      const d = cite(`${bestId}.dHoldUsd`, val(bestRow, 'dHoldUsd'));
      const b = cite('engine.bufferUsd', buffer);
      const c = cite(`${bestId}.cvar5Usd`, val(bestRow, 'cvar5Usd'));
      justification =
        `Engine-following stub (not an LLM): EXECUTE ${bestId} as the engine recommends. ` +
        `Its score ${s} USD beats HOLD (${h} USD) by ${d} USD, above the ${b} USD buffer; cvar5 is ${c} USD.`;
    } else if (bestId !== undefined && bestId !== holdId && bestRow) {
      const d = cite(`${bestId}.dHoldUsd`, val(bestRow, 'dHoldUsd'));
      const b = cite('engine.bufferUsd', buffer);
      cite(`${holdId}.score`, val(holdRow, 'score'));
      justification =
        `Engine-following stub (not an LLM): HOLD as the engine recommends. ` +
        `The best candidate ${bestId} beats HOLD by only ${d} USD, which does not clear the ${b} USD buffer.`;
    } else {
      const h = cite(`${holdId}.score`, val(holdRow, 'score'));
      justification = `Engine-following stub (not an LLM): HOLD as the engine recommends; HOLD is the best-scoring option (score ${h} USD).`;
    }

    const anomalyFlags: string[] = [];
    const riskNotes: string[] = [];
    if (payload.market?.confidence === 'low') {
      anomalyFlags.push('LOW_CONFIDENCE');
      riskNotes.push('Engine confidence is low.');
    }
    if (payload.book?.inRange === false) anomalyFlags.push('OUT_OF_RANGE');
    const earning = payload.mode === 'earning';
    if (earning) {
      if (payload.pot?.inRange === false) anomalyFlags.push('OUT_OF_RANGE');
      if (payload.mandate?.ok === false) {
        anomalyFlags.push('MANDATE_DRIFT');
        riskNotes.push('The current pot is outside the owner mandate.');
      }
    }
    const pExit = val(rowOf(chosenId), 'pExit');
    if (switching && pExit !== undefined && pExit > 0.5) riskNotes.push(`High chance of leaving the new range (pExit ${cite(`${chosenId}.pExit`, pExit)}).`);

    const decision: Record<string, unknown> = {
      action: switching ? 'EXECUTE' : 'HOLD',
      candidateId: chosenId,
      justification: justification.slice(0, 600),
      riskNotes,
      anomalyFlags,
      citedFigures: cited.slice(0, 12),
    };
    if (earning) {
      decision.adjustments = null;
      decision.adjustmentReason = '';
    }
    const text = JSON.stringify(decision);
    return {
      text,
      parsed: JSON.parse(text) as unknown,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stopReason: 'end_turn',
      model: STUB_MODEL,
      latencyMs: Date.now() - started,
      costUsd: 0,
      priced: true,
      refusal: false,
      attempts: 1,
    };
  }
}
