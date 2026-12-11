<div align="center">

# 🎬 Lumiere

**A serverless Telegram media-distribution bot that runs entirely on Cloudflare's free tier.**

Post once in a source channel. Lumiere batches it, waits for stragglers, and delivers it to every approved subscriber, with rate-limit-aware pacing and no servers to run.

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![D1](https://img.shields.io/badge/Cloudflare-D1-F38020?logo=cloudflare&logoColor=white)
![Durable Objects](https://img.shields.io/badge/Durable%20Objects-SQLite-F38020?logo=cloudflare&logoColor=white)
![Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
![Version](https://img.shields.io/badge/version-12.1.0-blue)

</div>

---

## Overview

Lumiere is a private content-distribution node. A moderator posts media to a **source channel or group** (or forwards/uploads files directly to the bot in DM); Lumiere collects posts into a short batching window, freezes them into an immutable job, and copies them to every **approved** subscriber using Telegram's bulk `copyMessages` API.

It is built for the Cloudflare Workers **free plan**: zero runtime dependencies, no polling loop, and no idle cron. Dispatch is driven by exact-time Durable Object alarms.

## Features

| | |
|---|---|
| **Smart batching window** | A 5-minute collection window auto-extends as new posts arrive, up to a 20-minute hard ceiling. Admins can also extend it manually or dispatch immediately. |
| **Direct-forward broadcasts** | Admins can forward or upload media directly to the bot in private chat to open a broadcast queue without posting to the source channel first. |
| **Album-aware chunking** | Messages are split into chunks of up to 100 IDs per `copyMessages` call, and media albums (`media_group_id`) are never split across chunks. |
| **Immutable job snapshots** | Posts that arrive mid-broadcast open a fresh window instead of altering a running job. |
| **Idempotent wave commits** | Wave cursor advancement, retry checkpoints, and pending D1 stats commit atomically in DO SQLite before flushing to D1, preventing duplicate deliveries on alarm retries. |
| **429-safe delivery** | On a Telegram rate limit, the exact `{user, next chunk}` checkpoint is saved and an alarm is rescheduled. Nothing blocks on `sleep()`, and no subscriber is skipped. |
| **Adaptive pacing** | Waves are paced to ~22 msg/s, under Telegram's ~30 msg/s limit, with a 5-socket worker pool under Cloudflare's 6-connection cap. |
| **Moderated onboarding** | Users request access, and any admin can approve or reject from an inline card. The transition is atomic, so two admins tapping at once can't double-process. |
| **Safe `/remove`** | Two-step removal by numeric ID or `@username`, with duplicate-handle disambiguation, protection for admins, and an audit-trail event. |
| **Analytics** | `/insights` shows reach, engagement, reactions, churn and rejoins. `/userlist` shows a directory summary. |
| **Monthly report + backup** | On the 1st of each month at 10:00 IST, a cron sends all admins an executive report plus a restorable D1 `.sql` backup, and prunes telemetry older than 90 days. |

## Architecture

```mermaid
flowchart LR
    TG[Telegram] -- "webhook + secret token" --> W[Worker<br/>fetch handler]
    W --> R{Router}
    R -- "source post" --> DO[(BroadcastCoordinator<br/>SQLite Durable Object)]
    R -- "admin / user / callback" --> D1[(D1<br/>subscribers, telemetry, logs)]
    DO -- "alarm: one wave at a time" --> TGAPI[Telegram Bot API<br/>copyMessages]
    DO -- "cursor + outcomes" --> D1
    CRON[Cron<br/>1st of month] --> REP[Monthly report<br/>+ .sql backup] --> D1
    REP --> TGAPI
```

**Why this split?**
- **D1** is the system of record: subscribers, telemetry, broadcast history. The `(status, id)` index gives $O(\log N)$ keyset pagination for broadcast waves.
- **A single SQLite Durable Object** owns the live queue, frozen jobs, retry checkpoints, pending D1 wave commits, and alarms, so there is exactly one writer and no race on queue state.
- **Alarms replace cron polling.** The Worker only wakes up when there is something to send.

### Broadcast lifecycle

1. A post lands in the source chat → `enqueuePost` opens (or extends) the collection window.
2. The window expires, or an admin runs `/broadcast_now` → the queue is **frozen** into a job with album-aware chunks.
3. Each alarm processes **one wave**: it dynamically caps `copyMessages` calls against the remaining subrequest budget (under the free-tier limit of 50) and splits oversized (>40 chunk) batches across waves seamlessly.
4. Cursor advancement, retry checkpoints, and pending D1 stats are committed synchronously in DO SQLite, then flushed to D1 in a single batch.
5. When no work is left, the job completes, is logged, and every admin gets a summary.

## Tech stack

- **Runtime:** Cloudflare Workers (TypeScript, `strict`, `noUncheckedIndexedAccess`)
- **Storage:** Cloudflare D1 + SQLite-backed Durable Objects
- **Scheduling:** Durable Object alarms + one monthly Cron Trigger
- **Observability:** Structured JSON logs + Cloudflare Workers Logs & Traces
- **Dependencies:** Zero runtime dependencies (`wrangler`, `typescript` as dev tooling)

## Project structure

```
Lumiere/
├── migrations/                  # D1 schema + indexes (idempotent, non-destructive)
├── scripts/
│   ├── run-tests.mjs            # Fast esbuild + node:test runner
│   └── setup-webhook.mjs        # set / inspect / delete the Telegram webhook
├── src/
│   ├── index.ts                 # Worker entry: health probe, authed webhook, cron
│   ├── config.ts                # tuning constants, structured logger, IST helpers
│   ├── env.ts                   # CloudFlare.Env augmentation + credential parser
│   ├── do/
│   │   ├── broadcaster.ts       # BroadcastCoordinator: queue, jobs, alarms, waves
│   │   ├── chunker.ts           # album-aware 100-message chunking
│   │   └── schema.ts            # DO SQLite schema (zero-write cold start)
│   ├── db/repository.ts         # all D1 access (indexed, batched)
│   ├── handlers/                # router, admin, callbacks, user, telemetry, report
│   └── telegram/                # Bot API client + UI builders
├── tests/lumiere.test.ts        # Unit tests (chunker, auth, SQL backup, config)
├── UPGRADING.md                 # Zero-downtime v11 → v12.1 upgrade guide
└── wrangler.jsonc
```

## Getting started

### Prerequisites
- A Cloudflare account (free plan is enough)
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- Node.js 20+ and `npm`

### 1. Install

```bash
git clone https://github.com/Naachhoooooo/Lumiere.git
cd Lumiere
npm install
```

### 2. Create or link the database

For a fresh setup:
```bash
npx wrangler d1 create lumiere-db
```
Copy your database UUID into `d1_databases[0].database_id` in [wrangler.jsonc](wrangler.jsonc), then apply the schema:
```bash
npm run db:migrate:remote
```
*(Upgrading an existing Lumiere deployment? See [UPGRADING.md](UPGRADING.md).)*

### 3. Configure secrets and variables

| Name | Kind | Description |
|---|---|---|
| `BOT_TOKEN` | Secret | Token from BotFather |
| `WEBHOOK_SECRET` | Secret | Random string, `A-Z a-z 0-9 _ -` only (Telegram requirement) |
| `ADMIN_IDS` | Variable | Comma-separated Telegram user IDs of moderators |
| `SOURCE_ID` | Variable | Chat ID of the source channel or group (e.g. `-1001234567890`) |

```bash
# generate a webhook secret
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
```

For local development, copy `.dev.vars.example` to `.dev.vars` (git-ignored) and fill it in.

### 4. Verify, deploy, and register the webhook

```bash
npm run types
npm run typecheck
npm test
npm run deploy
npm run webhook:set    # registers /webhook with secret_token
npm run webhook:info   # verify
```

Add the bot as an **admin** of your source channel (or group) so it can read and copy posts.

## Admin commands

| Command | Action |
|---|---|
| `/start`, `/help` | Control panel and linked-source info |
| `/status` | Pending queue and live job progress |
| `/broadcast_now` | Freeze the queue and dispatch immediately |
| `/cancel` | Clear the pending (not yet frozen) queue |
| `/abort` | Halt running or queued jobs and clear retries |
| `/insights` | Audience and engagement analytics |
| `/userlist` | Subscriber directory and pending requests |
| `/remove <id \| @username>` | Two-step confirmed subscriber removal |
| `/config [<id> \| clear]` | Set or clear the optional sharing group/channel destination |
| `/reload` | Re-sync source channel info and admin list |

## Free-tier design notes

| Constraint | How Lumiere stays within it |
|---|---|
| 50 subrequests per invocation | Waves dynamically cap `copyMessages` calls (`<= 45 - overhead`); D1 writes are batched into one call per wave |
| 6 simultaneous connections | Worker pool of 5 |
| D1: 100k rows written/day | Activity writes are debounced to 1 per user per 5 minutes; telemetry is pruned monthly |
| 10 ms CPU per invocation | Webhook work is I/O-bound; analytics run as single SQL batches |
| No idle cron burn | One monthly cron; broadcast timing uses Durable Object alarms |

## Security

- **Authenticated webhook:** every request must carry `X-Telegram-Bot-Api-Secret-Token`, verified in constant time (SHA-256 digests plus `timingSafeEqual`) **before** the body is parsed.
- **Fail-closed & retry-safe:** returns `500` if `WEBHOOK_SECRET` is unset, `403` on secret mismatch, `400` on malformed JSON, and `500` on transient processing errors so Telegram retries.
- **Server-side authorization:** admin commands and admin callbacks are checked against `ADMIN_IDS` on every call; group-source posts are restricted to `ADMIN_IDS` or anonymous group admins.
- **Request abuse protection:** `REJECTED` users are blocked from re-tapping stale request buttons, and repeat requests enforce a cooldown.
- **Parameterised SQL:** all D1 queries use `.bind()` and DO SQLite uses positional parameters.
- **Output escaping:** user-controlled names and handles are HTML-escaped before being sent to Telegram.
- **Minimal health endpoint:** `GET /health` returns only the service name and version.
- **Secrets stay out of the repo:** `.dev.vars` is git-ignored and credentials are never logged.

## Backups and restore

The monthly cron sends an `.sql` dump (subscribers, source config, review cards, broadcast log) to every admin. To restore:

```bash
npx wrangler d1 execute lumiere-db --remote --file=./lumiere-backup-YYYY-MM.sql
```

> ⚠️ Backups contain subscriber IDs, names and usernames. Store them securely and handle them in line with the privacy laws that apply to you.

## Roadmap

- [x] Return non-2xx on transient webhook failures so Telegram retries
- [x] Idempotency guard to prevent duplicate delivery if a wave commit fails
- [x] Cool-down on repeated access requests and block rejected re-taps
- [x] Restrict group-source enqueueing to admin senders
- [x] Unit tests for chunker, webhook auth, IST windows, and SQL backup builder
- [ ] Integration tests with `@cloudflare/vitest-plugin`
- [ ] Encrypted backups

## License

[MIT](LICENSE)
