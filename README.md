# Lumiere Bot 🎬

High-throughput Telegram Broadcast & Audience Telemetry Engine deployed serverless on **Cloudflare Workers (Free Tier)** with **Cloudflare D1**.

---

## 🚀 Automated Deployment with GitHub Actions

This repository is preconfigured for continuous deployment via GitHub Actions. Every push to the `main` branch automatically deploys to Cloudflare Workers in ~20 seconds at **$0 cost**.

### Step 1: Update `wrangler.toml`

Edit [`wrangler.toml`](./wrangler.toml) with your details:
* `database_id`: Your Cloudflare D1 Database UUID (`wrangler d1 info lumiere-db` or from the Cloudflare Dashboard).
* `ADMIN_IDS`: Comma-separated Telegram User IDs for the bot moderators.
* `SOURCE_ID`: The channel or supergroup ID where posts originate.
* `WORKER_URL`: Your worker origin (e.g., `https://lumiere-bot.<your-subdomain>.workers.dev`).

### Step 2: Configure GitHub Repository Secrets

In your private GitHub repository, navigate to:
**Settings** → **Secrets and variables** → **Actions** → **New repository secret**

Add the following three secrets:

| Secret Name | Description | Where to find |
| :--- | :--- | :--- |
| `CLOUDFLARE_API_TOKEN` | API Token with *Edit Cloudflare Workers* template | Cloudflare Dashboard → My Profile → API Tokens |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare Account ID | Cloudflare Dashboard → Workers & Pages → Overview (right sidebar) |
| `BOT_TOKEN` | Telegram Bot Token from `@BotFather` | Telegram `@BotFather` |

### Step 3: Initialize Git and Push to GitHub

Run these commands in PowerShell or Terminal:

```bash
git init -b main
git add .
git commit -m "feat: initial commit of modular lumiere bot"
git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO_NAME>.git
git push -u origin main
```

---

## 🗄️ Database Initialization (One-time)

If you haven't created the D1 database yet:

```bash
# 1. Create the database
npx wrangler d1 create lumiere-db

# 2. Apply the schema
npx wrangler d1 execute lumiere-db --remote --file=./schema.sql
```

---

## ⚙️ Architecture

* **[`index.js`](./index.js)**: Worker entry point (`fetch` webhook dispatcher & `scheduled` cron tasks)
* **[`broadcaster.js`](./broadcaster.js)**: Wave-based subrequest dispatcher (30-subrequest ceiling, auto-relay chain)
* **[`config.js`](./config.js)**: Dynamic pacing, queue thresholds, micro-pulse parameters
* **[`database.js`](./database.js)**: D1 storage engine, review cards, telemetry logging, queue manager
* **[`handlers.js`](./handlers.js)**: Telegram update router, admin control panel, callback interactions
* **[`telegram.js`](./telegram.js)**: Telegram Bot API HTTP wrapper
* **[`ui.js`](./ui.js)**: Dynamic inline keyboards & subscriber approval cards

