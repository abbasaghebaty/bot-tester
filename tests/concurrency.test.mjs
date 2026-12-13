// Concurrency coverage for the gameplay and lifecycle paths.
//
// The adapter below deliberately yields between ordinary statements (like a
// real D1 round-trip) while executing `batch` atomically and serially (like a
// real D1 batch). Overlapping calls therefore interleave their pre-reads, which
// is exactly where read-modify-write races live. The lifecycle tests inject a
// competing operation after a read to reproduce a stale-state interleaving.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  commitAttack,
  commitSelfDamage,
  resolvePendingDefense,
  advanceTurn,
} from '../src/game/engine.js';
import { newgame, endgame, begin, recover } from '../src/commands/admin.js';
import { handleMemberDeparture } from '../src/commands/combat.js';
import { completeCharacterSelection } from '../src/game/selection/requests.js';
import { getCharacterByKey } from '../src/data/registry/characters.js';

const later = () => new Promise((resolve) => setImmediate(resolve));

class AsyncD1 {
  constructor(schema) {
    this.sqlite = new DatabaseSync(':memory:');
    if (schema) this.sqlite.exec(schema);
    this.hooks = [];
    this.batchCount = 0;
  }

  // Run `fn` once, after the first matching SELECT has produced its result.
  afterSelect(needle, fn) {
    this.hooks.push({ needle, fn, fired: false });
  }

  async fire(sql, args, result) {
    for (const hook of this.hooks) {
      if (hook.fired || !sql.includes(hook.needle)) continue;
      hook.fired = true;
      await hook.fn({ sql, args, result });
    }
  }

  prepare(sql) {
    const db = this.sqlite;
    const owner = this;
    const meta = (result) => ({
      changes: Number(result.changes || 0),
      last_row_id: Number(result.lastInsertRowid || 0),
    });
    return {
      bind: (...args) => ({
        // Used only inside batch(): no yield, so the transaction is atomic.
        _syncRun() {
          return { meta: meta(db.prepare(sql).run(...args)) };
        },
        async run() {
          await later();
          return { meta: meta(db.prepare(sql).run(...args)) };
        },
        async first() {
          await later();
          const row = db.prepare(sql).get(...args) ?? null;
          await owner.fire(sql, args, row);
          return row;
        },
        async all() {
          await later();
          const rows = db.prepare(sql).all(...args);
          await owner.fire(sql, args, rows);
          return { results: rows };
        },
      }),
    };
  }

  async batch(statements) {
    // A D1 batch is one serialized transaction; nothing can interleave inside.
    this.batchCount += 1;
    this.sqlite.exec('BEGIN');
    try {
      const results = statements.map((statement) => statement._syncRun());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  raw(sql, ...args) {
    return this.sqlite.prepare(sql).get(...args) || null;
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
  CREATE TABLE pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL,
    attacker_id INTEGER NOT NULL, target_id INTEGER NOT NULL,
    dmg INTEGER NOT NULL, tech TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE combat_actions (
    operation_id TEXT PRIMARY KEY, chat_id INTEGER, actor_id INTEGER,
    action_type TEXT, completed INTEGER DEFAULT 0, turn_claim INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX idx_combat_actions_active_turn
    ON combat_actions(chat_id) WHERE turn_claim=1;
  CREATE TABLE character_selection_requests (
    request_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL, private_chat_id INTEGER NOT NULL,
    user_name TEXT NOT NULL DEFAULT 'player',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending','completed','cancelled','expired')),
    search_query TEXT NOT NULL DEFAULT '', selected_char_key TEXT,
    prompt_message_id INTEGER, created_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL, completed_at TEXT
  );
  CREATE TABLE battle_ui (chat_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);
  CREATE TABLE battle_turn_ui (chat_id INTEGER PRIMARY KEY, turn_user INTEGER NOT NULL);
  CREATE TABLE bot_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, message_id INTEGER, kind TEXT);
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
  OWNER_IDS: '1',
  TELEGRAM_SEND_INTERVAL_MS: '0',
  TELEGRAM_RETRY_BASE_MS: '1',
  TELEGRAM_MAX_RETRY_WAIT_MS: '10',
});

function installFetch() {
  const calls = [];
  let messageId = 1000;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: messageId++ } }),
    };
  };
  return calls;
}

