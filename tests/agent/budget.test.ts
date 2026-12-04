import { describe, expect, it } from 'vitest';
import { LlmBudget, utcDay } from '../../src/agent/budget.ts';
import { worstCaseCostUsd } from '../../src/agent/llm/pricing.ts';
import { memDb } from './fixtures.ts';

const T0 = Date.UTC(2026, 11, 5, 23, 0, 0); // 2026-12-05T23:00:00Z

describe('migration #3', () => {
  it('creates llm_calls (schema_version >= 3)', () => {
    const db = memDb();
    const v = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(v.version).toBeGreaterThanOrEqual(3);
    const cols = (db.prepare('PRAGMA table_info(llm_calls)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual([
      'id',
      'day',
      'created_at',
      'provider',
      'model',
      'reserved_usd',
      'actual_usd',
      'status',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'latency_ms',
      'prompt_hash',
      'output_hash',
      'error',
    ]);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'llm_calls'").all() as Array<{ name: string }>;
    expect(idx.map((i) => i.name)).toContain('llm_calls_day');
  });
});

describe('LlmBudget', () => {
  it('reserves, settles to the actual cost, and reports spentToday', () => {
    const db = memDb();
    const b = new LlmBudget(db, { dailyCapUsd: 0.1, now: () => T0 });
    const t1 = b.reserve(0.065, { provider: 'anthropic', model: 'claude-sonnet-5-5', promptHash: 'p1' });
    expect(t1).toBeTypeOf('string');
    expect(b.spentToday()).toBeCloseTo(0.065, 10);
    // second worst-case reservation would exceed the cap while the first is open
    expect(b.reserve(0.065)).toBeNull();
    b.settle(t1 as string, 0.0142, { status: 'ok', inputTokens: 1800, outputTokens: 220, cacheReadTokens: 1500, cacheWriteTokens: 0, latencyMs: 900, outputHash: 'o1' });
    expect(b.spentToday()).toBeCloseTo(0.0142, 10);
    const t2 = b.reserve(0.065);
    expect(t2).toBeTypeOf('string');
    const row = db.prepare('SELECT * FROM llm_calls WHERE id = ?').get(t1) as Record<string, unknown>;
    expect(row).toMatchObject({ status: 'ok', actual_usd: 0.0142, reserved_usd: 0.065, input_tokens: 1800, output_tokens: 220, prompt_hash: 'p1', output_hash: 'o1', day: '2026-12-05' });
  });

  it('enforces the cap and records denied reservations at zero cost', () => {
    const db = memDb();
    const b = new LlmBudget(db, { dailyCapUsd: 0.05, now: () => T0 });
    expect(b.reserve(0.06)).toBeNull();
    expect(b.spentToday()).toBe(0);
    const denied = db.prepare("SELECT COUNT(*) AS n FROM llm_calls WHERE status = 'denied' AND actual_usd = 0").get() as { n: number };
    expect(denied.n).toBe(1);
    const t = b.reserve(0.05); // exactly at the cap is allowed
    expect(t).not.toBeNull();
    expect(b.reserve(0.0001)).toBeNull();
    expect(b.remainingToday()).toBeCloseTo(0, 10);
  });

  it('resets on the next UTC day; a reservation stays on the day it was made', () => {
    const db = memDb();
    let now = T0; // 23:00 UTC
    const b = new LlmBudget(db, { dailyCapUsd: 0.05, now: () => now });
    const t = b.reserve(0.05) as string;
    expect(b.reserve(0.01)).toBeNull();
    now = T0 + 2 * 3600 * 1000; // 01:00 next day
    expect(utcDay(now)).toBe('2026-12-06');
    expect(b.spentToday()).toBe(0);
    b.settle(t, 0.04, { status: 'ok' }); // settles yesterday's row
    expect(b.spentToday()).toBe(0);
    expect(b.reserve(0.05)).not.toBeNull();
  });

  it('timed-out calls can keep their reservation; settle is single-use', () => {
    const db = memDb();
    const b = new LlmBudget(db, { dailyCapUsd: 1, now: () => T0 });
    const t = b.reserve(0.065) as string;
    expect(b.reservedUsd(t)).toBe(0.065);
    b.settle(t, b.reservedUsd(t) ?? 0, { status: 'timeout', error: 'timeout' });
    expect(b.spentToday()).toBeCloseTo(0.065, 10);
    expect(() => b.settle(t, 0, { status: 'ok' })).toThrow(/already settled/);
    expect(() => b.settle('nope', 0, { status: 'ok' })).toThrow();
  });

  it('rejects invalid amounts and caps', () => {
    const db = memDb();
    const b = new LlmBudget(db, { dailyCapUsd: 1, now: () => T0 });
    expect(b.reserve(Number.NaN)).toBeNull();
    expect(b.reserve(-1)).toBeNull();
    expect(() => new LlmBudget(db, { dailyCapUsd: -1 })).toThrow();
  });

  it('worst-case reservation matches research/05 (Sonnet ≈ $0.065 for 6k in + 4096 out)', () => {
    expect(worstCaseCostUsd('claude-sonnet-5-5', 6000, 4096)).toBeCloseTo(0.06496, 5);
    expect(worstCaseCostUsd('claude-haiku-5-5', 6000, 4096)).toBeCloseTo(0.003248, 6);
    expect(worstCaseCostUsd('some-local-model', 6000, 4096)).toBe(0);
  });
});
