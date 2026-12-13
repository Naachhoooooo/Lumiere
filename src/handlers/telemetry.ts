// ============================================================================
// LUMIERE V12.1 — REACTION TELEMETRY & CHAT MEMBERSHIP HANDLERS
// ============================================================================

import { escapeHtml, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChat, TgChatMemberUpdated, TgMessageReactionUpdated } from '../types/telegram';
import { Repository } from '../db/repository';
import {
  broadcastToAdmins,
  buildAutoLinkedMirrorText,
  getMirrorAutoLinkedKeyboard,
} from '../telegram/ui';
import { evaluateBotPostPermission } from './admin';

const PASSIVE_KNOWN_CHAT_TTL_MS = 30 * 60 * 1000;
const PASSIVE_KNOWN_CHAT_CACHE_MAX = 500;

interface CachedKnownChat {
  title: string;
  username: string;
  recordedAt: number;
}

const passiveKnownChatCache = new Map<string, CachedKnownChat>();

export function resetPassiveKnownChatCache(): void {
  passiveKnownChatCache.clear();
}

function rememberPassiveChat(chatId: string, title: string, username: string, now: number): void {
  if (passiveKnownChatCache.size >= PASSIVE_KNOWN_CHAT_CACHE_MAX && !passiveKnownChatCache.has(chatId)) {
    const oldestKey = passiveKnownChatCache.keys().next().value;
    if (oldestKey !== undefined) {
      passiveKnownChatCache.delete(oldestKey);
    }
  }
  passiveKnownChatCache.set(chatId, { title, username, recordedAt: now });
}

/**
 * Passively registers non-source groups and channels the bot already belongs to
 * into D1 known_chats with a 30-minute per-isolate throttle so busy chats consume
 * virtually zero Cloudflare Free Tier D1 write quota.
 */
export async function recordPassiveKnownChat(
  env: Env,
  chat: TgChat | undefined
): Promise<void> {
  if (!chat || chat.type === 'private') return;
  const chatId = String(chat.id);
  if (!/^-\d{5,20}$/.test(chatId)) return;

  const { SOURCE_ID } = getCreds(env);
  if (SOURCE_ID && chatId === SOURCE_ID) return;

  const chatTitle = chat.title || 'Unnamed Group/Channel';
  const chatUsername = formatTelegramHandle(chat.username);
  const now = Date.now();

  const cached = passiveKnownChatCache.get(chatId);
  if (
    cached &&
    cached.title === chatTitle &&
    cached.username === chatUsername &&
    now - cached.recordedAt < PASSIVE_KNOWN_CHAT_TTL_MS
  ) {
    return;
  }

  rememberPassiveChat(chatId, chatTitle, chatUsername, now);

  await Repository.upsertKnownChat(env, {
    chatId,
    chatTitle,
    chatType: chat.type || 'unknown',
    chatUsername,
  });
}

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

  const chatTitle = myChatMember.chat.title || 'Unnamed Group/Channel';
  const chatId = String(myChatMember.chat.id);
  const chatType = myChatMember.chat.type || 'unknown';
  const chatUsername = formatTelegramHandle(myChatMember.chat.username);

  if (!isIn) {
    passiveKnownChatCache.delete(chatId);
    await Repository.removeKnownChat(env, chatId);
    return;
  }

  const { SOURCE_ID } = getCreds(env);
  if (SOURCE_ID && chatId === SOURCE_ID) {
    if (wasOut) {
      const announcement =
        `<b>Bot added to Source group/channel</b>\n\n` +
        `• <b>Name:</b> <code>${escapeHtml(chatTitle)}</code>\n` +
        `• <b>ID:</b> <code>${escapeHtml(chatId)}</code>`;
      await broadcastToAdmins(env, announcement);
    }
    return;
  }

  rememberPassiveChat(chatId, chatTitle, chatUsername, Date.now());

  if (wasOut) {
    await Repository.setSharingDestination(env, {
      chatId,
      chatTitle,
      chatType,
      chatUsername,
      configuredById: Number(myChatMember.from?.id || 0),
    });

    const permissionWarning = evaluateBotPostPermission(
      myChatMember.chat,
      myChatMember.new_chat_member || null
    );

    await broadcastToAdmins(
      env,
      buildAutoLinkedMirrorText({
        chatTitle,
        chatType,
        chatId,
        chatUsername,
        permissionWarning,
        source: 'joined',
      }),
      getMirrorAutoLinkedKeyboard()
    );
    return;
  }

  await Repository.upsertKnownChat(env, {
    chatId,
    chatTitle,
    chatType,
    chatUsername,
  });
}
