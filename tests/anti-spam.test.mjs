// Anti-spam and resource-efficiency coverage:
// - per-category shared limits and one-notice-per-window behaviour
// - legitimate rapid actions remain available
// - malformed callbacks are limited before database/game work
// - duplicate selection work is suppressed
// - Telegram 429 handling honours retry_after and stays bounded
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  RATE_LIMIT_POLICIES,
  consumeRateLimit,
  createDuplicateGuard,
  rateLimitPolicy,
} from '../src/rate-limit.js';
import { MAX_SPAM } from '../src/game/rules/constants.js';
import { handleUpdate, commandRateCategory } from '../src/commands/index.js';
import { handleBattleCallback } from '../src/game/ui/callbacks.js';
import { startCharacterSelection, handleSelectionText } from '../src/game/selection/resolver.js';
import { send, answerCallback, isTelegramDeliveryError } from '../src/telegram.js';

class SQLiteD1 {
  constructor(schema) {
    this.sqlite = new DatabaseSync(':memory:');
    this.statements = [];
    if (schema) this.sqlite.exec(schema);
  }

  prepare(sql) {
    const db = this.sqlite;
    const statements = this.statements;
    return {
      bind: (...args) => ({
        run: async () => {
          statements.push(sql);
          const result = db.prepare(sql).run(...args);
          return {
            meta: {
              changes: Number(result.changes || 0),
              last_row_id: Number(result.lastInsertRowid || 0),
            },
          };
        },
        first: async () => {
          statements.push(sql);
          return db.prepare(sql).get(...args) || null;
        },
        all: async () => {
          statements.push(sql);
          return { results: db.prepare(sql).all(...args) };
        },
      }),
    };
  }

  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const out = [];
      for (const statement of statements) {
        const result = await statement.run();
        out.push({
          meta: {
            changes: Number(result?.meta?.changes ?? result?.changes ?? 0),
            last_row_id: Number(result?.meta?.last_row_id ?? result?.lastInsertRowid ?? 0),
          },
        });
      }
      this.sqlite.exec('COMMIT');
      return out;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  exec(sql) {
    this.sqlite.exec(sql);
  }
}

const RATE_LIMIT_SCHEMA = `
  CREATE TABLE rate_limits (
    bucket_key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')),
    chat_id INTEGER DEFAULT 0, user_id INTEGER DEFAULT 0, kind TEXT,
    tg_msg_id INTEGER, text TEXT, data TEXT
  );
`;

function okResponse(messageId = 1) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { message_id: messageId } }),
  };
}

function errorResponse(status, description, parameters) {
  return {
    ok: false,
    status,
    json: async () => ({ ok: false, description, ...(parameters ? { parameters } : {}) }),
  };
}

