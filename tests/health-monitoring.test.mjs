// Health monitoring: authenticated, data-only, safe under degraded schemas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { healthReport } from '../src/health.js';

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
      return await Promise.all(statements.map((statement) => statement.run()));
    } finally {
      this.sqlite.exec('COMMIT');
    }
  }
}

const SCHEMA = `
  CREATE TABLE games (
    chat_id INTEGER PRIMARY KEY, status TEXT NOT NULL,
    turn_user INTEGER NOT NULL DEFAULT 0, session_id TEXT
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
  CREATE TABLE combat_actions (
    operation_id TEXT PRIMARY KEY, chat_id INTEGER, actor_id INTEGER, action_type TEXT,
    completed INTEGER DEFAULT 0, turn_claim INTEGER DEFAULT 0
  );
  CREATE TABLE processed_updates (
    update_id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'done', reserved_at TEXT
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT (datetime('now')),
    chat_id INTEGER DEFAULT 0, user_id INTEGER DEFAULT 0, kind TEXT,
    tg_msg_id INTEGER, text TEXT, data TEXT
  );
  CREATE TABLE character_selection_requests (
    request_id TEXT PRIMARY KEY, chat_id INTEGER, user_id INTEGER, session_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE TABLE rate_limits (bucket_key TEXT PRIMARY KEY, window_start INTEGER, count INTEGER);
`;

function envWith(DB, extra = {}) {
  return { DB, ...extra };
}

test('health report includes worker, D1, subsystem, recent-error and recovery state', async () => {
  const DB = new SQLiteD1(SCHEMA);
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user,session_id) VALUES
      (1,'active',1,'s1'),
      (2,'ended',0,'s2'),
      (3,'active',99,'s3');
    INSERT INTO players(chat_id,user_id,alive,departed) VALUES
      (1,1,1,0),(1,2,1,0),
      (2,1,1,0),
      (3,99,1,1);
    INSERT INTO pending(chat_id,attacker_id,target_id,dmg,tech) VALUES(1,1,999,10,'punch');
    INSERT INTO battle_turn_ui(chat_id,turn_user) VALUES(1,2);
    INSERT INTO combat_actions(operation_id,chat_id,actor_id,action_type,turn_claim)
      VALUES('old-claim',2,1,'attack',1);
    INSERT INTO processed_updates(update_id,status,reserved_at)
      VALUES(10,'processing',datetime('now','-1 hour'));
    INSERT INTO logs(kind,text) VALUES('error','request failed for bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw');
  `);

  const report = await healthReport(envWith(DB));

  assert.equal(report.ok, true);
  assert.equal(report.worker_available, true);
  assert.equal(report.worker.available, true);
  assert.equal(report.db, true);
  assert.equal(typeof report.db_latency_ms, 'number');
  assert.equal(report.active_games, 2);
  assert.equal(report.stuck_turns, 1);
  assert.equal(report.pending_defenses, 1);
  assert.equal(report.processing_updates, 1);
  assert.equal(report.recent_errors_15m, 1);

  assert.equal(report.subsystems.database, 'ok');
  assert.equal(report.subsystems.gameplay, 'ok');
  assert.equal(report.subsystems.combat, 'ok');
  assert.equal(report.subsystems.update_reservations, 'ok');
  assert.equal(report.subsystems.logging, 'ok');
  assert.equal(report.subsystems.rate_limit, 'ok');
  assert.equal(report.subsystems.selection, 'ok');

  assert.equal(report.pending_recovery.stuck_games, 1);
  assert.equal(report.pending_recovery.active_games_without_eligible_players, 1);
  assert.equal(report.pending_recovery.stale_pending_defenses, 1);
  assert.equal(report.pending_recovery.stale_turn_prompts, 1);
  assert.equal(report.pending_recovery.orphaned_turn_claims, 1);
  assert.equal(report.pending_recovery.processing_updates, 1);
  assert.equal(report.pending_recovery.stale_processing_updates, 1);

  assert.equal(report.warnings.includes('stuck_turns_detected'), true);
  assert.equal(report.warnings.includes('stale_pending_defenses_detected'), true);
  assert.equal(report.warnings.includes('orphaned_turn_claims_detected'), true);
  assert.equal(report.warnings.includes('stale_processing_updates_present'), true);

  assert.equal(report.last_error.message.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false);
  assert.equal(JSON.stringify(report).includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false);
});

test('optional pre-migration tables degrade the report without hiding worker health', async () => {
  const DB = new SQLiteD1(SCHEMA.replace(
    'CREATE TABLE rate_limits (bucket_key TEXT PRIMARY KEY, window_start INTEGER, count INTEGER);',
    ''
  ));
  DB.sqlite.exec(`
    INSERT INTO games(chat_id,status,turn_user) VALUES(1,'lobby',0);
  `);

  const report = await healthReport(envWith(DB));
  assert.equal(report.ok, true);
  assert.equal(report.subsystems.rate_limit, 'degraded');
  assert.equal(report.warnings.includes('rate_limit_unavailable'), true);
});

test('a database outage returns a non-ok report without leaking internals', async () => {
  const DB = {
    prepare() {
      throw new Error('D1_ERROR: internal detail');
    },
  };
  const report = await healthReport(envWith(DB, { BOT_TOKEN: 'must-not-appear' }));

  assert.equal(report.ok, false);
  assert.equal(report.db, false);
  assert.equal(report.subsystems.database, 'unavailable');
  assert.equal(report.worker_available, true);
  assert.equal(report.last_error.message, 'D1_ERROR: internal detail');
  assert.equal(JSON.stringify(report).includes('must-not-appear'), false);
});
