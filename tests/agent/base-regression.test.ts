/**
 * BASE-MODE REGRESSION PINS. Earning mode must not change anything the base decision step sends to or
 * accepts from a model. The hashes below were computed on the code BEFORE the earning-mode work
 * (2026-12-05) from the synthetic fixtures in ./fixtures.ts (makeEvaluation / makeHoldEvaluation /
 * makeContext — do not edit those fixtures; add new ones instead).
 *
 * If one of these fails, a base-mode prompt, schema, payload, stub output or decide() record changed:
 * that breaks prompt-cache continuity and the comparability of base runs. Do not update the pins
 * unless the base change is intentional and agreed.
 */
import { describe, expect, it } from 'vitest';
import { decide } from '../../src/agent/decide.ts';
import { StubProvider } from '../../src/agent/llm/stub.ts';
import { buildUserPayload, SYSTEM_PROMPT, SYSTEM_PROMPT_ANON } from '../../src/agent/prompt.ts';
import { DECISION_JSON_SCHEMA } from '../../src/agent/schema.ts';
import { hashObject, sha256Hex } from '../../src/lib/hash.ts';
import { makeContext, makeEvaluation, makeHoldEvaluation } from './fixtures.ts';

const PINS = {
  system: '92e82cad7c307c16d9f951074f8dd5f2dac15926a40676d059ef947483225765',
  systemAnon: '8869ae354e1d902bc90140cd9f46e99abd28f63b5abe71b075a9c943f91a219b',
  schemaJson: '1576d60242fd7d30b1d0af53b626a0161a25e41034e67ebe4f514672cb8ab340',
  schemaCanon: '60d87ea9f291ed75eb9b198a1599ba0e05f4bdda20526fd18802f7f47e2f61a9',
  payload: 'e974ddc31902a208171cfe164c4d45cb025c4e5988e01472a207015acffd34d0',
  payloadAnon: '30501706d881bfe242fb06af9646080c2c810546ad079fa6c07286597a378d6e',
  payloadHold: 'bc43d1e508577ab7df15e5b35edf7644ce8a163cefdcde07daf7689a95c55448',
  stubSwitch: '2e6767b8bae14313a6c14909aa7ddfc437866c2215a4e3dcc2d132569478c0cf',
  stubHold: '075b259b77f08cb117393a11bcf430de8caf1b3ebb0076a5aa0d71db4e4f21da',
  recPromptHash: '7ec8723026ff3247c4581258778c1d9d95bd784782b2cee5b794d7763da7f14c',
  recOutputHash: '2e6767b8bae14313a6c14909aa7ddfc437866c2215a4e3dcc2d132569478c0cf',
  systemChars: 4902,
  payloadChars: 1649,
} as const;

describe('base mode is byte-identical to the pre-earning code', () => {
  it('system prompts (live and anonymized)', () => {
    expect(SYSTEM_PROMPT.length).toBe(PINS.systemChars);
    expect(sha256Hex(SYSTEM_PROMPT)).toBe(PINS.system);
    expect(sha256Hex(SYSTEM_PROMPT_ANON)).toBe(PINS.systemAnon);
  });

  it('provider JSON schema (serialized and canonical)', () => {
    expect(sha256Hex(JSON.stringify(DECISION_JSON_SCHEMA))).toBe(PINS.schemaJson);
    expect(hashObject(DECISION_JSON_SCHEMA)).toBe(PINS.schemaCanon);
  });

  it('user payloads of the fixed base evaluations', () => {
    const p = buildUserPayload(makeEvaluation(), makeContext());
    expect(p.length).toBe(PINS.payloadChars);
    expect(sha256Hex(p)).toBe(PINS.payload);
    expect(sha256Hex(buildUserPayload(makeEvaluation(), makeContext({ anonymize: true })))).toBe(PINS.payloadAnon);
    expect(sha256Hex(buildUserPayload(makeHoldEvaluation(), makeContext()))).toBe(PINS.payloadHold);
  });

  it('stub output on base payloads', async () => {
    const stub = new StubProvider();
    const sw = await stub.complete({ system: SYSTEM_PROMPT, user: buildUserPayload(makeEvaluation(), makeContext()), jsonSchema: DECISION_JSON_SCHEMA, maxOutputTokens: 1024 });
    expect(sha256Hex(sw.text)).toBe(PINS.stubSwitch);
    const hold = await stub.complete({ system: SYSTEM_PROMPT, user: buildUserPayload(makeHoldEvaluation(), makeContext()), jsonSchema: DECISION_JSON_SCHEMA, maxOutputTokens: 1024 });
    expect(sha256Hex(hold.text)).toBe(PINS.stubHold);
  });

  it('decide() record hashes with the stub', async () => {
    const rec = await decide({ evaluation: makeEvaluation(), context: makeContext(), provider: new StubProvider() });
    expect(rec.promptHash).toBe(PINS.recPromptHash);
    expect(rec.outputHash).toBe(PINS.recOutputHash);
    expect(rec).not.toHaveProperty('mode');
    expect(rec).not.toHaveProperty('adjustments');
  });
});
