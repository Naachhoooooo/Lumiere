// ============================================================================
// LUMIERE BOT — WORKER ENTRYPOINT
// ============================================================================

import { getCreds } from './config.js';
import { ensureSchemaMigrations, StorageEngine, BroadcastQueue } from './database.js';
import { handleMessageReaction, handleBotChatMemberUpdate, handleSourcePost, handleMessage, handleCallbackQuery, executeUserListCommand } from './handlers.js';
import { executeBroadcastNow } from './broadcaster.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/internal-chain') {
      const { BOT_TOKEN } = getCreds(env);
      if (request.headers.get('X-Relay-Auth') !== BOT_TOKEN) {
        return new Response('Unauthorized', { status: 403 });
      }
      ctx.waitUntil(executeBroadcastNow(env, url.origin));
      return new Response('RELAY_ACK', { status: 200 });
    }

    if (request.method !== 'POST') {
      return new Response('Lumiere V11.0 Modular Telemetry Engine Online', { status: 200 });
    }

    try {
      const update = await request.json();
      const { SOURCE_ID } = getCreds(env);

      const fromUser = update.message?.from || update.callback_query?.from;
      if (fromUser) {
        ctx.waitUntil(StorageEngine.recordUserActivity(env, fromUser));
      }

      if (update.message_reaction) {
        await handleMessageReaction(env, update.message_reaction);
      } else if (update.my_chat_member) {
        await handleBotChatMemberUpdate(env, update.my_chat_member);
      } else if (update.callback_query) {
        await handleCallbackQuery(env, ctx, update.callback_query, url.origin);
      } else if (update.channel_post) {
        await handleSourcePost(env, update.channel_post);
      } else if (update.message) {
        if (SOURCE_ID && String(update.message.chat?.id) === SOURCE_ID) {
          await handleSourcePost(env, update.message);
        } else {
          await handleMessage(env, ctx, update.message, url.origin);
        }
      }
    } catch (err) {
      console.error('Webhook Exception:', err.message);
    }

    return new Response('OK', { status: 200 });
  },

  async scheduled(event, env, ctx) {
    const cron = (event.cron || '').trim();

    ctx.waitUntil(ensureSchemaMigrations(env));

    if (cron === '0 0 1 * *') {
      const { ADMIN_IDS } = getCreds(env);
      if (ADMIN_IDS.length > 0) {
        ctx.waitUntil(executeUserListCommand(env, ADMIN_IDS[0]));
      }
    }

    const meta = await BroadcastQueue.getMeta(env);
    if (meta.active && Date.now() >= meta.expiresAt) {
      const workerOrigin = env.WORKER_URL ? String(env.WORKER_URL).replace(/\/$/, '') : null;
      ctx.waitUntil(executeBroadcastNow(env, workerOrigin));
    }
  }
};
