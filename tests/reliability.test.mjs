// Reliability coverage: shared rate limiting, departed players, prompt
// ownership, Telegram retry/fallback, recovery and the additive migration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { consumeRateLimit } from '../src/rate-limit.js';
import { send, sendKeyboard, editMessage, isTelegramDeliveryError } from '../src/telegram.js';
import {
  alivePlayers,
  markPlayerDeparted,
  clearUnavailablePendingDefenses,
  advanceTurn,
} from '../src/game/engine.js';
import { sendTurnPrompt } from '../src/game/ui/prompts.js';
import { refreshBattlePanel } from '../src/game/ui/panel.js';
import { chars } from '../src/commands/players.js';
import { recover, buff } from '../src/commands/admin.js';
import { handleMemberDeparture, nodefend } from '../src/commands/combat.js';
import { parsePositiveId } from '../src/util.js';
import { healthReport } from '../src/health.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

const BASE_SCHEMA = `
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
  CREATE TABLE battle_turn_ui (chat_id INTEGER PRIMARY KEY, turn_user INTEGER NOT NULL);
  CREATE TABLE battle_ui (chat_id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL);
  CREATE TABLE bot_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, message_id INTEGER, kind TEXT);
  CREATE TABLE combat_actions (
    operation_id TEXT PRIMARY KEY, chat_id INTEGER, actor_id INTEGER,
    action_type TEXT, completed INTEGER DEFAULT 0, turn_claim INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')),
    chat_id INTEGER DEFAULT 0, user_id INTEGER DEFAULT 0, kind TEXT,
    tg_msg_id INTEGER, text TEXT, data TEXT
  );
  CREATE TABLE processed_updates (
    update_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'done', reserved_at TEXT
  );
  CREATE TABLE character_selection_requests (
    request_id TEXT PRIMARY KEY, chat_id INTEGER, user_id INTEGER, session_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
  );
`;

function telegramBody(call) {
  try {
    return JSON.parse(call.options.body);
  } catch {
    return null;
  }
}

function installFetch(responses, calls) {
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options, body: options?.body });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch call to ${url}`);
    return next;
  };
}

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

function restoreFetch() {
  delete globalThis.fetch;
}

// Departure handling sends the result and may then refresh the panel/prompt.
// Every Telegram call is a non-state-changing success for these DB assertions.
function installAlwaysOkFetch() {
  let messageId = 500;
  globalThis.fetch = async () => okResponse(messageId++);
}

const ENV = (DB) => ({
  DB,
  BOT_TOKEN: 'test-token',
  BOT_USERNAME: 'anime_test_bot',
  OWNER_IDS: '10',
  TELEGRAM_SEND_INTERVAL_MS: '0',
  TELEGRAM_RETRY_BASE_MS: '1',
  TELEGRAM_MAX_RETRY_WAIT_MS: '50',
});

test('rate limiting is shared per bucket, fixed-window and fails open', async () => {
  const DB = new SQLiteD1(`
    CREATE TABLE rate_limits (
      bucket_key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
    );
  `);
  const env = { DB };

  for (let index = 0; index < 20; index += 1) {
    const result = await consumeRateLimit(env, 'admin', 'chat:user', { now: 1000 });
    assert.equal(result.allowed, true, `request ${index + 1} should be allowed`);
  }

  const denied = await consumeRateLimit(env, 'admin', 'chat:user', { now: 1001 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 9);
  assert.equal(denied.degraded, false);

  // A different subject in the same category has its own budget.
  const other = await consumeRateLimit(env, 'admin', 'chat:someone-else', { now: 1001 });
  assert.equal(other.allowed, true);

  // The next fixed window resets the counter.
  const nextWindow = await consumeRateLimit(env, 'admin', 'chat:user', { now: 1010 });
  assert.equal(nextWindow.allowed, true);

  // Missing table (migration not applied yet) must not block gameplay.
  const degraded = await consumeRateLimit({ DB: new SQLiteD1() }, 'admin', 'x', { now: 1 });
  assert.equal(degraded.allowed, true);
  assert.equal(degraded.degraded, true);
});

test('a departed player is excluded from turns, targeting and pending defenses without losing state', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,seat,hp,departed) VALUES
      (1,1,0,77,0),(1,2,1,80,0),(1,3,2,90,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,2,1,25,'punch');
  `);

  assert.equal(await markPlayerDeparted({ DB }, 1, 1), true);

  const row = await DB.prepare('SELECT hp,departed,alive FROM players WHERE chat_id=1 AND user_id=1').bind().first();
  assert.equal(row.hp, 77, 'historical HP is preserved');
  assert.equal(row.departed, 1);
  assert.equal(row.alive, 1, 'departure is not death');

  const eligible = await alivePlayers({ DB }, 1);
  assert.deepEqual(eligible.map((p) => p.user_id), [2, 3]);

  assert.equal(await clearUnavailablePendingDefenses({ DB }, 1), 1);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n, 0);

  const next = await advanceTurn({ DB }, 1, 1);
  assert.equal(next.user_id, 2);
});

