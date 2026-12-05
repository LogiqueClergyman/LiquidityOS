/**
 * Worker flags and guards (src/live/worker-flags.ts) and the frozen agent-mode parameters (src/live/frozen-agent.ts).
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from '../../src/config/env.ts';
import { DEFAULT_EARN_PARAMS } from '../../src/earn/evaluate.ts';
import { defaultAgentParams, loadFrozenAgentParams, parseFrozenAgentParams } from '../../src/live/frozen-agent.ts';
import { agentProviderGuard, parseWorkerFlags, runModeFilter } from '../../src/live/worker-flags.ts';
import { memDb } from './fakes.ts';

describe('worker flags', () => {
  it('base and earning modes are unchanged', () => {
    expect(parseWorkerFlags([])).toMatchObject({ earning: false, decider: null, dryRun: false, defaultParams: false });
    expect(parseWorkerFlags(['--earning', '--dry-run', '--default-params'])).toMatchObject({ earning: true, decider: null, defaultParams: true });
    expect(parseWorkerFlags([], { EARNING_MODE: '1' }).earning).toBe(true);
    expect(() => parseWorkerFlags(['--default-params'])).toThrow(/--default-params is only allowed with --dry-run/);
    expect(() => parseWorkerFlags(['--earning', '--default-params'])).toThrow(/--default-params/);
    expect(() => parseWorkerFlags(['--run', 'a', '--new'])).toThrow(/mutually exclusive/);
    expect(() => parseWorkerFlags(['--dry-run', '--run', 'live-1'])).toThrow(/dry-run can only resume/);
    expect(parseWorkerFlags(['--tick', '30']).tickSec).toBe(30);
    expect(() => parseWorkerFlags(['--tick', '2'])).toThrow(/--tick/);
  });

  it('agent mode: --agent = decider agent; --decider implies agent mode; --appetite validated', () => {
    expect(parseWorkerFlags(['--agent'])).toMatchObject({ decider: 'agent', earning: false });
    expect(parseWorkerFlags(['--decider', 'engine'])).toMatchObject({ decider: 'engine', earning: false });
    expect(parseWorkerFlags(['--agent', '--decider', 'engine']).decider).toBe('engine');
    expect(parseWorkerFlags(['--agent', '--appetite', 'aggressive']).appetite).toBe('aggressive');
    expect(parseWorkerFlags(['--agent']).appetite).toBeUndefined();
    expect(() => parseWorkerFlags(['--decider', 'llm'])).toThrow(/--decider must be engine or agent/);
    expect(() => parseWorkerFlags(['--decider'])).toThrow(/--decider needs a value/);
    expect(() => parseWorkerFlags(['--agent', '--appetite', 'yolo'])).toThrow(/--appetite must be/);
    expect(() => parseWorkerFlags(['--appetite', 'balanced'])).toThrow(/agent-mode flag/);
    expect(() => parseWorkerFlags(['--agent', '--earning'])).toThrow(/exclusive/);
    // EARNING_MODE=1 in the environment does not turn an agent-mode worker into an earning one
    expect(parseWorkerFlags(['--decider', 'engine'], { EARNING_MODE: '1' })).toMatchObject({ decider: 'engine', earning: false });
  });

  it('the read-only demo: --dry-run --once --decider engine --default-params', () => {
    expect(parseWorkerFlags(['--dry-run', '--once', '--decider', 'engine', '--default-params'])).toMatchObject({ dryRun: true, once: true, decider: 'engine', defaultParams: true });
    expect(() => parseWorkerFlags(['--once', '--decider', 'engine', '--default-params'])).toThrow(/--default-params/);
  });

  it("decider 'agent' refuses the stub / a missing key; the engine decider needs no provider", () => {
    expect(agentProviderGuard('agent', null, 'LLM_PROVIDER=stub has no tool-loop provider')).toMatch(/refusing to start .*--decider engine/);
    expect(agentProviderGuard('agent', { name: 'stub' })).toMatch(/refusing to start/);
    expect(agentProviderGuard('agent', { name: 'anthropic' })).toBeNull();
    expect(agentProviderGuard('engine', null)).toBeNull();
    expect(agentProviderGuard(null, null)).toBeNull();
  });

  it('run selection: base, earning (earn-1.0.0) and agent runs per decider never resume each other', () => {
    const db = memDb();
    const ins = db.prepare(`INSERT INTO runs (id, mode, label, created_at, params_json, status) VALUES (?, 'live', NULL, ?, ?, 'running')`);
    ins.run('live-base', 1, JSON.stringify({ engineVersion: 'engine-1.1.0' }));
    ins.run('live-earn', 2, JSON.stringify({ engineVersion: 'earn-1.0.0', earning: { enabled: true } }));
    ins.run('live-agent-engine', 3, JSON.stringify({ engineVersion: 'earn-1.1.0', earning: { enabled: true, decider: 'engine' } }));
    ins.run('live-agent-agent', 4, JSON.stringify({ engineVersion: 'earn-1.1.0', earning: { enabled: true, decider: 'agent' } }));
    const pick = (flags: { earning: boolean; decider: 'engine' | 'agent' | null }) => {
      const f = runModeFilter(flags);
      return (db.prepare(`SELECT id FROM runs WHERE ${f.sql} ORDER BY created_at DESC LIMIT 1`).get(...f.params) as { id: string } | undefined)?.id;
    };
    expect(pick({ earning: false, decider: null })).toBe('live-base');
    expect(pick({ earning: true, decider: null })).toBe('live-earn');
    expect(pick({ earning: false, decider: 'engine' })).toBe('live-agent-engine');
    expect(pick({ earning: false, decider: 'agent' })).toBe('live-agent-agent');
  });
});

describe('frozen agent-mode params', () => {
  it('the example file documents a valid shape', () => {
    const raw = JSON.parse(readFileSync(resolve(ROOT, 'config', 'frozen-agent-params.example.json'), 'utf8'));
    const p = parseFrozenAgentParams(raw, 'example');
    expect(p).toMatchObject({ engineVersion: 'earn-1.1.0', appetite: 'balanced', source: 'file' });
    expect(p.params.base.paths).toBe(DEFAULT_EARN_PARAMS.base.paths);
    expect(p.session).toMatchObject({ maxSessionsPerDay: 24, memoryMode: 'full', autonomyCapUsd: 600, invoker: 'agent-kit' });
    expect(p.triggers.heartbeatSec).toBe(21_600);
    expect(p.provider).toMatchObject({ model: 'claude-haiku-5-5', thinking: 'disabled' });
  });

  it('missing file fails clearly; another engine version and invalid values are refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lqos-agent-'));
    expect(() => loadFrozenAgentParams(join(dir, 'nope.json'))).toThrow(/frozen AGENT-MODE parameters not found.*--dry-run --default-params/);
    const raw = JSON.parse(readFileSync(resolve(ROOT, 'config', 'frozen-agent-params.example.json'), 'utf8'));
    expect(() => parseFrozenAgentParams({ ...raw, engineVersion: 'earn-1.0.0' })).toThrow(/agent mode runs earn-1.1.0/);
    expect(() => parseFrozenAgentParams({ ...raw, appetite: 'reckless' })).toThrow(/invalid/);
    const f = join(dir, 'ok.json');
    writeFileSync(f, JSON.stringify({ version: 1, engineVersion: 'earn-1.1.0', params: raw.params }));
    const minimal = loadFrozenAgentParams(f);
    expect(minimal).toMatchObject({ appetite: 'balanced', triggers: {}, session: {}, provider: {}, rail: {} });
  });

  it("the replay harness's flat shape (earnParams, sessionLimits, …) is accepted; replay-only keys are ignored", () => {
    const ex = JSON.parse(readFileSync(resolve(ROOT, 'config', 'frozen-agent-params.example.json'), 'utf8'));
    const flat = {
      version: 1,
      engineVersion: 'earn-1.1.0',
      appetite: 'aggressive',
      earnParams: ex.params,
      costs: ex.costs,
      mandate: ex.mandate,
      sessionLimits: { maxInvestigationCalls: 6, maxRequests: 10 },
      maxSessionsPerDay: 12,
      maxMemoryCalls: 2,
      memoryMode: 'read',
      triggers: { heartbeatSec: 7200 },
      kappaFee: { 'v2:2': 0.7 },
      cadence: { cycleSec: 3600, checkSec: 300, staticCacheTtl: '1h' },
      riskBudgets: {},
    };
    const p = parseFrozenAgentParams(flat);
    expect(p).toMatchObject({ appetite: 'aggressive', session: { maxSessionsPerDay: 12, maxMemoryCalls: 2, memoryMode: 'read', limits: { maxInvestigationCalls: 6, maxRequests: 10 } }, triggers: { heartbeatSec: 7200 } });
    expect(p.session.staticCacheTtl).toBeUndefined();
  });

  it('the code defaults are marked as such (dry-run demo only)', () => {
    const d = defaultAgentParams(1.1);
    expect(d).toMatchObject({ source: 'defaults', engineVersion: 'earn-1.1.0', appetite: 'balanced', feeCalibration: 1.1 });
  });
});
