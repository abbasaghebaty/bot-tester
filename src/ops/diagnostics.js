// Read-only diagnosis for administrative recovery.
//
// This module never mutates state. It classifies persisted inconsistencies so
// /recover can show what is provably wrong and apply only the safe subset after
// an explicit confirmation. Ambiguous states are reported but not auto-fixed.
import { all, first } from '../db.js';

export const GAME_STATUSES = Object.freeze(['lobby', 'active', 'ended']);

export const ISSUE = Object.freeze({
  INVALID_GAME_STATUS: 'invalid_game_status',
  ACTIVE_NO_ELIGIBLE_PLAYERS: 'active_no_eligible_players',
  INVALID_TURN_OWNER: 'invalid_turn_owner',
  STALE_PENDING_DEFENSES: 'stale_pending_defenses',
  PENDING_OUTSIDE_ACTIVE_GAME: 'pending_outside_active_game',
  STALE_TURN_UI: 'stale_turn_ui',
  ORPHANED_TURN_CLAIM: 'orphaned_turn_claim',
  PENDING_SELECTION_OUTSIDE_LOBBY: 'pending_selection_outside_lobby',
});

function addIssue(issues, code, { severity = 'warning', recoverable = false, count = 1, detail = null } = {}) {
  issues.push({ code, severity, recoverable, count, ...(detail ? { detail } : {}) });
}

function isEligible(player) {
  return Boolean(player) && Number(player.alive) === 1 && Number(player.departed) === 0;
}

async function optionalCount(env, sql, ...args) {
  try {
    const row = await first(env.DB, sql, ...args);
    return Number(row?.n || 0);
  } catch {
    // Optional tables may predate their migration. Health reports that
    // degradation separately; recovery stays usable for the core state.
    return null;
  }
}

export async function inspectChat(env, chat) {
  const game = await first(env.DB, 'SELECT * FROM games WHERE chat_id=?', chat);
  const players = await all(env.DB,
    `SELECT user_id,name,char_key,hp,max_hp,np,max_np,team,alive,departed,seat
       FROM players WHERE chat_id=? ORDER BY seat,user_id`, chat);
  const pending = await all(env.DB,
    'SELECT id,attacker_id,target_id,dmg,tech FROM pending WHERE chat_id=? ORDER BY id', chat);
  const turnUi = await first(env.DB,
    'SELECT turn_user FROM battle_turn_ui WHERE chat_id=?', chat);
  const turnClaims = await optionalCount(env,
    'SELECT COUNT(*) AS n FROM combat_actions WHERE chat_id=? AND turn_claim=1', chat);
  const pendingSelections = await optionalCount(env,
    "SELECT COUNT(*) AS n FROM character_selection_requests WHERE chat_id=? AND status='pending'", chat);

  const result = {
    game,
    players,
    pending,
    turnUi,
    turn_claims: turnClaims,
    pending_selections: pendingSelections,
    eligible_players: players.filter(isEligible),
    issues: [],
  };

  if (!game) return result;

  const statusValid = GAME_STATUSES.includes(game.status);
  const byId = new Map(players.map((player) => [Number(player.user_id), player]));
  const eligible = result.eligible_players;

  if (!statusValid) {
    addIssue(result.issues, ISSUE.INVALID_GAME_STATUS, {
      severity: 'critical',
      recoverable: false,
      detail: { status: String(game.status) },
    });
  }

  if (game.status === 'active') {
    if (eligible.length === 0) {
      addIssue(result.issues, ISSUE.ACTIVE_NO_ELIGIBLE_PLAYERS, {
        severity: 'critical',
        recoverable: false,
      });
    }

    const owner = byId.get(Number(game.turn_user));
    if (!owner || !isEligible(owner)) {
      addIssue(result.issues, ISSUE.INVALID_TURN_OWNER, {
        severity: 'warning',
        recoverable: statusValid && eligible.length > 0,
        detail: { turn_user: Number.isFinite(Number(game.turn_user)) ? Number(game.turn_user) : null },
      });
    }
  }

  const staleTargets = [];
  for (const row of pending) {
    if (!isEligible(byId.get(Number(row.target_id)))) staleTargets.push(Number(row.target_id));
  }
  const uniqueStaleTargets = [...new Set(staleTargets)];
  if (uniqueStaleTargets.length) {
    addIssue(result.issues, ISSUE.STALE_PENDING_DEFENSES, {
      severity: 'warning',
      recoverable: statusValid,
      count: pending.filter((row) => uniqueStaleTargets.includes(Number(row.target_id))).length,
      detail: { target_ids: uniqueStaleTargets },
    });
  }

  if (statusValid && game.status !== 'active' && pending.length) {
    addIssue(result.issues, ISSUE.PENDING_OUTSIDE_ACTIVE_GAME, {
      severity: 'warning',
      recoverable: true,
      count: pending.length,
    });
  }

  if (turnUi && (game.status !== 'active' || Number(turnUi.turn_user) !== Number(game.turn_user))) {
    addIssue(result.issues, ISSUE.STALE_TURN_UI, {
      severity: 'warning',
      recoverable: statusValid,
    });
  }

  if (statusValid && game.status !== 'active' && Number(turnClaims || 0) > 0) {
    addIssue(result.issues, ISSUE.ORPHANED_TURN_CLAIM, {
      severity: 'warning',
      recoverable: true,
      count: Number(turnClaims),
    });
  }

  if (statusValid && game.status !== 'lobby' && Number(pendingSelections || 0) > 0) {
    addIssue(result.issues, ISSUE.PENDING_SELECTION_OUTSIDE_LOBBY, {
      severity: 'warning',
      recoverable: true,
      count: Number(pendingSelections),
    });
  }

  return result;
}
