// ============================================================================
// LUMIERE V12.1 — CLOUDFLARE D1 REPOSITORY (Indexed, Batched, Write-Hygiene)
// ============================================================================

import { CONFIG, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChat, TgUser } from '../types/telegram';
import { TelegramAPI } from '../telegram/client';

export type SubscriberStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'BLOCKED';
export type MirrorDeliveryStatus = '' | 'NONE' | 'PAUSED' | 'DELIVERED' | 'PARTIAL' | 'FAILED';
export type ModerationOutcome = 'APPROVED' | 'REJECTED' | 'CAPACITY_REACHED' | 'ALREADY_PROCESSED';
export type RejoinOutcome = 'RESTORED' | 'CAPACITY_REACHED' | 'NOT_ELIGIBLE';

export interface ReviewerInfo {
  id: number;
  name: string;
  username: string;
}

export interface SubscriberRecord {
  id: number;
  firstName: string;
  lastName: string;
  username: string;
  status: SubscriberStatus;
  isPremium: boolean;
  totalDeliveries: number;
  totalInteractions: number;
  lastActiveAt: number | null;
  lastDeliveredAt: number | null;
  requestedAt: number;
  approvedAt: number | null;
  rejectedAt: number | null;
  blockedAt: number | null;
  reviewedBy: ReviewerInfo | null;
}

export interface SourceInfo {
  sourceId: string;
  sourceTitle: string;
  sourceType: string;
}

export interface SharingDestinationRecord {
  chatId: string;
  chatTitle: string;
  chatType: string;
  chatUsername: string;
  configuredById: number;
  updatedAt: number;
  isEnabled: boolean;
  totalBroadcasts: number;
  totalItemsDelivered: number;
  totalFailures: number;
  lastDeliveryStatus: MirrorDeliveryStatus;
  lastDeliveryItems: number;
  lastDeliveryExpected: number;
  lastDeliveryAt: number;
  lastError: string;
}

export type MirrorDestinationRecord = SharingDestinationRecord;

export interface KnownChatRecord {
  chatId: string;
  chatTitle: string;
  chatType: string;
  chatUsername: string;
  updatedAt: number;
}

export interface MirrorBroadcastOutcome {
  chatId: string;
  chatTitle: string;
  status: MirrorDeliveryStatus;
  deliveredCount: number;
  failedCount: number;
  error: string;
}

export interface BroadcastLogInput {
  sourceId: string;
  sourceTitle: string;
  itemCount: number;
  subscriberCount: number;
  reachedSubscribers: number;
  deliveredCount: number;
  failedCount: number;
  blockedCount: number;
  elapsed: number;
  mirror?: MirrorBroadcastOutcome | null;
}

export interface InsightsData {
  statusCounts: Record<string, number>;
  approvedCount: number;
  premiumCount: number;
  reachable30d: number;
  engaged7d: number;
  engaged30d: number;
  totalDeliveries: number;
  totalInteractions: number;
  reactions7d: number;
  reactions30d: number;
  churns7d: number;
  rejoins7d: number;
  mirror: SharingDestinationRecord | null;
  lastBroadcast: {
    completedAt: number;
    deliveredCount: number;
    failedCount: number;
    reachedSubscribers: number;
    mirrorStatus: MirrorDeliveryStatus;
    mirrorDeliveredCount: number;
    mirrorFailedCount: number;
    mirrorChatTitle: string;
  } | null;
}

export interface UserDirectorySummary {
  total: number;
  approved: number;
  pending: number;
  rejected: number;
  blocked: number;
  pendingPreview: SubscriberRecord[];
}

export interface MonthlyReportData {
  approvedActive: number;
  pendingReview: number;
  premiumCount: number;
  newApprovals: number;
  blockedCount: number;
  removedCount: number;
  rejoinedCount: number;
  batchesShipped: number;
  postsQueued: number;
  totalDeliveries: number;
  avgElapsedMs: number;
  largestDropItems: number;
  latestDrop: { completedAt: number; itemCount: number } | null;
  reactionCount: number;
  topReactions: Array<{ emoji: string; count: number }>;
  mirrorBatchesDelivered: number;
  mirrorBatchesPartial: number;
  mirrorBatchesFailed: number;
  mirrorBatchesPaused: number;
  mirrorItemsDelivered: number;
  mirrorDestination: SharingDestinationRecord | null;
}

export interface BackupTableDump {
  subscribers: Array<Record<string, unknown>>;
  sourceConfig: Array<Record<string, unknown>>;
  sharingDestination: Array<Record<string, unknown>>;
  knownChats?: Array<Record<string, unknown>>;
  reviewCards: Array<Record<string, unknown>>;
  broadcastLog: Array<Record<string, unknown>>;
}

// Isolate-level fallback for capture mode if Worker deploys before migration 0004 runs
const fallbackMirrorCaptureUntil = new Map<number, number>();

function rowToSubscriber(row: Record<string, unknown> | null): SubscriberRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    firstName: String(row.first_name || ''),
    lastName: String(row.last_name || ''),
    username: String(row.username || ''),
    status: String(row.status || 'PENDING') as SubscriberStatus,
    isPremium: Boolean(row.is_premium),
    totalDeliveries: Number(row.total_deliveries || 0),
    totalInteractions: Number(row.total_interactions || 0),
    lastActiveAt: row.last_active_at ? Number(row.last_active_at) : null,
    lastDeliveredAt: row.last_delivered_at ? Number(row.last_delivered_at) : null,
    requestedAt: Number(row.requested_at || 0),
    approvedAt: row.approved_at ? Number(row.approved_at) : null,
    rejectedAt: row.rejected_at ? Number(row.rejected_at) : null,
    blockedAt: row.blocked_at ? Number(row.blocked_at) : null,
    reviewedBy: row.reviewed_by_id
      ? {
          id: Number(row.reviewed_by_id),
          name: String(row.reviewed_by_name || ''),
          username: String(row.reviewed_by_user || 'N/A'),
        }
      : null,
  };
}

