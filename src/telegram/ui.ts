// ============================================================================
// LUMIERE V12.2 — UI BUILDERS, CAPACITY BARS & MIRROR SETTINGS PANELS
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
import type { InlineKeyboardButton, InlineKeyboardMarkup } from '../types/telegram';
import type {
  InsightsData,
  KnownChatRecord,
  MirrorBroadcastOutcome,
  MirrorDeliveryStatus,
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
  reachedSubscribers: number;
  sentCount: number;
  failedCount: number;
  blockedCount: number;
  retryPending: number;
  status: string;
  startedAt: number;
  queuedJobsCount: number;
  mirrorChatTitle?: string;
  mirrorStatus?: MirrorDeliveryStatus | 'PENDING';
  mirrorSentCount?: number;
}

export interface BroadcastCompletionSummaryInput {
  totalItems: number;
  totalSubscribers: number;
  reachedSubscribers: number;
  sentCount: number;
  failedCount: number;
  blockedCount: number;
  elapsedMs: number;
  mirror?: MirrorBroadcastOutcome | null;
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

/**
 * Renders the 1,000-member hard capacity progress bar with clear status cues.
 */
export function buildCapacityProgressLine(
  approvedCount: number,
  maxCapacity: number = CONFIG.MAX_APPROVED_SUBSCRIBERS
): string {
  const safeApproved = Math.max(0, approvedCount);
  const remaining = Math.max(0, maxCapacity - safeApproved);
  const bar = buildProgressBar(safeApproved, maxCapacity);
  const statusTag =
    safeApproved >= maxCapacity
      ? ' · 🔴 <b>FULL</b>'
      : safeApproved >= Math.floor(maxCapacity * CONFIG.CAPACITY_WARN_RATIO)
        ? ` · ⚠️ ${remaining} left`
        : ` · ${remaining.toLocaleString()} open`;

  return `<code>[${bar}]</code> <code>${safeApproved.toLocaleString()} / ${maxCapacity.toLocaleString()}</code>${statusTag}`;
}

export function formatMirrorHealthLabel(dest: SharingDestinationRecord): string {
  if (!dest.isEnabled) return 'Paused';
  if (dest.lastDeliveryStatus === 'DELIVERED') return 'Healthy';
  if (dest.lastDeliveryStatus === 'PARTIAL') return 'Degraded (Partial)';
  if (dest.lastDeliveryStatus === 'FAILED') return 'Unreachable / Failed';
  if (dest.lastDeliveryStatus === 'PAUSED') return 'Ready (Previously Paused)';
  return 'Ready (No drops yet)';
}

export function formatMirrorStatusBadge(status: MirrorDeliveryStatus | 'PENDING' | undefined): string {
  switch (status) {
    case 'DELIVERED':
      return '✅ Delivered';
    case 'PARTIAL':
      return '⚠️ Partial';
    case 'FAILED':
      return '❌ Failed';
    case 'PAUSED':
      return '⏸ Skipped (Paused)';
    case 'PENDING':
      return '🚀 Delivering';
    default:
      return '—';
  }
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
    `<b>Vault, Mirror &amp; Analytics</b>\n` +
    `• <code>/userbase</code> — Member capacity &amp; pending queue\n` +
    `• <code>/insights</code> — Reach, mirror health &amp; reactions\n` +
    `• <code>/mirror</code> — Mirror Settings &amp; delivery details (alias <code>/config</code>)\n` +
    `• <code>/remove &lt;id | @user&gt;</code> — 2-step subscriber removal\n` +
    `• <code>/reload</code> — Sync source info &amp; moderators\n\n` +
    `💡 <i>Tip: Forward or upload media directly to this chat to start a broadcast queue anytime.</i>\n\n` +
    `<b>Source:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
    `<b>Source ID:</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
  );
}

export function getAdminControlPanelKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: 'Status', callback_data: 'panel_status' },
        { text: 'Insights', callback_data: 'panel_insights' },
      ],
      [
        { text: 'Userbase', callback_data: 'panel_users' },
        { text: 'Mirror Settings', callback_data: 'panel_config' },
      ],
      [{ text: 'Reload', callback_data: 'panel_reload' }],
    ],
  };
}

export const MIRROR_SELECTOR_PAGE_SIZE = 8;

