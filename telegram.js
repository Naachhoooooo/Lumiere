// ============================================================================
// LUMIERE BOT — TELEGRAM API WRAPPER
// ============================================================================

import { getCreds } from './config.js';
import { StorageEngine } from './database.js';

export const TelegramAPI = {
  async call(env, method, payload = {}, isMultipart = false) {
    const { BOT_TOKEN } = getCreds(env);
    const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
    const options = { method: 'POST' };
    if (isMultipart) {
      options.body = payload;
    } else {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(payload);
    }
    try {
      const res = await fetch(url, options);
      const data = await res.json().catch(() => ({}));
      if (res.status === 200 && data.ok) return data.result;
      if (res.status === 403 && payload.chat_id) {
        await StorageEngine.updateUserStatus(env, payload.chat_id, 'BLOCKED');
        return null;
      }
      if (res.status === 400 && data.description) {
        if (
          data.description.includes('message is not modified') ||
          data.description.includes('query is too old') ||
          data.description.includes('query ID is invalid')
        ) return null;
      }
      console.warn(`Telegram API Warn [${method}]:`, JSON.stringify(data));
      return null;
    } catch (err) {
      console.error(`TelegramAPI Socket Error [${method}]:`, err.message);
      return null;
    }
  },

  sendMessage(env, chatId, text, replyMarkup = null, parseMode = 'HTML') {
    const payload = { chat_id: chatId, text, parse_mode: parseMode };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.call(env, 'sendMessage', payload);
  },

  editMessageText(env, chatId, messageId, text, replyMarkup = null, parseMode = 'HTML') {
    const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: parseMode };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.call(env, 'editMessageText', payload);
  },

  sendDocument(env, chatId, jsonString, filename, caption = '') {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('document', new Blob([jsonString], { type: 'application/json' }), filename);
    return this.call(env, 'sendDocument', form, true);
  },

  answerCallbackQuery(env, callbackQueryId, text = '', showAlert = false) {
    const payload = { callback_query_id: callbackQueryId };
    if (text) { payload.text = text; payload.show_alert = showAlert; }
    return this.call(env, 'answerCallbackQuery', payload);
  },

  getChat(env, chatId) {
    return this.call(env, 'getChat', { chat_id: chatId });
  },

  async copyOrForwardMessages(env, toChatId, fromChatId, messageIds) {
    const { BOT_TOKEN } = getCreds(env);
    const copy = async () => {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: toChatId, from_chat_id: fromChatId, message_ids: messageIds })
      });
      return { res, body: await res.json().catch(() => ({})) };
    };
    let { res, body } = await copy();
    const desc = (body.description || '').toLowerCase();
    if (
      res.status === 400 &&
      (desc.includes("can't be forwarded") || desc.includes("can't be copied") || desc.includes("chat_forbids_forwarding"))
    ) {
      const fwdRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/forwardMessages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: toChatId, from_chat_id: fromChatId, message_ids: messageIds })
      });
      return { res: fwdRes, body: await fwdRes.json().catch(() => ({})) };
    }
    return { res, body };
  }
};
