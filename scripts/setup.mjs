#!/usr/bin/env node
// ============================================================================
// LUMIERE V12.2 — GUIDED SELF-HOSTING SETUP WIZARD (Zero Dependencies)
// ============================================================================
// Usage:
//   npm run setup           # Interactive end-to-end Cloudflare + Telegram setup
//   npm run setup -- --help # Show usage instructions

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const ROOT = process.cwd();
const WRANGLER_PATH = path.resolve(ROOT, 'wrangler.jsonc');
const DEV_VARS_PATH = path.resolve(ROOT, '.dev.vars');
const DB_NAME = 'lumiere-db';
const NPX_CMD = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const NPM_CMD = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function printHelp() {
  console.log(`
Lumiere v12.2 — Guided Self-Hosting Setup Wizard

Usage:
  npm run setup

What this wizard does:
  1. Verifies your Cloudflare Wrangler login (runs \`wrangler login\` if needed)
  2. Creates or links your \`${DB_NAME}\` D1 database and updates wrangler.jsonc
  3. Applies remote D1 schema migrations
  4. Prompts for BOT_TOKEN, ADMIN_IDS, SOURCE_ID, and generates WEBHOOK_SECRET
  5. Uploads BOT_TOKEN and WEBHOOK_SECRET as encrypted Cloudflare secrets
  6. Typechecks and deploys Lumiere with your ADMIN_IDS and SOURCE_ID variables
  7. Writes git-ignored .dev.vars locally and registers your Telegram webhook
  8. Verifies GET /health on your live Worker URL
`);
}

function loadExistingDevVars() {
  if (!fs.existsSync(DEV_VARS_PATH)) return {};
  const vars = {};
  const lines = fs.readFileSync(DEV_VARS_PATH, 'utf8').split(/\r?\n/);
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

function runCmd(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    input: options.stdinText,
  });
  return res;
}

function maskSecret(secret) {
  if (!secret || secret.length < 10) return '***';
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

function upsertDatabaseIdInWrangler(databaseId) {
  if (!fs.existsSync(WRANGLER_PATH)) {
    throw new Error('wrangler.jsonc not found in project root.');
  }
  const content = fs.readFileSync(WRANGLER_PATH, 'utf8');

  if (/"database_id"\s*:\s*"[^"]*"/.test(content)) {
    const updated = content.replace(
      /"database_id"\s*:\s*"[^"]*"/,
      `"database_id": "${databaseId}"`
    );
    fs.writeFileSync(WRANGLER_PATH, updated, 'utf8');
    return;
  }

  const dbNamePattern = /("database_name"\s*:\s*"[^"]*",?)/;
  if (!dbNamePattern.test(content)) {
    throw new Error('Could not locate "database_name" inside wrangler.jsonc.');
  }

  const updated = content.replace(
    dbNamePattern,
    `$1\n      "database_id": "${databaseId}",`
  );
  fs.writeFileSync(WRANGLER_PATH, updated, 'utf8');
}

function findOrCreateD1Database() {
  console.log(`\n[2/7] Checking Cloudflare D1 database "${DB_NAME}"...`);
  const listRes = runCmd(NPX_CMD, ['wrangler', 'd1', 'list', '--json'], { capture: true });

  if (listRes.status === 0 && listRes.stdout) {
    try {
      const dbs = JSON.parse(listRes.stdout);
      if (Array.isArray(dbs)) {
        const existing = dbs.find((db) => db && db.name === DB_NAME && db.uuid);
        if (existing) {
          console.log(`Found existing D1 database "${DB_NAME}" (${existing.uuid}).`);
          return String(existing.uuid);
        }
      }
    } catch {
      // Fall through to creation if JSON parsing fails
    }
  }

  console.log(`Creating new Cloudflare D1 database "${DB_NAME}"...`);
  const createRes = runCmd(NPX_CMD, ['wrangler', 'd1', 'create', DB_NAME], { capture: true });
  const combined = `${createRes.stdout || ''}\n${createRes.stderr || ''}`;
  if (createRes.status !== 0) {
    console.error(combined.trim());
    throw new Error(`Failed to create D1 database "${DB_NAME}".`);
  }

  const uuidMatch =
    combined.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i) ||
    combined.match(/database_id\s*=\s*"([0-9a-f-]{36})"/i) ||
    combined.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);

  if (!uuidMatch || !uuidMatch[1]) {
    console.error(combined.trim());
    throw new Error('D1 database created, but could not extract database_id UUID automatically.');
  }

  console.log(`Created D1 database "${DB_NAME}" (${uuidMatch[1]}).`);
  return uuidMatch[1];
}

