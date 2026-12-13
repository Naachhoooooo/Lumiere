<div align="center">

# 🎬 Lumiere

**A serverless Telegram media-distribution bot built for the Cloudflare Workers Free Tier.**

Post once in a source channel (or forward media in DM). Lumiere batches stragglers, chunks albums cleanly, mirrors to an optional destination group or channel, and delivers reliably to up to 1,000 approved subscribers—with zero servers and zero runtime dependencies.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Naachhoooooo/Lumiere)

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)
![Durable Objects](https://img.shields.io/badge/Durable%20Objects-SQLite-F38020?logo=cloudflare&logoColor=white)
![Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
![Version](https://img.shields.io/badge/version-12.2.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)

</div>

---

## Overview

Lumiere is a self-hosted Telegram content-distribution node. A moderator posts media to a **source channel or group** (or forwards/uploads files directly to the bot in private DM); Lumiere collects posts into an auto-extending batching window, freezes them into an immutable job, and delivers them to every **approved** subscriber (plus an optional **Mirror Destination** group or channel) via Telegram's bulk `copyMessages` API.

Everything runs on **Cloudflare Workers Free Tier** (D1 + SQLite-backed Durable Objects + Alarms)—no VPS, no Redis, no polling loop, and zero idle cron burn.

---

## Features

| Feature | Details |
| :--- | :--- |
| **Smart batching window** | 5-minute collection window auto-extends as new posts arrive (up to a 20-minute hard cap). Moderators can extend manually or dispatch immediately via `/broadcast_now`. |
| **Direct-forward broadcasts** | Moderators can forward or upload media directly to the bot in private DM to open a broadcast queue without posting to the source channel first. |
| **Album-aware chunking** | Automatically splits batches of any size (including 100–200+ message drops) into `copyMessages` calls of up to 100 IDs without ever breaking media albums (`media_group_id`). |
| **Heavy-batch adaptive pacing** | Uses balanced AIMD rate tuning (auto-backs off on Telegram `429`, recovers smoothly on clean waves), dynamic `copyMessages` timeouts (12s–25s), single-user wave caps on 150+ item drops, and 100-user D1 prefetching + write coalescing. |
| **Inline Mirror Destination** | Automatically mirrors broadcasts to one optional group or channel alongside subscribers, with isolated mirror `429` cooldowns so a rate-limited group/channel never stalls subscriber waves. |
| **Effortless destination linking** | Pure inline **Select Destination** picker with auto-linking on join, already-joined group linking via **Add to Group** or in-group `/mirror` (confirmed privately in DM), throttled passive discovery, `/mirror @username` or `<chat_id>`, and non-blocking post-permission warnings. |
| **1,000-member capacity guard** | Atomic 1,000-approved-member ceiling with live visual capacity bars across access request cards, `/userbase`, `/insights`, and monthly reports. |
| **Idempotent wave commits** | Cursor advancement, retry checkpoints, and pending D1 stats commit atomically in DO SQLite before flushing to D1—preventing duplicate sends on alarm retries. |
| **Moderated onboarding & safe `/remove`** | Atomic inline Approve/Reject cards (race-safe across multiple admins) and two-step confirmed `/remove` by ID or `@username` with moderator protection and audit logs. |
| **Analytics & monthly `.sql` backups** | `/insights` and `/userbase` live telemetry plus a monthly cron (1st of month, 10:00 IST) delivering an executive summary and restorable D1 `.sql` dump to all admins while pruning telemetry older than 90 days. |

---

## Quick Start (Self-Hosting on Your Own Cloudflare Account)

### Prerequisites

1. A free [Cloudflare](https://dash.cloudflare.com/sign-up) account (Workers Free Tier is sufficient).
2. A Telegram bot token from [@BotFather](https://t.me/BotFather).
3. Your Telegram user ID and source channel/group ID (see [Finding Your Telegram IDs](#finding-your-telegram-ids) below).

---

### Option A: One-Click Deploy to Cloudflare (Recommended for Beginners)

Click the button below to fork Lumiere into your GitHub account and deploy it directly to Cloudflare Workers. Because `wrangler.jsonc` omits `database_id`, Cloudflare automatically provisions a fresh `lumiere-db` D1 database and applies all migrations for you.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Naachhoooooo/Lumiere)

After Cloudflare finishes deploying your Worker:

1. **Generate a `WEBHOOK_SECRET`** (letters, numbers, `_`, and `-` only):
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Add your 4 settings in Cloudflare Dashboard** (`Workers & Pages -> lumiere -> Settings -> Variables and Secrets`):

   | Name | Type | Example / Description |
   | :--- | :--- | :--- |
   | `BOT_TOKEN` | **Secret** | Token from `@BotFather` (`1234567890:AA...`) |
   | `WEBHOOK_SECRET` | **Secret** | 64-char hex string generated above |
   | `ADMIN_IDS` | **Plaintext Variable** | Comma-separated moderator Telegram user IDs (`123456789`) |
   | `SOURCE_ID` | **Plaintext Variable** | Source channel or group ID (`-1001234567890`) |

3. **Register your Telegram webhook** (replace `<BOT_TOKEN>`, `<WORKER_URL>`, and `<WEBHOOK_SECRET>`):
   ```bash
   curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{
       "url": "<WORKER_URL>/webhook",
       "secret_token": "<WEBHOOK_SECRET>",
       "max_connections": 20,
       "allowed_updates": ["message","channel_post","callback_query","my_chat_member","message_reaction"]
     }'
   ```
4. **Add your bot as an administrator** of your source channel (or group), then send `/start` to your bot in private DM.

---

### Option B: Guided CLI Setup Wizard (Fastest Terminal Setup)

Requires **Node.js 20+** and `npm`:

```bash
git clone https://github.com/Naachhoooooo/Lumiere.git
cd Lumiere
npm install
npm run setup
```

The interactive zero-dependency wizard handles everything for you:
- Logs in to Cloudflare Wrangler (`wrangler whoami` / `wrangler login`)
- Creates (or links an existing) `lumiere-db` D1 database and writes its UUID into your local `wrangler.jsonc`
- Applies all D1 migrations remotely
- Auto-generates `WEBHOOK_SECRET` and validates `BOT_TOKEN`, `ADMIN_IDS`, and `SOURCE_ID`
- Uploads encrypted secrets, deploys the Worker, registers the Telegram webhook, and checks `GET /health`

<details>
<summary><strong>Option C: Manual CLI Setup (Step-by-Step)</strong></summary>

```bash
# 1. Clone and install dev tooling
git clone https://github.com/Naachhoooooo/Lumiere.git
cd Lumiere
npm install

# 2. Authenticate with Cloudflare & create D1 database
npx wrangler login
npx wrangler d1 create lumiere-db
# Copy the printed database_id into wrangler.jsonc under d1_databases[0]

# 3. Apply D1 migrations remotely
npm run db:migrate:remote

# 4. Generate a webhook secret and upload Cloudflare secrets
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET

# 5. Typecheck, test, and deploy with ADMIN_IDS & SOURCE_ID
npm run check
npx wrangler deploy --var ADMIN_IDS:123456789 --var SOURCE_ID:-1001234567890

# 6. Configure local .dev.vars (git-ignored) and register the webhook
cp .dev.vars.example .dev.vars
# Fill BOT_TOKEN, WEBHOOK_SECRET, ADMIN_IDS, SOURCE_ID, WORKER_URL in .dev.vars
npm run webhook:set
npm run webhook:info
```

*(Upgrading an existing Lumiere instance? See [UPGRADING.md](UPGRADING.md).)*

</details>

---

## Finding Your Telegram IDs

- **`BOT_TOKEN`**: Message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the HTTP API token.
- **`ADMIN_IDS`**: Message [@userinfobot](https://t.me/userinfobot) (or [@RawDataBot](https://t.me/RawDataBot)) to see your numeric user ID (e.g. `5973373192`). Separate multiple moderators with commas: `111111111,222222222`.
- **`SOURCE_ID`**: Forward any message from your source channel/group to [@RawDataBot](https://t.me/RawDataBot) and copy `forward_from_chat.id` (channels and supergroups always start with `-100`, e.g. `-1001234567890`). Make sure your bot is added to that source chat as an administrator.

---

## Admin Commands & Mirror Settings

| Command | Action |
| :--- | :--- |
| `/start`, `/help` | Open the inline Admin Control Panel and source summary |
| `/status` | Inspect pending broadcast queue and live wave progress |
| `/broadcast_now` | Freeze the current queue and start dispatch immediately |
| `/cancel` | Clear the pending (not yet frozen) queue |
| `/abort` | Halt active/queued broadcast jobs and clear pending retries |
| `/mirror` *(or `/config`)* | Open Mirror Settings & delivery diagnostics |
| `/mirror <chat_id \| @username>` | Link a mirror group or channel by ID, `@username`, or `t.me/username` |
| `/mirror` *(inside an existing group)* | Auto-link that group privately in your DM (posts zero messages in the group) |
| `/mirror pause` / `/mirror resume` | Pause or resume mirroring without unlinking |
| `/mirror clear` | Remove the configured mirror destination |
| `/userbase` | View subscriber counts, capacity bar, and pending requests |
| `/insights` | Audience reach, reactions, churn, and mirror delivery analytics |
| `/remove <id \| @username>` | Two-step confirmed subscriber removal |
| `/reload` | Re-sync source metadata and verify moderator reachability |

### Linking a Mirror Group or Channel
Open **Mirror Settings -> Select Destination** in DM:
- **New group or channel**: Tap **Add to Group** or **Add to Channel**—Lumiere auto-links it as soon as the bot joins.
- **Already-joined group (even if you are not a group admin)**: Tap **Add to Group** and pick the group, or send `/mirror` inside the group—Lumiere auto-links it and confirms privately in your DM.
- **Already-joined channel**: Either send `/mirror @channelusername` / `/mirror -100...` in DM, or wait for the next post in that channel (Lumiere passively records non-source channels with 30-minute write throttling so they appear in **Select Destination**).
- **Permission warnings**: On every link action, Lumiere checks whether the bot has posting/sending rights and displays a clear non-blocking warning if permissions are missing.

---

## Architecture

```mermaid
flowchart LR
    TG[Telegram] -- "webhook + secret token" --> W[Worker<br/>fetch handler]
    W --> R{Router}
    R -- "source post / direct forward" --> DO[(BroadcastCoordinator<br/>SQLite Durable Object)]
    R -- "admin / user / mirror / callback" --> D1[(Cloudflare D1<br/>subscribers, telemetry, logs)]
    DO -- "alarm: paced wave" --> TGAPI[Telegram Bot API<br/>copyMessages]
    DO -- "prefetched reads + coalesced writes" --> D1
    CRON[Cron<br/>1st of month] --> REP[Monthly report<br/>+ .sql backup] --> D1
    REP --> TGAPI
```

### Why This Architecture Scales on Free Tier

| Cloudflare Free Tier Limit | How Lumiere Stays Safely Within It (1,000 Members, 100–200 Msg Batches) |
| :--- | :--- |
| **50 subrequests / invocation** | Dynamically caps `copyMessages` calls per wave (`<= 46 - overhead`) with single-user pacing on 150+ item batches. |
| **6 simultaneous connections** | Bounded 5-socket worker pool. |
| **100k D1 rows written / day** | Subscriber prefetching (100 IDs/query), coalesced D1 wave commits, 5-min user activity debounce, and 30-min throttled passive chat tracking (~95% fewer D1 calls). |
| **100k Worker & DO requests / day** | Exact-millisecond Durable Object alarms replace idle polling; even two 100–200 message drops/day to 1,000 members use <5% of daily quotas. |
| **Telegram `429` limits** | Balanced AIMD pacing (10–24 msg/s) for subscribers plus isolated `mirror_retry_after_at` cooldowns so a throttled mirror group/channel never stalls subscriber delivery. |

---

## Local Development

```bash
cp .dev.vars.example .dev.vars   # fill in your test bot credentials
npm run db:migrate:local         # apply migrations to local Miniflare D1
npm run check                    # generate types, strict typecheck, run 32 unit tests
npm run dev                      # start local Worker on http://localhost:3000
```

---

## Security

- **Fail-closed webhook authentication**: Every `POST /webhook` request requires `X-Telegram-Bot-Api-Secret-Token`, verified in constant time (SHA-256 + `timingSafeEqual`) before JSON parsing.
- **Strict server-side authorization**: Every admin command, inline callback, group mirror trigger, and group-source post is checked against `ADMIN_IDS`.
- **Parameterized SQL & HTML escaping**: All D1 and DO SQLite queries use bound parameters; user-supplied names and handles are HTML-escaped before rendering.
- **Secrets stay out of git**: `.dev.vars` and `.sql` dumps are git-ignored; `wrangler.jsonc` ships with zero personal IDs or credentials.

See [SECURITY.md](SECURITY.md) for responsible vulnerability disclosure.

---

## Backups & Restore

On the 1st of every month at 10:00 IST (04:30 UTC), Lumiere sends every moderator an executive summary and a restorable D1 `.sql` dump (`subscribers`, `source_config`, `sharing_destination`, `known_chats`, `review_cards`, `broadcast_log`).

To restore a backup into D1:

```bash
npx wrangler d1 execute lumiere-db --remote --file=./lumiere-backup-YYYY-MM.sql
```

> Backups contain subscriber Telegram IDs, display names, and usernames. Store them securely and handle them in compliance with applicable privacy laws.

---

## Contributing

Contributions, bug reports, and feature ideas are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[MIT](LICENSE)
