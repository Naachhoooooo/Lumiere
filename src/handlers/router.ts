// ============================================================================
// LUMIERE V12.1 — TELEGRAM UPDATE ROUTER
// ============================================================================

import { formatDisplayName } from '../config';
import { getCreds, type Env } from '../env';
import type { TgMessage, TgUpdate } from '../types/telegram';
import { Repository } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  getBroadcasterStub,
  handleAdminMessage,
  handleChatShared,
  handleGroupMirrorLinkCommand,
} from './admin';
import { handleCallbackQuery } from './callbacks';
import {
  handleBotChatMemberUpdate,
  handleMessageReaction,
  recordPassiveKnownChat,
} from './telemetry';
import { handleRegularUserMessage } from './user';

interface ParsedGroupMirrorCommand {
  kind: 'start_mirror' | 'mirror';
  targetBot?: string;
}

function parseGroupMirrorCommand(text: string): ParsedGroupMirrorCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const parts = trimmed.split(/\s+/);
  const rawCmd = parts[0] || '';
  const [baseCmd, mention] = rawCmd.split('@');
  const cmd = (baseCmd || '').toLowerCase();
  const targetBot = mention ? mention.toLowerCase() : undefined;

  if (cmd === '/start' && (parts[1] || '').toLowerCase() === 'mirror') {
    return { kind: 'start_mirror', targetBot };
  }

  if ((cmd === '/mirror' || cmd === '/config') && !parts[1]) {
    return { kind: 'mirror', targetBot };
  }

  return null;
}

function isBroadcastablePost(msg: TgMessage | undefined): boolean {
  if (!msg) return false;

  if (
    msg.pinned_message ||
    msg.new_chat_members ||
    msg.left_chat_member ||
    msg.new_chat_title ||
    msg.new_chat_photo ||
    msg.delete_chat_photo ||
    msg.group_chat_created ||
    msg.supergroup_chat_created ||
    msg.channel_chat_created ||
    msg.message_auto_delete_timer_changed ||
    msg.migrate_to_chat_id ||
    msg.migrate_from_chat_id ||
    msg.forum_topic_created ||
    msg.forum_topic_closed ||
    msg.forum_topic_reopened ||
    msg.forum_topic_edited
  ) {
    return false;
  }

  return Boolean(
    msg.text ||
      msg.caption ||
      msg.photo ||
      msg.document ||
      msg.video ||
      msg.audio ||
      msg.animation ||
      msg.voice ||
      msg.video_note ||
      msg.sticker ||
      msg.poll ||
      msg.location ||
      msg.venue ||
      msg.contact
  );
}

function isDirectBroadcastCandidate(msg: TgMessage): boolean {
  if (!isBroadcastablePost(msg)) return false;
  if (msg.text?.trim().startsWith('/')) return false;

  const isForwarded = Boolean(
    msg.forward_origin || msg.forward_date || msg.forward_from || msg.forward_from_chat
  );
  const hasMedia = Boolean(
    msg.photo ||
      msg.document ||
      msg.video ||
      msg.audio ||
      msg.animation ||
      msg.voice ||
      msg.video_note ||
      msg.sticker ||
      msg.poll
  );

  return isForwarded || hasMedia;
}

function isAuthorizedGroupSourceSender(msg: TgMessage, adminIds: number[]): boolean {
  if (msg.chat.type !== 'group' && msg.chat.type !== 'supergroup') {
    return true;
  }
  // Allow anonymous group admin or linked-channel automatic posts
  if (msg.sender_chat && String(msg.sender_chat.id) === String(msg.chat.id)) {
    return true;
  }
  if (!msg.from || msg.from.is_bot) {
    return false;
  }
  return adminIds.includes(Number(msg.from.id));
}

