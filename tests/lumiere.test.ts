import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual as nodeTimingSafeEqual, webcrypto } from 'node:crypto';
import worker from '../src/index';
import { buildAlbumAwareChunks } from '../src/do/chunker';
import {
  CONFIG,
  VERSION,
  computeAdaptiveWaveUserCap,
  computeCopyTimeoutMs,
  computeNextPacingMps,
  computeWaveDelayMs,
  escapeHtml,
  formatDisplayName,
  formatSubscriberStatus,
  formatTelegramHandle,
  getPreviousMonthWindowIST,
  timingSafeStringEqual,
} from '../src/config';
import {
  Repository,
  type KnownChatRecord,
  type SharingDestinationRecord,
} from '../src/db/repository';
import {
  evaluateBotPostPermission,
  normalizeMirrorTargetInput,
  verifyAndSaveMirrorDestination,
} from '../src/handlers/admin';
import {
  buildD1BackupSql,
  buildMonthlyReportMessage,
  toSqlLiteral,
} from '../src/handlers/monthlyReport';
import { routeTelegramUpdate } from '../src/handlers/router';
import { resetPassiveKnownChatCache } from '../src/handlers/telemetry';
import {
  buildAutoLinkedMirrorText,
  buildBroadcastCompletionText,
  buildCapacityProgressLine,
  buildInsightsText,
  buildMirrorSelectorKeyboard,
  buildMirrorSelectorText,
  buildMirrorSettingsText,
  buildProgressBar,
  buildSubscriberRequestCardText,
  buildUserbaseText,
  getAdminControlPanelKeyboard,
  getConfigInlineKeyboard,
} from '../src/telegram/ui';
import type { Env } from '../src/env';

// Node.js lacks Cloudflare Workers' `crypto.subtle.timingSafeEqual` extension; shim it for unit tests.
const runtimeCrypto = (globalThis as { crypto?: Crypto }).crypto ?? (webcrypto as unknown as Crypto);
const subtle = runtimeCrypto.subtle as SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};
if (typeof subtle.timingSafeEqual !== 'function') {
  subtle.timingSafeEqual = (a, b) => {
    const viewA = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
    const viewB = ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
    return nodeTimingSafeEqual(viewA, viewB);
  };
}

const sharedDummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

describe('buildAlbumAwareChunks', () => {
  it('returns empty array for empty input', () => {
    assert.deepEqual(buildAlbumAwareChunks([]), []);
  });

  it('sorts and deduplicates message IDs', () => {
    const chunks = buildAlbumAwareChunks([
      { messageId: 12, mediaGroupId: null },
      { messageId: 10, mediaGroupId: null },
      { messageId: 12, mediaGroupId: null },
      { messageId: 11, mediaGroupId: null },
    ]);
    assert.deepEqual(chunks, [[10, 11, 12]]);
  });

  it('never splits a media album across chunk boundaries', () => {
    const items = [
      { messageId: 1, mediaGroupId: null },
      { messageId: 2, mediaGroupId: null },
      { messageId: 3, mediaGroupId: 'album_a' },
      { messageId: 4, mediaGroupId: 'album_a' },
      { messageId: 5, mediaGroupId: 'album_a' },
    ];
    const chunks = buildAlbumAwareChunks(items, 4);
    assert.deepEqual(chunks, [
      [1, 2],
      [3, 4, 5],
    ]);
  });

  it('splits single oversized album cleanly at maxChunkSize', () => {
    const items = [
      { messageId: 1, mediaGroupId: 'big' },
      { messageId: 2, mediaGroupId: 'big' },
      { messageId: 3, mediaGroupId: 'big' },
      { messageId: 4, mediaGroupId: 'big' },
      { messageId: 5, mediaGroupId: 'big' },
    ];
    const chunks = buildAlbumAwareChunks(items, 2);
    assert.deepEqual(chunks, [[1, 2], [3, 4], [5]]);
  });
});

describe('config helpers', () => {
  it('computes previous IST month including January rollover', () => {
    const janIstMs = Date.UTC(2026, 0, 1, 4, 30, 0);
    const win = getPreviousMonthWindowIST(janIstMs);
    assert.equal(win.label, 'Dec 2025');
    assert.equal(win.fileSlug, '2025-12');
    assert.equal(win.endMs - win.startMs, 31 * 24 * 60 * 60 * 1000);
  });

  it('performs constant-time secret comparison safely', async () => {
    assert.equal(await timingSafeStringEqual('secret_123', 'secret_123'), true);
    assert.equal(await timingSafeStringEqual('secret_123', 'secret_124'), false);
    assert.equal(await timingSafeStringEqual('short', 'much_longer_secret'), false);
    assert.equal(await timingSafeStringEqual('', ''), false);
  });

  it('escapes HTML entities', () => {
    assert.equal(escapeHtml('<script>a & b</script>'), '&lt;script&gt;a &amp; b&lt;/script&gt;');
  });

  it('formats display names, Telegram handles, and subscriber statuses consistently', () => {
    assert.equal(formatDisplayName('Jane', 'Doe'), 'Jane Doe');
    assert.equal(formatDisplayName('', '', 'Moderator'), 'Moderator');
    assert.equal(formatTelegramHandle('@@rohan_m '), '@rohan_m');
    assert.equal(formatTelegramHandle(''), '');
    assert.equal(formatSubscriberStatus('APPROVED'), 'Active');
    assert.equal(formatSubscriberStatus('PENDING'), 'Pending');
    assert.equal(formatSubscriberStatus('REJECTED'), 'Rejected');
    assert.equal(formatSubscriberStatus('BLOCKED'), 'Blocked');
  });
});

