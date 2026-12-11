// ============================================================================
// LUMIERE V12.1 — ADMIN COMMAND HANDLERS
// ============================================================================

import { CONFIG, escapeHtml, formatDisplayName, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChatShared } from '../types/telegram';
import { Repository, type SubscriberRecord } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  buildActiveJobText,
  buildAdminControlPanelText,
  buildConfigPanelText,
  buildInsightsText,
  buildQueuePanelText,
  buildRemoveConfirmKeyboard,
  buildRemoveConfirmText,
  buildRemoveMultiMatchKeyboard,
  buildRemoveMultiMatchText,
  buildUserListText,
  getAdminControlPanelKeyboard,
  getConfigInlineKeyboard,
  getLiveJobControlKeyboard,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';

export function getBroadcasterStub(env: Env) {
  const id = env.BROADCASTER.idFromName('global');
  return env.BROADCASTER.get(id);
}

export async function buildReloadSnapshotText(env: Env): Promise<string> {
  const { ADMIN_IDS } = getCreds(env);
  const sourceInfo = await Repository.ensureSourceSynced(env, null, true);
  const modLines: string[] = [];

  for (const adminId of ADMIN_IDS) {
    const chat = await TelegramAPI.getChat(env, adminId);
    if (chat) {
      const name = formatDisplayName(chat.first_name, chat.last_name, 'Unknown');
      const username = formatTelegramHandle(chat.username) || 'N/A';
      modLines.push(`• ${escapeHtml(name)} — <code>${adminId}</code> (${escapeHtml(username)})`);
    } else {
      modLines.push(`• <code>${adminId}</code> — <i>Unreachable</i>`);
    }
  }

  return (
    `🔄 <b>Credentials Synced</b>\n\n` +
    `<b>Moderators</b>\n${modLines.join('\n')}\n\n` +
    `• <b>Source:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code> (<code>${escapeHtml(sourceInfo.sourceId)}</code>)`
  );
}

export async function handleAdminMessage(
  env: Env,
  chatId: number,
  text: string
): Promise<void> {
  const parts = text.trim().split(/\s+/);
  const rawCmd = parts[0] || '';
  const cmd = rawCmd.startsWith('/') ? rawCmd.split('@')[0]!.toLowerCase() : '';

  if (cmd === '/start' || cmd === '/help') {
    const [sourceInfo, dest] = await Promise.all([
      Repository.ensureSourceSynced(env, null, false),
      Repository.getSharingDestination(env),
    ]);
    await TelegramAPI.sendMessage(
      env,
      chatId,
      buildAdminControlPanelText(sourceInfo, dest),
      getAdminControlPanelKeyboard()
    );
    return;
  }

  if (cmd === '/reload') {
    await TelegramAPI.sendMessage(env, chatId, await buildReloadSnapshotText(env));
    return;
  }

  if (cmd === '/status') {
    await executeStatusCommand(env, chatId);
    return;
  }

  if (cmd === '/userlist') {
    await executeUserListCommand(env, chatId);
    return;
  }

  if (cmd === '/insights' || cmd === '/telemetry') {
    await executeInsightsCommand(env, chatId);
    return;
  }

  if (cmd === '/remove') {
    await executeRemoveCommand(env, chatId, text);
    return;
  }

  if (cmd === '/config') {
    const subArg = (parts[1] || '').trim();
    const lowerArg = subArg.toLowerCase();

    if (!subArg) {
      await executeConfigCommand(env, chatId);
      return;
    }

    if (lowerArg === 'clear' || lowerArg === 'remove') {
      await clearSharingDestinationAndReply(env, chatId);
      return;
    }

    if (/^-?\d{5,20}$/.test(subArg)) {
      await linkSharingDestinationById(env, chatId, subArg, undefined, undefined, false);
      return;
    }

    await TelegramAPI.sendMessage(
      env,
      chatId,
      `ℹ️ <b>Usage:</b> <code>/config</code>, <code>/config &lt;chat_id&gt;</code>, or <code>/config clear</code>\n\n` +
        `• Example: <code>/config -1001234567890</code>`
    );
    return;
  }

  if (text === '✖️ Cancel') {
    await TelegramAPI.sendMessage(env, chatId, `✖️ <b>Picker Closed</b>`, { remove_keyboard: true });
    return;
  }

  if (cmd === '/broadcast_now') {
    const stub = getBroadcasterStub(env);
    const res = await stub.dispatchNow();
    if (!res.ok) {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `📭 <b>Queue Empty</b>\n\nThere are no items queued for dispatch.`
      );
      return;
    }
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `🚀 <b>Dispatch Triggered</b>\n\nFrozen <code>${res.itemCount}</code> item(s) for dispatch. Delivery is starting now.`
    );
    return;
  }

  if (cmd === '/cancel') {
    const stub = getBroadcasterStub(env);
    const { panelMessages, hadActive } = await stub.cancelPendingQueue();
    const cancelText = `🛑 <b>Queue Cancelled</b>\n\nPending items cleared and timer reset.`;
    if (hadActive && panelMessages.length > 0) {
      await syncQueuePanelsAcrossAdmins(env, panelMessages, cancelText, null);
    } else {
      await TelegramAPI.sendMessage(env, chatId, cancelText);
    }
    return;
  }

  if (cmd === '/abort') {
    const stub = getBroadcasterStub(env);
    const { abortedCount } = await stub.abortRunningJobs();
    await TelegramAPI.sendMessage(
      env,
      chatId,
      abortedCount === 0
        ? `ℹ️ <b>No Active Jobs</b>\n\nNothing is currently dispatching.`
        : `🛑 <b>Broadcast Aborted</b>\n\nHalted <code>${abortedCount}</code> job(s) and cleared retries.`
    );
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    chatId,
    `💡 Forward or send media here to queue a broadcast, or send <code>/help</code>.`
  );
}

