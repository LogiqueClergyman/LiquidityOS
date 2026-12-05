/**
 * Optional extras a tool-loop provider may expose (beyond the contract's `ToolLoopProvider`). The session loop uses them
 * when present: fixed settings for the transcript header and the exact bytes of the last exchange (private sidecar).
 */
import type { ToolLoopProvider } from '../contract.ts';

export interface LoopProviderExtras {
  settings?(): Record<string, unknown>;
  lastExchange?(): { body: string; rawBody: string } | null;
}

export type ExtendedLoopProvider = ToolLoopProvider & LoopProviderExtras;

export function providerSettings(p: ToolLoopProvider): Record<string, unknown> {
  const s = (p as ExtendedLoopProvider).settings;
  return typeof s === 'function' ? s.call(p) : {};
}

export function providerLastExchange(p: ToolLoopProvider): { body: string; rawBody: string } | null {
  const f = (p as ExtendedLoopProvider).lastExchange;
  return typeof f === 'function' ? f.call(p) : null;
}
