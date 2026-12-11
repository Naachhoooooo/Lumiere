// ============================================================================
// LUMIERE V12.1 — UI BUILDERS & ADMIN PANEL SYNC
// ============================================================================

import {
  CONFIG,
  escapeHtml,
  formatDisplayName,
  formatRemainingTime,
  formatTimeAgo,
  getFormattedIST,
} from '../config';
import { getCreds, type Env } from '../env';
import type {
  ChatAdministratorRights,
  InlineKeyboardMarkup,
  ReplyKeyboardMarkup,
} from '../types/telegram';
import type {
  InsightsData,
  SharingDestinationRecord,
  SourceInfo,
  SubscriberRecord,
  UserDirectorySummary,
} from '../db/repository';
import { TelegramAPI } from './client';

export interface PanelMessageRef {
  adminId: number;
  messageId: number;
}

export interface QueueStatusSnapshot {
  sourceId: string;
  sourceTitle: string;
  active: boolean;
  openedAt: number;
  expiresAt: number;
  driftCount: number;
  maxDrifts: number;
  itemCount: number;
  panelMessages: PanelMessageRef[];
}

export interface ActiveJobSnapshot {
  id: number;
  sourceTitle: string;
  totalItems: number;
  totalSubscribers: number;
  sentCount: number;
  failedCount: number;
  blockedCount: number;
  retryPending: number;
  status: string;
  startedAt: number;
  queuedJobsCount: number;
}

/**
 * Sends a message to all (or up to `maxAdmins`) configured moderators in
 * socket-safe concurrent batches (`<= CONFIG.USER_CONCURRENCY`).
 */
export async function broadcastToAdmins(
  env: Env,
  text: string,
  replyMarkup: InlineKeyboardMarkup | null = null,
  maxAdmins?: number
): Promise<PanelMessageRef[]> {
  const { ADMIN_IDS } = getCreds(env);
  const targets = maxAdmins !== undefined ? ADMIN_IDS.slice(0, maxAdmins) : ADMIN_IDS;
  const sentRefs: PanelMessageRef[] = [];

  for (let i = 0; i < targets.length; i += CONFIG.USER_CONCURRENCY) {
    const batch = targets.slice(i, i + CONFIG.USER_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (adminId) => {
        const res = await TelegramAPI.sendMessage(env, adminId, text, replyMarkup);
        return res?.message_id ? { adminId, messageId: res.message_id } : null;
      })
    );
    for (const ref of results) {
      if (ref) sentRefs.push(ref);
    }
  }

  return sentRefs;
}

