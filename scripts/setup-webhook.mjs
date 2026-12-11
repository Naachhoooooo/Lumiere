#!/usr/bin/env node
// ============================================================================
// LUMIERE V12.1 — SECURE TELEGRAM WEBHOOK MANAGER (Zero Dependencies)
// ============================================================================
// Usage:
//   npm run webhook:set     # Registers webhook with secret_token + allowed_updates
//   npm run webhook:info    # Inspects active Telegram webhook status
//   npm run webhook:delete  # Removes webhook (keeps pending updates)

import fs from 'node:fs';
import path from 'node:path';

function loadDevVars() {
  const devVarsPath = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(devVarsPath)) return {};
  const vars = {};
  const lines = fs.readFileSync(devVarsPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    vars[key] = val;
  }
  return vars;
}

const fileVars = loadDevVars();
const env = (key) => (process.env[key] || fileVars[key] || '').trim();

const BOT_TOKEN = env('BOT_TOKEN');
const WORKER_URL = env('WORKER_URL').replace(/\/$/, '');
const WEBHOOK_SECRET = env('WEBHOOK_SECRET');

const ALLOWED_UPDATES = [
  'message',
  'channel_post',
  'callback_query',
  'my_chat_member',
  'message_reaction',
];

async function tgCall(method, payload = undefined) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: payload ? 'POST' : 'GET',
    headers: payload ? { 'Content-Type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  return res.json();
}

async function main() {
  const action = process.argv[2] || 'info';
  if (!BOT_TOKEN) {
    console.error('Error: BOT_TOKEN must be set in environment or .dev.vars');
    process.exit(1);
  }

  if (action === 'info') {
    const data = await tgCall('getWebhookInfo');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (action === 'delete') {
    const data = await tgCall('deleteWebhook', { drop_pending_updates: false });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (action === 'set') {
    if (!WORKER_URL || !WEBHOOK_SECRET) {
      console.error('Error: WORKER_URL and WEBHOOK_SECRET must be set in environment or .dev.vars');
      process.exit(1);
    }
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET)) {
      console.error(
        'Error: WEBHOOK_SECRET may only contain A-Z, a-z, 0-9, _ and - (Telegram requirement).'
      );
      process.exit(1);
    }

    const webhookUrl = `${WORKER_URL}/webhook`;
    const data = await tgCall('setWebhook', {
      url: webhookUrl,
      secret_token: WEBHOOK_SECRET,
      max_connections: 20,
      allowed_updates: ALLOWED_UPDATES,
    });
    console.log(`Registered webhook -> ${webhookUrl}`);
    console.log(`Enabled updates   -> ${ALLOWED_UPDATES.join(', ')}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  console.error(`Unknown command "${action}". Use: set | info | delete`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
