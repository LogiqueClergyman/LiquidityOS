/**
 * AnthropicProvider against a MOCKED fetch injected into the real @anthropic-ai/sdk client:
 * exercises the SDK's own request serialization, with no network and no API key.
 */
import { describe, expect, it } from 'vitest';
import { AnthropicProvider, anthropicProfileFor } from '../../src/agent/llm/anthropic.ts';
import { LlmProviderError, type LlmRequest } from '../../src/agent/llm/types.ts';
import { DECISION_JSON_SCHEMA } from '../../src/agent/schema.ts';
import { SYSTEM_PROMPT } from '../../src/agent/prompt.ts';
import { wireDecision } from './fixtures.ts';

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

type Reply = { status: number; json: unknown; headers?: Record<string, string> } | 'hang';

function mockFetch(replies: Reply[]): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply === undefined) throw new Error('no reply scripted');
    if (reply === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    }
    return new Response(JSON.stringify(reply.json), {
      status: reply.status,
      headers: { 'content-type': 'application/json', 'request-id': `req_${calls.length}`, ...reply.headers },
    });
  }) as typeof fetch;
  return { fetch: f, calls };
}

function message(text: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'text', text, citations: null },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: {
      input_tokens: 2000,
      output_tokens: 300,
      cache_creation_input_tokens: 1500,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1500 },
      output_tokens_details: { thinking_tokens: 0 },
      server_tool_use: null,
      service_tier: 'standard',
      inference_geo: 'global',
      speed: 'standard',
    },
    ...over,
  };
}

const apiError = (status: number, type: string, extra: Record<string, unknown> = {}): Reply => ({
  status,
  json: { type: 'error', error: { type, message: `${type} (synthetic)`, ...extra } },
});

function req(over: Partial<LlmRequest> = {}): LlmRequest {
  return { system: SYSTEM_PROMPT, user: '{"v":1}', jsonSchema: DECISION_JSON_SCHEMA, maxOutputTokens: 2048, cacheSystem: true, timeoutMs: 5000, ...over };
}

const DECISION_TEXT = JSON.stringify(wireDecision());

describe('AnthropicProvider request shape', () => {
  it('sends native structured output, 1h cache on system, between_tools on Sonnet 5.5, no sampling params', async () => {
    const m = mockFetch([{ status: 200, json: message(DECISION_TEXT) }]);
    const p = new AnthropicProvider({ apiKey: 'test-key-not-real', model: 'claude-sonnet-5-5', fetch: m.fetch, baseURL: 'https://gateway.example.test' });
    const r = await p.complete(req());

    expect(m.calls).toHaveLength(1);
    const c = m.calls[0] as Captured;
    expect(c.url).toBe('https://gateway.example.test/v1/messages');
    expect(c.method).toBe('POST');
    const b = c.body;
    for (const k of ['temperature', 'top_p', 'top_k', 'tools', 'tool_choice', 'stream']) expect(b, k).not.toHaveProperty(k);
    expect(b.model).toBe('claude-sonnet-5-5');
    expect(b.max_tokens).toBe(2048);
    expect(b.output_config).toEqual({ format: { type: 'json_schema', schema: DECISION_JSON_SCHEMA }, effort: 'medium' });
    expect(b.thinking).toEqual({ type: 'between_tools' });
    expect(b.system).toEqual([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }]);
    expect(b.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '{"v":1}' }] }]);
    expect(c.headers.get('anthropic-version')).toBe('2026-10-21');

    // response handling: thinking block skipped, JSON parsed, usage + cost
    expect(r.text).toBe(DECISION_TEXT);
    expect(r.parsed).toEqual(wireDecision());
    expect(r.stopReason).toBe('end_turn');
    expect(r.refusal).toBe(false);
    expect(r.usage).toEqual({ inputTokens: 2000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 1500, thinkingTokens: 0 });
    // 2000×$2 + 1500×$4 (1h write) + 300×$10 per MTok = $0.013
    expect(r.costUsd).toBeCloseTo(0.013, 10);
    expect(r.priced).toBe(true);
    expect(r.attempts).toBe(1);
  });

  it('uses per-model thinking settings (Haiku disabled, Opus adaptive/omitted)', async () => {
    const m = mockFetch([{ status: 200, json: message(DECISION_TEXT, { model: 'claude-haiku-5-5' }) }]);
    const haiku = new AnthropicProvider({ apiKey: 'k', model: 'claude-haiku-5-5', fetch: m.fetch });
    const r = await haiku.complete(req({ cacheSystem: false }));
    expect(m.calls[0]?.body.thinking).toEqual({ type: 'disabled' });
    expect((m.calls[0]?.body.system as Array<Record<string, unknown>>)[0]).not.toHaveProperty('cache_control');
    // Haiku: 2000×0.10 + 1500×0.20 + 300×0.50 = 650 → $0.00065
    expect(r.costUsd).toBeCloseTo(0.00065, 10);

    expect(anthropicProfileFor('claude-opus-5-5').thinking).toBeUndefined();
    expect(anthropicProfileFor('anthropic/claude-sonnet-5-5').thinking).toEqual({ type: 'between_tools' });
    expect(anthropicProfileFor('claude-some-gateway-model')).toEqual({ maxOutputTokens: 4096 });
  });

  it('prices the 5m/1h cache-write split and cache reads', async () => {
    const usage = {
      input_tokens: 500,
      output_tokens: 200,
      cache_creation_input_tokens: 1000,
      cache_read_input_tokens: 4000,
      cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
      output_tokens_details: { thinking_tokens: 50 },
    };
    const m = mockFetch([{ status: 200, json: message(DECISION_TEXT, { usage }) }]);
    const r = await new AnthropicProvider({ apiKey: 'k', fetch: m.fetch }).complete(req());
    // 500×2 + 1000×2.5 (5m) + 4000×0.10 + 200×10 = 5900 → $0.0059
    expect(r.costUsd).toBeCloseTo(0.0059, 10);
    expect(r.usage.cacheWrite5mTokens).toBe(1000);
    expect(r.usage.thinkingTokens).toBe(50);
  });
});

