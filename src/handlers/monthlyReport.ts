// ============================================================================
// LUMIERE V12.1 — MONTHLY EXECUTIVE REPORT & RESTORABLE D1 .SQL BACKUP
// ============================================================================

import {
  VERSION,
  escapeHtml,
  getFormattedIST,
  getPreviousMonthWindowIST,
  logEvent,
} from '../config';
import { getCreds, type Env } from '../env';
import {
  Repository,
  type BackupTableDump,
  type MonthlyReportData,
} from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import { buildCapacityProgressLine, formatMirrorHealthLabel } from '../telegram/ui';

/**
 * Escapes a JS value into a strictly valid SQLite literal.
 * Strips NUL bytes and escapes single quotes cleanly.
 */
export function toSqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  if (typeof val === 'boolean') {
    return val ? '1' : '0';
  }
  const str = String(val).replace(/\0/g, '').replace(/'/g, "''");
  return `'${str}'`;
}

function appendInsertStatements(
  lines: string[],
  table: string,
  columns: readonly string[],
  rows: Array<Record<string, unknown>>
): void {
  if (rows.length === 0) return;
  const colList = columns.join(', ');
  for (const row of rows) {
    const vals = columns.map((c) => toSqlLiteral(row[c])).join(', ');
    lines.push(`INSERT OR REPLACE INTO ${table} (${colList}) VALUES (${vals});`);
  }
}

/**
 * Generates a Cloudflare D1-compatible .sql dump:
 *  - NO BEGIN TRANSACTION / COMMIT (required by `wrangler d1 execute --file`)
 *  - Schema DDL emitted before data (restores cleanly into a brand-new DB)
 *  - Single-row INSERT OR REPLACE statements (always well below D1's 100 KB statement limit)
 *  - Excludes disposable telemetry_events table
 */
