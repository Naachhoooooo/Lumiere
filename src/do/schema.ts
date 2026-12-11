// ============================================================================
// LUMIERE V12.1 — DURABLE OBJECT SQLITE SCHEMA (Zero-Write Cold Boot Guard)
// ============================================================================

const CURRENT_DO_SCHEMA_VERSION = 2;

/**
 * Runs DDL only once per schema version using a metadata table + sqlite_master
 * read check (Cloudflare DO SQLite forbids `PRAGMA user_version` with SQLITE_AUTH).
 * Subsequent cold starts perform ZERO writes, protecting Free Tier write quotas.
 */
export function ensureDoSchema(sql: SqlStorage): void {
  const metaTable = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'do_schema_meta'"
    )
    .toArray()[0];

  if (metaTable) {
    const versionRow = sql
      .exec<{ version: number }>('SELECT version FROM do_schema_meta WHERE id = 1')
      .toArray()[0];
    if (versionRow && Number(versionRow.version) >= CURRENT_DO_SCHEMA_VERSION) {
      return;
    }
  }

  sql.exec(`
    CREATE TABLE IF NOT EXISTS queue_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      source_id TEXT NOT NULL DEFAULT '',
      source_title TEXT NOT NULL DEFAULT 'Source',
      active INTEGER NOT NULL DEFAULT 0,
      opened_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0,
      drift_count INTEGER NOT NULL DEFAULT 0,
      max_drifts INTEGER NOT NULL DEFAULT 3,
      panel_messages_json TEXT NOT NULL DEFAULT '[]'
    );

    INSERT OR IGNORE INTO queue_meta (id) VALUES (1);

    CREATE TABLE IF NOT EXISTS pending_items (
      source_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      media_group_id TEXT,
      enqueued_at INTEGER NOT NULL,
      PRIMARY KEY (source_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS broadcast_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL,
      source_title TEXT NOT NULL,
      chunks_json TEXT NOT NULL,
      total_items INTEGER NOT NULL,
      total_subscribers INTEGER NOT NULL DEFAULT 0,
      cursor_subscriber_id INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'QUEUED',
      panel_messages_json TEXT NOT NULL DEFAULT '[]',
      started_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      error_reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status_id
      ON broadcast_jobs (status, id);

    CREATE TABLE IF NOT EXISTS retry_queue (
      job_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      next_chunk_idx INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (job_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS pending_d1_commits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deliveries_json TEXT NOT NULL,
      blocked_ids_json TEXT NOT NULL,
      last_broadcast_msg_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS do_schema_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL
    );

    INSERT OR REPLACE INTO do_schema_meta (id, version) VALUES (1, ${CURRENT_DO_SCHEMA_VERSION});
  `);
}