function departureContext(DB, uid) {
  return {
    env: ENV(DB),
    chat: 1,
    uid,
    uname: `user-${uid}`,
    msgId: 1,
    private: false,
    interactive: false,
    refreshAfter: false,
  };
}

test('a departing turn owner advances the turn when no defenses remain', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0);
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,1);
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const leaver = await DB.prepare(
      'SELECT hp,alive,departed FROM players WHERE chat_id=1 AND user_id=1'
    ).bind().first();
    assert.equal(leaver.hp, 77, 'historical HP is preserved');
    assert.equal(leaver.alive, 1, 'departure is not death');
    assert.equal(leaver.departed, 1);

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 2, 'the next eligible player owns the turn');
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('a departing turn owner does not advance while another player still has pending defenses', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,3,2,25,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,201,'def:2');
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 1, 'the turn waits for the outstanding defense');
    assert.equal(
      (await DB.prepare('SELECT departed FROM players WHERE chat_id=1 AND user_id=1').bind().first()).departed,
      1
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1 AND target_id=2').bind().first()).n,
      1,
      'another living player keeps their pending defense'
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='def:2'").bind().first()).n,
      1,
      'another living player keeps their defense prompt'
    );
  } finally {
    restoreFetch();
  }
});

test('a non-turn-owner departure leaves the current turn untouched', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0);
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 2), 2), true);

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 1, 'the current turn owner is unchanged');
    assert.equal(
      (await DB.prepare('SELECT departed FROM players WHERE chat_id=1 AND user_id=2').bind().first()).departed,
      1
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('a player departure in the lobby removes them without changing game status or turn', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'lobby',0);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0);
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'lobby', 'lobby departure does not complete the game');
    assert.equal(game.turn_user, 0);
    assert.equal(
      (await DB.prepare('SELECT hp,alive,departed FROM players WHERE chat_id=1 AND user_id=1').bind().first()).departed,
      1
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('a departing player who is the target of pending attacks has those defenses cleared', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0),(1,4,'D',3,60,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES
      (1,1,4,30,'punch'),(1,2,4,20,'kick');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,401,'def:4');
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 4), 4), true);

    assert.equal(
      (await DB.prepare('SELECT departed FROM players WHERE chat_id=1 AND user_id=4').bind().first()).departed,
      1
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0,
      'attacks aimed at the departed player are removed without applying damage'
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='def:4'").bind().first()).n,
      0,
      'the departed target defense prompt is removed'
    );

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 2, 'clearing the last outstanding defense releases the turn');
  } finally {
    restoreFetch();
  }
});

test('departure that leaves a single survivor completes the game and clears combat UI state', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0);
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,1);
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,101,'prompt');
    INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,completed,turn_claim)
      VALUES('turn-claim',1,1,'attack',1,1);
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const game = await DB.prepare('SELECT status FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'ended', 'one surviving player completes the game');
    assert.equal(
      (await DB.prepare('SELECT departed FROM players WHERE chat_id=1 AND user_id=1').bind().first()).departed,
      1
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM battle_turn_ui WHERE chat_id=1').bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='prompt'").bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare("SELECT turn_claim FROM combat_actions WHERE operation_id='turn-claim'").bind().first()).turn_claim,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('departure clears only the leaver share of a multi-target pending attack', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,100,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0),(1,4,'D',3,70,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES
      (1,1,2,30,'aoe'),(1,1,3,30,'aoe');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES
      (1,201,'def:2'),(1,202,'def:3');
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 2), 2), true);

    const pendingRows = await DB.prepare(
      'SELECT target_id FROM pending WHERE chat_id=1 ORDER BY id'
    ).bind().all();
    assert.deepEqual(pendingRows.results.map((row) => row.target_id), [3],
      'the surviving target still has to defend');

    const prompts = await DB.prepare(
      "SELECT kind FROM bot_msgs WHERE chat_id=1 AND kind LIKE 'def:%' ORDER BY kind"
    ).bind().all();
    assert.deepEqual(prompts.results.map((row) => row.kind), ['def:3'],
      'only the departed target prompt is removed');

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 1, 'the turn waits for the remaining defense');
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1 AND target_id=2').bind().first()).n,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('a game completed by the attacker leaving discards in-flight hits without damage', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,1,2,30,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,201,'def:2');
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,1);
    INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,completed,turn_claim)
      VALUES('pending-attack',1,1,'attack',1,1);
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const game = await DB.prepare('SELECT status FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'ended', 'the only remaining player wins');
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0,
      'an ended game cannot keep an unresolved defense'
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='def:2'").bind().first()).n,
      0,
      'the discarded defense prompt is removed'
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM battle_turn_ui WHERE chat_id=1').bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare("SELECT turn_claim FROM combat_actions WHERE operation_id='pending-attack'").bind().first()).turn_claim,
      0
    );
    assert.equal(
      (await DB.prepare('SELECT hp,alive FROM players WHERE chat_id=1 AND user_id=2').bind().first()).hp,
      80,
      'the abandoned hit is not applied as damage'
    );
  } finally {
    restoreFetch();
  }
});