describe('monthlyReport SQL backup builder', () => {
  it('escapes SQLite literals safely', () => {
    assert.equal(toSqlLiteral(null), 'NULL');
    assert.equal(toSqlLiteral(Number.NaN), 'NULL');
    assert.equal(toSqlLiteral(true), '1');
    assert.equal(toSqlLiteral("O'Reilly\0"), "'O''Reilly'");
  });

  it('generates D1-compatible SQL without BEGIN/COMMIT transactions', () => {
    const sql = buildD1BackupSql(
      {
        subscribers: [{ id: 101, first_name: "Ana's", status: 'APPROVED', is_premium: 1 }],
        sourceConfig: [{ id: 1, source_id: '-100123', source_title: 'Main', source_type: 'channel', synced_at: 1000 }],
        sharingDestination: [],
        reviewCards: [],
        broadcastLog: [],
      },
      'Nov 2026',
      Date.UTC(2026, 11, 1, 4, 30, 0)
    );
    assert.equal(/^\s*BEGIN\b/im.test(sql), false);
    assert.equal(/^\s*COMMIT\b/im.test(sql), false);
    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS subscribers'));
    assert.ok(sql.includes('INSERT OR REPLACE INTO subscribers'));
    assert.ok(sql.includes("'Ana''s'"));
  });
});

describe('Worker entrypoint HTTP & auth boundaries', () => {
  const baseEnv = {
    BOT_TOKEN: 'test-token',
    WEBHOOK_SECRET: 'super_secret_token_123',
    ADMIN_IDS: '1001',
    SOURCE_ID: '-100999',
  } as unknown as Env;

  it('returns minimal health response without secrets', async () => {
    const res = await worker.fetch(new Request('https://example.com/health'), baseEnv, sharedDummyCtx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, service: 'lumiere', version: VERSION });
  });

  it('fails closed with 500 when WEBHOOK_SECRET is missing', async () => {
    const noSecretEnv = { ...baseEnv, WEBHOOK_SECRET: '' } as unknown as Env;
    const res = await worker.fetch(
      new Request('https://example.com/webhook', { method: 'POST', body: '{}' }),
      noSecretEnv,
      sharedDummyCtx
    );
    assert.equal(res.status, 500);
  });

  it('rejects invalid secret token with 403 before reading body', async () => {
    const res = await worker.fetch(
      new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
        body: 'not-even-json',
      }),
      baseEnv,
      sharedDummyCtx
    );
    assert.equal(res.status, 403);
  });

  it('returns 400 on malformed JSON after valid auth', async () => {
    const res = await worker.fetch(
      new Request('https://example.com/webhook', {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 'super_secret_token_123' },
        body: '{bad-json',
      }),
      baseEnv,
      sharedDummyCtx
    );
    assert.equal(res.status, 400);
  });

  it('returns 404 on unknown routes', async () => {
    const res = await worker.fetch(new Request('https://example.com/unknown'), baseEnv, sharedDummyCtx);
    assert.equal(res.status, 404);
  });
});

describe('Group source authorization', () => {
  function makeGroupEnv(enqueued: number[]) {
    const mockDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            return {
              source_id: '-100999',
              source_title: 'Source Group',
              source_type: 'supergroup',
            };
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
      },
    };
    const mockBroadcaster = {
      idFromName: () => 'global',
      get: () => ({
        async enqueuePost(_src: string, _title: string, msgId: number) {
          enqueued.push(msgId);
          return { duplicate: false, firstMessage: true, itemCount: 1 };
        },
      }),
    };
    return {
      BOT_TOKEN: 'test-token',
      WEBHOOK_SECRET: 'super_secret_token_123',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      DB: mockDb,
      BROADCASTER: mockBroadcaster,
    } as unknown as Env;
  }

  it('ignores non-admin messages in a group source chat', async () => {
    const enqueued: number[] = [];
    const env = makeGroupEnv(enqueued);
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 1,
      message: {
        message_id: 55,
        from: { id: 9999, first_name: 'RandomMember' },
        chat: { id: -100999, type: 'supergroup', title: 'Source Group' },
        text: 'hello',
      },
    });
    assert.deepEqual(enqueued, []);
  });

  it('enqueues admin messages in a group source chat', async () => {
    const enqueued: number[] = [];
    const env = makeGroupEnv(enqueued);
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 2,
      message: {
        message_id: 56,
        from: { id: 1001, first_name: 'Admin' },
        chat: { id: -100999, type: 'supergroup', title: 'Source Group' },
        text: 'release drop',
      },
    });
    assert.deepEqual(enqueued, [56]);
  });
});