export function buildProgressBar(completed: number, total: number, width = 10): string {
  if (total <= 0) return '░'.repeat(width) + ' 0%';
  const ratio = Math.min(1, Math.max(0, completed / total));
  const filled = Math.round(ratio * width);
  const pct = Math.round(ratio * 100);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${pct}%`;
}

// ----------------------------------------------------------------------------
// Moderator Control Panel (/start, /help) & Overview Cards
// ----------------------------------------------------------------------------

export function buildAdminControlPanelText(sourceInfo: SourceInfo): string {
  return (
    `🎬 <b>Lumiere Moderator Console</b>\n\n` +
    `<b>Broadcast Queue</b>\n` +
    `• <code>/status</code> — Queue &amp; live delivery progress\n` +
    `• <code>/broadcast_now</code> — Freeze &amp; dispatch immediately\n` +
    `• <code>/cancel</code> — Clear pending collection queue\n` +
    `• <code>/abort</code> — Halt active or queued job\n\n` +
    `<b>Vault &amp; Analytics</b>\n` +
    `• <code>/userlist</code> — Subscriber directory &amp; pending queue\n` +
    `• <code>/insights</code> — Reach, engagement &amp; reactions\n` +
    `• <code>/remove &lt;id | @user&gt;</code> — 2-step subscriber removal\n` +
    `• <code>/config</code> — Optional sharing group/channel\n` +
    `• <code>/reload</code> — Sync source info &amp; moderators\n\n` +
    `💡 <i>Tip: Forward or upload media directly to this chat to start a broadcast queue anytime.</i>\n\n` +
    `📡 <b>Source:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
    `🆔 <b>Source ID:</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
  );
}

export function getAdminControlPanelKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: '📊 Status', callback_data: 'panel_status' },
        { text: '📈 Insights', callback_data: 'panel_insights' },
      ],
      [
        { text: '👥 Directory', callback_data: 'panel_users' },
        { text: '⚙️ Config', callback_data: 'panel_config' },
      ],
      [{ text: '🔄 Reload', callback_data: 'panel_reload' }],
    ],
  };
}

const GROUP_ADMIN_RIGHTS: ChatAdministratorRights = {
  is_anonymous: false,
  can_manage_chat: true,
  can_delete_messages: false,
  can_manage_video_chats: false,
  can_restrict_members: false,
  can_promote_members: false,
  can_change_info: false,
  can_invite_users: false,
  can_post_stories: false,
  can_edit_stories: false,
  can_delete_stories: false,
};

const CHANNEL_ADMIN_RIGHTS: ChatAdministratorRights = {
  ...GROUP_ADMIN_RIGHTS,
  can_post_messages: true,
};

export const CONFIG_CHAT_REQUEST_IDS = {
  GROUP: 101,
  CHANNEL: 102,
} as const;

export function buildConfigPanelText(dest: SharingDestinationRecord | null): string {
  const currentBlock = dest
    ? `• 🎯 <b>Destination:</b> <code>${escapeHtml(dest.chatTitle)}</code>\n` +
      `• 🏷 <b>Type:</b> <code>${escapeHtml(dest.chatType)}</code>\n` +
      `• 🆔 <b>Chat ID:</b> <code>${escapeHtml(dest.chatId)}</code>\n` +
      (dest.chatUsername ? `• 🔖 <b>Username:</b> <code>${escapeHtml(dest.chatUsername)}</code>\n` : '') +
      `• 🕒 <b>Updated:</b> <code>${getFormattedIST(new Date(dest.updatedAt))}</code>`
    : `• 🎯 <b>Destination:</b> <i>None configured</i>`;

  return (
    `⚙️ <b>Sharing Destination Config</b>\n\n` +
    `Every broadcast is mirrored to at most <b>one</b> optional sharing group or channel alongside your approved subscribers.\n\n` +
    `${currentBlock}\n\n` +
    `Tap a button below to pick a chat and grant the bot required posting permissions (replaces any existing destination).`
  );
}

export function getConfigPickerKeyboard(hasDestination: boolean): ReplyKeyboardMarkup {
  const actionRow = hasDestination
    ? [{ text: '🗑 Remove Destination' }, { text: '✖️ Close Config' }]
    : [{ text: '✖️ Close Config' }];

  return {
    keyboard: [
      [
        {
          text: '👥 Select Sharing Group',
          request_chat: {
            request_id: CONFIG_CHAT_REQUEST_IDS.GROUP,
            chat_is_channel: false,
            request_title: true,
            request_username: true,
            user_administrator_rights: GROUP_ADMIN_RIGHTS,
            bot_administrator_rights: GROUP_ADMIN_RIGHTS,
          },
        },
        {
          text: '📢 Select Sharing Channel',
          request_chat: {
            request_id: CONFIG_CHAT_REQUEST_IDS.CHANNEL,
            chat_is_channel: true,
            request_title: true,
            request_username: true,
            user_administrator_rights: CHANNEL_ADMIN_RIGHTS,
            bot_administrator_rights: CHANNEL_ADMIN_RIGHTS,
          },
        },
      ],
      actionRow,
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
    input_field_placeholder: 'Select a sharing group or channel...',
  };
}

export function buildInsightsText(data: InsightsData): string {
  const total = Object.values(data.statusCounts).reduce((a, b) => a + b, 0);
  const approvedCount = data.statusCounts['APPROVED'] || 0;
  const blockedCount = data.statusCounts['BLOCKED'] || 0;
  const pendingCount = data.statusCounts['PENDING'] || 0;
  const approvedBase = approvedCount || 1;

  const reachablePct30 = ((data.reachable30d / approvedBase) * 100).toFixed(1);
  const engagedPct30 = ((data.engaged30d / approvedBase) * 100).toFixed(1);
  const premiumPct = ((data.premiumCount / approvedBase) * 100).toFixed(1);

  const lastBroadcastText = data.lastBroadcast
    ? `• <b>Last Drop:</b> ${formatTimeAgo(data.lastBroadcast.completedAt)}\n` +
      `• <b>Result:</b> <code>${data.lastBroadcast.deliveredCount}</code> delivered · <code>${data.lastBroadcast.failedCount}</code> failed`
    : `• <b>Last Drop:</b> <i>None yet</i>`;

  return (
    `📊 <b>Lumiere Insights</b>\n\n` +
    `<b>Audience Health</b>\n` +
    `• 👥 <b>Registered:</b> <code>${total}</code>\n` +
    `• ✅ <b>Active:</b> <code>${approvedCount}</code>\n` +
    `• ⏳ <b>Pending:</b> <code>${pendingCount}</code>\n` +
    `• 🚫 <b>Blocked:</b> <code>${blockedCount}</code>\n\n` +
    `<b>Reach &amp; Engagement</b>\n` +
    `• 📬 <b>30d Reach:</b> <code>${data.reachable30d}/${approvedCount}</code> (${reachablePct30}%)\n` +
    `• 💬 <b>30d Engaged:</b> <code>${data.engaged30d}/${approvedCount}</code> (${engagedPct30}%)\n` +
    `• ⚡ <b>7d Engaged:</b> <code>${data.engaged7d}</code> users\n` +
    `• ❤️ <b>Reactions (7d / 30d):</b> <code>${data.reactions7d} / ${data.reactions30d}</code>\n` +
    `• 🔄 <b>7d Churn / Rejoin:</b> <code>${data.churns7d}</code> blocked · <code>${data.rejoins7d}</code> rejoined\n` +
    `• 📦 <b>Lifetime Sent:</b> <code>${data.totalDeliveries.toLocaleString()}</code> (${data.totalInteractions.toLocaleString()} interactions)\n` +
    `• ⭐️ <b>Telegram Premium:</b> <code>${data.premiumCount}</code> (${premiumPct}%)\n\n` +
    `<b>Latest Broadcast</b>\n` +
    lastBroadcastText
  );
}

export function buildUserListText(dir: UserDirectorySummary): string {
  let text =
    `👥 <b>Subscriber Directory</b>\n\n` +
    `• <b>Total Registered:</b> <code>${dir.total}</code>\n` +
    `• ✅ <b>Active:</b> <code>${dir.approved}</code>\n` +
    `• ⏳ <b>Pending:</b> <code>${dir.pending}</code>\n` +
    `• ❌ <b>Rejected:</b> <code>${dir.rejected}</code>\n` +
    `• 🚫 <b>Blocked:</b> <code>${dir.blocked}</code>`;

  if (dir.pendingPreview.length > 0) {
    text +=
      `\n\n⏳ <b>Pending Requests</b>\n` +
      dir.pendingPreview
        .map((u) => {
          const fullName = formatDisplayName(u.firstName, u.lastName);
          return `• <code>${u.id}</code> — ${escapeHtml(fullName)} (${escapeHtml(u.username || 'N/A')})`;
        })
        .join('\n');

    if (dir.pending > dir.pendingPreview.length) {
      text += `\n<i>…and ${dir.pending - dir.pendingPreview.length} more pending</i>`;
    }
  }

  return text;
}

// ----------------------------------------------------------------------------
// Queue Control Panel & Live Job Progress Cards
// ----------------------------------------------------------------------------

export function getQueueControlKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: '🚀 Dispatch Now', callback_data: 'queue_dispatch_now' }],
      [
        { text: '🔄 Refresh', callback_data: 'queue_refresh' },
        { text: '⏱ Extend +5m', callback_data: 'queue_extend' },
      ],
      [{ text: '🛑 Cancel Queue', callback_data: 'queue_cancel' }],
    ],
  };
}

export function getLiveJobControlKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: '🔄 Refresh Progress', callback_data: 'job_refresh' },
        { text: '🛑 Abort Job', callback_data: 'job_abort' },
      ],
    ],
  };
}

export function buildQueuePanelText(snapshot: QueueStatusSnapshot): string {
  const timeRem = formatRemainingTime(snapshot.expiresAt);
  const totalWindowMins = 5 + snapshot.driftCount * 5;
  const isDirectForward = snapshot.sourceTitle.startsWith('Direct Forward');
  const sourceBadge = isDirectForward ? '📤' : '📡';
  const footerNote = isDirectForward
    ? 'Forward or send more files here to add to this batch, or tap <b>Dispatch Now</b>.'
    : 'Additional posts and albums in the source channel will batch into this window automatically.';

  return (
    `⏳ <b>Broadcast Queue Active</b>\n\n` +
    `• ${sourceBadge} <b>Origin:</b> <code>${escapeHtml(snapshot.sourceTitle)}</code>\n` +
    `• 📦 <b>Queued Items:</b> <code>${snapshot.itemCount}</code>\n` +
    `• 🕒 <b>Dispatch In:</b> <code>${timeRem}</code> (${totalWindowMins}m / 20m max)\n` +
    `• ➕ <b>Extensions:</b> <code>${snapshot.driftCount} / ${snapshot.maxDrifts}</code>\n\n` +
    footerNote
  );
}

export function buildActiveJobText(job: ActiveJobSnapshot): string {
  const elapsedSec = job.startedAt > 0 ? ((Date.now() - job.startedAt) / 1000).toFixed(0) : '0';
  const expectedDeliveries = job.totalItems * job.totalSubscribers;
  const processedDeliveries = job.sentCount + job.failedCount;
  const bar = buildProgressBar(processedDeliveries, expectedDeliveries);
  const statusBadge = job.status === 'QUEUED' ? '🕒 Queued' : '🚀 Dispatching';

  return (
    `${statusBadge} <b>Broadcast</b>\n\n` +
    `<code>[${bar}]</code>\n\n` +
    `• 📡 <b>Origin:</b> <code>${escapeHtml(job.sourceTitle)}</code>\n` +
    `• 📦 <b>Batch Size:</b> <code>${job.totalItems}</code> item(s)\n` +
    `• 👥 <b>Subscribers:</b> <code>${job.totalSubscribers}</code>\n` +
    `• ✅ <b>Sent:</b> <code>${job.sentCount}</code> · ⚠️ <b>Failed:</b> <code>${job.failedCount}</code> · 🚫 <b>Blocked:</b> <code>${job.blockedCount}</code>\n` +
    `• 🔁 <b>Retries:</b> <code>${job.retryPending}</code> · 🗂 <b>Queued Behind:</b> <code>${job.queuedJobsCount}</code>\n` +
    `• ⏱ <b>Elapsed:</b> <code>${elapsedSec}s</code>`
  );
}

export function sendInitialQueuePanels(
  env: Env,
  snapshot: QueueStatusSnapshot
): Promise<PanelMessageRef[]> {
  return broadcastToAdmins(env, buildQueuePanelText(snapshot), getQueueControlKeyboard());
}

export async function syncQueuePanelsAcrossAdmins(
  env: Env,
  panelMessages: PanelMessageRef[],
  text: string,
  replyMarkup: InlineKeyboardMarkup | null = null
): Promise<void> {
  if (!panelMessages || panelMessages.length === 0) return;
  for (let i = 0; i < panelMessages.length; i += CONFIG.USER_CONCURRENCY) {
    const batch = panelMessages.slice(i, i + CONFIG.USER_CONCURRENCY);
    await Promise.all(
      batch.map((panel) =>
        TelegramAPI.editMessageText(env, panel.adminId, panel.messageId, text, replyMarkup)
      )
    );
  }
}

// ----------------------------------------------------------------------------
// Subscriber Moderation & /remove Cards
// ----------------------------------------------------------------------------

export function buildProcessedSubscriberCardText(user: SubscriberRecord): string {
  const fullName = formatDisplayName(user.firstName, user.lastName);
  const requestedDisplay = user.requestedAt ? getFormattedIST(new Date(user.requestedAt)) : '—';
  const title = user.status === 'APPROVED' ? '✅ Subscriber Approved' : '❌ Subscriber Declined';
  return (
    `<b>${title}</b>\n\n` +
    `• 🆔 <b>Telegram ID:</b> <code>${user.id}</code>\n` +
    `• 👤 <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
    `• 🔖 <b>Username:</b> <code>${escapeHtml(user.username || 'N/A')}</code>\n` +
    `• 📅 <b>Date:</b> <code>${requestedDisplay}</code>`
  );
}

