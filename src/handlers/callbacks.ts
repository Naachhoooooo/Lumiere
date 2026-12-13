// ============================================================================
// LUMIERE V12.1 — INLINE CALLBACK QUERY HANDLER
// ============================================================================

import {
  CONFIG,
  escapeHtml,
  formatDisplayName,
  formatTelegramHandle,
  getFormattedIST,
} from '../config';
import { getCreds, type Env } from '../env';
import type { InlineKeyboardMarkup, TgCallbackQuery, TgMessage } from '../types/telegram';
import {
  Repository,
  type KnownChatRecord,
  type SharingDestinationRecord,
} from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  broadcastToAdmins,
  buildActiveJobText,
  buildCapacityProgressLine,
  buildConfigPanelText,
  buildForwardCapturePromptText,
  buildMirrorSelectorKeyboard,
  buildMirrorSelectorText,
  buildProcessedSubscriberCardKeyboard,
  buildProcessedSubscriberCardText,
  buildQueuePanelText,
  buildRemoveConfirmKeyboard,
  buildRemoveConfirmText,
  buildRemoveReceiptText,
  buildSubscriberRequestCardText,
  getConfigInlineKeyboard,
  getForwardCaptureKeyboard,
  getLiveJobControlKeyboard,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';
import {
  FORWARD_CAPTURE_TTL_MS,
  buildReloadSnapshotText,
  executeConfigCommand,
  executeInsightsCommand,
  executeStatusCommand,
  executeUserbaseCommand,
  getBroadcasterStub,
  verifyAndSaveMirrorDestination,
} from './admin';

function parsePositiveId(data: string, prefix: string): number | null {
  const num = Number(data.slice(prefix.length));
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

async function editCallbackMessage(
  env: Env,
  message: TgMessage | undefined,
  text: string,
  replyMarkup: InlineKeyboardMarkup | null = null
): Promise<void> {
  if (!message?.chat?.id || !message?.message_id) return;
  await TelegramAPI.editMessageText(env, message.chat.id, message.message_id, text, replyMarkup);
}

async function handleAccessRequestCallback(
  env: Env,
  ctx: ExecutionContext,
  cq: TgCallbackQuery
): Promise<void> {
  const { id: queryId, from, message } = cq;
  const chatId = Number(from.id);
  const existing = await Repository.getUser(env, chatId);

  if (
    existing &&
    (existing.status === 'PENDING' ||
      existing.status === 'APPROVED' ||
      existing.status === 'REJECTED')
  ) {
    const msg =
      existing.status === 'REJECTED'
        ? 'Your previous access request was declined by moderators.'
        : '';
    await TelegramAPI.answerCallbackQuery(env, queryId, msg, existing.status === 'REJECTED');
    return;
  }

  const now = Date.now();
  if (existing && existing.requestedAt && now - existing.requestedAt < CONFIG.REQUEST_COOLDOWN_MS) {
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      'Please wait a few minutes before requesting again.',
      true
    );
    return;
  }

  const firstName = from.first_name || '';
  const lastName = from.last_name || '';
  const username = formatTelegramHandle(from.username);

  await Repository.upsertPendingRequest(env, {
    id: chatId,
    firstName,
    lastName,
    username,
    isPremium: Boolean(from.is_premium),
    now,
  });
  ctx.waitUntil(Repository.logTelemetryEvent(env, chatId, 'REQUEST_SUBMITTED'));

  await TelegramAPI.answerCallbackQuery(env, queryId);
  await editCallbackMessage(
    env,
    message,
    `<b>Request Submitted</b>\n\n` +
      `Your access request has been forwarded to the moderators for review. You will be notified here once your account is approved.`
  );

  const modKeyboard: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: 'Approve', callback_data: `adm_app_${chatId}` },
        { text: 'Reject', callback_data: `adm_rej_${chatId}` },
      ],
    ],
  };
  const fullName = formatDisplayName(firstName, lastName);
  const approvedCount = await Repository.countApprovedUsers(env);
  const modNotice = buildSubscriberRequestCardText(
    chatId,
    fullName,
    username,
    now,
    approvedCount
  );

  const cards = await broadcastToAdmins(env, modNotice, modKeyboard);
  if (cards.length > 0) {
    await Repository.saveReviewCards(env, chatId, cards);
  }
}