describe('AnthropicProvider failures', () => {
  it('retries once on 5xx', async () => {
    const m = mockFetch([apiError(500, 'api_error'), { status: 200, json: message(DECISION_TEXT) }]);
    const r = await new AnthropicProvider({ apiKey: 'k', fetch: m.fetch }).complete(req());
    expect(m.calls).toHaveLength(2);
    expect(r.attempts).toBe(2);
  });

  it('gives up after one retry on repeated 529', async () => {
    const m = mockFetch([apiError(529, 'overloaded_error')]);
    const err = await new AnthropicProvider({ apiKey: 'k', fetch: m.fetch }).complete(req()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmProviderError);
    expect((err as LlmProviderError).status).toBe(529);
    expect((err as LlmProviderError).retryable).toBe(true);
    expect(m.calls).toHaveLength(2);
  });

  it('never retries 4xx, including the spend-limit 429', async () => {
    const spend = mockFetch([apiError(429, 'rate_limit_error', { details: { error_code: 'enforced_spend_limit_reached' } })]);
    const e1 = (await new AnthropicProvider({ apiKey: 'k', fetch: spend.fetch }).complete(req()).catch((e: unknown) => e)) as LlmProviderError;
    expect(e1.kind).toBe('spend_limit');
    expect(e1.retryable).toBe(false);
    expect(spend.calls).toHaveLength(1);

    const rl = mockFetch([apiError(429, 'rate_limit_error'), { status: 200, json: message(DECISION_TEXT) }]);
    const e2 = (await new AnthropicProvider({ apiKey: 'k', fetch: rl.fetch }).complete(req()).catch((e: unknown) => e)) as LlmProviderError;
    expect(e2.kind).toBe('http');
    expect(rl.calls).toHaveLength(1);

    const bad = mockFetch([apiError(400, 'invalid_request_error')]);
    const e3 = (await new AnthropicProvider({ apiKey: 'k', fetch: bad.fetch }).complete(req()).catch((e: unknown) => e)) as LlmProviderError;
    expect(e3.status).toBe(400);
    expect(bad.calls).toHaveLength(1);
  });

  it('times out, retries once, and flags the call as possibly billed', async () => {
    const m = mockFetch(['hang']);
    const err = (await new AnthropicProvider({ apiKey: 'k', fetch: m.fetch }).complete(req({ timeoutMs: 40 })).catch((e: unknown) => e)) as LlmProviderError;
    expect(err).toBeInstanceOf(LlmProviderError);
    expect(err.kind).toBe('timeout');
    expect(err.mayHaveBilled).toBe(true);
    expect(m.calls).toHaveLength(2);
  });

  it('detects refusals via stop_reason (billed usage is still reported)', async () => {
    const m = mockFetch([
      {
        status: 200,
        json: message('', {
          content: [],
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'reasoning_extraction', explanation: null },
          usage: { input_tokens: 3000, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        }),
      },
    ]);
    const r = await new AnthropicProvider({ apiKey: 'k', fetch: m.fetch }).complete(req());
    expect(r.refusal).toBe(true);
    expect(r.parsed).toBeNull();
    expect(r.refusalDetail).toBe('reasoning_extraction');
    expect(r.costUsd).toBeCloseTo((3000 * 2 + 5 * 10) / 1e6, 10);
  });

  it('requires an API key', () => {
    expect(() => new AnthropicProvider({ apiKey: '' })).toThrow(LlmProviderError);
  });
});
