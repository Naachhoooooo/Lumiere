import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual as nodeTimingSafeEqual, webcrypto } from 'node:crypto';
import worker from '../src/index';
import { buildAlbumAwareChunks } from '../src/do/chunker';
import {
  VERSION,
  escapeHtml,
  formatDisplayName,
  formatSubscriberStatus,
  formatTelegramHandle,
  getPreviousMonthWindowIST,
  timingSafeStringEqual,
} from '../src/config';
import { buildD1BackupSql, toSqlLiteral } from '../src/handlers/monthlyReport';
import { routeTelegramUpdate } from '../src/handlers/router';
import {
  buildProgressBar,
  getAdminControlPanelKeyboard,
  getConfigInlineKeyboard,
  getConfigPickerKeyboard,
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

  it('builds emoji-free admin panel buttons with Userbase and Configurations', () => {
    const kb = getAdminControlPanelKeyboard();
    assert.deepEqual(
      kb.inline_keyboard.map((row) => row.map((b) => b.text)),
      [
        ['Status', 'Insights'],
        ['Userbase', 'Configurations'],
        ['Reload'],
      ]
    );
  });

  it('builds clean inline config card and admin-free group picker', () => {
    const inlineNoDest = getConfigInlineKeyboard(false);
    assert.equal(inlineNoDest.inline_keyboard.length, 1);
    assert.equal(inlineNoDest.inline_keyboard[0]?.[0]?.text, 'Select Destination');
    assert.equal(inlineNoDest.inline_keyboard[0]?.[0]?.callback_data, 'cfg_select');

    const inlineWithDest = getConfigInlineKeyboard(true);
    assert.equal(inlineWithDest.inline_keyboard.length, 2);
    assert.equal(inlineWithDest.inline_keyboard[1]?.[0]?.text, 'Remove Destination');
    assert.equal(inlineWithDest.inline_keyboard[1]?.[0]?.callback_data, 'cfg_clear');

    const kb = getConfigPickerKeyboard();
    const row1 = kb.keyboard[0]!;
    assert.equal(row1[0]?.text, 'Select Group');
    assert.equal(row1[0]?.request_chat?.chat_is_channel, false);
    assert.equal(row1[0]?.request_chat?.bot_administrator_rights, undefined);
    assert.equal(row1[1]?.text, 'Select Channel');
    assert.equal(row1[1]?.request_chat?.chat_is_channel, true);
    assert.equal(kb.keyboard[1]?.[0]?.text, 'Cancel');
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