export function formatDestinationType(chatType: string | null | undefined): string {
  const t = String(chatType || '').toLowerCase();
  if (t === 'channel') return 'Channel';
  if (t === 'group' || t === 'supergroup') return 'Group';
  return 'Unknown';
}

export function buildMirrorSettingsText(dest: SharingDestinationRecord | null): string {
  if (!dest) {
    return (
      `<b>Mirror Settings</b>\n\n` +
      `Mirror every broadcast automatically to <b>one</b> optional group or channel alongside your approved subscribers.\n\n` +
      `• <b>Mirror Destination:</b> <i>None configured</i>\n` +
      `• <b>Mirror State:</b> <code>Inactive</code>\n` +
      `• <b>Supported Targets:</b> <i>Group or Channel</i>\n\n` +
      `<i>Tap <b>Select Destination</b> below or send <code>/mirror &lt;chat_id&gt;</code> (alias <code>/config &lt;chat_id&gt;</code>).</i>`
    );
  }

  const stateLabel = dest.isEnabled ? 'Active' : 'Paused';
  const healthLabel = formatMirrorHealthLabel(dest);

  let lastDeliveryLine = '<i>No mirrored broadcasts yet</i>';
  if (dest.lastDeliveryAt > 0 && dest.lastDeliveryStatus) {
    const when = getFormattedIST(new Date(dest.lastDeliveryAt));
    if (dest.lastDeliveryStatus === 'PAUSED') {
      lastDeliveryLine = `Paused (Skipped · ${when})`;
    } else {
      const counts = `${dest.lastDeliveryItems}/${dest.lastDeliveryExpected} items`;
      lastDeliveryLine = `${formatMirrorStatusBadge(dest.lastDeliveryStatus)} · <code>${counts}</code> (${when})`;
    }
  }

  const errorBlock = dest.lastError
    ? `\n• <b>Last Error:</b> <code>${escapeHtml(dest.lastError.slice(0, 180))}</code>`
    : '';

  return (
    `<b>Mirror Settings</b>\n\n` +
    `Broadcasts mirror automatically to this destination alongside your approved subscribers.\n\n` +
    `<b>Destination</b>\n` +
    `• <b>Name:</b> <code>${escapeHtml(dest.chatTitle)}</code>\n` +
    `• <b>Type:</b> <code>${formatDestinationType(dest.chatType)}</code>\n` +
    `• <b>Chat ID:</b> <code>${escapeHtml(dest.chatId)}</code>\n` +
    (dest.chatUsername ? `• <b>Username:</b> <code>${escapeHtml(dest.chatUsername)}</code>\n` : '') +
    `• <b>Mirror State:</b> <code>${stateLabel}</code>\n` +
    `• <b>Health:</b> <code>${healthLabel}</code>\n\n` +
    `<b>Mirror Delivery Details</b>\n` +
    `• <b>Last Delivery:</b> ${lastDeliveryLine}\n` +
    `• <b>Lifetime Mirrored:</b> <code>${dest.totalBroadcasts}</code> drops · <code>${dest.totalItemsDelivered.toLocaleString()}</code> items\n` +
    `• <b>Failed / Partial Drops:</b> <code>${dest.totalFailures}</code>` +
    errorBlock +
    `\n• <b>Updated:</b> <code>${getFormattedIST(new Date(dest.updatedAt))}</code>\n\n` +
    `<i>Commands: <code>/mirror &lt;chat_id&gt;</code> · <code>/mirror pause</code> · <code>/mirror resume</code> · <code>/mirror clear</code> (alias <code>/config</code>)</i>`
  );
}

export const buildConfigPanelText = buildMirrorSettingsText;

export function getMirrorSettingsInlineKeyboard(
  destOrHasDest: SharingDestinationRecord | boolean | null
): InlineKeyboardMarkup {
  if (!destOrHasDest) {
    return {
      inline_keyboard: [[{ text: 'Select Destination', callback_data: 'cfg_select' }]],
    };
  }

  const isEnabled = typeof destOrHasDest === 'boolean' ? true : destOrHasDest.isEnabled;
  const toggleText = isEnabled ? 'Pause Mirror' : 'Resume Mirror';

  return {
    inline_keyboard: [
      [{ text: toggleText, callback_data: 'cfg_toggle' }],
      [
        { text: 'Change Destination', callback_data: 'cfg_select' },
        { text: 'Remove Mirror', callback_data: 'cfg_clear' },
      ],
    ],
  };
}

