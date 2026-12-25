import { createHash } from 'node:crypto';
import { getCache } from '@vercel/functions';
import {
  buildSystemPrompt,
  buildUserPayload,
  ChatContext,
  CheckResult,
  parseModelResponse,
  ToneMode,
} from './prompt.js';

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
  qualityWeight?: number;
}

export interface ModelSpec {
  id: string;
  provider: string;
  kind: ProviderKind;
  model: string;
  baseUrl: string;
  extraHeaders?: Record<string, string>;
  useJsonFormat?: boolean;
  extraBody?: Record<string, unknown>;
  qualityWeight: number;
  poolKey: string;
}

export interface CheckOptions {
  tone?: ToneMode;
  context?: ChatContext;
}

export interface EnvConfig {
  [key: string]: string | undefined;
}

class UpstreamError extends Error {
  status?: number;
  isTimeout: boolean;
  isInvalidOutput: boolean;

  constructor(
    message: string,
    opts?: { status?: number; isTimeout?: boolean; isInvalidOutput?: boolean },
  ) {
    super(message);
    this.name = 'UpstreamError';
    this.status = opts?.status;
    this.isTimeout = Boolean(opts?.isTimeout);
    this.isInvalidOutput = Boolean(opts?.isInvalidOutput);
  }
}

interface ModelRuntimeStats {
  ewmaLatencyMs: number;
  qualityWeight: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  retired?: boolean;
  lastError?: string;
  lastCheckedAt: number;
  successCount: number;
}

interface KeyRuntimeState {
  cooldownUntil: number;
  failures: number;
  lastError?: string;
}

interface PersistedRouterState {
  updatedAt: number;
  lastGlobalProbeAt: number;
  models: Record<string, ModelRuntimeStats>;
  keyOrderHashes: Record<string, string[]>;
}

const ROUTER_STATE_CACHE_KEY = 'router:state:v3';
const PROBE_LOCK_CACHE_KEY = 'router:probe:lock:v3';
const ROUTER_STATE_TTL_SEC = 600;
const RESULT_CACHE_TTL_SEC = 3600;

const modelStats = new Map<string, ModelRuntimeStats>();
const keyQueues = new Map<string, string[]>();
const keyStates = new Map<string, KeyRuntimeState>();
const poolCursors = new Map<string, number>();
let lastGlobalProbeAt = 0;
let lastStateHydratedAt = 0;
let activeProbePromise: Promise<ProbeReport> | null = null;

function hashSecret(val: string): string {
  return createHash('sha256').update(val).digest('hex').slice(0, 16);
}

function getRuntimeCacheSafe() {
  try {
    return getCache({ namespace: 'fixurenglish' });
  } catch {
    return null;
  }
}

export function resetRouterState(): void {
  modelStats.clear();
  keyQueues.clear();
  keyStates.clear();
  poolCursors.clear();
  lastGlobalProbeAt = 0;
  lastStateHydratedAt = 0;
  activeProbePromise = null;
}