function installFetch(responses, calls) {
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch call to ${url}`);
    return next;
  };
}

function restoreFetch() {
  delete globalThis.fetch;
}

function telegramBody(call) {
  try {
    return JSON.parse(call.options.body);
  } catch {
    return null;
  }
}

const ENV = (DB = null, extra = {}) => ({
  ...(DB ? { DB } : {}),
  BOT_TOKEN: 'test-token',
  BOT_USERNAME: 'anime_test_bot',
  TELEGRAM_SEND_INTERVAL_MS: '0',
  TELEGRAM_RETRY_BASE_MS: '1',
  TELEGRAM_MAX_RETRY_WAIT_MS: '50',
  ...extra,
});

function privateUpdate(text, { id, chat = 9000, uid = 9001, msg = 1 }) {
  return {
    update_id: id,
    message: {
      message_id: msg,
      text,
      chat: { id: chat, type: 'private' },
      from: { id: uid, first_name: 'Tester' },
    },
  };
}

test('rate-limit policies stay category-specific and keep the gameplay spam rule', () => {
  // The live combat anti-spam rule is intentionally unchanged.
  assert.equal(MAX_SPAM, 2);

  assert.deepEqual(rateLimitPolicy('newgame'), { limit: 3, windowSeconds: 60 });
  assert.deepEqual(rateLimitPolicy('selection_start'), { limit: 5, windowSeconds: 60 });
  assert.equal(RATE_LIMIT_POLICIES.command.limit, 30);
  assert.equal(RATE_LIMIT_POLICIES.combat.limit, 20);
  assert.equal(RATE_LIMIT_POLICIES.callback.limit, 40);
  assert.equal(RATE_LIMIT_POLICIES.malformed.limit, 10);
  assert.equal(rateLimitPolicy('unknown-category'), null);

  // The router maps each expensive class to its own budget.
  assert.equal(commandRateCategory('newgame'), 'newgame');
  assert.equal(commandRateCategory('attack'), 'combat');
  assert.equal(commandRateCategory('endgame'), 'admin');
  assert.equal(commandRateCategory('bug'), 'report');
  assert.equal(commandRateCategory('help'), 'command');
});

test('two isolates sharing D1 observe the same counter', async () => {
  const DB = new SQLiteD1(RATE_LIMIT_SCHEMA);
  const isolateA = { DB };
  const isolateB = { DB };

  for (let index = 0; index < 30; index += 1) {
    assert.equal((await consumeRateLimit(isolateA, 'command', 'chat:user', { now: 2000 })).allowed, true);
  }

  const fromOtherIsolate = await consumeRateLimit(isolateB, 'command', 'chat:user', { now: 2002 });
  assert.equal(fromOtherIsolate.allowed, false, 'the limit is shared through D1, not per isolate');
  assert.equal(fromOtherIsolate.noticeAllowed, true);
});

test('one slow-down notice is produced per fixed window while bursts still reset', async () => {
  const DB = new SQLiteD1(RATE_LIMIT_SCHEMA);
  const env = { DB };

  // Command category: 30 legitimate rapid requests are allowed.
  for (let index = 0; index < 30; index += 1) {
    const result = await consumeRateLimit(env, 'command', 'chat:user', { now: 1000 });
    assert.equal(result.allowed, true, `request ${index + 1} should be allowed`);
    assert.equal(result.noticeAllowed, false);
  }

  const firstDenied = await consumeRateLimit(env, 'command', 'chat:user', { now: 1001 });
  assert.equal(firstDenied.allowed, false);
  assert.equal(firstDenied.noticeAllowed, true, 'the first blocked request gets a notice');
  assert.equal(firstDenied.retryAfter, 9);

  const repeatedDenied = await consumeRateLimit(env, 'command', 'chat:user', { now: 1002 });
  assert.equal(repeatedDenied.allowed, false);
  assert.equal(repeatedDenied.noticeAllowed, false, 'later blocked requests stay silent');

  // A different category for the same subject keeps its own budget.
  const combat = await consumeRateLimit(env, 'combat', 'chat:user', { now: 1002 });
  assert.equal(combat.allowed, true);

  // A temporary burst never becomes a permanent restriction.
  const nextWindow = await consumeRateLimit(env, 'command', 'chat:user', { now: 1010 });
  assert.equal(nextWindow.allowed, true);
  assert.equal(nextWindow.count, 1);
});

test('a repeated read-only command is suppressed before a duplicate message', async () => {
  const DB = new SQLiteD1(RATE_LIMIT_SCHEMA);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    await handleUpdate(privateUpdate('/help', { id: 1200, chat: 9300, uid: 9301 }), env);
    await handleUpdate(privateUpdate('/help', { id: 1201, chat: 9300, uid: 9301 }), env);

    assert.equal(
      calls.filter((call) => call.url.endsWith('/sendMessage')).length,
      1,
      'an accidental double send of a read-only command does not duplicate its reply'
    );
  } finally {
    restoreFetch();
  }
});

test('unknown commands stay silent and log at most once per malformed window', async () => {
  const DB = new SQLiteD1(RATE_LIMIT_SCHEMA);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    for (let index = 0; index < 12; index += 1) {
      await handleUpdate(privateUpdate(`/unknown${index}`, {
        id: 1300 + index, chat: 9400, uid: 9401, msg: 50 + index,
      }), env);
    }

    assert.equal(calls.filter((call) => call.url.endsWith('/sendMessage')).length, 0);
    const malformedLogs = await DB.prepare(
      "SELECT COUNT(*) AS n FROM logs WHERE kind='event' AND text='malformed-command'"
    ).bind().first();
    assert.equal(malformedLogs.n, 1, 'a malformed flood creates one diagnostic row, not a log storm');
  } finally {
    restoreFetch();
  }
});

test('duplicate guard expires quickly and stays bounded', () => {
  const guard = createDuplicateGuard({ windowMs: 1000, maxEntries: 2 });

  assert.equal(guard.isDuplicate('a', 0), false);
  assert.equal(guard.isDuplicate('a', 100), true);
  assert.equal(guard.isDuplicate('b', 200), false);
  assert.equal(guard.isDuplicate('c', 300), false);
  assert.ok(guard.size <= 2, 'the guard never grows past maxEntries');

  // After the short window the same action is legitimate again.
  assert.equal(guard.isDuplicate('a', 1000), false);
});

test('an allowed command burst sends normal replies, then exactly one slow-down notice', async () => {
  const DB = new SQLiteD1(`
    ${RATE_LIMIT_SCHEMA}
    CREATE TABLE games (
      chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
      turn_user INTEGER NOT NULL DEFAULT 0, session_id TEXT,
      selection_token_hash TEXT, selection_expires_at TEXT
    );
  `);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    // "/attack" uses the combat budget (20/10s) and does not require a game.
    for (let index = 0; index < 20; index += 1) {
      await handleUpdate(privateUpdate('/attack', { id: 1000 + index, msg: 10 + index }), env);
    }
    assert.equal(
      calls.filter((call) => call.url.endsWith('/sendMessage')).length,
      20,
      'legitimate rapid combat requests are not blocked early'
    );

    await handleUpdate(privateUpdate('/attack', { id: 1100, msg: 100 }), env);
    const afterFirstBlock = calls.filter((call) => call.url.endsWith('/sendMessage')).length;
    assert.equal(afterFirstBlock, 21, 'the first blocked request gets one notice');

    await handleUpdate(privateUpdate('/attack', { id: 1101, msg: 101 }), env);
    await handleUpdate(privateUpdate('/attack', { id: 1102, msg: 102 }), env);
    assert.equal(
      calls.filter((call) => call.url.endsWith('/sendMessage')).length,
      21,
      'further blocked requests do not send duplicate notices'
    );
  } finally {
    restoreFetch();
  }
});

test('malformed callback floods are limited before any game read', async () => {
  const DB = new SQLiteD1(`
    ${RATE_LIMIT_SCHEMA}
    CREATE TABLE games (
      chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
      turn_user INTEGER NOT NULL DEFAULT 0, session_id TEXT,
      selection_token_hash TEXT, selection_expires_at TEXT
    );
  `);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    const base = {
      from: { id: 7100, first_name: 'Tester' },
      message: { message_id: 1, chat: { id: 7100, type: 'private' } },
    };

    // Distinct valid callback payloads: all 40 fit the callback budget.
    for (let index = 0; index < 40; index += 1) {
      await handleBattleCallback({ ...base, id: `cb-${index}`, data: `rp:j:key${index}` }, env, {});
    }
    const gameReadsAfterAllowed = DB.statements.filter((sql) => /FROM games/i.test(sql)).length;
    assert.equal(gameReadsAfterAllowed, 40);

    // The 41st valid callback is blocked before reading the game.
    await handleBattleCallback({ ...base, id: 'cb-blocked', data: 'rp:j:blocked' }, env, {});
    assert.equal(
      DB.statements.filter((sql) => /FROM games/i.test(sql)).length,
      40,
      'a rate-limited callback must not query the game'
    );

    // Invalid callback data uses the stricter malformed bucket.
    for (let index = 0; index < 10; index += 1) {
      await handleBattleCallback({ ...base, id: `bad-${index}`, data: `bad-${index}` }, env, {});
    }
    const gameReadsBeforeBadLimit = DB.statements.filter((sql) => /FROM games/i.test(sql)).length;
    await handleBattleCallback({ ...base, id: 'bad-blocked', data: 'bad-blocked' }, env, {});
    assert.equal(
      DB.statements.filter((sql) => /FROM games/i.test(sql)).length,
      gameReadsBeforeBadLimit,
      'an invalid callback limit also short-circuits before game reads'
    );
  } finally {
    restoreFetch();
  }
});

test('selection deep-link floods are limited before the private-chat message', async () => {
  const DB = new SQLiteD1(RATE_LIMIT_SCHEMA);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    const ctx = {
      env,
      private: false,
      chat: 5200,
      uid: 5201,
      uname: 'Tester',
      msgId: 1,
    };
    const payload = `cs_${'a'.repeat(32)}`;

    for (let index = 0; index < 5; index += 1) {
      await startCharacterSelection(ctx, payload);
    }
    const sends = calls.filter((call) => call.url.endsWith('/sendMessage'));
    assert.equal(sends.length, 5);
    assert.ok(sends.every((call) => /پیوی/.test(telegramBody(call)?.text || '')));

    await startCharacterSelection(ctx, payload);
    const limited = calls.filter((call) => call.url.endsWith('/sendMessage'));
    assert.equal(limited.length, 6, 'the sixth request gets one retry notice');
    assert.match(telegramBody(limited[5])?.text || '', /آرام/);
  } finally {
    restoreFetch();
  }
});

test('a repeated identical selection search does not write or send twice', async () => {
  const DB = new SQLiteD1(`
    ${RATE_LIMIT_SCHEMA}
    CREATE TABLE games (
      chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
      turn_user INTEGER NOT NULL DEFAULT 0, session_id TEXT,
      selection_token_hash TEXT, selection_expires_at TEXT
    );
    CREATE TABLE character_selection_requests (
      request_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      session_id TEXT NOT NULL, private_chat_id INTEGER NOT NULL,
      user_name TEXT NOT NULL DEFAULT 'بازیکن',
      status TEXT NOT NULL DEFAULT 'pending',
      search_query TEXT NOT NULL DEFAULT '', selected_char_key TEXT,
      prompt_message_id INTEGER, created_at TEXT NOT NULL DEFAULT(datetime('now')),
      expires_at TEXT NOT NULL, completed_at TEXT
    );
  `);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id,selection_expires_at)
      VALUES(6000,'lobby',0,'s',datetime('now','+7 days'));
    INSERT INTO character_selection_requests(
      request_id,chat_id,user_id,session_id,private_chat_id,status,expires_at
    ) VALUES('req1',6000,6001,'s',6001,'pending',datetime('now','+30 minutes'));
  `);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return okResponse(calls.length);
  };

  try {
    const env = ENV(DB);
    const ctx = { env, private: true, chat: 6001, uid: 6001, uname: 'Tester', msgId: 1 };

    assert.equal(await handleSelectionText(ctx, 'YUJI'), true);
    assert.equal(await handleSelectionText(ctx, 'YUJI'), true);

    const searchUpdates = DB.statements.filter((sql) =>
      /UPDATE\s+character_selection_requests\s+SET\s+search_query/i.test(sql));
    assert.equal(searchUpdates.length, 1, 'unchanged/repeated searches avoid a second write');
    assert.equal(
      calls.filter((call) => call.url.endsWith('/sendMessage')).length,
      1,
      'a rapid duplicate search does not send a duplicate result message'
    );
  } finally {
    restoreFetch();
  }
});

