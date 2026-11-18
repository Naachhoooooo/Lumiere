// ============================================================================
// LUMIERE BOT — BROADCASTER ENGINE
// ============================================================================

import { CONFIG, MAX_SUBREQUEST_BUDGET_PER_WAVE, getCreds, sleep } from './config.js';
import { TelegramAPI } from './telegram.js';
import { StorageEngine, BroadcastQueue } from './database.js';
import { sendInitialQueuePanels, syncQueuePanelsAcrossAdmins } from './ui.js';

export async function executeBroadcastNow(env, workerOrigin = null) {
  const now = Date.now();

  const lockRes = await env.DB.prepare(
    'UPDATE queue_state SET worker_locked_until = ? WHERE id = 1 AND worker_locked_until < ?'
  ).bind(now + 55000, now).run();
  if (lockRes.meta.changes === 0) return;

  let shouldChainNextWave = false;
  const originUrl = workerOrigin || (env.WORKER_URL ? String(env.WORKER_URL).replace(/\/$/, '') : null);

  try {
    const meta = await BroadcastQueue.getMeta(env);
    const items = await BroadcastQueue.getItems(env);

    if (items.length === 0) {
      await BroadcastQueue.clear(env);
      return;
    }

    const { ADMIN_IDS, SOURCE_ID } = getCreds(env);
    const allSubscribers = await StorageEngine.getApprovedUsers(env);
    allSubscribers.sort((a, b) => a.id - b.id);

    if (allSubscribers.length === 0) {
      await BroadcastQueue.clear(env);
      for (const adminId of ADMIN_IDS) {
        await TelegramAPI.sendMessage(
          env, adminId,
          `<b>Broadcast Aborted</b>\n\nThe queue (${items.length} items) was cleared because there are currently 0 approved subscribers.`
        );
      }
      return;
    }

    const cursorId = meta.cursorSubscriber;
    const remainingSubscribers = allSubscribers.filter(u => u.id > cursorId);

    if (cursorId === 0) {
      await env.DB.prepare('UPDATE queue_state SET opened_at = ? WHERE id = 1').bind(now).run();
      await syncQueuePanelsAcrossAdmins(
        env,
        `<b>Broadcast Dispatched</b>\n\nProcessing ${items.length} queued item(s) for delivery to ${allSubscribers.length} active subscriber(s)...`,
        null,
        meta
      );
    }

    const chunksPerUser = Math.max(1, Math.ceil(items.length / 100));
    const maxUsersThisWave = Math.max(1, Math.floor(MAX_SUBREQUEST_BUDGET_PER_WAVE / chunksPerUser));
    const currentBatch = remainingSubscribers.slice(0, maxUsersThisWave);
    const hasMoreSubscribers = remainingSubscribers.length > maxUsersThisWave;

    const stats = await dispatchBulkBatches(env, currentBatch, items);

    const totalSent = meta.waveSent + stats.sentCount;
    const totalFailed = meta.waveFailed + stats.failCount;
    const totalBlocked = meta.waveBlocked + stats.newlyBlockedCount;

    if (hasMoreSubscribers) {
      const nextCursorId = currentBatch[currentBatch.length - 1].id;
      await env.DB.prepare(`
        UPDATE queue_state SET
          is_active         = 1,
          expires_at        = 0,
          cursor_subscriber = ?,
          wave_sent         = ?,
          wave_failed       = ?,
          wave_blocked      = ?
        WHERE id = 1
      `).bind(nextCursorId, totalSent, totalFailed, totalBlocked).run();
      shouldChainNextWave = true;
      return;
    }

    const dispatchStart = cursorId === 0 ? now : Number(meta.openedAt || now);
    const elapsed = Date.now() - dispatchStart;
    const maxMsgId = Number(items[items.length - 1].messageId);

    await env.DB.prepare('DELETE FROM queue_items WHERE source_id = ? AND message_id <= ?')
      .bind(SOURCE_ID, maxMsgId).run();

    const leftoverRow = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM queue_items WHERE source_id = ?'
    ).bind(SOURCE_ID).first();
    const leftoverCount = Number(leftoverRow?.cnt || 0);

    if (leftoverCount === 0) {
      await env.DB.prepare(`
        UPDATE queue_state SET
          is_active = 0, opened_at = 0, expires_at = 0, drift_count = 0,
          panel_messages_json = '[]', cursor_subscriber = 0,
          wave_sent = 0, wave_failed = 0, wave_blocked = 0
        WHERE id = 1
      `).run();
    } else {
      const newOpenedAt = Date.now();
      const newExpiresAt = newOpenedAt + CONFIG.BASE_WINDOW_MS;
      await env.DB.prepare(`
        UPDATE queue_state SET
          is_active = 1, opened_at = ?, expires_at = ?, drift_count = 0,
          panel_messages_json = '[]', cursor_subscriber = 0,
          wave_sent = 0, wave_failed = 0, wave_blocked = 0
        WHERE id = 1
      `).bind(newOpenedAt, newExpiresAt).run();
      const freshMeta = await BroadcastQueue.getMeta(env);
      await sendInitialQueuePanels(env, freshMeta, leftoverCount);
    }

    await BroadcastQueue.logCompletedBroadcast(env, {
      sourceId: SOURCE_ID,
      sourceTitle: meta.sourceTitle,
      itemCount: items.length,
      subscriberCount: allSubscribers.length,
      deliveredCount: totalSent,
      failedCount: totalFailed,
      blockedCount: totalBlocked,
      elapsed
    });

    const elapsedDisplay = (elapsed / 1000).toFixed(1);
    const summary =
      `<b>Broadcast Complete</b>\n\n` +
      `• <b>Items Processed:</b> ${items.length} / ${items.length}\n` +
      `• <b>Subscribers Reached:</b> ${allSubscribers.length - totalBlocked}\n` +
      `• <b>Total Deliveries:</b> ${totalSent}\n` +
      `• <b>Failed / Blocked / Deleted:</b> ${totalFailed}\n` +
      `• <b>Elapsed Time:</b> ${elapsedDisplay}s`;

    for (const adminId of ADMIN_IDS) {
      await TelegramAPI.sendMessage(env, adminId, summary);
    }
  } finally {
    await env.DB.prepare('UPDATE queue_state SET worker_locked_until = 0 WHERE id = 1').run();

    if (shouldChainNextWave && originUrl) {
      const { BOT_TOKEN } = getCreds(env);
      await fetch(`${originUrl}/internal-chain`, {
        method: 'POST',
        headers: { 'X-Relay-Auth': BOT_TOKEN }
      }).catch(err => console.error('Relay handoff warn (cron will auto-resume):', err.message));
    }
  }
}

