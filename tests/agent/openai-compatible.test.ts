import { describe, expect, it } from 'vitest';
import { ensureSchemaTypes, OpenAiCompatibleProvider } from '../../src/agent/llm/openai-compatible.ts';
import { LlmProviderError, type LlmRequest } from '../../src/agent/llm/types.ts';
import { DECISION_JSON_SCHEMA } from '../../src/agent/schema.ts';
import { wireDecision } from './fixtures.ts';

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}
type Reply = { status: number; body: unknown } | 'hang';

function mockFetch(replies: Reply[]): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply === undefined) throw new Error('no reply scripted');
    if (reply === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation timed out.', 'TimeoutError')));
      });
    }
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status });
  }) as typeof fetch;
  return { fetch: f, calls };
}

function completion(content: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chatcmpl-test',
    model: 'llama-3.3-70b',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 2500, completion_tokens: 180, prompt_tokens_details: { cached_tokens: 1000 } },
    ...over,
  };
}

const req = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  system: 'You are a test system prompt. Reply in JSON.',
  user: '{"v":1}',
  jsonSchema: DECISION_JSON_SCHEMA,
  maxOutputTokens: 1024,
  timeoutMs: 5000,
  ...over,
});

const TEXT = JSON.stringify(wireDecision());

describe('OpenAiCompatibleProvider', () => {
  it('sends response_format json_schema (strict) with typed enums, bearer auth, no sampling params', async () => {
    const m = mockFetch([{ status: 200, body: completion(TEXT) }]);
    const p = new OpenAiCompatibleProvider({ baseURL: 'https://opencode.example.test/v1/', model: 'llama-3.3-70b', apiKey: 'sk-test-not-real', fetch: m.fetch });
    const r = await p.complete(req());
    const c = m.calls[0] as Captured;
    expect(c.url).toBe('https://opencode.example.test/v1/chat/completions');
    expect(c.headers.get('authorization')).toBe('Bearer sk-test-not-real');
    expect(c.body.model).toBe('llama-3.3-70b');
    expect(c.body.max_tokens).toBe(1024);
    for (const k of ['temperature', 'top_p', 'tools', 'tool_choice']) expect(c.body, k).not.toHaveProperty(k);
    const rf = c.body.response_format as { type: string; json_schema: { name: string; strict: boolean; schema: Record<string, unknown> } };
    expect(rf.type).toBe('json_schema');
    expect(rf.json_schema.strict).toBe(true);
    expect(rf.json_schema.name).toBe('liquidityos_decision');
    const props = rf.json_schema.schema.properties as Record<string, Record<string, unknown>>;
    expect(props.action).toMatchObject({ type: 'string', enum: ['HOLD', 'EXECUTE'] });
    expect((props.anomalyFlags?.items as Record<string, unknown>).type).toBe('string');
    expect(c.body.messages).toEqual([
      { role: 'system', content: req().system },
      { role: 'user', content: '{"v":1}' },
    ]);

    expect(r.parsed).toEqual(wireDecision());
    expect(r.stopReason).toBe('stop');
    expect(r.usage).toEqual({ inputTokens: 1500, outputTokens: 180, cacheReadTokens: 1000, cacheWriteTokens: 0 });
    expect(r.priced).toBe(false); // unknown model, no override → cost 0
    expect(r.costUsd).toBe(0);
  });

  it('falls back to json_object (schema in the system prompt) when json_schema is rejected, and remembers it', async () => {
    const fenced = '```json\n' + TEXT + '\n```';
    const m = mockFetch([
      { status: 400, body: { error: { message: "response_format type 'json_schema' is not supported by this model" } } },
      { status: 200, body: completion(fenced) },
      { status: 200, body: completion(TEXT) },
    ]);
    const p = new OpenAiCompatibleProvider({ baseURL: 'http://localhost:11434/v1', model: 'qwen3:8b', fetch: m.fetch });
    const r = await p.complete(req());
    expect(m.calls).toHaveLength(2);
    expect((m.calls[0]?.body.response_format as { type: string }).type).toBe('json_schema');
    expect(m.calls[1]?.body.response_format).toEqual({ type: 'json_object' });
    const sys = (m.calls[1]?.body.messages as Array<{ content: string }>)[0]?.content ?? '';
    expect(sys).toContain('JSON Schema');
    expect(sys).toContain('"citedFigures"');
    expect(m.calls[0]?.headers.has('authorization')).toBe(false); // no key for local Ollama
    expect(r.parsed).toEqual(wireDecision()); // code fences tolerated
    expect(r.attempts).toBe(2);
    expect(p.usesJsonSchema).toBe(false);

    await p.complete(req());
    expect(m.calls).toHaveLength(3);
    expect(m.calls[2]?.body.response_format).toEqual({ type: 'json_object' });
  });

  it('switches to max_completion_tokens when the server demands it', async () => {
    const m = mockFetch([
      { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } } },
      { status: 200, body: completion(TEXT) },
    ]);
    const p = new OpenAiCompatibleProvider({ baseURL: 'https://api.example.test/v1', model: 'gpt-x', fetch: m.fetch });
    await p.complete(req());
    expect(m.calls[1]?.body.max_completion_tokens).toBe(1024);
    expect(m.calls[1]?.body).not.toHaveProperty('max_tokens');
    expect((m.calls[1]?.body.response_format as { type: string }).type).toBe('json_schema');
  });

  it('prices known models behind vendor prefixes, or via an explicit override', async () => {
    const m1 = mockFetch([{ status: 200, body: completion(TEXT, { model: 'anthropic/claude-haiku-5-5' }) }]);
    const r1 = await new OpenAiCompatibleProvider({ baseURL: 'https://openrouter.example.test/api/v1', model: 'anthropic/claude-haiku-5-5', fetch: m1.fetch }).complete(req());
    // 1500×0.10 + 1000×0.01 + 180×0.50 = 250 → $0.00025
    expect(r1.priced).toBe(true);
    expect(r1.costUsd).toBeCloseTo(0.00025, 10);

    const m2 = mockFetch([{ status: 200, body: completion(TEXT) }]);
    const r2 = await new OpenAiCompatibleProvider({
      baseURL: 'https://groq.example.test/openai/v1',
      model: 'llama-3.3-70b',
      fetch: m2.fetch,
      priceOverride: { inputPerMTok: 0.59, outputPerMTok: 0.79 },
    }).complete(req());
    // 1500×0.59 + 1000×0.59 (cache read defaults to input) + 180×0.79 = 1617.2 → $0.0016172
    expect(r2.priced).toBe(true);
    expect(r2.costUsd).toBeCloseTo(0.0016172, 10);
  });

  it('retries once on 5xx and never on 429', async () => {
    const m = mockFetch([{ status: 503, body: 'upstream unavailable' }, { status: 200, body: completion(TEXT) }]);
    const r = await new OpenAiCompatibleProvider({ baseURL: 'https://x.example.test/v1', model: 'm', fetch: m.fetch }).complete(req());
    expect(m.calls).toHaveLength(2);
    expect(r.attempts).toBe(2);

    const m429 = mockFetch([{ status: 429, body: { error: { message: 'rate limited' } } }, { status: 200, body: completion(TEXT) }]);
    const err = (await new OpenAiCompatibleProvider({ baseURL: 'https://x.example.test/v1', model: 'm', fetch: m429.fetch })
      .complete(req())
      .catch((e: unknown) => e)) as LlmProviderError;
    expect(err).toBeInstanceOf(LlmProviderError);
    expect(err.status).toBe(429);
    expect(m429.calls).toHaveLength(1);
  });

  it('reports timeouts (retried once) as possibly billed', async () => {
    const m = mockFetch(['hang']);
    const err = (await new OpenAiCompatibleProvider({ baseURL: 'https://x.example.test/v1', model: 'm', fetch: m.fetch })
      .complete(req({ timeoutMs: 30 }))
      .catch((e: unknown) => e)) as LlmProviderError;
    expect(err.kind).toBe('timeout');
    expect(err.mayHaveBilled).toBe(true);
    expect(m.calls).toHaveLength(2);
  });

  it('flags refusals and truncation', async () => {
    const m = mockFetch([{ status: 200, body: completion('', { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot help with that.' } }] }) }]);
    const r = await new OpenAiCompatibleProvider({ baseURL: 'https://x.example.test/v1', model: 'm', fetch: m.fetch }).complete(req());
    expect(r.refusal).toBe(true);
    expect(r.stopReason).toBe('refusal');
    expect(r.parsed).toBeNull();

    const t = mockFetch([{ status: 200, body: completion('{"action":"HO', { choices: [{ finish_reason: 'length', message: { content: '{"action":"HO' } }] }) }]);
    const r2 = await new OpenAiCompatibleProvider({ baseURL: 'https://x.example.test/v1', model: 'm', fetch: t.fetch }).complete(req());
    expect(r2.stopReason).toBe('length');
    expect(r2.parsed).toBeNull();
  });

  it('ensureSchemaTypes adds types to enum-only nodes without touching the rest', () => {
    const out = ensureSchemaTypes({ type: 'object', properties: { a: { enum: ['X', 'Y'] }, b: { type: 'array', items: { enum: [1, 2] } } } }) as Record<string, unknown>;
    expect(out).toEqual({ type: 'object', properties: { a: { enum: ['X', 'Y'], type: 'string' }, b: { type: 'array', items: { enum: [1, 2], type: 'integer' } } } });
  });

  it('requires a base URL and a model', () => {
    expect(() => new OpenAiCompatibleProvider({ baseURL: '', model: 'm' })).toThrow(LlmProviderError);
    expect(() => new OpenAiCompatibleProvider({ baseURL: 'http://x', model: '' })).toThrow(LlmProviderError);
  });
});