test('a defense completed after the turn owner departed releases the next turn', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0),(1,3,'C',2,90,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,3,2,25,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,201,'def:2');
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);
    assert.equal(
      (await DB.prepare('SELECT turn_user FROM games WHERE chat_id=1').bind().first()).turn_user,
      1,
      'the departed owner still waits for the outstanding defense'
    );

    await nodefend({
      env: ENV(DB),
      chat: 1,
      uid: 2,
      uname: 'B',
      msgId: 2,
      private: false,
      interactive: false,
      refreshAfter: false,
      args: [],
    });

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 2, 'the next eligible player owns the turn after the defense');
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('lobby departure cancels only that player pending character selection', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES(1,'lobby',0,'session-one');
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0);
    INSERT INTO character_selection_requests(request_id,chat_id,user_id,session_id,status) VALUES
      ('r1',1,1,'session-one','pending'),('r2',1,2,'session-one','pending');
  `);
  installAlwaysOkFetch();

  try {
    assert.equal(await handleMemberDeparture(departureContext(DB, 1), 1), true);

    const requests = await DB.prepare(
      'SELECT user_id,status FROM character_selection_requests WHERE chat_id=1 ORDER BY user_id'
    ).bind().all();
    assert.deepEqual(requests.results.map((row) => ({ user_id: row.user_id, status: row.status })), [
      { user_id: 1, status: 'cancelled' },
      { user_id: 2, status: 'pending' },
    ], 'an absent player cannot finish an already-open lobby selection');
    assert.equal(
      (await DB.prepare('SELECT status FROM games WHERE chat_id=1').bind().first()).status,
      'lobby'
    );
  } finally {
    restoreFetch();
  }
});

test('an administrative HP adjustment that completes the game clears pending operations and prompts', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,77,0),(1,2,'B',1,80,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,1,2,30,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,201,'def:2');
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,1);
    INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,completed,turn_claim)
      VALUES('buff-attack',1,1,'attack',1,1);
  `);
  installAlwaysOkFetch();

  try {
    await buff({
      env: ENV(DB),
      chat: 1,
      uid: 10,
      uname: 'admin',
      msgId: 1,
      private: false,
      interactive: false,
      refreshAfter: false,
      args: ['hp', '-100'],
      reply: { id: 2 },
    });

    assert.equal(
      (await DB.prepare('SELECT status FROM games WHERE chat_id=1').bind().first()).status,
      'ended'
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='def:2'").bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM battle_turn_ui WHERE chat_id=1').bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare("SELECT turn_claim FROM combat_actions WHERE operation_id='buff-attack'").bind().first()).turn_claim,
      0
    );
  } finally {
    restoreFetch();
  }
});

