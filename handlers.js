// ============================================================================
// LUMIERE BOT — UPDATE, REACTION & COMMAND HANDLERS
// ============================================================================

import { getCreds, escapeHtml, formatTimeAgo, getFormattedIST } from './config.js';
import { TelegramAPI } from './telegram.js';
import { StorageEngine, BroadcastQueue } from './database.js';
import { getQueueControlKeyboard, buildQueuePanelText, syncQueuePanelsAcrossAdmins, buildProcessedSubscriberCardText, buildProcessedSubscriberCardKeyboard, sendInitialQueuePanels } from './ui.js';
import { executeBroadcastNow } from './broadcaster.js';

function isBroadcastablePost(msg) {
  if (!msg) return false;
  if (
    msg.pinned_message || msg.new_chat_members || msg.left_chat_member ||
    msg.new_chat_title || msg.new_chat_photo || msg.delete_chat_photo ||
    msg.group_chat_created || msg.supergroup_chat_created || msg.channel_chat_created
  ) return false;
  return Boolean(
    msg.text || msg.caption || msg.photo || msg.document ||
    msg.video || msg.audio || msg.animation
  );
}

export async function handleMessageReaction(env, reactionUpdate) {
  if (!reactionUpdate || !reactionUpdate.chat || !reactionUpdate.user) return;
  if (reactionUpdate.chat.type !== 'private') return;

  const userId = Number(reactionUpdate.user.id);
  if (!userId) return;

  const now = Date.now();
  const isPrem = reactionUpdate.user.is_premium ? 1 : 0;
  const newReactions = Array.isArray(reactionUpdate.new_reaction) ? reactionUpdate.new_reaction : [];
  const messageId = Number(reactionUpdate.message_id || 0);

  const stmts = [
    env.DB.prepare(`
      UPDATE subscribers SET
        is_premium         = ?,
        last_active_at     = ?,
        total_interactions = COALESCE(total_interactions, 0) + 1,
        updated_at         = ?
      WHERE id = ?
    `).bind(isPrem, now, now, userId)
  ];

  if (newReactions.length > 0) {
    const emojis = newReactions.map(r => r.emoji || r.custom_emoji_id || 'reaction');
    stmts.push(
      env.DB.prepare(`
        INSERT INTO telemetry_events (user_id, event_type, broadcast_id, metadata, created_at)
        VALUES (?, 'CONTENT_REACTION', ?, ?, ?)
      `).bind(userId, messageId, JSON.stringify({ emojis }), now)
    );
  }

  await env.DB.batch(stmts).catch(() => { });
}

export async function handleBotChatMemberUpdate(env, myChatMember) {
  if (!myChatMember || !myChatMember.chat) return;
  const chat = myChatMember.chat;
  if (chat.type === 'private') return;

  const oldStatus = myChatMember.old_chat_member?.status || 'left';
  const newStatus = myChatMember.new_chat_member?.status || '';

  const wasOut = oldStatus === 'left' || oldStatus === 'kicked';
  const isIn = newStatus === 'member' || newStatus === 'administrator' ||
    (newStatus === 'restricted' && myChatMember.new_chat_member?.is_member);

  if (!wasOut || !isIn) return;

  const { ADMIN_IDS } = getCreds(env);
  const chatTitle = chat.title || 'Unnamed Group/Channel';
  const chatId = String(chat.id);

  const announcement =
    `<b>Bot has been added to a new group/channel</b>\n\n` +
    `<b>Group/Channel Name :</b> <code>${escapeHtml(chatTitle)}</code>\n` +
    `<b>Group/Channel ID :</b> <code>${escapeHtml(chatId)}</code>`;

  for (const adminId of ADMIN_IDS) {
    await TelegramAPI.sendMessage(env, adminId, announcement);
  }
}

export async function handleSourcePost(env, post) {
  if (!isBroadcastablePost(post)) return;
  const { SOURCE_ID } = getCreds(env);
  if (!SOURCE_ID || String(post.chat.id) !== SOURCE_ID) return;
  const result = await BroadcastQueue.enqueueMessage(env, post.chat, post.message_id);
  if (result.duplicate) return;
  if (result.firstMessage) {
    await sendInitialQueuePanels(env, result.meta, result.itemCount);
  }
}