export function buildD1BackupSql(
  dump: BackupTableDump,
  monthLabel: string,
  generatedAtMs: number
): string {
  const lines: string[] = [
    `-- ============================================================================`,
    `-- Lumiere v${VERSION} — Automated D1 Database Backup (${monthLabel})`,
    `-- Generated: ${getFormattedIST(new Date(generatedAtMs))}`,
    `-- Restore:   npx wrangler d1 execute lumiere-db --remote --file=./lumiere-backup.sql`,
    `-- Note:      Intentionally omits BEGIN/COMMIT for Cloudflare D1 --file compatibility.`,
    `-- ============================================================================`,
    ``,
    `CREATE TABLE IF NOT EXISTS subscribers (`,
    `  id INTEGER PRIMARY KEY,`,
    `  first_name TEXT,`,
    `  last_name TEXT,`,
    `  username TEXT,`,
    `  status TEXT NOT NULL DEFAULT 'PENDING',`,
    `  is_premium INTEGER DEFAULT 0,`,
    `  total_deliveries INTEGER DEFAULT 0,`,
    `  total_interactions INTEGER DEFAULT 0,`,
    `  last_active_at INTEGER,`,
    `  last_delivered_at INTEGER,`,
    `  requested_at INTEGER,`,
    `  approved_at INTEGER,`,
    `  rejected_at INTEGER,`,
    `  blocked_at INTEGER,`,
    `  reviewed_by_id INTEGER,`,
    `  reviewed_by_name TEXT,`,
    `  reviewed_by_user TEXT,`,
    `  updated_at INTEGER`,
    `);`,
    `CREATE INDEX IF NOT EXISTS idx_subscribers_status_id ON subscribers (status, id);`,
    `CREATE INDEX IF NOT EXISTS idx_subscribers_username_nocase ON subscribers (username COLLATE NOCASE);`,
    ``,
    `CREATE TABLE IF NOT EXISTS telemetry_events (`,
    `  id INTEGER PRIMARY KEY AUTOINCREMENT,`,
    `  user_id INTEGER NOT NULL,`,
    `  event_type TEXT NOT NULL,`,
    `  broadcast_id INTEGER DEFAULT 0,`,
    `  metadata TEXT,`,
    `  created_at INTEGER NOT NULL`,
    `);`,
    `CREATE INDEX IF NOT EXISTS idx_telemetry_type_time ON telemetry_events (event_type, created_at);`,
    `CREATE INDEX IF NOT EXISTS idx_telemetry_created_at ON telemetry_events (created_at);`,
    ``,
    `CREATE TABLE IF NOT EXISTS review_cards (`,
    `  subscriber_id INTEGER NOT NULL,`,
    `  admin_id INTEGER NOT NULL,`,
    `  message_id INTEGER NOT NULL,`,
    `  PRIMARY KEY (subscriber_id, admin_id)`,
    `);`,
    ``,
    `CREATE TABLE IF NOT EXISTS source_config (`,
    `  id INTEGER PRIMARY KEY DEFAULT 1,`,
    `  source_id TEXT DEFAULT '',`,
    `  source_title TEXT DEFAULT 'Source',`,
    `  source_type TEXT DEFAULT 'unknown',`,
    `  synced_at INTEGER DEFAULT 0`,
    `);`,
    ``,
    `CREATE TABLE IF NOT EXISTS sharing_destination (`,
    `  id INTEGER PRIMARY KEY CHECK (id = 1),`,
    `  chat_id TEXT NOT NULL DEFAULT '',`,
    `  chat_title TEXT NOT NULL DEFAULT '',`,
    `  chat_type TEXT NOT NULL DEFAULT 'unknown',`,
    `  chat_username TEXT NOT NULL DEFAULT '',`,
    `  configured_by_id INTEGER DEFAULT 0,`,
    `  updated_at INTEGER NOT NULL DEFAULT 0,`,
    `  is_enabled INTEGER NOT NULL DEFAULT 1,`,
    `  total_broadcasts INTEGER NOT NULL DEFAULT 0,`,
    `  total_items_delivered INTEGER NOT NULL DEFAULT 0,`,
    `  total_failures INTEGER NOT NULL DEFAULT 0,`,
    `  last_delivery_status TEXT NOT NULL DEFAULT '',`,
    `  last_delivery_items INTEGER NOT NULL DEFAULT 0,`,
    `  last_delivery_expected INTEGER NOT NULL DEFAULT 0,`,
    `  last_delivery_at INTEGER NOT NULL DEFAULT 0,`,
    `  last_error TEXT NOT NULL DEFAULT ''`,
    `);`,
    `CREATE TABLE IF NOT EXISTS known_chats (`,
    `  chat_id TEXT PRIMARY KEY,`,
    `  chat_title TEXT NOT NULL DEFAULT '',`,
    `  chat_type TEXT NOT NULL DEFAULT 'unknown',`,
    `  chat_username TEXT NOT NULL DEFAULT '',`,
    `  updated_at INTEGER NOT NULL DEFAULT 0`,
    `);`,
    `CREATE INDEX IF NOT EXISTS idx_known_chats_updated_at ON known_chats (updated_at DESC);`,
    ``,
    `CREATE TABLE IF NOT EXISTS broadcast_log (`,
    `  id INTEGER PRIMARY KEY AUTOINCREMENT,`,
    `  source_id TEXT NOT NULL,`,
    `  source_title TEXT,`,
    `  item_count INTEGER DEFAULT 0,`,
    `  subscriber_count INTEGER DEFAULT 0,`,
    `  reached_subscribers INTEGER NOT NULL DEFAULT 0,`,
    `  delivered_count INTEGER DEFAULT 0,`,
    `  failed_count INTEGER DEFAULT 0,`,
    `  blocked_count INTEGER DEFAULT 0,`,
    `  elapsed REAL DEFAULT 0,`,
    `  completed_at INTEGER NOT NULL,`,
    `  mirror_chat_id TEXT NOT NULL DEFAULT '',`,
    `  mirror_chat_title TEXT NOT NULL DEFAULT '',`,
    `  mirror_status TEXT NOT NULL DEFAULT 'NONE',`,
    `  mirror_delivered_count INTEGER NOT NULL DEFAULT 0,`,
    `  mirror_failed_count INTEGER NOT NULL DEFAULT 0,`,
    `  mirror_error TEXT NOT NULL DEFAULT ''`,
    `);`,
    `CREATE INDEX IF NOT EXISTS idx_broadcast_log_completed_at ON broadcast_log (completed_at);`,
    ``,
  ];

  appendInsertStatements(
    lines,
    'subscribers',
    [
      'id', 'first_name', 'last_name', 'username', 'status', 'is_premium',
      'total_deliveries', 'total_interactions', 'last_active_at', 'last_delivered_at',
      'requested_at', 'approved_at', 'rejected_at', 'blocked_at',
      'reviewed_by_id', 'reviewed_by_name', 'reviewed_by_user', 'updated_at',
    ],
    dump.subscribers
  );

  appendInsertStatements(
    lines,
    'source_config',
    ['id', 'source_id', 'source_title', 'source_type', 'synced_at'],
    dump.sourceConfig
  );

  appendInsertStatements(
    lines,
    'sharing_destination',
    [
      'id', 'chat_id', 'chat_title', 'chat_type', 'chat_username', 'configured_by_id', 'updated_at',
      'is_enabled', 'total_broadcasts', 'total_items_delivered', 'total_failures',
      'last_delivery_status', 'last_delivery_items', 'last_delivery_expected',
      'last_delivery_at', 'last_error',
    ],
    dump.sharingDestination
  );

  appendInsertStatements(
    lines,
    'known_chats',
    ['chat_id', 'chat_title', 'chat_type', 'chat_username', 'updated_at'],
    dump.knownChats || []
  );

  appendInsertStatements(
    lines,
    'review_cards',
    ['subscriber_id', 'admin_id', 'message_id'],
    dump.reviewCards
  );

  appendInsertStatements(
    lines,
    'broadcast_log',
    [
      'id', 'source_id', 'source_title', 'item_count', 'subscriber_count', 'reached_subscribers',
      'delivered_count', 'failed_count', 'blocked_count', 'elapsed', 'completed_at',
      'mirror_chat_id', 'mirror_chat_title', 'mirror_status',
      'mirror_delivered_count', 'mirror_failed_count', 'mirror_error',
    ],
    dump.broadcastLog
  );

  lines.push('');
  return lines.join('\n');
}

