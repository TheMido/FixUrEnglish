import { CheckResult, parseModelResponse, SYSTEM_PROMPT } from './prompt.js';

export type ProviderKind = 'gemini' | 'openai-compatible';

export interface ProviderTarget {
  id: string;
  provider: string;
  kind: ProviderKind;
  apiKey: string;
  model: string;
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
  useJsonFormat?: boolean;
  extraBody?: Record<string, unknown>;
}

export interface EnvConfig {
  [key: string]: string | undefined;
}

function splitCsv(val?: string): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function shuffleItems<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function buildProviderTargets(env: EnvConfig): ProviderTarget[] {
  const order = splitCsv(env.PROVIDER_ORDER);
  const effectiveOrder =
    order.length > 0
      ? order.map((x) => x.toLowerCase())
      : ['groq', 'gemini', 'openrouter', 'openai', 'deepseek', 'custom'];

  const buckets: Record<string, ProviderTarget[]> = {
    groq: shuffleItems(splitCsv(env.GROQ_API_KEYS || env.GROQ_API_KEY)).map((apiKey, idx) => ({
      id: `groq#${idx + 1}`,
      provider: 'groq',
      kind: 'openai-compatible',
      apiKey,
      model: env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile',
      baseUrl: 'https://api.groq.com/openai/v1',
    })),
    gemini: shuffleItems(splitCsv(env.GEMINI_API_KEYS || env.GEMINI_API_KEY)).map((apiKey, idx) => ({
      id: `gemini#${idx + 1}`,
      provider: 'gemini',
      kind: 'gemini',
      apiKey,
      model: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    })),
    openrouter: shuffleItems(splitCsv(env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY)).map(
      (apiKey, idx) => ({
        id: `openrouter#${idx + 1}`,
        provider: 'openrouter',
        kind: 'openai-compatible',
        apiKey,
        model: env.OPENROUTER_MODEL?.trim() || 'google/gemini-2.0-flash-001',
        baseUrl: 'https://openrouter.ai/api/v1',
        extraHeaders: {
          'HTTP-Referer': env.APP_REFERER?.trim() || 'https://telegram-eng-fix.local',
          'X-Title': 'TelegramEngFix',
        },
      }),
    ),
    openai: shuffleItems(splitCsv(env.OPENAI_API_KEYS || env.OPENAI_API_KEY)).map((apiKey, idx) => ({
      id: `openai#${idx + 1}`,
      provider: 'openai',
      kind: 'openai-compatible',
      apiKey,
      model: env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
      baseUrl: env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1',
    })),
    deepseek: shuffleItems(splitCsv(env.DEEPSEEK_API_KEYS || env.DEEPSEEK_API_KEY)).map(
      (apiKey, idx) => ({
        id: `deepseek#${idx + 1}`,
        provider: 'deepseek',
        kind: 'openai-compatible',
        apiKey,
        model: env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com/v1',
      }),
    ),
    custom: [],
  };

  if (env.CUSTOM_PROVIDERS_JSON) {
    try {
      const parsed = JSON.parse(env.CUSTOM_PROVIDERS_JSON) as Array<{
        name?: string;
        baseUrl: string;
        apiKey?: string;
        apiKeys?: string[];
        model: string;
        useJsonFormat?: boolean;
        extraBody?: Record<string, unknown>;
      }>;
      if (Array.isArray(parsed)) {
        const customTargets: ProviderTarget[] = [];
        for (const item of parsed) {
          if (!item || !item.baseUrl || !item.model) continue;
          const keys = [
            ...(Array.isArray(item.apiKeys) ? item.apiKeys.map((k) => String(k).trim()).filter(Boolean) : []),
            ...splitCsv(item.apiKey),
          ];
          const randomizedKeys = shuffleItems(keys);
          randomizedKeys.forEach((apiKey, idx) => {
            customTargets.push({
              id: `${item.name || 'custom'}#${idx + 1}`,
              provider: item.name || 'custom',
              kind: 'openai-compatible',
              apiKey,
              model: item.model,
              baseUrl: item.baseUrl.replace(/\/+$/, ''),
              useJsonFormat: item.useJsonFormat,
              extraBody: item.extraBody,
            });
          });
        }
        buckets.custom = customTargets;
      }
    } catch {
      // Ignore malformed CUSTOM_PROVIDERS_JSON rather than crashing other providers
    }
  }

  const targets: ProviderTarget[] = [];
  const seen = new Set<string>();
  for (const name of effectiveOrder) {
    if (buckets[name]) {
      targets.push(...buckets[name]);
      seen.add(name);
    }
  }
  for (const [name, list] of Object.entries(buckets)) {
    if (!seen.has(name)) {
      targets.push(...list);
    }
  }
  return env.SHUFFLE_PROVIDERS === 'true' ? shuffleItems(targets) : targets;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(
  target: ProviderTarget,
  text: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    target.model,
  )}:generateContent?key=${encodeURIComponent(target.apiKey)}`;

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
    },
    timeoutMs,
    fetchImpl,
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const output = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!output) {
    throw new Error('Empty Gemini response');
  }
  return output;
}

async function callOpenAICompatible(
  target: ProviderTarget,
  text: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  const baseUrl = (target.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = `${baseUrl}/chat/completions`;

  const doRequest = async (includeResponseFormat: boolean): Promise<Response> => {
    const payload: Record<string, unknown> = {
      model: target.model,
      temperature: 0.2,
      max_tokens: 2048,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      ...(target.extraBody || {}),
    };
    if (includeResponseFormat) {
      payload.response_format = { type: 'json_object' };
    }
    return fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.apiKey}`,
          ...(target.extraHeaders || {}),
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
      fetchImpl,
    );
  };

  const wantJsonFormat = target.useJsonFormat !== false;
  let res = await doRequest(wantJsonFormat);

  // Some OpenAI-compatible providers (e.g. NVIDIA NIM) reject response_format with 400/422
  if (!res.ok && wantJsonFormat && (res.status === 400 || res.status === 422)) {
    res = await doRequest(false);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const output = data.choices?.[0]?.message?.content;
  if (!output) {
    throw new Error('Empty chat completion response');
  }
  return output;
}

