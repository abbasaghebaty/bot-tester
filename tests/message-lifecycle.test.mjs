// Message lifecycle coverage for the shared bot_msgs owner:
// - defense prompts rotate instead of accumulating
// - private selection instructions/results/confirmation rotate per request
// - expired callbacks remove the outdated keyboard without touching other users
// - private text without an active request gets retry guidance
// - group deep links point users into the private chat
// - one Telegram delete per message even if it was tracked twice
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { sendDefensePrompt } from '../src/game/ui/prompts.js';
import { sendTurnPrompt } from '../src/game/ui/prompts.js';
import { clearTrackedKind } from '../src/game/cleanup.js';
import {
  startCharacterSelection,
  handleSelectionText,
  handleSelectionCallback,
} from '../src/game/selection/resolver.js';
import { createGameSession } from '../src/game/selection/requests.js';
import { getCharacterByKey } from '../src/data/registry/characters.js';

class SQLiteD1 {
  constructor(schema) {
    this.sqlite = new DatabaseSync(':memory:');
    if (schema) this.sqlite.exec(schema);
  }

  prepare(sql) {
    const db = this.sqlite;
    return {
      bind: (...args) => ({
        run: async () => {
          const result = db.prepare(sql).run(...args);
          return {
            meta: {
              changes: Number(result.changes || 0),
              last_row_id: Number(result.lastInsertRowid || 0),
            },
          };
        },
        first: async () => db.prepare(sql).get(...args) || null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
      }),
    };
  }

  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) {
        const result = await statement.run();
        results.push({
          meta: {
            changes: Number(result?.meta?.changes ?? result?.changes ?? 0),
            last_row_id: Number(result?.meta?.last_row_id ?? result?.lastInsertRowid ?? 0),
          },
        });
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  exec(sql) {
    this.sqlite.exec(sql);
  }
}

const SCHEMA = `
  CREATE TABLE games (
    chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
    turn_user INTEGER NOT NULL DEFAULT 0, session_id TEXT,
    selection_token_hash TEXT, selection_expires_at TEXT
  );
  CREATE TABLE players (
    chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT 'p',
    char_key TEXT NOT NULL DEFAULT 'yuji', hp INTEGER NOT NULL DEFAULT 100,
    max_hp INTEGER NOT NULL DEFAULT 100, np INTEGER NOT NULL DEFAULT 100,
    max_np INTEGER NOT NULL DEFAULT 100, team TEXT NOT NULL DEFAULT '',
    alive INTEGER NOT NULL DEFAULT 1, seat INTEGER NOT NULL DEFAULT 0,
    poisoned INTEGER NOT NULL DEFAULT 0, drained INTEGER NOT NULL DEFAULT 0,
    last_tech TEXT NOT NULL DEFAULT '', spam INTEGER NOT NULL DEFAULT 0,
    departed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(chat_id,user_id)
  );
  CREATE TABLE character_selection_requests (
    request_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL, private_chat_id INTEGER NOT NULL,
    user_name TEXT NOT NULL DEFAULT 'بازیکن',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending','completed','cancelled','expired')),
    search_query TEXT NOT NULL DEFAULT '', selected_char_key TEXT,
    prompt_message_id INTEGER, created_at TEXT NOT NULL DEFAULT(datetime('now')),
    expires_at TEXT NOT NULL, completed_at TEXT
  );
  CREATE TABLE bot_msgs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, message_id INTEGER, kind TEXT
  );
  CREATE TABLE pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL,
    attacker_id INTEGER NOT NULL, target_id INTEGER NOT NULL,
    dmg INTEGER NOT NULL, tech TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE battle_ui (chat_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);
  CREATE TABLE battle_turn_ui (chat_id INTEGER PRIMARY KEY, turn_user INTEGER NOT NULL);
  CREATE TABLE rate_limits (
    bucket_key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')),
    chat_id INTEGER DEFAULT 0, user_id INTEGER DEFAULT 0, kind TEXT,
    tg_msg_id INTEGER, text TEXT, data TEXT
  );
`;

const ENV = (DB) => ({
  DB,
  BOT_TOKEN: 'test-token',
  BOT_USERNAME: 'anime_test_bot',
  TELEGRAM_SEND_INTERVAL_MS: '0',
  TELEGRAM_RETRY_BASE_MS: '1',
  TELEGRAM_MAX_RETRY_WAIT_MS: '50',
});