export async function executeConfigCommand(env: Env, adminChatId: number): Promise<void> {
  const dest = await Repository.getSharingDestination(env);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(dest),
    getConfigInlineKeyboard(Boolean(dest))
  );
}

async function clearSharingDestinationAndReply(env: Env, adminChatId: number): Promise<void> {
  const removed = await Repository.clearSharingDestination(env);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    removed
      ? `🗑 <b>Sharing Destination Removed</b>\n\nBroadcasts will deliver only to approved subscribers.`
      : `ℹ️ <b>No Destination Set</b>\n\nNo sharing group or channel was linked.`,
    { remove_keyboard: true }
  );
}

async function linkSharingDestinationById(
  env: Env,
  adminChatId: number,
  targetId: string,
  fallbackTitle?: string,
  fallbackUsername?: string,
  removeReplyKeyboard = true
): Promise<void> {
  const { SOURCE_ID } = getCreds(env);
  const cleanupMarkup = removeReplyKeyboard ? ({ remove_keyboard: true } as const) : null;

  if (Number(targetId) >= 0) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `⚠️ <b>Invalid Chat ID</b>\n\nGroup and channel IDs must be negative (for example <code>-1001234567890</code>).`,
      cleanupMarkup
    );
    return;
  }

  if (SOURCE_ID && targetId === SOURCE_ID) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `⚠️ <b>Invalid Destination</b>\n\nYour Source Channel/Group (<code>${escapeHtml(targetId)}</code>) cannot also be the sharing destination.`,
      cleanupMarkup
    );
    return;
  }

  const chatInfo = await TelegramAPI.getChat(env, targetId);
  if (!chatInfo || chatInfo.type === 'private') {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `⚠️ <b>Cannot Access Chat</b>\n\nMake sure the bot is a member of <code>${escapeHtml(targetId)}</code> (or admin with post permission for channels), then try again.`,
      cleanupMarkup
    );
    return;
  }

  const chatTitle = chatInfo.title || fallbackTitle || 'Sharing Destination';
  const chatType = chatInfo.type || 'unknown';
  const chatUsername = formatTelegramHandle(chatInfo.username || fallbackUsername);

  await Repository.setSharingDestination(env, {
    chatId: targetId,
    chatTitle,
    chatType,
    chatUsername,
    configuredById: adminChatId,
  });

  if (removeReplyKeyboard) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `✅ <b>Destination Linked</b>\n\n• <b>Chat:</b> <code>${escapeHtml(chatTitle)}</code> (<code>${escapeHtml(chatType)}</code>)\n• <b>ID:</b> <code>${escapeHtml(targetId)}</code>`,
      { remove_keyboard: true }
    );
    return;
  }

  const saved = await Repository.getSharingDestination(env);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(saved),
    getConfigInlineKeyboard(true)
  );
}

