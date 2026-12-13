import { all, first, run, batch } from '../db.js';
import { listCharacters } from '../data/registry/index.js';

// A deterministic version of the resource ceilings in the current deployment.
// It changes when Catalog HP/NP values change, without requiring a manual bump.
function catalogVersionOf(characters) {
  const text = characters
    .map((character) => `${character.key}:${character.stats.hp}:${character.stats.np}`)
    .sort()
    .join('|');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `v1-${(hash >>> 0).toString(16)}`;
}

const CATALOG_SYNC_VERSION = catalogVersionOf(
  listCharacters({ includeInactive: true, includeHidden: true })
);

export async function getGame(env, chat) {
  return await first(env.DB, 'SELECT * FROM games WHERE chat_id=?', chat);
}
// Reconcile only resource ceilings from the current deployed Catalog.
// Existing HP/NP are capped, never refilled; all unrelated player state is untouched.
// The per-chat marker avoids the reconciliation batch on every group command.
export async function syncPlayerCatalogCaps(env, chat) {
  try {
    const marker = await first(env.DB, 'SELECT version FROM catalog_sync WHERE chat_id=?', chat);
    if (marker?.version === CATALOG_SYNC_VERSION) return 0;
  } catch (error) {
    // Before migration 0004 is applied, keep the old (still safe) behaviour.
    console.warn('catalog_sync marker unavailable:', error?.message || error);
  }

  const rows = await all(env.DB, 'SELECT DISTINCT char_key FROM players WHERE chat_id=?', chat);
  const keys = new Set(rows.map((row) => row.char_key));
  const catalog = listCharacters({ includeInactive: true, includeHidden: true })
    .filter((character) => keys.has(character.key));
  if (!catalog.length) {
    await markCatalogSynced(env, chat);
    return 0;
  }

  const statements = [];
  for (let offset = 0; offset < catalog.length; offset += 100) {
    const chunk = catalog.slice(offset, offset + 100);
    const hpCase = chunk.map(() => 'WHEN ? THEN ?').join(' ');
    const npCase = chunk.map(() => 'WHEN ? THEN ?').join(' ');
    const pairs = (field) => chunk.flatMap((character) => [
      character.key, character.stats[field],
    ]);
    const marks = chunk.map(() => '?').join(',');
    statements.push({
      sql: `UPDATE players SET
        max_hp=MAX(max_hp,CASE char_key ${hpCase} ELSE max_hp END),
        hp=MIN(hp,MAX(max_hp,CASE char_key ${hpCase} ELSE max_hp END)),
        max_np=MAX(max_np,CASE char_key ${npCase} ELSE max_np END),
        np=MIN(np,MAX(max_np,CASE char_key ${npCase} ELSE max_np END))
        WHERE chat_id=? AND char_key IN (${marks})`,
      args: [...pairs('hp'), ...pairs('hp'), ...pairs('np'), ...pairs('np'), chat,
        ...chunk.map((character) => character.key)],
    });
  }
  const results = await batch(env.DB, statements);
  await markCatalogSynced(env, chat);
  return results.reduce((sum, item) => sum + Number(item?.meta?.changes || 0), 0);
}

async function markCatalogSynced(env, chat) {
  try {
    await run(env.DB,
      `INSERT INTO catalog_sync (chat_id,version,checked_at)
       VALUES (?,?,datetime('now'))
       ON CONFLICT(chat_id) DO UPDATE SET version=excluded.version,checked_at=excluded.checked_at`,
      chat, CATALOG_SYNC_VERSION);
  } catch (error) {
    // The marker is an optimization; combat and caps remain correct without it.
    console.warn('Could not record catalog sync marker:', error?.message || error);
  }
}

export async function getPlayer(env, chat, uid) {
  return await first(env.DB, 'SELECT * FROM players WHERE chat_id=? AND user_id=?', chat, uid);
}

// Apply administrative HP adjustments as database arithmetic so concurrent combat damage
// cannot be overwritten by a value read before the adjustment.
export async function adjustPlayerHp(env, chat, uid, amount) {
  const delta = Math.trunc(Number(amount) || 0);
  await run(env.DB, `UPDATE players SET
    hp=MAX(0,hp+?),
    max_hp=MAX(max_hp,MAX(0,hp+?)),
    alive=CASE WHEN MAX(0,hp+?)>0 THEN 1 ELSE 0 END
    WHERE chat_id=? AND user_id=?`, delta, delta, delta, chat, uid);
  return getPlayer(env, chat, uid);
}

