// ============================================================================
// LUMIERE V12.1 — UI BUILDERS & ADMIN PANEL SYNC
// ============================================================================

import {
  CONFIG,
  escapeHtml,
  formatDisplayName,
  formatRemainingTime,
  getFormattedIST,
} from '../config';
import { getCreds, type Env } from '../env';
import type { InlineKeyboardMarkup } from '../types/telegram';
import type { SubscriberRecord } from '../db/repository';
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

export function buildQueuePanelText(snapshot: QueueStatusSnapshot): string {
  const timeRem = formatRemainingTime(snapshot.expiresAt);
  const totalWindowMins = 5 + snapshot.driftCount * 5;
  return (
    `<b>Broadcast Queue Active</b>\n\n` +
    `• <b>Source:</b> ${escapeHtml(snapshot.sourceTitle)}\n` +
    `• <b>Queued Items:</b> ${snapshot.itemCount}\n` +
    `• <b>Time Remaining:</b> ${timeRem} (Window ${totalWindowMins}m / 20m Max)\n` +
    `• <b>Extensions Used:</b> ${snapshot.driftCount} / ${snapshot.maxDrifts}\n\n` +
    `Additional posts and albums sent in the source channel will batch into this window automatically.`
  );
}

export function buildActiveJobText(job: ActiveJobSnapshot): string {
  const elapsedSec = job.startedAt > 0 ? ((Date.now() - job.startedAt) / 1000).toFixed(0) : '0';
  return (
    `<b>Live Broadcast In Progress</b> (Job #${job.id})\n\n` +
    `• <b>Source:</b> ${escapeHtml(job.sourceTitle)}\n` +
    `• <b>Batch Size:</b> ${job.totalItems} item(s)\n` +
    `• <b>Target Subscribers:</b> ${job.totalSubscribers}\n` +
    `• <b>Delivered:</b> ${job.sentCount} | <b>Failed:</b> ${job.failedCount} | <b>Blocked:</b> ${job.blockedCount}\n` +
    `• <b>Retry Queue:</b> ${job.retryPending} user(s)\n` +
    `• <b>Queued Behind:</b> ${job.queuedJobsCount} job(s)\n` +
    `• <b>Elapsed:</b> ${elapsedSec}s\n\n` +
    `Send <code>/abort</code> to halt the active broadcast job.`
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

export function buildProcessedSubscriberCardText(user: SubscriberRecord): string {
  const fullName = formatDisplayName(user.firstName, user.lastName);
  const requestedDisplay = user.requestedAt ? getFormattedIST(new Date(user.requestedAt)) : '—';
  const title = user.status === 'APPROVED' ? '✅ Subscriber Approved' : '❌ Subscriber Declined';
  return (
    `<b>${title}</b>\n\n` +
    `• <b>Telegram ID:</b> <code>${user.id}</code>\n` +
    `• <b>Name:</b> <code>${escapeHtml(fullName)}</code>\n` +
    `• <b>Username:</b> <code>${escapeHtml(user.username || 'N/A')}</code>\n` +
    `• <b>Date:</b> <code>${requestedDisplay}</code>`
  );
}

export function buildProcessedSubscriberCardKeyboard(user: SubscriberRecord): InlineKeyboardMarkup {
  const statusIcon = user.status === 'APPROVED' ? '✅' : '❌';
  const statusLabel = user.status === 'APPROVED' ? 'Approved' : 'Rejected';
  return {
    inline_keyboard: [[{ text: `${statusIcon} ${statusLabel}`, callback_data: `adm_info_${user.id}` }]],
  };
}

// ----------------------------------------------------------------------------
// /remove Confirmation, Receipt & Multi-Match Picker UI
// ----------------------------------------------------------------------------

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

/**
 * Vertical Confirm / Cancel keyboard for /remove confirmation card.
 */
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

/**
 * Clean vertical Telegram ID picker buttons + Cancel button.
 */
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