test('Telegram 429 without retry_after uses the safe fallback and then succeeds', async () => {
  const calls = [];
  installFetch([errorResponse(429, 'Too Many Requests'), okResponse(77)], calls);

  try {
    const env = ENV(null, { TELEGRAM_RATE_LIMIT_FALLBACK_MS: '10' });
    const result = await send(env, 8100, 'hello');
    assert.equal(result.result.message_id, 77);
    assert.equal(calls.length, 2);
  } finally {
    restoreFetch();
  }
});

test('Telegram 429 retries are capped so a rate limit cannot become a retry loop', async () => {
  const calls = [];
  installFetch([
    errorResponse(429, 'Too Many Requests'),
    errorResponse(429, 'Too Many Requests'),
    okResponse(1),
  ], calls);

  try {
    const env = ENV(null, { TELEGRAM_RATE_LIMIT_FALLBACK_MS: '5' });
    await assert.rejects(send(env, 8101, 'hello'), (error) => {
      assert.equal(isTelegramDeliveryError(error), true);
      assert.equal(error.status, 429);
      return true;
    });
    assert.equal(calls.length, 2, 'at most one 429 retry is attempted');
  } finally {
    restoreFetch();
  }
});

test('Telegram Retry-After header is honoured like retry_after', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    return {
      ok: false,
      status: 429,
      headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '1' : null) },
      json: async () => ({ ok: false, description: 'Too Many Requests' }),
    };
  };

  try {
    const env = ENV(null, { TELEGRAM_MAX_RETRY_WAIT_MS: '10' });
    await assert.rejects(send(env, 8102, 'hello'), (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.retryAfter, 1);
      return true;
    });
    assert.equal(calls.length, 1, 'a retry_after longer than the wait budget is not retried early');
  } finally {
    restoreFetch();
  }
});

test('answerCallback swallows exhausted 429 failures instead of retrying forever', async () => {
  const calls = [];
  installFetch([
    errorResponse(429, 'Too Many Requests'),
    errorResponse(429, 'Too Many Requests'),
  ], calls);

  try {
    const env = ENV(null, { TELEGRAM_RATE_LIMIT_FALLBACK_MS: '5' });
    const result = await answerCallback(env, 'callback-id', 'ok');
    assert.equal(result, null);
    assert.equal(calls.length, 2);
  } finally {
    restoreFetch();
  }
});
