// ============================================================================
// LUMIERE V12.1 — ADMIN COMMAND HANDLERS
// ============================================================================

import { CONFIG, escapeHtml, formatDisplayName, formatTelegramHandle, formatTimeAgo } from '../config';
import { getCreds, type Env } from '../env';
import { Repository, type SubscriberRecord } from '../db/repository';
import { TelegramAPI } from '../telegram/client';
import {
  buildActiveJobText,
  buildQueuePanelText,
  buildRemoveConfirmKeyboard,
  buildRemoveConfirmText,
  buildRemoveMultiMatchKeyboard,
  buildRemoveMultiMatchText,
  getQueueControlKeyboard,
  syncQueuePanelsAcrossAdmins,
} from '../telegram/ui';

export function getBroadcasterStub(env: Env) {
  const id = env.BROADCASTER.idFromName('global');
  return env.BROADCASTER.get(id);
}

export async function handleAdminMessage(
  env: Env,
  chatId: number,
  text: string
): Promise<void> {
  const { ADMIN_IDS } = getCreds(env);
  const parts = text.trim().split(/\s+/);
  const rawCmd = parts[0] || '';
  const cmd = rawCmd.startsWith('/') ? rawCmd.split('@')[0]!.toLowerCase() : '';

  if (cmd === '/start' || cmd === '/help') {
    const sourceInfo = await Repository.ensureSourceSynced(env, null, false);
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Lumiere Moderator Control Panel</b>\n\n` +
        `<b>Queue Commands</b>\n` +
        `• <code>/status</code> — Active queue &amp; live job progress\n` +
        `• <code>/broadcast_now</code> — Immediate dispatch\n` +
        `• <code>/cancel</code> — Cancel pending queue\n` +
        `• <code>/abort</code> — Abort active/queued broadcast job\n\n` +
        `<b>Subscriber &amp; Vault Management</b>\n` +
        `• <code>/userlist</code> — Subscriber directory overview\n` +
        `• <code>/insights</code> — On-demand telemetry analytics\n` +
        `• <code>/remove &lt;id | @username&gt;</code> — Remove subscriber\n` +
        `• <code>/reload</code> — Sync latest credentials\n\n` +
        `<b>Source Name:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
        `<b>Source ID:</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
    );
    return;
  }

  if (cmd === '/reload') {
    const sourceInfo = await Repository.ensureSourceSynced(env, null, true);
    const modLines: string[] = [];
    for (const adminId of ADMIN_IDS) {
      const chat = await TelegramAPI.getChat(env, adminId);
      if (chat) {
        const name = formatDisplayName(chat.first_name, chat.last_name, 'Unknown');
        const username = formatTelegramHandle(chat.username) || 'N/A';
        modLines.push(`${escapeHtml(name)} - <code>${adminId}</code> - ${escapeHtml(username)}`);
      } else {
        modLines.push(`<code>${adminId}</code> - N/A`);
      }
    }
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Credentials Reloaded</b>\n\n` +
        `${modLines.join('\n')}\n\n` +
        `<b>Source Name:</b> <code>${escapeHtml(sourceInfo.sourceTitle)}</code>\n` +
        `<b>Source ID:</b> <code>${escapeHtml(sourceInfo.sourceId)}</code>`
    );
    return;
  }

  if (cmd === '/status') {
    const stub = getBroadcasterStub(env);
    const { queue, activeJob } = await stub.getStatus();

    if (!queue.active && !activeJob) {
      await TelegramAPI.sendMessage(env, chatId, `<b>Queue Status:</b> Inactive (0 items queued).`);
      return;
    }

    if (activeJob) {
      await TelegramAPI.sendMessage(env, chatId, buildActiveJobText(activeJob));
    }

    if (queue.active && queue.itemCount > 0) {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        buildQueuePanelText(queue),
        getQueueControlKeyboard()
      );
    }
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

  if (cmd === '/broadcast_now') {
    const stub = getBroadcasterStub(env);
    const res = await stub.dispatchNow();
    if (!res.ok) {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `<b>Broadcast Queue Empty</b>\n\nThere are currently no items queued for dispatch.`
      );
      return;
    }
    await TelegramAPI.sendMessage(
      env,
      chatId,
      `<b>Dispatch Triggered</b>\n\nFrozen ${res.itemCount} item(s) into Job #${res.jobId}. Delivery is starting now.`
    );
    return;
  }

  if (cmd === '/cancel') {
    const stub = getBroadcasterStub(env);
    const { panelMessages, hadActive } = await stub.cancelPendingQueue();
    const cancelText = `<b>Broadcast Queue Cancelled</b>\n\nAll pending queued items have been cleared and the dispatch timer has been reset.`;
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
        `<b>No Active Jobs</b>\n\nThere is no running or queued broadcast job to abort.`
      );
    } else {
      await TelegramAPI.sendMessage(
        env,
        chatId,
        `<b>Broadcast Aborted</b>\n\nHalted ${abortedCount} active/queued broadcast job(s) and cleared pending retries.`
      );
    }
    return;
  }

  await TelegramAPI.sendMessage(
    env,
    chatId,
    `Direct uploads are disabled. Post media directly in your configured Source Channel/Group to queue a broadcast, or send <code>/help</code> for commands.`
  );
}

