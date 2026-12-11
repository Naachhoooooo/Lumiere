-- ============================================================================
-- LUMIERE V12.1 — OPTIONAL SHARING DESTINATION (SINGLETON)
-- ============================================================================

CREATE TABLE IF NOT EXISTS sharing_destination (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  chat_id TEXT NOT NULL DEFAULT '',
  chat_title TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL DEFAULT 'unknown',
  chat_username TEXT NOT NULL DEFAULT '',
  configured_by_id INTEGER DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
