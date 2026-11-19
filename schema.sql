-- ============================================================================
-- LUMIERE BOT — CLOUDFLARE D1 / LOCAL SQLITE DATABASE SCHEMA
-- ============================================================================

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

-- Audience & Delivery Telemetry Events
CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  broadcast_id INTEGER DEFAULT 0,
  metadata TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_type_time ON telemetry_events (event_type, created_at);

-- Moderator Review Cards Mapping
CREATE TABLE IF NOT EXISTS review_cards (
  subscriber_id INTEGER NOT NULL,
  admin_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, admin_id)
);

-- Active Broadcast Queue State (Single row singleton id=1)
CREATE TABLE IF NOT EXISTS queue_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  source_id TEXT DEFAULT '',
  is_active INTEGER DEFAULT 0,
  opened_at INTEGER DEFAULT 0,
  expires_at INTEGER DEFAULT 0,
  drift_count INTEGER DEFAULT 0,
  max_drifts INTEGER DEFAULT 3,
  panel_messages_json TEXT DEFAULT '[]',
  worker_locked_until INTEGER DEFAULT 0,
  cursor_subscriber INTEGER DEFAULT 0,
  wave_sent INTEGER DEFAULT 0,
  wave_failed INTEGER DEFAULT 0,
  wave_blocked INTEGER DEFAULT 0
);

-- Source Channel / Group Metadata Cache (Single row singleton id=1)
CREATE TABLE IF NOT EXISTS source_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  source_id TEXT DEFAULT '',
  source_title TEXT DEFAULT 'Source',
  source_type TEXT DEFAULT 'unknown',
  synced_at INTEGER DEFAULT 0
);

-- Pending Broadcast Queue Items
CREATE TABLE IF NOT EXISTS queue_items (
  source_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, message_id)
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