function okMessage(id) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { message_id: id } }),
  };
}

function okResult() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: true }),
  };
}

function installTelegram(calls) {
  let nextMessageId = 100;
  globalThis.fetch = async (url, options) => {
    const method = String(url).split('/').pop();
    let body = null;
    try {
      body = JSON.parse(options?.body);
    } catch {
      body = null;
    }
    calls.push({ method, url: String(url), body, options });
    if (method === 'sendMessage') return okMessage(nextMessageId++);
    if (method === 'editMessageText') return okMessage(body?.message_id ?? nextMessageId++);
    return okResult();
  };
}

function restoreFetch() {
  delete globalThis.fetch;
}

function rows(DB, sql, ...args) {
  return DB.sqlite.prepare(sql).all(...args);
}

function row(DB, sql, ...args) {
  return DB.sqlite.prepare(sql).get(...args) || null;
}

function callsOf(calls, method) {
  return calls.filter((call) => call.method === method);
}

function deletedIds(calls) {
  return callsOf(calls, 'deleteMessage').map((call) => call.body?.message_id);
}

async function setupSelection(uid, chat) {
  const DB = new SQLiteD1(SCHEMA);
  const session = await createGameSession();
  DB.sqlite.prepare(`INSERT INTO games
    (chat_id,status,turn_user,session_id,selection_token_hash,selection_expires_at)
    VALUES(?,?,?,?,?,datetime('now','+7 days'))`)
    .run(chat, 'lobby', 0, session.sessionId, session.tokenHash);
  const env = ENV(DB);
  const ctx = { env, private: true, chat: uid, uid, uname: 'Tester', msgId: 1 };
  return { DB, env, ctx, session };
}

test('a repeated defense prompt replaces the previous keyboard and stays single-owner', async () => {
  const DB = new SQLiteD1(SCHEMA);
  const env = ENV(DB);
  const calls = [];
  installTelegram(calls);

  try {
    const target = { user_id: 1, name: 'Target' };
    const attacker = { user_id: 2, name: 'Attacker' };

    assert.equal(await sendDefensePrompt(env, 55, target, attacker, 10), true);
    assert.equal(await sendDefensePrompt(env, 55, target, attacker, 20), true);

    const tracked = rows(DB, "SELECT message_id FROM bot_msgs WHERE chat_id=55 AND kind='def:1'");
    assert.deepEqual(tracked.map((item) => item.message_id), [101],
      'only the newest defense prompt for the target remains tracked');
    assert.deepEqual(deletedIds(calls), [100],
      'the previous defense keyboard is deleted once');
  } finally {
    restoreFetch();
  }
});

