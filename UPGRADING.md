# Zero-Downtime Upgrade Guide (v11 → v12.1 → v12.2)

For upgrading an existing live **Lumiere** deployment on Cloudflare Workers Free Tier (`lumiere` + `lumiere-db`) without losing subscribers, mirror settings, or broadcast history:

## 1. Confirm Worker & D1 Binding
In [wrangler.jsonc](wrangler.jsonc):
- Confirm `"name"` matches your live Worker (`lumiere`).
- Upstream `wrangler.jsonc` omits `database_id` so new self-hosters can auto-provision D1 via one-click deploy. For your existing live deployment, bind your existing `lumiere-db` UUID (find it with `npx wrangler d1 info lumiere-db` or run `npm run setup` to link it automatically).
- Keep `"keep_vars": true` so Dashboard-managed `ADMIN_IDS` and `SOURCE_ID` are preserved on deploy.

## 2. Back Up & Apply Non-Destructive D1 Migrations
```bash
npx wrangler d1 export lumiere-db --remote --output=./pre-upgrade-backup.sql
npm install
npm run check
npm run db:migrate:remote
```

Migrations are strictly idempotent and non-destructive:
- **v12.1 (`0002_v12_1_indexes.sql`)**: Adds composite keyset and telemetry indexes.
- **v12.2 (`0003_sharing_destination.sql`, `0004_known_chats.sql`)**: Adds Mirror Destination delivery tracking and the inline selector's `known_chats` table.
- **Durable Object SQLite (v4)**: Automatically self-upgrades on first alarm/request after deploy—no manual step required.

## 3. Confirm Secrets & Variables
Verify these 4 entries in **Workers & Pages → lumiere → Settings → Variables and Secrets**:

| Name | Type | Description |
| :--- | :--- | :--- |
| `BOT_TOKEN` | Secret | Telegram BotFather token |
| `WEBHOOK_SECRET` | Secret | 64-char hex secret (`A-Z`, `a-z`, `0-9`, `_`, `-` only) |
| `ADMIN_IDS` | Variable | Comma-separated moderator Telegram user IDs |
| `SOURCE_ID` | Variable | Source channel/group chat ID (`-100...`) |

If upgrading from v11 and you haven't set `WEBHOOK_SECRET` yet:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npx wrangler secret put WEBHOOK_SECRET
```

## 4. Deploy & Verify Webhook
```bash
npm run deploy
```

Ensure your Telegram webhook has `my_chat_member` and `message_reaction` enabled (required for Mirror Destination auto-linking and reaction analytics):
```bash
npm run webhook:set
npm run webhook:info
```

## 5. GitHub CI/CD (Cloudflare Workers Builds)
In **Workers & Pages → lumiere → Settings → Builds**:
- **Production branch:** `main`
- **Build command:** `npm ci && npm run check`
- **Deploy command:** `npx wrangler d1 migrations apply lumiere-db --remote && npx wrangler deploy`