export function maskApiKey(key: string): string {
  const clean = key.trim();
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

function modelKey(spec: { baseUrl?: string; kind: ProviderKind; model: string }): string {
  return `${spec.baseUrl || spec.kind}::${spec.model}`;
}

function keyId(poolKey: string, apiKey: string): string {
  return `${poolKey}::${apiKey}`;
}

function splitCsv(val?: string): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function hydrateSharedState(env: EnvConfig): Promise<void> {
  if (env.DISABLE_RUNTIME_CACHE === 'true') return;
  const now = Date.now();
  if (now - lastStateHydratedAt < 20_000) return;
  lastStateHydratedAt = now;

  const cache = getRuntimeCacheSafe();
  if (!cache) return;

  try {
    const persisted = (await cache.get(ROUTER_STATE_CACHE_KEY)) as PersistedRouterState | null;
    if (!persisted || typeof persisted !== 'object') return;

    if (typeof persisted.lastGlobalProbeAt === 'number' && persisted.lastGlobalProbeAt > lastGlobalProbeAt) {
      lastGlobalProbeAt = persisted.lastGlobalProbeAt;
    }

    if (persisted.models && typeof persisted.models === 'object') {
      for (const [mk, remote] of Object.entries(persisted.models)) {
        const local = modelStats.get(mk);
        if (!local || remote.lastCheckedAt > local.lastCheckedAt) {
          modelStats.set(mk, { ...remote });
        }
      }
    }

    if (persisted.keyOrderHashes && typeof persisted.keyOrderHashes === 'object') {
      for (const [poolKey, hashOrder] of Object.entries(persisted.keyOrderHashes)) {
        const localQueue = keyQueues.get(poolKey);
        if (!localQueue || localQueue.length === 0) continue;
        const byHash = new Map(localQueue.map((k) => [hashSecret(k), k]));
        const reordered: string[] = [];
        for (const h of hashOrder) {
          const found = byHash.get(h);
          if (found) {
            reordered.push(found);
            byHash.delete(h);
          }
        }
        for (const leftover of byHash.values()) {
          reordered.push(leftover);
        }
        if (reordered.length > 0) {
          keyQueues.set(poolKey, reordered);
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

async function persistSharedState(env: EnvConfig): Promise<void> {
  if (env.DISABLE_RUNTIME_CACHE === 'true') return;
  const cache = getRuntimeCacheSafe();
  if (!cache) return;

  try {
    const modelsObj: Record<string, ModelRuntimeStats> = {};
    for (const [mk, st] of modelStats.entries()) {
      modelsObj[mk] = { ...st };
    }
    const keyOrderHashes: Record<string, string[]> = {};
    for (const [poolKey, queue] of keyQueues.entries()) {
      keyOrderHashes[poolKey] = queue.map((k) => hashSecret(k));
    }
    const payload: PersistedRouterState = {
      updatedAt: Date.now(),
      lastGlobalProbeAt,
      models: modelsObj,
      keyOrderHashes,
    };
    await cache.set(ROUTER_STATE_CACHE_KEY, payload, {
      ttl: ROUTER_STATE_TTL_SEC,
      tags: ['router-state'],
      name: 'fixurenglish-router-state',
    });
  } catch {
    // Non-fatal
  }
}

function buildResultCacheKey(text: string, options: CheckOptions): string {
  const tone = options.tone || 'natural';
  const ctxStr = options.context ? JSON.stringify(options.context) : '';
  return `result:v4:${tone}:${hashSecret(`${text.trim()}|${ctxStr}`)}`;
}

async function getCachedCheckResult(
  text: string,
  options: CheckOptions,
  env: EnvConfig,
): Promise<CheckResult | null> {
  if (env.DISABLE_RUNTIME_CACHE === 'true' || env.MOCK_MODE === 'true') return null;
  const cache = getRuntimeCacheSafe();
  if (!cache) return null;
  try {
    const cached = (await cache.get(buildResultCacheKey(text, options))) as CheckResult | null;
    if (cached && typeof cached.improved === 'string' && cached.improved.length > 0) {
      return cached;
    }
  } catch {
    // Ignore
  }
  return null;
}

async function setCachedCheckResult(
  text: string,
  options: CheckOptions,
  result: CheckResult,
  env: EnvConfig,
): Promise<void> {
  if (env.DISABLE_RUNTIME_CACHE === 'true' || env.MOCK_MODE === 'true') return;
  const cache = getRuntimeCacheSafe();
  if (!cache) return;
  try {
    await cache.set(buildResultCacheKey(text, options), result, {
      ttl: RESULT_CACHE_TTL_SEC,
      tags: ['check-results'],
      name: 'fixurenglish-check-result',
    });
  } catch {
    // Ignore
  }
}

function syncKeyQueue(poolKey: string, configuredKeys: string[]): string[] {
  const unique = Array.from(new Set(configuredKeys.map((k) => k.trim()).filter(Boolean)));
  const existing = keyQueues.get(poolKey);
  if (!existing) {
    const initial = [...unique];
    keyQueues.set(poolKey, initial);
    return initial;
  }
  const validSet = new Set(unique);
  const kept = existing.filter((k) => validSet.has(k));
  const keptSet = new Set(kept);
  const added = unique.filter((k) => !keptSet.has(k));
  const merged = [...kept, ...added];
  keyQueues.set(poolKey, merged);
  return merged;
}

export function demoteKeyToBack(
  poolKey: string,
  apiKey: string,
  cooldownMs: number,
  reason: string,
): void {
  const queue = keyQueues.get(poolKey);
  if (queue && queue.length > 1) {
    const idx = queue.indexOf(apiKey);
    if (idx !== -1) {
      queue.splice(idx, 1);
      queue.push(apiKey);
    }
  }
  const kid = keyId(poolKey, apiKey);
  const prev = keyStates.get(kid);
  keyStates.set(kid, {
    cooldownUntil: Date.now() + cooldownMs,
    failures: (prev?.failures ?? 0) + 1,
    lastError: reason,
  });
}

function markKeyHealthy(poolKey: string, apiKey: string): void {
  const kid = keyId(poolKey, apiKey);
  keyStates.set(kid, {
    cooldownUntil: 0,
    failures: 0,
  });
}

function getOrInitModelStats(spec: ModelSpec): ModelRuntimeStats {
  const mk = modelKey(spec);
  let st = modelStats.get(mk);
  if (!st) {
    st = {
      ewmaLatencyMs: 1200,
      qualityWeight: spec.qualityWeight,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      retired: false,
      lastCheckedAt: 0,
      successCount: 0,
    };
    modelStats.set(mk, st);
  } else {
    st.qualityWeight = spec.qualityWeight;
  }
  return st;
}

function recordModelSuccess(spec: ModelSpec, latencyMs: number): void {
  const st = getOrInitModelStats(spec);
  const alpha = st.successCount === 0 ? 0.85 : 0.35;
  st.ewmaLatencyMs = Math.round(st.ewmaLatencyMs * (1 - alpha) + latencyMs * alpha);
  st.consecutiveFailures = 0;
  st.cooldownUntil = 0;
  st.retired = false;
  st.lastError = undefined;
  st.lastCheckedAt = Date.now();
  st.successCount += 1;
}

function recordModelFailure(spec: ModelSpec, err: UpstreamError): void {
  const st = getOrInitModelStats(spec);
  const now = Date.now();
  st.consecutiveFailures += 1;
  st.lastError = err.message;
  st.lastCheckedAt = now;

  if (err.status === 404 || err.status === 410) {
    // Model retired/removed by provider -> auto-quarantine for 6 hours so 0ms is wasted on it
    st.retired = true;
    st.cooldownUntil = now + 6 * 60 * 60_000;
  } else if (err.isInvalidOutput) {
    st.cooldownUntil = now + 3 * 60_000;
  } else if (err.isTimeout || (err.status !== undefined && err.status >= 500)) {
    st.cooldownUntil = now + 45_000;
    st.ewmaLatencyMs = Math.max(st.ewmaLatencyMs, 5000);
  }
}

export function isComplexMessage(text: string, context?: ChatContext): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 220) return true;
  if (trimmed.split('\n').length >= 3) return true;
  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount >= 38) return true;
  if (context?.recentMessages && context.recentMessages.length >= 3 && trimmed.length > 140) {
    return true;
  }
  return false;
}

/**
 * Balanced Speed + Power score with Complexity Awareness:
 * - Retired (404/410) models get -2000 so they are automatically excluded.
 * - For complex/long messages, frontier high-power models (qualityWeight >= 94) receive
 *   a strong quality boost and gentler latency penalty so quality shines.
 * - For short/medium messages, ultra-fast models win for instant responsiveness.
 */
export function computeModelScore(
  spec: ModelSpec,
  now = Date.now(),
  complexMode = false,
): number {
  const st = getOrInitModelStats(spec);
  if (st.retired && st.cooldownUntil > now) {
    return -2000;
  }
  const inCooldown = st.cooldownUntil > now;
  const speedWeight = complexMode ? 0.9 : 1.8;
  const complexityBonus = complexMode && st.qualityWeight >= 94 ? 18 : 0;
  const speedPenalty = (st.ewmaLatencyMs / 100) * speedWeight;
  const failurePenalty = st.consecutiveFailures * 45 + (inCooldown ? 500 : 0);
  return Number((st.qualityWeight + complexityBonus - speedPenalty - failurePenalty).toFixed(2));
}

interface ProviderPool {
  poolKey: string;
  providerName: string;
  models: ModelSpec[];
  keys: string[];
}

function buildProviderPools(env: EnvConfig): ProviderPool[] {
  const order = splitCsv(env.PROVIDER_ORDER);
  const effectiveOrder =
    order.length > 0
      ? order.map((x) => x.toLowerCase())
      : ['groq', 'gemini', 'openrouter', 'openai', 'deepseek', 'custom'];

  const buckets: Record<string, ProviderPool[]> = {
    groq: [],
    gemini: [],
    openrouter: [],
    openai: [],
    deepseek: [],
    custom: [],
  };

  // Multi-model Groq LPU pool (primary + fast backup, both periodically probed & auto-pruned if 404!)
  const groqKeys = splitCsv(env.GROQ_API_KEYS || env.GROQ_API_KEY);
  if (groqKeys.length > 0) {
    const baseUrl = 'https://api.groq.com/openai/v1';
    const poolKey = `groq::${baseUrl}`;
    const configuredGroqModels = splitCsv(env.GROQ_MODELS);
    const primaryGroqModel = env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
    const groqModelList =
      configuredGroqModels.length > 0
        ? configuredGroqModels
        : Array.from(new Set([primaryGroqModel, 'allam-2-7b']));

    buckets.groq.push({
      poolKey,
      providerName: 'groq',
      keys: syncKeyQueue(poolKey, groqKeys),
      models: groqModelList.map((model, idx) => ({
        id: idx === 0 ? 'groq' : `groq-${idx + 1}`,
        provider: 'groq',
        kind: 'openai-compatible',
        model,
        baseUrl,
        qualityWeight: model.includes('qwen3.8')
          ? 94
          : model.includes('70b') || model.includes('120b')
            ? 93
            : Math.max(82, 92 - idx * 8),
        poolKey,
      })),
    });
  }

  const geminiKeys = splitCsv(env.GEMINI_API_KEYS || env.GEMINI_API_KEY);
  if (geminiKeys.length > 0) {
    const poolKey = 'gemini::google';
    buckets.gemini.push({
      poolKey,
      providerName: 'gemini',
      keys: syncKeyQueue(poolKey, geminiKeys),
      models: [
        {
          id: 'gemini',
          provider: 'gemini',
          kind: 'gemini',
          model: env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
          baseUrl: 'https://generativelanguage.googleapis.com',
          qualityWeight: 95,
          poolKey,
        },
      ],
    });
  }

  const orKeys = splitCsv(env.OPENROUTER_API_KEYS || env.OPENROUTER_API_KEY);
  if (orKeys.length > 0) {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const poolKey = `openrouter::${baseUrl}`;
    buckets.openrouter.push({
      poolKey,
      providerName: 'openrouter',
      keys: syncKeyQueue(poolKey, orKeys),
      models: [
        {
          id: 'openrouter',
          provider: 'openrouter',
          kind: 'openai-compatible',
          model: env.OPENROUTER_MODEL?.trim() || 'google/gemini-2.0-flash-001',
          baseUrl,
          extraHeaders: {
            'HTTP-Referer': env.APP_REFERER?.trim() || 'https://telegram-eng-fix.local',
            'X-Title': 'TelegramEngFix',
          },
          qualityWeight: 88,
          poolKey,
        },
      ],
    });
  }

  const openaiKeys = splitCsv(env.OPENAI_API_KEYS || env.OPENAI_API_KEY);
  if (openaiKeys.length > 0) {
    const baseUrl = (env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const poolKey = `openai::${baseUrl}`;
    buckets.openai.push({
      poolKey,
      providerName: 'openai',
      keys: syncKeyQueue(poolKey, openaiKeys),
      models: [
        {
          id: 'openai',
          provider: 'openai',
          kind: 'openai-compatible',
          model: env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
          baseUrl,
          qualityWeight: 90,
          poolKey,
        },
      ],
    });
  }

  const dsKeys = splitCsv(env.DEEPSEEK_API_KEYS || env.DEEPSEEK_API_KEY);
  if (dsKeys.length > 0) {
    const baseUrl = (env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const poolKey = `deepseek::${baseUrl}`;
    buckets.deepseek.push({
      poolKey,
      providerName: 'deepseek',
      keys: syncKeyQueue(poolKey, dsKeys),
      models: [
        {
          id: 'deepseek',
          provider: 'deepseek',
          kind: 'openai-compatible',
          model: env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat',
          baseUrl,
          qualityWeight: 90,
          poolKey,
        },
      ],
    });
  }

  if (env.CUSTOM_PROVIDERS_JSON) {
    try {
      const parsed = JSON.parse(env.CUSTOM_PROVIDERS_JSON) as Array<{
        name?: string;
        baseUrl: string;
        apiKey?: string;
        apiKeys?: string[];
        model: string;
        qualityWeight?: number;
        useJsonFormat?: boolean;
        extraBody?: Record<string, unknown>;
      }>;
      if (Array.isArray(parsed)) {
        const poolMap = new Map<string, { models: ModelSpec[]; keys: string[] }>();
        const poolOrder: string[] = [];

        parsed.forEach((item, idx) => {
          if (!item || !item.baseUrl || !item.model) return;
          const cleanUrl = item.baseUrl.replace(/\/+$/, '');
          const keys = [
            ...(Array.isArray(item.apiKeys)
              ? item.apiKeys.map((k) => String(k).trim()).filter(Boolean)
              : []),
            ...splitCsv(item.apiKey),
          ];
          if (keys.length === 0) return;

          const pKey = `custom::${cleanUrl}`;
          if (!poolMap.has(pKey)) {
            poolMap.set(pKey, { models: [], keys: [] });
            poolOrder.push(pKey);
          }
          const entry = poolMap.get(pKey)!;
          entry.keys.push(...keys);
          entry.models.push({
            id: item.name || `custom-${idx + 1}`,
            provider: item.name || 'custom',
            kind: 'openai-compatible',
            model: item.model,
            baseUrl: cleanUrl,
            useJsonFormat: item.useJsonFormat,
            extraBody: item.extraBody,
            qualityWeight:
              typeof item.qualityWeight === 'number'
                ? item.qualityWeight
                : Math.max(70, 92 - idx * 3),
            poolKey: pKey,
          });
        });

        for (const pKey of poolOrder) {
          const entry = poolMap.get(pKey)!;
          buckets.custom.push({
            poolKey: pKey,
            providerName: 'custom',
            models: entry.models,
            keys: syncKeyQueue(pKey, entry.keys),
          });
        }
      }
    } catch {
      // Ignore malformed CUSTOM_PROVIDERS_JSON
    }
  }

  const pools: ProviderPool[] = [];
  const seen = new Set<string>();
  for (const name of effectiveOrder) {
    if (buckets[name]) {
      pools.push(...buckets[name]);
      seen.add(name);
    }
  }
  for (const [name, list] of Object.entries(buckets)) {
    if (!seen.has(name)) {
      pools.push(...list);
    }
  }
  return pools;
}

export function buildProviderTargets(env: EnvConfig): ProviderTarget[] {
  const pools = buildProviderPools(env);
  const now = Date.now();
  const targets: ProviderTarget[] = [];

  for (const pool of pools) {
    const rankedModels = [...pool.models]
      .filter((m) => {
        const st = modelStats.get(modelKey(m));
        return !(st?.retired && st.cooldownUntil > now);
      })
      .sort((a, b) => computeModelScore(b, now) - computeModelScore(a, now));

    const activeKeys = pool.keys;
    for (const m of rankedModels) {
      activeKeys.forEach((apiKey, idx) => {
        targets.push({
          id: `${m.id}#${idx + 1}`,
          provider: m.provider,
          kind: m.kind,
          apiKey,
          model: m.model,
          baseUrl: m.baseUrl,
          extraHeaders: m.extraHeaders,
          useJsonFormat: m.useJsonFormat,
          extraBody: m.extraBody,
          qualityWeight: m.qualityWeight,
        });
      });
    }
  }
  return targets;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      throw new UpstreamError('Cancelled');
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new UpstreamError(`Timeout after ${timeoutMs}ms`, { isTimeout: true });
    }
    if (parentSignal?.aborted) {
      throw new UpstreamError('Cancelled');
    }
    throw new UpstreamError(err instanceof Error ? err.message : String(err), {
      isTimeout: (err as { name?: string })?.name === 'AbortError',
    });
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

function dynamicMaxTokens(text: string): number {
  return Math.min(600, Math.max(110, Math.ceil(text.length * 0.65) + 80));
}

async function callGemini(
  spec: ModelSpec,
  apiKey: string,
  systemPrompt: string,
  userPayload: string,
  originalText: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    spec.model,
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPayload }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: dynamicMaxTokens(originalText),
          responseMimeType: 'application/json',
        },
      }),
    },
    timeoutMs,
    fetchImpl,
    signal,
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new UpstreamError(`HTTP ${res.status}: ${body.slice(0, 180)}`, { status: res.status });
  }

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const output = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!output) {
    throw new UpstreamError('Empty Gemini response', { isInvalidOutput: true });
  }
  return output;
}

