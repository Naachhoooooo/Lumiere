-- ============================================================================
-- LUMIERE V12.2 — KNOWN CHATS REGISTRY & SAFE FORWARD CAPTURE STATE
-- ============================================================================
-- Additive, non-destructive migration supporting the pure inline Mirror
-- Destination selector:
--   1. known_chats: tracks every group/channel where the bot is active
--      (auto-synced via my_chat_member, /mirror <chat_id>, and forwarded posts).
--   2. admin_mirror_capture: short-lived per-moderator window so forwarding a
--      channel post to register/link a mirror destination never collides with
--      direct-forward subscriber broadcasting.
-- ============================================================================

CREATE TABLE IF NOT EXISTS known_chats (
  chat_id TEXT PRIMARY KEY,
  chat_title TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL DEFAULT 'unknown',
  chat_username TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_known_chats_updated_at
  ON known_chats (updated_at DESC);

CREATE TABLE IF NOT EXISTS admin_mirror_capture (
  admin_id INTEGER PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
