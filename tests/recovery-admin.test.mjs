// Administrative recovery: authorization, confirmation, safe fixes and
// ambiguous-state handling. No gameplay rules are exercised here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { recover } from '../src/commands/admin.js';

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
          return { meta: { changes: Number(result.changes || 0), last_row_id: Number(result.lastInsertRowid || 0) } };
        },
        first: async () => db.prepare(sql).get(...args) || null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
      }),
    };
  }

  async batch(statements) {
    this.sqlite.exec('BEGIN');
    try {
      const out = [];
      for (const statement of statements) out.push(await statement.run());
      this.sqlite.exec('COMMIT');
      return out;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

const SCHEMA = `
  CREATE TABLE games (
    chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL, turn_user INTEGER NOT NULL DEFAULT 0,
    session_id TEXT, selection_token_hash TEXT, selection_expires_at TEXT
  );
  CREATE TABLE players (
    chat_id INTEGER, user_id INTEGER, name TEXT DEFAULT 'p', char_key TEXT DEFAULT 'yuji',
    hp INTEGER DEFAULT 100, max_hp INTEGER DEFAULT 100, np INTEGER DEFAULT 100,
    max_np INTEGER DEFAULT 100, team TEXT DEFAULT '', alive INTEGER DEFAULT 1,
    seat INTEGER DEFAULT 0, poisoned INTEGER DEFAULT 0, drained INTEGER DEFAULT 0,
    last_tech TEXT DEFAULT '', spam INTEGER DEFAULT 0, departed INTEGER DEFAULT 0,
    PRIMARY KEY(chat_id,user_id)
  );
  CREATE TABLE pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, attacker_id INTEGER,
    target_id INTEGER, dmg INTEGER, tech TEXT
  );
  CREATE TABLE battle_turn_ui (chat_id INTEGER PRIMARY KEY, turn_user INTEGER NOT NULL);
  CREATE TABLE battle_ui (chat_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);
  CREATE TABLE bot_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, message_id INTEGER, kind TEXT);
  CREATE TABLE combat_actions (
    operation_id TEXT PRIMARY KEY, chat_id INTEGER, actor_id INTEGER, action_type TEXT,
    completed INTEGER DEFAULT 0, turn_claim INTEGER DEFAULT 0
  );
  CREATE TABLE character_selection_requests (
    request_id TEXT PRIMARY KEY, chat_id INTEGER, user_id INTEGER, session_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')),
    chat_id INTEGER DEFAULT 0, user_id INTEGER DEFAULT 0, kind TEXT,
    tg_msg_id INTEGER, text TEXT, data TEXT
  );
`;

function envWith(DB, extra = {}) {
  return {
    DB,
    BOT_TOKEN: 'test-token',
    BOT_USERNAME: 'anime_test_bot',
    OWNER_IDS: '10',
    ADMIN_IDS: '',
    TELEGRAM_SEND_INTERVAL_MS: '0',
    TELEGRAM_RETRY_BASE_MS: '1',
    TELEGRAM_MAX_RETRY_WAIT_MS: '5',
    ...extra,
  };
}

function installFetch(messages) {
  let id = 500;
  globalThis.fetch = async (url, options) => {
    let body = null;
    try { body = JSON.parse(options?.body); } catch { body = null; }
    if (String(url).endsWith('/sendMessage') && body?.text) messages.push(body.text);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: id++ } }) };
  };
}

function restoreFetch() {
  delete globalThis.fetch;
}

function context(env, extra = {}) {
  return {
    env,
    chat: 1,
    uid: 10,
    uname: 'admin',
    private: false,
    msgId: 1,
    args: [],
    ...extra,
  };
}

test('recovery requires staff authorization even in private chat', async () => {
  const DB = new SQLiteD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'active',1,'s1');
    INSERT INTO players(chat_id,user_id,alive,departed) VALUES(1,1,1,1),(1,2,1,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,2,1,10,'punch');
  `);
  const messages = [];
  installFetch(messages);

  try {
    await recover(context(envWith(DB), { uid: 5, private: true, args: ['confirm'] }));

    assert.ok(messages.some((text) => text.includes('فقط برای مالک ربات و ادمین‌های مجاز')));
    assert.equal((await DB.prepare('SELECT turn_user FROM games WHERE chat_id=1').bind().first()).turn_user, 1);
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n, 1);
    assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM logs WHERE text='recover'").bind().first()).n, 0);
  } finally {
    restoreFetch();
  }
});

test('a stale turn prompt with a valid turn owner is cleared without skipping a turn', async () => {
  const DB = new SQLiteD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'active',2,'s1');
    INSERT INTO players(chat_id,user_id,seat,alive,departed) VALUES
      (1,1,0,1,0),(1,2,1,1,0),(1,3,2,1,0);
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,1);
  `);
  const messages = [];
  installFetch(messages);

  try {
    const env = envWith(DB);

    await recover(context(env));
    assert.equal((await DB.prepare('SELECT turn_user FROM games WHERE chat_id=1').bind().first()).turn_user, 2);
    assert.equal((await DB.prepare('SELECT turn_user FROM battle_turn_ui WHERE chat_id=1').bind().first()).turn_user, 1);
    assert.ok(messages.some((text) => text.includes('گزارش عیب‌یابی')));
    assert.ok(messages.some((text) => text.includes('شاخص پیام نوبت')));

    const check = await DB.prepare(
      "SELECT data FROM logs WHERE kind='event' AND text='recover-check' ORDER BY id DESC LIMIT 1"
    ).bind().first();
    assert.ok(check);
    assert.equal(JSON.parse(check.data).issues.some((issue) => issue.code === 'stale_turn_ui'), true);

    messages.length = 0;
    await recover(context(env, { args: ['confirm'] }));

    assert.equal((await DB.prepare('SELECT turn_user FROM games WHERE chat_id=1').bind().first()).turn_user, 2,
      'a UI-only inconsistency must not advance the turn');
    assert.ok(messages.some((text) => text.includes('نشانگر پیام نوبت پاک شد')));

    const applied = await DB.prepare(
      "SELECT data FROM logs WHERE kind='event' AND text='recover' ORDER BY id DESC LIMIT 1"
    ).bind().first();
    assert.ok(applied);
    assert.equal(JSON.parse(applied.data).turn_advanced, false);
  } finally {
    restoreFetch();
  }
});