async function handleSourcePost(env: Env, post: TgMessage, fromMessageUpdate: boolean): Promise<void> {
  if (!isBroadcastablePost(post)) return;
  const { SOURCE_ID, ADMIN_IDS } = getCreds(env);
  if (!SOURCE_ID || String(post.chat.id) !== SOURCE_ID) return;

  if (fromMessageUpdate && !isAuthorizedGroupSourceSender(post, ADMIN_IDS)) {
    return;
  }

  const sourceInfo = await Repository.ensureSourceSynced(env, post.chat, false);
  const stub = getBroadcasterStub(env);
  await stub.enqueuePost(
    String(post.chat.id),
    sourceInfo.sourceTitle,
    Number(post.message_id),
    post.media_group_id ? String(post.media_group_id) : null
  );
}

async function handleAdminDirectForward(env: Env, msg: TgMessage): Promise<void> {
  const senderName = formatDisplayName(msg.from?.first_name, msg.from?.last_name, 'Admin');
  const stub = getBroadcasterStub(env);
  await stub.enqueuePost(
    String(msg.chat.id),
    `Direct Forward · ${senderName}`,
    Number(msg.message_id),
    msg.media_group_id ? String(msg.media_group_id) : null
  );
}

export async function routeTelegramUpdate(
  env: Env,
  ctx: ExecutionContext,
  update: TgUpdate
): Promise<void> {
  const { SOURCE_ID, ADMIN_IDS } = getCreds(env);

  const fromUser = update.message?.from || update.callback_query?.from;
  if (fromUser && !fromUser.is_bot && !ADMIN_IDS.includes(Number(fromUser.id))) {
    ctx.waitUntil(Repository.recordApprovedUserActivity(env, fromUser));
  }

  if (update.message_reaction) {
    await handleMessageReaction(env, update.message_reaction);
    return;
  }

  if (update.my_chat_member) {
    await handleBotChatMemberUpdate(env, update.my_chat_member);
    return;
  }

  if (update.callback_query) {
    await handleCallbackQuery(env, ctx, update.callback_query);
    return;
  }

  if (update.channel_post) {
    if (SOURCE_ID && String(update.channel_post.chat.id) === SOURCE_ID) {
      await handleSourcePost(env, update.channel_post, false);
    } else {
      ctx.waitUntil(recordPassiveKnownChat(env, update.channel_post.chat));
    }
    return;
  }

  if (update.message) {
    if (SOURCE_ID && String(update.message.chat.id) === SOURCE_ID) {
      await handleSourcePost(env, update.message, true);
      return;
    }

    if (update.message.chat.type !== 'private') {
      const fromId = Number(update.message.from?.id || 0);
      const parsedGroupCmd =
        !update.message.from?.is_bot && ADMIN_IDS.includes(fromId)
          ? parseGroupMirrorCommand(update.message.text || '')
          : null;

      if (parsedGroupCmd) {
        if (parsedGroupCmd.targetBot) {
          const botUsername = (await TelegramAPI.getBotUsername(env)).toLowerCase();
          if (botUsername && parsedGroupCmd.targetBot !== botUsername) {
            ctx.waitUntil(recordPassiveKnownChat(env, update.message.chat));
            return;
          }
        }
        await handleGroupMirrorLinkCommand(
          env,
          update.message,
          parsedGroupCmd.kind === 'start_mirror'
        );
        return;
      }

      ctx.waitUntil(recordPassiveKnownChat(env, update.message.chat));
      return;
    }

    if (update.message.from?.is_bot) return;

    const chatId = Number(update.message.chat.id);
    if (ADMIN_IDS.includes(chatId) && update.message.chat_shared) {
      await handleChatShared(env, chatId, update.message.chat_shared);
      return;
    }

    if (!isBroadcastablePost(update.message)) return;

    if (ADMIN_IDS.includes(chatId)) {
      if (isDirectBroadcastCandidate(update.message)) {
        await handleAdminDirectForward(env, update.message);
      } else {
        await handleAdminMessage(env, chatId, (update.message.text || '').trim());
      }
    } else {
      await handleRegularUserMessage(env, ctx, update.message);
    }
  }
}
