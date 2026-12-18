import { serve } from '@hono/node-server';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.js';

// Load local .env file if present (zero extra dependencies)
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const port = Number(process.env.PORT) || 3000;
const app = createApp();

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`TelegramEngFix server listening on http://localhost:${info.port}`);
});
