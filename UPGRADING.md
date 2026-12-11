# Zero-Downtime Upgrade Guide (v11 → v12.1)

For upgrading an existing live **Lumiere** deployment on Cloudflare Workers Free Tier (`lumiere` + `lumiere-db`) without losing subscribers or broadcast logs:

## 1. Confirm Worker & D1 Binding
In [wrangler.jsonc](wrangler.jsonc):
- Confirm `"name"` matches your live Worker (`lumiere`).
- Confirm `d1_databases[0].database_id` matches `npx wrangler d1 info lumiere-db`.
- Keep `"keep_vars": true` so Dashboard-managed `ADMIN_IDS` and `SOURCE_ID` are preserved on deploy.

## 2. Back Up & Apply Non-Destructive D1 Migration
```bash
npx wrangler d1 export lumiere-db --remote --output=./pre-v12-backup.sql
npm install
npm run types
npm run typecheck
npm test
npm run db:migrate:remote
```
The migration adds v12.1 performance indexes (`idx_subscribers_status_id`, `idx_subscribers_username_nocase`, `idx_telemetry_type_time`, `idx_telemetry_created_at`, `idx_broadcast_log_completed_at`) without altering or deleting any live subscribers or history.

## 3. Configure `WEBHOOK_SECRET`
Generate a Telegram-compatible secret (`A-Z`, `a-z`, `0-9`, `_`, `-` only):
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Set it as an encrypted secret in **Workers & Pages → lumiere → Settings → Variables and Secrets** (or via CLI):
```bash
npx wrangler secret put WEBHOOK_SECRET
```
Confirm your runtime variables/secrets on Cloudflare:

| Name | Type | Description |
| :--- | :--- | :--- |
| `BOT_TOKEN` | Secret | Telegram BotFather token |
| `WEBHOOK_SECRET` | Secret | 64-char hex secret generated above |
| `ADMIN_IDS` | Variable | Comma-separated moderator Telegram user IDs |
| `SOURCE_ID` | Variable | Source channel/group chat ID (`-100...`) |

## 4. Deploy & Register the Authenticated Webhook
```bash
npx wrangler deploy
```
Copy `.dev.vars.example` → `.dev.vars`, fill in `BOT_TOKEN`, `WORKER_URL`, and `WEBHOOK_SECRET`, then run:
```bash
npm run webhook:set
npm run webhook:info
```

## 5. GitHub CI/CD (Cloudflare Workers Builds)
In **Workers & Pages → lumiere → Settings → Builds**:
- **Production branch:** `main`
- **Build command:** `npm ci && npm run types && npm run typecheck && npm test`
- **Deploy command:** `npx wrangler d1 migrations apply lumiere-db --remote && npx wrangler deploy`