test('an administrative HP adjustment that kills a pending target releases the blocked turn', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,100,0),(1,2,'B',1,80,0),(1,3,'C',2,100,0);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,1,2,30,'punch');
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(1,201,'def:2');
  `);
  installAlwaysOkFetch();

  try {
    await buff({
      env: ENV(DB),
      chat: 1,
      uid: 10,
      uname: 'admin',
      msgId: 1,
      private: false,
      interactive: false,
      refreshAfter: false,
      args: ['hp', '-100'],
      reply: { id: 2 },
    });

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active', 'two groups still remain');
    assert.equal(game.turn_user, 3, 'the attacker turn is released and the defeated seatholder is skipped');
    assert.equal(
      (await DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=1').bind().first()).n,
      0,
      'the dead target cannot hold the turn with an unanswerable defense'
    );
    assert.equal(
      (await DB.prepare("SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=1 AND kind='def:2'").bind().first()).n,
      0
    );
    assert.equal(
      (await DB.prepare('SELECT hp,alive FROM players WHERE chat_id=1 AND user_id=3').bind().first()).hp,
      100,
      'an unrelated player is not damaged or skipped over for nothing'
    );
  } finally {
    restoreFetch();
  }
});

test('an administrative HP adjustment that kills the turn owner hands the turn to the next eligible player', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,seat,hp,departed) VALUES
      (1,1,'A',0,100,0),(1,2,'B',1,100,0),(1,3,'C',2,100,0);
  `);
  installAlwaysOkFetch();

  try {
    await buff({
      env: ENV(DB),
      chat: 1,
      uid: 10,
      uname: 'admin',
      msgId: 1,
      private: false,
      interactive: false,
      refreshAfter: false,
      args: ['hp', '-100'],
      reply: { id: 1 },
    });

    const game = await DB.prepare('SELECT status,turn_user FROM games WHERE chat_id=1').bind().first();
    assert.equal(game.status, 'active');
    assert.equal(game.turn_user, 2, 'a dead owner cannot keep the turn');
    assert.equal(
      (await DB.prepare('SELECT alive FROM players WHERE chat_id=1 AND user_id=1').bind().first()).alive,
      0,
      'the adjustment still uses the normal HP/death rule'
    );
  } finally {
    restoreFetch();
  }
});

test('turn prompts have a single tracked owner and the previous prompt is deleted', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec("INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1)");
  const calls = [];
  installFetch([okResponse(11), okResponse(12)], calls);

  try {
    await sendTurnPrompt(ENV(DB), 1, { user_id: 1, name: 'A', char_key: 'yuji' });
    const first = await DB.prepare("SELECT message_id FROM bot_msgs WHERE chat_id=1 AND kind='prompt'").bind().all();
    assert.equal(first.results.length, 1);
    assert.equal(first.results[0].message_id, 11);

    await sendTurnPrompt(ENV(DB), 1, { user_id: 1, name: 'A', char_key: 'yuji' });
    const second = await DB.prepare("SELECT message_id FROM bot_msgs WHERE chat_id=1 AND kind='prompt'").bind().all();
    assert.equal(second.results.length, 1, 'only one turn prompt row remains');
    assert.equal(second.results[0].message_id, 12);

    const deletion = calls.find((call) => call.url.endsWith('/deleteMessage'));
    assert.ok(deletion, 'the previous prompt is deleted from Telegram');
    assert.equal(telegramBody(deletion).message_id, 11);
  } finally {
    restoreFetch();
  }
});

test('a failed prompt deletion is non-fatal and the new prompt stays the only tracked one', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  const calls = [];
  installFetch([
    okResponse(11),
    okResponse(12),
    errorResponse(400, 'Bad Request: message to delete not found'),
  ], calls);

  try {
    await sendTurnPrompt(ENV(DB), 1, { user_id: 1, name: 'A', char_key: 'yuji' });
    await sendTurnPrompt(ENV(DB), 1, { user_id: 1, name: 'A', char_key: 'yuji' });

    const tracked = await DB.prepare(
      "SELECT message_id FROM bot_msgs WHERE chat_id=1 AND kind='prompt'"
    ).bind().all();
    assert.deepEqual(tracked.results.map((row) => row.message_id), [12]);

    const deletion = calls.find((call) => call.url.endsWith('/deleteMessage'));
    assert.ok(deletion, 'cleanup still attempted to delete the old prompt');
    assert.equal(telegramBody(deletion).message_id, 11);
  } finally {
    restoreFetch();
  }
});