export async function executeInsightsCommand(env: Env, adminChatId: number): Promise<void> {
  const data = await Repository.getInsightsSnapshot(env);

  const total = Object.values(data.statusCounts).reduce((a, b) => a + b, 0);
  const approvedCount = data.statusCounts['APPROVED'] || 0;
  const blockedCount = data.statusCounts['BLOCKED'] || 0;
  const pendingCount = data.statusCounts['PENDING'] || 0;
  const approvedBase = approvedCount || 1;

  const reachablePct30 = ((data.reachable30d / approvedBase) * 100).toFixed(1);
  const engagedPct30 = ((data.engaged30d / approvedBase) * 100).toFixed(1);
  const premiumPct = ((data.premiumCount / approvedBase) * 100).toFixed(1);

  const lastBroadcastText = data.lastBroadcast
    ? `\n<b>Last Shipment:</b> ${formatTimeAgo(data.lastBroadcast.completedAt)}\n` +
      `• Delivered: ${data.lastBroadcast.deliveredCount} | Failed: ${data.lastBroadcast.failedCount}`
    : `\n<b>Last Shipment:</b> None yet\n• Delivered: 0 | Failed: 0`;

  const report =
    `📊 <b>Telemetry &amp; Insights</b>\n\n` +
    `✚ <b>Audience Health</b>\n` +
    `• Total Registered: ${total}\n` +
    `• Approved Active: ${approvedCount}\n` +
    `• Pending Requests: ${pendingCount}\n` +
    `• Blocked: ${blockedCount}\n\n` +
    `📈 <b>Reach vs. Engagement</b>\n` +
    `• 30d Active Reach: ${data.reachable30d} / ${approvedCount} (${reachablePct30}%)\n` +
    `• 30d Interactive Engaged: ${data.engaged30d} / ${approvedCount} (${engagedPct30}%)\n` +
    `• 7d Interactive Engaged: ${data.engaged7d} users\n` +
    `• Organic Reactions (7d / 30d): ${data.reactions7d} / ${data.reactions30d}\n` +
    `• 7d Blocked / Rejoined: ${data.churns7d} blocked | ${data.rejoins7d} rejoined\n` +
    `• Lifetime Shipment: ${data.totalDeliveries.toLocaleString()} deliveries\n` +
    `• Total User Interactions: ${data.totalInteractions.toLocaleString()}\n\n` +
    `🌍 <b>Demographics</b>\n` +
    `• Telegram Premium: ${data.premiumCount} (${premiumPct}%)\n` +
    lastBroadcastText;

  await TelegramAPI.sendMessage(env, adminChatId, report);
}

/**
 * Clean text-only /userlist with metric emojis and O(1) D1 read batch (no JSON export).
 */
export async function executeUserListCommand(env: Env, adminChatId: number): Promise<void> {
  const dir = await Repository.getUserDirectorySummary(env, CONFIG.MAX_PENDING_PREVIEW);

  let text =
    `📋 <b>Subscriber Directory</b>\n` +
    `• 👥 <b>Total Users:</b> ${dir.total}\n` +
    `• ✅ <b>Approved:</b> ${dir.approved}\n` +
    `• ⏳ <b>Pending:</b> ${dir.pending}\n` +
    `• ❌ <b>Rejected:</b> ${dir.rejected}\n` +
    `• 🚫 <b>Blocked Bot:</b> ${dir.blocked}`;

  if (dir.pendingPreview.length > 0) {
    text +=
      `\n\n⏳ <b>Pending Requests:</b>\n` +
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

  await TelegramAPI.sendMessage(env, adminChatId, text);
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

  // Handle lookup (@username or bare username, case-insensitive)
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

  // Multiple cached matches -> present clean {telegram id} picker buttons
  await TelegramAPI.sendMessage(
    env,
    adminChatId,
    buildRemoveMultiMatchText(displayHandle, matches),
    buildRemoveMultiMatchKeyboard(matches)
  );
}
