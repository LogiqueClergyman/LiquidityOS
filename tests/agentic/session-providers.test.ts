/**
 * Tool-loop providers (src/agentic/llm) through the real session loop with MOCKED fetch (no network, no key):
 * Anthropic request shape (cache_control placement, thinking per model, disable_parallel_tool_use, strict tools,
 * verbatim resend of thinking signatures, byte capture, usage/cost, error classes) and the OpenAI-compatible mapping
 * (tools as strict functions, parallel_tool_calls, tool_calls with raw string arguments, role:'tool' replies,
 * finish_reason, usage with cached/reasoning tokens, price override).
 */
import { describe, expect, it } from 'vitest';
import { LlmProviderError } from '../../src/agent/llm/types.ts';
import type { LoopRequest } from '../../src/agentic/contract.ts';
import { AnthropicLoopProvider, anthropicLoopProfile, buildAnthropicLoopBody, mapAnthropicStop } from '../../src/agentic/llm/anthropic-loop.ts';
import { replayScript, ScriptedProvider } from '../../src/agentic/llm/scripted.ts';
import { diffRequestStats, mapOpenAiStop, OpenAiLoopProvider, rateLimitWaitMs, transientWaitMs, usageFromOpenAi } from '../../src/agentic/llm/openai-loop.ts';
import { createLoopProvider, parseOpenAiCompatKnobs } from '../../src/agentic/llm/factory.ts';
import { runSession } from '../../src/agentic/session/loop.ts';
import { SYSTEM_PROMPT } from '../../src/agentic/session/prompt.ts';
import { sha256Hex } from '../../src/lib/hash.ts';
import { fakeImpls, HOLD_INPUT, makeSnapshot, MODEL_RULE, modelTarget, proposeInput } from './session-fixtures.ts';

interface Captured {
  url: string;
  body: string;
  headers: Record<string, string>;
}

function mockFetch(responses: Array<() => Response>, captured: Captured[]): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    captured.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? ''), headers });
    const r = responses[i++];
    if (!r) throw new Error('mock fetch: no response left');
    return r();
  }) as typeof fetch;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): (() => Response) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function anthropicMsg(content: unknown[], stop: string, usage: Record<string, unknown> = {}): unknown {
  return {
    id: 'msg_x',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 180, cache_creation_input_tokens: 6500, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1100, ephemeral_1h_input_tokens: 5400 }, ...usage },
  };
}

const THINK = { type: 'thinking', thinking: 'progress update', signature: 'EqQBCkgIBxABGAIiQ...sig' };