test('refreshBattlePanel sends only one prompt per turn even when refreshed twice', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',1);
    INSERT INTO players(chat_id,user_id,name,char_key,seat) VALUES
      (1,1,'A','yuji',0),(1,2,'B','yuji',1);
  `);
  const calls = [];
  installFetch([okResponse(41), okResponse(42), okResponse(43)], calls);

  try {
    const env = ENV(DB);
    await refreshBattlePanel(env, 1);
    await refreshBattlePanel(env, 1);

    assert.equal(
      calls.filter((call) => call.url.endsWith('/sendMessage')).length,
      1,
      'a second refresh for the same turn must not send another prompt'
    );

    await DB.prepare('UPDATE games SET turn_user=2 WHERE chat_id=1').bind().run();
    await refreshBattlePanel(env, 1);

    const sends = calls.filter((call) => call.url.endsWith('/sendMessage'));
    assert.equal(sends.length, 2, 'the next turn gets exactly one new prompt');

    const deletion = calls.find((call) => call.url.endsWith('/deleteMessage'));
    assert.ok(deletion, 'the previous turn prompt is deleted');
    assert.equal(telegramBody(deletion).message_id, 41);

    const tracked = await DB.prepare(
      "SELECT message_id FROM bot_msgs WHERE chat_id=1 AND kind='prompt'"
    ).bind().all();
    assert.deepEqual(tracked.results.map((row) => row.message_id), [42]);
  } finally {
    restoreFetch();
  }
});

test('Telegram 429 never retries earlier than retry_after and is marked as a delivery error', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  const calls = [];
  installFetch([errorResponse(429, 'Too Many Requests: retry after 1', { retry_after: 1 })], calls);

  try {
    await assert.rejects(send(ENV(DB), 1, 'hello'), (error) => {
      assert.equal(isTelegramDeliveryError(error), true);
      assert.equal(error.status, 429);
      assert.equal(error.retryAfter, 1);
      return true;
    });
    assert.equal(calls.length, 1, 'no retry before the requested delay');
  } finally {
    restoreFetch();
  }
});

test('transient Telegram failures retry with bounded backoff', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  const calls = [];
  installFetch([errorResponse(500, 'Internal Server Error'), okResponse(7)], calls);

  try {
    const result = await send(ENV(DB), 2, 'hello');
    assert.equal(result.result.message_id, 7);
    assert.equal(calls.length, 2);
  } finally {
    restoreFetch();
  }
});

test('HTML parse failures fall back to plain text for keyboards and edits', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  const calls = [];
  installFetch([
    errorResponse(400, "Bad Request: can't parse entities: Unsupported start tag"),
    okResponse(21),
    errorResponse(400, "Bad Request: can't parse entities: Unsupported start tag"),
    okResponse(22),
  ], calls);

  try {
    const env = ENV(DB);
    await sendKeyboard(env, 3, '<b>hello</b>', { inline_keyboard: [] });
    const keyboardRetry = telegramBody(calls[1]);
    assert.equal(keyboardRetry.parse_mode, undefined);
    assert.equal(keyboardRetry.text, 'hello');

    await editMessage(env, 3, 5, '<b>edited</b>', { inline_keyboard: [] });
    const editRetry = telegramBody(calls[3]);
    assert.equal(editRetry.parse_mode, undefined);
    assert.equal(editRetry.text, 'edited');
  } finally {
    restoreFetch();
  }
});

function seedRecoverableGame() {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(9,'active',1);
    INSERT INTO players(chat_id,user_id,seat,hp,departed) VALUES
      (9,1,0,50,1),(9,2,1,90,0),(9,3,2,90,0),(9,4,3,40,1);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES
      (9,2,4,15,'punch'),(9,2,1,10,'punch');
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(9,1);
    INSERT INTO bot_msgs(chat_id,message_id,kind) VALUES(9,100,'prompt');
  `);
  return DB;
}

test('/recover diagnoses without changes and only repairs after confirm', async () => {
  const env = ENV(seedRecoverableGame());
  const messages = [];
  globalThis.fetch = async (url, options) => {
    const body = telegramBody({ options });
    if (String(url).endsWith('/sendMessage')) messages.push(body?.text || '');
    return okResponse(200 + messages.length);
  };

  const baseCtx = {
    env,
    chat: 9,
    uid: 10,
    uname: 'admin',
    private: false,
    msgId: 1,
    args: [],
  };

  try {
    await recover(baseCtx);

    assert.equal((await env.DB.prepare('SELECT turn_user FROM games WHERE chat_id=9').bind().first()).turn_user, 1);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM pending WHERE chat_id=9').bind().first()).n, 2);
    assert.ok(messages.some((text) => text.includes('گزارش عیب‌یابی')));

    await recover({ ...baseCtx, args: ['confirm'] });

    assert.equal((await env.DB.prepare('SELECT turn_user FROM games WHERE chat_id=9').bind().first()).turn_user, 2);
    const leftover = await env.DB.prepare(
      'SELECT target_id FROM pending WHERE chat_id=9 ORDER BY id'
    ).bind().all();
    assert.deepEqual(leftover.results, [], 'only defenses for ineligible targets are removed');
    const turnUi = await env.DB.prepare(
      'SELECT turn_user FROM battle_turn_ui WHERE chat_id=9'
    ).bind().first();
    assert.equal(turnUi.turn_user, 2, 'the stale prompt marker is replaced for the new turn owner');
    assert.equal((await env.DB.prepare('SELECT departed FROM players WHERE chat_id=9 AND user_id=4').bind().first()).departed, 1,
      'departed players keep their historical row');
  } finally {
    restoreFetch();
  }
});