function rowToMirrorDestination(
  row: Record<string, unknown> | null | undefined
): SharingDestinationRecord | null {
  if (!row || !row.chat_id) return null;
  return {
    chatId: String(row.chat_id),
    chatTitle: String(row.chat_title || 'Mirror Destination'),
    chatType: String(row.chat_type || 'unknown'),
    chatUsername: String(row.chat_username || ''),
    configuredById: Number(row.configured_by_id || 0),
    updatedAt: Number(row.updated_at || 0),
    isEnabled: row.is_enabled === undefined ? true : Boolean(Number(row.is_enabled)),
    totalBroadcasts: Number(row.total_broadcasts || 0),
    totalItemsDelivered: Number(row.total_items_delivered || 0),
    totalFailures: Number(row.total_failures || 0),
    lastDeliveryStatus: String(row.last_delivery_status || '') as MirrorDeliveryStatus,
    lastDeliveryItems: Number(row.last_delivery_items || 0),
    lastDeliveryExpected: Number(row.last_delivery_expected || 0),
    lastDeliveryAt: Number(row.last_delivery_at || 0),
    lastError: String(row.last_error || ''),
  };
}

export const Repository = {
  /**
   * Debounced activity recording + live profile/username sync:
   * writes only for APPROVED subscribers whose last_active_at is older than 5 minutes.
   * Keeps cached @username fresh for /remove @username at zero extra query cost.
   */
  async recordApprovedUserActivity(env: Env, fromObj: TgUser | undefined): Promise<void> {
    if (!fromObj?.id) return;
    const now = Date.now();
    const cutoff = now - CONFIG.ACTIVITY_DEBOUNCE_MS;
    const isPrem = fromObj.is_premium ? 1 : 0;
    const firstName = fromObj.first_name || '';
    const lastName = fromObj.last_name || '';
    const username = formatTelegramHandle(fromObj.username);

    try {
      await env.DB.prepare(
        `UPDATE subscribers SET
           first_name         = ?,
           last_name          = ?,
           username           = ?,
           is_premium         = ?,
           last_active_at     = ?,
           total_interactions = COALESCE(total_interactions, 0) + 1,
           updated_at         = ?
         WHERE id = ?
           AND status = 'APPROVED'
           AND (last_active_at IS NULL OR last_active_at < ?)`
      )
        .bind(firstName, lastName, username, isPrem, now, now, Number(fromObj.id), cutoff)
        .run();
    } catch (_) {
      // Non-critical telemetry
    }
  },

  async logTelemetryEvent(
    env: Env,
    userId: number,
    eventType: string,
    broadcastId = 0,
    metadata: Record<string, unknown> | null = null
  ): Promise<void> {
    try {
      await env.DB.prepare(
        `INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
        .bind(
          Number(userId),
          eventType,
          Number(broadcastId || 0),
          metadata ? JSON.stringify(metadata) : null,
          Date.now()
        )
        .run();
    } catch (_) {
      // Non-critical telemetry
    }
  },

  async recordReactionTelemetry(
    env: Env,
    user: TgUser,
    messageId: number,
    emojis: string[]
  ): Promise<void> {
    const now = Date.now();
    const userId = Number(user.id);
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE subscribers SET
           first_name         = ?,
           last_name          = ?,
           username           = ?,
           is_premium         = ?,
           last_active_at     = ?,
           total_interactions = COALESCE(total_interactions, 0) + 1,
           updated_at         = ?
         WHERE id = ? AND status = 'APPROVED'`
      ).bind(
        user.first_name || '',
        user.last_name || '',
        formatTelegramHandle(user.username),
        user.is_premium ? 1 : 0,
        now,
        now,
        userId
      ),
    ];

    if (emojis.length > 0) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
           VALUES (?, 'CONTENT_REACTION', ?, ?, ?)`
        ).bind(userId, Number(messageId), JSON.stringify({ emojis }), now)
      );
    }

    await env.DB.batch(stmts).catch(() => {});
  },

  async getUser(env: Env, chatId: number): Promise<SubscriberRecord | null> {
    const row = await env.DB.prepare('SELECT * FROM subscribers WHERE id = ?')
      .bind(Number(chatId))
      .first<Record<string, unknown>>();
    return rowToSubscriber(row);
  },

  /**
   * Case-insensitive username search using idx_subscribers_username_nocase.
   * Matches both "@handle" and legacy bare "handle" rows, returning up to 5
   * records so duplicate cached-handle collisions never silently delete the wrong user.
   */
  async findUsersByUsername(env: Env, rawHandle: string): Promise<SubscriberRecord[]> {
    const bare = rawHandle.trim().replace(/^@+/, '');
    if (!bare) return [];
    const withAt = `@${bare}`;

    const { results } = await env.DB.prepare(
      `SELECT * FROM subscribers
       WHERE username COLLATE NOCASE IN (?, ?)
       ORDER BY
         CASE status
           WHEN 'APPROVED' THEN 0
           WHEN 'PENDING' THEN 1
           WHEN 'BLOCKED' THEN 2
           ELSE 3
         END,
         id ASC
       LIMIT 5`
    )
      .bind(withAt, bare)
      .all<Record<string, unknown>>();

    return (results || [])
      .map((r) => rowToSubscriber(r))
      .filter((u): u is SubscriberRecord => u !== null);
  },

  async upsertPendingRequest(
    env: Env,
    user: {
      id: number;
      firstName: string;
      lastName: string;
      username: string;
      isPremium: boolean;
      now: number;
    }
  ): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO subscribers
         (id, first_name, last_name, username, status, is_premium,
          total_deliveries, total_interactions, last_active_at, requested_at, updated_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?, 0, 0, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         first_name     = excluded.first_name,
         last_name      = excluded.last_name,
         username       = excluded.username,
         status         = 'PENDING',
         is_premium     = excluded.is_premium,
         last_active_at = excluded.last_active_at,
         requested_at   = excluded.requested_at,
         rejected_at    = NULL,
         updated_at     = excluded.updated_at`
    )
      .bind(
        user.id,
        user.firstName,
        user.lastName,
        user.username,
        user.isPremium ? 1 : 0,
        user.now,
        user.now,
        user.now
      )
      .run();
  },

  /**
   * Atomic conditional moderation transition with hard 1,000-member capacity guard.
   * Prevents both concurrent double-processing and exceeding MAX_APPROVED_SUBSCRIBERS.
   */
  async processPendingModerationAtomic(
    env: Env,
    targetUserId: number,
    isApprove: boolean,
    reviewer: ReviewerInfo,
    now: number
  ): Promise<{ outcome: ModerationOutcome; approvedCount: number }> {
    if (!isApprove) {
      const batch = await env.DB.batch([
        env.DB.prepare(
          `UPDATE subscribers SET
             status           = 'REJECTED',
             rejected_at      = ?,
             reviewed_by_id   = ?,
             reviewed_by_name = ?,
             reviewed_by_user = ?,
             updated_at       = ?
           WHERE id = ? AND status = 'PENDING'`
        ).bind(now, reviewer.id, reviewer.name, reviewer.username, now, targetUserId),
        env.DB.prepare("SELECT COUNT(*) AS cnt FROM subscribers WHERE status = 'APPROVED'"),
      ]);
      const changed = Number(batch[0]?.meta?.changes || 0) > 0;
      const cntRow = (batch[1]?.results?.[0] || {}) as { cnt?: number };
      return {
        outcome: changed ? 'REJECTED' : 'ALREADY_PROCESSED',
        approvedCount: Number(cntRow.cnt || 0),
      };
    }

    const batch = await env.DB.batch([
      env.DB.prepare(
        `UPDATE subscribers SET
           status           = 'APPROVED',
           approved_at      = ?,
           reviewed_by_id   = ?,
           reviewed_by_name = ?,
           reviewed_by_user = ?,
           updated_at       = ?
         WHERE id = ?
           AND status = 'PENDING'
           AND (SELECT COUNT(*) FROM subscribers WHERE status = 'APPROVED') < ?`
      ).bind(
        now,
        reviewer.id,
        reviewer.name,
        reviewer.username,
        now,
        targetUserId,
        CONFIG.MAX_APPROVED_SUBSCRIBERS
      ),
      env.DB.prepare("SELECT COUNT(*) AS cnt FROM subscribers WHERE status = 'APPROVED'"),
      env.DB.prepare('SELECT status FROM subscribers WHERE id = ?').bind(targetUserId),
    ]);

    const changed = Number(batch[0]?.meta?.changes || 0) > 0;
    const cntRow = (batch[1]?.results?.[0] || {}) as { cnt?: number };
    const statusRow = (batch[2]?.results?.[0] || null) as { status?: string } | null;
    const approvedCount = Number(cntRow.cnt || 0);

    if (changed) {
      return { outcome: 'APPROVED', approvedCount };
    }
    if (statusRow?.status === 'PENDING' && approvedCount >= CONFIG.MAX_APPROVED_SUBSCRIBERS) {
      return { outcome: 'CAPACITY_REACHED', approvedCount };
    }
    return { outcome: 'ALREADY_PROCESSED', approvedCount };
  },

  /**
   * Atomically restores a previously approved BLOCKED subscriber back to APPROVED
   * only if the 1,000-member capacity ceiling has room.
   */
  async restoreBlockedUserAtomic(env: Env, chatId: number): Promise<RejoinOutcome> {
    const now = Date.now();
    const batch = await env.DB.batch([
      env.DB.prepare(
        `UPDATE subscribers
         SET status = 'APPROVED', updated_at = ?
         WHERE id = ?
           AND status = 'BLOCKED'
           AND approved_at IS NOT NULL
           AND (SELECT COUNT(*) FROM subscribers WHERE status = 'APPROVED') < ?`
      ).bind(now, Number(chatId), CONFIG.MAX_APPROVED_SUBSCRIBERS),
      env.DB.prepare('SELECT status, approved_at FROM subscribers WHERE id = ?').bind(Number(chatId)),
    ]);

    if (Number(batch[0]?.meta?.changes || 0) > 0) {
      return 'RESTORED';
    }
    const row = (batch[1]?.results?.[0] || null) as { status?: string; approved_at?: number | null } | null;
    if (row?.status === 'BLOCKED' && row.approved_at) {
      return 'CAPACITY_REACHED';
    }
    return 'NOT_ELIGIBLE';
  },

  async updateUserStatus(env: Env, chatId: number, status: SubscriberStatus): Promise<void> {
    const now = Date.now();
    const blockedAt = status === 'BLOCKED' ? now : null;
    await env.DB.prepare(
      `UPDATE subscribers
       SET status = ?, blocked_at = COALESCE(blocked_at, ?), updated_at = ?
       WHERE id = ?`
    )
      .bind(status, blockedAt, now, Number(chatId))
      .run();
  },

  /**
   * Atomically deletes a subscriber + review cards and records SUBSCRIBER_REMOVED
   * telemetry in a single D1 batch so monthly reports track removals accurately.
   * Returns true if a subscriber row was actually deleted.
   */
  async removeUserWithAudit(
    env: Env,
    targetUser: SubscriberRecord,
    removedByAdminId: number,
    now: number
  ): Promise<boolean> {
    const batchRes = await env.DB.batch([
      env.DB.prepare('DELETE FROM subscribers WHERE id = ?').bind(targetUser.id),
      env.DB.prepare('DELETE FROM review_cards WHERE subscriber_id = ?').bind(targetUser.id),
    ]);

    const deleted = Number(batchRes[0]?.meta?.changes || 0) > 0;
    if (deleted) {
      await this.logTelemetryEvent(env, targetUser.id, 'SUBSCRIBER_REMOVED', 0, {
        removedBy: removedByAdminId,
        previousStatus: targetUser.status,
        username: targetUser.username || null,
      });
    }
    return deleted;
  },

  async countApprovedUsers(env: Env): Promise<number> {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM subscribers WHERE status = 'APPROVED'"
    ).first<{ cnt: number }>();
    return Number(row?.cnt || 0);
  },

  async getSharingDestination(env: Env): Promise<SharingDestinationRecord | null> {
    try {
      const row = await env.DB.prepare('SELECT * FROM sharing_destination WHERE id = 1').first<
        Record<string, unknown>
      >();
      return rowToMirrorDestination(row);
    } catch {
      // Graceful fallback if migration 0002 has not been applied yet
      return null;
    }
  },

  async setSharingDestination(
    env: Env,
    dest: {
      chatId: string;
      chatTitle: string;
      chatType: string;
      chatUsername: string;
      configuredById: number;
    }
  ): Promise<void> {
    const now = Date.now();
    try {
      await env.DB.prepare(
        `INSERT INTO sharing_destination
           (id, chat_id, chat_title, chat_type, chat_username, configured_by_id, updated_at,
            is_enabled, total_broadcasts, total_items_delivered, total_failures,
            last_delivery_status, last_delivery_items, last_delivery_expected, last_delivery_at, last_error)
         VALUES (1, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, '', 0, 0, 0, '')
         ON CONFLICT(id) DO UPDATE SET
           chat_id                = excluded.chat_id,
           chat_title             = excluded.chat_title,
           chat_type              = excluded.chat_type,
           chat_username          = excluded.chat_username,
           configured_by_id       = excluded.configured_by_id,
           updated_at             = excluded.updated_at,
           is_enabled             = 1,
           total_broadcasts       = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.total_broadcasts ELSE 0 END,
           total_items_delivered  = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.total_items_delivered ELSE 0 END,
           total_failures         = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.total_failures ELSE 0 END,
           last_delivery_status   = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.last_delivery_status ELSE '' END,
           last_delivery_items    = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.last_delivery_items ELSE 0 END,
           last_delivery_expected = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.last_delivery_expected ELSE 0 END,
           last_delivery_at       = CASE WHEN sharing_destination.chat_id = excluded.chat_id THEN sharing_destination.last_delivery_at ELSE 0 END,
           last_error             = ''`
      )
        .bind(
          dest.chatId,
          dest.chatTitle,
          dest.chatType,
          dest.chatUsername,
          dest.configuredById,
          now
        )
        .run();
    } catch {
      // Fallback for databases that have 0002 applied but not 0003 yet
      await env.DB.prepare(
        `INSERT INTO sharing_destination
           (id, chat_id, chat_title, chat_type, chat_username, configured_by_id, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           chat_id          = excluded.chat_id,
           chat_title       = excluded.chat_title,
           chat_type        = excluded.chat_type,
           chat_username    = excluded.chat_username,
           configured_by_id = excluded.configured_by_id,
           updated_at       = excluded.updated_at`
      )
        .bind(
          dest.chatId,
          dest.chatTitle,
          dest.chatType,
          dest.chatUsername,
          dest.configuredById,
          now
        )
        .run();
    }

    await this.upsertKnownChat(env, {
      chatId: dest.chatId,
      chatTitle: dest.chatTitle,
      chatType: dest.chatType,
      chatUsername: dest.chatUsername,
      updatedAt: now,
    });
  },

  async upsertKnownChat(
    env: Env,
    chat: {
      chatId: string;
      chatTitle: string;
      chatType: string;
      chatUsername: string;
      updatedAt?: number;
    }
  ): Promise<void> {
    const now = chat.updatedAt ?? Date.now();
    try {
      await env.DB.prepare(
        `INSERT INTO known_chats (chat_id, chat_title, chat_type, chat_username, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_title    = excluded.chat_title,
           chat_type     = excluded.chat_type,
           chat_username = excluded.chat_username,
           updated_at    = excluded.updated_at`
      )
        .bind(chat.chatId, chat.chatTitle, chat.chatType, chat.chatUsername, now)
        .run();
    } catch {
      // Graceful no-op if migration 0004 has not been applied yet
    }
  },

  async removeKnownChat(env: Env, chatId: string): Promise<void> {
    try {
      await env.DB.prepare('DELETE FROM known_chats WHERE chat_id = ?').bind(chatId).run();
    } catch {
      // Graceful no-op if migration 0004 has not been applied yet
    }
  },

  async listKnownChats(env: Env, excludeChatId?: string): Promise<KnownChatRecord[]> {
    try {
      const stmt = excludeChatId
        ? env.DB.prepare(
            `SELECT chat_id, chat_title, chat_type, chat_username, updated_at
             FROM known_chats
             WHERE chat_id != ?
             ORDER BY updated_at DESC, chat_title COLLATE NOCASE ASC
             LIMIT 64`
          ).bind(excludeChatId)
        : env.DB.prepare(
            `SELECT chat_id, chat_title, chat_type, chat_username, updated_at
             FROM known_chats
             ORDER BY updated_at DESC, chat_title COLLATE NOCASE ASC
             LIMIT 64`
          );

      const { results } = await stmt.all<Record<string, unknown>>();
      return (results || [])
        .filter((r) => Boolean(r.chat_id))
        .map((r) => ({
          chatId: String(r.chat_id),
          chatTitle: String(r.chat_title || 'Unnamed Chat'),
          chatType: String(r.chat_type || 'unknown'),
          chatUsername: String(r.chat_username || ''),
          updatedAt: Number(r.updated_at || 0),
        }));
    } catch {
      return [];
    }
  },

  async setAdminMirrorCapture(env: Env, adminId: number, expiresAtMs: number): Promise<void> {
    const id = Number(adminId);
    fallbackMirrorCaptureUntil.set(id, expiresAtMs);
    try {
      await env.DB.prepare(
        `INSERT INTO admin_mirror_capture (admin_id, expires_at)
         VALUES (?, ?)
         ON CONFLICT(admin_id) DO UPDATE SET expires_at = excluded.expires_at`
      )
        .bind(id, expiresAtMs)
        .run();
    } catch {
      // Fallback map already updated for pre-migration deployments
    }
  },

  async hasActiveAdminMirrorCapture(
    env: Env,
    adminId: number,
    now: number = Date.now()
  ): Promise<boolean> {
    const id = Number(adminId);
    try {
      const row = await env.DB.prepare(
        'SELECT expires_at FROM admin_mirror_capture WHERE admin_id = ?'
      )
        .bind(id)
        .first<{ expires_at?: number }>();
      if (!row || !row.expires_at) {
        fallbackMirrorCaptureUntil.delete(id);
        return false;
      }
      if (Number(row.expires_at) <= now) {
        await this.clearAdminMirrorCapture(env, id);
        return false;
      }
      return true;
    } catch {
      const fallbackExp = fallbackMirrorCaptureUntil.get(id) || 0;
      if (fallbackExp > now) return true;
      fallbackMirrorCaptureUntil.delete(id);
      return false;
    }
  },

  async clearAdminMirrorCapture(env: Env, adminId: number): Promise<void> {
    const id = Number(adminId);
    fallbackMirrorCaptureUntil.delete(id);
    try {
      await env.DB.prepare('DELETE FROM admin_mirror_capture WHERE admin_id = ?').bind(id).run();
    } catch {
      // Graceful no-op if migration 0004 has not been applied yet
    }
  },

  async setMirrorEnabled(env: Env, enabled: boolean): Promise<SharingDestinationRecord | null> {
    const now = Date.now();
    try {
      await env.DB.prepare(
        `UPDATE sharing_destination
         SET is_enabled = ?,
             last_error = CASE WHEN ? = 1 THEN '' ELSE last_error END,
             updated_at = ?
         WHERE id = 1`
      )
        .bind(enabled ? 1 : 0, enabled ? 1 : 0, now)
        .run();
    } catch {
      // Migration 0003 not applied yet; return current record gracefully
    }
    return this.getSharingDestination(env);
  },

  async clearSharingDestination(env: Env): Promise<boolean> {
    const res = await env.DB.prepare('DELETE FROM sharing_destination WHERE id = 1').run();
    return Number(res.meta.changes || 0) > 0;
  },

  async getBroadcastTargetsSummary(
    env: Env
  ): Promise<{ approvedCount: number; destination: SharingDestinationRecord | null }> {
    try {
      const batchResults = await env.DB.batch([
        env.DB.prepare("SELECT COUNT(*) AS cnt FROM subscribers WHERE status = 'APPROVED'"),
        env.DB.prepare('SELECT * FROM sharing_destination WHERE id = 1'),
      ]);
      const cntRow = (batchResults[0]?.results?.[0] || {}) as { cnt?: number };
      const destRow = (batchResults[1]?.results?.[0] || null) as Record<string, unknown> | null;

      return {
        approvedCount: Number(cntRow.cnt || 0),
        destination: rowToMirrorDestination(destRow),
      };
    } catch {
      return { approvedCount: await this.countApprovedUsers(env), destination: null };
    }
  },

  /**
   * Keyset-paginated wave fetch using idx_subscribers_status_id (O(log N)).
   */
  async getApprovedUserIdsAfterCursor(
    env: Env,
    cursorId: number,
    limit: number
  ): Promise<number[]> {
    const { results } = await env.DB.prepare(
      `SELECT id FROM subscribers
       WHERE status = 'APPROVED' AND id > ?
       ORDER BY id ASC
       LIMIT ?`
    )
      .bind(Number(cursorId), Number(limit))
      .all<{ id: number }>();

    return (results || []).map((r) => Number(r.id));
  },

  /**
   * Commits an entire broadcast wave's delivery stats + newly blocked users
   * in a single atomic D1 batch (1 subrequest!).
   */
  async commitWaveOutcomes(
    env: Env,
    deliveries: Array<{ userId: number; count: number }>,
    blockedUserIds: number[],
    lastBroadcastMsgId: number
  ): Promise<void> {
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];

    for (const d of deliveries) {
      stmts.push(
        env.DB.prepare(
          `UPDATE subscribers
           SET total_deliveries = COALESCE(total_deliveries, 0) + ?,
               last_delivered_at = ?
           WHERE id = ?`
        ).bind(d.count, now, d.userId)
      );
    }

    for (const uid of blockedUserIds) {
      stmts.push(
        env.DB.prepare(
          `UPDATE subscribers
           SET status = 'BLOCKED',
               blocked_at = COALESCE(blocked_at, ?),
               updated_at = ?
           WHERE id = ?`
        ).bind(now, now, uid)
      );
      stmts.push(
        env.DB.prepare(
          `INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
           VALUES (?, 'BLOCK_CHURN', ?, ?, ?)`
        ).bind(uid, lastBroadcastMsgId, JSON.stringify({ reason: '403_BOT_BLOCKED' }), now)
      );
    }

    for (let i = 0; i < stmts.length; i += CONFIG.MAX_D1_BATCH_STATEMENTS) {
      await env.DB.batch(stmts.slice(i, i + CONFIG.MAX_D1_BATCH_STATEMENTS));
    }
  },

  /**
   * O(1)-read /userbase summary: 1 D1 batch (counts + bounded pending preview).
   */
  async getUserDirectorySummary(
    env: Env,
    pendingLimit: number = CONFIG.MAX_PENDING_PREVIEW
  ): Promise<UserDirectorySummary> {
    const batchResults = await env.DB.batch([
      env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM subscribers GROUP BY status'),
      env.DB.prepare(
        `SELECT * FROM subscribers
         WHERE status = 'PENDING'
         ORDER BY requested_at ASC, id ASC
         LIMIT ?`
      ).bind(pendingLimit),
    ]);

    const counts: Record<string, number> = {};
    const statusRows = (batchResults[0]?.results || []) as Array<{ status: string; cnt: number }>;
    for (const r of statusRows) {
      counts[r.status] = Number(r.cnt || 0);
    }

    const pendingPreview = ((batchResults[1]?.results || []) as Array<Record<string, unknown>>)
      .map((r) => rowToSubscriber(r))
      .filter((u): u is SubscriberRecord => u !== null);

    const approved = counts['APPROVED'] || 0;
    const pending = counts['PENDING'] || 0;
    const rejected = counts['REJECTED'] || 0;
    const blocked = counts['BLOCKED'] || 0;
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);

    return { total, approved, pending, rejected, blocked, pendingPreview };
  },

  async saveReviewCards(
    env: Env,
    subscriberId: number,
    cards: Array<{ adminId: number; messageId: number }>
  ): Promise<void> {
    if (cards.length === 0) return;
    const stmts = cards.map((c) =>
      env.DB.prepare(
        'INSERT OR REPLACE INTO review_cards (subscriber_id, admin_id, message_id) VALUES (?, ?, ?)'
      ).bind(subscriberId, c.adminId, c.messageId)
    );
    await env.DB.batch(stmts);
  },

  async getReviewCards(
    env: Env,
    subscriberId: number
  ): Promise<Array<{ adminId: number; messageId: number }>> {
    const { results } = await env.DB.prepare(
      'SELECT admin_id, message_id FROM review_cards WHERE subscriber_id = ?'
    )
      .bind(subscriberId)
      .all<{ admin_id: number; message_id: number }>();

    return (results || []).map((r) => ({
      adminId: Number(r.admin_id),
      messageId: Number(r.message_id),
    }));
  },

  async clearReviewCards(env: Env, subscriberId: number): Promise<void> {
    await env.DB.prepare('DELETE FROM review_cards WHERE subscriber_id = ?')
      .bind(subscriberId)
      .run();
  },

  /**
   * Read-first source sync: performs ZERO writes on steady-state reads.
   */
  async ensureSourceSynced(
    env: Env,
    liveChatObj: TgChat | null = null,
    forceRefresh = false
  ): Promise<SourceInfo> {
    const { SOURCE_ID } = getCreds(env);
    if (!SOURCE_ID) {
      return { sourceId: 'NOT_SET', sourceTitle: 'Not Configured', sourceType: 'unknown' };
    }

    const row = await env.DB.prepare('SELECT * FROM source_config WHERE id = 1').first<{
      source_id: string;
      source_title: string;
      source_type: string;
    }>();

    const dbSourceId = row ? String(row.source_id || '') : '';
    const sourceChanged = dbSourceId !== SOURCE_ID;
    let title = row?.source_title || 'Source';
    let type = row?.source_type || 'unknown';

    if (liveChatObj?.title) {
      title = liveChatObj.title;
      type = liveChatObj.type || 'unknown';
    } else if (
      sourceChanged ||
      forceRefresh ||
      !row ||
      title === 'Not Linked' ||
      title === 'Source'
    ) {
      const chatInfo = await TelegramAPI.getChat(env, SOURCE_ID);
      if (chatInfo?.title) {
        title = chatInfo.title;
        type = chatInfo.type || 'unknown';
      }
    }

    const validTypes = ['channel', 'supergroup', 'group', 'unknown'];
    if (!validTypes.includes(type)) type = 'unknown';

    const needsWrite =
      !row ||
      sourceChanged ||
      forceRefresh ||
      title !== row.source_title ||
      type !== row.source_type;

    if (needsWrite) {
      await env.DB.prepare(
        `INSERT INTO source_config (id, source_id, source_title, source_type, synced_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_id    = excluded.source_id,
           source_title = excluded.source_title,
           source_type  = excluded.source_type,
           synced_at    = excluded.synced_at`
      )
        .bind(SOURCE_ID, title, type, Date.now())
        .run();
    }

    return { sourceId: SOURCE_ID, sourceTitle: title, sourceType: type };
  },

  async logCompletedBroadcast(env: Env, data: BroadcastLogInput): Promise<void> {
    const now = Date.now();
    const mirror = data.mirror;
    const mirrorStatus: MirrorDeliveryStatus = mirror?.status || 'NONE';

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO broadcast_log
           (source_id, source_title, item_count, subscriber_count, reached_subscribers,
            delivered_count, failed_count, blocked_count, elapsed, completed_at,
            mirror_chat_id, mirror_chat_title, mirror_status,
            mirror_delivered_count, mirror_failed_count, mirror_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        data.sourceId,
        data.sourceTitle,
        data.itemCount,
        data.subscriberCount,
        data.reachedSubscribers,
        data.deliveredCount,
        data.failedCount,
        data.blockedCount,
        data.elapsed,
        now,
        mirror?.chatId || '',
        mirror?.chatTitle || '',
        mirrorStatus,
        mirror?.deliveredCount || 0,
        mirror?.failedCount || 0,
        mirror?.error || ''
      ),
    ];

    if (mirror && mirror.chatId && mirrorStatus !== 'NONE') {
      const incBroadcasts = mirrorStatus === 'DELIVERED' || mirrorStatus === 'PARTIAL' ? 1 : 0;
      const incFailures = mirrorStatus === 'FAILED' || mirrorStatus === 'PARTIAL' ? 1 : 0;
      const incItems = mirrorStatus === 'DELIVERED' || mirrorStatus === 'PARTIAL' ? mirror.deliveredCount : 0;
      const clearError = mirrorStatus === 'DELIVERED' || mirrorStatus === 'PAUSED';

      stmts.push(
        env.DB.prepare(
          `UPDATE sharing_destination SET
             total_broadcasts       = COALESCE(total_broadcasts, 0) + ?,
             total_items_delivered  = COALESCE(total_items_delivered, 0) + ?,
             total_failures         = COALESCE(total_failures, 0) + ?,
             last_delivery_status   = ?,
             last_delivery_items    = ?,
             last_delivery_expected = ?,
             last_delivery_at       = ?,
             last_error             = ?
           WHERE id = 1 AND chat_id = ?`
        ).bind(
          incBroadcasts,
          incItems,
          incFailures,
          mirrorStatus,
          mirror.deliveredCount,
          data.itemCount,
          now,
          clearError ? '' : mirror.error,
          mirror.chatId
        )
      );
    }

    try {
      await env.DB.batch(stmts);
    } catch {
      // Graceful fallback for databases not yet migrated to 0003
      await env.DB.prepare(
        `INSERT INTO broadcast_log
           (source_id, source_title, item_count, subscriber_count,
            delivered_count, failed_count, blocked_count, elapsed, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          data.sourceId,
          data.sourceTitle,
          data.itemCount,
          data.subscriberCount,
          data.deliveredCount,
          data.failedCount,
          data.blockedCount,
          data.elapsed,
          now
        )
        .run();
    }
  },

  /**
   * Single D1 batch for /insights (1 subrequest, 1 connection, atomic snapshot).
   */
  async getInsightsSnapshot(env: Env): Promise<InsightsData> {
    const now = Date.now();
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    const baseStatements = [
      env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM subscribers GROUP BY status'),
      env.DB.prepare(
        `SELECT
           COUNT(*)                                               AS approved_count,
           SUM(CASE WHEN is_premium = 1 THEN 1 ELSE 0 END)        AS premium_count,
           SUM(CASE WHEN last_delivered_at > ? THEN 1 ELSE 0 END) AS reachable_30d,
           SUM(CASE WHEN last_active_at > ? THEN 1 ELSE 0 END)    AS engaged_7d,
           SUM(CASE WHEN last_active_at > ? THEN 1 ELSE 0 END)    AS engaged_30d,
           COALESCE(SUM(total_deliveries), 0)                     AS total_deliveries,
           COALESCE(SUM(total_interactions), 0)                   AS total_interactions
         FROM subscribers WHERE status = 'APPROVED'`
      ).bind(thirtyDaysAgo, sevenDaysAgo, thirtyDaysAgo),
      env.DB.prepare('SELECT * FROM broadcast_log ORDER BY id DESC LIMIT 1'),
      env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'CONTENT_REACTION' AND created_at > ?"
      ).bind(sevenDaysAgo),
      env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'CONTENT_REACTION' AND created_at > ?"
      ).bind(thirtyDaysAgo),
      env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'BLOCK_CHURN' AND created_at > ?"
      ).bind(sevenDaysAgo),
      env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'UNBLOCK_REJOIN' AND created_at > ?"
      ).bind(sevenDaysAgo),
    ];

    let batchResults: D1Result[];
    let mirrorRow: Record<string, unknown> | null = null;
    try {
      batchResults = await env.DB.batch([
        ...baseStatements,
        env.DB.prepare('SELECT * FROM sharing_destination WHERE id = 1'),
      ]);
      mirrorRow = ((batchResults[7]?.results || [])[0] || null) as Record<string, unknown> | null;
    } catch {
      batchResults = await env.DB.batch(baseStatements);
    }

    const statusCounts: Record<string, number> = {};
    const statusRows = (batchResults[0]?.results || []) as Array<{ status: string; cnt: number }>;
    for (const r of statusRows) {
      statusCounts[r.status] = Number(r.cnt || 0);
    }

    const agg = ((batchResults[1]?.results || [])[0] || {}) as Record<string, number>;
    const lastRow = ((batchResults[2]?.results || [])[0] || null) as Record<string, unknown> | null;
    const r7 = ((batchResults[3]?.results || [])[0] || {}) as { cnt?: number };
    const r30 = ((batchResults[4]?.results || [])[0] || {}) as { cnt?: number };
    const churn7 = ((batchResults[5]?.results || [])[0] || {}) as { cnt?: number };
    const rejoin7 = ((batchResults[6]?.results || [])[0] || {}) as { cnt?: number };

    return {
      statusCounts,
      approvedCount: Number(agg.approved_count || 0),
      premiumCount: Number(agg.premium_count || 0),
      reachable30d: Number(agg.reachable_30d || 0),
      engaged7d: Number(agg.engaged_7d || 0),
      engaged30d: Number(agg.engaged_30d || 0),
      totalDeliveries: Number(agg.total_deliveries || 0),
      totalInteractions: Number(agg.total_interactions || 0),
      reactions7d: Number(r7.cnt || 0),
      reactions30d: Number(r30.cnt || 0),
      churns7d: Number(churn7.cnt || 0),
      rejoins7d: Number(rejoin7.cnt || 0),
      mirror: rowToMirrorDestination(mirrorRow),
      lastBroadcast:
        lastRow && lastRow.completed_at
          ? {
              completedAt: Number(lastRow.completed_at),
              deliveredCount: Number(lastRow.delivered_count || 0),
              failedCount: Number(lastRow.failed_count || 0),
              reachedSubscribers: Number(lastRow.reached_subscribers || 0),
              mirrorStatus: String(lastRow.mirror_status || 'NONE') as MirrorDeliveryStatus,
              mirrorDeliveredCount: Number(lastRow.mirror_delivered_count || 0),
              mirrorFailedCount: Number(lastRow.mirror_failed_count || 0),
              mirrorChatTitle: String(lastRow.mirror_chat_title || ''),
            }
          : null,
    };
  },

  /**
   * Single D1 batch aggregating all metrics for the previous IST calendar month.
   * Uses native SQLite json_each() for top-3 emojis to keep Worker CPU <1ms.
   */
  async getMonthlyReportData(
    env: Env,
    startMs: number,
    endMs: number
  ): Promise<MonthlyReportData> {
    const commonStatements = [
      env.DB.prepare(
        `SELECT
           SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_active,
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END)  AS pending_review,
           SUM(CASE WHEN status = 'APPROVED' AND is_premium = 1 THEN 1 ELSE 0 END) AS premium_count
         FROM subscribers`
      ),
      env.DB.prepare(
        `SELECT event_type, COUNT(*) AS cnt
         FROM telemetry_events
         WHERE created_at >= ? AND created_at < ?
           AND event_type IN (
             'SUBSCRIBER_APPROVED', 'BLOCK_CHURN', 'SUBSCRIBER_REMOVED',
             'UNBLOCK_REJOIN', 'CONTENT_REACTION'
           )
         GROUP BY event_type`
      ).bind(startMs, endMs),
      env.DB.prepare(
        `SELECT completed_at, item_count
         FROM broadcast_log
         WHERE completed_at >= ? AND completed_at < ?
         ORDER BY completed_at DESC
         LIMIT 1`
      ).bind(startMs, endMs),
      env.DB.prepare(
        `SELECT j.value AS emoji, COUNT(*) AS cnt
         FROM telemetry_events, json_each(telemetry_events.metadata, '$.emojis') AS j
         WHERE telemetry_events.event_type = 'CONTENT_REACTION'
           AND telemetry_events.created_at >= ? AND telemetry_events.created_at < ?
           AND telemetry_events.metadata IS NOT NULL
           AND json_valid(telemetry_events.metadata)
         GROUP BY j.value
         ORDER BY cnt DESC
         LIMIT 3`
      ).bind(startMs, endMs),
    ];

    let batchResults: D1Result[];
    let mirrorDestRow: Record<string, unknown> | null = null;
    try {
      batchResults = await env.DB.batch([
        ...commonStatements,
        env.DB.prepare(
          `SELECT
             COUNT(*)                                                               AS batches_shipped,
             COALESCE(SUM(item_count), 0)                                           AS posts_queued,
             COALESCE(SUM(delivered_count), 0)                                      AS total_deliveries,
             COALESCE(AVG(elapsed), 0)                                              AS avg_elapsed_ms,
             COALESCE(MAX(item_count), 0)                                           AS largest_drop_items,
             COALESCE(SUM(CASE WHEN mirror_status = 'DELIVERED' THEN 1 ELSE 0 END), 0) AS mirror_delivered,
             COALESCE(SUM(CASE WHEN mirror_status = 'PARTIAL' THEN 1 ELSE 0 END), 0)   AS mirror_partial,
             COALESCE(SUM(CASE WHEN mirror_status = 'FAILED' THEN 1 ELSE 0 END), 0)    AS mirror_failed,
             COALESCE(SUM(CASE WHEN mirror_status = 'PAUSED' THEN 1 ELSE 0 END), 0)    AS mirror_paused,
             COALESCE(SUM(mirror_delivered_count), 0)                                  AS mirror_items
           FROM broadcast_log
           WHERE completed_at >= ? AND completed_at < ?`
        ).bind(startMs, endMs),
        env.DB.prepare('SELECT * FROM sharing_destination WHERE id = 1'),
      ]);
      mirrorDestRow = ((batchResults[5]?.results || [])[0] || null) as Record<string, unknown> | null;
    } catch {
      batchResults = await env.DB.batch([
        ...commonStatements,
        env.DB.prepare(
          `SELECT
             COUNT(*)                         AS batches_shipped,
             COALESCE(SUM(item_count), 0)     AS posts_queued,
             COALESCE(SUM(delivered_count), 0) AS total_deliveries,
             COALESCE(AVG(elapsed), 0)        AS avg_elapsed_ms,
             COALESCE(MAX(item_count), 0)     AS largest_drop_items
           FROM broadcast_log
           WHERE completed_at >= ? AND completed_at < ?`
        ).bind(startMs, endMs),
      ]);
    }

    const subRow = ((batchResults[0]?.results || [])[0] || {}) as Record<string, number>;
    const evRows = (batchResults[1]?.results || []) as Array<{ event_type: string; cnt: number }>;
    const latestRow = ((batchResults[2]?.results || [])[0] || null) as {
      completed_at?: number;
      item_count?: number;
    } | null;
    const emojiRows = (batchResults[3]?.results || []) as Array<{ emoji: string; cnt: number }>;
    const bcastRow = ((batchResults[4]?.results || [])[0] || {}) as Record<string, number>;

    const evMap: Record<string, number> = {};
    for (const r of evRows) {
      evMap[r.event_type] = Number(r.cnt || 0);
    }

    return {
      approvedActive: Number(subRow.approved_active || 0),
      pendingReview: Number(subRow.pending_review || 0),
      premiumCount: Number(subRow.premium_count || 0),
      newApprovals: evMap['SUBSCRIBER_APPROVED'] || 0,
      blockedCount: evMap['BLOCK_CHURN'] || 0,
      removedCount: evMap['SUBSCRIBER_REMOVED'] || 0,
      rejoinedCount: evMap['UNBLOCK_REJOIN'] || 0,
      batchesShipped: Number(bcastRow.batches_shipped || 0),
      postsQueued: Number(bcastRow.posts_queued || 0),
      totalDeliveries: Number(bcastRow.total_deliveries || 0),
      avgElapsedMs: Number(bcastRow.avg_elapsed_ms || 0),
      largestDropItems: Number(bcastRow.largest_drop_items || 0),
      latestDrop:
        latestRow && latestRow.completed_at
          ? {
              completedAt: Number(latestRow.completed_at),
              itemCount: Number(latestRow.item_count || 0),
            }
          : null,
      reactionCount: evMap['CONTENT_REACTION'] || 0,
      topReactions: emojiRows.map((r) => ({
        emoji: String(r.emoji),
        count: Number(r.cnt || 0),
      })),
      mirrorBatchesDelivered: Number(bcastRow.mirror_delivered || 0),
      mirrorBatchesPartial: Number(bcastRow.mirror_partial || 0),
      mirrorBatchesFailed: Number(bcastRow.mirror_failed || 0),
      mirrorBatchesPaused: Number(bcastRow.mirror_paused || 0),
      mirrorItemsDelivered: Number(bcastRow.mirror_items || 0),
      mirrorDestination: rowToMirrorDestination(mirrorDestRow),
    };
  },

  /**
   * Single D1 batch reading the high-value permanent tables for monthly .sql backup.
   * Deliberately excludes disposable telemetry_events.
   */
  async getBackupTables(env: Env): Promise<BackupTableDump> {
    const cap = CONFIG.MAX_BACKUP_ROWS_PER_TABLE;
    try {
      const batchResults = await env.DB.batch([
        env.DB.prepare('SELECT * FROM subscribers ORDER BY id ASC LIMIT ?').bind(cap),
        env.DB.prepare('SELECT * FROM source_config ORDER BY id ASC'),
        env.DB.prepare('SELECT * FROM sharing_destination ORDER BY id ASC'),
        env.DB.prepare('SELECT * FROM known_chats ORDER BY updated_at DESC LIMIT ?').bind(cap),
        env.DB.prepare('SELECT * FROM review_cards ORDER BY subscriber_id ASC, admin_id ASC LIMIT ?').bind(cap),
        env.DB.prepare('SELECT * FROM broadcast_log ORDER BY id ASC LIMIT ?').bind(cap),
      ]);

      return {
        subscribers: (batchResults[0]?.results || []) as Array<Record<string, unknown>>,
        sourceConfig: (batchResults[1]?.results || []) as Array<Record<string, unknown>>,
        sharingDestination: (batchResults[2]?.results || []) as Array<Record<string, unknown>>,
        knownChats: (batchResults[3]?.results || []) as Array<Record<string, unknown>>,
        reviewCards: (batchResults[4]?.results || []) as Array<Record<string, unknown>>,
        broadcastLog: (batchResults[5]?.results || []) as Array<Record<string, unknown>>,
      };
    } catch {
      try {
        const batchResults = await env.DB.batch([
          env.DB.prepare('SELECT * FROM subscribers ORDER BY id ASC LIMIT ?').bind(cap),
          env.DB.prepare('SELECT * FROM source_config ORDER BY id ASC'),
          env.DB.prepare('SELECT * FROM sharing_destination ORDER BY id ASC'),
          env.DB.prepare('SELECT * FROM review_cards ORDER BY subscriber_id ASC, admin_id ASC LIMIT ?').bind(cap),
          env.DB.prepare('SELECT * FROM broadcast_log ORDER BY id ASC LIMIT ?').bind(cap),
        ]);

        return {
          subscribers: (batchResults[0]?.results || []) as Array<Record<string, unknown>>,
          sourceConfig: (batchResults[1]?.results || []) as Array<Record<string, unknown>>,
          sharingDestination: (batchResults[2]?.results || []) as Array<Record<string, unknown>>,
          knownChats: [],
          reviewCards: (batchResults[3]?.results || []) as Array<Record<string, unknown>>,
          broadcastLog: (batchResults[4]?.results || []) as Array<Record<string, unknown>>,
        };
      } catch {
        const batchResults = await env.DB.batch([
          env.DB.prepare('SELECT * FROM subscribers ORDER BY id ASC LIMIT ?').bind(cap),
          env.DB.prepare('SELECT * FROM source_config ORDER BY id ASC'),
          env.DB.prepare('SELECT * FROM review_cards ORDER BY subscriber_id ASC, admin_id ASC LIMIT ?').bind(cap),
          env.DB.prepare('SELECT * FROM broadcast_log ORDER BY id ASC LIMIT ?').bind(cap),
        ]);

        return {
          subscribers: (batchResults[0]?.results || []) as Array<Record<string, unknown>>,
          sourceConfig: (batchResults[1]?.results || []) as Array<Record<string, unknown>>,
          sharingDestination: [],
          knownChats: [],
          reviewCards: (batchResults[2]?.results || []) as Array<Record<string, unknown>>,
          broadcastLog: (batchResults[3]?.results || []) as Array<Record<string, unknown>>,
        };
      }
    }
  },

  /**
   * Monthly telemetry pruning honoring CONFIG.TELEMETRY_RETENTION_DAYS (90 days).
   */
  async pruneOldTelemetry(env: Env): Promise<number> {
    const cutoff = Date.now() - CONFIG.TELEMETRY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const res = await env.DB.prepare('DELETE FROM telemetry_events WHERE created_at < ?')
      .bind(cutoff)
      .run();
    return Number(res.meta.changes || 0);
  },
};
