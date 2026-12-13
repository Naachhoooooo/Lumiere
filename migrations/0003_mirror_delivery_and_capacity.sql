-- ============================================================================
-- LUMIERE V12.2 — MIRROR DELIVERY TRACKING & EXACT REACH (NON-DESTRUCTIVE)
-- ============================================================================
-- Safe additive migration for live production D1 databases.
-- Preserves the `sharing_destination` table name for zero-downtime upgrades
-- while adding pause/resume state and mirror delivery diagnostics.

ALTER TABLE sharing_destination ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sharing_destination ADD COLUMN total_broadcasts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN total_items_delivered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN total_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN last_delivery_status TEXT NOT NULL DEFAULT '';
ALTER TABLE sharing_destination ADD COLUMN last_delivery_items INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN last_delivery_expected INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN last_delivery_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sharing_destination ADD COLUMN last_error TEXT NOT NULL DEFAULT '';

ALTER TABLE broadcast_log ADD COLUMN reached_subscribers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcast_log ADD COLUMN mirror_chat_id TEXT NOT NULL DEFAULT '';
ALTER TABLE broadcast_log ADD COLUMN mirror_chat_title TEXT NOT NULL DEFAULT '';
ALTER TABLE broadcast_log ADD COLUMN mirror_status TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE broadcast_log ADD COLUMN mirror_delivered_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcast_log ADD COLUMN mirror_failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcast_log ADD COLUMN mirror_error TEXT NOT NULL DEFAULT '';
