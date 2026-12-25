import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { parseModelResponse } from '../src/prompt.js';
import {
  buildProviderTargets,
  probeModelsAndRank,
  resetRouterState,
} from '../src/providers.js';

function jsonCompletion(improved: string, grammar = 'needs_fix', naturalness = 'okay'): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              grammar,
              naturalness,
              needs_change: true,
              improved,
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

test('parseModelResponse handles compact JSON keys (g, n, c, t) and legacy keys with <think> blocks', () => {
  const compactRaw =
    '<think>Quick check</think>\n{"g":"m","n":"o","c":1,"t":"Hey, are you free tonight?"}';
  const compact = parseModelResponse(compactRaw, 'hey u free tonight?');
  assert.equal(compact.grammar, 'minor');
  assert.equal(compact.grammar_fa, 'اصلاح جزئی');
  assert.equal(compact.naturalness, 'okay');
  assert.equal(compact.naturalness_fa, 'قابل قبول');
  assert.equal(compact.needs_change, true);
  assert.equal(compact.improved, 'Hey, are you free tonight?');

  const legacyRaw =
    '```json\n{"grammar":"perfect","naturalness":"natural","needs_change":false,"improved":"Sounds good!"}\n```';
  const legacy = parseModelResponse(legacyRaw, 'Sounds good!');
  assert.equal(legacy.grammar, 'perfect');
  assert.equal(legacy.naturalness, 'natural');
  assert.equal(legacy.needs_change, false);
  assert.equal(legacy.improved, 'Sounds good!');
});

test('GET /api/health reports provider count without leaking keys', async () => {
  resetRouterState();
  const app = createApp({
    env: {
      APP_TOKENS: 'secret-123',
      GROQ_API_KEYS: 'gsk_1,gsk_2',
      GROQ_MODELS: 'qwen/qwen3.8-27b',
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
  resetRouterState();
  const calls: string[] = [];

  const mockFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);

    if (url.includes('api.groq.com')) {
      return new Response('rate limit exceeded', { status: 429 });
    }
    if (url.includes('openrouter.ai')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'not valid json at all' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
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
      DISABLE_AUTO_PROBE: 'true',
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
  assert.equal(body.improved, 'Hey bro, are we still on for the meeting tomorrow?');
});

test('probeModelsAndRank ranks models by Speed + Power using 1 key and demotes dead models', async () => {
  resetRouterState();
  const keysUsedInProbe = new Set<string>();

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
    keysUsedInProbe.add(auth);
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string };

    if (body.model === 'model-dead') {
      return new Response('Not Found', { status: 404 });
    }
    if (body.model === 'model-slow') {
      await new Promise((r) => setTimeout(r, 220));
      return jsonCompletion('I went home.');
    }
    // model-fast-strong replies fast
    await new Promise((r) => setTimeout(r, 20));
    return jsonCompletion('I went home.');
  }) as typeof fetch;

  const env = {
    PROVIDER_ORDER: 'custom',
    CUSTOM_PROVIDERS_JSON: JSON.stringify([
      {
        name: 'dead',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: ['nvapi-key-1111', 'nvapi-key-2222'],
        model: 'model-dead',
        qualityWeight: 95,
      },
      {
        name: 'slow',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: ['nvapi-key-1111', 'nvapi-key-2222'],
        model: 'model-slow',
        qualityWeight: 85,
      },
      {
        name: 'fast-strong',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: ['nvapi-key-1111', 'nvapi-key-2222'],
        model: 'model-fast-strong',
        qualityWeight: 92,
      },
    ]),
  };

  const report = await probeModelsAndRank(env, mockFetch);
  // Only ONE single key should have been used to probe all models!
  assert.equal(keysUsedInProbe.size, 1);
  assert.equal(report.rankedModels[0].model, 'model-fast-strong');
  assert.equal(report.rankedModels[0].healthy, true);
  assert.equal(report.rankedModels[2].model, 'model-dead');
  assert.equal(report.rankedModels[2].healthy, false);
});

test('When all models fail on key #1, key #1 is demoted to the back of the queue and key #2 serves the request', async () => {
  resetRouterState();
  const env = {
    APP_TOKENS: 'secret-123',
    PROVIDER_ORDER: 'custom',
    DISABLE_AUTO_PROBE: 'true',
    CUSTOM_PROVIDERS_JSON: JSON.stringify([
      {
        name: 'm1',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: ['nvapi-badkey-1111', 'nvapi-goodkey-2222'],
        model: 'fast-m1',
        qualityWeight: 90,
      },
      {
        name: 'm2',
        baseUrl: 'https://api.example.com/v1',
        apiKeys: ['nvapi-badkey-1111', 'nvapi-goodkey-2222'],
        model: 'fast-m2',
        qualityWeight: 85,
      },
    ]),
  };

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
    if (auth.includes('nvapi-badkey-1111')) {
      return new Response('Rate limited', { status: 429 });
    }
    return jsonCompletion('I went to school yesterday.');
  }) as typeof fetch;

  const app = createApp({ env, fetchImpl: mockFetch });
  const res = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'secret-123' },
    body: JSON.stringify({ text: 'i goes to school yesterday' }),
  });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.improved, 'I went to school yesterday.');

  // Verify good key is now at the front of the queue (if bad key was tried first, it was demoted!)
  const targets = buildProviderTargets(env);
  const firstGoodOrDemoted = targets[0].apiKey;
  assert.equal(firstGoodOrDemoted, 'nvapi-goodkey-2222');
});

