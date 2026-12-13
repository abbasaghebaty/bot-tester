// Minimal authenticated health report for operational monitoring.
// Never includes tokens, message text from players or unauthenticated data.
// Error strings are redacted/truncated; health is only served with HEALTH_TOKEN.
import { first } from './db.js';
import { cut } from './log.js';
import { errorSummary, redactSensitive } from './observability.js';

const CRITICAL_SUBSYSTEMS = Object.freeze(['database', 'gameplay', 'combat', 'update_reservations']);

function warn(report, code) {
  if (!report.warnings.includes(code)) report.warnings.push(code);
}

async function count(env, sql, ...args) {
  const row = await first(env.DB, sql, ...args);
  return Number(row?.n || 0);
}

export async function healthReport(env) {
  const started = Date.now();
  const report = {
    ok: false,
    checked_at: new Date().toISOString(),
    worker_available: true,
    worker: { available: true },
    db: false,
    db_latency_ms: null,
    active_games: null,
    stuck_turns: null,
    pending_defenses: null,
    processing_updates: null,
    recent_errors_15m: null,
    last_error: null,
    subsystems: {
      database: 'unavailable',
      gameplay: 'unknown',
      combat: 'unknown',
      update_reservations: 'unknown',
      logging: 'unknown',
      rate_limit: 'unknown',
      selection: 'unknown',
    },
    pending_recovery: {
      stuck_games: null,
      active_games_without_eligible_players: null,
      stale_pending_defenses: null,
      stale_turn_prompts: null,
      orphaned_turn_claims: null,
      processing_updates: null,
      stale_processing_updates: null,
    },
    warnings: [],
  };

  try {
    await first(env.DB, 'SELECT 1 AS ok');
    report.db = true;
    report.subsystems.database = 'ok';
    report.db_latency_ms = Math.max(0, Date.now() - started);
  } catch (error) {
    warn(report, 'db_unavailable');
    report.last_error = errorSummary(error);
    return report;
  }

  let gameplayDegraded = false;

  try {
    report.active_games = await count(env, "SELECT COUNT(*) AS n FROM games WHERE status='active'");
    report.subsystems.gameplay = 'ok';
  } catch {
    report.subsystems.gameplay = 'unavailable';
    warn(report, 'games_query_failed');
  }

  if (report.subsystems.gameplay === 'ok') {
    try {
      report.stuck_turns = await count(env,
        `SELECT COUNT(*) AS n FROM games g
         WHERE g.status='active'
           AND NOT EXISTS (
             SELECT 1 FROM players p
             WHERE p.chat_id=g.chat_id AND p.user_id=g.turn_user
               AND p.alive=1 AND p.departed=0
           )`);
      report.pending_recovery.stuck_games = report.stuck_turns;
      if (report.stuck_turns > 0) warn(report, 'stuck_turns_detected');
    } catch {
      gameplayDegraded = true;
      warn(report, 'turn_health_query_failed');
    }

    try {
      report.pending_recovery.active_games_without_eligible_players = await count(env,
        `SELECT COUNT(*) AS n FROM games g
         WHERE g.status='active'
           AND NOT EXISTS (
             SELECT 1 FROM players p
             WHERE p.chat_id=g.chat_id AND p.alive=1 AND p.departed=0
           )`);
      if (report.pending_recovery.active_games_without_eligible_players > 0) {
        warn(report, 'active_games_without_eligible_players');
      }
    } catch {
      gameplayDegraded = true;
      warn(report, 'eligible_players_query_failed');
    }
  }

  if (gameplayDegraded && report.subsystems.gameplay === 'ok') {
    report.subsystems.gameplay = 'degraded';
  }

  try {
    report.pending_defenses = await count(env, 'SELECT COUNT(*) AS n FROM pending');
  } catch {
    warn(report, 'pending_query_failed');
  }

  try {
    report.pending_recovery.stale_pending_defenses = await count(env,
      `SELECT COUNT(*) AS n FROM pending p
       LEFT JOIN players t
         ON t.chat_id=p.chat_id AND t.user_id=p.target_id AND t.alive=1 AND t.departed=0
       WHERE t.user_id IS NULL`);
    if (report.pending_recovery.stale_pending_defenses > 0) {
      warn(report, 'stale_pending_defenses_detected');
    }
  } catch {
    warn(report, 'stale_pending_query_failed');
  }

  try {
    report.pending_recovery.stale_turn_prompts = await count(env,
      `SELECT COUNT(*) AS n FROM battle_turn_ui u
       LEFT JOIN games g ON g.chat_id=u.chat_id
       WHERE g.chat_id IS NULL OR g.status<>'active' OR u.turn_user<>g.turn_user`);
    if (report.pending_recovery.stale_turn_prompts > 0) {
      warn(report, 'stale_turn_prompts_detected');
    }
  } catch {
    warn(report, 'turn_ui_health_query_failed');
  }

  try {
    report.pending_recovery.orphaned_turn_claims = await count(env,
      `SELECT COUNT(*) AS n FROM combat_actions c
       LEFT JOIN games g ON g.chat_id=c.chat_id
       WHERE c.turn_claim=1 AND (g.chat_id IS NULL OR g.status<>'active')`);
    report.subsystems.combat = 'ok';
    if (report.pending_recovery.orphaned_turn_claims > 0) {
      warn(report, 'orphaned_turn_claims_detected');
    }
  } catch {
    report.subsystems.combat = 'unavailable';
    warn(report, 'combat_health_query_failed');
  }

  try {
    report.processing_updates = await count(env,
      "SELECT COUNT(*) AS n FROM processed_updates WHERE status='processing'");
    report.pending_recovery.processing_updates = report.processing_updates;
    report.subsystems.update_reservations = 'ok';
    if (report.processing_updates > 0) warn(report, 'unfinished_updates_present');

    try {
      report.pending_recovery.stale_processing_updates = await count(env,
        `SELECT COUNT(*) AS n FROM processed_updates
         WHERE status='processing' AND reserved_at IS NOT NULL
           AND reserved_at < datetime('now','-15 minutes')`);
      if (report.pending_recovery.stale_processing_updates > 0) {
        warn(report, 'stale_processing_updates_present');
      }
    } catch {
      // Partially migrated table: status exists but reserved_at does not.
      report.pending_recovery.stale_processing_updates = null;
      report.subsystems.update_reservations = 'degraded';
      warn(report, 'stale_processing_query_failed');
    }
  } catch {
    // Legacy processed_updates has only update_id. Deduplication still works,
    // but there is no explicit processing/done status to inspect.
    try {
      await first(env.DB, 'SELECT COUNT(*) AS n FROM processed_updates');
      report.subsystems.update_reservations = 'degraded';
      warn(report, 'update_status_unavailable');
    } catch {
      report.subsystems.update_reservations = 'unavailable';
      warn(report, 'updates_query_failed');
    }
  }

  try {
    const row = await first(env.DB,
      "SELECT ts,text FROM logs WHERE kind='error' ORDER BY id DESC LIMIT 1");
    if (row) {
      report.last_error = {
        ts: row.ts,
        message: cut(redactSensitive(row.text), 200),
      };
    }
    report.recent_errors_15m = await count(env,
      "SELECT COUNT(*) AS n FROM logs WHERE kind='error' AND ts >= datetime('now','-15 minutes')");
    report.subsystems.logging = 'ok';
  } catch {
    report.subsystems.logging = 'degraded';
    warn(report, 'logs_unavailable');
  }

  try {
    await count(env, 'SELECT COUNT(*) AS n FROM rate_limits');
    report.subsystems.rate_limit = 'ok';
  } catch {
    report.subsystems.rate_limit = 'degraded';
    warn(report, 'rate_limit_unavailable');
  }

  try {
    await count(env, "SELECT COUNT(*) AS n FROM character_selection_requests WHERE status='pending'");
    report.subsystems.selection = 'ok';
  } catch {
    report.subsystems.selection = 'degraded';
    warn(report, 'selection_unavailable');
  }

  const criticalUnavailable = CRITICAL_SUBSYSTEMS
    .filter((name) => report.subsystems[name] === 'unavailable');
  report.ok = report.db && criticalUnavailable.length === 0;
  if (!report.ok) warn(report, 'critical_subsystem_unavailable');

  return report;
}