async function handleRemoveCallback(
  env: Env,
  cq: TgCallbackQuery,
  adminIds: number[]
): Promise<void> {
  const { id: queryId, from, message } = cq;
  const data = cq.data || '';
  const adminId = Number(from.id);

  if (data.startsWith('rm_pick_')) {
    const targetUserId = parsePositiveId(data, 'rm_pick_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid target ID.', true);
      return;
    }
    if (adminIds.includes(targetUserId)) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Cannot remove an active Moderator.', true);
      return;
    }

    const user = await Repository.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      await editCallbackMessage(
        env,
        message,
        `🔍 <b>Subscriber Not Found</b>\n\nTelegram ID <code>${targetUserId}</code> is no longer in the database.`
      );
      return;
    }

    await TelegramAPI.answerCallbackQuery(env, queryId);
    await editCallbackMessage(
      env,
      message,
      buildRemoveConfirmText(user),
      buildRemoveConfirmKeyboard(user.id)
    );
    return;
  }

  if (data.startsWith('rm_can_')) {
    const rawTarget = Number(data.slice('rm_can_'.length));
    const targetUserId = Number.isSafeInteger(rawTarget) && rawTarget > 0 ? rawTarget : 0;
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Removal cancelled.');

    if (!message?.chat?.id || !message?.message_id) return;

    let cancelText = `✖️ <b>Removal Cancelled</b>\n\nNo subscriber was removed.`;
    if (targetUserId > 0) {
      const user = await Repository.getUser(env, targetUserId);
      cancelText = user
        ? `✖️ <b>Removal Cancelled</b>\n\nNo changes were made to <code>${escapeHtml(formatDisplayName(user.firstName, user.lastName))}</code> (<code>${user.id}</code>).`
        : `✖️ <b>Removal Cancelled</b>\n\nNo changes were made to Telegram ID <code>${targetUserId}</code>.`;
    }
    await editCallbackMessage(env, message, cancelText);
    return;
  }

  if (data.startsWith('rm_cfm_')) {
    const targetUserId = parsePositiveId(data, 'rm_cfm_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid target ID.', true);
      return;
    }
    if (adminIds.includes(targetUserId)) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Cannot remove an active Moderator.', true);
      return;
    }

    const user = await Repository.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      await editCallbackMessage(
        env,
        message,
        `ℹ️ <b>Already Removed</b>\n\nTelegram ID <code>${targetUserId}</code> was already deleted from the database.`
      );
      return;
    }

    const now = Date.now();
    const deleted = await Repository.removeUserWithAudit(env, user, adminId, now);
    if (!deleted) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      return;
    }

    const modName = formatDisplayName(from.first_name, from.last_name, 'Moderator');
    const removedByDisplay = from.username ? `${modName} @${from.username}` : modName;

    await TelegramAPI.answerCallbackQuery(env, queryId, 'Subscriber removed.');
    await editCallbackMessage(env, message, buildRemoveReceiptText(user, removedByDisplay, now));
  }
}

