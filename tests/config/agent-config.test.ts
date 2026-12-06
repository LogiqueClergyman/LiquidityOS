import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import {
  CONFIG_DEFAULTS_FALLBACK,
  ConfigVersionConflict,
  configLimits,
  effectiveAgentConfig,
  markAgentConfigApplied,
  readStoredAgentConfig,
  validateAgentConfigPatch,
  writeAgentConfig,
  type ConfigContext,
} from '../../src/config/agent-config.ts';
import { getState, migrate, type DB } from '../../src/store/db.ts';

const TOKEN = 'owner-token-xyz';

function mkDb(): DB {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

const ctx = (network = 'testnet'): ConfigContext => ({ network, profiles: ['gemini', 'nvidia'], defaults: { ...CONFIG_DEFAULTS_FALLBACK, maxSessionsPerDay: 24 } });

describe('agent config (owner-managed)', () => {
  it('validates against the server-side hard limits', () => {
    const db = mkDb();
    const cur = effectiveAgentConfig(db, ctx().defaults);
    expect(validateAgentConfigPatch({ appetite: 'aggressive', mandate: { usdTarget: 0.55 }, maxSessionsPerDay: 6, llmProfile: 'gemini' }, cur, ctx())).toEqual([]);
    const v = validateAgentConfigPatch({ appetite: 'yolo', mandate: { usdTarget: 0.9, sauceCap: 0.5, x: 1 }, maxSessionsPerDay: 0, ownerSigning: 'auto', llmProfile: 'nope', extra: true }, cur, ctx('mainnet'));
    expect(v.map((x) => x.field).sort()).toEqual(['appetite', 'extra', 'llmProfile', 'mandate.sauceCap', 'mandate.usdTarget', 'mandate.x', 'maxSessionsPerDay', 'ownerSigning'].sort());
    expect(v.find((x) => x.field === 'ownerSigning')?.message).toMatch(/testnet-only/);
    expect(validateAgentConfigPatch({ mandate: { usdTarget: 0.7, usdBand: 0.2 } }, cur, ctx())).toEqual([{ field: 'mandate.usdBand', message: 'the USD band must stay within 20%..80% of NAV' }]);
    expect(validateAgentConfigPatch({ mandate: { usdBand: 0.075 } }, cur, ctx())[0]?.message).toMatch(/multiple of 0.01/);
    expect(validateAgentConfigPatch([], cur, ctx())).toEqual([{ field: 'config', message: 'must be an object' }]);
    expect(configLimits(ctx('mainnet')).ownerSigning.options).toEqual(['manual']);
  });

  it('writes overrides with versioning, history, the pause key and conflict detection', () => {
    const db = mkDb();
    const c = ctx();
    const r1 = writeAgentConfig(db, { appetite: 'conservative', paused: true, mandate: { sauceCap: 0.2 } }, 0, 'owner', c, new Date('2026-12-06T00:00:00Z'));
    expect(r1.version).toBe(1);
    expect(r1.config).toMatchObject({ paused: true, appetite: 'conservative', mandate: { usdTarget: 0.5, usdBand: 0.1, sauceCap: 0.2 }, maxSessionsPerDay: 24 });
    expect(getState(db, 'paused')).toBe('1');
    const st = readStoredAgentConfig(db);
    expect(st.history[0]?.changes).toMatchObject({ paused: { from: false, to: true }, appetite: { from: 'balanced', to: 'conservative' } });
    expect(() => writeAgentConfig(db, { appetite: 'balanced' }, 0, 'owner', c)).toThrow(ConfigVersionConflict);
    const r2 = writeAgentConfig(db, { appetite: 'balanced', paused: false }, 1, 'owner', c);
    expect(r2.version).toBe(2);
    expect(effectiveAgentConfig(db, c.defaults)).toMatchObject({ paused: false, appetite: 'balanced', mandate: { sauceCap: 0.2 } });
  });

  it('API: GET is public; PUT needs the control token, validates, and reports restartPending', async () => {
    const db = mkDb();
    const app = createApp(db, { controlToken: TOKEN, agentConfigContext: () => ctx() });
    const g = await app.request('/api/agent-config');
    expect(g.status).toBe(200);
    const gv = (await g.json()) as { config: { appetite: string }; version: number; limits: { appetite: { options: string[] } }; restartPending: boolean };
    expect(gv).toMatchObject({ version: 0, restartPending: false, config: { appetite: 'balanced' } });
    expect(gv.limits.appetite.options).toContain('aggressive');

    const put = (body: unknown, token: string | null = TOKEN) =>
      app.request('/api/agent-config', { method: 'PUT', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    expect((await put({ config: { appetite: 'aggressive' }, expectedVersion: 0 }, null)).status).toBe(401);
    expect((await put({ config: { appetite: 'aggressive' }, expectedVersion: 0 }, 'wrong')).status).toBe(401);
    const bad = await put({ config: { maxSessionsPerDay: 99 }, expectedVersion: 0 });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { violations: Array<{ field: string }> }).violations[0]?.field).toBe('maxSessionsPerDay');
    const ok = await put({ config: { appetite: 'aggressive', maxSessionsPerDay: 6 }, expectedVersion: 0 });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, version: 1, config: { appetite: 'aggressive', maxSessionsPerDay: 6 }, view: { restartPending: true } });
    expect((await put({ config: { appetite: 'balanced' }, expectedVersion: 0 })).status).toBe(409);
    markAgentConfigApplied(db, 1);
    expect(((await (await app.request('/api/agent-config')).json()) as { restartPending: boolean; workerAppliedVersion: number }).restartPending).toBe(false);
    const off = createApp(db, { controlToken: null, agentConfigContext: () => ctx() });
    expect((await off.request('/api/agent-config', { method: 'PUT', body: '{}' })).status).toBe(403);
  });
});