// NP uses the same atomic adjustment rule and expands its ceiling only when needed.
export async function adjustPlayerNp(env, chat, uid, amount) {
  const delta = Math.trunc(Number(amount) || 0);
  await run(env.DB, `UPDATE players SET
    np=MAX(0,np+?),
    max_np=MAX(max_np,MAX(0,np+?))
    WHERE chat_id=? AND user_id=?`, delta, delta, chat, uid);
  return getPlayer(env, chat, uid);
}
// Eligible players: alive AND still present in the group. `departed` is
// separate from `alive` so a player leaving keeps their historical HP/NP row.
export async function alivePlayers(env, chat) {
  return await all(env.DB,
    'SELECT * FROM players WHERE chat_id=? AND alive=1 AND departed=0 ORDER BY seat, user_id', chat);
}
// اگر فقط یک نفر یا یک تیم زنده مانده باشد، بازی تمام می‌شود و زنده‌ها برگردانده می‌شوند
// Game completion is also a lifecycle boundary: unresolved pending defenses
// cannot still belong to a game that has ended, so they are removed together
// with the turn claim and the turn-prompt marker in the same transaction.
// Only an active game can be completed; ended/lobby rows are never mutated here.
export async function checkWin(env, chat) {
  const game = await getGame(env, chat);
  if (!game || game.status !== 'active') return null;
  const alive = await alivePlayers(env, chat);
  const groups = new Set(alive.map((p) => (p.team ? 't:' + p.team : 'u:' + p.user_id)));
  if (groups.size <= 1) {
    await batch(env.DB, [
      { sql: "UPDATE games SET status='ended' WHERE chat_id=? AND status='active'", args: [chat] },
      { sql: 'UPDATE combat_actions SET turn_claim=0 WHERE chat_id=? AND turn_claim=1 AND changes()=1', args: [chat] },
      // The ended-status re-check keeps a concurrent /newgame/replacement from
      // having its fresh state cleaned up by this stale completion.
      { sql: `DELETE FROM pending WHERE chat_id=?
          AND EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='ended')`,
        args: [chat, chat] },
      { sql: `DELETE FROM battle_turn_ui WHERE chat_id=?
          AND EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='ended')`,
        args: [chat, chat] },
    ]);
    return alive;
  }
  return null;
}
// نوبت بعدی: اولین بازیکن زنده با شماره‌ی صندلی بزرگ‌تر، وگرنه اولین نفر
// Compare-and-swap turn advancement: simultaneous callbacks from the same
// actor can advance the turn only once. Pending defenses block the transition.
// Compare-and-swap turn advancement and release of the per-chat turn claim
// happen in one transaction, preventing two simultaneous actions from skipping turns.
export async function advanceTurn(env, chat, expectedTurnUser = null) {
  const game = await getGame(env, chat);
  if (!game || game.status !== 'active') return null;
  const expected = expectedTurnUser ?? game.turn_user;
  const results = await batch(env.DB, [
    { sql: `UPDATE games
      SET turn_user=COALESCE(
        (SELECT user_id FROM players
          WHERE chat_id=? AND alive=1 AND departed=0
            AND (seat > COALESCE((SELECT seat FROM players WHERE chat_id=? AND user_id=?),-1)
              OR (seat=COALESCE((SELECT seat FROM players WHERE chat_id=? AND user_id=?),-1) AND user_id>?))
          ORDER BY seat,user_id LIMIT 1),
        (SELECT user_id FROM players WHERE chat_id=? AND alive=1 AND departed=0 ORDER BY seat,user_id LIMIT 1)
      )
      WHERE chat_id=? AND status='active' AND turn_user=?
        AND NOT EXISTS(SELECT 1 FROM pending WHERE chat_id=?)`,
      args: [chat,chat,expected,chat,expected,expected,chat,chat,expected,chat] },
    { sql: 'UPDATE combat_actions SET turn_claim=0 WHERE chat_id=? AND turn_claim=1 AND changes()=1', args: [chat] },
  ]);
  if ((results?.[0]?.meta?.changes || 0) === 0) return null;
  const updated = await getGame(env, chat);
  return updated ? getPlayer(env, chat, updated.turn_user) : null;
}

