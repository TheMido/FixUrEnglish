import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { waitUntil } from '@vercel/functions';
import { hasEnglishLetters, normalizeTone, sanitizeContext } from './prompt.js';
import {
  benchmarkCandidateModels,
  buildProviderTargets,
  checkTextWithFailover,
  diagnoseProviders,
  EnvConfig,
  getRankingSnapshot,
  maybeSchedulePeriodicProbe,
  probeModelsAndRank,
} from './providers.js';

const MAX_TEXT_LENGTH = 1500;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 40;

interface RateEntry {
  count: number;
  resetAt: number;
}

export interface CreateAppOptions {
  env?: EnvConfig;
  fetchImpl?: typeof fetch;
  scheduleBackground?: (promise: Promise<unknown>) => void;
}

function defaultScheduleBackground(promise: Promise<unknown>): void {
  try {
    waitUntil(promise);
  } catch {
    void promise;
  }
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const rateBuckets = new Map<string, RateEntry>();

  const getEnv = (): EnvConfig => options.env ?? (process.env as EnvConfig);
  const scheduleBg = options.scheduleBackground ?? defaultScheduleBackground;

  app.use('*', cors());

  const verifyToken = (
    env: EnvConfig,
    providedToken: string,
  ): { ok: true } | { ok: false; status: 401 | 500; error: string; message_fa: string } => {
    const allowedTokens = (env.APP_TOKENS || env.APP_TOKEN || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (allowedTokens.length > 0) {
      if (!providedToken || !allowedTokens.includes(providedToken)) {
        return {
          ok: false,
          status: 401,
          error: 'unauthorized',
          message_fa: 'کد دسترسی معتبر نیست.',
        };
      }
      return { ok: true };
    }
    if (env.ALLOW_UNAUTHENTICATED_DEV !== 'true') {
      return {
        ok: false,
        status: 500,
        error: 'server_misconfigured',
        message_fa: 'توکن دسترسی روی سرور تنظیم نشده است (APP_TOKENS).',
      };
    }
    return { ok: true };
  };

  const healthHandler = async (c: {
    req: { method: string };
    body: (data: null, status?: 204) => Response;
    json: (data: unknown, status?: number) => Response;
  }) => {
    if (c.req.method === 'HEAD') {
      return c.body(null, 204);
    }
    const env = getEnv();
    const targets = buildProviderTargets(env);
    const snapshot = await getRankingSnapshot(env);
    return c.json({
      ok: true,
      service: 'TelegramEngFix',
      mockMode: env.MOCK_MODE === 'true',
      providersConfigured: targets.length,
      modelsCount: snapshot.rankedModels.filter((m) => !m.retired).length,
      keysCount: snapshot.keyQueueOrder.length,
      lastProbedAt: snapshot.probedAt,
      topModel: snapshot.rankedModels.find((m) => !m.retired)?.model ?? null,
      retiredModels: snapshot.retiredModels,
    });
  };

  // Ultra-lightweight 0-byte pre-warm ping for TLS/Keep-Alive connection warming from clients
  app.get('/api/ping', (c) => c.body(null, 204));
  app.get('/', (c) => healthHandler(c));
  app.get('/api/health', (c) => healthHandler(c));
  app.get('/health', (c) => healthHandler(c));

  const checkHandler = async (c: {
    req: {
      header: (name: string) => string | undefined;
      json: <T>() => Promise<T>;
    };
    header: (name: string, value: string) => void;
    json: (data: unknown, status?: number) => Response;
  }) => {
    const env = getEnv();
    const providedToken = (c.req.header('x-app-token') || '').trim();
    const auth = verifyToken(env, providedToken);
    if (!auth.ok) {
      return c.json({ error: auth.error, message_fa: auth.message_fa }, auth.status);
    }

    const forwardedIp = (c.req.header('x-forwarded-for') || '').split(',')[0].trim();
    const bucketKey = `${providedToken || 'dev'}:${forwardedIp || 'local'}`;
    const now = Date.now();
    const entry = rateBuckets.get(bucketKey);
    if (!entry || now > entry.resetAt) {
      rateBuckets.set(bucketKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      entry.count += 1;
      if (entry.count > RATE_LIMIT_MAX_REQUESTS) {
        return c.json(
          {
            error: 'rate_limited',
            message_fa: 'تعداد درخواست‌ها زیاد است، چند ثانیه دیگر امتحان کن.',
          },
          429,
        );
      }
    }

    let body: { text?: unknown; tone?: unknown; context?: unknown };
    try {
      body = await c.req.json<{ text?: unknown; tone?: unknown; context?: unknown }>();
    } catch {
      return c.json(
        {
          error: 'invalid_json',
          message_fa: 'فرمت درخواست نامعتبر است.',
        },
        400,
      );
    }

    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) {
      return c.json(
        {
          error: 'empty_text',
          message_fa: 'متنی برای بررسی پیدا نشد.',
        },
        400,
      );
    }

    if (text.length > MAX_TEXT_LENGTH) {
      return c.json(
        {
          error: 'text_too_long',
          message_fa: `حداکثر طول متن مجاز ${MAX_TEXT_LENGTH} کاراکتر است.`,
        },
        400,
      );
    }

    if (!hasEnglishLetters(text)) {
      return c.json(
        {
          error: 'no_english_text',
          message_fa: 'متن انگلیسی برای بررسی پیدا نشد.',
        },
        400,
      );
    }

    const tone = normalizeTone(body.tone);
    const context = sanitizeContext(body.context);

    try {
      const outcome = await checkTextWithFailover(text, env, options.fetchImpl, scheduleBg, {
        tone,
        context,
      });
      maybeSchedulePeriodicProbe(env, scheduleBg, options.fetchImpl);
      c.header('X-FixUrEnglish-Latency', `${outcome.latencyMs}ms`);
      c.header('X-FixUrEnglish-Cache', outcome.cacheHit ? 'HIT' : 'MISS');
      c.header('X-FixUrEnglish-Model', outcome.providerUsed);
      c.header('X-FixUrEnglish-Tone', tone);
      return c.json(outcome.result, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'NO_PROVIDERS_CONFIGURED') {
        return c.json(
          {
            error: 'no_providers',
            message_fa: 'هیچ کلید API روی سرور تنظیم نشده است.',
          },
          500,
        );
      }
      console.error('[TelegramEngFix] upstream_failed:', msg);
      return c.json(
        {
          error: 'upstream_failed',
          message_fa: 'سرویس هوش مصنوعی موقتاً پاسخ نداد، دوباره امتحان کن.',
        },
        502,
      );
    }
  };

  app.post('/api/check', (c) => checkHandler(c));
  app.post('/check', (c) => checkHandler(c));

  const probeHandler = async (c: {
    req: { header: (name: string) => string | undefined };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const env = getEnv();
    const providedToken = (c.req.header('x-app-token') || '').trim();
    const auth = verifyToken(env, providedToken);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const report = await probeModelsAndRank(env, options.fetchImpl);
    return c.json(report, 200);
  };

  app.get('/api/probe', (c) => probeHandler(c));
  app.post('/api/probe', (c) => probeHandler(c));

  const diagnoseHandler = async (c: {
    req: { header: (name: string) => string | undefined };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const env = getEnv();
    const providedToken = (c.req.header('x-app-token') || '').trim();
    const auth = verifyToken(env, providedToken);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const report = await diagnoseProviders(env, options.fetchImpl);
    return c.json(report, 200);
  };

  app.get('/api/diagnose', (c) => diagnoseHandler(c));

  app.post('/api/benchmark', async (c) => {
    const env = getEnv();
    const providedToken = (c.req.header('x-app-token') || '').trim();
    const auth = verifyToken(env, providedToken);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const body = await c.req
      .json<{ models?: string[]; baseUrl?: string }>()
      .catch(() => ({ models: [], baseUrl: undefined }));
    const models = Array.isArray(body.models) ? body.models.map((m) => String(m).trim()).filter(Boolean) : [];
    const report = await benchmarkCandidateModels(env, models, options.fetchImpl, body.baseUrl);
    return c.json(report, 200);
  });

  return app;
}

const defaultApp = createApp();
export default defaultApp;