export interface FailoverCheckResponse {
  result: CheckResult;
  providerUsed: string;
}

export async function checkTextWithFailover(
  text: string,
  env: EnvConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<FailoverCheckResponse> {
  if (env.MOCK_MODE === 'true') {
    const clean = text.trim();
    const looksBroken = /\b(having|tmrw|u|dont|is you|are you go)\b/i.test(clean);
    const mockRaw = JSON.stringify(
      looksBroken
        ? {
            grammar: 'needs_fix',
            naturalness: 'unnatural',
            needs_change: true,
            improved: clean
              .replace(/\btmrw\b/gi, 'tomorrow')
              .replace(/\bdo we still having\b/gi, 'are we still on for')
              .replace(/\bu\b/g, 'you'),
          }
        : {
            grammar: 'perfect',
            naturalness: 'natural',
            needs_change: false,
            improved: clean,
          },
    );
    return {
      result: parseModelResponse(mockRaw, clean),
      providerUsed: 'mock',
    };
  }

  const targets = buildProviderTargets(env);
  if (targets.length === 0) {
    throw new Error('NO_PROVIDERS_CONFIGURED');
  }

  const timeoutMs = Number(env.PROVIDER_TIMEOUT_MS) > 0 ? Number(env.PROVIDER_TIMEOUT_MS) : 20000;
  const errors: string[] = [];

  for (const target of targets) {
    try {
      const raw =
        target.kind === 'gemini'
          ? await callGemini(target, text, timeoutMs, fetchImpl)
          : await callOpenAICompatible(target, text, timeoutMs, fetchImpl);

      const parsed = parseModelResponse(raw, text);
      return {
        result: parsed,
        providerUsed: target.id,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${target.id}: ${message}`);
    }
  }

  throw new Error(`ALL_PROVIDERS_FAILED (${errors.join(' | ')})`);
}