// Remove defense waits only when their target can no longer respond.
// Live targets keep their pending hits and normal defense flow unchanged.
export async function clearUnavailablePendingDefenses(env, chat, targetId = null) {
  const targetFilter = targetId == null ? '' : 'AND pending.target_id=?';
  const result = await run(env.DB,
    `DELETE FROM pending
      WHERE chat_id=? ${targetFilter}
        AND NOT EXISTS (
          SELECT 1 FROM players
          WHERE players.chat_id=pending.chat_id
            AND players.user_id=pending.target_id
            AND players.alive=1 AND players.departed=0
        )`,
    ...(targetId == null ? [chat] : [chat, targetId]));
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

// A Telegram left-chat service update is direct evidence that this target
// cannot answer the outstanding defense prompt in this group.
export async function clearPendingDefenseForTarget(env, chat, targetId) {
  const result = await run(env.DB,
    'DELETE FROM pending WHERE chat_id=? AND target_id=?',
    chat, targetId);
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

// Mark a participant as having left the group. The historical player row,
// including HP/NP, is intentionally preserved. Eligibility checks everywhere
// use `departed=0`, so the turn engine skips this player without pretending
// they were defeated.
export async function markPlayerDeparted(env, chat, userId) {
  const result = await run(env.DB,
    'UPDATE players SET departed=1 WHERE chat_id=? AND user_id=? AND departed=0',
    chat, userId);
  return Number(result?.meta?.changes ?? result?.changes ?? 0) === 1;
}

// تمام ضربه‌های منتظر یک هدف را در یک D1 batch حل می‌کند.
// operationId یکتا است؛ changes() باعث می‌شود callback تکراری هیچ تغییری ندهد.
export async function resolvePendingDefense(env, chat, targetId, defenseValue, operationId) {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    throw new TypeError('operationId is required for an idempotent defense resolution');
  }
  const pendingRows = await all(env.DB,
    'SELECT * FROM pending WHERE chat_id=? AND target_id=? ORDER BY id', chat, targetId);
  if (!pendingRows.length) return { applied: false, rows: [], player: null };

  const results = await batch(env.DB, [
    { sql: 'INSERT OR IGNORE INTO combat_actions (operation_id,chat_id,actor_id,action_type) VALUES (?,?,?,?)',
      args: [operationId, chat, targetId, 'defense'] },
    { sql: `UPDATE players
      SET hp=MAX(0,hp-COALESCE((SELECT SUM(MAX(0,dmg-?)) FROM pending WHERE chat_id=? AND target_id=?),0)),
      alive=CASE WHEN MAX(0,hp-COALESCE((SELECT SUM(MAX(0,dmg-?)) FROM pending WHERE chat_id=? AND target_id=?),0))>0 THEN 1 ELSE 0 END
      WHERE chat_id=? AND user_id=? AND alive=1 AND departed=0
      AND EXISTS(SELECT 1 FROM pending WHERE chat_id=? AND target_id=?)
      AND changes()=1`,
      args: [defenseValue,chat,targetId,defenseValue,chat,targetId,chat,targetId,chat,targetId] },
    { sql: 'DELETE FROM pending WHERE chat_id=? AND target_id=? AND changes()=1', args: [chat,targetId] },
    { sql: 'UPDATE combat_actions SET completed=1 WHERE operation_id=? AND changes()>0', args: [operationId] },
  ]);
  const applied = (results?.[1]?.meta?.changes || 0) > 0;
  if (!applied) return { applied: false, rows: [], player: null };
  return { applied: true, rows: pendingRows, player: await getPlayer(env, chat, targetId) };
}


// Commit a successful attack, its NP payment and either pending hits or direct
// damage as one transaction. The database rechecks turn, alive state, NP and
// every target so a stale command cannot partially spend resources.
export async function commitAttack(env, {
  chat, actorId, actorTeam = '', cost, damage, targetIds, tech, operationId, undefendable = false,
}) {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    throw new TypeError('operationId is required for an idempotent attack');
  }
  if (!Array.isArray(targetIds) || !targetIds.length ||
      targetIds.some((id) => !Number.isInteger(Number(id))) ||
      new Set(targetIds.map(Number)).size !== targetIds.length) {
    throw new TypeError('attack targetIds must be a non-empty unique list of integer IDs');
  }
  const ids = targetIds.map(Number);
  const marks = ids.map(() => '?').join(',');
  const statements = [
    { sql: 'INSERT OR IGNORE INTO combat_actions (operation_id,chat_id,actor_id,action_type,turn_claim) VALUES (?,?,?,?,1)',
      args: [operationId, chat, actorId, 'attack'] },
    { sql: `UPDATE players SET np=np-?
      WHERE chat_id=? AND user_id=? AND alive=1 AND departed=0 AND np>=?
        AND EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='active' AND turn_user=?)
        AND NOT EXISTS(SELECT 1 FROM pending WHERE chat_id=?)
        AND (SELECT COUNT(*) FROM players t
          WHERE t.chat_id=? AND t.user_id IN (${marks}) AND t.alive=1 AND t.departed=0
            AND t.user_id<>? AND (?='' OR t.team<>?))=?
        AND changes()=1`,
      args: [cost,chat,actorId,cost,chat,actorId,chat,chat,...ids,actorId,actorTeam,actorTeam,ids.length] },
  ];

  if (undefendable) {
    statements.push({
      sql: `UPDATE players SET hp=MAX(0,hp-?), alive=CASE WHEN hp-?>0 THEN 1 ELSE 0 END
        WHERE chat_id=? AND user_id IN (${marks}) AND alive=1 AND changes()=1`,
      args: [damage,damage,chat,...ids],
    });
  } else {
    for (const targetId of ids) {
      statements.push({
        sql: 'INSERT INTO pending (chat_id,attacker_id,target_id,dmg,tech) SELECT ?,?,?,?,? WHERE changes()=1',
        args: [chat,actorId,targetId,damage,tech],
      });
    }
  }
  statements.push({
    sql: 'UPDATE combat_actions SET completed=1 WHERE operation_id=? AND changes()>0',
    args: [operationId],
  });
  // A rejected transaction must not leave its provisional turn claim behind.
  // Successful actions are already completed above and retain their claim until
  // defense/turn advancement; failed actions are finalized and unlocked here.
  statements.push({
    sql: "UPDATE combat_actions SET completed=1,turn_claim=0 WHERE operation_id=? AND action_type='attack' AND actor_id=? AND chat_id=? AND completed=0 AND changes()=0",
    args: [operationId, actorId, chat],
  });

  const results = await batch(env.DB, statements);
  const applied = (results?.[1]?.meta?.changes || 0) === 1;
  if (!applied) return { applied: false, targets: [] };
  const targets = await all(env.DB,
    `SELECT * FROM players WHERE chat_id=? AND user_id IN (${marks}) ORDER BY seat,user_id`,
    chat, ...ids);
  return { applied: true, targets };
}