function putCloudflareSecret(name, value) {
  const res = runCmd(NPX_CMD, ['wrangler', 'secret', 'put', name], {
    capture: true,
    stdinText: `${value}\n`,
  });
  if (res.status !== 0) {
    console.error((res.stderr || res.stdout || '').trim());
    throw new Error(`Failed to upload Cloudflare secret ${name}.`);
  }
}

async function promptValidated(rl, label, defaultValue, validator, errorHint) {
  while (true) {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const raw = (await rl.question(`${label}${suffix}: `)).trim();
    const val = raw || defaultValue || '';
    if (validator(val)) return val;
    console.log(`  Invalid value. ${errorHint}`);
  }
}

function writeDevVars({ botToken, webhookSecret, adminIds, sourceId, workerUrl }) {
  const lines = [
    '# Generated by `npm run setup` (git-ignored — never commit this file)',
    `BOT_TOKEN=${botToken}`,
    `WEBHOOK_SECRET=${webhookSecret}`,
    `ADMIN_IDS=${adminIds}`,
    `SOURCE_ID=${sourceId}`,
    `WORKER_URL=${workerUrl}`,
    '',
  ];
  fs.writeFileSync(DEV_VARS_PATH, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  console.log('============================================================');
  console.log(' Lumiere v12.2 — Guided Cloudflare Workers Self-Host Setup');
  console.log('============================================================');

  const rl = readline.createInterface({ input, output });
  try {
    // 1. Cloudflare Auth
    console.log('\n[1/7] Checking Cloudflare Wrangler authentication...');
    const whoami = runCmd(NPX_CMD, ['wrangler', 'whoami'], { capture: true });
    if (whoami.status !== 0) {
      console.log('Not logged in to Cloudflare. Launching `npx wrangler login`...');
      const login = runCmd(NPX_CMD, ['wrangler', 'login']);
      if (login.status !== 0) {
        throw new Error('Cloudflare login was not completed.');
      }
    } else {
      console.log('Authenticated with Cloudflare.');
    }

    // 2. D1 Database Provisioning & Binding
    const databaseId = findOrCreateD1Database();
    upsertDatabaseIdInWrangler(databaseId);
    console.log('Updated wrangler.jsonc with your D1 database_id.');

    // 3. Apply Remote Migrations
    console.log('\n[3/7] Applying D1 schema migrations remotely...');
    const migrateRes = runCmd(NPX_CMD, [
      'wrangler',
      'd1',
      'migrations',
      'apply',
      DB_NAME,
      '--remote',
    ]);
    if (migrateRes.status !== 0) {
      throw new Error('Failed to apply remote D1 migrations.');
    }

    // 4. Collect Bot & Moderator Credentials
    console.log('\n[4/7] Configure Telegram bot credentials & moderators');
    const existing = loadExistingDevVars();

    const botToken = await promptValidated(
      rl,
      'Telegram BOT_TOKEN (from @BotFather)',
      existing.BOT_TOKEN || '',
      (v) => /^\d+:[A-Za-z0-9_-]{20,}$/.test(v),
      'Expected format like 1234567890:AA... from @BotFather.'
    );

    const suggestedSecret =
      existing.WEBHOOK_SECRET && /^[A-Za-z0-9_-]{16,256}$/.test(existing.WEBHOOK_SECRET)
        ? existing.WEBHOOK_SECRET
        : crypto.randomBytes(32).toString('hex');

    const webhookSecret = await promptValidated(
      rl,
      'WEBHOOK_SECRET (press Enter to use generated 64-char secret)',
      suggestedSecret,
      (v) => /^[A-Za-z0-9_-]{1,256}$/.test(v),
      'Telegram allows only A-Z, a-z, 0-9, _ and - (1 to 256 chars).'
    );

    const adminIds = await promptValidated(
      rl,
      'ADMIN_IDS (comma-separated Telegram numeric user IDs)',
      existing.ADMIN_IDS || '',
      (v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .every((id) => /^\d{5,20}$/.test(id)) && v.split(',').some((s) => s.trim().length > 0),
      'Enter one or more positive numeric Telegram user IDs separated by commas (e.g. 123456789).'
    );

    const sourceId = await promptValidated(
      rl,
      'SOURCE_ID (source channel/group chat ID, e.g. -1001234567890)',
      existing.SOURCE_ID || '',
      (v) => /^-\d{5,20}$/.test(v),
      'Channel and group chat IDs must be negative integers (typically starting with -100).'
    );

    // 5. Typecheck & Deploy Worker
    console.log('\n[5/7] Running TypeScript verification & deploying Worker...');
    const tcRes = runCmd(NPM_CMD, ['run', 'typecheck']);
    if (tcRes.status !== 0) {
      throw new Error('TypeScript check failed.');
    }

    const deployRes = runCmd(
      NPX_CMD,
      [
        'wrangler',
        'deploy',
        '--var',
        `ADMIN_IDS:${adminIds}`,
        '--var',
        `SOURCE_ID:${sourceId}`,
      ],
      { capture: true }
    );
    const deployOutput = `${deployRes.stdout || ''}\n${deployRes.stderr || ''}`;
    process.stdout.write(deployOutput);
    if (deployRes.status !== 0) {
      throw new Error('Worker deployment failed.');
    }

    const detectedUrlMatch = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
    const detectedUrl = detectedUrlMatch ? detectedUrlMatch[0] : existing.WORKER_URL || '';

    const workerUrl = (
      await promptValidated(
        rl,
        'Deployed Worker URL (used for Telegram webhook)',
        detectedUrl,
        (v) => /^https:\/\/[a-z0-9.-]+/i.test(v),
        'Must be a valid https:// URL (e.g. https://lumiere.your-subdomain.workers.dev).'
      )
    ).replace(/\/$/, '');

    // 6. Upload Encrypted Secrets
    console.log('\n[6/7] Uploading encrypted Cloudflare secrets (BOT_TOKEN, WEBHOOK_SECRET)...');
    putCloudflareSecret('BOT_TOKEN', botToken);
    putCloudflareSecret('WEBHOOK_SECRET', webhookSecret);
    console.log(
      `Uploaded BOT_TOKEN (${maskSecret(botToken)}) and WEBHOOK_SECRET (${maskSecret(webhookSecret)}).`
    );

    // 7. Write .dev.vars & Register Telegram Webhook
    console.log('\n[7/7] Writing local .dev.vars and registering Telegram webhook...');
    writeDevVars({ botToken, webhookSecret, adminIds, sourceId, workerUrl });

    const webhookRes = runCmd(process.execPath, ['scripts/setup-webhook.mjs', 'set']);
    if (webhookRes.status !== 0) {
      throw new Error('Failed to register Telegram webhook.');
    }

    try {
      const healthRes = await fetch(`${workerUrl}/health`);
      const healthText = await healthRes.text();
      console.log(`\nHealth check (${healthRes.status}): ${healthText}`);
    } catch (err) {
      console.warn(
        `\nWarning: Could not reach ${workerUrl}/health right away (${err instanceof Error ? err.message : String(err)}).`
      );
    }

    console.log('\n============================================================');
    console.log(' Setup complete!');
    console.log(' Next steps:');
    console.log('   1. Add your bot as an administrator in your Source channel/group.');
    console.log('   2. Open your bot in Telegram DM and send /start.');
    console.log('   3. Tap "Mirror Settings" to optionally link a Mirror group/channel.');
    console.log('============================================================\n');
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\nSetup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