describe('Admin direct-forward broadcast & UI helpers', () => {
  it('enqueues forwarded or media messages sent by an admin in private DM', async () => {
    const calls: Array<{ sourceId: string; title: string; msgId: number }> = [];
    const env = {
      BOT_TOKEN: '',
      WEBHOOK_SECRET: 'sec',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      BROADCASTER: {
        idFromName: () => 'global',
        get: () => ({
          async enqueuePost(sourceId: string, title: string, msgId: number) {
            calls.push({ sourceId, title, msgId });
            return { duplicate: false, firstMessage: true, itemCount: 1 };
          },
        }),
      },
    } as unknown as Env;

    // Forwarded text/file in admin DM -> enqueues
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 10,
      message: {
        message_id: 77,
        from: { id: 1001, first_name: 'Nachoo' },
        chat: { id: 1001, type: 'private' },
        forward_date: 1797020000,
        document: { file_id: 'doc_1', file_name: 'movie.mkv' },
      },
    });

    // Plain non-forwarded admin chat -> does NOT enqueue
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 11,
      message: {
        message_id: 78,
        from: { id: 1001, first_name: 'Nachoo' },
        chat: { id: 1001, type: 'private' },
        text: 'random note',
      },
    });

    assert.deepEqual(calls, [
      { sourceId: '1001', title: 'Direct Forward · Nachoo', msgId: 77 },
    ]);
  });

  it('renders bounded Unicode progress bars', () => {
    assert.equal(buildProgressBar(0, 0), '░░░░░░░░░░ 0%');
    assert.equal(buildProgressBar(5, 10), '█████░░░░░ 50%');
    assert.equal(buildProgressBar(15, 10), '██████████ 100%');
  });

  it('builds emoji-free admin panel buttons with Userbase and Mirror Settings', () => {
    const kb = getAdminControlPanelKeyboard();
    assert.deepEqual(
      kb.inline_keyboard.map((row) => row.map((b) => b.text)),
      [
        ['Status', 'Insights'],
        ['Userbase', 'Mirror Settings'],
        ['Reload'],
      ]
    );
  });

  it('builds pure inline Mirror Settings and Destination Selector controls without reply keyboards', () => {
    const inlineNoDest = getConfigInlineKeyboard(null);
    assert.equal(inlineNoDest.inline_keyboard.length, 1);
    assert.equal(inlineNoDest.inline_keyboard[0]?.[0]?.text, 'Select Destination');
    assert.equal(inlineNoDest.inline_keyboard[0]?.[0]?.callback_data, 'cfg_select');

    const activeDest: SharingDestinationRecord = {
      chatId: '-100555',
      chatTitle: 'Archive Channel',
      chatType: 'channel',
      chatUsername: '@archive_ch',
      configuredById: 1001,
      updatedAt: Date.UTC(2026, 11, 12, 10, 0, 0),
      isEnabled: true,
      totalBroadcasts: 12,
      totalItemsDelivered: 84,
      totalFailures: 1,
      lastDeliveryStatus: 'DELIVERED',
      lastDeliveryItems: 8,
      lastDeliveryExpected: 8,
      lastDeliveryAt: Date.UTC(2026, 11, 12, 11, 0, 0),
      lastError: '',
    };

    const inlineActive = getConfigInlineKeyboard(activeDest);
    assert.equal(inlineActive.inline_keyboard.length, 2);
    assert.equal(inlineActive.inline_keyboard[0]?.[0]?.text, 'Pause Mirror');
    assert.equal(inlineActive.inline_keyboard[0]?.[0]?.callback_data, 'cfg_toggle');
    assert.equal(inlineActive.inline_keyboard[1]?.[0]?.text, 'Change Destination');
    assert.equal(inlineActive.inline_keyboard[1]?.[1]?.text, 'Remove Mirror');

    const inlinePaused = getConfigInlineKeyboard({ ...activeDest, isEnabled: false });
    assert.equal(inlinePaused.inline_keyboard[0]?.[0]?.text, 'Resume Mirror');

    const settingsHtml = buildMirrorSettingsText(activeDest);
    assert.ok(settingsHtml.includes('Mirror Settings'));
    assert.ok(settingsHtml.includes('Archive Channel'));
    assert.ok(settingsHtml.includes('Healthy'));
    assert.ok(settingsHtml.includes('8/8 items'));
    assert.ok(settingsHtml.includes('84'));

    const chats: KnownChatRecord[] = [
      {
        chatId: '-100555',
        chatTitle: 'Archive Channel',
        chatType: 'channel',
        chatUsername: '@archive_ch',
        updatedAt: Date.UTC(2026, 11, 12, 11, 0, 0),
      },
      {
        chatId: '-100666',
        chatTitle: 'VIP Backup Group',
        chatType: 'supergroup',
        chatUsername: '',
        updatedAt: Date.UTC(2026, 11, 12, 10, 0, 0),
      },
    ];

    const selectorText = buildMirrorSelectorText(chats, activeDest, 0);
    assert.ok(selectorText.includes('Select Mirror Destination'));
    assert.ok(selectorText.includes('Tracked Chats:</b> <code>2</code>'));
    assert.ok(selectorText.includes('Archive Channel'));

    const selectorKb = buildMirrorSelectorKeyboard(chats, activeDest.chatId, 'LumiereMediaBot', 0);
    assert.equal(selectorKb.inline_keyboard[0]?.[0]?.text, 'Channel · Archive Channel (Active)');
    assert.equal(selectorKb.inline_keyboard[0]?.[0]?.callback_data, 'cfg_pick_-100555');
    assert.equal(selectorKb.inline_keyboard[1]?.[0]?.text, 'Group · VIP Backup Group');
    assert.equal(selectorKb.inline_keyboard[1]?.[0]?.callback_data, 'cfg_pick_-100666');
    assert.equal(selectorKb.inline_keyboard[2]?.[0]?.text, 'Add to Group');
    assert.equal(selectorKb.inline_keyboard[2]?.[0]?.url, 'https://t.me/LumiereMediaBot?startgroup=mirror');
    assert.equal(selectorKb.inline_keyboard[2]?.[1]?.text, 'Add to Channel');
    assert.equal(
      selectorKb.inline_keyboard[2]?.[1]?.url,
      'https://t.me/LumiereMediaBot?startchannel=mirror&admin=post_messages'
    );
    assert.equal(selectorKb.inline_keyboard[3]?.[0]?.text, 'Refresh');
    assert.equal(selectorKb.inline_keyboard[3]?.[1]?.text, 'Back');
    assert.equal(selectorKb.inline_keyboard.length, 4);

    const autoLinkedText = buildAutoLinkedMirrorText({
      chatTitle: 'New Releases Mirror',
      chatType: 'channel',
      chatId: '-100777',
      chatUsername: '@new_mirror',
    });
    assert.ok(autoLinkedText.includes('Mirror Destination Auto-Linked'));
    assert.ok(autoLinkedText.includes('New Releases Mirror'));
  });

  it('auto-links newly joined groups/channels via my_chat_member, skips SOURCE_ID, and prunes on removal', async () => {
    const savedMirrorIds: string[] = [];
    const removedKnownIds: string[] = [];

    const env = {
      BOT_TOKEN: '',
      WEBHOOK_SECRET: 'sec',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      DB: {
        prepare(sql: string) {
          let bound: unknown[] = [];
          return {
            bind(...args: unknown[]) {
              bound = args;
              return this;
            },
            async run() {
              if (sql.includes('INSERT INTO sharing_destination')) {
                savedMirrorIds.push(String(bound[0]));
              }
              if (sql.includes('DELETE FROM known_chats')) {
                removedKnownIds.push(String(bound[0]));
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      },
    } as unknown as Env;

    // Added to new channel -> auto-links as Mirror Destination
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 20,
      my_chat_member: {
        chat: { id: -100777, type: 'channel', title: 'Public Mirror', username: 'pub_mirror' },
        from: { id: 1001, first_name: 'Admin' },
        date: 1797020100,
        old_chat_member: { status: 'left' },
        new_chat_member: { status: 'administrator' },
      },
    });

    // Added to SOURCE_ID -> must NOT auto-link as Mirror Destination
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 21,
      my_chat_member: {
        chat: { id: -100999, type: 'channel', title: 'Source Vault' },
        from: { id: 1001, first_name: 'Admin' },
        date: 1797020101,
        old_chat_member: { status: 'left' },
        new_chat_member: { status: 'administrator' },
      },
    });

    // Kicked from channel -> prunes from known_chats
    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 22,
      my_chat_member: {
        chat: { id: -100777, type: 'channel', title: 'Public Mirror' },
        from: { id: 1001, first_name: 'Admin' },
        date: 1797020102,
        old_chat_member: { status: 'administrator' },
        new_chat_member: { status: 'kicked' },
      },
    });

    assert.deepEqual(savedMirrorIds, ['-100777']);
    assert.deepEqual(removedKnownIds, ['-100777']);
  });

  it('ignores non-admin chat_shared payloads', async () => {
    let sharingSaved = false;
    const env = {
      BOT_TOKEN: 'test',
      WEBHOOK_SECRET: 'sec',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      DB: {
        prepare(sql: string) {
          if (sql.includes('sharing_destination')) {
            sharingSaved = true;
          }
          return {
            bind() {
              return this;
            },
            async run() {
              return { meta: { changes: 0 } };
            },
          };
        },
      },
    } as unknown as Env;

    await routeTelegramUpdate(env, sharedDummyCtx, {
      update_id: 12,
      message: {
        message_id: 80,
        from: { id: 9999, first_name: 'Attacker' },
        chat: { id: 9999, type: 'private' },
        chat_shared: { request_id: 101, chat_id: -100555 },
      },
    });
    assert.equal(sharingSaved, false);
  });
});

