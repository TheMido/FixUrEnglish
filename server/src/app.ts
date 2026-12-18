import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { hasEnglishLetters } from './prompt.js';
import { buildProviderTargets, checkTextWithFailover, EnvConfig } from './providers.js';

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
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const app = new Hono();
  const rateBuckets = new Map<string, RateEntry>();

  const getEnv = (): EnvConfig => options.env ?? (process.env as EnvConfig);

  app.use('*', cors());

  const healthHandler = (c: { json: (data: unknown, status?: number) => Response }) => {
    const env = getEnv();
    const targets = buildProviderTargets(env);
    return c.json({
      ok: true,
      service: 'TelegramEngFix',
      mockMode: env.MOCK_MODE === 'true',
      providersConfigured: targets.length,
    });
  };

  app.get('/', (c) => healthHandler(c));
  app.get('/api/health', (c) => healthHandler(c));
  app.get('/health', (c) => healthHandler(c));

  const checkHandler = async (c: {
    req: {
      header: (name: string) => string | undefined;
      json: <T>() => Promise<T>;
    };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const env = getEnv();

    // 1. Token authentication (protects owner's API keys)
    const allowedTokens = (env.APP_TOKENS || env.APP_TOKEN || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const providedToken = (c.req.header('x-app-token') || '').trim();
    if (allowedTokens.length > 0) {
      if (!providedToken || !allowedTokens.includes(providedToken)) {
        return c.json(
          {
            error: 'unauthorized',
            message_fa: 'کد دسترسی معتبر نیست.',
          },
          401,
        );
      }
    } else if (env.ALLOW_UNAUTHENTICATED_DEV !== 'true') {
      return c.json(
        {
          error: 'server_misconfigured',
          message_fa: 'توکن دسترسی روی سرور تنظیم نشده است (APP_TOKENS).',
        },
        500,
      );
    }

    // 2. Lightweight per-key/IP rate limiting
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

    // 3. Parse and validate body
    let body: { text?: unknown };
    try {
      body = await c.req.json<{ text?: unknown }>();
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

    // 4. Call AI providers with automatic failover
    try {
      const { result } = await checkTextWithFailover(text, env, options.fetchImpl);
      return c.json(result, 200);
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

  return app;
}

const defaultApp = createApp();
export default defaultApp;
