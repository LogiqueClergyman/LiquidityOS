/**
 * Owner-signing mode: who provides the owner's half of the 2-of-2 treasury key {agent, owner} at run time.
 *
 *   manual (default) — the owner key never enters the agent process. Actions above the autonomy / per-action cap and
 *                      treasury → hot top-ups are proposed as scheduled transfers signed by the agent key; the owner
 *                      co-signs them locally (`npm run cosign -- <scheduleId>`), and the action runs on a later cycle.
 *   auto             — TESTNET ONLY. The worker loads the owner key from .env.owner and adds the owner signature to the
 *                      ScheduleCreate itself, so the scheduled transfer executes at creation and the action proceeds in
 *                      the same cycle. The 2-of-2 key then no longer separates the agent from the owner: every such action
 *                      is labelled `COSIGN:AUTO` in its HCS receipt, its rail record and the run parameters, and verify
 *                      checks the label against the run's mode. Switch back to manual (OWNER_SIGNING=manual) before any
 *                      non-testnet use; auto is refused on any other network.
 *
 * Config: OWNER_SIGNING in .env (manual | auto); the worker flag `--owner-signing manual|auto` overrides it.
 */
import { PrivateKey } from '@hiero-ledger/sdk';

export type OwnerSigningMode = 'manual' | 'auto';

export const OWNER_SIGNING_MODES: readonly OwnerSigningMode[] = ['manual', 'auto'];

/** Receipt / gate policy string of an executed action that needed the owner's co-sign. */
export type CosignPolicy = 'COSIGN' | 'COSIGN:AUTO';

export function cosignPolicy(mode: OwnerSigningMode | undefined): CosignPolicy {
  return mode === 'auto' ? 'COSIGN:AUTO' : 'COSIGN';
}

export function isCosignPolicy(p: string | undefined | null): boolean {
  return p === 'COSIGN' || p === 'COSIGN:AUTO';
}

export class OwnerSigningError extends Error {}

/**
 * Effective mode: the flag wins over the env value; default manual. `auto` is refused unless the network is testnet.
 * Throws OwnerSigningError on an unknown value or a non-testnet auto request.
 */
export function resolveOwnerSigning(envValue: string | undefined, flagValue: string | undefined, network: string): OwnerSigningMode {
  const raw = (flagValue ?? envValue ?? 'manual').trim().toLowerCase();
  if (raw !== 'manual' && raw !== 'auto') throw new OwnerSigningError(`owner signing must be manual or auto (got ${raw})`);
  if (raw === 'auto' && network !== 'testnet') {
    throw new OwnerSigningError(`owner signing 'auto' is testnet-only (network ${network}); set OWNER_SIGNING=manual`);
  }
  return raw;
}

/** Parse an operator private key string (DER hex, else raw ECDSA hex). */
export function parseOperatorKey(raw: string): PrivateKey {
  const k = raw.trim();
  return k.startsWith('30') && k.length > 70 ? PrivateKey.fromStringDer(k) : PrivateKey.fromStringECDSA(k);
}

/**
 * The owner key of an auto-mode run, checked against the public owner key the agent already knows (OWNER_PUBLIC_KEY,
 * DER or raw) when that is configured: a wrong key would only produce failing schedules. Never logs the key.
 */
export function loadAutoOwnerKey(read: () => { OPERATOR_ID: string; OPERATOR_KEY: string }, expectedPublicKey?: string): { ownerId: string; ownerKey: PrivateKey } {
  const { OPERATOR_ID, OPERATOR_KEY } = read();
  const ownerKey = parseOperatorKey(OPERATOR_KEY);
  if (expectedPublicKey) {
    const pub = ownerKey.publicKey;
    const want = expectedPublicKey.trim().toLowerCase().replace(/^0x/, '');
    const forms = [pub.toStringDer(), pub.toStringRaw()].map((s) => s.toLowerCase());
    if (!forms.includes(want)) throw new OwnerSigningError('the key in .env.owner does not match OWNER_PUBLIC_KEY in .env; refusing auto owner signing');
  }
  return { ownerId: OPERATOR_ID, ownerKey };
}