async function callOpenAICompatible(
  spec: ModelSpec,
  apiKey: string,
  systemPrompt: string,
  userPayload: string,
  originalText: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const url = `${spec.baseUrl}/chat/completions`;

  const doRequest = async (includeResponseFormat: boolean): Promise<Response> => {
    const payload: Record<string, unknown> = {
      model: spec.model,
      temperature: 0.2,
      max_tokens: dynamicMaxTokens(originalText),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPayload },
      ],
      ...(spec.extraBody || {}),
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
          Authorization: `Bearer ${apiKey}`,
          ...(spec.extraHeaders || {}),
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
      fetchImpl,
      signal,
    );
  };

  const wantJsonFormat = spec.useJsonFormat !== false;
  let res = await doRequest(wantJsonFormat);

  if (!res.ok && wantJsonFormat && (res.status === 400 || res.status === 422)) {
    res = await doRequest(false);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new UpstreamError(`HTTP ${res.status}: ${body.slice(0, 180)}`, { status: res.status });
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  const msg = data.choices?.[0]?.message;
  const output = msg?.content?.trim() || '';
  if (!output) {
    throw new UpstreamError('Empty chat completion response', { isInvalidOutput: true });
  }
  return output;
}

async function invokeSpecWithKey(
  spec: ModelSpec,
  apiKey: string,
  text: string,
  options: CheckOptions,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ result: CheckResult; latencyMs: number }> {
  const started = Date.now();
  const systemPrompt = buildSystemPrompt(options.tone || 'natural');
  const userPayload = buildUserPayload(text, options.context);

  const raw =
    spec.kind === 'gemini'
      ? await callGemini(spec, apiKey, systemPrompt, userPayload, text, timeoutMs, fetchImpl, signal)
      : await callOpenAICompatible(
          spec,
          apiKey,
          systemPrompt,
          userPayload,
          text,
          timeoutMs,
          fetchImpl,
          signal,
        );
  try {
    const result = parseModelResponse(raw, text);
    return { result, latencyMs: Date.now() - started };
  } catch (err) {
    throw new UpstreamError(err instanceof Error ? err.message : 'Model returned invalid JSON', {
      isInvalidOutput: true,
    });
  }
}

