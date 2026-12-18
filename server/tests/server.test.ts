import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { parseModelResponse } from '../src/prompt.js';

test('parseModelResponse handles fenced JSON and maps Persian labels', () => {
  const raw = '```json\n{"grammar":"minor","naturalness":"okay","needs_change":true,"improved":"Hey, are you free tonight?"}\n```';
  const result = parseModelResponse(raw, 'hey u free tonight?');
  assert.equal(result.grammar, 'minor');
  assert.equal(result.grammar_fa, 'اصلاح جزئی');
  assert.equal(result.naturalness, 'okay');
  assert.equal(result.naturalness_fa, 'قابل قبول');
  assert.equal(result.needs_change, true);
  assert.equal(result.improved, 'Hey, are you free tonight?');
});

test('GET /api/health reports provider count without leaking keys', async () => {
  const app = createApp({
    env: {
      APP_TOKENS: 'secret-123',
      GROQ_API_KEYS: 'gsk_1,gsk_2',
      GEMINI_API_KEYS: 'gem_1',
    },
  });

  const res = await app.request('/api/health');
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.providersConfigured, 3);
  assert.equal(JSON.stringify(body).includes('gsk_1'), false);
});

test('POST /api/check rejects missing or invalid token', async () => {
  const app = createApp({
    env: { APP_TOKENS: 'secret-123', MOCK_MODE: 'true' },
  });

  const res1 = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hello world' }),
  });
  assert.equal(res1.status, 401);

  const res2 = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'wrong' },
    body: JSON.stringify({ text: 'hello world' }),
  });
  assert.equal(res2.status, 401);
});

test('POST /api/check rejects Persian-only text to save API quota', async () => {
  const app = createApp({
    env: { APP_TOKENS: 'secret-123', MOCK_MODE: 'true' },
  });

  const res = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'secret-123' },
    body: JSON.stringify({ text: 'سلام چطوری؟' }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, 'no_english_text');
});

test('POST /api/check automatically fails over across providers until one succeeds', async () => {
  const calls: string[] = [];

  const mockFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);

    // 1st provider (Groq) -> rate limited 429
    if (url.includes('api.groq.com')) {
      return new Response('rate limit exceeded', { status: 429 });
    }
    // 2nd provider (OpenRouter) -> invalid JSON body
    if (url.includes('openrouter.ai')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'not valid json at all' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    // 3rd provider (Gemini) -> valid response
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      grammar: 'needs_fix',
                      naturalness: 'unnatural',
                      needs_change: true,
                      improved: 'Hey bro, are we still on for the meeting tomorrow?',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  const app = createApp({
    env: {
      APP_TOKENS: 'secret-123',
      PROVIDER_ORDER: 'groq,openrouter,gemini',
      GROQ_API_KEYS: 'gsk_test',
      OPENROUTER_API_KEYS: 'or_test',
      GEMINI_API_KEYS: 'gem_test',
    },
    fetchImpl: mockFetch,
  });

  const res = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'secret-123' },
    body: JSON.stringify({ text: 'hey bro do we still having meeting tmrw?' }),
  });

  assert.equal(res.status, 200);
  assert.equal(calls.length, 3);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.grammar, 'needs_fix');
  assert.equal(body.grammar_fa, 'نیاز به اصلاح');
  assert.equal(body.naturalness, 'unnatural');
  assert.equal(body.naturalness_fa, 'غیرطبیعی');
  assert.equal(body.needs_change, true);
  assert.equal(body.improved, 'Hey bro, are we still on for the meeting tomorrow?');
});

test('CUSTOM_PROVIDERS_JSON expands and randomly distributes multiple apiKeys', async () => {
  const { buildProviderTargets } = await import('../src/providers.js');
  const env = {
    CUSTOM_PROVIDERS_JSON: JSON.stringify([
      {
        name: 'nvidia-ultra',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        apiKeys: ['key-A', 'key-B'],
        model: 'nvidia/nemotron-3-ultra-550b-a55b',
      },
    ]),
  };

  const firstKeysSeen = new Set<string>();
  for (let i = 0; i < 30; i += 1) {
    const targets = buildProviderTargets(env);
    assert.equal(targets.length, 2);
    firstKeysSeen.add(targets[0].apiKey);
  }
  assert.equal(firstKeysSeen.has('key-A'), true);
  assert.equal(firstKeysSeen.has('key-B'), true);
});