export async function handleMessage(env, ctx, msg, workerOrigin = null) {
  if (!isBroadcastablePost(msg)) return;
  if (msg.chat.type && msg.chat.type !== 'private') return;
  const { ADMIN_IDS } = getCreds(env);
  const chatId = Number(msg.chat.id);
  const text = (msg.text || '').trim();
  const isAdmin = ADMIN_IDS.includes(chatId);
  if (isAdmin) {
    await handleAdminMessage(env, ctx, chatId, text, workerOrigin);
    return;
  }
  await handleRegularUserMessage(env, ctx, msg);
}

async function handleAdminMessage(env, ctx, chatId, text, workerOrigin) {
  const { ADMIN_IDS } = getCreds(env);

  if (text === '/start' || text === '/help') {
    const sourceInfo = await BroadcastQueue.ensureSourceSynced(env, null, false);
    await TelegramAPI.sendMessage(
      env, chatId,
      `<b>Lumiere Moderator Control Panel</b>\n\n` +
      `<b>Queue Commands</b>\n` +
      `• <code>/status</code> — Active broadcast queue\n` +
      `• <code>/broadcast_now</code> — Immediate dispatch\n` +
      `• <code>/cancel</code> — Cancel broadcast queue\n\n` +
      `<b>Subscriber &amp; Vault Management</b>\n` +
      `• <code>/userlist</code> — Export user database\n` +
      `• <code>/insights</code> — On-demand telemetry analytics\n` +
      `• <code>/remove &lt;id&gt;</code> — User removal\n` +
      `• <code>/reload</code> — Sync latest credentials\n\n` +
      `<b>Name :</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
      `<b>ID :</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
    );
    return;
  }

  if (text === '/reload') {
    const sourceInfo = await BroadcastQueue.ensureSourceSynced(env, null, true);
    const modLines = [];
    for (const adminId of ADMIN_IDS) {
      const chat = await TelegramAPI.getChat(env, adminId);
      if (chat) {
        const name = `${chat.first_name || ''} ${chat.last_name || ''}`.trim() || 'Unknown';
        const username = chat.username ? `@${chat.username}` : 'N/A';
        modLines.push(`${escapeHtml(name)} - ${adminId} - ${escapeHtml(username)}`);
      } else {
        modLines.push(`<code>${adminId}</code> - N/A`);
      }
    }
    await TelegramAPI.sendMessage(
      env, chatId,
      `<b>Credentials Reloaded</b>\n\n` +
      `${modLines.join('\n')}\n\n` +
      `<b>Name :</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
      `<b>ID :</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
    );
    return;
  }

  if (text === '/status') {
    const meta = await BroadcastQueue.getMeta(env);
    const items = await BroadcastQueue.getItems(env);
    if (!meta.active || items.length === 0) {
      await TelegramAPI.sendMessage(env, chatId, `<b>Queue Status:</b> Inactive (0 items queued).`);
    } else {
      await TelegramAPI.sendMessage(env, chatId, buildQueuePanelText(meta, items.length), getQueueControlKeyboard());
    }
    return;
  }

  if (text === '/userlist') {
    await executeUserListCommand(env, chatId);
    return;
  }

  if (text === '/insights' || text === '/telemetry') {
    await executeInsightsCommand(env, chatId);
    return;
  }

  if (text.startsWith('/remove')) {
    await executeRemoveCommand(env, chatId, text);
    return;
  }

  if (text === '/broadcast_now') {
    const items = await BroadcastQueue.getItems(env);
    if (items.length === 0) {
      await TelegramAPI.sendMessage(
        env, chatId,
        `<b>Broadcast Queue Empty</b>\n\nThere are currently no items queued for dispatch.`
      );
      return;
    }
    ctx.waitUntil(executeBroadcastNow(env, workerOrigin));
    return;
  }

  if (text === '/cancel') {
    const meta = await BroadcastQueue.getMeta(env);
    await BroadcastQueue.clear(env);
    const cancelText = `<b>Broadcast Queue Cancelled</b>\n\nAll queued items have been cleared and the dispatch timer has been reset.`;
    if (meta.active && meta.panelMessages && meta.panelMessages.length > 0) {
      await syncQueuePanelsAcrossAdmins(env, cancelText, null, meta);
    } else {
      await TelegramAPI.sendMessage(env, chatId, cancelText);
    }
    return;
  }

  await TelegramAPI.sendMessage(
    env, chatId,
    `Direct uploads are disabled. Post media directly in your configured Source Channel/Group to queue a broadcast, or send <code>/help</code> for commands.`
  );
}

