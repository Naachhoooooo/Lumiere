// ============================================================================
// LUMIERE V12.1 — ENVIRONMENT BINDINGS & CREDENTIALS
// ============================================================================
// Wrangler bindings (DB, BROADCASTER) are generated into `worker-configuration.d.ts`
// via `npm run types` (`wrangler types`). Never hand-duplicate bindings here.

declare global {
  namespace Cloudflare {
    interface Env {
      // Secrets & Dashboard/Wrangler runtime vars (optional at type-level so missing
      // secrets fail gracefully via getCreds() validation rather than crashing)
      BOT_TOKEN?: string;
      WEBHOOK_SECRET?: string;
      ADMIN_IDS?: string;
      SOURCE_ID?: string;
      SOURCE_CHANNEL_ID?: string;
      WORKER_URL?: string;
    }
  }
}

export type Env = Cloudflare.Env;

export interface ParsedCreds {
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  ADMIN_IDS: number[];
  SOURCE_ID: string;
}

const credsWeakCache = new WeakMap<Env, ParsedCreds>();

export function getCreds(env: Env): ParsedCreds {
  const cached = credsWeakCache.get(env);
  if (cached) return cached;

  const adminIds = String(env.ADMIN_IDS || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);

  const rawSourceId = env.SOURCE_ID || env.SOURCE_CHANNEL_ID || '';

  const parsed: ParsedCreds = {
    BOT_TOKEN: String(env.BOT_TOKEN || '').trim(),
    WEBHOOK_SECRET: String(env.WEBHOOK_SECRET || '').trim(),
    ADMIN_IDS: adminIds,
    SOURCE_ID: String(rawSourceId).trim(),
  };

  credsWeakCache.set(env, parsed);
  return parsed;
}
