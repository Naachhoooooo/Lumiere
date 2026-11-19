# 🎬 Lumiere Bot

High-throughput Telegram Broadcast & Audience Telemetry Engine.
Collects posts from a source channel/group, queues them with a smart drift window, and mass-forwards them to approved subscribers — with built-in reaction telemetry, two-way micro-pulse check-ins, and a full admin control panel inside Telegram.

**Two hosting options:**

| | ☁️ Cloudflare Workers | 💻 Local (wrangler dev) |
|---|---|---|
| Cost | Free (CF free tier) | Free |
| Uptime | 24/7 serverless | While your computer is on |
| DB | Cloudflare D1 (remote) | Cloudflare D1 (remote) |
| Cron | Native CF triggers | `wrangler dev --test-scheduled` |
| Public URL | Auto (`.workers.dev`) | Needs ngrok / CF Tunnel |
| Deploy | `wrangler deploy` | `wrangler dev` |

---

## 📁 Core Files

```
lumiere-bot/
├── index.js          # Worker entry point — fetch webhook + scheduled cron
├── broadcaster.js    # Wave-based subrequest dispatcher (30-subrequest ceiling, relay chain)
├── config.js         # Pacing config, getCreds(), IST formatter, helpers
├── database.js       # D1 storage engine — users, queue, telemetry, review cards
├── handlers.js       # Telegram update router — admin panel, callbacks, source posts
├── telegram.js       # Telegram Bot API HTTP wrapper
├── ui.js             # Inline keyboards & subscriber approval cards
└── wrangler.toml     # Cloudflare Worker config (name, entry point, compat date)
```

---

## ⚙️ Prerequisites (Both Options)

