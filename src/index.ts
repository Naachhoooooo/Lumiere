// ============================================================================
// LUMIERE V12.1 — CLOUDFLARE WORKER ENTRYPOINT
// ============================================================================

import { VERSION, logEvent, timingSafeStringEqual } from './config';
import { getCreds, type Env } from './env';
import type { TgUpdate } from './types/telegram';
import { runMonthlyReportAndBackup } from './handlers/monthlyReport';
import { routeTelegramUpdate } from './handlers/router';

// Export SQLite Durable Object class for Wrangler binding
export { BroadcastCoordinator } from './do/broadcaster';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Lightweight health probe (exposes zero secrets or operational internals)
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return Response.json({ ok: true, service: 'lumiere', version: VERSION });
    }

    // Strict authenticated Telegram webhook endpoint (accepts /webhook or / for smooth migration)
    if (request.method === 'POST' && (url.pathname === '/webhook' || url.pathname === '/')) {
      const { WEBHOOK_SECRET } = getCreds(env);
      if (!WEBHOOK_SECRET) {
        logEvent('error', 'webhook_misconfigured', { reason: 'WEBHOOK_SECRET missing' });
        return new Response('Misconfigured', { status: 500 });
      }

      const providedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
      const isAuthorized = await timingSafeStringEqual(providedSecret, WEBHOOK_SECRET);
      if (!isAuthorized) {
        logEvent('warn', 'webhook_forbidden', { path: url.pathname });
        return new Response('Forbidden', { status: 403 });
      }

      let update: TgUpdate;
      try {
        update = (await request.json()) as TgUpdate;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logEvent('warn', 'webhook_invalid_json', { error: msg });
        return new Response('Bad Request', { status: 400 });
      }

      try {
        await routeTelegramUpdate(env, ctx, update);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logEvent('error', 'webhook_processing_error', {
          updateId: update?.update_id ?? null,
          error: msg,
        });
        // Return 500 on transient runtime errors so Telegram retries delivery
        return new Response('Internal Server Error', { status: 500 });
      }

      return new Response('OK', { status: 200 });
    }

    return new Response('Not Found', { status: 404 });
  },

  /**
   * Monthly maintenance cron ("30 4 1 * *" — 1st of month at 10:00 AM IST):
   *  1. Aggregates previous IST calendar month executive report (including removals)
   *  2. Prunes telemetry_events older than 90 days
   *  3. Generates D1-restorable .sql backup and sends report + backup to ALL admins
   */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runMonthlyReportAndBackup(env).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logEvent('error', 'monthly_cron_failed', { error: msg });
        throw err;
      })
    );
  },
} satisfies ExportedHandler<Env>;
