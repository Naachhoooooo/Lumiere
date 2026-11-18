// ============================================================================
// LUMIERE BOT — DATABASE LAYER (D1 STORAGE ENGINE & BROADCAST QUEUE)
// ============================================================================

import { CONFIG, getCreds } from './config.js';
import { TelegramAPI } from './telegram.js';

export async function ensureSchemaMigrations(env) {
  try {
    const existing = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_telemetry_type_time'"
    ).first();
    if (!existing) {
      await env.DB.prepare(
        'CREATE INDEX idx_telemetry_type_time ON telemetry_events (event_type, created_at)'
      ).run();
    }
  } catch (_) { /* safe to ignore */ }
}

export const StorageEngine = {
  _rowToUser(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      username: row.username || '',
      status: row.status,
      isPremium: Boolean(row.is_premium),
      totalDeliveries: Number(row.total_deliveries || 0),
      totalInteractions: Number(row.total_interactions || 0),
      lastActiveAt: row.last_active_at ? Number(row.last_active_at) : null,
      lastDeliveredAt: row.last_delivered_at ? Number(row.last_delivered_at) : null,
      requestedAt: Number(row.requested_at || 0),
      approvedAt: row.approved_at ? Number(row.approved_at) : null,
      rejectedAt: row.rejected_at ? Number(row.rejected_at) : null,
      reviewedBy: row.reviewed_by_id ? {
        id: Number(row.reviewed_by_id),
        name: row.reviewed_by_name || '',
        username: row.reviewed_by_user || 'N/A'
      } : null
    };
  },

  async recordUserActivity(env, fromObj) {
    if (!fromObj || !fromObj.id) return;
    const now = Date.now();
    const isPrem = fromObj.is_premium ? 1 : 0;
    try {
      await env.DB.prepare(`
        UPDATE subscribers SET
          is_premium         = ?,
          last_active_at     = ?,
          total_interactions = COALESCE(total_interactions, 0) + 1,
          updated_at         = ?
        WHERE id = ?
      `).bind(isPrem, now, now, Number(fromObj.id)).run();
    } catch (_) { }
  },

  async logTelemetryEvent(env, userId, eventType, broadcastId = 0, metadata = null) {
    try {
      await env.DB.prepare(`
        INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).bind(
        Number(userId),
        String(eventType),
        Number(broadcastId || 0),
        metadata ? JSON.stringify(metadata) : null,
        Date.now()
      ).run();
    } catch (_) { }
  },

  async getUser(env, chatId) {
    const row = await env.DB.prepare('SELECT * FROM subscribers WHERE id = ?')
      .bind(Number(chatId)).first();
    return this._rowToUser(row);
  },

  async saveUser(env, user) {
    const now = Date.now();
    await env.DB.prepare(`
      INSERT INTO subscribers
        (id, first_name, last_name, username, status,
         is_premium, total_deliveries, total_interactions, last_active_at,
         requested_at, approved_at, rejected_at,
         reviewed_by_id, reviewed_by_name, reviewed_by_user, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        first_name       = excluded.first_name,
        last_name        = excluded.last_name,
        username         = excluded.username,
        status           = excluded.status,
        is_premium       = excluded.is_premium,
        last_active_at   = excluded.last_active_at,
        approved_at      = excluded.approved_at,
        rejected_at      = excluded.rejected_at,
        reviewed_by_id   = excluded.reviewed_by_id,
        reviewed_by_name = excluded.reviewed_by_name,
        reviewed_by_user = excluded.reviewed_by_user,
        updated_at       = excluded.updated_at
    `).bind(
      Number(user.id),
      user.firstName || '',
      user.lastName || '',
      user.username || '',
      user.status,
      user.isPremium ? 1 : 0,
      user.totalDeliveries || 0,
      user.totalInteractions || 0,
      user.lastActiveAt || now,
      user.requestedAt || now,
      user.approvedAt ?? null,
      user.rejectedAt ?? null,
      user.reviewedBy?.id ?? null,
      user.reviewedBy?.name || '',
      user.reviewedBy?.username || '',
      now
    ).run();
  },

  async removeUser(env, chatId) {
    await env.DB.prepare('DELETE FROM subscribers WHERE id = ?')
      .bind(Number(chatId)).run();
  },

  async updateUserStatus(env, chatId, status) {
    const now = Date.now();
    const blockedAt = status === 'BLOCKED' ? now : null;
    await env.DB.prepare(
      'UPDATE subscribers SET status = ?, blocked_at = COALESCE(blocked_at, ?), updated_at = ? WHERE id = ?'
    ).bind(status, blockedAt, now, Number(chatId)).run();
  },

  async markUsersBlockedBatch(env, blockedIdSet) {
    if (!blockedIdSet || blockedIdSet.size === 0) return;
    const now = Date.now();
    const stmts = Array.from(blockedIdSet).map(id =>
      env.DB.prepare(
        "UPDATE subscribers SET status = 'BLOCKED', blocked_at = COALESCE(blocked_at, ?), updated_at = ? WHERE id = ?"
      ).bind(now, now, Number(id))
    );
    await env.DB.batch(stmts);
  },

  async getAllUsers(env) {
    const { results } = await env.DB.prepare('SELECT * FROM subscribers').all();
    return (results || []).map(r => this._rowToUser(r));
  },

  async getApprovedUsers(env) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM subscribers WHERE status = 'APPROVED'"
    ).all();
    return (results || []).map(r => this._rowToUser(r));
  },

  async saveReviewCards(env, subscriberId, cards) {
    if (!cards || cards.length === 0) return;
    const stmts = cards.map(c =>
      env.DB.prepare(
        'INSERT OR REPLACE INTO review_cards (subscriber_id, admin_id, message_id) VALUES (?, ?, ?)'
      ).bind(Number(subscriberId), Number(c.adminId), Number(c.messageId))
    );
    await env.DB.batch(stmts);
  },

  async getReviewCards(env, subscriberId) {
    const { results } = await env.DB.prepare(
      'SELECT admin_id, message_id FROM review_cards WHERE subscriber_id = ?'
    ).bind(Number(subscriberId)).all();
    return (results || []).map(r => ({ adminId: Number(r.admin_id), messageId: Number(r.messageId) }));
  },

  async clearReviewCards(env, subscriberId) {
    await env.DB.prepare('DELETE FROM review_cards WHERE subscriber_id = ?')
      .bind(Number(subscriberId)).run();
  }
};

export const BroadcastQueue = {
  async ensureSourceSynced(env, liveChatObj = null, forceRefresh = false) {
    const { SOURCE_ID } = getCreds(env);
    if (!SOURCE_ID) {
      return { sourceId: 'NOT_SET', sourceTitle: 'Not Configured', sourceType: 'unknown' };
    }

    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO queue_state (id) VALUES (1)'),
      env.DB.prepare('INSERT OR IGNORE INTO source_config (id) VALUES (1)')
    ]);

    const row = await env.DB.prepare('SELECT * FROM source_config WHERE id = 1').first();
    const dbSourceId = row ? String(row.source_id || '') : '';
    const sourceChanged = dbSourceId !== SOURCE_ID;
    let title = row?.source_title || 'Source';
    let type = row?.source_type || 'unknown';
    if (liveChatObj?.title) {
      title = liveChatObj.title;
      type = liveChatObj.type || 'unknown';
    } else if (sourceChanged || forceRefresh || (row && (title === 'Not Linked' || title === 'Source'))) {
      const chatInfo = await TelegramAPI.getChat(env, SOURCE_ID);
      if (chatInfo?.title) {
        title = chatInfo.title;
        type = chatInfo.type || 'unknown';
      }
    }
    const validTypes = ['channel', 'supergroup', 'group', 'unknown'];
    if (!validTypes.includes(type)) type = 'unknown';

    if (sourceChanged) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM queue_items WHERE source_id != ?').bind(SOURCE_ID),
        env.DB.prepare(`
          UPDATE queue_state SET
            source_id = ?, is_active = 0, opened_at = 0, expires_at = 0,
            drift_count = 0, panel_messages_json = '[]',
            worker_locked_until = 0, cursor_subscriber = 0,
            wave_sent = 0, wave_failed = 0, wave_blocked = 0
          WHERE id = 1
        `).bind(SOURCE_ID),
        env.DB.prepare(`
          UPDATE source_config SET source_id = ?, source_title = ?, source_type = ?, synced_at = ?
          WHERE id = 1
        `).bind(SOURCE_ID, title, type, Date.now())
      ]);
    } else if (
      forceRefresh ||
      (liveChatObj?.title && (liveChatObj.title !== row?.source_title || type !== row?.source_type))
    ) {
      await env.DB.prepare(
        'UPDATE source_config SET source_title = ?, source_type = ?, synced_at = ? WHERE id = 1'
      ).bind(title, type, Date.now()).run();
    }
    return { sourceId: SOURCE_ID, sourceTitle: title, sourceType: type };
  },

  async getMeta(env) {
    const sourceInfo = await this.ensureSourceSynced(env);
    const row = await env.DB.prepare('SELECT * FROM queue_state WHERE id = 1').first();
    if (!row) {
      return {
        sourceId: sourceInfo.sourceId,
        sourceTitle: sourceInfo.sourceTitle,
        sourceType: sourceInfo.sourceType,
        active: false,
        openedAt: 0,
        expiresAt: 0,
        driftCount: 0,
        maxDrifts: CONFIG.MAX_DRIFTS,
        panelMessages: [],
        workerLockedUntil: 0,
        cursorSubscriber: 0,
        waveSent: 0,
        waveFailed: 0,
        waveBlocked: 0
      };
    }
    return {
      sourceId: sourceInfo.sourceId,
      sourceTitle: sourceInfo.sourceTitle,
      sourceType: sourceInfo.sourceType,
      active: Boolean(row.is_active),
      openedAt: Number(row.opened_at),
      expiresAt: Number(row.expires_at),
      driftCount: Number(row.drift_count),
      maxDrifts: Number(row.max_drifts || CONFIG.MAX_DRIFTS),
      panelMessages: row.panel_messages_json ? JSON.parse(row.panel_messages_json) : [],
      workerLockedUntil: Number(row.worker_locked_until || 0),
      cursorSubscriber: Number(row.cursor_subscriber || 0),
      waveSent: Number(row.wave_sent || 0),
      waveFailed: Number(row.wave_failed || 0),
      waveBlocked: Number(row.wave_blocked || 0)
    };
  },

  async setMeta(env, meta) {
    await env.DB.prepare(`
      UPDATE queue_state SET
        source_id           = ?,
        is_active           = ?,
        opened_at           = ?,
        expires_at          = ?,
        drift_count         = ?,
        max_drifts          = ?,
        panel_messages_json = ?
      WHERE id = 1
    `).bind(
      meta.sourceId || getCreds(env).SOURCE_ID,
      meta.active ? 1 : 0,
      meta.openedAt,
      meta.expiresAt,
      meta.driftCount,
      meta.maxDrifts,
      JSON.stringify(meta.panelMessages || [])
    ).run();
  },

  async getItems(env) {
    const { SOURCE_ID } = getCreds(env);
    const { results } = await env.DB.prepare(
      'SELECT source_id AS fromChatId, message_id AS messageId, enqueued_at AS enqueuedAt FROM queue_items WHERE source_id = ? ORDER BY message_id ASC'
    ).bind(SOURCE_ID).all();
    return results || [];
  },

  async clear(env) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM queue_items'),
      env.DB.prepare(`
        UPDATE queue_state SET
          is_active = 0, opened_at = 0, expires_at = 0, drift_count = 0,
          panel_messages_json = '[]', cursor_subscriber = 0,
          wave_sent = 0, wave_failed = 0, wave_blocked = 0
        WHERE id = 1
      `)
    ]);
  },

  async logCompletedBroadcast(env, logData) {
    await env.DB.prepare(`
      INSERT INTO broadcast_log
        (source_id, source_title, item_count, subscriber_count,
         delivered_count, failed_count, blocked_count, elapsed, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      String(logData.sourceId),
      String(logData.sourceTitle),
      Number(logData.itemCount),
      Number(logData.subscriberCount),
      Number(logData.deliveredCount),
      Number(logData.failedCount),
      Number(logData.blockedCount),
      Number(logData.elapsed),
      Date.now()
    ).run();
  },

  async enqueueMessage(env, chatObj, messageId) {
    const sourceInfo = await this.ensureSourceSynced(env, chatObj, false);
    const sourceId = String(chatObj.id);
    const now = Date.now();
    const insertRes = await env.DB.prepare(
      'INSERT OR IGNORE INTO queue_items (source_id, message_id, enqueued_at) VALUES (?, ?, ?)'
    ).bind(sourceId, Number(messageId), now).run();
    if (insertRes.meta.changes === 0) return { duplicate: true };
    const baseExpires = now + CONFIG.BASE_WINDOW_MS;
    const activateRes = await env.DB.prepare(`
      UPDATE queue_state SET
        source_id = ?, is_active = 1, opened_at = ?, expires_at = ?,
        drift_count = 0, max_drifts = ?, panel_messages_json = '[]'
      WHERE id = 1 AND is_active = 0
    `).bind(sourceId, now, baseExpires, CONFIG.MAX_DRIFTS).run();
    const countRow = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM queue_items WHERE source_id = ?'
    ).bind(sourceId).first();
    const itemCount = Number(countRow?.cnt || 1);
    const meta = await this.getMeta(env);
    if (activateRes.meta.changes > 0) {
      return { firstMessage: true, meta, itemCount, sourceInfo };
    }
    const remainingMs = meta.expiresAt - now;
    const hardCeiling = meta.openedAt + CONFIG.MAX_WINDOW_MS;
    if (
      remainingMs < CONFIG.AUTO_DRIFT_THRESHOLD_MS &&
      meta.driftCount < CONFIG.MAX_DRIFTS &&
      meta.expiresAt < hardCeiling
    ) {
      meta.driftCount += 1;
      meta.expiresAt = Math.min(hardCeiling, meta.expiresAt + CONFIG.DRIFT_STEP_MS);
      await this.setMeta(env, meta);
    }
    return { firstMessage: false, meta, itemCount, sourceInfo };
  },

  async extendWindowManually(env) {
    const meta = await this.getMeta(env);
    if (!meta.active) return { ok: false, reason: 'Queue is no longer active.' };
    const hardCeiling = meta.openedAt + CONFIG.MAX_WINDOW_MS;
    if (meta.driftCount >= CONFIG.MAX_DRIFTS || meta.expiresAt >= hardCeiling) {
      return { ok: false, reason: 'Maximum 20-minute window limit reached (3/3 extensions used).' };
    }
    meta.driftCount += 1;
    meta.expiresAt = Math.min(hardCeiling, meta.expiresAt + CONFIG.DRIFT_STEP_MS);
    await this.setMeta(env, meta);
    return { ok: true, meta };
  }
};