export async function handleChatShared(
  env: Env,
  adminChatId: number,
  chatShared: TgChatShared
): Promise<void> {
  await linkSharingDestinationById(
    env,
    adminChatId,
    String(chatShared.chat_id),
    chatShared.title,
    chatShared.username,
    true
  );
}

export async function executeStatusCommand(env: Env, adminChatId: number): Promise<void> {
  const { queue, activeJob } = await getBroadcasterStub(env).getStatus();

  if (!queue.active && !activeJob) {
    await TelegramAPI.sendMessage(env, adminChatId, `📭 <b>Queue Status:</b> Idle`);
    return;
  }

  if (activeJob) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      buildActiveJobText(activeJob),
      getLiveJobControlKeyboard()
    );
  }

  if (queue.active && queue.itemCount > 0) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      buildQueuePanelText(queue),
      getQueueControlKeyboard()
    );
  }
}

export async function executeInsightsCommand(env: Env, adminChatId: number): Promise<void> {
  const data = await Repository.getInsightsSnapshot(env);
  await TelegramAPI.sendMessage(env, adminChatId, buildInsightsText(data));
}

export async function executeUserListCommand(env: Env, adminChatId: number): Promise<void> {
  const dir = await Repository.getUserDirectorySummary(env, CONFIG.MAX_PENDING_PREVIEW);
  await TelegramAPI.sendMessage(env, adminChatId, buildUserListText(dir));
}

async function sendRemovePromptOrBlocked(
  env: Env,
  adminChatId: number,
  user: SubscriberRecord,
  adminIds: number[]
): Promise<void> {
  if (adminIds.includes(user.id)) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `🛡 <b>Action Blocked</b>\n\nTelegram ID <code>${user.id}</code> belongs to an active Moderator (<code>ADMIN_IDS</code>) and cannot be removed.`
    );
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildRemoveConfirmText(user),
    buildRemoveConfirmKeyboard(user.id)
  );
}

/**
 * 2-step safe /remove supporting numeric Telegram IDs and @username handles.
 */
async function executeRemoveCommand(
  env: Env,
  adminChatId: number,
  text: string
): Promise<void> {
  const { ADMIN_IDS } = getCreds(env);
  const parts = text.trim().split(/\s+/);
  const rawArg = parts[1]?.trim() || '';

  const isNumericId = /^\d+$/.test(rawArg);
  const isHandle = !isNumericId && /^@?[a-zA-Z0-9_]{4,32}$/.test(rawArg);

  if (!isNumericId && !isHandle) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `ℹ️ <b>Usage:</b> <code>/remove &lt;id | @username&gt;</code>`
    );
    return;
  }

  if (isNumericId) {
    const targetId = Number(rawArg);
    if (ADMIN_IDS.includes(targetId)) {
      await TelegramAPI.sendMessage(
        env,
        adminChatId,
        `🛡 <b>Action Blocked</b>\n\nTelegram ID <code>${targetId}</code> belongs to an active Moderator (<code>ADMIN_IDS</code>) and cannot be removed.`
      );
      return;
    }

    const user = await Repository.getUser(env, targetId);
    if (!user) {
      await TelegramAPI.sendMessage(
        env,
        adminChatId,
        `🔍 <b>Not Found</b>\n\nNo subscriber matched ID <code>${targetId}</code>.`
      );
      return;
    }

    await sendRemovePromptOrBlocked(env, adminChatId, user, ADMIN_IDS);
    return;
  }

  const displayHandle = formatTelegramHandle(rawArg);
  const matches = await Repository.findUsersByUsername(env, rawArg);

  if (matches.length === 0) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `🔍 <b>Not Found</b>\n\nNo subscriber matched <code>${escapeHtml(displayHandle)}</code>.`
    );
    return;
  }

  if (matches.length === 1) {
    await sendRemovePromptOrBlocked(env, adminChatId, matches[0]!, ADMIN_IDS);
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildRemoveMultiMatchText(displayHandle, matches),
    buildRemoveMultiMatchKeyboard(matches)
  );
}
