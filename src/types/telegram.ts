// ============================================================================
// LUMIERE V12.1 — MINIMAL STRICT TELEGRAM BOT API TYPES
// ============================================================================

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  is_premium?: boolean;
}

export interface TgChatPermissions {
  can_send_messages?: boolean;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  permissions?: TgChatPermissions;
}

export interface TgDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgChatShared {
  request_id: number;
  chat_id: number;
  title?: string;
  username?: string;
}

export interface TgForwardOrigin {
  type: 'user' | 'hidden_user' | 'chat' | 'channel' | string;
  date?: number;
  sender_user?: TgUser;
  sender_user_name?: string;
  sender_chat?: TgChat;
  chat?: TgChat;
  message_id?: number;
  author_signature?: string;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  sender_chat?: TgChat;
  chat: TgChat;
  date?: number;
  media_group_id?: string;
  forward_origin?: TgForwardOrigin;
  forward_date?: number;
  forward_from?: TgUser;
  forward_from_chat?: TgChat;
  chat_shared?: TgChatShared;
  text?: string;
  caption?: string;
  photo?: unknown[];
  document?: TgDocument;
  video?: unknown;
  audio?: unknown;
  animation?: unknown;
  voice?: unknown;
  video_note?: unknown;
  sticker?: unknown;
  poll?: unknown;
  location?: unknown;
  venue?: unknown;
  contact?: unknown;

  // Service message fields (filtered out from broadcast)
  pinned_message?: unknown;
  new_chat_members?: unknown[];
  left_chat_member?: unknown;
  new_chat_title?: string;
  new_chat_photo?: unknown[];
  delete_chat_photo?: boolean;
  group_chat_created?: boolean;
  supergroup_chat_created?: boolean;
  channel_chat_created?: boolean;
  message_auto_delete_timer_changed?: unknown;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  forum_topic_created?: unknown;
  forum_topic_closed?: unknown;
  forum_topic_reopened?: unknown;
  forum_topic_edited?: unknown;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgReactionType {
  type: string;
  emoji?: string;
  custom_emoji_id?: string;
}

export interface TgMessageReactionUpdated {
  chat: TgChat;
  message_id: number;
  user?: TgUser;
  date: number;
  old_reaction: TgReactionType[];
  new_reaction: TgReactionType[];
}

export interface TgChatMember {
  status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  is_member?: boolean;
  can_post_messages?: boolean;
  can_send_messages?: boolean;
  user?: TgUser;
}

export interface TgChatMemberUpdated {
  chat: TgChat;
  from?: TgUser;
  date: number;
  old_chat_member?: TgChatMember;
  new_chat_member?: TgChatMember;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  channel_post?: TgMessage;
  callback_query?: TgCallbackQuery;
  my_chat_member?: TgChatMemberUpdated;
  message_reaction?: TgMessageReactionUpdated;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface ChatAdministratorRights {
  is_anonymous: boolean;
  can_manage_chat: boolean;
  can_delete_messages: boolean;
  can_manage_video_chats: boolean;
  can_restrict_members: boolean;
  can_promote_members: boolean;
  can_change_info: boolean;
  can_invite_users: boolean;
  can_post_stories: boolean;
  can_edit_stories: boolean;
  can_delete_stories: boolean;
  can_post_messages?: boolean;
  can_edit_messages?: boolean;
  can_pin_messages?: boolean;
  can_manage_topics?: boolean;
}

export interface KeyboardButtonRequestChat {
  request_id: number;
  chat_is_channel: boolean;
  bot_is_member?: boolean;
  user_administrator_rights?: ChatAdministratorRights;
  bot_administrator_rights?: ChatAdministratorRights;
  request_title?: boolean;
  request_username?: boolean;
  request_photo?: boolean;
}

export interface KeyboardButton {
  text: string;
  request_chat?: KeyboardButtonRequestChat;
}

export interface ReplyKeyboardMarkup {
  keyboard: KeyboardButton[][];
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
  input_field_placeholder?: string;
}

export interface ReplyKeyboardRemove {
  remove_keyboard: true;
}

export type ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove;

export interface TgApiResponse<T = unknown> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}