// Apply attack-failure self-damage once, guarded by the same operation ledger
// and turn ownership used by successful attacks.
export async function commitSelfDamage(env, chat, actorId, damage, operationId) {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    throw new TypeError('operationId is required for idempotent self-damage');
  }
  const results = await batch(env.DB, [
    { sql: 'INSERT OR IGNORE INTO combat_actions (operation_id,chat_id,actor_id,action_type,turn_claim) VALUES (?,?,?,?,1)',
      args: [operationId,chat,actorId,'self-damage'] },
    { sql: `UPDATE players
      SET hp=MAX(0,hp-?), alive=CASE WHEN hp-?>0 THEN 1 ELSE 0 END
      WHERE chat_id=? AND user_id=? AND alive=1 AND departed=0
        AND EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='active' AND turn_user=?)
        AND changes()=1`,
      args: [damage,damage,chat,actorId,chat,actorId] },
    { sql: 'UPDATE combat_actions SET completed=1 WHERE operation_id=? AND changes()>0',
      args: [operationId] },
    // Finalize rejected attempts and release only their provisional claim.
    { sql: "UPDATE combat_actions SET completed=1,turn_claim=0 WHERE operation_id=? AND action_type='self-damage' AND actor_id=? AND chat_id=? AND completed=0 AND changes()=0",
      args: [operationId,actorId,chat] },
  ]);
  if ((results?.[1]?.meta?.changes || 0) === 0) return { applied: false, player: null };
  return { applied: true, player: await getPlayer(env, chat, actorId) };
}