export const getConfigInlineKeyboard = getMirrorSettingsInlineKeyboard;

function truncateLabel(text: string, maxLen = 30): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

export function buildMirrorSelectorText(
  chats: KnownChatRecord[],
  activeDest: SharingDestinationRecord | null,
  page = 0
): string {
  const totalPages = Math.max(1, Math.ceil(chats.length / MIRROR_SELECTOR_PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);

  const activeLine = activeDest
    ? `• <b>Active Mirror:</b> <code>${escapeHtml(activeDest.chatTitle)}</code> (<code>${escapeHtml(activeDest.chatId)}</code>)`
    : `• <b>Active Mirror:</b> <i>None configured</i>`;

  const pageLine =
    totalPages > 1 ? `\n• <b>Page:</b> <code>${safePage + 1} / ${totalPages}</code>` : '';

  if (chats.length === 0) {
    return (
      `<b>Select Mirror Destination</b>\n\n` +
      `No groups or channels are tracked yet. Add the bot to a group or channel using the buttons below (it will auto-link as your Mirror Destination), or link an existing chat by forwarding a channel post or sending <code>/mirror &lt;chat_id&gt;</code>.\n\n` +
      `• <b>Tracked Chats:</b> <code>0</code>\n` +
      activeLine
    );
  }

  return (
    `<b>Select Mirror Destination</b>\n\n` +
    `Choose a group or channel below, add the bot to a new chat to auto-link it, or link a pre-existing channel by forwarding a post.\n\n` +
    `• <b>Tracked Chats:</b> <code>${chats.length}</code>\n` +
    activeLine +
    pageLine
  );
}

export function buildMirrorSelectorKeyboard(
  chats: KnownChatRecord[],
  activeChatId: string | null,
  botUsername: string,
  page = 0
): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  const totalPages = Math.max(1, Math.ceil(chats.length / MIRROR_SELECTOR_PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const start = safePage * MIRROR_SELECTOR_PAGE_SIZE;
  const pageChats = chats.slice(start, start + MIRROR_SELECTOR_PAGE_SIZE);

  for (const chat of pageChats) {
    const typeLabel = formatDestinationType(chat.chatType);
    const isCurrent = Boolean(activeChatId && chat.chatId === activeChatId);
    const title = truncateLabel(chat.chatTitle || chat.chatId, isCurrent ? 24 : 30);
    const label = isCurrent ? `${typeLabel} · ${title} (Active)` : `${typeLabel} · ${title}`;
    rows.push([{ text: label, callback_data: `cfg_pick_${chat.chatId}` }]);
  }

  if (totalPages > 1) {
    const navRow: InlineKeyboardButton[] = [];
    if (safePage > 0) {
      navRow.push({ text: 'Previous', callback_data: `cfg_sel_p_${safePage - 1}` });
    }
    if (safePage < totalPages - 1) {
      navRow.push({ text: 'Next', callback_data: `cfg_sel_p_${safePage + 1}` });
    }
    if (navRow.length > 0) rows.push(navRow);
  }

  const cleanBot = botUsername.trim().replace(/^@+/, '');
  if (cleanBot) {
    rows.push([
      {
        text: 'Add to Group',
        url: `https://t.me/${cleanBot}?startgroup=mirror`,
      },
      {
        text: 'Add to Channel',
        url: `https://t.me/${cleanBot}?startchannel=mirror&admin=post_messages`,
      },
    ]);
  }

  rows.push([
    { text: 'Forward Channel Post', callback_data: 'cfg_fwd' },
    { text: 'Refresh', callback_data: safePage > 0 ? `cfg_sel_p_${safePage}` : 'cfg_select' },
  ]);

  rows.push([{ text: 'Back', callback_data: 'cfg_back' }]);

  return { inline_keyboard: rows };
}

export function buildForwardCapturePromptText(): string {
  return (
    `<b>Link via Forwarded Post</b>\n\n` +
    `Forward any post from your target channel or group into this chat now (expires in <b>3 minutes</b>).\n\n` +
    `• Ensure the bot is already a member of that chat (or admin with post permission for channels).\n` +
    `• Messages forwarded during this mode will <b>not</b> be queued as broadcasts.\n\n` +
    `<i>Alternatively, send <code>/mirror &lt;chat_id&gt;</code> directly.</i>`
  );
}

export function getForwardCaptureKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[{ text: 'Cancel', callback_data: 'cfg_fwd_cancel' }]],
  };
}