describe('Anthropic tool-loop provider (mocked fetch)', () => {
  it('request shape, verbatim resend, byte capture, usage and cost through a full session', async () => {
    const cap: Captured[] = [];
    const fetchFn = mockFetch(
      [
        json(200, anthropicMsg([THINK, { type: 'tool_use', id: 'toolu_1', name: 'evaluate_target', input: { target: modelTarget(0.25), rule: MODEL_RULE } }], 'tool_use'), { 'request-id': 'req_1' }),
        json(200, anthropicMsg([{ type: 'tool_use', id: 'toolu_2', name: 'submit_decision', input: proposeInput(0.25, ['t1']) }], 'tool_use', { cache_creation_input_tokens: 0, cache_read_input_tokens: 7600, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), {
          'request-id': 'req_2',
        }),
      ],
      cap,
    );
    const provider = new AnthropicLoopProvider({ apiKey: 'test-key', model: 'claude-sonnet-5-5', fetch: fetchFn });
    const r = await runSession({ snap: makeSnapshot(), provider, impls: fakeImpls() });
    expect(r.outcome.end).toBe('ACCEPTED');
    expect(cap).toHaveLength(2);
    expect(cap[0]?.url).toMatch(/\/v1\/messages$/);
    const b0 = JSON.parse(cap[0]?.body ?? '{}') as Record<string, unknown>;
    expect(Object.keys(b0)).toEqual(['model', 'max_tokens', 'thinking', 'tool_choice', 'cache_control', 'system', 'tools', 'messages']);
    expect(b0).toMatchObject({
      model: 'claude-sonnet-5-5',
      max_tokens: 16384,
      thinking: { type: 'between_tools' },
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      cache_control: { type: 'ephemeral', ttl: '5m' },
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    });
    for (const k of ['temperature', 'top_p', 'top_k', 'output_config']) expect(b0).not.toHaveProperty(k);
    const tools = b0.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(12);
    for (const t of tools) {
      expect(t.strict).toBe(true);
      expect(t).not.toHaveProperty('cache_control');
      expect((t.input_schema as { additionalProperties: boolean }).additionalProperties).toBe(false);
    }
    // request 2: assistant content resent verbatim (thinking signature included), tool_result with the envelope
    const b1 = JSON.parse(cap[1]?.body ?? '{}') as { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    expect(b1.messages[1]).toEqual({ role: 'assistant', content: [THINK, { type: 'tool_use', id: 'toolu_1', name: 'evaluate_target', input: { target: modelTarget(0.25), rule: MODEL_RULE } }] });
    expect(b1.messages[2]?.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    expect(b1.messages[2]?.content[0]).not.toHaveProperty('is_error');
    // byte-prefix property on the exact wire bytes, and the hashes are of those bytes
    expect((cap[1]?.body ?? '').startsWith((cap[0]?.body ?? '').slice(0, -2))).toBe(true);
    expect(r.requestBodyHashes).toEqual([sha256Hex(cap[0]?.body ?? ''), sha256Hex(cap[1]?.body ?? '')]);
    expect(r.transcript.priv.requests.map((q) => q.body)).toEqual([cap[0]?.body, cap[1]?.body]);
    // usage: 5m/1h writes split; cost from the price table (Sonnet 2/10, w5m 2.5, w1h 4, read 0.1)
    expect(r.outcome.usage).toMatchObject({ inputTokens: 2400, outputTokens: 360, cacheWriteTokens: 6500, cacheWrite5mTokens: 1100, cacheReadTokens: 7600 });
    const c1 = (1200 * 2 + 1100 * 2.5 + 5400 * 4 + 180 * 10) / 1e6;
    const c2 = (1200 * 2 + 7600 * 0.1 + 180 * 10) / 1e6;
    expect(r.outcome.costUsd).toBeCloseTo(c1 + c2, 12);
    const resp = r.transcript.records.filter((x) => x.type === 'response');
    expect(resp.map((x) => (x as { requestId: string | null }).requestId)).toEqual(['req_1', 'req_2']);
    expect(cap[0]?.headers.authorization ?? cap[0]?.headers['x-api-key']).toBeDefined();
  });

  it('verify: a scripted replay of the recorded responses reproduces every request byte and the transcript hash', async () => {
    const steps = (): Array<() => Response> => [
      json(200, anthropicMsg([THINK, { type: 'tool_use', id: 'toolu_1', name: 'evaluate_target', input: { target: modelTarget(0.4), rule: MODEL_RULE } }], 'tool_use'), { 'request-id': 'req_1' }),
      json(200, anthropicMsg([{ type: 'text', text: 'proposing' }, { type: 'tool_use', id: 'toolu_2', name: 'submit_decision', input: proposeInput(0.4, ['t1']) }], 'tool_use'), { 'request-id': 'req_2' }),
      json(200, anthropicMsg([{ type: 'tool_use', id: 'toolu_3', name: 'submit_decision', input: HOLD_INPUT }], 'tool_use'), { 'request-id': 'req_3' }),
    ];
    const live = new AnthropicLoopProvider({ apiKey: 'k', model: 'claude-sonnet-5-5', fetch: mockFetch(steps(), []) });
    const rec = await runSession({ snap: makeSnapshot(), provider: live, impls: fakeImpls() });
    expect(rec.outcome.end).toBe('HOLD');
    const replay = new ScriptedProvider(replayScript(rec.transcript.records, rec.transcript.priv), {
      name: 'anthropic',
      model: 'claude-sonnet-5-5',
      settings: live.settings(),
      serialize: (req) => JSON.stringify(buildAnthropicLoopBody('claude-sonnet-5-5', req, live.profile, live.autoCacheTtl)),
      expectedRequestHashes: rec.requestBodyHashes,
    });
    const v = await runSession({ snap: makeSnapshot(), provider: replay, impls: fakeImpls() });
    expect(v.requestBodyHashes).toEqual(rec.requestBodyHashes);
    expect(v.outcome.transcriptHash).toBe(rec.outcome.transcriptHash);
    expect(v.outcome.toolRoot).toBe(rec.outcome.toolRoot);
    expect(v.outcome.end).toBe('HOLD');
  });

  it('thinking per model: Sonnet between_tools (default) / adaptive; Haiku disabled; invalid combinations fail fast', () => {
    expect(anthropicLoopProfile('claude-sonnet-5-5')).toEqual({ thinking: { type: 'between_tools' }, effort: null });
    expect(anthropicLoopProfile('claude-sonnet-5-5', { thinking: 'adaptive', effort: 'medium' })).toEqual({ thinking: { type: 'adaptive' }, effort: 'medium' });
    expect(anthropicLoopProfile('claude-haiku-5-5')).toEqual({ thinking: { type: 'disabled' }, effort: null });
    expect(anthropicLoopProfile('claude-opus-5-5').thinking).toBeNull();
    expect(() => anthropicLoopProfile('claude-sonnet-5-5', { thinking: 'disabled' })).toThrow(LlmProviderError);
    expect(() => anthropicLoopProfile('claude-haiku-5-5', { thinking: 'between_tools' })).toThrow(LlmProviderError);
  });

  it('Haiku body: thinking disabled, effort in output_config; live sessions use the 5m static TTL', async () => {
    const cap: Captured[] = [];
    const provider = new AnthropicLoopProvider({
      apiKey: 'k',
      model: 'claude-haiku-5-5',
      effort: 'low',
      fetch: mockFetch([json(200, anthropicMsg([{ type: 'tool_use', id: 'h1', name: 'submit_decision', input: HOLD_INPUT }], 'tool_use'))], cap),
    });
    const r = await runSession({ snap: makeSnapshot({ mode: 'live' }), provider, impls: fakeImpls() });
    expect(r.outcome.end).toBe('HOLD');
    const b = JSON.parse(cap[0]?.body ?? '{}') as Record<string, unknown>;
    expect(b.thinking).toEqual({ type: 'disabled' });
    expect(b.output_config).toEqual({ effort: 'low' });
    expect((b.system as Array<{ cache_control: unknown }>)[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
  });

  it('error classes: the 429 spend cap is not retried; 5xx is retried once; refusal maps to HOLD_REFUSAL', async () => {
    const spendCap = [json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'spend limit', details: { error_code: 'enforced_spend_limit_reached' } } })];
    const cap1: Captured[] = [];
    const p1 = new AnthropicLoopProvider({ apiKey: 'k', fetch: mockFetch(spendCap, cap1) });
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 100, staticCacheTtl: '5m' };
    await expect(p1.send(req)).rejects.toMatchObject({ kind: 'spend_limit', status: 429 });
    expect(cap1).toHaveLength(1);

    const cap2: Captured[] = [];
    const p2 = new AnthropicLoopProvider({
      apiKey: 'k',
      fetch: mockFetch([json(500, { type: 'error', error: { type: 'api_error', message: 'boom' } }), json(200, anthropicMsg([{ type: 'text', text: 'ok' }], 'end_turn'))], cap2),
    });
    const res = await p2.send(req);
    expect(cap2).toHaveLength(2);
    expect(cap2[1]?.body).toBe(cap2[0]?.body);
    expect(res.stopReason).toBe('end_turn');

    const p3 = new AnthropicLoopProvider({ apiKey: 'k', fetch: mockFetch([json(200, anthropicMsg([], 'refusal'))], []) });
    const r = await runSession({ snap: makeSnapshot(), provider: p3, impls: fakeImpls() });
    expect(r.outcome.end).toBe('HOLD_REFUSAL');
    expect(mapAnthropicStop('model_context_window_exceeded')).toBe('max_tokens');
    expect(mapAnthropicStop('pause_turn')).toBe('other');
  });
});

function oaiResponse(message: Record<string, unknown>, finish: string, usage: Record<string, unknown> = {}): unknown {
  return {
    id: 'chatcmpl-1',
    model: 'gpt-6-luna',
    choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 3000, completion_tokens: 250, prompt_tokens_details: { cached_tokens: 2000 }, completion_tokens_details: { reasoning_tokens: 100 }, ...usage },
  };
}