export function buildProcessedSubscriberCardKeyboard(user: SubscriberRecord): InlineKeyboardMarkup {
  const statusIcon = user.status === 'APPROVED' ? '✅' : '❌';
  const statusLabel = user.status === 'APPROVED' ? 'Approved' : 'Rejected';
  return {
    inline_keyboard: [[{ text: `${statusIcon} ${statusLabel}`, callback_data: `adm_info_${user.id}` }]],
  };
}

export function buildRemoveConfirmText(user: SubscriberRecord): string {
  const fullName = formatDisplayName(user.firstName, user.lastName);
  const joinedTs = user.approvedAt || user.requestedAt;
  const joinedDisplay = joinedTs ? getFormattedIST(new Date(joinedTs)) : '—';
  return (
    `⚠️ <b>Confirm Subscriber Removal</b>\n\n` +
    `• 👤 <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
    `• 🆔 <b>Telegram ID:</b> <code>${user.id}</code>\n` +
    `• 🔖 <b>Username:</b> <code>${escapeHtml(user.username || 'N/A')}</code>\n` +
    `• 📌 <b>Status:</b> <code>${user.status}</code>\n` +
    `• 📦 <b>Deliveries:</b> <code>${user.totalDeliveries}</code>\n` +
    `• 📅 <b>Joined:</b> <code>${joinedDisplay}</code>\n\n` +
    `This permanently deletes the subscriber record from the database.`
  );
}

export function buildRemoveConfirmKeyboard(userId: number): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: '🗑 Confirm Removal', callback_data: `rm_cfm_${userId}` }],
      [{ text: '✖️ Cancel', callback_data: `rm_can_${userId}` }],
    ],
  };
}

export function buildRemoveReceiptText(
  user: SubscriberRecord,
  removedByDisplay: string,
  removedAtMs: number
): string {
  const fullName = formatDisplayName(user.firstName, user.lastName);
  return (
    `🗑 <b>Subscriber Removed</b>\n\n` +
    `• 👤 <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
    `• 🆔 <b>Telegram ID:</b> <code>${user.id}</code>\n` +
    `• 🔖 <b>Username:</b> <code>${escapeHtml(user.username || 'N/A')}</code>\n` +
    `• 📌 <b>Previous Status:</b> <code>${user.status}</code>\n` +
    `• 🛡 <b>Removed By:</b> <code>${escapeHtml(removedByDisplay)}</code>\n` +
    `• 🕒 <b>Time:</b> <code>${getFormattedIST(new Date(removedAtMs))}</code>`
  );
}

export function buildRemoveMultiMatchText(
  displayHandle: string,
  matches: SubscriberRecord[]
): string {
  const lines = matches.map((u) => {
    const fullName = formatDisplayName(u.firstName, u.lastName);
    return `• <code>${u.id}</code> — ${escapeHtml(fullName)} (<code>${u.status}</code> · ${u.totalDeliveries} 📦)`;
  });
  return (
    `⚠️ <b>Multiple Matches Found for</b> <code>${escapeHtml(displayHandle)}</code>\n\n` +
    `Select the subscriber to review before removal:\n` +
    lines.join('\n')
  );
}

export function buildRemoveMultiMatchKeyboard(
  matches: SubscriberRecord[]
): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      ...matches.map((u) => [{ text: String(u.id), callback_data: `rm_pick_${u.id}` }]),
      [{ text: '✖️ Cancel', callback_data: 'rm_can_0' }],
    ],
  };
}
