// ============================================================================
// LUMIERE BOT — UI & PANEL RENDERING
// ============================================================================

import { formatRemainingTime, escapeHtml, getFormattedIST, getCreds } from './config.js';
import { TelegramAPI } from './telegram.js';
import { BroadcastQueue } from './database.js';

export function getQueueControlKeyboard() {
  return {
    inline_keyboard: [
      [{ text: 'Dispatch Now', callback_data: 'queue_dispatch_now' }],
      [{ text: 'Refresh', callback_data: 'queue_refresh' }],
      [{ text: 'Extend', callback_data: 'queue_extend' }],
      [{ text: 'Cancel Queue', callback_data: 'queue_cancel' }]
    ]
  };
}

export function buildQueuePanelText(meta, itemCount) {
  const timeRem = formatRemainingTime(meta.expiresAt);
  const totalWindowMins = 5 + (meta.driftCount * 5);
  return (
    `<b>Broadcast Queue Active</b>\n\n` +
    `• <b>Source:</b> ${escapeHtml(meta.sourceTitle)}\n` +
    `• <b>Queued Items:</b> ${itemCount}\n` +
    `• <b>Time Remaining:</b> ${timeRem} (Window ${totalWindowMins}m / 20m Max)\n` +
    `• <b>Extensions Used:</b> ${meta.driftCount} / ${meta.maxDrifts}\n\n` +
    `Additional posters and files posted in the source channel will be grouped into this batch automatically.`
  );
}

export async function sendInitialQueuePanels(env, meta, itemCount) {
  const { ADMIN_IDS } = getCreds(env);
  const text = buildQueuePanelText(meta, itemCount);
  const keyboard = getQueueControlKeyboard();
  const panelMessages = [];
  for (const adminId of ADMIN_IDS) {
    const res = await TelegramAPI.sendMessage(env, adminId, text, keyboard);
    if (res?.message_id) panelMessages.push({ adminId, messageId: res.message_id });
  }
  meta.panelMessages = panelMessages;
  await BroadcastQueue.setMeta(env, meta);
}

export async function syncQueuePanelsAcrossAdmins(env, text, replyMarkup = null, providedMeta = null) {
  const meta = providedMeta || await BroadcastQueue.getMeta(env);
  if (!meta.panelMessages || meta.panelMessages.length === 0) return;
  await Promise.all(
    meta.panelMessages.map(panel =>
      TelegramAPI.editMessageText(env, panel.adminId, panel.messageId, text, replyMarkup)
    )
  );
}

export function buildProcessedSubscriberCardText(user) {
  const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'User';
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

export function buildProcessedSubscriberCardKeyboard(user) {
  const statusIcon = user.status === 'APPROVED' ? '✅' : '❌';
  const statusLabel = user.status === 'APPROVED' ? 'Approved' : 'Rejected';
  return {
    inline_keyboard: [[
      { text: `${statusIcon} ${statusLabel}`, callback_data: `adm_info_${user.id}` }
    ]]
  };
}