describe('OpenAI-compatible tool-loop provider (mocked fetch)', () => {
  it('maps tools, parallel calls, raw string arguments (invalid JSON → ARGS_INVALID_JSON), role:tool replies and usage', async () => {
    const cap: Captured[] = [];
    const fetchFn = mockFetch(
      [
        json(
          200,
          oaiResponse(
            {
              content: 'checking',
              reasoning_content: 'private reasoning text',
              tool_calls: [
                { id: 'call_a', type: 'function', function: { name: 'vol_forecasts', arguments: '{"series":"S"}' } },
                { id: 'call_b', type: 'function', function: { name: 'quick_check', arguments: '{"pool":"POOL_3",' } },
              ],
            },
            'tool_calls',
          ),
        ),
        json(200, oaiResponse({ content: null, tool_calls: [{ id: 'call_c', type: 'function', function: { name: 'submit_decision', arguments: JSON.stringify(HOLD_INPUT) } }] }, 'stop')),
      ],
      cap,
    );
    const provider = new OpenAiLoopProvider({
      baseURL: 'https://example.invalid/api/v1/',
      model: 'openai/gpt-6-luna',
      apiKey: 'sk-test',
      reasoningEffort: 'low',
      fetch: fetchFn,
      price: { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01 },
      extraBody: { provider: { order: ['openai'], allow_fallbacks: false } },
    });
    const r = await runSession({ snap: makeSnapshot(), provider, impls: fakeImpls() });
    expect(r.outcome.end).toBe('HOLD');
    expect(cap[0]?.url).toBe('https://example.invalid/api/v1/chat/completions');
    expect(cap[0]?.headers.authorization).toBe('Bearer sk-test');
    const b0 = JSON.parse(cap[0]?.body ?? '{}') as Record<string, unknown>;
    expect(Object.keys(b0)).toEqual(['model', 'max_tokens', 'tool_choice', 'stream', 'parallel_tool_calls', 'reasoning_effort', 'provider', 'tools', 'messages']);
    expect(b0).toMatchObject({ tool_choice: 'auto', stream: false, parallel_tool_calls: false, reasoning_effort: 'low', max_tokens: 16384 });
    const tools = b0.tools as Array<{ type: string; function: { name: string; strict: boolean; parameters: unknown } }>;
    expect(tools.map((t) => [t.type, t.function.strict])).toEqual(Array.from({ length: 12 }, () => ['function', true]));
    expect((b0.messages as Array<{ role: string }>)[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });

    const b1 = JSON.parse(cap[1]?.body ?? '{}') as { messages: Array<Record<string, unknown>> };
    const tail = b1.messages.slice(-3);
    expect(tail[0]).toEqual({
      role: 'assistant',
      content: 'checking',
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'vol_forecasts', arguments: '{"series":"S"}' } },
        { id: 'call_b', type: 'function', function: { name: 'quick_check', arguments: '{"pool":"POOL_3",' } },
      ],
    });
    expect(JSON.stringify(b1)).not.toContain('private reasoning text'); // reasoning is recorded, never echoed
    expect(tail.slice(1).map((m) => [m.role, m.tool_call_id])).toEqual([
      ['tool', 'call_a'],
      ['tool', 'call_b'],
    ]);
    expect(JSON.parse(String(tail[2]?.content))).toMatchObject({ ok: false, err: 'ARGS_INVALID_JSON', id: 't2' });
    expect((cap[1]?.body ?? '').startsWith((cap[0]?.body ?? '').slice(0, -2))).toBe(true);
    // usage: uncached = prompt − cached; cost from the configured price
    expect(r.outcome.usage).toMatchObject({ inputTokens: 2000, cacheReadTokens: 4000, outputTokens: 500, thinkingTokens: 200 });
    expect(r.outcome.costUsd).toBeCloseTo((2000 * 0.1 + 4000 * 0.01 + 500 * 0.5) / 1e6, 12);
    expect(r.requestBodyHashes[0]).toBe(sha256Hex(cap[0]?.body ?? ''));
  });

  it('Gemini thought signatures: a tool call extra_content is resent verbatim in the next request', async () => {
    const cap: Captured[] = [];
    const sig = { google: { thought_signature: 'SIG_A' } };
    const fetchFn = mockFetch(
      [
        json(200, oaiResponse({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'vol_forecasts', arguments: '{"series":"S"}' }, extra_content: sig }] }, 'tool_calls')),
        json(200, oaiResponse({ content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'submit_decision', arguments: JSON.stringify(HOLD_INPUT) } }] }, 'tool_calls')),
      ],
      cap,
    );
    const provider = new OpenAiLoopProvider({ baseURL: 'https://example.invalid/v1beta/openai', model: 'gemini-x', fetch: fetchFn });
    const r = await runSession({ snap: makeSnapshot(), provider, impls: fakeImpls() });
    expect(r.outcome.end).toBe('HOLD');
    const b1 = JSON.parse(cap[1]?.body ?? '{}') as { messages: Array<Record<string, any>> };
    const asst = b1.messages.find((m) => m.role === 'assistant');
    expect(asst?.tool_calls?.[0]).toEqual({ id: 'call_1', type: 'function', function: { name: 'vol_forecasts', arguments: '{"series":"S"}' }, extra_content: sig });
  });

  it('finish_reason mapping and options', () => {
    expect(mapOpenAiStop('tool_calls', true, false)).toBe('tool_use');
    expect(mapOpenAiStop('stop', true, false)).toBe('tool_use');
    expect(mapOpenAiStop('stop', false, false)).toBe('end_turn');
    expect(mapOpenAiStop('length', false, false)).toBe('max_tokens');
    expect(mapOpenAiStop('content_filter', false, false)).toBe('refusal');
    expect(mapOpenAiStop('stop', false, true)).toBe('refusal');
    expect(mapOpenAiStop('weird', false, false)).toBe('other');
    expect(usageFromOpenAi(undefined)).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const p = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', parallelToolCallsParam: false, tokenParam: 'max_completion_tokens', strictTools: false });
    const body = p.buildBody({ system: 's', tools: [{ name: 'a', description: 'd', inputSchema: { type: 'object' }, strict: true }], messages: [], maxTokens: 10, staticCacheTtl: '5m' });
    expect(body).not.toHaveProperty('parallel_tool_calls');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body.max_completion_tokens).toBe(10);
    expect((body.tools as Array<{ function: { strict: boolean } }>)[0]?.function.strict).toBe(false);
  });

  it('HTTP 429 is not retried; 5xx is retried once; length → HOLD_TRUNCATED', async () => {
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 10, staticCacheTtl: '5m' };
    const cap: Captured[] = [];
    const p = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', fetch: mockFetch([json(429, { error: { message: 'rate' } })], cap) });
    await expect(p.send(req)).rejects.toMatchObject({ kind: 'http', status: 429, retryable: false });
    expect(cap).toHaveLength(1);
    const cap2: Captured[] = [];
    const p2 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', fetch: mockFetch([json(503, {}), json(200, oaiResponse({ content: 'hello' }, 'stop'))], cap2) });
    expect((await p2.send(req)).stopReason).toBe('end_turn');
    expect(cap2).toHaveLength(2);
    const p202 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', fetch: mockFetch([json(202, {}, { 'nvcf-reqid': 'req-123' }), json(200, oaiResponse({ content: 'late' }, 'stop'))], []) });
    await expect(p202.send(req)).rejects.toMatchObject({ kind: 'http', status: 202, retryable: false, mayHaveBilled: true, message: expect.stringContaining('NVCF-REQID req-123') });
    const p3 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', fetch: mockFetch([json(200, oaiResponse({ content: 'par' }, 'length'))], []) });
    expect((await runSession({ snap: makeSnapshot(), provider: p3, impls: fakeImpls() })).outcome.end).toBe('HOLD_TRUNCATED');
  });
});