async function handleRegularUserMessage(env, ctx, msg) {
  const chatId = msg.chat.id;
  const user = await StorageEngine.getUser(env, chatId);
  if (!user) {
    await TelegramAPI.sendMessage(
      env, chatId,
      `<b>Welcome to Lumiere</b>\n\n` +
      `This is a private media distribution bridge. To receive automated release updates, please submit an access request below.`,
      { inline_keyboard: [[{ text: 'Request Access', callback_data: 'req_access' }]] }
    );
    return;
  }
  if (user.status === 'BLOCKED') {
    if (user.approvedAt) {
      await StorageEngine.updateUserStatus(env, chatId, 'APPROVED');
      ctx.waitUntil(StorageEngine.logTelemetryEvent(env, chatId, 'UNBLOCK_REJOIN'));
      await TelegramAPI.sendMessage(
        env, chatId,
        `<b>Welcome Back — Subscription Restored</b>\n\n` +
        `Your account has been reactivated. All new releases will be delivered to this chat automatically.`
      );
    } else {
      await TelegramAPI.sendMessage(
        env, chatId,
        `<b>Welcome to Lumiere</b>\n\n` +
        `This is a private media distribution bridge. To receive automated release updates, please submit an access request below.`,
        { inline_keyboard: [[{ text: 'Request Access', callback_data: 'req_access' }]] }
      );
    }
    return;
  }
  if (user.status === 'PENDING') {
    await TelegramAPI.sendMessage(
      env, chatId,
      `<b>Status: Pending Review</b>\n\n` +
      `Your access request is currently awaiting moderator approval. You will receive a notification as soon as access is granted.`
    );
    return;
  }
  if (user.status === 'REJECTED') {
    await TelegramAPI.sendMessage(
      env, chatId,
      `<b>Access Declined</b>\n\n` +
      `Your request to join this distribution network was not approved by the moderators.`
    );
    return;
  }
  if (user.status === 'APPROVED') {
    const requestedOrApproved = user.approvedAt || user.requestedAt;
    const membershipDate = requestedOrApproved
      ? new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(Number(requestedOrApproved)))
      : 'Recent';
    const releaseCount = Number(user.totalDeliveries || 0);

    await TelegramAPI.sendMessage(
      env, chatId,
      `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
      `All new releases and updates are automatically delivered directly to this chat.\n\n` +
      `• <b>Status:</b> <code>Approved Active</code>\n` +
      `• <b>Lifetime Receipts:</b> <code>${releaseCount}</code>\n` +
      `• <b>Membership:</b> <code>Since ${membershipDate}</code>`
    );
  }
}

export async function handleCallbackQuery(env, ctx, cq, workerOrigin = null) {
  const { ADMIN_IDS } = getCreds(env);
  const queryId = cq.id;
  const from = cq.from;
  const data = cq.data || '';
  const message = cq.message;
  const chatId = Number(from.id);

  if (data.startsWith('pulse_pos_')) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Awesome! Keeping the releases rolling 🔥', false);
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env, message.chat.id, message.message_id,
        `🍿 <b>Lumiere Exclusive Network</b>\n\n` +
        `Glad the pace works for you! We'll keep the releases rolling. 🔥`
      ).catch(() => { });
    }
    const bId = Number(data.replace('pulse_pos_', '')) || 0;
    ctx.waitUntil(StorageEngine.logTelemetryEvent(env, chatId, 'PULSE_POSITIVE', bId));
    return;
  }

  if (data.startsWith('pulse_fat_')) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Feedback noted — check-ins paused for 60 days 💤', false);
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env, message.chat.id, message.message_id,
        `🍿 <b>Lumiere Exclusive Network</b>\n\n` +
        `Got it — we've noted your pacing feedback and muted check-ins for 60 days. 💤`
      ).catch(() => { });
    }
    const bId = Number(data.replace('pulse_fat_', '')) || 0;
    ctx.waitUntil(StorageEngine.logTelemetryEvent(env, chatId, 'PULSE_FATIGUE', bId));
    return;
  }

  if (data.startsWith('like_content_')) {
    await TelegramAPI.answerCallbackQuery(env, queryId, "Thank you! Glad you're enjoying Lumiere ❤️", false);
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env, message.chat.id, message.message_id,
        `🍿 <b>Lumiere Exclusive Network</b>\n\n` +
        `Thank you for your feedback! Glad you're enjoying the exclusive releases. ❤️`
      ).catch(() => { });
    }
    const bId = Number(data.replace('like_content_', '')) || 0;
    ctx.waitUntil(StorageEngine.logTelemetryEvent(env, chatId, 'PULSE_POSITIVE', bId));
    return;
  }

  if (data === 'like_done') {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Feedback already recorded! ❤️', false);
    return;
  }

  if (data === 'req_access') {
    const existing = await StorageEngine.getUser(env, chatId);
    if (existing && (existing.status === 'PENDING' || existing.status === 'APPROVED')) {
      await TelegramAPI.answerCallbackQuery(env, queryId);
      return;
    }
    const now = Date.now();
    const newUser = {
      id: chatId,
      firstName: from.first_name || '',
      lastName: from.last_name || '',
      username: from.username ? `@${from.username}` : '',
      status: 'PENDING',
      isPremium: Boolean(from.is_premium),
      lastActiveAt: now,
      requestedAt: now
    };
    await TelegramAPI.answerCallbackQuery(env, queryId);
    await TelegramAPI.editMessageText(
      env, message.chat.id, message.message_id,
      `<b>Request Submitted</b>\n\n` +
      `Your access request has been forwarded to the moderators for review. You will be notified here once your account is approved.`
    );
    const modKeyboard = {
      inline_keyboard: [[
        { text: 'Approve', callback_data: `adm_app_${chatId}` },
        { text: 'Reject', callback_data: `adm_rej_${chatId}` }
      ]]
    };
    const fullName = `${newUser.firstName} ${newUser.lastName}`.trim() || 'User';
    const modNotice =
      `<b>New Subscriber Request</b>\n\n` +
      `• <b>Telegram ID:</b> <code>${chatId}</code>\n` +
      `• <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
      `• <b>Username:</b> <code>${escapeHtml(newUser.username || 'N/A')}</code>\n` +
      `• <b>Date:</b> <code>${getFormattedIST(new Date(now))}</code>`;
    await StorageEngine.saveUser(env, newUser);
    ctx.waitUntil(StorageEngine.logTelemetryEvent(env, chatId, 'REQUEST_SUBMITTED'));
    const cards = [];
    for (const adminId of ADMIN_IDS) {
      const sent = await TelegramAPI.sendMessage(env, adminId, modNotice, modKeyboard);
      if (sent?.message_id) cards.push({ adminId, messageId: sent.message_id });
    }
    if (cards.length > 0) await StorageEngine.saveReviewCards(env, chatId, cards);
    return;
  }

  if (!ADMIN_IDS.includes(chatId)) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Unauthorized access.', true);
    return;
  }

  if (data.startsWith('adm_info_')) {
    const targetUserId = Number(data.replace('adm_info_', ''));
    const user = await StorageEngine.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User record not found.', true);
      return;
    }
    const processedMs = user.status === 'APPROVED' ? user.approvedAt : user.rejectedAt;
    const processedDisplay = processedMs ? getFormattedIST(new Date(processedMs)) : '—';
    const mod = user.reviewedBy || { name: 'Moderator', username: 'N/A', id: 'N/A' };
    await TelegramAPI.answerCallbackQuery(
      env, queryId,
      `Processed: ${processedDisplay}\nReviewed by: ${mod.name}\nUsername: ${mod.username}\nTelegram ID: ${mod.id}`,
      true
    );
    return;
  }

  if (data.startsWith('adm_app_') || data.startsWith('adm_rej_')) {
    const isApprove = data.startsWith('adm_app_');
    const targetUserId = Number(data.replace(isApprove ? 'adm_app_' : 'adm_rej_', ''));
    const user = await StorageEngine.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User record not found.', true);
      return;
    }
    if (user.status !== 'PENDING') {
      const rev = user.reviewedBy || { name: 'Moderator', username: 'N/A', id: 'N/A' };
      await TelegramAPI.answerCallbackQuery(
        env, queryId,
        `Already processed by moderator\n\nName : ${rev.name}\nUsername : ${rev.username}\nTelegram ID: ${rev.id}`,
        true
      );
      if (message?.message_id) {
        await TelegramAPI.editMessageText(env, message.chat.id, message.message_id, buildProcessedSubscriberCardText(user), buildProcessedSubscriberCardKeyboard(user));
      }
      return;
    }
    const now = Date.now();
    const modFullName = `${from.first_name || ''} ${from.last_name || ''}`.trim() || 'Moderator';
    const modUsername = from.username ? `@${from.username}` : 'N/A';
    user.status = isApprove ? 'APPROVED' : 'REJECTED';
    if (isApprove) user.approvedAt = now;
    else user.rejectedAt = now;
    user.reviewedBy = { id: chatId, name: modFullName, username: modUsername };
    const cardsToUpdate = await StorageEngine.getReviewCards(env, targetUserId);
    await Promise.all([
      StorageEngine.saveUser(env, user),
      StorageEngine.clearReviewCards(env, targetUserId)
    ]);
    if (isApprove) {
      ctx.waitUntil(StorageEngine.logTelemetryEvent(env, targetUserId, 'SUBSCRIBER_APPROVED'));
    }
    await TelegramAPI.answerCallbackQuery(env, queryId, `Request ${isApprove ? 'Approved' : 'Rejected'}`);
    const updatedCardHtml = buildProcessedSubscriberCardText(user);
    const updatedCardKeyboard = buildProcessedSubscriberCardKeyboard(user);
    if (cardsToUpdate.length > 0) {
      await Promise.all(cardsToUpdate.map(c =>
        TelegramAPI.editMessageText(env, c.adminId, c.messageId, updatedCardHtml, updatedCardKeyboard)
      ));
    } else if (message?.message_id) {
      await TelegramAPI.editMessageText(env, message.chat.id, message.message_id, updatedCardHtml, updatedCardKeyboard);
    }
    await TelegramAPI.sendMessage(
      env, targetUserId,
      isApprove
        ? `<b>Access Approved</b>\n\nYour account is now active on the network. You will automatically receive new releases and updates here.`
        : `<b>Access Declined</b>\n\nYour request to join this distribution network was not approved by the moderators.`
    );
    return;
  }

  if (data === 'queue_refresh') {
    const meta = await BroadcastQueue.getMeta(env);
    const items = await BroadcastQueue.getItems(env);
    if (!meta.active || items.length === 0) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Queue is currently empty.', false);
      return;
    }
    await syncQueuePanelsAcrossAdmins(env, buildQueuePanelText(meta, items.length), getQueueControlKeyboard(), meta);
    await TelegramAPI.answerCallbackQuery(env, queryId, `Queue refreshed: ${items.length} items`, false);
    return;
  }

  if (data === 'queue_extend') {
    const items = await BroadcastQueue.getItems(env);
    const ext = await BroadcastQueue.extendWindowManually(env);
    if (!ext.ok) {
      await TelegramAPI.answerCallbackQuery(env, queryId, ext.reason, true);
      return;
    }
    await syncQueuePanelsAcrossAdmins(env, buildQueuePanelText(ext.meta, items.length), getQueueControlKeyboard(), ext.meta);
    await TelegramAPI.answerCallbackQuery(
      env, queryId,
      `Window extended by +5 minutes (${ext.meta.driftCount}/${ext.meta.maxDrifts})`, false
    );
    return;
  }

  if (data === 'queue_dispatch_now') {
    const items = await BroadcastQueue.getItems(env);
    if (items.length === 0) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Queue is already empty or dispatched.', true);
      return;
    }
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Dispatching broadcast now...');
    ctx.waitUntil(executeBroadcastNow(env, workerOrigin));
    return;
  }

  if (data === 'queue_cancel') {
    const meta = await BroadcastQueue.getMeta(env);
    await BroadcastQueue.clear(env);
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Broadcast queue cancelled.');
    await syncQueuePanelsAcrossAdmins(
      env,
      `<b>Broadcast Queue Cancelled</b>\n\nAll queued items have been cleared and the dispatch timer has been reset.`,
      null,
      meta
    );
    return;
  }
}

export async function executeInsightsCommand(env, adminChatId) {
  const now = Date.now();
  const thirtyDaysAgo = now - (30 * 24 * 60 * 60 * 1000);
  const sevenDaysAgo = now - (7 * 24 * 60 * 60 * 1000);

  const [
    statusRows,
    approvedAgg,
    lastBroadcast,
    reactions7d,
    reactions30d,
    pulsePos30d,
    pulseFat30d,
    churns7d,
    rejoins7d
  ] = await Promise.all([
    env.DB.prepare('SELECT status, COUNT(*) AS cnt FROM subscribers GROUP BY status')
      .all().catch(() => ({ results: [] })),
    env.DB.prepare(`
      SELECT
        COUNT(*)                                            AS approved_count,
        SUM(CASE WHEN is_premium = 1 THEN 1 ELSE 0 END)     AS premium_count,
        SUM(CASE WHEN last_delivered_at > ? THEN 1 ELSE 0 END) AS reachable_30d,
        SUM(CASE WHEN last_active_at > ? THEN 1 ELSE 0 END)    AS engaged_7d,
        SUM(CASE WHEN last_active_at > ? THEN 1 ELSE 0 END)    AS engaged_30d,
        COALESCE(SUM(total_deliveries), 0)                  AS total_deliveries,
        COALESCE(SUM(total_interactions), 0)                AS total_interactions
      FROM subscribers WHERE status = 'APPROVED'
    `).bind(thirtyDaysAgo, sevenDaysAgo, thirtyDaysAgo).first().catch(() => null),
    env.DB.prepare('SELECT * FROM broadcast_log ORDER BY id DESC LIMIT 1').first().catch(() => null),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'CONTENT_REACTION' AND created_at > ?").bind(sevenDaysAgo).first().catch(() => ({ cnt: 0 })),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'CONTENT_REACTION' AND created_at > ?").bind(thirtyDaysAgo).first().catch(() => ({ cnt: 0 })),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'PULSE_POSITIVE' AND created_at > ?").bind(thirtyDaysAgo).first().catch(() => ({ cnt: 0 })),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'PULSE_FATIGUE' AND created_at > ?").bind(thirtyDaysAgo).first().catch(() => ({ cnt: 0 })),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'BLOCK_CHURN' AND created_at > ?").bind(sevenDaysAgo).first().catch(() => ({ cnt: 0 })),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM telemetry_events WHERE event_type = 'UNBLOCK_REJOIN' AND created_at > ?").bind(sevenDaysAgo).first().catch(() => ({ cnt: 0 }))
  ]);

  const statusMap = {};
  for (const r of (statusRows.results || [])) statusMap[r.status] = Number(r.cnt);
  const total = Object.values(statusMap).reduce((a, b) => a + b, 0);
  const approvedCount = statusMap['APPROVED'] || 0;
  const blockedCount = statusMap['BLOCKED'] || 0;
  const pendingCount = statusMap['PENDING'] || 0;
  const approvedBase = approvedCount || 1;

  const agg = approvedAgg || {};
  const reachable30d = Number(agg.reachable_30d || 0);
  const reachablePct30 = ((reachable30d / approvedBase) * 100).toFixed(1);
  const engaged7d = Number(agg.engaged_7d || 0);
  const engaged30d = Number(agg.engaged_30d || 0);
  const engagedPct30 = ((engaged30d / approvedBase) * 100).toFixed(1);
  const premiumCount = Number(agg.premium_count || 0);
  const premiumPct = ((premiumCount / approvedBase) * 100).toFixed(1);
  const totalDeliveries = Number(agg.total_deliveries || 0);
  const totalInteractions = Number(agg.total_interactions || 0);

  let lastBroadcastText = '';
  if (lastBroadcast && lastBroadcast.completed_at) {
    const timeAgo = formatTimeAgo(Number(lastBroadcast.completed_at));
    const delivered = Number(lastBroadcast.delivered_count || 0);
    const failed = Number(lastBroadcast.failed_count || 0);
    lastBroadcastText =
      `\n<b>Last Shipment:</b> ${timeAgo}\n` +
      `• Delivered: ${delivered} | Failed: ${failed}`;
  } else {
    lastBroadcastText =
      `\n<b>Last Shipment:</b> None yet\n` +
      `• Delivered: 0 | Failed: 0`;
  }

  const report =
    `📊 <b>Telemetry &amp; Insights</b>\n\n` +
    `✚ <b>Audience Health</b>\n` +
    `• Total Registered: ${total}\n` +
    `• Approved Active: ${approvedCount}\n` +
    `• Pending Requests: ${pendingCount}\n` +
    `• Blocked (Churned): ${blockedCount}\n\n` +
    `📈 <b>Reach vs. Engagement</b>\n` +
    `• 30d Active Reach: ${reachable30d} / ${approvedCount} (${reachablePct30}%)\n` +
    `• 30d Interactive Engaged: ${engaged30d} / ${approvedCount} (${engagedPct30}%)\n` +
    `• 7d Interactive Engaged: ${engaged7d} users\n` +
    `• Organic Reactions (7d / 30d): ${reactions7d?.cnt || 0} / ${reactions30d?.cnt || 0}\n` +
    `• Micro-Pulse (30d): ${pulsePos30d?.cnt || 0} 🔥 | ${pulseFat30d?.cnt || 0} 💤\n` +
    `• 7d Churn / Rejoin: ${churns7d?.cnt || 0} blocked | ${rejoins7d?.cnt || 0} rejoined\n` +
    `• Lifetime Shipment: ${totalDeliveries.toLocaleString()} deliveries\n` +
    `• Total User Interactions: ${totalInteractions.toLocaleString()}\n\n` +
    `🌍 <b>Demographics</b>\n` +
    `• Telegram Premium: ${premiumCount} (${premiumPct}%)\n` +
    lastBroadcastText;

  await TelegramAPI.sendMessage(env, adminChatId, report);
}

export async function executeUserListCommand(env, adminChatId) {
  const users = await StorageEngine.getAllUsers(env);
  const approved = users.filter(u => u.status === 'APPROVED');
  const pending = users.filter(u => u.status === 'PENDING');
  const rejected = users.filter(u => u.status === 'REJECTED');
  const blocked = users.filter(u => u.status === 'BLOCKED');

  let text =
    `<b>Subscriber Directory</b>\n` +
    `• <b>Total Users:</b> ${users.length}\n` +
    `• <b>Approved:</b> ${approved.length}\n` +
    `• <b>Pending:</b> ${pending.length}\n` +
    `• <b>Rejected:</b> ${rejected.length}\n` +
    `• <b>Blocked Bot:</b> ${blocked.length}\n`;

  if (pending.length > 0) {
    text += `\n<b>Pending Requests:</b>\n` +
      pending.map(u => {
        const fullName = `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'User';
        return `• <code>${u.id}</code> — ${escapeHtml(fullName)} (${escapeHtml(u.username || 'N/A')})`;
      }).join('\n');
  }

  await TelegramAPI.sendMessage(env, adminChatId, text);

  const cleanExport = users.map(u => ({
    id: u.id,
    first_name: u.firstName,
    last_name: u.lastName,
    username: u.username,
    status: u.status,
    is_premium: Boolean(u.isPremium),
    total_deliveries: Number(u.totalDeliveries || 0),
    total_interactions: Number(u.totalInteractions || 0),
    last_active_at: u.lastActiveAt ? getFormattedIST(new Date(u.lastActiveAt)) : null,
    last_delivered_at: u.lastDeliveredAt ? getFormattedIST(new Date(u.lastDeliveredAt)) : null,
    requested_at: u.requestedAt ? getFormattedIST(new Date(u.requestedAt)) : '',
    approved_at: u.approvedAt ? getFormattedIST(new Date(u.approvedAt)) : null,
    rejected_at: u.rejectedAt ? getFormattedIST(new Date(u.rejectedAt)) : null,
    reviewed_by: u.reviewedBy || null
  }));

  const jsonStr = JSON.stringify(cleanExport, null, 2);
  await TelegramAPI.sendDocument(
    env, adminChatId, jsonStr,
    'subscribers.json',
    `subscribers.json (${cleanExport.length} records)`
  );
}

async function executeRemoveCommand(env, adminChatId, text) {
  const parts = text.split(/\s+/);
  if (parts.length < 2 || !/^\d+$/.test(parts[1].trim())) {
    await TelegramAPI.sendMessage(
      env, adminChatId,
      `<b>Usage:</b> <code>/remove &lt;telegram-id&gt;</code>\nExample: <code>/remove 123456789</code>`
    );
    return;
  }
  const targetId = parts[1].trim();
  const existing = await StorageEngine.getUser(env, targetId);
  if (!existing) {
    await TelegramAPI.sendMessage(
      env, adminChatId,
      `User with Telegram ID <code>${targetId}</code> was not found in the database.`
    );
    return;
  }
  await StorageEngine.removeUser(env, targetId);
  const fullName = `${existing.firstName || ''} ${existing.lastName || ''}`.trim() || 'User';
  await TelegramAPI.sendMessage(
    env, adminChatId,
    `<b>Subscriber Removed</b>\n\nUser <code>${escapeHtml(fullName)}</code> (<code>${targetId}</code>) has been permanently deleted from the database.`
  );
}
