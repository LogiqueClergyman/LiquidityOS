import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CALL_POLICY } from '../../src/agent/callpolicy.ts';
import { ROOT } from '../../src/config/env.ts';
import { DEFAULT_MANDATE, EARN_ENGINE_VERSION } from '../../src/earn/contract.ts';
import { DEFAULT_EARN_COSTS } from '../../src/earn/costs.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { defaultEarnParams, loadFrozenEarnParams } from '../../src/live/frozen-earn.ts';

const EXAMPLE = resolve(ROOT, 'config', 'frozen-earn-params.example.json');

describe('frozen earning parameters (config/frozen-earn-params.json)', () => {
  it('the example documents a valid file: earn-1.0.0, the code defaults, mandate, costs, call policy', () => {
    const f = loadFrozenEarnParams(EXAMPLE);
    expect(f).toMatchObject({ version: 1, engineVersion: EARN_ENGINE_VERSION, source: 'file', rail: { stakeNodeId: 0, sauceSwapVenue: 'v2' }, feeCalibration: 1 });
    expect(f.params).toEqual({ ...DEFAULT_EARN_PARAMS, mandate: { ...DEFAULT_MANDATE } });
    expect(f.costs).toEqual(DEFAULT_EARN_COSTS);
    expect(f.mandate).toEqual(DEFAULT_MANDATE);
    expect({ ...DEFAULT_CALL_POLICY, ...f.callPolicy }).toEqual(DEFAULT_CALL_POLICY);
    expect(f.callPolicy.driftTolerance).toBe(0.05);
    expect(f.tuneWindow).toMatchObject({ name: 'TUNE' });
  });

  it('the call policy keeps the mandate-drift tolerance; out-of-range values are rejected', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lqos-earn-'));
    const raw = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
    const f = join(dir, 'tol.json');
    writeFileSync(f, JSON.stringify({ ...raw, callPolicy: { ...raw.callPolicy, driftTolerance: 0.08 } }));
    expect(loadFrozenEarnParams(f).callPolicy.driftTolerance).toBe(0.08);
    writeFileSync(f, JSON.stringify({ ...raw, callPolicy: { ...raw.callPolicy, driftTolerance: -1 } }));
    expect(() => loadFrozenEarnParams(f)).toThrow(/callPolicy\.driftTolerance/);
  });

  it('fails clearly when missing or invalid; the top-level mandate overrides params.mandate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lqos-earn-'));
    expect(() => loadFrozenEarnParams(join(dir, 'nope.json'))).toThrow(/frozen EARNING parameters not found[\s\S]*--dry-run --default-params/);
    const bad = join(dir, 'bad.json');
    const raw = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
    writeFileSync(bad, JSON.stringify({ ...raw, params: { ...raw.params, p2Widths: [] } }));
    expect(() => loadFrozenEarnParams(bad)).toThrow(/invalid: params\.p2Widths/);
    writeFileSync(bad, '{not json');
    expect(() => loadFrozenEarnParams(bad)).toThrow(/not valid JSON/);
    const ok = join(dir, 'ok.json');
    writeFileSync(ok, JSON.stringify({ ...raw, mandate: { usdTarget: 0.6, usdBand: 0.05, sauceCap: 0.1 } }));
    const f = loadFrozenEarnParams(ok);
    expect(f.params.mandate).toEqual({ usdTarget: 0.6, usdBand: 0.05, sauceCap: 0.1 });
  });

  it('defaultEarnParams is marked as code defaults (dry-run demo only)', () => {
    const d = defaultEarnParams(1);
    expect(d).toMatchObject({ source: 'defaults', engineVersion: EARN_ENGINE_VERSION, feeCalibration: 1 });
  });
});
