/**
 * Owner-signing mode (src/config/owner-signing.ts): resolution (flag over env, default manual, auto testnet-only),
 * policy strings, operator key parsing and the auto-mode key check against OWNER_PUBLIC_KEY. Generated keys only.
 */
import { PrivateKey } from '@hiero-ledger/sdk';
import { describe, expect, it } from 'vitest';
import { cosignPolicy, isCosignPolicy, loadAutoOwnerKey, OwnerSigningError, parseOperatorKey, resolveOwnerSigning } from '../../src/config/owner-signing.ts';
import { parseWorkerFlags } from '../../src/live/worker-flags.ts';
import { ReceiptV2Schema } from '../../src/ledger/receipts-v2.ts';

describe('owner-signing mode', () => {
  it('resolves flag > env > manual; auto is testnet-only; unknown values refused', () => {
    expect(resolveOwnerSigning(undefined, undefined, 'testnet')).toBe('manual');
    expect(resolveOwnerSigning('auto', undefined, 'testnet')).toBe('auto');
    expect(resolveOwnerSigning('auto', 'manual', 'testnet')).toBe('manual');
    expect(resolveOwnerSigning('manual', 'auto', 'testnet')).toBe('auto');
    expect(() => resolveOwnerSigning('auto', undefined, 'mainnet')).toThrow(OwnerSigningError);
    expect(() => resolveOwnerSigning(undefined, 'auto', 'mainnet')).toThrow(/testnet-only/);
    expect(resolveOwnerSigning('manual', undefined, 'mainnet')).toBe('manual');
    expect(() => resolveOwnerSigning('yes', undefined, 'testnet')).toThrow(/manual or auto/);
  });

  it('policy strings: COSIGN (manual) / COSIGN:AUTO (auto); both accepted by the v2 receipt schema', () => {
    expect(cosignPolicy(undefined)).toBe('COSIGN');
    expect(cosignPolicy('manual')).toBe('COSIGN');
    expect(cosignPolicy('auto')).toBe('COSIGN:AUTO');
    expect([isCosignPolicy('COSIGN'), isCosignPolicy('COSIGN:AUTO'), isCosignPolicy('PASS'), isCosignPolicy('COSIGN:X')]).toEqual([true, true, false, false]);
    const policy = ReceiptV2Schema.shape.policy;
    expect(policy.safeParse('COSIGN:AUTO').success).toBe(true);
    expect(policy.safeParse('COSIGN').success).toBe(true);
    expect(policy.safeParse('COSIGN:MANUAL').success).toBe(false);
  });

  it('parses DER and raw ECDSA operator keys; auto key must match OWNER_PUBLIC_KEY when configured', () => {
    const k = PrivateKey.generateECDSA();
    expect(parseOperatorKey(k.toStringDer()).publicKey.toStringRaw()).toBe(k.publicKey.toStringRaw());
    expect(parseOperatorKey(k.toStringRaw()).publicKey.toStringRaw()).toBe(k.publicKey.toStringRaw());
    const read = () => ({ OPERATOR_ID: '0.0.42', OPERATOR_KEY: k.toStringDer() });
    expect(loadAutoOwnerKey(read, k.publicKey.toStringDer()).ownerId).toBe('0.0.42');
    expect(loadAutoOwnerKey(read, k.publicKey.toStringRaw()).ownerKey.publicKey.toStringRaw()).toBe(k.publicKey.toStringRaw());
    expect(loadAutoOwnerKey(read).ownerId).toBe('0.0.42');
    const other = PrivateKey.generateECDSA();
    expect(() => loadAutoOwnerKey(read, other.publicKey.toStringDer())).toThrow(/does not match OWNER_PUBLIC_KEY/);
  });

  it('worker flag --owner-signing manual|auto', () => {
    expect(parseWorkerFlags(['--agent']).ownerSigning).toBeUndefined();
    expect(parseWorkerFlags(['--agent', '--owner-signing', 'auto']).ownerSigning).toBe('auto');
    expect(parseWorkerFlags(['--owner-signing', 'manual']).ownerSigning).toBe('manual');
    expect(() => parseWorkerFlags(['--owner-signing'])).toThrow(/manual or auto/);
    expect(() => parseWorkerFlags(['--owner-signing', 'on'])).toThrow(/manual or auto/);
  });
});
