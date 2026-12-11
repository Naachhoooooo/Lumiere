// ============================================================================
// LUMIERE V12.1 — SUBSCRIBER PRIVATE CHAT HANDLER
// ============================================================================

import type { Env } from '../env';
import type { TgMessage } from '../types/telegram';
import { Repository } from '../db/repository';
import { TelegramAPI } from '../telegram/client';

export async function handleRegularUserMessage(
  env: Env,
  ctx: ExecutionContext,
  msg: TgMessage
): Promise<void> {
  const chatId = Number(msg.chat.id);
  const user = await Repository.getUser(env, chatId);

  if (!user) {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Welcome to Lumiere</b>\n\n` +
        `This is a private media distribution bridge. To receive automated release updates, please submit an access request below.`,
      { inline_keyboard: [[{ text: 'Request Access', callback_data: 'req_access' }]] }
    );
    return;
  }

  if (user.status === 'BLOCKED') {
    if (user.approvedAt) {
      await Repository.updateUserStatus(env, chatId, 'APPROVED');
      ctx.waitUntil(Repository.logTelemetryEvent(env, chatId, 'UNBLOCK_REJOIN'));
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `<b>Welcome Back — Subscription Restored</b>\n\n` +
          `Your account has been reactivated. All new releases will be delivered to this chat automatically.`
      );
    } else {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `<b>Welcome to Lumiere</b>\n\n` +
          `This is a private media distribution bridge. To receive automated release updates, please submit an access request below.`,
        { inline_keyboard: [[{ text: 'Request Access', callback_data: 'req_access' }]] }
      );
    }
    return;
  }

  if (user.status === 'PENDING') {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Status: Pending Review</b>\n\n` +
        `Your access request is currently awaiting moderator approval. You will receive a notification as soon as access is granted.`
    );
    return;
  }

  if (user.status === 'REJECTED') {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Access Declined</b>\n\n` +
        `Your request to join this distribution network was not approved by the moderators.`
    );
    return;
  }

  if (user.status === 'APPROVED') {
    const requestedOrApproved = user.approvedAt || user.requestedAt;
    const membershipDate = requestedOrApproved
      ? new Intl.DateTimeFormat('en-US', {
          month: 'short',
          year: 'numeric',
          timeZone: 'Asia/Kolkata',
        }).format(new Date(Number(requestedOrApproved)))
      : 'Recent';

    await TelegramAPI.sendMessage(
      env,
      chatId,
      `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
        `All new releases and updates are automatically delivered directly to this chat.\n\n` +
        `• <b>Status:</b> <code>Approved Active</code>\n` +
        `• <b>Lifetime Receipts:</b> <code>${user.totalDeliveries}</code>\n` +
        `• <b>Membership:</b> <code>Since ${membershipDate}</code>`
    );
  }
}