test('an ended game has orphan pending, turn claims and selection requests cleaned safely', async () => {
  const DB = new SQLiteD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'ended',2,'s1');
    INSERT INTO players(chat_id,user_id,hp,alive,departed) VALUES(1,1,77,1,0),(1,2,88,1,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,1,2,20,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,901,'def:2');
    INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,completed,turn_claim)
      VALUES('orphan-claim',1,1,'attack',1,1);
    INSERT INTO character_selection_requests(request_id,chat_id,user_id,session_id,status)
      VALUES('req-1',1,3,'s1','pending');
  `);
  const messages = [];
  installFetch(messages);

  try {
    await recover(context(envWith(DB), { args: ['confirm'] }));

    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n, 0);
    assert.equal((await DB.prepare("SELECT turn_claim FROM combat_actions WHERE operation_id='orphan-claim'").bind().first()).turn_claim, 0);
    assert.equal((await DB.prepare("SELECT status FROM character_selection_requests WHERE request_id='req-1'").bind().first()).status, 'cancelled');
    assert.equal((await DB.prepare('SELECT hp FROM players WHERE chat_id=1 AND user_id=1').bind().first()).hp, 77,
      'players and their HP are preserved');
    assert.equal((await DB.prepare('SELECT status FROM games WHERE chat_id=1').bind().first()).status, 'ended');
    assert.ok(messages.some((text) => text.includes('اصلاحات امن اعمال شد')));
  } finally {
    restoreFetch();
  }
});

test('an active game with no eligible players is reported but never auto-fixed', async () => {
  const DB = new SQLiteD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'active',1,'s1');
    INSERT INTO players(chat_id,user_id,hp,alive,departed) VALUES(1,1,50,1,1),(1,2,0,0,0);
  `);
  const messages = [];
  installFetch(messages);

  try {
    await recover(context(envWith(DB), { args: ['confirm'] }));

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 1);
    assert.ok(messages.some((text) => text.includes('هیچ اصلاح خودکار امنی')));
    assert.ok(messages.some((text) => text.includes('هیچ بازیکن زنده و حاضر')));

    const blocked = await DB.prepare(
      "SELECT data FROM logs WHERE kind='event' AND text='recover-blocked' ORDER BY id DESC LIMIT 1"
    ).bind().first();
    assert.ok(blocked);
    assert.equal(JSON.parse(blocked.data).reason, 'no_safe_action');
  } finally {
    restoreFetch();
  }
});

class RacingD1 extends SQLiteD1 {
  constructor(schema) {
    super(schema);
    this.gameReads = 0;
  }

  prepare(sql) {
    const inner = super.prepare(sql);
    if (!/SELECT \* FROM games WHERE chat_id=\?/.test(sql)) return inner;

    return {
      bind: (...args) => {
        const bound = inner.bind(...args);
        return {
          run: bound.run,
          all: bound.all,
          first: async () => {
            this.gameReads += 1;
            if (this.gameReads === 2) {
              // Simulate a concurrent /newgame between diagnosis and repair.
              this.sqlite.prepare(
                "UPDATE games SET session_id='new-session', turn_user=2 WHERE chat_id=?"
              ).run(...args);
            }
            return this.sqlite.prepare(sql).get(...args) || null;
          },
        };
      },
    };
  }
}

test('a concurrent state change blocks destructive recovery', async () => {
  const DB = new RacingD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'active',1,'old-session');
    INSERT INTO players(chat_id,user_id,seat,alive,departed) VALUES
      (1,1,0,1,1),(1,2,1,1,0),(1,3,2,1,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,2,1,10,'punch');
  `);
  const messages = [];
  installFetch(messages);

  try {
    await recover(context(envWith(DB), { args: ['confirm'] }));

    assert.ok(messages.some((text) => text.includes('وضعیت بازی هم‌زمان تغییر کرد')));
    assert.equal((await DB.prepare('SELECT session_id FROM games WHERE chat_id=1').bind().first()).session_id, 'new-session');
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n, 1,
      'stale diagnosis must not delete operations after a replacement');

    const blocked = await DB.prepare(
      "SELECT data FROM logs WHERE kind='event' AND text='recover-blocked' ORDER BY id DESC LIMIT 1"
    ).bind().first();
    assert.ok(blocked);
    assert.equal(JSON.parse(blocked.data).reason, 'concurrent_state_change');
  } finally {
    restoreFetch();
  }
});