### 1. Telegram Bot
- Create a bot via [@BotFather](https://t.me/BotFather) → copy the **Bot Token**
- Enable these in BotFather for your bot:
  - `Allow Groups` → ✅
  - `Group Privacy` → off (so it can read group messages)

### 2. Get Your IDs
- **Admin Telegram ID** — send a message to [@userinfobot](https://t.me/userinfobot)
- **Source Channel/Group ID** — forward a message from it to [@userinfobot](https://t.me/userinfobot)

### 3. Node.js & Wrangler
```bash
# Install Node.js (v18+) if not already installed: https://nodejs.org
node -v

# Install wrangler globally
npm install -g wrangler
```

### 4. Cloudflare Account
- Free account at [cloudflare.com](https://cloudflare.com)
- Log in via CLI:
```bash
wrangler login
```

### 5. Create the D1 Database (one-time)
```bash
# Create the database
wrangler d1 create lumiere-db

# Note the database_id from the output — you'll need it for wrangler.toml
```

Then apply the schema (copy schema.sql from this repo's git history, or run manually):
```bash
wrangler d1 execute lumiere-db --remote --file=./schema.sql
```

> **Already have a DB?** Skip this. Just note your existing `database_id` from the Cloudflare dashboard (Storage & Databases → D1 → lumiere-db → Settings).

---

## ☁️ Option A: Cloudflare Workers (Production)

### Step 1 — Configure `wrangler.toml`

Your current `wrangler.toml` is intentionally minimal. All secrets live in the Cloudflare dashboard. No changes needed unless you're setting up fresh — in that case add the D1 binding:

```toml
name = "lumiere-bot"
main = "index.js"
compatibility_date = "2024-09-23"

[[d1_databases]]
binding = "DB"
database_name = "lumiere-db"
database_id = "YOUR_D1_UUID_HERE"
```

> Run `wrangler d1 info lumiere-db` to get the UUID.

### Step 2 — Set Environment Variables in Cloudflare Dashboard

Go to **Workers & Pages → lumiere-bot → Settings → Variables and Secrets**:

| Name | Type | Value |
|---|---|---|
| `BOT_TOKEN` | Secret | Your Telegram bot token from BotFather |
| `ADMIN_IDS` | Variable | Comma-separated Telegram user IDs e.g. `123456,789012` |
| `SOURCE_ID` | Variable | Channel or supergroup ID e.g. `-1001234567890` |
| `WORKER_URL` | Variable | `https://lumiere-bot.YOUR-SUBDOMAIN.workers.dev` |

### Step 3 — Set Cron Triggers in Cloudflare Dashboard

Go to **Settings → Trigger events → Cron triggers → Add**:

| Expression | Purpose |
|---|---|
| `* * * * *` | Broadcast dispatcher (every minute) |
| `0 0 1 * *` | Monthly subscriber list report |

### Step 4 — Deploy

```bash
cd lumiere-bot
wrangler deploy
```

Output confirms:
```
Deployed lumiere-bot triggers
  https://lumiere-bot.YOUR-SUBDOMAIN.workers.dev
  schedule: * * * * *
  schedule: 0 0 1 * *
```

### Step 5 — Register Telegram Webhook

Open in your browser (replace values):
```
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://lumiere-bot.YOUR-SUBDOMAIN.workers.dev
```

Verify it's registered:
```
https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo
```

You should see `"url": "https://lumiere-bot..."` and `"pending_update_count": 0`.

### Future Deployments

Every `wrangler deploy` (or `git push` if you connect Cloudflare's native Git integration via Settings → Builds → Connect) will update the live worker.

---

## 💻 Option B: Local Hosting (wrangler dev)

This runs the full worker runtime on your machine using Cloudflare's local simulator, connecting to your **real remote D1 database**.

> **Why not pure Node.js?** The codebase uses Cloudflare Workers APIs (`env.DB`, `fetch` handler, `scheduled` handler). `wrangler dev` is the correct local runtime for this.

### Step 1 — Clone & Enter the Project

```bash
git clone https://github.com/Naachhoooooo/Lumiere.git
cd Lumiere
```

### Step 2 — Configure `wrangler.toml` for Local Dev

Add the D1 binding so wrangler can connect to your remote DB:

```toml
name = "lumiere-bot"
main = "index.js"
compatibility_date = "2024-09-23"

[[d1_databases]]
binding = "DB"
database_name = "lumiere-db"
database_id = "YOUR_D1_UUID_HERE"
```

### Step 3 — Create a Local `.dev.vars` File

This file holds your secrets for local development (never commit this):

```
BOT_TOKEN=your_bot_token_here
ADMIN_IDS=123456789,987654321
SOURCE_ID=-1001234567890
WORKER_URL=https://your-ngrok-url.ngrok-free.app
```

> `.dev.vars` is loaded automatically by `wrangler dev`. Add it to `.gitignore`.

### Step 4 — Start a Public Tunnel (Telegram needs HTTPS)

Telegram can only send webhook updates to a public HTTPS URL. Use one of:

**Option 1 — ngrok (easiest)**
```bash
# Install: https://ngrok.com/download
ngrok http 8787
# Copy the https:// URL shown e.g. https://abc123.ngrok-free.app
```

**Option 2 — Cloudflare Tunnel (free, no account limits)**
```bash
# Install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel --url http://localhost:8787
# Copy the https://... URL shown
```

Update `WORKER_URL` in `.dev.vars` with this URL.

### Step 5 — Start the Local Worker

```bash
# Connect to your REAL remote D1 database (recommended — same data as production)
wrangler dev --remote

# OR use a local in-memory D1 copy (isolated, no production data)
wrangler dev
```

The worker starts at `http://localhost:8787`.

### Step 6 — Register Telegram Webhook

Point Telegram at your tunnel URL:
```
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://YOUR-NGROK-URL.ngrok-free.app
```

### Step 7 — Test Cron Triggers Locally

`wrangler dev` doesn't fire crons automatically. Trigger them manually:
```bash
# In a second terminal, while wrangler dev is running:
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

### Stopping Local Dev

When you stop `wrangler dev`, re-point the webhook back to your Cloudflare Worker:
```
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://lumiere-bot.YOUR-SUBDOMAIN.workers.dev
```

---

## 🗄️ Database Schema (Reference)

If you need to recreate the DB from scratch, here are the tables:

| Table | Purpose |
|---|---|
| `subscribers` | User vault — status, deliveries, premium flag, timestamps |
| `telemetry_events` | Reactions, pulse prompts, block churn events |
| `review_cards` | Maps pending subscribers to admin review messages |
| `queue_state` | Singleton broadcast session state (cursor, wave stats, lock) |
| `queue_items` | Pending messages waiting for broadcast |
| `source_config` | Cached source channel/group metadata |
| `broadcast_log` | Historical shipment records |

Apply schema:
```bash
wrangler d1 execute lumiere-db --remote --file=./schema.sql
```

---

## 🏗️ Architecture

```
Telegram Update (POST /)
        │
        ▼
   index.js (fetch handler)
        │
        ├─ /internal-chain ──► broadcaster.js (relay chain wave)
        │
        ├─ message_reaction ──► handlers.js › handleMessageReaction
        ├─ my_chat_member   ──► handlers.js › handleBotChatMemberUpdate
        ├─ callback_query   ──► handlers.js › handleCallbackQuery
        ├─ channel_post     ──► handlers.js › handleSourcePost
        └─ message          ──► handlers.js › handleMessage / handleSourcePost

Cron (* * * * *)
        │
        ▼
   index.js (scheduled handler)
        └─► broadcaster.js › executeBroadcastNow
                └─► D1 (queue_state, queue_items, subscribers)
                └─► telegram.js › copyOrForwardMessages (batch waves)
                └─► /internal-chain (self-relay for large subscriber lists)
```

---

## 📋 Admin Commands (in Telegram)

Send these to your bot from your admin account:

| Command | Description |
|---|---|
| `/start` | Show admin control panel |
| `/users` | Full subscriber list with stats |

The inline keyboard panel shows live queue status, subscriber counts, and broadcast controls.

---

## 🔧 Tuning (`config.js`)

| Constant | Default | Description |
|---|---|---|
| `BASE_WINDOW_MS` | 5 min | Initial collection window before broadcast |
| `DRIFT_STEP_MS` | 5 min | Extension per new file received |
| `MAX_DRIFTS` | 3 | Max extensions (5m + 3×5m = 20m ceiling) |
| `USER_CONCURRENCY` | 20 | Parallel subscribers per dispatch batch |
| `PULSE_DELIVERY_STEP` | 25 | Send micro-pulse check-in every N deliveries |
| `MAX_PULSES_PER_WAVE` | 3 | Hard cap to protect 50-subrequest limit |
| `MAX_SUBREQUEST_BUDGET_PER_WAVE` | 30 | Subrequests per wave (CF free tier: 50 total) |