test('Hedged racing outraces a hanging primary model via fast backup model', async () => {
  resetRouterState();

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
    if (body.model === 'model-hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return jsonCompletion('I went to school yesterday.');
  }) as typeof fetch;

  const app = createApp({
    env: {
      APP_TOKENS: 'secret-123',
      PROVIDER_ORDER: 'custom',
      HEDGE_DELAY_MS: '120',
      PROVIDER_TIMEOUT_MS: '2000',
      TOTAL_TIMEOUT_MS: '3000',
      DISABLE_AUTO_PROBE: 'true',
      DISABLE_RUNTIME_CACHE: 'true',
      CUSTOM_PROVIDERS_JSON: JSON.stringify([
        {
          name: 'hang',
          baseUrl: 'https://api.example.com/v1',
          apiKeys: ['nvapi-k1-1111'],
          model: 'model-hang',
          qualityWeight: 95,
        },
        {
          name: 'fast',
          baseUrl: 'https://api.example.com/v1',
          apiKeys: ['nvapi-k1-1111'],
          model: 'model-fast',
          qualityWeight: 90,
        },
      ]),
    },
    fetchImpl: mockFetch,
  });

  const started = Date.now();
  const res = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'secret-123' },
    body: JSON.stringify({ text: 'i goes to school yesterday' }),
  });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 200);
  assert.equal(elapsed < 1000, true, `Expected hedged race to finish fast, took ${elapsed}ms`);
});

test('Guardrail rejects chatbot responses and dropped @mentions/URLs', () => {
  assert.throws(
    () =>
      parseModelResponse(
        '{"g":"m","n":"o","c":1,"t":"Sure! Here is the improved message: Hello!"}',
        'helo',
      ),
    /chatbot/i,
  );
  assert.throws(
    () =>
      parseModelResponse(
        '{"g":"m","n":"o","c":1,"t":"Check this link soon!"}',
        'check https://example.com soon',
      ),
    /URL/i,
  );
  assert.throws(
    () =>
      parseModelResponse(
        '{"g":"m","n":"o","c":1,"t":"Hey please send the file"}',
        'hey @themido please sends the file',
      ),
    /@mention/i,
  );
});

test('POST /api/check forwards tone and chat/reply context and HEAD /api/health returns 204', async () => {
  resetRouterState();
  let capturedSystem = '';
  let capturedUser = '';

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body || '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    capturedSystem = body.messages?.[0]?.content || '';
    capturedUser = body.messages?.[1]?.content || '';
    return jsonCompletion('I am starving; shall we grab dinner soon?', 'minor', 'natural');
  }) as typeof fetch;

  const app = createApp({
    env: {
      APP_TOKENS: 'secret-123',
      GROQ_API_KEYS: 'gsk_test_1',
      GROQ_MODELS: 'qwen/qwen3.8-27b',
      DISABLE_AUTO_PROBE: 'true',
      DISABLE_RUNTIME_CACHE: 'true',
    },
    fetchImpl: mockFetch,
  });

  const headRes = await app.request('/api/health', { method: 'HEAD' });
  assert.equal(headRes.status, 204);

  const res = await app.request('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Token': 'secret-123' },
    body: JSON.stringify({
      text: 'i am very hungry can we eat soon',
      tone: 'formal',
      context: {
        recentMessages: ['Are you done with the meeting?'],
        replyTo: 'Want to order food?',
      },
    }),
  });

  assert.equal(res.status, 200);
  assert.equal(capturedSystem.includes('professional English'), true);
  assert.equal(capturedUser.includes('Want to order food?'), true);
  assert.equal(capturedUser.includes('Are you done with the meeting?'), true);
  assert.equal(res.headers.get('x-fixurenglish-tone'), 'formal');
});

test('Retired (404) models are auto-quarantined and excluded from subsequent probes/health', async () => {
  resetRouterState();
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
    if (body.model === 'retired-model-404') {
      return new Response('Model not found', { status: 404 });
    }
    return jsonCompletion('I am starving and going to eat.');
  }) as typeof fetch;

  const env = {
    APP_TOKENS: 'secret-123',
    GROQ_API_KEYS: 'gsk_test_1',
    GROQ_MODELS: 'retired-model-404,qwen/qwen3.8-27b',
    DISABLE_RUNTIME_CACHE: 'true',
  };

  const report = await probeModelsAndRank(env, mockFetch);
  assert.deepEqual(report.retiredModels, ['retired-model-404']);
  assert.equal(report.rankedModels[0].model, 'qwen/qwen3.8-27b');
  assert.equal(report.rankedModels[1].retired, true);
});