function restoreFetch() {
  delete globalThis.fetch;
}

function seedCombat(DB, { pending = [] } = {}) {
  DB.sqlite.exec(`
    INSERT INTO players(chat_id,user_id,hp,np,team,seat) VALUES(10,1,100,100,'',1);
    INSERT INTO players(chat_id,user_id,hp,np,team,seat) VALUES(10,2,100,100,'',2);
    INSERT INTO games(chat_id,status,turn_user) VALUES(10,'active',1);
  `);
  for (const row of pending) {
    DB.sqlite.prepare(
      'INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(?,?,?,?,?)'
    ).run(10, row.attacker, row.target, row.dmg, row.tech || 't');
  }
}

const lifecycleCtx = (env, chat = 10, uid = 1) => ({
  env, chat, uid, uname: 'admin', private: false, msgId: 1, args: [],
});

// ---------------------------------------------------------------------------
// Combat: overlapping operations must apply to the database exactly once.
// ---------------------------------------------------------------------------

test('two concurrent deliveries of the same attack apply NP and damage once', async () => {
  const DB = new AsyncD1(SCHEMA);
  seedCombat(DB);
  const attack = {
    chat: 10, actorId: 1, actorTeam: '', cost: 15, damage: 30,
    targetIds: [2], tech: 'direct', operationId: 'update:attack-duplicate',
    undefendable: true,
  };

  const results = await Promise.all([
    commitAttack({ DB }, attack),
    commitAttack({ DB }, attack),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT np FROM players WHERE chat_id=10 AND user_id=1').np, 85);
  assert.equal(DB.raw('SELECT hp FROM players WHERE chat_id=10 AND user_id=2').hp, 70);
  assert.equal(DB.raw('SELECT COUNT(*) AS n FROM pending WHERE chat_id=10').n, 0);
});

test('two concurrent distinct attacks in the same turn cannot both commit', async () => {
  const DB = new AsyncD1(SCHEMA);
  seedCombat(DB);
  const base = {
    chat: 10, actorId: 1, actorTeam: '', cost: 10, damage: 30,
    targetIds: [2], tech: 'direct', undefendable: true,
  };

  const results = await Promise.all([
    commitAttack({ DB }, { ...base, operationId: 'update:race-a' }),
    commitAttack({ DB }, { ...base, operationId: 'update:race-b' }),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT np FROM players WHERE chat_id=10 AND user_id=1').np, 90);
  assert.equal(DB.raw('SELECT hp FROM players WHERE chat_id=10 AND user_id=2').hp, 70);
});

test('two concurrent callbacks for the same defense apply damage and clear pending once', async () => {
  const DB = new AsyncD1(SCHEMA);
  seedCombat(DB, { pending: [
    { attacker: 1, target: 2, dmg: 40, tech: 'a' },
    { attacker: 3, target: 2, dmg: 25, tech: 'b' },
  ] });

  const results = await Promise.all([
    resolvePendingDefense({ DB }, 10, 2, 10, 'callback:defense-duplicate'),
    resolvePendingDefense({ DB }, 10, 2, 10, 'callback:defense-duplicate'),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT hp FROM players WHERE chat_id=10 AND user_id=2').hp, 55);
  assert.equal(DB.raw('SELECT COUNT(*) AS n FROM pending WHERE chat_id=10').n, 0);
});

test('distinct concurrent defence operations still resolve the target only once', async () => {
  const DB = new AsyncD1(SCHEMA);
  seedCombat(DB, { pending: [
    { attacker: 1, target: 2, dmg: 40, tech: 'a' },
    { attacker: 3, target: 2, dmg: 25, tech: 'b' },
  ] });

  const results = await Promise.all([
    resolvePendingDefense({ DB }, 10, 2, 10, 'callback:defense-one'),
    resolvePendingDefense({ DB }, 10, 2, 10, 'callback:defense-two'),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT hp FROM players WHERE chat_id=10 AND user_id=2').hp, 55);
  assert.equal(DB.raw('SELECT COUNT(*) AS n FROM pending WHERE chat_id=10').n, 0);
});

test('concurrent failed-attack self-damage is applied once', async () => {
  const DB = new AsyncD1(SCHEMA);
  seedCombat(DB);

  const results = await Promise.all([
    commitSelfDamage({ DB }, 10, 1, 20, 'update:self-a'),
    commitSelfDamage({ DB }, 10, 1, 20, 'update:self-b'),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT hp FROM players WHERE chat_id=10 AND user_id=1').hp, 80);
});

test('concurrent turn advancement cannot skip a player', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO players(chat_id,user_id,hp,np,seat) VALUES(10,1,100,100,1);
    INSERT INTO players(chat_id,user_id,hp,np,seat) VALUES(10,2,100,100,2);
    INSERT INTO players(chat_id,user_id,hp,np,seat) VALUES(10,3,100,100,3);
    INSERT INTO games(chat_id,status,turn_user) VALUES(10,'active',1);
  `);

  const results = await Promise.all([
    advanceTurn({ DB }, 10, 1),
    advanceTurn({ DB }, 10, 1),
  ]);

  const advanced = results.filter(Boolean);
  assert.equal(advanced.length, 1);
  assert.equal(advanced[0].user_id, 2);
  assert.equal(DB.raw('SELECT turn_user FROM games WHERE chat_id=10').turn_user, 2,
    'the second advancement must not consume the following turn');
});

// ---------------------------------------------------------------------------
// Lifecycle: stale reads must not overwrite a newer game or lobby.
// ---------------------------------------------------------------------------

test('a stale /endgame cannot end a lobby recreated by a concurrent /newgame', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'active',1,'session-old');
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,1,'A',0,100);
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,2,'B',1,100);
  `);
  const calls = installFetch();
  const env = ENV(DB);

  try {
    // Reproduce the interleaving: /endgame reads the active game, then a
    // /newgame replaces the session before /endgame's conditional update.
    DB.afterSelect('SELECT * FROM games', async () => {
      await newgame(lifecycleCtx(env));
    });

    await endgame(lifecycleCtx(env));

    const game = DB.raw('SELECT status,session_id FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby', 'the recreated lobby must stay in the lobby');
    assert.notEqual(game.session_id, 'session-old');
    assert.equal(DB.raw('SELECT COUNT(*) AS n FROM players WHERE chat_id=10').n, 0,
      'the new lobby owns no stale players');
    assert.equal(
      calls.some((call) => /بازی بسته شد/.test(String(call.options?.body || ''))),
      false,
      'the stale /endgame must not report a successful close'
    );
    assert.ok(
      calls.some((call) => /تازه کن/.test(String(call.options?.body || ''))),
      'the stale /endgame reports that the state changed instead of ending it'
    );
  } finally {
    restoreFetch();
  }
});

test('a stale /begin cannot start a lobby recreated by a concurrent /newgame', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'lobby',0,'session-old');
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,1,'A',0,100);
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,2,'B',1,100);
  `);
  installFetch();
  const env = ENV(DB);

  try {
    // /begin reads the lobby and its players, then a /newgame replaces the
    // session before /begin's conditional start.
    DB.afterSelect('FROM players WHERE chat_id=? AND alive=1 AND departed=0 ORDER BY seat, user_id',
      async () => {
        await newgame(lifecycleCtx(env));
      });

    await begin(lifecycleCtx(env));

    const game = DB.raw('SELECT status,turn_user,session_id FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby', 'the stale /begin must not activate the new lobby');
    assert.equal(game.turn_user, 0);
    assert.notEqual(game.session_id, 'session-old');
  } finally {
    restoreFetch();
  }
});

test('/begin cannot give the first turn to a player who left after the roster read', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'lobby',0,'session-live');
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,1,'A',0,100);
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,2,'B',1,100);
    INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,3,'C',2,100);
  `);
  const calls = installFetch();
  const env = ENV(DB);

  try {
    // /begin reads the roster, then the first player leaves before the
    // conditional start transaction runs.
    DB.afterSelect('FROM players WHERE chat_id=? AND alive=1 AND departed=0 ORDER BY seat, user_id',
      async () => {
        await handleMemberDeparture({
          env, chat: 10, uid: 1, uname: 'A', msgId: 1,
          private: false, interactive: false, refreshAfter: false,
        }, 1);
      });

    await begin(lifecycleCtx(env));

    const game = DB.raw('SELECT status,turn_user FROM games WHERE chat_id=10');
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 2, 'the departed player is skipped at write time');
    assert.equal(DB.raw('SELECT departed FROM players WHERE chat_id=10 AND user_id=1').departed, 1);

    const startMessage = calls
      .map((call) => {
        try {
          return JSON.parse(call.options.body);
        } catch {
          return null;
        }
      })
      .find((body) => String(body?.text || '').includes('بازی شروع شد'));
    assert.ok(startMessage, 'the start announcement is sent');
    assert.match(startMessage.text, /id=2/, 'the announcement names the actual first player');
    assert.doesNotMatch(startMessage.text, /id=1/, 'the departed player is not announced as the turn owner');
  } finally {
    restoreFetch();
  }
});

test('/recover confirm aborts repairs when the game changed after diagnosis', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'active',99,'session-old');
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES(10,99,'gone',0,50,1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES(10,2,'live',1,90,0);
  `);
  const calls = installFetch();
  const env = ENV(DB);

  try {
    // The turn-UI probe is the last diagnostic read; replace the game after it.
    DB.afterSelect('SELECT turn_user FROM battle_turn_ui', async () => {
      await newgame(lifecycleCtx(env));
    });

    await recover({ ...lifecycleCtx(env), args: ['confirm'] });

    const game = DB.raw('SELECT status,session_id FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby');
    assert.notEqual(game.session_id, 'session-old');
    assert.ok(
      calls.some((call) => /هم‌زمان تغییر کرد/.test(String(call.options?.body || ''))),
      'the stale repair is refused instead of mutating the newer lobby'
    );
    assert.equal(
      DB.raw("SELECT COUNT(*) AS n FROM logs WHERE text='recover'").n,
      0,
      'no repair audit row is written for an aborted repair'
    );
  } finally {
    restoreFetch();
  }
});

test('two concurrent /newgame calls create one winning lobby and one panel announcement', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'lobby',0,'session-old');
  `);
  const calls = installFetch();
  const env = ENV(DB);

  try {
    // The outer /newgame reads the old session; before it writes, a competing
    // /newgame runs to completion and replaces the session.
    DB.afterSelect('SELECT * FROM games', async () => {
      await newgame(lifecycleCtx(env));
    });

    await newgame(lifecycleCtx(env));

    const game = DB.raw('SELECT status,session_id FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby');
    assert.notEqual(game.session_id, 'session-old');

    const announcements = calls.filter((call) => {
      try {
        return JSON.parse(call.options.body).text?.includes('بازی جدید ساخته شد');
      } catch {
        return false;
      }
    });
    assert.equal(announcements.length, 1,
      'only the winning /newgame publishes the new-game announcement');

    const busy = calls.filter((call) => {
      try {
        return JSON.parse(call.options.body).text?.includes('هم‌زمان');
      } catch {
        return false;
      }
    });
    assert.equal(busy.length, 1,
      'the losing /newgame reports the race instead of performing a second creation');
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// The new conditional guards must still allow ordinary lifecycle operations.
// ---------------------------------------------------------------------------

test('newgame still creates a fresh lobby with a valid selection panel', async () => {
  const DB = new AsyncD1(SCHEMA);
  const calls = installFetch();
  const env = ENV(DB);

  try {
    await newgame(lifecycleCtx(env));

    const game = DB.raw('SELECT status,session_id,selection_expires_at FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby');
    assert.match(game.session_id, /^[a-f0-9]{32}$/);
    assert.ok(game.selection_expires_at);

    const panels = calls.filter((call) => {
      try {
        const body = JSON.parse(call.options.body);
        return body.reply_markup?.inline_keyboard?.[0]?.[0]?.url?.startsWith('https://t.me/');
      } catch {
        return false;
      }
    });
    assert.equal(panels.length, 1, 'exactly one lobby panel is published');
  } finally {
    restoreFetch();
  }
});

test('newgame still replaces a legacy lobby with a NULL session', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec("INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'lobby',0,NULL)");
  installFetch();

  try {
    await newgame(lifecycleCtx(ENV(DB)));
    const game = DB.raw('SELECT status,session_id FROM games WHERE chat_id=10');
    assert.equal(game.status, 'lobby');
    assert.match(game.session_id, /^[a-f0-9]{32}$/,
      'a NULL-session lobby is replaced rather than blocking the optimism check');
  } finally {
    restoreFetch();
  }
});

test('endgame still closes a normal session, including a legacy NULL session', async () => {
  for (const session of ['session-live', null]) {
    const DB = new AsyncD1(SCHEMA);
    DB.sqlite.prepare(`
      INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'active',1,?)
    `).run(session);
    DB.sqlite.exec(`
      INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(10,1,2,10,'t');
      INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,completed,turn_claim)
        VALUES('claim',10,1,'attack',1,1);
    `);
    installFetch();
    try {
      await endgame(lifecycleCtx(ENV(DB)));
      const game = DB.raw('SELECT status FROM games WHERE chat_id=10');
      assert.equal(game.status, 'ended', `session ${String(session)} closes normally`);
      assert.equal(DB.raw('SELECT COUNT(*) AS n FROM pending WHERE chat_id=10').n, 0);
      assert.equal(DB.raw("SELECT turn_claim FROM combat_actions WHERE operation_id='claim'").turn_claim, 0);
    } finally {
      restoreFetch();
    }
  }
});

test('begin still starts a normal lobby, including a legacy NULL session', async () => {
  for (const session of ['session-live', null]) {
    const DB = new AsyncD1(SCHEMA);
    DB.sqlite.prepare(`
      INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(10,'lobby',0,?)
    `).run(session);
    DB.sqlite.exec(`
      INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,1,'A',0,100);
      INSERT INTO players(chat_id,user_id,name,seat,hp) VALUES(10,2,'B',1,100);
    `);
    installFetch();
    try {
      await begin(lifecycleCtx(ENV(DB)));
      const game = DB.raw('SELECT status,turn_user FROM games WHERE chat_id=10');
      assert.equal(game.status, 'active', `session ${String(session)} starts normally`);
      assert.equal(game.turn_user, 1);
    } finally {
      restoreFetch();
    }
  }
});

// ---------------------------------------------------------------------------
// Selection confirmation: a repeated confirmation cannot create two players.
// ---------------------------------------------------------------------------

test('concurrent confirmation of one selection request applies once', async () => {
  const DB = new AsyncD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id,selection_expires_at)
      VALUES(10,'lobby',0,'session-live',datetime('now','+7 days'));
    INSERT INTO character_selection_requests(
      request_id,chat_id,user_id,session_id,private_chat_id,user_name,status,
      selected_char_key,expires_at
    ) VALUES('req-1',10,101,'session-live',101,'Player','pending','yuji',datetime('now','+30 minutes'));
  `);
  const request = {
    request_id: 'req-1', chat_id: 10, user_id: 101, session_id: 'session-live',
    private_chat_id: 101, user_name: 'Player', selected_char_key: 'yuji',
  };
  const yuji = getCharacterByKey('yuji');

  const results = await Promise.all([
    completeCharacterSelection({ DB }, request, yuji),
    completeCharacterSelection({ DB }, request, yuji),
  ]);

  assert.equal(results.filter((result) => result.applied).length, 1);
  assert.equal(DB.raw('SELECT COUNT(*) AS n FROM players WHERE chat_id=10').n, 1);
  assert.equal(DB.raw('SELECT status FROM character_selection_requests WHERE request_id=?', 'req-1').status,
    'completed');
});
