// ============================================================================
// LUMIERE V12.1 — ADMIN COMMAND HANDLERS
// ============================================================================

import { CONFIG, escapeHtml, formatDisplayName, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChat, TgChatShared, TgMessage } from '../types/telegram';
import {
  Repository,
  type SharingDestinationRecord,
  type SubscriberRecord,
} from '../db/repository';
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
  buildUserbaseText,
  formatDestinationType,
  getAdminControlPanelKeyboard,
  getConfigInlineKeyboard,
  getForwardCaptureKeyboard,
  getLiveJobControlKeyboard,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';

export const FORWARD_CAPTURE_TTL_MS = 3 * 60 * 1000;

export type LinkMirrorResult =
  | { ok: true; destination: SharingDestinationRecord }
  | { ok: false; reason: string; htmlError: string };

export function getBroadcasterStub(env: Env) {
  const id = env.BROADCASTER.idFromName('global');
  return env.BROADCASTER.get(id);
}

export async function buildReloadSnapshotText(env: Env): Promise<string> {
  const { ADMIN_IDS } = getCreds(env);
  const sourceInfo = await Repository.ensureSourceSynced(env, null, true);
  const modLines: string[] = [];

  for (let i = 0; i < ADMIN_IDS.length; i += CONFIG.USER_CONCURRENCY) {
    const batch = ADMIN_IDS.slice(i, i + CONFIG.USER_CONCURRENCY);
    const chats = await Promise.all(batch.map((adminId) => TelegramAPI.getChat(env, adminId)));
    for (let j = 0; j < batch.length; j++) {
      const adminId = batch[j]!;
      const chat = chats[j];
      if (chat) {
        const name = formatDisplayName(chat.first_name, chat.last_name, 'Unknown');
        const username = formatTelegramHandle(chat.username) || 'N/A';
        modLines.push(`• ${escapeHtml(name)} — <code>${adminId}</code> (${escapeHtml(username)})`);
      } else {
        modLines.push(`• <code>${adminId}</code> — <i>Unreachable</i>`);
      }
    }
  }

  return (
    `🔄 <b>Credentials Synced</b>\n\n` +
    `<b>Moderators</b>\n${modLines.join('\n')}\n\n` +
    `<b>Source:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
    `<b>Source ID:</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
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

  if (cmd) {
    await Repository.clearAdminMirrorCapture(env, chatId);
  }

  if (cmd === '/start' || cmd === '/help') {
    const sourceInfo = await Repository.ensureSourceSynced(env, null, false);
    await TelegramAPI.sendMessage(
      env,
      chatId,
      buildAdminControlPanelText(sourceInfo),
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

  if (cmd === '/userbase') {
    await executeUserbaseCommand(env, chatId);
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

  if (cmd === '/mirror' || cmd === '/config') {
    const subArg = (parts[1] || '').trim();
    const lowerArg = subArg.toLowerCase();

    if (!subArg) {
      await executeConfigCommand(env, chatId);
      return;
    }

    if (lowerArg === 'pause' || lowerArg === 'resume') {
      await toggleMirrorEnabledCommand(env, chatId, lowerArg === 'resume');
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
      `<b>Mirror Settings Usage</b>\n\n` +
        `• <code>/mirror</code> — View Mirror Settings &amp; delivery details\n` +
        `• <code>/mirror &lt;chat_id&gt;</code> — Link a mirror group or channel\n` +
        `• <code>/mirror pause</code> — Pause mirroring without removing\n` +
        `• <code>/mirror resume</code> — Resume mirroring\n` +
        `• <code>/mirror clear</code> — Remove mirror destination\n\n` +
        `<i><code>/config</code> works identically as an alias.</i>`
    );
    return;
  }

  if (text === 'Cancel' || text === '✖️ Cancel') {
    await Repository.clearAdminMirrorCapture(env, chatId);
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Mirror Picker Closed</b>`,
      { remove_keyboard: true }
    );
    return;
  }

  if (cmd === '/broadcast_now') {
    const stub = getBroadcasterStub(env);
    const res = await stub.dispatchNow();
    if (!res.ok) {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `📭 <b>Broadcast Queue Empty</b>\n\nThere are currently no items queued for dispatch.`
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
    const cancelText = `🛑 <b>Broadcast Queue Cancelled</b>\n\nAll pending queued items have been cleared and the dispatch timer has been reset.`;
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
    if (abortedCount === 0) {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `ℹ️ <b>No Active Jobs</b>\n\nThere is no running or queued broadcast job to abort.`
      );
    } else {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `🛑 <b>Broadcast Aborted</b>\n\nHalted <code>${abortedCount}</code> active/queued broadcast job(s) and cleared pending retries.`
      );
    }
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    chatId,
    `💡 Forward or send media files here to start a broadcast queue, or send <code>/help</code> for commands.`
  );
}

export async function executeConfigCommand(env: Env, adminChatId: number): Promise<void> {
  await Repository.clearAdminMirrorCapture(env, adminChatId);
  const dest = await Repository.getSharingDestination(env);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(dest),
    getConfigInlineKeyboard(dest)
  );
}

async function toggleMirrorEnabledCommand(
  env: Env,
  adminChatId: number,
  enabled: boolean
): Promise<void> {
  const existing = await Repository.getSharingDestination(env);
  if (!existing) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `<b>No Mirror Destination Configured</b>\n\nLink a mirror group or channel first with <code>/mirror &lt;chat_id&gt;</code>.`,
      getConfigInlineKeyboard(null)
    );
    return;
  }

  const updated = await Repository.setMirrorEnabled(env, enabled);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(updated),
    getConfigInlineKeyboard(updated)
  );
}

async function clearSharingDestinationAndReply(env: Env, adminChatId: number): Promise<void> {
  const removed = await Repository.clearSharingDestination(env);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    removed
      ? `<b>Mirror Destination Removed</b>\n\nBroadcasts will now deliver only to approved subscribers.`
      : `<b>No Mirror Destination Configured</b>\n\nNo mirror group or channel was linked.`,
    getConfigInlineKeyboard(null)
  );
}

export async function verifyAndSaveMirrorDestination(
  env: Env,
  adminChatId: number,
  targetId: string,
  fallbackTitle?: string,
  fallbackUsername?: string
): Promise<LinkMirrorResult> {
  const { SOURCE_ID } = getCreds(env);

  if (!/^-\d{5,20}$/.test(targetId) || Number(targetId) >= 0) {
    return {
      ok: false,
      reason: 'Group and channel IDs must be negative.',
      htmlError: `<b>Invalid Chat ID</b>\n\nGroup and channel IDs must be negative (for example <code>-1001234567890</code>).`,
    };
  }

  if (SOURCE_ID && targetId === SOURCE_ID) {
    return {
      ok: false,
      reason: 'Cannot mirror to your Source chat.',
      htmlError: `<b>Invalid Mirror Destination</b>\n\nYou cannot select your Source Channel/Group (<code>${escapeHtml(targetId)}</code>) as the mirror destination.`,
    };
  }

  const chatInfo = await TelegramAPI.getChat(env, targetId);
  if (!chatInfo || chatInfo.type === 'private') {
    return {
      ok: false,
      reason: 'Bot cannot access this chat. Add the bot first.',
      htmlError: `<b>Bot Cannot Access Selected Chat</b>\n\nEnsure the bot is a member of <code>${escapeHtml(targetId)}</code> (or admin with post permission for channels), then try again.`,
    };
  }

  const chatTitle = chatInfo.title || fallbackTitle || 'Mirror Destination';
  const chatType = chatInfo.type || 'unknown';
  const chatUsername = formatTelegramHandle(chatInfo.username || fallbackUsername);

  await Repository.setSharingDestination(env, {
    chatId: targetId,
    chatTitle,
    chatType,
    chatUsername,
    configuredById: adminChatId,
  });

  const saved = await Repository.getSharingDestination(env);
  const destination: SharingDestinationRecord = saved || {
    chatId: targetId,
    chatTitle,
    chatType,
    chatUsername,
    configuredById: adminChatId,
    updatedAt: Date.now(),
    isEnabled: true,
    totalBroadcasts: 0,
    totalItemsDelivered: 0,
    totalFailures: 0,
    lastDeliveryStatus: '',
    lastDeliveryItems: 0,
    lastDeliveryExpected: 0,
    lastDeliveryAt: 0,
    lastError: '',
  };

  return { ok: true, destination };
}

async function linkSharingDestinationById(
  env: Env,
  adminChatId: number,
  targetId: string,
  fallbackTitle?: string,
  fallbackUsername?: string,
  removeReplyKeyboard = false
): Promise<void> {
  const cleanupMarkup = removeReplyKeyboard ? ({ remove_keyboard: true } as const) : null;
  const result = await verifyAndSaveMirrorDestination(
    env,
    adminChatId,
    targetId,
    fallbackTitle,
    fallbackUsername
  );

  if (!result.ok) {
    await TelegramAPI.sendMessage(env, adminChatId, result.htmlError, cleanupMarkup);
    return;
  }

  if (removeReplyKeyboard) {
    const dest = result.destination;
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `<b>Mirror Settings Updated</b>\n\n` +
        `• <b>Destination:</b> <code>${escapeHtml(dest.chatTitle)}</code>\n` +
        `• <b>Type:</b> <code>${formatDestinationType(dest.chatType)}</code>\n` +
        `• <b>Chat ID:</b> <code>${escapeHtml(dest.chatId)}</code>\n` +
        (dest.chatUsername ? `• <b>Username:</b> <code>${escapeHtml(dest.chatUsername)}</code>\n` : '') +
        `• <b>Mirror State:</b> <code>Active</code>\n\n` +
        `All future broadcasts will automatically mirror to this destination. Send <code>/mirror</code> anytime to pause or view delivery details.`,
      { remove_keyboard: true }
    );
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(result.destination),
    getConfigInlineKeyboard(result.destination)
  );
}

export function extractForwardedChatOrigin(msg: TgMessage): TgChat | null {
  const origin = msg.forward_origin;
  if (origin) {
    if (origin.type === 'channel' && origin.chat && origin.chat.type === 'channel') {
      return origin.chat;
    }
    if (
      origin.type === 'chat' &&
      origin.sender_chat &&
      (origin.sender_chat.type === 'group' ||
        origin.sender_chat.type === 'supergroup' ||
        origin.sender_chat.type === 'channel')
    ) {
      return origin.sender_chat;
    }
  }

  if (
    msg.forward_from_chat &&
    (msg.forward_from_chat.type === 'channel' ||
      msg.forward_from_chat.type === 'group' ||
      msg.forward_from_chat.type === 'supergroup')
  ) {
    return msg.forward_from_chat;
  }

  return null;
}

/**
 * Intercepts admin messages while Forward Capture Mode is active so forwarded
 * channel/group posts register and link as the Mirror Destination instead of
 * triggering a direct-forward subscriber broadcast.
 */
export async function handleAdminForwardedMirrorCapture(
  env: Env,
  adminChatId: number,
  msg: TgMessage
): Promise<boolean> {
  const isCapturing = await Repository.hasActiveAdminMirrorCapture(env, adminChatId);
  if (!isCapturing) return false;

  const originChat = extractForwardedChatOrigin(msg);
  if (!originChat) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `<b>No Channel or Group Detected</b>\n\n` +
        `Forward a post directly from a channel or anonymous group (not a personal chat), send <code>/mirror &lt;chat_id&gt;</code>, or tap <b>Cancel</b> below.`,
      getForwardCaptureKeyboard()
    );
    return true;
  }

  const result = await verifyAndSaveMirrorDestination(
    env,
    adminChatId,
    String(originChat.id),
    originChat.title,
    originChat.username
  );

  if (!result.ok) {
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      result.htmlError,
      getForwardCaptureKeyboard()
    );
    return true;
  }

  await Repository.clearAdminMirrorCapture(env, adminChatId);
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(result.destination),
    getConfigInlineKeyboard(result.destination)
  );
  return true;
}

export async function handleChatShared(
  env: Env,
  adminChatId: number,
  chatShared: TgChatShared
): Promise<void> {
  await Repository.clearAdminMirrorCapture(env, adminChatId);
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
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `📭 <b>Queue Status:</b> Idle (0 items queued).`
    );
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

export async function executeUserbaseCommand(env: Env, adminChatId: number): Promise<void> {
  const dir = await Repository.getUserDirectorySummary(env, CONFIG.MAX_PENDING_PREVIEW);
  await TelegramAPI.sendMessage(env, adminChatId, buildUserbaseText(dir));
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
      `🛡 <b>Action Blocked</b>\n\nTelegram ID <code>${user.id}</code> belongs to an active Moderator (<code>ADMIN_IDS</code>) and cannot be removed via <code>/remove</code>.`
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
      `ℹ️ <b>Usage:</b> <code>/remove &lt;telegram-id | @username&gt;</code>\n\n` +
        `• <b>By ID:</b> <code>/remove 612345678</code>\n` +
        `• <b>By Handle:</b> <code>/remove @rohan_m</code>`
    );
    return;
  }

  if (isNumericId) {
    const targetId = Number(rawArg);
    if (ADMIN_IDS.includes(targetId)) {
      await TelegramAPI.sendMessage(
        env,
        adminChatId,
        `🛡 <b>Action Blocked</b>\n\nTelegram ID <code>${targetId}</code> belongs to an active Moderator (<code>ADMIN_IDS</code>) and cannot be removed via <code>/remove</code>.`
      );
      return;
    }

    const user = await Repository.getUser(env, targetId);
    if (!user) {
      await TelegramAPI.sendMessage(
        env,
        adminChatId,
        `🔍 <b>Subscriber Not Found</b>\n\nNo record matched Telegram ID <code>${targetId}</code>.`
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
      `🔍 <b>Subscriber Not Found</b>\n\n` +
        `No record matched <code>${escapeHtml(displayHandle)}</code>.\n` +
        `<i>If they recently changed their username without interacting with the bot, remove them using their numeric ID from your latest monthly .sql backup.</i>`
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