export function buildAutoLinkedMirrorText(dest: {
  chatTitle: string;
  chatType: string;
  chatId: string;
  chatUsername?: string;
}): string {
  return (
    `<b>Mirror Destination Auto-Linked</b>\n\n` +
    `The bot was added to a new ${formatDestinationType(dest.chatType).toLowerCase()} and automatically set it as the active Mirror Destination.\n\n` +
    `• <b>Name:</b> <code>${escapeHtml(dest.chatTitle)}</code>\n` +
    `• <b>Type:</b> <code>${formatDestinationType(dest.chatType)}</code>\n` +
    `• <b>Chat ID:</b> <code>${escapeHtml(dest.chatId)}</code>\n` +
    (dest.chatUsername ? `• <b>Username:</b> <code>${escapeHtml(dest.chatUsername)}</code>\n` : '') +
    `• <b>Mirror State:</b> <code>Active</code>\n\n` +
    `<i>Open Mirror Settings below to switch, pause, or remove this destination anytime.</i>`
  );
}

export function getMirrorAutoLinkedKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[{ text: 'Mirror Settings', callback_data: 'panel_config' }]],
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
      `• <b>Subscribers:</b> <code>${data.lastBroadcast.deliveredCount}</code> delivered · <code>${data.lastBroadcast.failedCount}</code> failed` +
      (data.lastBroadcast.reachedSubscribers > 0
        ? ` (<code>${data.lastBroadcast.reachedSubscribers}</code> reached)`
        : '') +
      (data.lastBroadcast.mirrorStatus && data.lastBroadcast.mirrorStatus !== 'NONE'
        ? `\n• <b>Last Mirror:</b> ${formatMirrorStatusBadge(data.lastBroadcast.mirrorStatus)}` +
          (data.lastBroadcast.mirrorStatus !== 'PAUSED'
            ? ` (<code>${data.lastBroadcast.mirrorDeliveredCount}</code> sent` +
              (data.lastBroadcast.mirrorFailedCount > 0
                ? ` · <code>${data.lastBroadcast.mirrorFailedCount}</code> failed`
                : '') +
              `)`
            : '')
        : '')
    : `• <b>Last Drop:</b> <i>None yet</i>`;

  const mirrorSection = data.mirror
    ? `\n\n<b>Mirror Destination</b>\n` +
      `• <b>Target:</b> <code>${escapeHtml(data.mirror.chatTitle)}</code> (${formatDestinationType(data.mirror.chatType)})\n` +
      `• <b>State &amp; Health:</b> <code>${data.mirror.isEnabled ? 'Active' : 'Paused'}</code> · <code>${formatMirrorHealthLabel(data.mirror)}</code>\n` +
      `• <b>Lifetime Mirrored:</b> <code>${data.mirror.totalBroadcasts}</code> drops · <code>${data.mirror.totalItemsDelivered.toLocaleString()}</code> items` +
      (data.mirror.totalFailures > 0 ? ` · <code>${data.mirror.totalFailures}</code> failed` : '') +
      (data.mirror.lastDeliveryAt > 0
        ? `\n• <b>Last Mirror Drop:</b> ${formatTimeAgo(data.mirror.lastDeliveryAt)} (${formatMirrorStatusBadge(data.mirror.lastDeliveryStatus)})`
        : '')
    : `\n\n<b>Mirror Destination</b>\n• <i>Not configured (use <code>/mirror</code> to link one)</i>`;

  return (
    `📊 <b>Lumiere Insights</b>\n\n` +
    `<b>Network Capacity</b>\n` +
    `${buildCapacityProgressLine(approvedCount)}\n\n` +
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
    lastBroadcastText +
    mirrorSection
  );
}