async function handleModerationCallback(
  env: Env,
  ctx: ExecutionContext,
  cq: TgCallbackQuery
): Promise<void> {
  const { id: queryId, from, message } = cq;
  const data = cq.data || '';
  const adminId = Number(from.id);

  if (data.startsWith('adm_info_')) {
    const targetUserId = parsePositiveId(data, 'adm_info_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid user ID.', true);
      return;
    }
    const user = await Repository.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User record not found.', true);
      return;
    }
    const processedMs = user.status === 'APPROVED' ? user.approvedAt : user.rejectedAt;
    const processedDisplay = processedMs ? getFormattedIST(new Date(processedMs)) : '—';
    const mod = user.reviewedBy || { name: 'Moderator', username: 'N/A', id: 'N/A' };
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Processed: ${processedDisplay}\nReviewed by: ${mod.name}\nUsername: ${mod.username}\nTelegram ID: ${mod.id}`,
      true
    );
    return;
  }

  const isApprove = data.startsWith('adm_app_');
  const targetUserId = parsePositiveId(data, isApprove ? 'adm_app_' : 'adm_rej_');
  if (!targetUserId) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid user ID.', true);
    return;
  }

  const now = Date.now();
  const reviewer = {
    id: adminId,
    name: formatDisplayName(from.first_name, from.last_name, 'Moderator'),
    username: formatTelegramHandle(from.username) || 'N/A',
  };

  const { outcome, approvedCount } = await Repository.processPendingModerationAtomic(
    env,
    targetUserId,
    isApprove,
    reviewer,
    now
  );

  if (outcome === 'CAPACITY_REACHED') {
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Network capacity full (${approvedCount}/${CONFIG.MAX_APPROVED_SUBSCRIBERS}). Remove an inactive subscriber via /remove before approving new requests.`,
      true
    );
    return;
  }

  const updatedUser = await Repository.getUser(env, targetUserId);
  if (!updatedUser) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'User record not found.', true);
    return;
  }

  const updatedCardHtml = buildProcessedSubscriberCardText(updatedUser);
  const updatedCardKeyboard = buildProcessedSubscriberCardKeyboard(updatedUser);

  if (outcome === 'ALREADY_PROCESSED') {
    const rev = updatedUser.reviewedBy || { name: 'Moderator', username: 'N/A', id: 'N/A' };
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Already processed by moderator\n\nName: ${rev.name}\nUsername: ${rev.username}\nTelegram ID: ${rev.id}`,
      true
    );
    await editCallbackMessage(env, message, updatedCardHtml, updatedCardKeyboard);
    return;
  }

  const cardsToUpdate = await Repository.getReviewCards(env, targetUserId);
  await Repository.clearReviewCards(env, targetUserId);

  if (isApprove) {
    ctx.waitUntil(Repository.logTelemetryEvent(env, targetUserId, 'SUBSCRIBER_APPROVED'));
  }

  await TelegramAPI.answerCallbackQuery(
    env,
    queryId,
    `Request ${isApprove ? 'Approved' : 'Rejected'}`
  );

  if (cardsToUpdate.length > 0) {
    await syncQueuePanelsAcrossAdmins(env, cardsToUpdate, updatedCardHtml, updatedCardKeyboard);
  } else {
    await editCallbackMessage(env, message, updatedCardHtml, updatedCardKeyboard);
  }

  await TelegramAPI.sendMessage(
    env,
    targetUserId,
    isApprove
      ? `<b>Access Approved</b>\n\nYour account is now active on the network. You will automatically receive new releases and updates here.`
      : `<b>Access Declined</b>\n\nYour request to join this distribution network was not approved by the moderators.`
  );

  if (isApprove && CONFIG.CAPACITY_ALERT_MILESTONES.includes(approvedCount)) {
    const isFull = approvedCount >= CONFIG.MAX_APPROVED_SUBSCRIBERS;
    const alertTitle = isFull
      ? '🔴 <b>Network Capacity Reached</b>'
      : '⚠️ <b>Network Capacity Alert</b>';
    const alertBody = isFull
      ? `The subscriber vault has reached its hard limit. New approvals are paused until a slot is freed via <code>/remove</code>.`
      : `Your active subscriber count is approaching the <code>${CONFIG.MAX_APPROVED_SUBSCRIBERS.toLocaleString()}</code>-member limit.`;
    ctx.waitUntil(
      broadcastToAdmins(
        env,
        `${alertTitle}\n\n${buildCapacityProgressLine(approvedCount)}\n\n${alertBody}`
      )
    );
  }
}

async function handleQueueControlCallback(env: Env, cq: TgCallbackQuery): Promise<void> {
  const { id: queryId } = cq;
  const data = cq.data || '';
  const stub = getBroadcasterStub(env);

  if (data === 'queue_refresh') {
    const { queue } = await stub.getStatus();
    if (!queue.active || queue.itemCount === 0) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Queue is currently empty.', false);
      return;
    }
    await syncQueuePanelsAcrossAdmins(
      env,
      queue.panelMessages,
      buildQueuePanelText(queue),
      getQueueControlKeyboard()
    );
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Queue refreshed: ${queue.itemCount} item(s)`,
      false
    );
    return;
  }

  if (data === 'queue_extend') {
    const ext = await stub.extendWindowManually();
    if (!ext.ok) {
      await TelegramAPI.answerCallbackQuery(env, queryId, ext.reason, true);
      return;
    }
    await syncQueuePanelsAcrossAdmins(
      env,
      ext.snapshot.panelMessages,
      buildQueuePanelText(ext.snapshot),
      getQueueControlKeyboard()
    );
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Window extended by +5 minutes (${ext.snapshot.driftCount}/${ext.snapshot.maxDrifts})`,
      false
    );
    return;
  }

  if (data === 'queue_dispatch_now') {
    const res = await stub.dispatchNow();
    if (!res.ok) {
      await TelegramAPI.answerCallbackQuery(
        env,
        queryId,
        'Queue is already empty or dispatched.',
        true
      );
      return;
    }
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      `Dispatching ${res.itemCount} item(s)...`
    );
    return;
  }

  if (data === 'queue_cancel') {
    const { panelMessages } = await stub.cancelPendingQueue();
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Broadcast queue cancelled.');
    await syncQueuePanelsAcrossAdmins(
      env,
      panelMessages,
      `🛑 <b>Broadcast Queue Cancelled</b>\n\nAll pending queued items have been cleared and the dispatch timer has been reset.`,
      null
    );
  }
}

async function handleLiveJobCallback(env: Env, cq: TgCallbackQuery): Promise<void> {
  const { id: queryId, message } = cq;
  const data = cq.data || '';
  const stub = getBroadcasterStub(env);

  if (data === 'job_refresh') {
    const { activeJob } = await stub.getStatus();
    if (!activeJob) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'No active broadcast job.');
      await editCallbackMessage(env, message, `✅ <b>Broadcast Job Finished</b>\n\nNo active job is running.`);
      return;
    }
    await editCallbackMessage(
      env,
      message,
      buildActiveJobText(activeJob),
      getLiveJobControlKeyboard()
    );
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Progress refreshed.');
    return;
  }

  if (data === 'job_abort') {
    const { abortedCount } = await stub.abortRunningJobs();
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      abortedCount > 0 ? `Aborted ${abortedCount} job(s).` : 'No active jobs to abort.'
    );
    await editCallbackMessage(
      env,
      message,
      abortedCount > 0
        ? `🛑 <b>Broadcast Aborted</b>\n\nHalted <code>${abortedCount}</code> active/queued job(s) and cleared pending retries.`
        : `ℹ️ <b>No Active Jobs</b>\n\nThe broadcast had already finished.`
    );
  }
}

async function handleAdminPanelCallback(env: Env, cq: TgCallbackQuery): Promise<void> {
  const { id: queryId, from } = cq;
  const adminId = Number(from.id);
  const data = cq.data || '';

  await TelegramAPI.answerCallbackQuery(env, queryId);

  if (data === 'panel_status') {
    await executeStatusCommand(env, adminId);
    return;
  }

  if (data === 'panel_insights') {
    await executeInsightsCommand(env, adminId);
    return;
  }

  if (data === 'panel_users') {
    await executeUserbaseCommand(env, adminId);
    return;
  }

  if (data === 'panel_config' || data === 'panel_mirror') {
    await executeConfigCommand(env, adminId);
    return;
  }

  if (data === 'panel_reload') {
    await TelegramAPI.sendMessage(env, adminId, await buildReloadSnapshotText(env));
  }
}

async function loadMirrorSelectorChats(
  env: Env,
  activeDest: SharingDestinationRecord | null
): Promise<KnownChatRecord[]> {
  const { SOURCE_ID } = getCreds(env);
  const tracked = await Repository.listKnownChats(env, SOURCE_ID || undefined);
  if (
    activeDest &&
    (!SOURCE_ID || activeDest.chatId !== SOURCE_ID) &&
    !tracked.some((c) => c.chatId === activeDest.chatId)
  ) {
    return [
      {
        chatId: activeDest.chatId,
        chatTitle: activeDest.chatTitle,
        chatType: activeDest.chatType,
        chatUsername: activeDest.chatUsername,
        updatedAt: activeDest.updatedAt,
      },
      ...tracked,
    ];
  }
  return tracked;
}

async function renderMirrorSelectorInPlace(
  env: Env,
  message: TgMessage | undefined,
  adminId: number,
  page = 0
): Promise<void> {
  const [activeDest, botUsername] = await Promise.all([
    Repository.getSharingDestination(env),
    TelegramAPI.getBotUsername(env),
  ]);
  const chats = await loadMirrorSelectorChats(env, activeDest);
  const text = buildMirrorSelectorText(chats, activeDest, page);
  const keyboard = buildMirrorSelectorKeyboard(chats, activeDest?.chatId || null, botUsername, page);

  if (message?.chat?.id && message?.message_id) {
    await editCallbackMessage(env, message, text, keyboard);
  } else {
    await TelegramAPI.sendMessage(env, adminId, text, keyboard);
  }
}

async function handleConfigCallback(env: Env, cq: TgCallbackQuery): Promise<void> {
  const { id: queryId, from, message } = cq;
  const adminId = Number(from.id);
  const data = cq.data || '';

  if (data === 'cfg_select' || data.startsWith('cfg_sel_p_')) {
    const rawPage = data.startsWith('cfg_sel_p_') ? Number(data.slice('cfg_sel_p_'.length)) : 0;
    const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 0;
    await Repository.clearAdminMirrorCapture(env, adminId);
    await TelegramAPI.answerCallbackQuery(env, queryId);
    await renderMirrorSelectorInPlace(env, message, adminId, page);
    return;
  }

  if (data.startsWith('cfg_pick_')) {
    const targetId = data.slice('cfg_pick_'.length);
    const result = await verifyAndSaveMirrorDestination(env, adminId, targetId);
    if (!result.ok) {
      await TelegramAPI.answerCallbackQuery(env, queryId, result.reason, true);
      return;
    }

    await Repository.clearAdminMirrorCapture(env, adminId);
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Mirror destination updated.');
    await editCallbackMessage(
      env,
      message,
      buildConfigPanelText(result.destination),
      getConfigInlineKeyboard(result.destination)
    );
    return;
  }

  if (data === 'cfg_fwd') {
    await Repository.setAdminMirrorCapture(env, adminId, Date.now() + FORWARD_CAPTURE_TTL_MS);
    await TelegramAPI.answerCallbackQuery(env, queryId);
    await editCallbackMessage(
      env,
      message,
      buildForwardCapturePromptText(),
      getForwardCaptureKeyboard()
    );
    return;
  }

  if (data === 'cfg_fwd_cancel') {
    await Repository.clearAdminMirrorCapture(env, adminId);
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Cancelled.');
    await renderMirrorSelectorInPlace(env, message, adminId, 0);
    return;
  }

  if (data === 'cfg_back') {
    await Repository.clearAdminMirrorCapture(env, adminId);
    const dest = await Repository.getSharingDestination(env);
    await TelegramAPI.answerCallbackQuery(env, queryId);
    await editCallbackMessage(
      env,
      message,
      buildConfigPanelText(dest),
      getConfigInlineKeyboard(dest)
    );
    return;
  }

  if (data === 'cfg_toggle') {
    const existing = await Repository.getSharingDestination(env);
    if (!existing) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'No mirror destination configured.', true);
      await editCallbackMessage(
        env,
        message,
        buildConfigPanelText(null),
        getConfigInlineKeyboard(null)
      );
      return;
    }

    const nextEnabled = !existing.isEnabled;
    const updated = await Repository.setMirrorEnabled(env, nextEnabled);
    await TelegramAPI.answerCallbackQuery(
      env,
      queryId,
      nextEnabled ? 'Mirror resumed.' : 'Mirror paused.'
    );
    await editCallbackMessage(
      env,
      message,
      buildConfigPanelText(updated),
      getConfigInlineKeyboard(updated)
    );
    return;
  }

  if (data === 'cfg_clear') {
    await Repository.clearAdminMirrorCapture(env, adminId);
    await Repository.clearSharingDestination(env);
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Mirror destination removed.');
    await editCallbackMessage(
      env,
      message,
      buildConfigPanelText(null),
      getConfigInlineKeyboard(null)
    );
  }
}

export async function handleCallbackQuery(
  env: Env,
  ctx: ExecutionContext,
  cq: TgCallbackQuery
): Promise<void> {
  const { ADMIN_IDS } = getCreds(env);
  const data = cq.data || '';

  // Graceful acknowledgement for legacy v11 micro-pulse buttons still in old chats
  if (data.startsWith('pulse_') || data.startsWith('like_content_') || data === 'like_done') {
    await TelegramAPI.answerCallbackQuery(env, cq.id, 'Thanks for your feedback! ❤️', false);
    return;
  }

  if (data === 'req_access') {
    await handleAccessRequestCallback(env, ctx, cq);
    return;
  }

  if (!ADMIN_IDS.includes(Number(cq.from.id))) {
    await TelegramAPI.answerCallbackQuery(env, cq.id, 'Unauthorized access.', true);
    return;
  }

  if (data.startsWith('rm_')) {
    await handleRemoveCallback(env, cq, ADMIN_IDS);
    return;
  }

  if (data.startsWith('adm_')) {
    await handleModerationCallback(env, ctx, cq);
    return;
  }

  if (data.startsWith('queue_')) {
    await handleQueueControlCallback(env, cq);
    return;
  }

  if (data.startsWith('job_')) {
    await handleLiveJobCallback(env, cq);
    return;
  }

  if (data.startsWith('panel_')) {
    await handleAdminPanelCallback(env, cq);
    return;
  }

  if (data.startsWith('cfg_')) {
    await handleConfigCallback(env, cq);
  }
}