export interface FailoverCheckResponse {
  result: CheckResult;
  providerUsed: string;
  latencyMs: number;
  cacheHit: boolean;
}

async function runRankedModelsOnKey(
  pool: ProviderPool,
  apiKey: string,
  text: string,
  options: CheckOptions,
  complexMode: boolean,
  deadline: number,
  perAttemptTimeoutMs: number,
  hedgeDelayMs: number,
  fetchImpl: typeof fetch,
  errors: string[],
): Promise<{ ok: true; response: FailoverCheckResponse } | { ok: false; keyError?: UpstreamError }> {
  const now = Date.now();
  // Automatically exclude retired (404/410) models from user requests
  const eligible = pool.models.filter((m) => {
    const st = modelStats.get(modelKey(m));
    return !(st?.retired && st.cooldownUntil > now);
  });
  const candidateModels = eligible.length > 0 ? eligible : pool.models;
  const rankedModels = [...candidateModels].sort(
    (a, b) => computeModelScore(b, now, complexMode) - computeModelScore(a, now, complexMode),
  );

  const raceController = new AbortController();
  const maxConcurrent = Math.min(3, rankedModels.length);
  let nextIdx = 0;
  let keyFatalError: UpstreamError | undefined;
  let winner: FailoverCheckResponse | null = null;

  type FlightOutcome =
    | { id: number; ok: true; data: FailoverCheckResponse }
    | { id: number; ok: false; keyFatal?: UpstreamError };

  const inFlight = new Map<number, Promise<FlightOutcome>>();
  let seq = 0;

  const launchNext = (): boolean => {
    if (keyFatalError) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 350 || nextIdx >= rankedModels.length) return false;
    const spec = rankedModels[nextIdx++];
    const id = ++seq;
    const attemptTimeout = Math.min(perAttemptTimeoutMs, remaining);

    const p = invokeSpecWithKey(
      spec,
      apiKey,
      text,
      options,
      attemptTimeout,
      fetchImpl,
      raceController.signal,
    )
      .then(({ result, latencyMs }): FlightOutcome => {
        recordModelSuccess(spec, latencyMs);
        markKeyHealthy(pool.poolKey, apiKey);
        return {
          id,
          ok: true,
          data: {
            result,
            providerUsed: `${spec.model} (${maskApiKey(apiKey)})`,
            latencyMs,
            cacheHit: false,
          },
        };
      })
      .catch((err): FlightOutcome => {
        if (raceController.signal.aborted) {
          return { id, ok: false };
        }
        const upstreamErr =
          err instanceof UpstreamError
            ? err
            : new UpstreamError(err instanceof Error ? err.message : String(err));
        errors.push(`${spec.model}[${maskApiKey(apiKey)}]: ${upstreamErr.message}`);

        if (
          upstreamErr.status === 401 ||
          upstreamErr.status === 402 ||
          upstreamErr.status === 403 ||
          upstreamErr.status === 429
        ) {
          return { id, ok: false, keyFatal: upstreamErr };
        }
        recordModelFailure(spec, upstreamErr);
        return { id, ok: false };
      });

    inFlight.set(id, p);
    return true;
  };

  launchNext();

  while (inFlight.size > 0 && !winner && !keyFatalError) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const canHedge = inFlight.size < maxConcurrent && nextIdx < rankedModels.length && remaining > 700;
    const waitMs = canHedge ? Math.min(hedgeDelayMs, remaining) : remaining;

    let timerHandle: ReturnType<typeof setTimeout> | undefined;
    const timerPromise = new Promise<{ id: number; ok: false; isHedgeTick: true }>((resolve) => {
      timerHandle = setTimeout(() => resolve({ id: -1, ok: false, isHedgeTick: true }), waitMs);
    });

    const settled = await Promise.race([...inFlight.values(), timerPromise]);
    if (timerHandle) clearTimeout(timerHandle);

    if ('isHedgeTick' in settled && settled.isHedgeTick) {
      if (canHedge) launchNext();
      continue;
    }

    inFlight.delete(settled.id);
    if (settled.ok) {
      winner = settled.data;
      break;
    }
    if ('keyFatal' in settled && settled.keyFatal) {
      keyFatalError = settled.keyFatal;
      break;
    }
    if (inFlight.size < maxConcurrent) {
      launchNext();
    }
  }

  raceController.abort();

  if (winner) {
    return { ok: true, response: winner };
  }
  return { ok: false, keyError: keyFatalError };
}