export function buildUserbaseText(dir: UserDirectorySummary): string {
  let text =
    `👥 <b>Userbase</b>\n\n` +
    `<b>Network Capacity</b>\n` +
    `${buildCapacityProgressLine(dir.approved)}\n\n` +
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
// Queue Control Panel, Live Job Progress & Broadcast Completion Cards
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

  const mirrorLine =
    job.mirrorStatus && job.mirrorStatus !== 'NONE' && job.mirrorChatTitle
      ? `\n• 🪞 <b>Mirror:</b> <code>${escapeHtml(job.mirrorChatTitle)}</code> — ${formatMirrorStatusBadge(job.mirrorStatus)}` +
        (job.mirrorSentCount !== undefined && job.mirrorStatus !== 'PAUSED'
          ? ` (<code>${job.mirrorSentCount}/${job.totalItems}</code>)`
          : '')
      : '';

  return (
    `${statusBadge} <b>Broadcast</b>\n\n` +
    `<code>[${bar}]</code>\n\n` +
    `• 📡 <b>Origin:</b> <code>${escapeHtml(job.sourceTitle)}</code>\n` +
    `• 📦 <b>Batch Size:</b> <code>${job.totalItems}</code> item(s)\n` +
    `• 👥 <b>Subscribers Reached:</b> <code>${job.reachedSubscribers} / ${job.totalSubscribers}</code>\n` +
    `• ✅ <b>Sent:</b> <code>${job.sentCount}</code> · ⚠️ <b>Failed:</b> <code>${job.failedCount}</code> · 🚫 <b>Blocked:</b> <code>${job.blockedCount}</code>\n` +
    `• 🔁 <b>Retries:</b> <code>${job.retryPending}</code> · 🗂 <b>Queued Behind:</b> <code>${job.queuedJobsCount}</code>` +
    mirrorLine +
    `\n• ⏱ <b>Elapsed:</b> <code>${elapsedSec}s</code>`
  );
}

export function buildBroadcastCompletionText(input: BroadcastCompletionSummaryInput): string {
  const elapsedDisplay = (Math.max(0, input.elapsedMs) / 1000).toFixed(1);
  let mirrorBlock = '';

  if (input.mirror && input.mirror.status !== 'NONE' && input.mirror.chatTitle) {
    const m = input.mirror;
    let detailLine = '';
    if (m.status === 'DELIVERED') {
      detailLine = `• <b>Status:</b> ✅ Delivered (<code>${m.deliveredCount} / ${input.totalItems}</code> items)`;
    } else if (m.status === 'PARTIAL') {
      detailLine =
        `• <b>Status:</b> ⚠️ Partial (<code>${m.deliveredCount} / ${input.totalItems}</code> items · <code>${m.failedCount}</code> failed)` +
        (m.error ? `\n• <b>Reason:</b> <code>${escapeHtml(m.error.slice(0, 180))}</code>` : '');
    } else if (m.status === 'FAILED') {
      detailLine =
        `• <b>Status:</b> ❌ Failed (<code>0 / ${input.totalItems}</code> items)` +
        (m.error ? `\n• <b>Reason:</b> <code>${escapeHtml(m.error.slice(0, 180))}</code>` : '');
    } else if (m.status === 'PAUSED') {
      detailLine = `• <b>Status:</b> ⏸ Skipped (Mirror Paused)`;
    }

    mirrorBlock =
      `\n\n<b>Mirror Delivery</b>\n` +
      `• <b>Destination:</b> <code>${escapeHtml(m.chatTitle)}</code>\n` +
      detailLine;
  }

  return (
    `✅ <b>Broadcast Complete</b>\n\n` +
    `• 📦 <b>Items Processed:</b> <code>${input.totalItems} / ${input.totalItems}</code>\n` +
    `• 👥 <b>Subscribers Reached:</b> <code>${input.reachedSubscribers} / ${input.totalSubscribers}</code>\n` +
    `• 📬 <b>Subscriber Deliveries:</b> <code>${input.sentCount}</code>\n` +
    `• ⚠️ <b>Failed / Blocked:</b> <code>${input.failedCount}</code> (${input.blockedCount} blocked)\n` +
    `• ⏱ <b>Elapsed Time:</b> <code>${elapsedDisplay}s</code>` +
    mirrorBlock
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

export function buildSubscriberRequestCardText(
  chatId: number,
  fullName: string,
  username: string,
  requestedAtMs: number,
  approvedCount: number
): string {
  return (
    `<b>New Subscriber Request</b>\n\n` +
    `• 🆔 <b>Telegram ID:</b> <code>${chatId}</code>\n` +
    `• 👤 <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
    `• 🔖 <b>Username:</b> <code>${escapeHtml(username || 'N/A')}</code>\n` +
    `• 📅 <b>Date:</b> <code>${getFormattedIST(new Date(requestedAtMs))}</code>\n` +
    `• 📈 <b>Capacity:</b> ${buildCapacityProgressLine(approvedCount)}`
  );
}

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
