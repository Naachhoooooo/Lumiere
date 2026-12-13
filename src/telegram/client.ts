// ============================================================================
// LUMIERE V12.1 — TELEGRAM BOT API CLIENT (Socket-Safe, Zero Side Effects)
// ============================================================================

import { CONFIG, computeCopyTimeoutMs, logEvent } from '../config';
import { getCreds, type Env } from '../env';
import type {
  InlineKeyboardMarkup,
  ReplyMarkup,
  TgApiResponse,
  TgChat,
  TgChatMember,
  TgMessage,
  TgUser,
} from '../types/telegram';

const cachedBotIdentityByToken = new Map<string, { id: number; username: string }>();

function parseBotIdFromToken(botToken: string): number {
  const prefix = botToken.split(':')[0] || '';
  const parsed = Number(prefix);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export type CopyMessagesOutcome =
  | { kind: 'ok'; copiedCount: number }
  | { kind: 'blocked'; description: string }
  | { kind: 'rate_limited'; retryAfterSec: number; description: string }
  | { kind: 'source_fatal'; description: string }
  | { kind: 'transient'; description: string }
  | { kind: 'permanent_user_error'; description: string };

const BENIGN_EDIT_ERRORS = [
  'message is not modified',
  'query is too old',
  'query id is invalid',
  'message to edit not found',
];

function isBlockedError(status: number, descLower: string): boolean {
  if (status === 403) return true;
  if (status === 400) {
    return (
      descLower.includes('chat not found') ||
      descLower.includes('user is deactivated') ||
      descLower.includes('bot was blocked') ||
      descLower.includes("bot can't initiate conversation")
    );
  }
  return false;
}

function isSourceFatalError(status: number, descLower: string): boolean {
  if (status !== 400) return false;
  return (
    descLower.includes('chat_forbids_forwarding') ||
    descLower.includes("can't be forwarded") ||
    descLower.includes("can't be copied") ||
    descLower.includes('message to copy not found') ||
    descLower.includes('messages to copy not found') ||
    descLower.includes('from_chat_id') ||
    descLower.includes('source chat')
  );
}

export const TelegramAPI = {
  async call<T = unknown>(
    env: Env,
    method: string,
    payload: Record<string, unknown> | FormData = {},
    isMultipart = false
  ): Promise<T | null> {
    const { BOT_TOKEN } = getCreds(env);
    if (!BOT_TOKEN) return null;

    const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
    const init: RequestInit = {
      method: 'POST',
      signal: AbortSignal.timeout(CONFIG.API_TIMEOUT_MS),
    };

    if (isMultipart && payload instanceof FormData) {
      init.body = payload;
    } else {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(payload);
    }

    try {
      const res = await fetch(url, init);
      const data = (await res.json().catch(() => ({ ok: false }))) as TgApiResponse<T>;

      if (res.status === 200 && data.ok && data.result !== undefined) {
        return data.result;
      }

      const descLower = (data.description || '').toLowerCase();
      if (res.status === 400 && BENIGN_EDIT_ERRORS.some((e) => descLower.includes(e))) {
        return null;
      }

      if (res.status !== 403) {
        logEvent('warn', 'telegram_api_error', {
          method,
          status: res.status,
          description: data.description || 'Unknown error',
        });
      }
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logEvent('warn', 'telegram_api_network_error', { method, error: msg });
      return null;
    }
  },

  sendMessage(
    env: Env,
    chatId: number | string,
    text: string,
    replyMarkup: ReplyMarkup | null = null,
    parseMode: 'HTML' = 'HTML'
  ): Promise<TgMessage | null> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: parseMode,
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.call<TgMessage>(env, 'sendMessage', payload);
  },

  editMessageText(
    env: Env,
    chatId: number | string,
    messageId: number,
    text: string,
    replyMarkup: InlineKeyboardMarkup | null = null,
    parseMode: 'HTML' = 'HTML'
  ): Promise<TgMessage | boolean | null> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: parseMode,
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.call<TgMessage | boolean>(env, 'editMessageText', payload);
  },

  sendDocument(
    env: Env,
    chatId: number | string,
    content: string,
    filename: string,
    caption = '',
    mimeType = 'application/sql'
  ): Promise<TgMessage | null> {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) form.append('caption', caption);
    form.append('document', new Blob([content], { type: mimeType }), filename);
    return this.call<TgMessage>(env, 'sendDocument', form, true);
  },

  /**
   * Re-sends an already uploaded Telegram document via its file_id (zero re-upload cost).
   */
  sendDocumentByFileId(
    env: Env,
    chatId: number | string,
    fileId: string,
    caption = ''
  ): Promise<TgMessage | null> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      document: fileId,
    };
    if (caption) payload.caption = caption;
    return this.call<TgMessage>(env, 'sendDocument', payload);
  },

  answerCallbackQuery(
    env: Env,
    callbackQueryId: string,
    text = '',
    showAlert = false
  ): Promise<boolean | null> {
    const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) {
      payload.text = text;
      payload.show_alert = showAlert;
    }
    return this.call<boolean>(env, 'answerCallbackQuery', payload);
  },

  getChat(env: Env, chatId: number | string): Promise<TgChat | null> {
    return this.call<TgChat>(env, 'getChat', { chat_id: chatId });
  },

  getChatMember(
    env: Env,
    chatId: number | string,
    userId: number
  ): Promise<TgChatMember | null> {
    return this.call<TgChatMember>(env, 'getChatMember', {
      chat_id: chatId,
      user_id: userId,
    });
  },

  getMe(env: Env): Promise<TgUser | null> {
    return this.call<TgUser>(env, 'getMe', {});
  },

  async getBotIdentity(env: Env): Promise<{ id: number; username: string }> {
    const { BOT_TOKEN } = getCreds(env);
    if (!BOT_TOKEN) return { id: 0, username: '' };

    const cached = cachedBotIdentityByToken.get(BOT_TOKEN);
    if (cached) return cached;

    const me = await this.getMe(env);
    const id = Number(me?.id || 0) || parseBotIdFromToken(BOT_TOKEN);
    const username = (me?.username || '').trim().replace(/^@+/, '');

    if (id > 0 && username) {
      cachedBotIdentityByToken.set(BOT_TOKEN, { id, username });
    }
    return { id, username };
  },

  async getBotUsername(env: Env): Promise<string> {
    const identity = await this.getBotIdentity(env);
    return identity.username;
  },

  /**
   * Bulk copy 1..100 strictly increasing messages without content protection.
   * Classifies Telegram outcomes precisely so the Durable Object engine can
   * handle 429 backoff, 403 blocking, and fatal source errors without wasting subrequests.
   */
  async copyMessages(
    env: Env,
    toChatId: number,
    fromChatId: string,
    messageIds: number[]
  ): Promise<CopyMessagesOutcome> {
    const { BOT_TOKEN } = getCreds(env);
    const url = `https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: toChatId,
          from_chat_id: fromChatId,
          message_ids: messageIds,
          disable_notification: true,
        }),
        signal: AbortSignal.timeout(computeCopyTimeoutMs(messageIds.length)),
      });

      const body = (await res.json().catch(() => ({ ok: false }))) as TgApiResponse<
        Array<{ message_id: number }>
      >;

      if (res.status === 200 && body.ok) {
        const copiedCount = Array.isArray(body.result) ? body.result.length : messageIds.length;
        return { kind: 'ok', copiedCount };
      }

      const description = body.description || `HTTP ${res.status}`;
      const descLower = description.toLowerCase();

      if (res.status === 429) {
        const retryAfterSec = Math.max(1, Number(body.parameters?.retry_after || 5));
        return { kind: 'rate_limited', retryAfterSec, description };
      }

      if (isBlockedError(res.status, descLower)) {
        return { kind: 'blocked', description };
      }

      if (isSourceFatalError(res.status, descLower)) {
        return { kind: 'source_fatal', description };
      }

      if (res.status >= 500 || res.status === 0) {
        return { kind: 'transient', description };
      }

      return { kind: 'permanent_user_error', description };
    } catch (err) {
      const description = err instanceof Error ? err.message : String(err);
      return { kind: 'transient', description };
    }
  },
};