async function dispatchBulkBatches(env, subscribers, items) {
  const fromChatId = String(items[0].fromChatId);
  const allMsgIds = items.map(i => Number(i.messageId));
  const lastBroadcastMsgId = allMsgIds[allMsgIds.length - 1] || 0;

  const msgChunks = [];
  for (let c = 0; c < allMsgIds.length; c += 100) {
    msgChunks.push(allMsgIds.slice(c, c + 100));
  }

  const subMap = new Map(subscribers.map(s => [Number(s.id), s]));
  const runningDeliveries = new Map(
    subscribers.map(s => [Number(s.id), Number(s.totalDeliveries || 0)])
  );
  const pulsedThisWave = new Set();
  let pulsesSentThisWave = 0;

  let sentCount = 0;
  let failCount = 0;
  const blockedIds = new Set();

  for (let chunkIdx = 0; chunkIdx < msgChunks.length; chunkIdx++) {
    const msgIds = msgChunks[chunkIdx];
    const activeSubs = subscribers.filter(sub => !blockedIds.has(sub.id));

    for (let i = 0; i < activeSubs.length; i += CONFIG.USER_CONCURRENCY) {
      const waveStart = Date.now();
      const userSlice = activeSubs.slice(i, i + CONFIG.USER_CONCURRENCY);

      const waveResults = await Promise.all(
        userSlice.map(async (sub) => {
          try {
            const { res, body } = await TelegramAPI.copyOrForwardMessages(
              env, sub.id, fromChatId, msgIds
            );
            return { sub, status: res.status, body };
          } catch (err) {
            return { sub, status: 500, body: {} };
          }
        })
      );

      const retries = [];
      let retryWaitSec = 2;

      const successfulSubs = [];
      for (const r of waveResults) {
        if (r.status === 200 && r.body.ok) {
          const copiedCount = Array.isArray(r.body.result) ? r.body.result.length : msgIds.length;
          sentCount += copiedCount;
          successfulSubs.push({ id: r.sub.id, count: copiedCount });
        } else if (r.status === 403) {
          blockedIds.add(r.sub.id);
          failCount += msgIds.length;
        } else if (r.status === 429) {
          if (r.body.parameters?.retry_after) {
            retryWaitSec = Math.max(retryWaitSec, Number(r.body.parameters.retry_after));
          }
          retries.push(r);
        } else {
          failCount += msgIds.length;
        }
      }

      if (successfulSubs.length > 0) {
        const now = Date.now();
        const updateStmts = successfulSubs.map(s =>
          env.DB.prepare(
            'UPDATE subscribers SET total_deliveries = COALESCE(total_deliveries, 0) + ?, last_delivered_at = ? WHERE id = ?'
          ).bind(Number(s.count), now, Number(s.id))
        );
        await env.DB.batch(updateStmts).catch(() => { });

        try {
          const milestoneCandidates = [];
          for (const s of successfulSubs) {
            const subId = Number(s.id);
            const prevCount = runningDeliveries.get(subId) || 0;
            const nextCount = prevCount + Number(s.count);
            runningDeliveries.set(subId, nextCount);

            const crossedMilestone =
              Math.floor(prevCount / CONFIG.PULSE_DELIVERY_STEP) <
              Math.floor(nextCount / CONFIG.PULSE_DELIVERY_STEP);

            if (
              crossedMilestone &&
              pulsesSentThisWave < CONFIG.MAX_PULSES_PER_WAVE &&
              !pulsedThisWave.has(subId)
            ) {
              const subObj = subMap.get(subId);
              const lastAct = subObj?.lastActiveAt || 0;
              if (!lastAct || (now - lastAct) > CONFIG.PULSE_SILENT_WINDOW_MS) {
                milestoneCandidates.push({ id: subId, totalDeliveries: nextCount });
              }
            }
          }

          if (milestoneCandidates.length > 0) {
            const fatigueCutoff = now - CONFIG.PULSE_FATIGUE_COOLDOWN_MS;
            const silentCutoff = now - CONFIG.PULSE_SILENT_WINDOW_MS;
            const candidateIds = milestoneCandidates.map(c => c.id);
            const placeholders = candidateIds.map(() => '?').join(',');

            const { results: recentPulseRows } = await env.DB.prepare(`
              SELECT user_id, event_type, created_at FROM telemetry_events
              WHERE user_id IN (${placeholders})
                AND event_type IN ('PULSE_PROMPT', 'PULSE_POSITIVE', 'PULSE_FATIGUE')
                AND created_at > ?
            `).bind(...candidateIds, fatigueCutoff).all();

            const blockedFromPulse = new Set();
            for (const row of (recentPulseRows || [])) {
              const uid = Number(row.user_id);
              const ts = Number(row.created_at || 0);
              if (row.event_type === 'PULSE_FATIGUE') {
                blockedFromPulse.add(uid);
              } else if (ts > silentCutoff) {
                blockedFromPulse.add(uid);
              }
            }

            const remainingQuota = CONFIG.MAX_PULSES_PER_WAVE - pulsesSentThisWave;
            const eligibleForPulse = milestoneCandidates
              .filter(c => !blockedFromPulse.has(c.id))
              .slice(0, remainingQuota);

            if (eligibleForPulse.length > 0) {
              const pulseMarkup = {
                inline_keyboard: [[
                  { text: "🔥 Keep 'em coming", callback_data: `pulse_pos_${lastBroadcastMsgId}` },
                  { text: '💤 Too frequent', callback_data: `pulse_fat_${lastBroadcastMsgId}` }
                ]]
              };

              const pulseEvents = [];
              for (const c of eligibleForPulse) {
                try {
                  const pulseText =
                    `🍿 <b>Lumiere Quick Check-In</b>\n\n` +
                    `You've received ${c.totalDeliveries} releases so far. How's the delivery pace feeling?`;
                  const sent = await TelegramAPI.sendMessage(env, c.id, pulseText, pulseMarkup);
                  if (sent?.message_id) {
                    pulsesSentThisWave += 1;
                    pulsedThisWave.add(c.id);
                    pulseEvents.push(
                      env.DB.prepare(`
                        INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
                        VALUES (?, 'PULSE_PROMPT', ?, ?, ?)
                      `).bind(
                        c.id,
                        Number(lastBroadcastMsgId),
                        JSON.stringify({ milestone: c.totalDeliveries }),
                        now
                      )
                    );
                  }
                } catch (_) { }
              }
              if (pulseEvents.length > 0) {
                await env.DB.batch(pulseEvents).catch(() => { });
              }
            }
          }
        } catch (_) { }
      }

      if (retries.length > 0) {
        await sleep(retryWaitSec * 1000);
        await Promise.all(
          retries.slice(0, 5).map(async (r) => {
            try {
              const { res } = await TelegramAPI.copyOrForwardMessages(
                env, r.sub.id, fromChatId, msgIds
              );
              if (res.status === 200) sentCount += msgIds.length;
              else failCount += msgIds.length;
            } catch {
              failCount += msgIds.length;
            }
          })
        );
      }

      if (i + CONFIG.USER_CONCURRENCY < activeSubs.length || chunkIdx + 1 < msgChunks.length) {
        const elapsed = Date.now() - waveStart;
        await sleep(Math.max(80, CONFIG.WAVE_WINDOW_MS - elapsed));
      }
    }
  }

  await StorageEngine.markUsersBlockedBatch(env, blockedIds);
  if (blockedIds.size > 0) {
    const churnStmts = Array.from(blockedIds).map(uid =>
      env.DB.prepare(
        "INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at) VALUES (?, 'BLOCK_CHURN', ?, ?, ?)"
      ).bind(Number(uid), Number(lastBroadcastMsgId), JSON.stringify({ reason: '403_BOT_BLOCKED' }), Date.now())
    );
    await env.DB.batch(churnStmts).catch(() => { });
  }
  return { sentCount, failCount, newlyBlockedCount: blockedIds.size };
}
