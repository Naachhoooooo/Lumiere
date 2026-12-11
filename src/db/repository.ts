// ============================================================================
// LUMIERE V12.1 — CLOUDFLARE D1 REPOSITORY (Indexed, Batched, Write-Hygiene)
// ============================================================================

import { CONFIG, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChat, TgUser } from '../types/telegram';
import { TelegramAPI } from '../telegram/client';

export type SubscriberStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'BLOCKED';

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
}

export interface BroadcastLogInput {
  sourceId: string;
  sourceTitle: string;
  itemCount: number;
  subscriberCount: number;
  deliveredCount: number;
  failedCount: number;
  blockedCount: number;
  elapsed: number;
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
  lastBroadcast: {
    completedAt: number;
    deliveredCount: number;
    failedCount: number;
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
}

export interface BackupTableDump {
  subscribers: Array<Record<string, unknown>>;
  sourceConfig: Array<Record<string, unknown>>;
  sharingDestination: Array<Record<string, unknown>>;
  reviewCards: Array<Record<string, unknown>>;
  broadcastLog: Array<Record<string, unknown>>;
}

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
   * Atomic conditional moderation transition: prevents double-processing when
   * two admins tap Approve/Reject simultaneously.
   */
  async processPendingModerationAtomic(
    env: Env,
    targetUserId: number,
    isApprove: boolean,
    reviewer: ReviewerInfo,
    now: number
  ): Promise<boolean> {
    const nextStatus: SubscriberStatus = isApprove ? 'APPROVED' : 'REJECTED';
    const res = await env.DB.prepare(
      `UPDATE subscribers SET
         status           = ?,
         approved_at      = CASE WHEN ? = 1 THEN ? ELSE approved_at END,
         rejected_at      = CASE WHEN ? = 0 THEN ? ELSE rejected_at END,
         reviewed_by_id   = ?,
         reviewed_by_name = ?,
         reviewed_by_user = ?,
         updated_at       = ?
       WHERE id = ? AND status = 'PENDING'`
    )
      .bind(
        nextStatus,
        isApprove ? 1 : 0,
        now,
        isApprove ? 1 : 0,
        now,
        reviewer.id,
        reviewer.name,
        reviewer.username,
        now,
        targetUserId
      )
      .run();

    return Number(res.meta.changes || 0) > 0;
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
      const row = await env.DB.prepare(
        'SELECT chat_id, chat_title, chat_type, chat_username, configured_by_id, updated_at FROM sharing_destination WHERE id = 1'
      ).first<{
        chat_id: string;
        chat_title: string;
        chat_type: string;
        chat_username: string;
        configured_by_id: number;
        updated_at: number;
      }>();
      if (!row || !row.chat_id) return null;
      return {
        chatId: String(row.chat_id),
        chatTitle: String(row.chat_title || 'Destination'),
        chatType: String(row.chat_type || 'unknown'),
        chatUsername: String(row.chat_username || ''),
        configuredById: Number(row.configured_by_id || 0),
        updatedAt: Number(row.updated_at || 0),
      };
    } catch {
      // Graceful fallback if migration 0002 has not been applied yet
      return null;
    }
  },

  async setSharingDestination(
    env: Env,
    dest: Omit<SharingDestinationRecord, 'updatedAt'>
  ): Promise<void> {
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
        Date.now()
      )
      .run();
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
        env.DB.prepare(
          'SELECT chat_id, chat_title, chat_type, chat_username, configured_by_id, updated_at FROM sharing_destination WHERE id = 1'
        ),
      ]);
      const cntRow = (batchResults[0]?.results?.[0] || {}) as { cnt?: number };
      const destRow = (batchResults[1]?.results?.[0] || null) as {
        chat_id?: string;
        chat_title?: string;
        chat_type?: string;
        chat_username?: string;
        configured_by_id?: number;
        updated_at?: number;
      } | null;

      return {
        approvedCount: Number(cntRow.cnt || 0),
        destination:
          destRow && destRow.chat_id
            ? {
                chatId: String(destRow.chat_id),
                chatTitle: String(destRow.chat_title || 'Destination'),
                chatType: String(destRow.chat_type || 'unknown'),
                chatUsername: String(destRow.chat_username || ''),
                configuredById: Number(destRow.configured_by_id || 0),
                updatedAt: Number(destRow.updated_at || 0),
              }
            : null,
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

    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }
  },

  /**
   * O(1)-read /userlist summary: 1 D1 batch (counts + bounded pending preview).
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
        Date.now()
      )
      .run();
  },

  /**
   * Single D1 batch for /insights (1 subrequest, 1 connection, atomic snapshot).
   */
  async getInsightsSnapshot(env: Env): Promise<InsightsData> {
    const now = Date.now();
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    const batchResults = await env.DB.batch([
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
    ]);

    const statusCounts: Record<string, number> = {};
    const statusRows = (batchResults[0]?.results || []) as Array<{ status: string; cnt: number }>;
    for (const r of statusRows) {
      statusCounts[r.status] = Number(r.cnt || 0);
    }

    const agg = ((batchResults[1]?.results || [])[0] || {}) as Record<string, number>;
    const lastRow = ((batchResults[2]?.results || [])[0] || null) as Record<string, number> | null;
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
      lastBroadcast:
        lastRow && lastRow.completed_at
          ? {
              completedAt: Number(lastRow.completed_at),
              deliveredCount: Number(lastRow.delivered_count || 0),
              failedCount: Number(lastRow.failed_count || 0),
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
    const batchResults = await env.DB.batch([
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
        `SELECT
           COUNT(*)                         AS batches_shipped,
           COALESCE(SUM(item_count), 0)     AS posts_queued,
           COALESCE(SUM(delivered_count), 0) AS total_deliveries,
           COALESCE(AVG(elapsed), 0)        AS avg_elapsed_ms,
           COALESCE(MAX(item_count), 0)     AS largest_drop_items
         FROM broadcast_log
         WHERE completed_at >= ? AND completed_at < ?`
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
    ]);

    const subRow = ((batchResults[0]?.results || [])[0] || {}) as Record<string, number>;
    const evRows = (batchResults[1]?.results || []) as Array<{ event_type: string; cnt: number }>;
    const bcastRow = ((batchResults[2]?.results || [])[0] || {}) as Record<string, number>;
    const latestRow = ((batchResults[3]?.results || [])[0] || null) as {
      completed_at?: number;
      item_count?: number;
    } | null;
    const emojiRows = (batchResults[4]?.results || []) as Array<{ emoji: string; cnt: number }>;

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
    };
  },

  /**
   * Single D1 batch reading the high-value permanent tables for monthly .sql backup.
   * Deliberately excludes disposable telemetry_events.
   */
  async getBackupTables(env: Env): Promise<BackupTableDump> {
    const cap = CONFIG.MAX_BACKUP_ROWS_PER_TABLE;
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
      reviewCards: (batchResults[3]?.results || []) as Array<Record<string, unknown>>,
      broadcastLog: (batchResults[4]?.results || []) as Array<Record<string, unknown>>,
    };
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
