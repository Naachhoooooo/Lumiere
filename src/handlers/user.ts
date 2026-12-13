// ============================================================================
// LUMIERE V12.1 — SUBSCRIBER PRIVATE CHAT HANDLER
// ============================================================================

import { formatSubscriberStatus } from '../config';
import type { Env } from '../env';
import type { TgMessage } from '../types/telegram';
import { Repository, type SubscriberRecord } from '../db/repository';
import { TelegramAPI } from '../telegram/client';

function formatMembershipSince(user: SubscriberRecord): string {
  const requestedOrApproved = user.approvedAt || user.requestedAt;
  if (!requestedOrApproved) return 'Recent';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(Number(requestedOrApproved)));
}

function buildActiveCard(user: SubscriberRecord, introText: string): string {
  return (
    `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
    `${introText}\n\n` +
    `• <b>Status:</b> <code>${formatSubscriberStatus('APPROVED')}</code>\n` +
    `• <b>Lifetime Receipts:</b> <code>${user.totalDeliveries}</code>\n` +
    `• <b>Membership:</b> <code>Since ${formatMembershipSince(user)}</code>`
  );
}

function buildAccessRequestPrompt(env: Env, chatId: number): Promise<unknown> {
  return TelegramAPI.sendMessage(
    env,
    chatId,
    `<b>Welcome to Lumiere</b>\n\n` +
      `This is a private media distribution bridge. To receive automated release updates, please submit an access request below.`,
    { inline_keyboard: [[{ text: 'Request Access', callback_data: 'req_access' }]] }
  );
}

export async function handleRegularUserMessage(
  env: Env,
  ctx: ExecutionContext,
  msg: TgMessage
): Promise<void> {
  const chatId = Number(msg.chat.id);
  const user = await Repository.getUser(env, chatId);

  if (!user) {
    await buildAccessRequestPrompt(env, chatId);
    return;
  }

  if (user.status === 'BLOCKED') {
    if (user.approvedAt) {
      const outcome = await Repository.restoreBlockedUserAtomic(env, chatId);
      if (outcome === 'RESTORED') {
        ctx.waitUntil(Repository.logTelemetryEvent(env, chatId, 'UNBLOCK_REJOIN'));
        await TelegramAPI.sendMessage(
          env,
          chatId,
          buildActiveCard(
            user,
            'Welcome back — your subscription has been restored. All new releases will be delivered to this chat automatically.'
          )
        );
      } else if (outcome === 'CAPACITY_REACHED') {
        await TelegramAPI.sendMessage(
          env,
          chatId,
          `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
            `The network is currently at full capacity (1,000 active members), so your subscription cannot be automatically restored right now. Please try again later or contact a moderator.\n\n` +
            `• <b>Status:</b> <code>Waitlisted (Capacity Full)</code>`
        );
      } else {
        await buildAccessRequestPrompt(env, chatId);
      }
    } else {
      await buildAccessRequestPrompt(env, chatId);
    }
    return;
  }

  if (user.status === 'PENDING') {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
        `Your access request is currently awaiting moderator approval. You will receive a notification as soon as access is granted.\n\n` +
        `• <b>Status:</b> <code>${formatSubscriberStatus(user.status)}</code>`
    );
    return;
  }

  if (user.status === 'REJECTED') {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `🎬 <b>Lumiere Exclusive Network</b>\n\n` +
        `Your request to join this distribution network was not approved by the moderators.\n\n` +
        `• <b>Status:</b> <code>${formatSubscriberStatus(user.status)}</code>`
    );
    return;
  }

  if (user.status === 'APPROVED') {
    await TelegramAPI.sendMessage(
      env,
      chatId,
      buildActiveCard(
        user,
        'All new releases and updates are automatically delivered directly to this chat.'
      )
    );
  }
}
