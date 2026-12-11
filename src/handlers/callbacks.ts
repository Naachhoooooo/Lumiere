// ============================================================================
// LUMIERE V12.1 — INLINE CALLBACK QUERY HANDLER
// ============================================================================

import { CONFIG, escapeHtml, getFormattedIST } from '../config';
import { getCreds, type Env } from '../env';
import type { TgCallbackQuery } from '../types/telegram';
import { Repository } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  buildProcessedSubscriberCardKeyboard,
  buildProcessedSubscriberCardText,
  buildQueuePanelText,
  buildRemoveConfirmKeyboard,
  buildRemoveConfirmText,
  buildRemoveReceiptText,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';
import { getBroadcasterStub } from './admin';

function parsePositiveId(data: string, prefix: string): number | null {
  const num = Number(data.slice(prefix.length));
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export async function handleCallbackQuery(
  env: Env,
  ctx: ExecutionContext,
  cq: TgCallbackQuery
): Promise<void> {
  const { ADMIN_IDS } = getCreds(env);
  const queryId = cq.id;
  const from = cq.from;
  const data = cq.data || '';
  const message = cq.message;
  const chatId = Number(from.id);

  // Graceful acknowledgement for any legacy v11 micro-pulse buttons still in old chats
  if (
    data.startsWith('pulse_') ||
    data.startsWith('like_content_') ||
    data === 'like_done'
  ) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Thanks for your feedback! ❤️', false);
    return;
  }

  // Subscriber onboarding request
  if (data === 'req_access') {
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
    const username = from.username ? `@${from.username}` : '';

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
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env,
        message.chat.id,
        message.message_id,
        `<b>Request Submitted</b>\n\n` +
          `Your access request has been forwarded to the moderators for review. You will be notified here once your account is approved.`
      );
    }

    const modKeyboard = {
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: `adm_app_${chatId}` },
          { text: 'Reject', callback_data: `adm_rej_${chatId}` },
        ],
      ],
    };
    const fullName = `${firstName} ${lastName}`.trim() || 'User';
    const modNotice =
      `<b>New Subscriber Request</b>\n\n` +
      `• <b>Telegram ID:</b> <code>${chatId}</code>\n` +
      `• <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
      `• <b>Username:</b> <code>${escapeHtml(username || 'N/A')}</code>\n` +
      `• <b>Date:</b> <code>${getFormattedIST(new Date(now))}</code>`;

    const cards: Array<{ adminId: number; messageId: number }> = [];
    for (let i = 0; i < ADMIN_IDS.length; i += CONFIG.USER_CONCURRENCY) {
      const batch = ADMIN_IDS.slice(i, i + CONFIG.USER_CONCURRENCY);
      const sentList = await Promise.all(
        batch.map(async (adminId) => {
          const sent = await TelegramAPI.sendMessage(env, adminId, modNotice, modKeyboard);
          return sent?.message_id ? { adminId, messageId: sent.message_id } : null;
        })
      );
      for (const card of sentList) {
        if (card) cards.push(card);
      }
    }
    if (cards.length > 0) {
      await Repository.saveReviewCards(env, chatId, cards);
    }
    return;
  }

  // Admin-only callback guard
  if (!ADMIN_IDS.includes(chatId)) {
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Unauthorized access.', true);
    return;
  }

  // --------------------------------------------------------------------------
  // /remove Stateless 2-Step Confirmation Callbacks
  // --------------------------------------------------------------------------

  if (data.startsWith('rm_pick_')) {
    const targetUserId = parsePositiveId(data, 'rm_pick_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid target ID.', true);
      return;
    }
    if (ADMIN_IDS.includes(targetUserId)) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Cannot remove an active Moderator.', true);
      return;
    }

    const user = await Repository.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      if (message?.chat?.id && message?.message_id) {
        await TelegramAPI.editMessageText(
          env,
          message.chat.id,
          message.message_id,
          `🔍 <b>Subscriber Not Found</b>\n\nTelegram ID <code>${targetUserId}</code> is no longer in the database.`,
          null
        );
      }
      return;
    }

    await TelegramAPI.answerCallbackQuery(env, queryId);
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env,
        message.chat.id,
        message.message_id,
        buildRemoveConfirmText(user),
        buildRemoveConfirmKeyboard(user.id)
      );
    }
    return;
  }

  if (data.startsWith('rm_can_')) {
    const rawTarget = Number(data.slice('rm_can_'.length));
    const targetUserId = Number.isSafeInteger(rawTarget) && rawTarget > 0 ? rawTarget : 0;
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Removal cancelled.');

    if (message?.chat?.id && message?.message_id) {
      let cancelText = `✖️ <b>Removal Cancelled</b>\n\nNo subscriber was removed.`;
      if (targetUserId > 0) {
        const user = await Repository.getUser(env, targetUserId);
        if (user) {
          const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'User';
          cancelText =
            `✖️ <b>Removal Cancelled</b>\n\n` +
            `No changes were made to <code>${escapeHtml(fullName)}</code> (<code>${user.id}</code>).`;
        } else {
          cancelText =
            `✖️ <b>Removal Cancelled</b>\n\n` +
            `No changes were made to Telegram ID <code>${targetUserId}</code>.`;
        }
      }
      await TelegramAPI.editMessageText(
        env,
        message.chat.id,
        message.message_id,
        cancelText,
        null
      );
    }
    return;
  }

  if (data.startsWith('rm_cfm_')) {
    const targetUserId = parsePositiveId(data, 'rm_cfm_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid target ID.', true);
      return;
    }
    if (ADMIN_IDS.includes(targetUserId)) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Cannot remove an active Moderator.', true);
      return;
    }

    const user = await Repository.getUser(env, targetUserId);
    if (!user) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      if (message?.chat?.id && message?.message_id) {
        await TelegramAPI.editMessageText(
          env,
          message.chat.id,
          message.message_id,
          `ℹ️ <b>Already Removed</b>\n\nTelegram ID <code>${targetUserId}</code> was already deleted from the database.`,
          null
        );
      }
      return;
    }

    const now = Date.now();
    const deleted = await Repository.removeUserWithAudit(env, user, chatId, now);
    if (!deleted) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User was already removed.', true);
      return;
    }

    const modName = `${from.first_name || ''} ${from.last_name || ''}`.trim() || 'Moderator';
    const removedByDisplay = from.username ? `${modName} @${from.username}` : modName;

    await TelegramAPI.answerCallbackQuery(env, queryId, 'Subscriber removed.');
    if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env,
        message.chat.id,
        message.message_id,
        buildRemoveReceiptText(user, removedByDisplay, now),
        null
      );
    }
    return;
  }

  // --------------------------------------------------------------------------
  // Subscriber Approval / Rejection Callbacks
  // --------------------------------------------------------------------------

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

  if (data.startsWith('adm_app_') || data.startsWith('adm_rej_')) {
    const isApprove = data.startsWith('adm_app_');
    const targetUserId = parsePositiveId(data, isApprove ? 'adm_app_' : 'adm_rej_');
    if (!targetUserId) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'Invalid user ID.', true);
      return;
    }

    const now = Date.now();
    const reviewer = {
      id: chatId,
      name: `${from.first_name || ''} ${from.last_name || ''}`.trim() || 'Moderator',
      username: from.username ? `@${from.username}` : 'N/A',
    };

    const wonTransition = await Repository.processPendingModerationAtomic(
      env,
      targetUserId,
      isApprove,
      reviewer,
      now
    );

    const updatedUser = await Repository.getUser(env, targetUserId);
    if (!updatedUser) {
      await TelegramAPI.answerCallbackQuery(env, queryId, 'User record not found.', true);
      return;
    }

    if (!wonTransition) {
      const rev = updatedUser.reviewedBy || { name: 'Moderator', username: 'N/A', id: 'N/A' };
      await TelegramAPI.answerCallbackQuery(
        env,
        queryId,
        `Already processed by moderator\n\nName: ${rev.name}\nUsername: ${rev.username}\nTelegram ID: ${rev.id}`,
        true
      );
      if (message?.chat?.id && message?.message_id) {
        await TelegramAPI.editMessageText(
          env,
          message.chat.id,
          message.message_id,
          buildProcessedSubscriberCardText(updatedUser),
          buildProcessedSubscriberCardKeyboard(updatedUser)
        );
      }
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

    const updatedCardHtml = buildProcessedSubscriberCardText(updatedUser);
    const updatedCardKeyboard = buildProcessedSubscriberCardKeyboard(updatedUser);

    if (cardsToUpdate.length > 0) {
      await Promise.all(
        cardsToUpdate.map((c) =>
          TelegramAPI.editMessageText(
            env,
            c.adminId,
            c.messageId,
            updatedCardHtml,
            updatedCardKeyboard
          )
        )
      );
    } else if (message?.chat?.id && message?.message_id) {
      await TelegramAPI.editMessageText(
        env,
        message.chat.id,
        message.message_id,
        updatedCardHtml,
        updatedCardKeyboard
      );
    }

    await TelegramAPI.sendMessage(
      env,
      targetUserId,
      isApprove
        ? `<b>Access Approved</b>\n\nYour account is now active on the network. You will automatically receive new releases and updates here.`
        : `<b>Access Declined</b>\n\nYour request to join this distribution network was not approved by the moderators.`
    );
    return;
  }

  // --------------------------------------------------------------------------
  // Queue Control Panel Callbacks (Typed RPC to BroadcastCoordinator DO)
  // --------------------------------------------------------------------------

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
      `Dispatching ${res.itemCount} item(s) (Job #${res.jobId})...`
    );
    return;
  }

  if (data === 'queue_cancel') {
    const { panelMessages } = await stub.cancelPendingQueue();
    await TelegramAPI.answerCallbackQuery(env, queryId, 'Broadcast queue cancelled.');
    await syncQueuePanelsAcrossAdmins(
      env,
      panelMessages,
      `<b>Broadcast Queue Cancelled</b>\n\nAll pending queued items have been cleared and the dispatch timer has been reset.`,
      null
    );
    return;
  }
}