export async function checkTextWithFailover(
  text: string,
  env: EnvConfig,
  fetchImpl: typeof fetch = fetch,
  scheduleBg?: (promise: Promise<unknown>) => void,
  options: CheckOptions = {},
): Promise<FailoverCheckResponse> {
  if (env.MOCK_MODE === 'true') {
    const clean = text.trim();
    const looksBroken = /\b(having|tmrw|u|dont|is you|are you go|very hungry)\b/i.test(clean);
    const mockRaw = JSON.stringify(
      looksBroken
        ? {
            g: 'f',
            n: 'u',
            c: 1,
            t: clean
              .replace(/\bvery hungry\b/gi, 'starving')
              .replace(/\btmrw\b/gi, 'tomorrow')
              .replace(/\bdo we still having\b/gi, 'are we still on for')
              .replace(/\bu\b/g, 'you'),
          }
        : {
            g: 'p',
            n: 'n',
            c: 0,
            t: clean,
          },
    );
    return {
      result: parseModelResponse(mockRaw, clean),
      providerUsed: 'mock',
      latencyMs: 1,
      cacheHit: false,
    };
  }

  const pools = buildProviderPools(env);
  if (pools.length === 0) {
    throw new Error('NO_PROVIDERS_CONFIGURED');
  }

  // Run result cache lookup & shared router state hydration in parallel (1 single hop!)
  const cacheStarted = Date.now();
  const [cachedResult] = await Promise.all([
    getCachedCheckResult(text, options, env),
    hydrateSharedState(env),
  ]);
  if (cachedResult) {
    return {
      result: cachedResult,
      providerUsed: 'cache',
      latencyMs: Date.now() - cacheStarted,
      cacheHit: true,
    };
  }

  const complexMode = isComplexMessage(text, options.context);
  const nowCheck = Date.now();

  // Complexity-aware pool ordering:
  // - For long/complex messages (>220 chars or 3+ lines), rank pools by their best model's complex score
  //   so 120B flagship models lead when deep nuance matters;
  // - For short/medium messages, preserve fast primary pool order (Groq LPU first!).
  const orderedPools = complexMode
    ? [...pools].sort((a, b) => {
        const bestA = Math.max(...a.models.map((m) => computeModelScore(m, nowCheck, true)));
        const bestB = Math.max(...b.models.map((m) => computeModelScore(m, nowCheck, true)));
        return bestB - bestA;
      })
    : pools;

  const perAttemptTimeoutMs =
    Number(env.PROVIDER_TIMEOUT_MS) > 0 ? Math.min(Number(env.PROVIDER_TIMEOUT_MS), 6500) : 4500;
  const totalBudgetMs =
    Number(env.TOTAL_TIMEOUT_MS) > 0 ? Number(env.TOTAL_TIMEOUT_MS) : 10500;
  const hedgeDelayMs =
    Number(env.HEDGE_DELAY_MS) > 0 ? Number(env.HEDGE_DELAY_MS) : 1400;

  const deadline = Date.now() + totalBudgetMs;
  const errors: string[] = [];
  let stateChanged = false;

  const tryPoolPass = async (ignoreKeyCooldown: boolean): Promise<FailoverCheckResponse | null> => {
    for (const pool of orderedPools) {
      const rawQueue = [...(keyQueues.get(pool.poolKey) || pool.keys)];
      const healthySlice = rawQueue.filter((k) => {
        const st = keyStates.get(keyId(pool.poolKey, k));
        return !st || st.cooldownUntil <= nowCheck;
      });
      const cooledSlice = rawQueue.filter((k) => {
        const st = keyStates.get(keyId(pool.poolKey, k));
        return Boolean(st && st.cooldownUntil > nowCheck);
      });
      let rotatedHealthy = healthySlice;
      if (healthySlice.length > 1 && !ignoreKeyCooldown) {
        const offset = (poolCursors.get(pool.poolKey) ?? 0) % healthySlice.length;
        poolCursors.set(pool.poolKey, (offset + 1) % healthySlice.length);
        rotatedHealthy = [...healthySlice.slice(offset), ...healthySlice.slice(0, offset)];
      }
      const keysToTry = ignoreKeyCooldown ? cooledSlice : rotatedHealthy;

      for (const apiKey of keysToTry) {
        if (Date.now() >= deadline - 400) break;

        const outcome = await runRankedModelsOnKey(
          pool,
          apiKey,
          text,
          options,
          complexMode,
          deadline,
          perAttemptTimeoutMs,
          hedgeDelayMs,
          fetchImpl,
          errors,
        );

        if (outcome.ok) {
          const bgWork = Promise.all([
            setCachedCheckResult(text, options, outcome.response.result, env),
            stateChanged ? persistSharedState(env) : Promise.resolve(),
          ]).catch(() => {});
          if (scheduleBg) {
            scheduleBg(bgWork);
          } else {
            void bgWork;
          }
          return outcome.response;
        }

        const status = outcome.keyError?.status;
        const cooldownMs =
          status === 401 || status === 402 || status === 403
            ? 10 * 60_000
            : status === 429
              ? 60_000
              : 30_000;
        const reason = outcome.keyError?.message || 'All models failed on this key';
        demoteKeyToBack(pool.poolKey, apiKey, cooldownMs, reason);
        stateChanged = true;
      }
    }
    return null;
  };

  const firstPass = await tryPoolPass(false);
  if (firstPass) return firstPass;
  const fallbackPass = await tryPoolPass(true);
  if (fallbackPass) return fallbackPass;

  if (stateChanged) {
    const bgSave = persistSharedState(env).catch(() => {});
    if (scheduleBg) scheduleBg(bgSave);
  }

  throw new Error(`ALL_PROVIDERS_FAILED (${errors.join(' | ')})`);
}

