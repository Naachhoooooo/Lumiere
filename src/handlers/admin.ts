// ============================================================================
// LUMIERE V12.1 — ADMIN COMMAND HANDLERS
// ============================================================================

import { CONFIG, escapeHtml, formatDisplayName, formatTelegramHandle } from '../config';
import { getCreds, type Env } from '../env';
import type { TgChat, TgChatMember, TgChatShared, TgMessage } from '../types/telegram';
import {
  Repository,
  type SharingDestinationRecord,
  type SubscriberRecord,
} from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  buildActiveJobText,
  buildAdminControlPanelText,
  buildAutoLinkedMirrorText,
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
  getLiveJobControlKeyboard,
  getMirrorAutoLinkedKeyboard,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';

const GROUP_AUTOLINK_DEDUP_WINDOW_MS = 15_000;

export type LinkMirrorResult =
  | { ok: true; destination: SharingDestinationRecord; permissionWarning?: string }
  | { ok: false; reason: string; htmlError: string };

export interface NormalizedMirrorTarget {
  kind: 'id' | 'username';
  value: string;
}

export function normalizeMirrorTargetInput(rawInput: string): NormalizedMirrorTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^-\d{5,20}$/.test(trimmed) && Number(trimmed) < 0) {
    return { kind: 'id', value: trimmed };
  }

  let candidate = trimmed;
  const tmeMatch = candidate.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([^/?#]+)/i);
  if (tmeMatch && tmeMatch[1]) {
    candidate = tmeMatch[1];
  } else if (candidate.startsWith('@')) {
    candidate = candidate.slice(1);
  } else {
    return null;
  }

  if (/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(candidate)) {
    return { kind: 'username', value: `@${candidate}` };
  }

  return null;
}

export function evaluateBotPostPermission(
  chatInfo: TgChat,
  botMember: TgChatMember | null
): string | undefined {
  if (!botMember) return undefined;

  if (botMember.status === 'left' || botMember.status === 'kicked') {
    return 'The bot is not currently an active member of this chat. Broadcast mirroring will fail until the bot is added.';
  }

  if (chatInfo.type === 'channel') {
    if (botMember.status !== 'administrator' && botMember.status !== 'creator') {
      return 'The bot is not an administrator in this channel. Broadcast mirroring will fail until the bot is promoted with Post Messages permission.';
    }
    if (botMember.can_post_messages === false) {
      return 'The bot lacks Post Messages permission in this channel. Broadcast mirroring will fail until Post Messages is enabled.';
    }
    return undefined;
  }

  if (chatInfo.type === 'group' || chatInfo.type === 'supergroup') {
    if (botMember.status === 'administrator' || botMember.status === 'creator') {
      return undefined;
    }
    if (botMember.status === 'restricted') {
      if (botMember.is_member === false || botMember.can_send_messages === false) {
        return 'The bot is currently restricted from sending messages in this group. Broadcast mirroring will fail until send permission is restored.';
      }
      return undefined;
    }
    if (botMember.status === 'member' && chatInfo.permissions?.can_send_messages === false) {
      return 'This group currently disables Send Messages for non-admin members. Promote the bot or enable member messaging so mirroring succeeds.';
    }
  }

  return undefined;
}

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
    `<b>Credentials Synced</b>\n\n` +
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

    if (normalizeMirrorTargetInput(subArg)) {
      await linkSharingDestinationById(env, chatId, subArg, undefined, undefined, false);
      return;
    }

    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Mirror Settings Usage</b>\n\n` +
        `• <code>/mirror</code> — View Mirror Settings &amp; delivery details\n` +
        `• <code>/mirror &lt;chat_id or @username&gt;</code> — Link a mirror group or channel\n` +
        `• <code>/mirror</code> inside a group — Auto-link that group privately in DM\n` +
        `• <code>/mirror pause</code> — Pause mirroring without removing\n` +
        `• <code>/mirror resume</code> — Resume mirroring\n` +
        `• <code>/mirror clear</code> — Remove mirror destination\n\n` +
        `<i><code>/config</code> works identically as an alias.</i>`
    );
    return;
  }

  if (text === 'Cancel' || text === '✖️ Cancel') {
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
  targetInput: string,
  fallbackTitle?: string,
  fallbackUsername?: string
): Promise<LinkMirrorResult> {
  const { SOURCE_ID } = getCreds(env);
  const normalized = normalizeMirrorTargetInput(targetInput);

  if (!normalized) {
    return {
      ok: false,
      reason: 'Use a negative chat ID or public @username.',
      htmlError: `<b>Invalid Mirror Target</b>\n\nProvide a negative group/channel ID (for example <code>-1001234567890</code>) or a public handle (for example <code>@yourchannel</code>).`,
    };
  }

  if (normalized.kind === 'id' && SOURCE_ID && normalized.value === SOURCE_ID) {
    return {
      ok: false,
      reason: 'Cannot mirror to your Source chat.',
      htmlError: `<b>Invalid Mirror Destination</b>\n\nYou cannot select your Source Channel/Group (<code>${escapeHtml(normalized.value)}</code>) as the mirror destination.`,
    };
  }

  const chatInfo = await TelegramAPI.getChat(env, normalized.value);
  if (!chatInfo) {
    return {
      ok: false,
      reason: 'Bot cannot access this chat. Add the bot first.',
      htmlError: `<b>Bot Cannot Access Selected Chat</b>\n\nEnsure the bot is a member of <code>${escapeHtml(normalized.value)}</code> (or admin with post permission for channels), then try again.`,
    };
  }

  if (chatInfo.type === 'private') {
    return {
      ok: false,
      reason: 'Only groups and channels can be linked.',
      htmlError: `<b>Invalid Mirror Target</b>\n\n<code>${escapeHtml(normalized.value)}</code> resolves to a private user chat. Only groups and channels can be configured as a mirror destination.`,
    };
  }

  const resolvedChatId = String(chatInfo.id);
  if (!/^-\d{5,20}$/.test(resolvedChatId) || Number(resolvedChatId) >= 0) {
    return {
      ok: false,
      reason: 'Resolved chat is not a valid group or channel.',
      htmlError: `<b>Invalid Mirror Target</b>\n\nCould not resolve a valid group or channel ID for <code>${escapeHtml(normalized.value)}</code>.`,
    };
  }

  if (SOURCE_ID && resolvedChatId === SOURCE_ID) {
    return {
      ok: false,
      reason: 'Cannot mirror to your Source chat.',
      htmlError: `<b>Invalid Mirror Destination</b>\n\nYou cannot select your Source Channel/Group (<code>${escapeHtml(resolvedChatId)}</code>) as the mirror destination.`,
    };
  }

  let permissionWarning: string | undefined;
  const botIdentity = await TelegramAPI.getBotIdentity(env);
  if (botIdentity.id > 0) {
    const botMember = await TelegramAPI.getChatMember(env, resolvedChatId, botIdentity.id);
    permissionWarning = evaluateBotPostPermission(chatInfo, botMember);
  }

  const chatTitle = chatInfo.title || fallbackTitle || 'Mirror Destination';
  const chatType = chatInfo.type || 'unknown';
  const chatUsername = formatTelegramHandle(chatInfo.username || fallbackUsername);

  await Repository.setSharingDestination(env, {
    chatId: resolvedChatId,
    chatTitle,
    chatType,
    chatUsername,
    configuredById: adminChatId,
  });

  const saved = await Repository.getSharingDestination(env);
  const destination: SharingDestinationRecord = saved || {
    chatId: resolvedChatId,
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

  return { ok: true, destination, permissionWarning };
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
    const warningBlock = result.permissionWarning
      ? `\n\n<b>Permission Warning</b>\n<i>${escapeHtml(result.permissionWarning)}</i>`
      : '';
    await TelegramAPI.sendMessage(
      env,
      adminChatId,
      `<b>Mirror Settings Updated</b>\n\n` +
        `• <b>Destination:</b> <code>${escapeHtml(dest.chatTitle)}</code>\n` +
        `• <b>Type:</b> <code>${formatDestinationType(dest.chatType)}</code>\n` +
        `• <b>Chat ID:</b> <code>${escapeHtml(dest.chatId)}</code>\n` +
        (dest.chatUsername ? `• <b>Username:</b> <code>${escapeHtml(dest.chatUsername)}</code>\n` : '') +
        `• <b>Mirror State:</b> <code>Active</code>` +
        warningBlock +
        `\n\nAll future broadcasts will automatically mirror to this destination. Send <code>/mirror</code> anytime to pause or view delivery details.`,
      { remove_keyboard: true }
    );
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildConfigPanelText(result.destination, result.permissionWarning),
    getConfigInlineKeyboard(result.destination)
  );
}

/**
 * Links an already-joined group or supergroup when an authorized Lumiere moderator
 * taps "Add to Group" (?startgroup=mirror) or runs /mirror inside that group.
 * Always confirms privately in the moderator's DM and never replies in the group.
 */
export async function handleGroupMirrorLinkCommand(
  env: Env,
  msg: TgMessage,
  isStartMirrorPayload: boolean
): Promise<void> {
  const { ADMIN_IDS, SOURCE_ID } = getCreds(env);
  const adminId = Number(msg.from?.id || 0);
  if (!adminId || !ADMIN_IDS.includes(adminId)) return;

  const groupChatId = String(msg.chat.id);
  if (SOURCE_ID && groupChatId === SOURCE_ID) return;

  if (isStartMirrorPayload) {
    const existing = await Repository.getSharingDestination(env);
    if (
      existing &&
      existing.chatId === groupChatId &&
      Date.now() - existing.updatedAt < GROUP_AUTOLINK_DEDUP_WINDOW_MS
    ) {
      return;
    }
  }

  const result = await verifyAndSaveMirrorDestination(
    env,
    adminId,
    groupChatId,
    msg.chat.title,
    msg.chat.username
  );

  if (!result.ok) {
    await TelegramAPI.sendMessage(env, adminId, result.htmlError);
    return;
  }

  const dest = result.destination;
  await TelegramAPI.sendMessage(
    env,
    adminId,
    buildAutoLinkedMirrorText({
      chatTitle: dest.chatTitle,
      chatType: dest.chatType,
      chatId: dest.chatId,
      chatUsername: dest.chatUsername,
      permissionWarning: result.permissionWarning,
      source: 'group_command',
    }),
    getMirrorAutoLinkedKeyboard()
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
