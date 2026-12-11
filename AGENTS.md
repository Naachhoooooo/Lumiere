---
description: Production engineering rules, Cloudflare Free Tier invariants, Durable Object safety, and Telegram/D1 rules for the Lumiere codebase.
---

# Lumiere Codebase Rules

Lumiere is a serverless Telegram media-distribution Worker running on the **Cloudflare Workers Free Tier** using **Cloudflare D1** (system of record) and a **SQLite-backed Durable Object** (`BroadcastCoordinator`) with **Alarms**.

Every change in this repository must preserve the Free Tier budgets, security boundaries, and zero-duplicate-delivery guarantees below.

---

## 1. Cloudflare Workers Free Tier Invariants

- **Subrequest budget (50 / invocation):**
  - Never exceed 50 `fetch()` + D1 subrequests in a single Worker or Durable Object invocation.
  - Broadcast waves (`processSingleWave`) must dynamically cap `copyMessages` calls so `D1 queries + admin notifications + Telegram copyMessages <= 45` (leaving safety headroom under 50).
  - Never send per-user D1 writes during a wave or webhook fan-out; batch D1 statements with `env.DB.batch([...])`.
- **Simultaneous connections (6 / isolate):**
  - Keep outbound worker pool concurrency (`CONFIG.USER_CONCURRENCY`) at `<= 5`.
- **CPU budget (10 ms / invocation) & Memory (128 MB):**
  - Offload heavy aggregations (like top-3 reaction emojis) to D1 SQLite queries (`json_each`, `GROUP BY`).
  - Bound backup dumps (`CONFIG.MAX_BACKUP_ROWS_PER_TABLE`) and pending list previews (`CONFIG.MAX_PENDING_PREVIEW`).
  - Never buffer unbounded external HTTP responses.
- **D1 write hygiene (100k rows written / day) & Zero idle cron:**
  - Keep `recordApprovedUserActivity` debounced (`ACTIVITY_DEBOUNCE_MS`).
  - Steady-state reads (`ensureSourceSynced`, DO cold boot via `PRAGMA user_version`) must perform **zero writes** when nothing changed.
  - Never reintroduce a per-minute cron polling loop; broadcast timing must use Durable Object Alarms (`setAlarm`).

---

## 2. Configuration, Types & Observability

- **`wrangler.jsonc` is the source of truth:**
  - Keep `compatibility_date` current (`>= 2026-08-04` includes `nodejs_compat`).
  - Keep `observability.enabled = true`, `observability.logs.enabled = true`, and `observability.traces.enabled = true` (with explicit `head_sampling_rate`).
  - Keep `"keep_vars": true` while Dashboard-managed plaintext variables (`ADMIN_IDS`, `SOURCE_ID`) may exist, so `wrangler deploy` never wipes them.
  - Never commit real `BOT_TOKEN`, `WEBHOOK_SECRET`, or `.dev.vars` to version control. Secrets must live in Wrangler Secrets (`wrangler secret put`) or Dashboard Secrets.
- **Generated `Env` types:**
  - Never hand-duplicate Wrangler bindings in `Env`. Run `npm run types` (`wrangler types`) after changing `wrangler.jsonc` bindings so `worker-configuration.d.ts` stays in sync.
  - Extend `Cloudflare.Env` via declaration merging (or a minimal helper type) only for runtime secrets/vars not declared in `wrangler.jsonc`.
- **Structured JSON logging:**
  - Emit structured JSON logs (`console.log(JSON.stringify({...}))`, `console.warn(JSON.stringify({...}))`, `console.error(JSON.stringify({...}))`) — never log `BOT_TOKEN`, `WEBHOOK_SECRET`, or raw secret headers.

---

## 3. Durable Object (`BroadcastCoordinator`) & Alarm Rules

- **Constructor & storage initialization:**
  - Only run schema checks (`ensureDoSchema`) inside `ctx.blockConcurrencyWhile(...)` in the constructor. Never hold `blockConcurrencyWhile()` across `fetch()` or D1 calls.
  - Keep `CURRENT_DO_SCHEMA_VERSION` monotonic via `PRAGMA user_version`. Any new DO SQLite table or column must bump `CURRENT_DO_SCHEMA_VERSION` and include an idempotent migration path.
- **Idempotent wave execution (Zero Duplicate Delivery):**
  - Never call `copyMessages` and then leave `cursor_subscriber_id` / `retry_queue` un-updated if a downstream D1 write fails.
  - Persist wave cursor advancement, retry updates, and pending D1 delivery/block stats atomically in DO SQLite (`this.ctx.storage.transactionSync(...)`) **immediately** after the wave's HTTP calls complete, then flush pending D1 commits before scheduling the next wave or completing the job.
- **Async I/O re-entrancy guards:**
  - Because `await fetch(...)` inside a DO yields the input gate to other RPC calls (such as `/abort` or `/cancel`), always re-read current job/queue status from DO SQLite after any `await` before mutating `retry_queue`, `queue_meta`, or scheduling alarms.
- **Single-alarm multiplexing:**
  - Every mutation that affects queue expiry or active jobs must route through `scheduleNextAlarm()` so the earlier of queue expiry and wave dispatch always wins (`ctx.storage.setAlarm` overwrites any previous alarm).

---

## 4. Security, Authorization & Telegram Bot API Rules

- **Webhook authentication:**
  - Verify `X-Telegram-Bot-Api-Secret-Token` using `timingSafeStringEqual()` (SHA-256 + `crypto.subtle.timingSafeEqual`) **before** parsing `request.json()`.
  - Fail closed (`500` if `WEBHOOK_SECRET` is unset; `403` on mismatch).
  - Return `400` on malformed JSON, `500` on unexpected transient runtime errors (so Telegram retries), and `200` on handled updates.
- **Authorization:**
  - Always check `ADMIN_IDS.includes(userId)` server-side on every admin command and every admin callback (`adm_*`, `rm_*`, `queue_*`). Never trust `callback_data` alone.
  - For group/supergroup sources (`update.message`), only enqueue posts sent by an active `ADMIN_IDS` member or anonymous group admin (`sender_chat.id === chat.id`). Ignore non-admin chatter and bot messages.
  - Block `REJECTED` users from re-submitting `req_access` via stale inline buttons, and enforce request cooldowns.
  - Protect `ADMIN_IDS` from deletion via `/remove`.
- **Input & Output hygiene:**
  - Validate numeric IDs parsed from callback payloads with `Number.isSafeInteger(id) && id > 0`.
  - Escape all user-controlled and chat-controlled strings (`first_name`, `last_name`, `username`, `chat.title`, Telegram error descriptions) with `escapeHtml()` before sending HTML messages.
  - Use parameterized `.bind(...)` for every D1 query and `sql.exec(..., ...params)` for every DO SQLite query.

---

## 5. D1 Schema, Migrations & Backups

- **Non-destructive migrations only:**
  - New migrations in `migrations/` must use `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` and preserve existing v11/v12 subscriber data.
- **Schema & backup parity:**
  - Whenever `migrations/*.sql` changes, update `buildD1BackupSql()` and `Repository.getBackupTables()` in lockstep so monthly `.sql` backups remain 100% restorable into an empty D1 database.
  - Never emit `BEGIN TRANSACTION` or `COMMIT` in D1 backup `.sql` output (incompatible with `wrangler d1 execute --file`).

---

## 6. Required Verification Before Merge / Deploy

Run these checks after any code or config change:
1. `npm run types` (if `wrangler.jsonc` changed)
2. `npm run typecheck`
3. `npm test`
4. `npx wrangler deploy --dry-run` (validates bundling, DO exports, and config schema)
