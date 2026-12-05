/**
 * Session transcript (research/13 §8): canonical JSONL records chained by h_i = sha256(h_{i−1} ‖ jcs(record_i)), with
 * h_0 = sha256("lqos-transcript-v1" ‖ sessionId). `transcriptHash` = h_last; `toolRoot` = Merkle root over the tool
 * output hashes (ordinal order).
 *
 * The chained (public) records hold anonymized content only and no wall-clock values, so re-running a session with the
 * same scripted responses reproduces every hash. Thinking blocks appear in public records only as sha256 of the block;
 * the verbatim blocks (needed to rebuild the requests byte for byte), the exact request/response bodies and timings live
 * in the PRIVATE sidecar (`TranscriptPrivate`), checkable against `bodyHash` / `rawHash` / the thinking hashes.
 */
import { sha256Hex } from '../../lib/hash.ts';
import type { LoopBlock, LoopMessage } from '../contract.ts';
import { jcs } from './canonical.ts';

export const TRANSCRIPT_DOMAIN = 'lqos-transcript-v1';

export type ControlEvent =
  | 'NUDGE'
  | 'BUDGET_DENY'
  | 'INPUT_LIMIT'
  | 'OUTPUT_LIMIT'
  | 'STEP_LIMIT'
  | 'DUPLICATE_CALL'
  | 'REFUSAL'
  | 'TRUNCATED'
  | 'LLM_ERROR'
  | 'NO_TERMINAL'
  | 'RETRY'
  | 'REJECTED_FINAL'
  | 'UNANSWERED_CALLS';

export type TranscriptRecord =
  | {
      type: 'header';
      v: 1;
      sessionId: string;
      runId: string;
      seq: number;
      mode: 'replay' | 'live';
      promptVersion: string;
      systemHash: string;
      toolsHash: string;
      nudgeHash: string;
      briefingHash: string;
      provider: string;
      model: string;
      settings: Record<string, unknown>;
      snapshotHash: string;
      memoryHead: string;
      aliasMapHash: string;
      limits: Record<string, number>;
      toolRunner: string;
      codeVersion: string | null;
    }
  | { type: 'request'; n: number; bodyHash: string; bodyChars: number; newMessages: unknown[] }
  | {
      type: 'response';
      n: number;
      rawHash: string;
      content: unknown[];
      stopReason: string;
      usage: Record<string, number>;
      requestId: string | null;
      costUsd: number;
      priceVersion: string;
    }
  | {
      type: 'tool';
      ordinal: number;
      id: string;
      toolUseId: string;
      name: string;
      input: unknown;
      seed: string;
      output: string;
      outputHash: string;
      isError: boolean;
      charged: boolean;
      terminal: boolean;
    }
  | { type: 'control'; event: ControlEvent; n: number; detail: Record<string, unknown> }
  | {
      type: 'validation';
      attempt: number;
      callId: string;
      inputHash: string;
      result: 'ACCEPTED' | 'REJECTED';
      codes: string[];
      forModel: unknown;
      full: unknown;
    }
  | {
      type: 'outcome';
      end: string;
      decision: unknown;
      decisionHash: string;
      holdReason: string | null;
      cites: string[];
      confidence: string;
      memoryOps: unknown;
      totals: Record<string, number>;
    };

/** Private (unpublished) part: exact bytes, verbatim provider content incl. thinking, timings. */
export interface TranscriptPrivate {
  requests: Array<{ n: number; body: string | null }>;
  /** Verbatim response content (thinking included) + the provider's raw content and exact body: enough to replay. */
  responses: Array<{ n: number; content: LoopBlock[]; raw: unknown; rawBody: string | null; latencyMs: number }>;
  tools: Array<{ ordinal: number; cpuMs: number }>;
}

export function transcriptGenesis(sessionId: string): string {
  return sha256Hex(`${TRANSCRIPT_DOMAIN}${sessionId}`);
}

export function chainStep(prev: string, record: TranscriptRecord): string {
  return sha256Hex(`${prev}${jcs(record)}`);
}

/** Recompute the chain head of a record list (verify). */
export function chainHead(sessionId: string, records: readonly TranscriptRecord[]): string {
  let h = transcriptGenesis(sessionId);
  for (const r of records) h = chainStep(h, r);
  return h;
}

/** Merkle root over hex leaf hashes: parent = sha256(left ‖ right) (hex strings), an odd node is promoted; [] → sha256(""). */
export function merkleRoot(leaves: readonly string[]): string {
  if (leaves.length === 0) return sha256Hex('');
  let level = [...leaves];
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i] as string;
      const r = level[i + 1];
      next.push(r === undefined ? l : sha256Hex(`${l}${r}`));
    }
    level = next;
  }
  return level[0] as string;
}

/** sha256 of a thinking block's canonical JSON (what public artifacts carry instead of the text). */
export function thinkingHash(raw: unknown): string {
  return sha256Hex(jcs(raw));
}

/** Public form of response blocks: thinking replaced by its hash. */
export function publicBlocks(blocks: readonly LoopBlock[]): unknown[] {
  return blocks.map((b) => {
    if (b.type === 'thinking') return { type: 'thinking', sha256: thinkingHash(b.raw) };
    if (b.type === 'tool_use') return b.rawArguments !== undefined ? { type: 'tool_use', id: b.id, name: b.name, rawArguments: b.rawArguments } : { type: 'tool_use', id: b.id, name: b.name, input: b.input };
    return { type: 'text', text: b.text };
  });
}

/** Public form of a loop message (for request records). */
export function publicMessage(m: LoopMessage): unknown {
  if (m.role === 'user') return { role: 'user', content: m.content };
  return { role: 'assistant', content: publicBlocks(m.content) };
}

export class Transcript {
  readonly sessionId: string;
  readonly records: TranscriptRecord[] = [];
  readonly hashes: string[] = [];
  readonly priv: TranscriptPrivate = { requests: [], responses: [], tools: [] };
  private h: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
    this.h = transcriptGenesis(sessionId);
  }

  append(record: TranscriptRecord): string {
    this.h = chainStep(this.h, record);
    this.records.push(record);
    this.hashes.push(this.h);
    return this.h;
  }

  get head(): string {
    return this.h;
  }

  /** Merkle root over the output hashes of every tool record (ordinal order). */
  toolRoot(): string {
    const leaves = this.records.filter((r): r is Extract<TranscriptRecord, { type: 'tool' }> => r.type === 'tool').map((r) => r.outputHash);
    return merkleRoot(leaves);
  }

  /** Canonical JSONL (one record per line). */
  toJsonl(): string {
    return this.records.map((r) => jcs(r)).join('\n');
  }
}