test('/chars responds in groups instead of silently doing nothing', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  const calls = [];
  installFetch([okResponse(31)], calls);
  try {
    await chars({ env: ENV(DB), chat: -100, uid: 5, private: false, msgId: 3, args: [] });
    assert.equal(calls.length, 1);
    assert.match(telegramBody(calls[0]).text, /کاراکترها/);
  } finally {
    restoreFetch();
  }
});

test('report identifiers require a strict positive integer', () => {
  assert.equal(parsePositiveId('3'), 3);
  assert.equal(parsePositiveId(' 42 '), 42);
  for (const invalid of ['3abc', '3.9', '0', '-1', '', 'NaN', '1e3', null]) {
    assert.equal(parsePositiveId(invalid), null, `rejects ${String(invalid)}`);
  }
});

test('migration 0004 is additive, preserves rows and enforces one pending request', async () => {
  const DB = new SQLiteD1(`
    CREATE TABLE players (
      chat_id INTEGER, user_id INTEGER, hp INTEGER, alive INTEGER DEFAULT 1,
      PRIMARY KEY(chat_id,user_id)
    );
    CREATE TABLE processed_updates (update_id INTEGER PRIMARY KEY);
    CREATE TABLE character_selection_requests (
      request_id TEXT PRIMARY KEY, chat_id INTEGER, user_id INTEGER,
      session_id TEXT, status TEXT NOT NULL DEFAULT 'pending'
    );
    INSERT INTO players(chat_id,user_id,hp) VALUES(1,1,123);
    INSERT INTO processed_updates(update_id) VALUES(7);
    INSERT INTO character_selection_requests(request_id,chat_id,user_id,session_id,status)
      VALUES('a',1,2,'s','pending'),('b',1,2,'s','pending');
  `);

  DB.exec(await readFile(resolve(ROOT, 'migrations/0004_reliability.sql'), 'utf8'));

  const columns = DB.sqlite.prepare('PRAGMA table_info(players)').all().map((row) => row.name);
  assert.ok(columns.includes('departed'));
  assert.equal(DB.sqlite.prepare('SELECT hp,departed FROM players WHERE user_id=1').get().hp, 123);
  assert.equal(DB.sqlite.prepare('SELECT departed FROM players WHERE user_id=1').get().departed, 0);

  const updateColumns = DB.sqlite.prepare('PRAGMA table_info(processed_updates)').all().map((row) => row.name);
  assert.ok(updateColumns.includes('status'));
  assert.equal(DB.sqlite.prepare('SELECT status FROM processed_updates WHERE update_id=7').get().status, 'done');

  const pending = DB.sqlite.prepare(
    "SELECT request_id FROM character_selection_requests WHERE status='pending'"
  ).all();
  assert.equal(pending.length, 1, 'duplicate pending requests collapse to the newest');

  assert.throws(() => {
    DB.sqlite.prepare(
      "INSERT INTO character_selection_requests(request_id,chat_id,user_id,session_id,status) VALUES('c',1,2,'s','pending')"
    ).run();
  }, /UNIQUE|constraint/i);
});

test('health report is data-only and the endpoint requires HEALTH_TOKEN', async () => {
  const DB = new SQLiteD1(BASE_SCHEMA);
  DB.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'active',99);
    INSERT INTO players(chat_id,user_id,alive,departed) VALUES(1,99,1,0);
  `);

  const report = await healthReport({ DB });
  assert.equal(report.ok, true);
  assert.equal(report.db, true);
  assert.equal(report.active_games, 1);
  assert.equal(report.stuck_turns, 0);
  assert.equal(JSON.stringify(report).includes('test-token'), false);

  const worker = (await import('../src/index.js')).default;
  const forbidden = await worker.fetch(new Request('https://example.com/health'), { DB, HEALTH_TOKEN: 'secret' });
  assert.equal(forbidden.status, 403);

  const ok = await worker.fetch(new Request('https://example.com/health', {
    headers: { authorization: 'Bearer secret' },
  }), { DB, HEALTH_TOKEN: 'secret' });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
});