export function buildMonthlyReportMessage(
  monthLabel: string,
  data: MonthlyReportData,
  prunedTelemetryCount: number,
  backupFilename: string
): string {
  const approvedBase = data.approvedActive || 1;
  const premiumPct = ((data.premiumCount / approvedBase) * 100).toFixed(1);
  const avgSpeedSec = (data.avgElapsedMs / 1000).toFixed(1);

  const latestDropLine = data.latestDrop
    ? `${getFormattedIST(new Date(data.latestDrop.completedAt))} (${data.latestDrop.itemCount} items)`
    : 'None';

  const topReactionsLine =
    data.topReactions.length > 0
      ? data.topReactions.map((r) => `${escapeHtml(r.emoji)} ${r.count}`).join(' · ')
      : 'None';

  const mirrorAttempted =
    data.mirrorBatchesDelivered + data.mirrorBatchesPartial + data.mirrorBatchesFailed;
  const mirrorSuccessRate =
    mirrorAttempted > 0
      ? `${((data.mirrorBatchesDelivered / mirrorAttempted) * 100).toFixed(1)}%`
      : '—';

  const hasMirrorActivity = mirrorAttempted > 0 || data.mirrorBatchesPaused > 0;
  let mirrorSection = '';
  if (data.mirrorDestination || hasMirrorActivity) {
    const destLine = data.mirrorDestination
      ? `• 🎯 <b>Destination:</b> <code>${escapeHtml(data.mirrorDestination.chatTitle)}</code> (${data.mirrorDestination.isEnabled ? 'Active' : 'Paused'} · ${formatMirrorHealthLabel(data.mirrorDestination)})\n`
      : '';
    mirrorSection =
      `\n\n🪞 <b>Mirror Delivery</b>\n` +
      destLine +
      `• ✅ <b>Mirrored Drops:</b> ${data.mirrorBatchesDelivered} delivered` +
      (data.mirrorBatchesPartial > 0 ? ` · ${data.mirrorBatchesPartial} partial` : '') +
      (data.mirrorBatchesFailed > 0 ? ` · ${data.mirrorBatchesFailed} failed` : '') +
      (data.mirrorBatchesPaused > 0 ? ` · ${data.mirrorBatchesPaused} paused` : '') +
      `\n` +
      `• 📦 <b>Items Mirrored:</b> ${data.mirrorItemsDelivered.toLocaleString()} (Success Rate: ${mirrorSuccessRate})`;
  }

  return (
    `📅 <b>Lumiere Monthly Report — ${escapeHtml(monthLabel)}</b>\n\n` +
    `👥 <b>Audience</b>\n` +
    `• 📈 <b>Capacity:</b> ${buildCapacityProgressLine(data.approvedActive)}\n` +
    `• ✅ <b>Approved Active:</b> ${data.approvedActive}\n` +
    `• 🆕 <b>New Approvals:</b> ${data.newApprovals}\n` +
    `• 🚫 <b>Blocked:</b> ${data.blockedCount}\n` +
    `• 🗑 <b>Removed:</b> ${data.removedCount}\n` +
    `• 🔄 <b>Rejoined:</b> ${data.rejoinedCount}\n` +
    `• ⏳ <b>Pending Review:</b> ${data.pendingReview}\n` +
    `• ⭐️ <b>Telegram Premium:</b> ${data.premiumCount} (${premiumPct}%)\n\n` +
    `📦 <b>Broadcasts</b>\n` +
    `• 🚀 <b>Batches Shipped:</b> ${data.batchesShipped}\n` +
    `• 📄 <b>Posts Queued:</b> ${data.postsQueued.toLocaleString()}\n` +
    `• 📬 <b>Total Deliveries:</b> ${data.totalDeliveries.toLocaleString()}\n` +
    `• ⚡ <b>Avg Dispatch Speed:</b> ${avgSpeedSec}s\n` +
    `• 🏆 <b>Largest Drop:</b> ${data.largestDropItems} items\n` +
    `• 🕒 <b>Latest Drop:</b> ${latestDropLine}` +
    mirrorSection +
    `\n\n💬 <b>Engagement</b>\n` +
    `• ✨ <b>Reactions:</b> ${data.reactionCount}\n` +
    `• 🔥 <b>Top Reactions:</b> ${topReactionsLine}\n\n` +
    `🧹 <b>Maintenance</b>\n` +
    `• 🧹 <b>Telemetry Pruned:</b> ${prunedTelemetryCount} rows\n` +
    `• 💾 <b>Backup File:</b> <code>${escapeHtml(backupFilename)}</code>`
  );
}