export interface RankedModelEntry {
  rank: number;
  id: string;
  provider: string;
  model: string;
  qualityWeight: number;
  ewmaLatencyMs: number;
  score: number;
  healthy: boolean;
  retired: boolean;
  consecutiveFailures: number;
  lastError?: string;
}

export interface ProbeReport {
  probedAt: string;
  keyUsed: string;
  keyQueueOrder: string[];
  rankedModels: RankedModelEntry[];
  retiredModels: string[];
  sharedCacheSaved?: boolean;
}

/**
 * Probes ALL configured pools (Groq + NVIDIA + others) using 1 active key per pool,
 * auto-quarantines any retired (404/410) models, and persists the shared ranking to Runtime Cache.
 */
export async function probeModelsAndRank(
  env: EnvConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeReport> {
  if (activeProbePromise) {
    return activeProbePromise;
  }

  activeProbePromise = (async (): Promise<ProbeReport> => {
    const pools = buildProviderPools(env);
    await hydrateSharedState(env);

    const probeTimeoutMs = 4800;
    const sampleText = 'i am very hungry and goes to eat';
    const keysUsed: string[] = [];
    const allSpecs: ModelSpec[] = [];
    const queueOrder: string[] = [];

    for (const pool of pools) {
      allSpecs.push(...pool.models);
      const currentQueue = keyQueues.get(pool.poolKey) || pool.keys;
      if (currentQueue.length === 0) continue;

      const activeKey = currentQueue[0];
      keysUsed.push(maskApiKey(activeKey));

      let anySucceeded = false;
      let keyFatalErr: UpstreamError | undefined;

      // Probe in 2-wide batches per pool so 1 key's concurrency limit never distorts latency
      const probeQueue = [...pool.models];
      const runProbeWorker = async (): Promise<void> => {
        while (probeQueue.length > 0) {
          const spec = probeQueue.shift();
          if (!spec) break;
          try {
            const { latencyMs } = await invokeSpecWithKey(
              spec,
              activeKey,
              sampleText,
              { tone: 'natural' },
              probeTimeoutMs,
              fetchImpl,
            );
            recordModelSuccess(spec, latencyMs);
            anySucceeded = true;
          } catch (err) {
            const upstreamErr =
              err instanceof UpstreamError
                ? err
                : new UpstreamError(err instanceof Error ? err.message : String(err));
            if (
              upstreamErr.status === 401 ||
              upstreamErr.status === 402 ||
              upstreamErr.status === 403 ||
              upstreamErr.status === 429
            ) {
              keyFatalErr = upstreamErr;
            } else {
              recordModelFailure(spec, upstreamErr);
            }
          }
        }
      };
      await Promise.all([runProbeWorker(), runProbeWorker()]);

      if (anySucceeded) {
        markKeyHealthy(pool.poolKey, activeKey);
      } else {
        const cooldownMs =
          keyFatalErr?.status === 401 || keyFatalErr?.status === 402 || keyFatalErr?.status === 403
            ? 10 * 60_000
            : keyFatalErr?.status === 429
              ? 60_000
              : 30_000;
        demoteKeyToBack(
          pool.poolKey,
          activeKey,
          cooldownMs,
          keyFatalErr?.message || 'All models failed during probe',
        );
      }

      const updatedQueue = keyQueues.get(pool.poolKey) || pool.keys;
      queueOrder.push(...updatedQueue.map((k) => maskApiKey(k)));
    }

    lastGlobalProbeAt = Date.now();
    await persistSharedState(env);

    const now = lastGlobalProbeAt;
    const rankedModels: RankedModelEntry[] = [...allSpecs]
      .sort((a, b) => computeModelScore(b, now) - computeModelScore(a, now))
      .map((spec, idx) => {
        const st = getOrInitModelStats(spec);
        return {
          rank: idx + 1,
          id: spec.id,
          provider: spec.provider,
          model: spec.model,
          qualityWeight: st.qualityWeight,
          ewmaLatencyMs: st.ewmaLatencyMs,
          score: computeModelScore(spec, now),
          healthy: !st.retired && st.consecutiveFailures === 0 && st.cooldownUntil <= now,
          retired: Boolean(st.retired && st.cooldownUntil > now),
          consecutiveFailures: st.consecutiveFailures,
          lastError: st.lastError,
        };
      });

    const retiredModels = rankedModels.filter((m) => m.retired).map((m) => m.model);

    return {
      probedAt: new Date(now).toISOString(),
      keyUsed: keysUsed.join(', ') || 'none',
      keyQueueOrder: queueOrder,
      rankedModels,
      retiredModels,
      sharedCacheSaved: env.DISABLE_RUNTIME_CACHE !== 'true',
    };
  })().finally(() => {
    activeProbePromise = null;
  });

  return activeProbePromise;
}

export function maybeSchedulePeriodicProbe(
  env: EnvConfig,
  scheduleBg: (promise: Promise<unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): void {
  if (env.MOCK_MODE === 'true' || env.DISABLE_AUTO_PROBE === 'true') return;
  const intervalMs =
    Number(env.PROBE_INTERVAL_MS) > 0 ? Number(env.PROBE_INTERVAL_MS) : 180_000;
  if (Date.now() - lastGlobalProbeAt < intervalMs || activeProbePromise) {
    return;
  }

  scheduleBg(
    (async () => {
      const cache = env.DISABLE_RUNTIME_CACHE === 'true' ? null : getRuntimeCacheSafe();
      if (cache) {
        try {
          const lockUntil = (await cache.get(PROBE_LOCK_CACHE_KEY)) as number | null;
          if (typeof lockUntil === 'number' && Date.now() < lockUntil) {
            lastStateHydratedAt = 0;
            await hydrateSharedState(env);
            return;
          }
          const ttlSec = Math.max(60, Math.floor(intervalMs / 1000));
          await cache.set(PROBE_LOCK_CACHE_KEY, Date.now() + intervalMs, {
            ttl: ttlSec,
            name: 'fixurenglish-probe-lock',
          });
        } catch {
          // Proceed locally
        }
      }
      await probeModelsAndRank(env, fetchImpl);
    })().catch(() => {}),
  );
}

export async function getRankingSnapshot(env: EnvConfig): Promise<ProbeReport> {
  const pools = buildProviderPools(env);
  await hydrateSharedState(env);
  const now = Date.now();
  const allSpecs: ModelSpec[] = [];
  const queueOrder: string[] = [];
  for (const pool of pools) {
    allSpecs.push(...pool.models);
    const currentQueue = keyQueues.get(pool.poolKey) || pool.keys;
    queueOrder.push(...currentQueue.map((k) => maskApiKey(k)));
  }
  const rankedModels: RankedModelEntry[] = [...allSpecs]
    .sort((a, b) => computeModelScore(b, now) - computeModelScore(a, now))
    .map((spec, idx) => {
      const st = getOrInitModelStats(spec);
      return {
        rank: idx + 1,
        id: spec.id,
        provider: spec.provider,
        model: spec.model,
        qualityWeight: st.qualityWeight,
        ewmaLatencyMs: st.ewmaLatencyMs,
        score: computeModelScore(spec, now),
        healthy: !st.retired && st.consecutiveFailures === 0 && st.cooldownUntil <= now,
        retired: Boolean(st.retired && st.cooldownUntil > now),
        consecutiveFailures: st.consecutiveFailures,
        lastError: st.lastError,
      };
    });

  const retiredModels = rankedModels.filter((m) => m.retired).map((m) => m.model);

  return {
    probedAt: lastGlobalProbeAt ? new Date(lastGlobalProbeAt).toISOString() : 'never',
    keyUsed: queueOrder[0] || 'none',
    keyQueueOrder: queueOrder,
    rankedModels,
    retiredModels,
  };
}

export interface DiagnosticProbeResult {
  id: string;
  provider: string;
  model: string;
  keyHint: string;
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: string;
}

export async function diagnoseProviders(
  env: EnvConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  totalTargets: number;
  healthyCount: number;
  failedCount: number;
  probes: DiagnosticProbeResult[];
}> {
  const pools = buildProviderPools(env);
  const probeTimeoutMs = 6000;
  const sampleText = 'i goes to school yesterday';

  const tasks: Array<{ spec: ModelSpec; apiKey: string }> = [];
  for (const pool of pools) {
    for (const spec of pool.models) {
      for (const apiKey of pool.keys) {
        tasks.push({ spec, apiKey });
      }
    }
  }

  const probes = await Promise.all(
    tasks.map(async ({ spec, apiKey }): Promise<DiagnosticProbeResult> => {
      const started = Date.now();
      try {
        await invokeSpecWithKey(spec, apiKey, sampleText, { tone: 'natural' }, probeTimeoutMs, fetchImpl);
        return {
          id: spec.id,
          provider: spec.provider,
          model: spec.model,
          keyHint: maskApiKey(apiKey),
          ok: true,
          latencyMs: Date.now() - started,
          status: 200,
        };
      } catch (err) {
        const upstreamErr =
          err instanceof UpstreamError
            ? err
            : new UpstreamError(err instanceof Error ? err.message : String(err));
        return {
          id: spec.id,
          provider: spec.provider,
          model: spec.model,
          keyHint: maskApiKey(apiKey),
          ok: false,
          latencyMs: Date.now() - started,
          status: upstreamErr.status,
          error: upstreamErr.message,
        };
      }
    }),
  );

  probes.sort((a, b) => a.model.localeCompare(b.model) || a.keyHint.localeCompare(b.keyHint));
  const healthyCount = probes.filter((p) => p.ok).length;
  return {
    totalTargets: probes.length,
    healthyCount,
    failedCount: probes.length - healthyCount,
    probes,
  };
}

export async function benchmarkCandidateModels(
  env: EnvConfig,
  candidateModels: string[],
  fetchImpl: typeof fetch = fetch,
  baseUrlFilter?: string,
): Promise<{
  baseUrl: string;
  keyHint: string;
  catalogCount: number;
  catalogSample: string[];
  benchmarks: Array<{
    model: string;
    ok: boolean;
    latencyMs: number;
    status?: number;
    improved?: string;
    error?: string;
  }>;
}> {
  const pools = buildProviderPools(env);
  const pool = baseUrlFilter
    ? pools.find((p) => p.keys.length > 0 && p.models[0]?.baseUrl.includes(baseUrlFilter))
    : pools.find((p) => p.keys.length > 0);
  if (!pool) {
    throw new Error('NO_PROVIDERS_CONFIGURED');
  }
  const baseUrl = pool.models[0].baseUrl;
  const apiKey = pool.keys[0];

  let catalogIds: string[] = [];
  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/models`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      6000,
      fetchImpl,
    );
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      catalogIds = (data.data || [])
        .map((m) => String(m.id || '').trim())
        .filter(Boolean)
        .sort();
    }
  } catch {
    // Ignore
  }

  const sampleText = 'i am very hungry and goes to eat';
  const benchmarks = await Promise.all(
    candidateModels.map(async (model) => {
      const started = Date.now();
      const isNvidia = baseUrl.includes('nvidia.com');
      const spec: ModelSpec = {
        id: model,
        provider: 'benchmark',
        kind: 'openai-compatible',
        model,
        baseUrl,
        qualityWeight: 85,
        poolKey: pool.poolKey,
        extraBody: isNvidia
          ? { chat_template_kwargs: { thinking: false, enable_thinking: false } }
          : undefined,
      };
      try {
        const { result, latencyMs } = await invokeSpecWithKey(
          spec,
          apiKey,
          sampleText,
          { tone: 'natural' },
          6500,
          fetchImpl,
        );
        return {
          model,
          ok: true,
          latencyMs,
          status: 200,
          improved: result.improved,
        };
      } catch (err) {
        const upstreamErr =
          err instanceof UpstreamError
            ? err
            : new UpstreamError(err instanceof Error ? err.message : String(err));
        return {
          model,
          ok: false,
          latencyMs: Date.now() - started,
          status: upstreamErr.status,
          error: upstreamErr.message,
        };
      }
    }),
  );

  benchmarks.sort((a, b) => Number(b.ok) - Number(a.ok) || a.latencyMs - b.latencyMs);
  return {
    baseUrl,
    keyHint: maskApiKey(apiKey),
    catalogCount: catalogIds.length,
    catalogSample: catalogIds,
    benchmarks,
  };
}