test('selection instruction, search pages and confirmation rotate one private message', async () => {
  const { DB, env, ctx, session } = await setupSelection(7001, 7000);
  const calls = [];
  installTelegram(calls);

  try {
    await startCharacterSelection(ctx, `cs_${session.sessionId}`);
    const request = row(DB, 'SELECT * FROM character_selection_requests');
    const kind = `sel:${request.request_id}`;
    assert.equal(request.prompt_message_id, 100);

    assert.deepEqual(
      rows(DB, 'SELECT message_id FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)
        .map((item) => item.message_id),
      [100],
      'the instruction is the only tracked selection message'
    );

    assert.equal(await handleSelectionText(ctx, 'yuji'), true);
    assert.deepEqual(
      rows(DB, 'SELECT message_id FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)
        .map((item) => item.message_id),
      [101],
      'the first search page replaces the instruction'
    );

    assert.equal(await handleSelectionText(ctx, 'maki'), true);
    assert.deepEqual(
      rows(DB, 'SELECT message_id FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)
        .map((item) => item.message_id),
      [102],
      'the second search page replaces the first page'
    );
    assert.deepEqual(deletedIds(calls), [100, 101],
      'each replaced selection keyboard is deleted exactly once');
  } finally {
    restoreFetch();
  }
});

test('confirming selection persists first, clears only request UI, and reports once in the group', async () => {
  const { DB, env, ctx, session } = await setupSelection(7101, 7100);
  const calls = [];
  installTelegram(calls);

  try {
    await startCharacterSelection(ctx, `cs_${session.sessionId}`);
    const request = row(DB, 'SELECT * FROM character_selection_requests');
    const kind = `sel:${request.request_id}`;
    const startId = 100;

    await handleSelectionText(ctx, 'maki');
    const searchId = 101;

    const maki = getCharacterByKey('maki');
    await handleSelectionCallback({
      id: 'cb-select',
      from: { id: ctx.uid, first_name: 'Tester' },
      data: `cs:s:${request.request_id}:${maki.id}`,
      message: { message_id: searchId, chat: { id: ctx.uid, type: 'private' } },
    }, env);

    const confirmationId = 102;
    assert.deepEqual(
      rows(DB, 'SELECT message_id FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)
        .map((item) => item.message_id),
      [confirmationId],
      'the confirmation replaces the search keyboard'
    );

    await handleSelectionCallback({
      id: 'cb-confirm',
      from: { id: ctx.uid, first_name: 'Tester' },
      data: `cs:y:${request.request_id}`,
      message: { message_id: confirmationId, chat: { id: ctx.uid, type: 'private' } },
    }, env);

    const player = row(DB, 'SELECT * FROM players WHERE chat_id=? AND user_id=?', 7100, ctx.uid);
    assert.equal(player.char_key, 'maki', 'selection is persisted before success reporting');
    assert.equal(
      rows(DB, 'SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)[0].n,
      0,
      'no selection UI row is left behind'
    );

    const deleted = deletedIds(calls);
    assert.equal(deleted.filter((id) => id === startId).length, 1,
      'the stale instruction is not deleted again during confirmation');
    assert.equal(deleted.filter((id) => id === searchId).length, 1);
    assert.equal(deleted.filter((id) => id === confirmationId).length, 1);

    const groupStatus = callsOf(calls, 'sendMessage')
      .map((call) => call.body?.text || '')
      .find((text) => text.includes('انتخاب کرد'));
    assert.ok(groupStatus, 'the group receives one selection confirmation');
    assert.equal(groupStatus.includes(String(ctx.uid)), false,
      'the group message does not expose the private chat id');
  } finally {
    restoreFetch();
  }
});

test('an expired selection callback removes its outdated keyboard and gives retry guidance', async () => {
  const { DB, env, ctx, session } = await setupSelection(7201, 7200);
  const calls = [];
  installTelegram(calls);

  try {
    await startCharacterSelection(ctx, `cs_${session.sessionId}`);
    const request = row(DB, 'SELECT * FROM character_selection_requests');
    const kind = `sel:${request.request_id}`;
    const startId = 100;

    DB.sqlite.prepare("UPDATE character_selection_requests SET expires_at=datetime('now','-1 minute') WHERE request_id=?")
      .run(request.request_id);

    await handleSelectionCallback({
      id: 'cb-expired',
      from: { id: ctx.uid, first_name: 'Tester' },
      data: `cs:y:${request.request_id}`,
      message: { message_id: startId, chat: { id: ctx.uid, type: 'private' } },
    }, env);

    assert.equal(
      rows(DB, 'SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)[0].n,
      0,
      'the expired selection keyboard is no longer tracked'
    );
    assert.deepEqual(deletedIds(calls), [startId]);

    const answer = callsOf(calls, 'answerCallbackQuery').at(-1);
    assert.match(answer.body?.text || '', /مهلت/);
    assert.match(answer.body?.text || '', /پنل گروه/);
  } finally {
    restoreFetch();
  }
});

test('a forwarded selection callback from another user cannot change or clean the owner request', async () => {
  const { DB, env, ctx, session } = await setupSelection(7301, 7300);
  const calls = [];
  installTelegram(calls);

  try {
    await startCharacterSelection(ctx, `cs_${session.sessionId}`);
    const request = row(DB, 'SELECT * FROM character_selection_requests');
    const kind = `sel:${request.request_id}`;

    await handleSelectionCallback({
      id: 'cb-foreign',
      from: { id: 9999, first_name: 'Other' },
      data: `cs:y:${request.request_id}`,
      message: { message_id: 999, chat: { id: 9999, type: 'private' } },
    }, env);

    assert.equal(
      rows(DB, 'SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=? AND kind=?', ctx.chat, kind)[0].n,
      1,
      'the owner selection UI is untouched'
    );
    assert.deepEqual(deletedIds(calls), [], 'nothing outside the owner request is deleted');
    assert.equal(
      row(DB, 'SELECT status FROM character_selection_requests WHERE request_id=?', request.request_id)?.status,
      'pending'
    );
    assert.equal(rows(DB, 'SELECT * FROM players').length, 0, 'no player is created');
  } finally {
    restoreFetch();
  }
});

test('private text without an active request gets a retry message instead of silence', async () => {
  const { DB, env, ctx, session } = await setupSelection(7401, 7400);
  const calls = [];
  installTelegram(calls);

  try {
    // A user who followed an old selection link still has a recent request row.
    DB.sqlite.prepare(`INSERT INTO character_selection_requests
      (request_id,chat_id,user_id,session_id,private_chat_id,user_name,status,expires_at)
      VALUES(?,?,?,?,?,?,'expired',datetime('now','-1 minute'))`)
      .run('r'.repeat(32), 7400, ctx.uid, session.sessionId, ctx.chat, 'Tester');

    assert.equal(await handleSelectionText(ctx, 'yuji'), true);

    const sends = callsOf(calls, 'sendMessage');
    assert.equal(sends.length, 1);
    assert.match(sends[0].body?.text || '', /انتخاب/);
    assert.match(sends[0].body?.text || '', /پنل گروه/);
    assert.match(sends[0].body?.text || '', /Start/);
  } finally {
    restoreFetch();
  }
});

test('unrelated private chatter without any selection history stays silent', async () => {
  const DB = new SQLiteD1(SCHEMA);
  const env = ENV(DB);
  const calls = [];
  installTelegram(calls);

  try {
    const ctx = { env, private: true, chat: 7411, uid: 7411, uname: 'Tester', msgId: 1 };
    assert.equal(await handleSelectionText(ctx, 'سلام'), false);
    assert.equal(callsOf(calls, 'sendMessage').length, 0);
  } finally {
    restoreFetch();
  }
});

test('a group selection command provides a tappable private deep link', async () => {
  const DB = new SQLiteD1(SCHEMA);
  const env = ENV(DB);
  const calls = [];
  installTelegram(calls);
  const sessionId = 'a'.repeat(32);

  try {
    const ctx = { env, private: false, chat: 7500, uid: 7501, uname: 'Tester', msgId: 1 };
    await startCharacterSelection(ctx, `cs_${sessionId}`);

    const sends = callsOf(calls, 'sendMessage');
    assert.equal(sends.length, 1);
    assert.match(sends[0].body?.text || '', /پیوی/);
    assert.match(sends[0].body?.text || '', /Start/);
    assert.ok((sends[0].body?.text || '').includes(
      `https://t.me/anime_test_bot?start=cs_${sessionId}`
    ), 'the user can open the private chat without hunting for the bot');
  } finally {
    restoreFetch();
  }
});

test('cleanup deletes a message once even when tracked twice or passed as extra', async () => {
  const DB = new SQLiteD1(SCHEMA);
  const env = ENV(DB);
  const calls = [];
  installTelegram(calls);

  try {
    DB.exec(`
      INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES
        (55,900,'sel:req'),(55,900,'sel:req'),(55,901,'sel:req');
    `);

    await clearTrackedKind(env, 55, 'sel:req', [900, 902]);

    assert.deepEqual(deletedIds(calls), [900, 901, 902],
      'each message is sent to Telegram only once, including an explicit extra id');
    assert.equal(
      rows(DB, "SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=55 AND kind='sel:req'")[0].n,
      0
    );
  } finally {
    restoreFetch();
  }
});

// The existing turn-prompt regression is covered in reliability.test.mjs. This
// small guard keeps the entry point connected to the same cleanup owner.
test('turn prompt delivery still routes through the shared tracked prompt owner', async () => {
  const DB = new SQLiteD1(SCHEMA);
  const env = ENV(DB);
  const calls = [];
  installTelegram(calls);

  try {
    await sendTurnPrompt(env, 1, { user_id: 1, name: 'A', char_key: 'yuji' });
    await sendTurnPrompt(env, 1, { user_id: 1, name: 'A', char_key: 'yuji' });

    assert.deepEqual(
      rows(DB, "SELECT message_id FROM bot_msgs WHERE chat_id=1 AND kind='prompt'")
        .map((item) => item.message_id),
      [101]
    );
    assert.deepEqual(deletedIds(calls), [100]);
  } finally {
    restoreFetch();
  }
});
