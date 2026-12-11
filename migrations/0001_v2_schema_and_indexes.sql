-- ============================================================================
-- LUMIERE V12.1 — NON-DESTRUCTIVE D1 MIGRATION (SAFE FOR LIVE PRODUCTION DB)
-- ============================================================================
-- Safe to run on:
--   1. Existing live v11 lumiere-db (preserves 100% of existing subscribers & logs)
--   2. Brand new local or remote D1 databases
-- Note: Legacy queue_state & queue_items tables are intentionally NOT dropped
--       so rollback stays safe. Active queue/job state now lives in DO SQLite.

-- Subscribers Vault
CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY,
  first_name TEXT,
  last_name TEXT,
  username TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  is_premium INTEGER DEFAULT 0,
  total_deliveries INTEGER DEFAULT 0,
  total_interactions INTEGER DEFAULT 0,
  last_active_at INTEGER,
  last_delivered_at INTEGER,
  requested_at INTEGER,
  approved_at INTEGER,
  rejected_at INTEGER,
  blocked_at INTEGER,
  reviewed_by_id INTEGER,
  reviewed_by_name TEXT,
  reviewed_by_user TEXT,
  updated_at INTEGER
);

-- Critical v12 composite index: O(log N) keyset pagination for broadcast waves
CREATE INDEX IF NOT EXISTS idx_subscribers_status_id
  ON subscribers (status, id);

-- Case-insensitive handle lookup for /remove @username (zero write cost during broadcasts)
CREATE INDEX IF NOT EXISTS idx_subscribers_username_nocase
  ON subscribers (username COLLATE NOCASE);

-- Audience & Delivery Telemetry Events
CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  broadcast_id INTEGER DEFAULT 0,
  metadata TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_type_time
  ON telemetry_events (event_type, created_at);

CREATE INDEX IF NOT EXISTS idx_telemetry_created_at
  ON telemetry_events (created_at);

-- Moderator Review Cards Mapping
CREATE TABLE IF NOT EXISTS review_cards (
  subscriber_id INTEGER NOT NULL,
  admin_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, admin_id)
);

-- Source Channel / Group Metadata Cache (Single row singleton id=1)
CREATE TABLE IF NOT EXISTS source_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  source_id TEXT DEFAULT '',
  source_title TEXT DEFAULT 'Source',
  source_type TEXT DEFAULT 'unknown',
  synced_at INTEGER DEFAULT 0
);

-- Historical Broadcast Shipment Logs
CREATE TABLE IF NOT EXISTS broadcast_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  source_title TEXT,
  item_count INTEGER DEFAULT 0,
  subscriber_count INTEGER DEFAULT 0,
  delivered_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  blocked_count INTEGER DEFAULT 0,
  elapsed REAL DEFAULT 0,
  completed_at INTEGER NOT NULL
);

-- Index range scan for monthly report shipment metrics
CREATE INDEX IF NOT EXISTS idx_broadcast_log_completed_at
  ON broadcast_log (completed_at);

INSERT OR IGNORE INTO source_config (id) VALUES (1);