/**
 * Executes the 1st-of-month cron pipeline:
 *  1. Computes previous calendar month analytics in IST (1 D1 batch)
 *  2. Prunes telemetry_events older than 90 days (1 D1 write)
 *  3. Reads backup tables (1 D1 batch) & serializes D1-safe .sql dump
 *  4. Delivers report + .sql backup to ALL admins (uploads once, reuses file_id)
 */
export async function runMonthlyReportAndBackup(env: Env): Promise<void> {
  const { ADMIN_IDS } = getCreds(env);
  const now = Date.now();
  const window = getPreviousMonthWindowIST(now);

  const reportData = await Repository.getMonthlyReportData(env, window.startMs, window.endMs);
  const prunedCount = await Repository.pruneOldTelemetry(env);
  const backupTables = await Repository.getBackupTables(env);

  logEvent('info', 'monthly_maintenance_completed', {
    month: window.label,
    prunedTelemetry: prunedCount,
    backupUsers: backupTables.subscribers.length,
    backupLogs: backupTables.broadcastLog.length,
  });

  if (ADMIN_IDS.length === 0) return;

  const backupFilename = `lumiere-backup-${window.fileSlug}.sql`;
  const sqlContent = buildD1BackupSql(backupTables, window.label, now);
  const reportText = buildMonthlyReportMessage(
    window.label,
    reportData,
    prunedCount,
    backupFilename
  );
  const backupCaption =
    `Lumiere DB Backup (${window.label}) — ` +
    `${backupTables.subscribers.length} users · ${backupTables.broadcastLog.length} logs`;

  let sharedFileId: string | null = null;

  for (const adminId of ADMIN_IDS) {
    await TelegramAPI.sendMessage(env, adminId, reportText);

    if (sharedFileId) {
      await TelegramAPI.sendDocumentByFileId(env, adminId, sharedFileId, backupCaption);
    } else {
      const sent = await TelegramAPI.sendDocument(
        env,
        adminId,
        sqlContent,
        backupFilename,
        backupCaption,
        'application/sql'
      );
      if (sent?.document?.file_id) {
        sharedFileId = sent.document.file_id;
      }
    }
  }
}