describe('Already-joined chat discovery, @username linking, and permission warnings', () => {
  it('normalizes negative chat IDs, @username handles, and t.me links while rejecting invalid targets', () => {
    assert.deepEqual(normalizeMirrorTargetInput('-1001234567890'), {
      kind: 'id',
      value: '-1001234567890',
    });
    assert.deepEqual(normalizeMirrorTargetInput('@public_mirror'), {
      kind: 'username',
      value: '@public_mirror',
    });
    assert.deepEqual(normalizeMirrorTargetInput('https://t.me/public_mirror'), {
      kind: 'username',
      value: '@public_mirror',
    });
    assert.deepEqual(normalizeMirrorTargetInput('t.me/MoviesHub'), {
      kind: 'username',
      value: '@MoviesHub',
    });

    assert.equal(normalizeMirrorTargetInput('123456789'), null);
    assert.equal(normalizeMirrorTargetInput('https://t.me/+privateInviteHash'), null);
    assert.equal(normalizeMirrorTargetInput('plain_text'), null);
    assert.equal(normalizeMirrorTargetInput(''), null);
  });

  it('evaluates bot posting rights accurately without false alarms', () => {
    // Channel without admin or without can_post_messages -> warns
    assert.ok(
      evaluateBotPostPermission(
        { id: -10011, type: 'channel', title: 'News' },
        { status: 'member' }
      )?.includes('administrator')
    );
    assert.ok(
      evaluateBotPostPermission(
        { id: -10011, type: 'channel', title: 'News' },
        { status: 'administrator', can_post_messages: false }
      )?.includes('Post Messages')
    );
    // Channel admin with post rights -> clean
    assert.equal(
      evaluateBotPostPermission(
        { id: -10011, type: 'channel', title: 'News' },
        { status: 'administrator', can_post_messages: true }
      ),
      undefined
    );

    // Group where bot is regular member & members can send -> clean (neither user nor bot needs admin)
    assert.equal(
      evaluateBotPostPermission(
        { id: -10022, type: 'supergroup', title: 'Friends', permissions: { can_send_messages: true } },
        { status: 'member' }
      ),
      undefined
    );
    // Group where non-admins cannot send messages -> warns
    assert.ok(
      evaluateBotPostPermission(
        { id: -10022, type: 'supergroup', title: 'Locked Group', permissions: { can_send_messages: false } },
        { status: 'member' }
      )?.includes('disables Send Messages')
    );
    // Group where bot is restricted from sending -> warns
    assert.ok(
      evaluateBotPostPermission(
        { id: -10022, type: 'supergroup', title: 'Friends' },
        { status: 'restricted', is_member: true, can_send_messages: false }
      )?.includes('restricted')
    );
    // Missing botMember (API failure) -> no false alarm
    assert.equal(
      evaluateBotPostPermission({ id: -10022, type: 'channel', title: 'News' }, null),
      undefined
    );
  });

  it('resolves /mirror @username to canonical numeric ID, blocks SOURCE_ID/private, and warns if channel lacks post rights', async () => {
    const savedRows: Array<{ chatId: string; chatTitle: string; chatType: string }> = [];
    const env = {
      BOT_TOKEN: '555000:TEST_TOKEN_USERNAME',
      WEBHOOK_SECRET: 'sec',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      DB: {
        prepare(sql: string) {
          let bound: unknown[] = [];
          return {
            bind(...args: unknown[]) {
              bound = args;
              return this;
            },
            async run() {
              if (sql.includes('INSERT INTO sharing_destination')) {
                savedRows.push({
                  chatId: String(bound[0]),
                  chatTitle: String(bound[1]),
                  chatType: String(bound[2]),
                });
              }
              return { meta: { changes: 1 } };
            },
            async first() {
              return null;
            },
          };
        },
      },
    } as unknown as Env;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.endsWith('/getMe')) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 555000, is_bot: true, username: 'lumiere_test_bot' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/getChat')) {
        if (body.chat_id === '@public_mirror') {
          return new Response(
            JSON.stringify({
              ok: true,
              result: { id: -100888, type: 'channel', title: 'Public Mirror', username: 'public_mirror' },
            }),
            { status: 200 }
          );
        }
        if (body.chat_id === '@source_vault') {
          return new Response(
            JSON.stringify({
              ok: true,
              result: { id: -100999, type: 'channel', title: 'Source Vault', username: 'source_vault' },
            }),
            { status: 200 }
          );
        }
        if (body.chat_id === '@some_person') {
          return new Response(
            JSON.stringify({
              ok: true,
              result: { id: 4242, type: 'private', first_name: 'Person', username: 'some_person' },
            }),
            { status: 200 }
          );
        }
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { status: 'administrator', can_post_messages: false },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 400 });
    }) as typeof fetch;

    try {
      const okRes = await verifyAndSaveMirrorDestination(env, 1001, '@public_mirror');
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.equal(okRes.destination.chatId, '-100888');
        assert.ok(okRes.permissionWarning?.includes('Post Messages'));
        const panelText = buildMirrorSettingsText(okRes.destination, okRes.permissionWarning);
        assert.ok(panelText.includes('Permission Warning'));
        assert.ok(panelText.includes('Post Messages'));
      }
      assert.equal(savedRows.length, 1);
      assert.equal(savedRows[0]!.chatId, '-100888');

      // @source_vault resolves to SOURCE_ID -> must be rejected
      const srcRes = await verifyAndSaveMirrorDestination(env, 1001, '@source_vault');
      assert.equal(srcRes.ok, false);

      // @some_person resolves to private chat -> must be rejected
      const privRes = await verifyAndSaveMirrorDestination(env, 1001, '@some_person');
      assert.equal(privRes.ok, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('auto-links already-joined groups via Add to Group (/start@bot mirror) or /mirror in DM only, deduplicates rapid joins, and throttles passive discovery', async () => {
    resetPassiveKnownChatCache();

    const sentMessages: Array<{ chat_id: number | string; text: string }> = [];
    const passiveKnownUpserts: string[] = [];
    let currentDestRow: Record<string, unknown> | null = null;
    const waitUntilPromises: Array<Promise<unknown>> = [];

    const trackingCtx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const env = {
      BOT_TOKEN: '555001:TEST_TOKEN_GROUP',
      WEBHOOK_SECRET: 'sec',
      ADMIN_IDS: '1001',
      SOURCE_ID: '-100999',
      DB: {
        prepare(sql: string) {
          let bound: unknown[] = [];
          return {
            bind(...args: unknown[]) {
              bound = args;
              return this;
            },
            async run() {
              if (sql.includes('INSERT INTO sharing_destination')) {
                currentDestRow = {
                  chat_id: String(bound[0]),
                  chat_title: String(bound[1]),
                  chat_type: String(bound[2]),
                  chat_username: String(bound[3]),
                  configured_by_id: Number(bound[4]),
                  updated_at: Number(bound[5]),
                  is_enabled: 1,
                  total_broadcasts: 0,
                  total_items_delivered: 0,
                  total_failures: 0,
                  last_delivery_status: '',
                  last_delivery_items: 0,
                  last_delivery_expected: 0,
                  last_delivery_at: 0,
                  last_error: '',
                };
              }
              if (sql.includes('INSERT INTO known_chats')) {
                passiveKnownUpserts.push(String(bound[0]));
              }
              return { meta: { changes: 1 } };
            },
            async first() {
              if (sql.includes('FROM sharing_destination')) {
                return currentDestRow;
              }
              return null;
            },
          };
        },
      },
    } as unknown as Env;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.endsWith('/getMe')) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 555001, is_bot: true, username: 'lumiere_group_bot' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/getChat')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              id: Number(body.chat_id),
              type: 'supergroup',
              title: 'Existing Friends Group',
              permissions: { can_send_messages: true },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(
          JSON.stringify({ ok: true, result: { status: 'member' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/sendMessage')) {
        sentMessages.push({ chat_id: body.chat_id, text: body.text });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as typeof fetch;

    try {
      // 1. Moderator taps "Add to Group" on an already-joined group -> /start@lumiere_group_bot mirror
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 30,
        message: {
          message_id: 1,
          from: { id: 1001, first_name: 'Admin' },
          chat: { id: -100555, type: 'supergroup', title: 'Existing Friends Group' },
          text: '/start@lumiere_group_bot mirror',
        },
      });

      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]!.chat_id, 1001, 'must confirm privately in DM, never in the group');
      assert.ok(sentMessages[0]!.text.includes('Existing Friends Group'));

      // 2. Duplicate /start@lumiere_group_bot mirror within 15s (e.g., right after my_chat_member) -> suppressed
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 31,
        message: {
          message_id: 2,
          from: { id: 1001, first_name: 'Admin' },
          chat: { id: -100555, type: 'supergroup', title: 'Existing Friends Group' },
          text: '/start@lumiere_group_bot mirror',
        },
      });
      assert.equal(sentMessages.length, 1, 'rapid duplicate startgroup=mirror must not double-DM');

      // 3. Explicit /mirror inside another already-joined group -> links & confirms privately in DM
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 32,
        message: {
          message_id: 3,
          from: { id: 1001, first_name: 'Admin' },
          chat: { id: -100556, type: 'supergroup', title: 'Second Group' },
          text: '/mirror',
        },
      });
      assert.equal(sentMessages.length, 2);
      assert.equal(sentMessages[1]!.chat_id, 1001);

      // 4. Non-admin typing /mirror in a group -> ignored (no DM or group reply)
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 33,
        message: {
          message_id: 4,
          from: { id: 9999, first_name: 'RandomUser' },
          chat: { id: -100557, type: 'supergroup', title: 'Third Group' },
          text: '/mirror',
        },
      });
      assert.equal(sentMessages.length, 2);

      // 5. Passive discovery from non-source channel posts: recorded once, then throttled
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 34,
        channel_post: {
          message_id: 10,
          chat: { id: -100666, type: 'channel', title: 'Old Archive Channel', username: 'old_archive' },
          text: 'Hello archive',
        },
      });
      await routeTelegramUpdate(env, trackingCtx, {
        update_id: 35,
        channel_post: {
          message_id: 11,
          chat: { id: -100666, type: 'channel', title: 'Old Archive Channel', username: 'old_archive' },
          text: 'Second post in same channel',
        },
      });
      await Promise.all(waitUntilPromises);

      const archiveWrites = passiveKnownUpserts.filter((id) => id === '-100666');
      assert.equal(archiveWrites.length, 1, 'passive channel tracking must throttle duplicate D1 writes');
      assert.equal(
        passiveKnownUpserts.includes('-100999'),
        false,
        'SOURCE_ID must never enter passive known_chats'
      );
      assert.equal(
        sentMessages.some((m) => String(m.chat_id).startsWith('-')),
        false,
        'group mirror commands must never post replies inside group chats'
      );
    } finally {
      globalThis.fetch = origFetch;
      resetPassiveKnownChatCache();
    }
  });
});

