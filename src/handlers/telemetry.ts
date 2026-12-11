// ============================================================================
// LUMIERE V12.1 — REACTION TELEMETRY & CHAT MEMBERSHIP HANDLERS
// ============================================================================

import { escapeHtml } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChatMemberUpdated, TgMessageReactionUpdated } from '../types/telegram';
import { Repository } from '../db/repository';
import { TelegramAPI } from '../telegram/client';

export async function handleMessageReaction(
  env: Env,
  reactionUpdate: TgMessageReactionUpdated
): Promise<void> {
  if (!reactionUpdate.chat || !reactionUpdate.user) return;
  if (reactionUpdate.chat.type !== 'private') return;
  if (!reactionUpdate.user.id) return;

  const newReactions = Array.isArray(reactionUpdate.new_reaction)
    ? reactionUpdate.new_reaction
    : [];
  const emojis = newReactions.map((r) => r.emoji || r.custom_emoji_id || 'reaction');

  await Repository.recordReactionTelemetry(
    env,
    reactionUpdate.user,
    Number(reactionUpdate.message_id || 0),
    emojis
  );
}

export async function handleBotChatMemberUpdate(
  env: Env,
  myChatMember: TgChatMemberUpdated
): Promise<void> {
  if (!myChatMember.chat || myChatMember.chat.type === 'private') return;

  const oldStatus = myChatMember.old_chat_member?.status || 'left';
  const newStatus = myChatMember.new_chat_member?.status || '';

  const wasOut = oldStatus === 'left' || oldStatus === 'kicked';
  const isIn =
    newStatus === 'member' ||
    newStatus === 'administrator' ||
    (newStatus === 'restricted' && Boolean(myChatMember.new_chat_member?.is_member));

  if (!wasOut || !isIn) return;

  const { ADMIN_IDS } = getCreds(env);
  const chatTitle = myChatMember.chat.title || 'Unnamed Group/Channel';
  const chatId = String(myChatMember.chat.id);

  const announcement =
    `<b>Bot added to a new group/channel</b>\n\n` +
    `<b>Name:</b> <code>${escapeHtml(chatTitle)}</code>\n` +
    `<b>ID:</b> <code>${escapeHtml(chatId)}</code>`;

  for (const adminId of ADMIN_IDS) {
    await TelegramAPI.sendMessage(env, adminId, announcement);
  }
}