describe('createLoopProvider (env → provider, no secrets echoed)', () => {
  const base = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined, OPENAI_COMPAT_BASE_URL: undefined, OPENAI_COMPAT_API_KEY: undefined, LLM_MODEL: undefined, LLM_FALLBACK_MODEL: undefined };
  it('builds Anthropic / OpenAI-compatible providers and refuses stub or missing settings', () => {
    const a = createLoopProvider({ ...base, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-secret' });
    expect([a.name, a.model]).toEqual(['anthropic', 'claude-sonnet-5-5']);
    const o = createLoopProvider({ ...base, LLM_PROVIDER: 'openai-compatible', OPENAI_COMPAT_BASE_URL: 'http://x', LLM_MODEL: 'openai/gpt-6-luna' }, { priceOverride: { inputPerMTok: 0.1, outputPerMTok: 0.5 }, envKnobs: {} });
    expect([o.name, o.model]).toEqual(['openai-compatible', 'openai/gpt-6-luna']);
    expect((o as OpenAiLoopProvider).settings()).toMatchObject({ reasoning_effort: 'low', parallel_tool_calls: false });
    expect(() => createLoopProvider({ ...base, LLM_PROVIDER: 'stub' })).toThrow(LlmProviderError);
    try {
      createLoopProvider({ ...base, LLM_PROVIDER: 'anthropic' });
    } catch (e) {
      expect(String(e)).not.toContain('sk-');
    }
    expect(() => createLoopProvider({ ...base, LLM_PROVIDER: 'openai-compatible' })).toThrow(/OPENAI_COMPAT_BASE_URL/);
  });

  it('OPENAI_COMPAT_* wire knobs: parsed strictly; caller options win over env, env over the code defaults', () => {
    expect(parseOpenAiCompatKnobs({})).toEqual({});
    expect(
      parseOpenAiCompatKnobs({
        OPENAI_COMPAT_REASONING_EFFORT: 'off',
        OPENAI_COMPAT_PARALLEL_TOOL_CALLS_PARAM: 'omit',
        OPENAI_COMPAT_STRICT_TOOLS: 'false',
        OPENAI_COMPAT_TOKEN_PARAM: 'max_completion_tokens',
        OPENAI_COMPAT_RATE_LIMIT_RETRIES: '3',
      }),
    ).toEqual({ reasoningEffort: null, parallelToolCallsParam: false, strictTools: false, tokenParam: 'max_completion_tokens', rateLimitRetries: 3 });
    expect(parseOpenAiCompatKnobs({ OPENAI_COMPAT_REASONING_EFFORT: 'Medium', OPENAI_COMPAT_STRICT_TOOLS: '' })).toEqual({ reasoningEffort: 'medium' });
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_REASONING_EFFORT: 'max' })).toThrow(/OPENAI_COMPAT_REASONING_EFFORT/);
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_RATE_LIMIT_RETRIES: '11' })).toThrow(/0\.\.10/);
    expect(parseOpenAiCompatKnobs({ OPENAI_COMPAT_TRANSIENT_RETRIES: '6', OPENAI_COMPAT_SERVICE_TIER: 'Flex' })).toEqual({ transientRetries: 6, serviceTier: 'flex' });
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_SERVICE_TIER: 'cheap' })).toThrow(/OPENAI_COMPAT_SERVICE_TIER/);
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_TRANSIENT_RETRIES: '-1' })).toThrow(/0\.\.10/);
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_TOKEN_PARAM: 'tokens' })).toThrow(LlmProviderError);

    const env = { ...base, LLM_PROVIDER: 'openai-compatible' as const, OPENAI_COMPAT_BASE_URL: 'http://x', LLM_MODEL: 'm' };
    const knobs = { reasoningEffort: null, parallelToolCallsParam: false, strictTools: false, tokenParam: 'max_completion_tokens' as const, rateLimitRetries: 2 };
    const o = createLoopProvider(env, { envKnobs: knobs }) as OpenAiLoopProvider;
    expect(o.settings()).toMatchObject({ reasoning_effort: 'not sent', parallel_tool_calls: 'not sent', strict: false, tokenParam: 'max_completion_tokens', rateLimitRetries: 2 });
    const body = o.buildBody({ system: 's', tools: [{ name: 'a', description: 'd', inputSchema: { type: 'object' }, strict: true }], messages: [], maxTokens: 10, staticCacheTtl: '5m' });
    expect(Object.keys(body)).toEqual(['model', 'max_completion_tokens', 'tool_choice', 'stream', 'tools', 'messages']);
    const explicit = createLoopProvider(env, { envKnobs: knobs, reasoningEffort: 'high', parallelToolCallsParam: true }) as OpenAiLoopProvider;
    expect(explicit.settings()).toMatchObject({ reasoning_effort: 'high', parallel_tool_calls: false });
  });

  it('opt-in 429 back-off: retried after Retry-After / exponential wait, not counted as a billed attempt', async () => {
    expect(rateLimitWaitMs('3', 1)).toBe(3000);
    expect(rateLimitWaitMs('120', 1)).toBe(30_000);
    expect(rateLimitWaitMs(null, 1)).toBe(2000);
    expect(rateLimitWaitMs(null, 3)).toBe(8000);
    expect(rateLimitWaitMs('Thu, 01 Jan 1970 00:00:05 GMT', 1, 1000)).toBe(4000);
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 10, staticCacheTtl: '5m' };
    const waits: number[] = [];
    const cap: Captured[] = [];
    const rl = (): Response => new Response(JSON.stringify({ error: { message: 'rate' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
    const ok = (): Response => new Response(JSON.stringify(oaiResponse({ content: 'hello' }, 'stop')), { status: 200, headers: { 'content-type': 'application/json' } });
    const p = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', rateLimitRetries: 2, sleep: async (ms) => void waits.push(ms), fetch: mockFetch([rl, rl, ok], cap) });
    expect((await p.send(req)).stopReason).toBe('end_turn');
    expect(cap).toHaveLength(3);
    expect(waits).toEqual([1000, 1000]);
    expect(new Set(cap.map((c) => c.body)).size).toBe(1); // identical request bytes on every attempt
    const cap2: Captured[] = [];
    const p2 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', rateLimitRetries: 1, sleep: async () => {}, fetch: mockFetch([rl, rl, ok], cap2) });
    await expect(p2.send(req)).rejects.toMatchObject({ kind: 'http', status: 429 });
    expect(cap2).toHaveLength(2);
  });

  it('service tier knob → service_tier in the body; transient retries back off and are counted', async () => {
    const env = { ...base, LLM_PROVIDER: 'openai-compatible' as const, OPENAI_COMPAT_BASE_URL: 'http://x', LLM_MODEL: 'm' };
    const flex = createLoopProvider(env, { envKnobs: { serviceTier: 'flex', transientRetries: 3 } }) as OpenAiLoopProvider;
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 10, staticCacheTtl: '5m' };
    expect(flex.buildBody(req).service_tier).toBe('flex');
    expect(flex.settings()).toMatchObject({ extraBody: { service_tier: 'flex' }, transientRetries: 3 });
    expect(transientWaitMs(null, 1)).toBe(5000);
    expect(transientWaitMs(null, 3)).toBe(20_000);
    expect(transientWaitMs(null, 9)).toBe(120_000);
    expect(transientWaitMs('7', 1)).toBe(7000);

    const waits: number[] = [];
    const cap: Captured[] = [];
    const unavailable = (): Response => new Response(JSON.stringify({ error: { message: 'at capacity' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    const rl = (): Response => new Response(JSON.stringify({ error: { message: 'rate' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
    const ok = (): Response => new Response(JSON.stringify(oaiResponse({ content: 'hello' }, 'stop')), { status: 200, headers: { 'content-type': 'application/json' } });
    const p = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', transientRetries: 3, rateLimitRetries: 2, sleep: async (ms) => void waits.push(ms), fetch: mockFetch([unavailable, rl, unavailable, ok], cap) });
    const s0 = p.requestStats();
    expect((await p.send(req)).stopReason).toBe('end_turn');
    expect(cap).toHaveLength(4);
    expect(waits).toEqual([5000, 1000, 10_000]);
    const s1 = p.requestStats();
    expect(s1).toEqual({ requests: 1, ok: 1, failedAttempts: 3, retries: 3, unrecovered: 0, byCause: { http_503: 2, http_429: 1 }, waitMs: 16_000, tierFallbacks: 0 });

    // exhausted: the request is unrecovered (the session then holds)
    const p2 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', transientRetries: 1, sleep: async () => {}, fetch: mockFetch([unavailable, unavailable, ok], []) });
    await expect(p2.send(req)).rejects.toMatchObject({ kind: 'http', status: 503 });
    expect(p2.requestStats()).toMatchObject({ requests: 1, ok: 0, failedAttempts: 2, retries: 1, unrecovered: 1 });
    // 4xx other than 429 is never retried
    const p3 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', transientRetries: 5, sleep: async () => {}, fetch: mockFetch([json(400, { error: { message: 'bad' } }), ok], []) });
    await expect(p3.send(req)).rejects.toMatchObject({ status: 400 });
    expect(p3.requestStats()).toMatchObject({ failedAttempts: 1, retries: 0, unrecovered: 1, byCause: { http_400: 1 } });
    // per-run diff of cumulative snapshots
    expect(diffRequestStats(s0, s1)).toEqual(s1);
    expect(diffRequestStats(s1, s1)).toEqual({ requests: 0, ok: 0, failedAttempts: 0, retries: 0, unrecovered: 0, byCause: {}, waitMs: 0, tierFallbacks: 0 });
  });

  it('flex tier fallback: a slow or refused flex attempt is re-sent once on the standard tier, priced ×2', async () => {
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 10, staticCacheTtl: '5m' };
    const ok = (): Response => new Response(JSON.stringify(oaiResponse({ content: 'hello' }, 'stop', { prompt_tokens: 1_000_000, completion_tokens: 0 })), { status: 200, headers: { 'content-type': 'application/json' } });
    const busy = (): Response => new Response(JSON.stringify({ error: { message: 'at capacity' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    const price = { inputPerMTok: 0.75, outputPerMTok: 3.75 };
    const mk = (responses: Array<() => Response>, cap: Captured[]) =>
      new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', price, extraBody: { service_tier: 'flex' }, tierFallback: { afterMs: 30_000, priceMultiplier: 2 }, transientRetries: 2, sleep: async () => {}, fetch: mockFetch(responses, cap) });
    // flex answers: flex price, no fallback
    const cap0: Captured[] = [];
    const p0 = mk([ok], cap0);
    expect((await p0.send(req)).costUsd).toBeCloseTo(0.75, 6);
    expect(JSON.parse(cap0[0]!.body).service_tier).toBe('flex');
    expect(p0.requestStats().tierFallbacks).toBe(0);
    // 503 on flex → standard (service_tier removed), standard price
    const cap1: Captured[] = [];
    const p1 = mk([busy, ok], cap1);
    const r1 = await p1.send(req);
    expect(r1.costUsd).toBeCloseTo(1.5, 6);
    expect(cap1).toHaveLength(2);
    expect(JSON.parse(cap1[1]!.body).service_tier).toBeUndefined();
    expect(r1.requestBodyHash).toBe(sha256Hex(cap1[1]!.body));
    expect(p1.requestStats()).toMatchObject({ requests: 1, ok: 1, tierFallbacks: 1, byCause: { http_503_flex: 1 } });
    // a timeout on flex → standard
    const cap2: Captured[] = [];
    const slow: typeof fetch = async (url, init) => {
      cap2.push({ url: String(url), body: String(init?.body ?? ''), headers: {} } as Captured);
      if (cap2.length === 1) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return ok();
    };
    const p2 = new OpenAiLoopProvider({ baseURL: 'http://x', model: 'm', price, extraBody: { service_tier: 'flex' }, tierFallback: { afterMs: 30_000, priceMultiplier: 2 }, sleep: async () => {}, fetch: slow });
    expect((await p2.send(req)).costUsd).toBeCloseTo(1.5, 6);
    expect(p2.requestStats()).toMatchObject({ tierFallbacks: 1, byCause: { timeout: 1 } });
    // knobs
    expect(parseOpenAiCompatKnobs({ OPENAI_COMPAT_TIER_FALLBACK_MS: '45000' })).toEqual({ tierFallback: { afterMs: 45_000, priceMultiplier: 2 } });
    expect(() => parseOpenAiCompatKnobs({ OPENAI_COMPAT_TIER_FALLBACK_MS: '10' })).toThrow(/1000\.\.600000/);
  });

  it('Anthropic adapter: 429 and 529 retried with back-off, counted; spend cap never retried', async () => {
    const req: LoopRequest = { system: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 10, staticCacheTtl: '5m' };
    const ok = json(200, anthropicMsg([{ type: 'text', text: 'OK' }], 'end_turn'));
    const rl = json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { 'retry-after': '2' });
    const overloaded = json(529, { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } });
    const waits: number[] = [];
    const p = new AnthropicLoopProvider({ apiKey: 'k', model: 'claude-sonnet-5-5', rateLimitRetries: 3, transientRetries: 3, sleep: async (ms) => void waits.push(ms), fetch: mockFetch([rl, overloaded, ok], []) });
    expect((await p.send(req)).stopReason).toBe('end_turn');
    expect(waits).toEqual([2000, 5000]);
    expect(p.requestStats()).toMatchObject({ requests: 1, ok: 1, failedAttempts: 2, retries: 2, unrecovered: 0, byCause: { http_429: 1, http_529: 1 } });
    const spend = json(429, { type: 'error', error: { type: 'invalid_request_error', message: 'spend cap' }, request_id: 'r' });
    const p2 = new AnthropicLoopProvider({ apiKey: 'k', model: 'claude-sonnet-5-5', transientRetries: 3, sleep: async () => {}, fetch: mockFetch([spend, ok], []) });
    await expect(p2.send(req)).rejects.toMatchObject({ status: 429 });
    expect(p2.requestStats()).toMatchObject({ unrecovered: 1, retries: 0 });
  });

  it('Anthropic adapter: strictTools false sends every tool non-strict (large schemas) and records it in settings', () => {
    const req: LoopRequest = { system: 's', tools: [{ name: 'a', description: 'd', inputSchema: { type: 'object' }, strict: true }], messages: [], maxTokens: 10, staticCacheTtl: '5m' };
    const strict = new AnthropicLoopProvider({ apiKey: 'k', model: 'claude-sonnet-5-5' });
    const loose = new AnthropicLoopProvider({ apiKey: 'k', model: 'claude-sonnet-5-5', strictTools: false });
    expect((strict.buildBody(req).tools as Array<{ strict?: boolean }>)[0]?.strict).toBe(true);
    expect((loose.buildBody(req).tools as Array<{ strict?: boolean }>)[0]?.strict).toBe(false);
    expect(loose.settings().strict).toBe(false);
  });
});