describe('1,000-member optimization, hard cap, and mirror delivery reporting', () => {
  it('scales wave user cap, dynamic timeouts, and AIMD pacing cleanly for 1 to 200+ message drops', () => {
    // 1-item drop with 35 subrequest budget -> full 35 users/wave
    assert.equal(computeAdaptiveWaveUserCap(1, 35, 1), 35);
    // 10-item drop -> capped at TARGET_ITEMS_PER_WAVE / 10 = 12 users/wave (120 items)
    assert.equal(computeAdaptiveWaveUserCap(10, 35, 1), 12);
    // 60- and 100-item drops -> 2 users/wave
    assert.equal(computeAdaptiveWaveUserCap(60, 35, 1), 2);
    assert.equal(computeAdaptiveWaveUserCap(100, 35, 1), 2);
    // Heavy 150-200 item drops -> 1 user/wave (prevents 400-message burst floods)
    assert.equal(computeAdaptiveWaveUserCap(150, 35, 2), 1);
    assert.equal(computeAdaptiveWaveUserCap(200, 35, 2), 1);

    // Dynamic copyMessages timeout scaling (prevents false-timeout duplicate retries on 100-msg chunks)
    assert.equal(computeCopyTimeoutMs(1), 12_130);
    assert.equal(computeCopyTimeoutMs(50), 18_500);
    assert.equal(computeCopyTimeoutMs(100), CONFIG.COPY_TIMEOUT_MAX_MS);

    // Balanced AIMD adaptive pacing: multiplicative backoff on 429, additive recovery on clean waves
    assert.equal(computeNextPacingMps(20, true), 15);
    assert.equal(computeNextPacingMps(15, true), 11.3);
    assert.equal(computeNextPacingMps(11, true), CONFIG.MIN_TARGET_MSGS_PER_SECOND);
    assert.equal(computeNextPacingMps(15, false), 15.5);
    assert.equal(computeNextPacingMps(24, false), CONFIG.MAX_TARGET_MSGS_PER_SECOND);

    // Respects retry_after backoff on 429
    assert.equal(computeWaveDelayMs(40, 12), 13_000);
    // Paces smoothly within [MIN_WAVE_DELAY_MS, MAX_WAVE_DELAY_MS] using adaptive target rate
    assert.equal(computeWaveDelayMs(10, null), CONFIG.MIN_WAVE_DELAY_MS);
    assert.equal(computeWaveDelayMs(100, null, 20), 5_000);
    assert.equal(computeWaveDelayMs(200, null, 10), 20_000);
    assert.equal(computeWaveDelayMs(1_000, null), CONFIG.MAX_WAVE_DELAY_MS);
  });

  it('renders 1,000-member capacity progress bars with warning and FULL badges', () => {
    const mid = buildCapacityProgressLine(500);
    assert.ok(mid.includes('█████░░░░░ 50%'));
    assert.ok(mid.includes('500 / 1,000'));
    assert.ok(mid.includes('500 open'));

    const warn = buildCapacityProgressLine(920);
    assert.ok(warn.includes('920 / 1,000'));
    assert.ok(warn.includes('⚠️ 80 left'));

    const full = buildCapacityProgressLine(1_000);
    assert.ok(full.includes('██████████ 100%'));
    assert.ok(full.includes('FULL'));

    const reqCard = buildSubscriberRequestCardText(42, 'Asha', '@asha', Date.UTC(2026, 11, 12), 850);
    assert.ok(reqCard.includes('850 / 1,000'));

    const userbaseCard = buildUserbaseText({
      total: 900,
      approved: 800,
      pending: 10,
      rejected: 40,
      blocked: 50,
      pendingPreview: [],
    });
    assert.ok(userbaseCard.includes('Network Capacity'));
    assert.ok(userbaseCard.includes('800 / 1,000'));
  });

  it('formats broadcast completion reports with isolated mirror delivery outcomes', () => {
    const delivered = buildBroadcastCompletionText({
      totalItems: 10,
      totalSubscribers: 950,
      reachedSubscribers: 942,
      sentCount: 9420,
      failedCount: 80,
      blockedCount: 5,
      elapsedMs: 42_500,
      mirror: {
        chatId: '-100777',
        chatTitle: 'Public Mirror',
        status: 'DELIVERED',
        deliveredCount: 10,
        failedCount: 0,
        error: '',
      },
    });
    assert.ok(delivered.includes('942 / 950'));
    assert.ok(delivered.includes('Mirror Delivery'));
    assert.ok(delivered.includes('Public Mirror'));
    assert.ok(delivered.includes('Delivered (<code>10 / 10</code> items)'));

    const failed = buildBroadcastCompletionText({
      totalItems: 6,
      totalSubscribers: 100,
      reachedSubscribers: 100,
      sentCount: 600,
      failedCount: 0,
      blockedCount: 0,
      elapsedMs: 4_000,
      mirror: {
        chatId: '-100777',
        chatTitle: 'Public Mirror',
        status: 'FAILED',
        deliveredCount: 0,
        failedCount: 6,
        error: 'Forbidden: bot is not a member of the channel chat',
      },
    });
    assert.ok(failed.includes('Failed (<code>0 / 6</code> items)'));
    assert.ok(failed.includes('bot is not a member'));

    const paused = buildBroadcastCompletionText({
      totalItems: 3,
      totalSubscribers: 100,
      reachedSubscribers: 100,
      sentCount: 300,
      failedCount: 0,
      blockedCount: 0,
      elapsedMs: 2_000,
      mirror: {
        chatId: '-100777',
        chatTitle: 'Public Mirror',
        status: 'PAUSED',
        deliveredCount: 0,
        failedCount: 0,
        error: '',
      },
    });
    assert.ok(paused.includes('Skipped (Mirror Paused)'));
  });

  it('includes capacity bar and mirror delivery metrics in /insights, monthly report, and backup SQL', () => {
    const mirror: SharingDestinationRecord = {
      chatId: '-100888',
      chatTitle: 'Vault Mirror',
      chatType: 'supergroup',
      chatUsername: '',
      configuredById: 1001,
      updatedAt: Date.UTC(2026, 11, 10),
      isEnabled: true,
      totalBroadcasts: 20,
      totalItemsDelivered: 140,
      totalFailures: 1,
      lastDeliveryStatus: 'DELIVERED',
      lastDeliveryItems: 5,
      lastDeliveryExpected: 5,
      lastDeliveryAt: Date.UTC(2026, 11, 12),
      lastError: '',
    };

    const insights = buildInsightsText({
      statusCounts: { APPROVED: 910, PENDING: 4, BLOCKED: 12 },
      approvedCount: 910,
      premiumCount: 120,
      reachable30d: 890,
      engaged7d: 310,
      engaged30d: 620,
      totalDeliveries: 50_000,
      totalInteractions: 3_200,
      reactions7d: 90,
      reactions30d: 340,
      churns7d: 2,
      rejoins7d: 1,
      mirror,
      lastBroadcast: {
        completedAt: Date.UTC(2026, 11, 12),
        deliveredCount: 4_550,
        failedCount: 5,
        reachedSubscribers: 909,
        mirrorStatus: 'DELIVERED',
        mirrorDeliveredCount: 5,
        mirrorFailedCount: 0,
        mirrorChatTitle: 'Vault Mirror',
      },
    });
    assert.ok(insights.includes('910 / 1,000'));
    assert.ok(insights.includes('Mirror Destination'));
    assert.ok(insights.includes('Vault Mirror'));
    assert.ok(insights.includes('140'));

    const monthly = buildMonthlyReportMessage(
      'Nov 2026',
      {
        approvedActive: 950,
        pendingReview: 3,
        premiumCount: 100,
        newApprovals: 40,
        blockedCount: 5,
        removedCount: 2,
        rejoinedCount: 1,
        batchesShipped: 15,
        postsQueued: 120,
        totalDeliveries: 110_000,
        avgElapsedMs: 38_000,
        largestDropItems: 22,
        latestDrop: { completedAt: Date.UTC(2026, 10, 30), itemCount: 8 },
        reactionCount: 200,
        topReactions: [{ emoji: '🔥', count: 80 }],
        mirrorBatchesDelivered: 13,
        mirrorBatchesPartial: 1,
        mirrorBatchesFailed: 1,
        mirrorBatchesPaused: 0,
        mirrorItemsDelivered: 112,
        mirrorDestination: mirror,
      },
      250,
      'lumiere-backup-2026-11.sql'
    );
    assert.ok(monthly.includes('950 / 1,000'));
    assert.ok(monthly.includes('Mirror Delivery'));
    assert.ok(monthly.includes('13 delivered'));
    assert.ok(monthly.includes('112'));

    const sql = buildD1BackupSql(
      {
        subscribers: [],
        sourceConfig: [],
        sharingDestination: [{ id: 1, chat_id: '-100888', chat_title: 'Vault Mirror', is_enabled: 0 }],
        knownChats: [{ chat_id: '-100888', chat_title: 'Vault Mirror', chat_type: 'supergroup', chat_username: '', updated_at: 1000 }],
        reviewCards: [],
        broadcastLog: [{ id: 1, source_id: '-1001', reached_subscribers: 500, mirror_status: 'DELIVERED', completed_at: 1000 }],
      },
      'Nov 2026',
      Date.UTC(2026, 11, 1)
    );
    assert.ok(sql.includes('is_enabled INTEGER NOT NULL DEFAULT 1'));
    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS known_chats'));
    assert.ok(sql.includes('INSERT OR REPLACE INTO known_chats'));
    assert.ok(sql.includes('mirror_status TEXT NOT NULL DEFAULT'));
    assert.ok(sql.includes('reached_subscribers INTEGER NOT NULL DEFAULT 0'));
  });

  it('enforces atomic 1,000-member hard cap on approval and blocked rejoin', async () => {
    const capFullEnv = {
      DB: {
        prepare() {
          return {
            bind() {
              return this;
            },
          };
        },
        async batch(stmts: unknown[]) {
          if (stmts.length === 3) {
            // processPendingModerationAtomic: 0 rows updated, 1000 approved, user still PENDING
            return [
              { meta: { changes: 0 }, results: [] },
              { results: [{ cnt: 1_000 }] },
              { results: [{ status: 'PENDING' }] },
            ];
          }
          // restoreBlockedUserAtomic: 0 rows updated, user still BLOCKED with approved_at
          return [
            { meta: { changes: 0 }, results: [] },
            { results: [{ status: 'BLOCKED', approved_at: 123456 }] },
          ];
        },
      },
    } as unknown as Env;

    const modRes = await Repository.processPendingModerationAtomic(
      capFullEnv,
      777,
      true,
      { id: 1001, name: 'Admin', username: '@admin' },
      Date.now()
    );
    assert.deepEqual(modRes, { outcome: 'CAPACITY_REACHED', approvedCount: 1_000 });

    const rejoinRes = await Repository.restoreBlockedUserAtomic(capFullEnv, 888);
    assert.equal(rejoinRes, 'CAPACITY_REACHED');
  });
});
