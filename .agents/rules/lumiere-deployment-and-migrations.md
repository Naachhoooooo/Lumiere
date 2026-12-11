---
trigger: model_decision
description: Checklist for Lumiere Cloudflare Workers deployments, D1 migrations, Durable Object class migrations, and v11-to-v12.1 upgrades.
---

# Lumiere Deployment & Migration Checklist

Apply this checklist whenever modifying `wrangler.jsonc`, `migrations/`, `src/do/schema.ts`, or helping deploy/upgrade Lumiere on Cloudflare Workers:

1. **Verify existing Cloudflare Worker identity before deploying:**
   - Confirm `wrangler.jsonc` `"name"` matches the live Worker name (`lumiere`).
   - Confirm `d1_databases[0].database_id` is the real UUID from `npx wrangler d1 info lumiere-db` (never `"YOUR_D1_DATABASE_ID"`).
   - Keep `"keep_vars": true` if `ADMIN_IDS` / `SOURCE_ID` are managed in the Cloudflare Dashboard instead of `wrangler.jsonc` `"vars"`.

2. **Durable Object migration safety:**
   - First deployment introducing `BroadcastCoordinator` on an existing Worker uses `"tag": "v1"` with `"new_sqlite_classes": ["BroadcastCoordinator"]`.
   - Never rename or reuse an already-applied migration tag. Future DO changes must append `"v2"`, etc.

3. **D1 migration order:**
   - Always apply `npm run db:migrate:remote` **before** `wrangler deploy` so new indexes and tables exist before new Worker code executes.
   - Never drop legacy v11 tables (`queue_state`, `queue_items`) until rollback is no longer needed.

4. **Secrets & Webhook cutover:**
   - Confirm `BOT_TOKEN` and `WEBHOOK_SECRET` are set as Wrangler/Dashboard **Secrets** (never in `vars`).
   - Verify `WEBHOOK_SECRET` matches `^[A-Za-z0-9_-]{1,256}$`.
   - After deploying, run `npm run webhook:set` and `npm run webhook:info` to confirm `secret_token` and `allowed_updates` (`message`, `channel_post`, `callback_query`, `my_chat_member`, `message_reaction`) are active.
