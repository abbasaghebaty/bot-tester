// Game lifecycle and administrative commands.
// Everyone can create/start/play a game; manual adjustments stay with the
// owner and explicitly authorized administrators.
// Numerical combat rules belong in src/game/rules/, not in this module.
import { first, run, batch } from '../db.js';
import { getGame, getPlayer, alivePlayers, advanceTurn, checkWin, adjustPlayerHp, adjustPlayerNp, clearUnavailablePendingDefenses } from '../game/engine.js';
import { say, isStaff, resolveId } from '../util.js';
import { mention, esc } from '../telegram.js';
import { ensureBattlePanel, refreshBattlePanel } from '../game/ui.js';
import { clearBattlePanel, purgeAll, clearTurnPrompt, clearAllDefensePrompts } from '../game/cleanup.js';
import { clearDefensePrompts } from '../game/ui.js';
import { logEvent } from '../log.js';
import { errorSummary, serverEvent } from '../observability.js';
import { sayThenRefresh } from './helpers.js';
import { createGameSession } from '../game/selection/requests.js';
import { inspectChat, ISSUE } from '../ops/diagnostics.js';

export async function newgame(ctx) {
  const { env, chat } = ctx;

  // Optimistic creation: the row is replaced only while it still has the
  // session that was read here. Two simultaneous /newgame requests therefore
  // cannot both destroy and recreate the same lobby.
  const previous = await getGame(env, chat);

  // A lobby or an ended game may be replaced by anyone. An active battle is
  // preserved unless the owner/admin explicitly resets it.
  if (previous?.status === 'active' && !isStaff(ctx)) {
    return say(ctx, '⚔️ یک بازی در حال اجراست. برای ساخت بازی جدید، بازی فعلی باید تمام شود.');
  }

  const expectedSession = previous?.session_id ?? null;
  const session = await createGameSession();
  const currentLobby = "EXISTS(SELECT 1 FROM games WHERE chat_id=? AND session_id=? AND status='lobby')";

  // Dependent cleanup is gated on the new session being current, so a losing
  // concurrent request performs no destructive work.
  const created = await batch(env.DB, [
    { sql: `INSERT INTO games (chat_id,status,turn_user,session_id,selection_token_hash,selection_expires_at)
      VALUES (?,'lobby',0,?,?,datetime('now','+7 days'))
      ON CONFLICT(chat_id) DO UPDATE SET status='lobby',turn_user=0,
        session_id=excluded.session_id,selection_token_hash=excluded.selection_token_hash,
        selection_expires_at=datetime('now','+7 days')
      WHERE games.session_id IS ?`,
      args: [chat, session.sessionId, session.tokenHash, expectedSession] },
    { sql: `UPDATE character_selection_requests SET status='cancelled'
      WHERE chat_id=? AND status='pending' AND ${currentLobby}`,
      args: [chat, chat, session.sessionId] },
    { sql: `DELETE FROM players WHERE chat_id=? AND ${currentLobby}`,
      args: [chat, chat, session.sessionId] },
    { sql: `DELETE FROM pending WHERE chat_id=? AND ${currentLobby}`,
      args: [chat, chat, session.sessionId] },
    { sql: `UPDATE combat_actions SET turn_claim=0 WHERE chat_id=? AND turn_claim=1 AND ${currentLobby}`,
      args: [chat, chat, session.sessionId] },
  ]);
  if ((created?.[0]?.meta?.changes || 0) !== 1) {
    await logEvent(env, { chat, user: ctx.uid, kind: 'event', text: 'newgame-rejected',
      data: { reason: 'concurrent_lobby_replacement' } });
    return say(ctx, '⚠️ یک بازی جدید هم‌زمان ساخته شد؛ از پنل فعلی استفاده کن.');
  }

  // Only the winning creation removes old tracked messages/panel, so a losing
  // concurrent request cannot delete the winner's freshly published panel.
  await purgeAll(env, chat);
  await clearBattlePanel(env, chat);
  try {
    await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
  } catch (error) {
    serverEvent('battle_turn_ui_reset_failed', { chat, error: errorSummary(error) }, 'warn');
  }

  try {
    await say(ctx, [
      '🎮 <b>بازی جدید ساخته شد!</b>',
      'برای شرکت، دکمه‌ی «👤 انتخاب کاراکتر» در پنل زیر را بزن.',
      'انتخاب در پیوی ربات انجام می‌شود: نام یا کد کاراکتر را بفرست، نتیجه را انتخاب و تأیید کن.',
      'اگر ربات را قبلاً استارت نکرده‌ای، در پیوی دکمه‌ی Start را بزن.',
      'برای شروع، دست‌کم ۲ بازیکن لازم است و هر بازیکن حاضر در لابی می‌تواند دکمه‌ی شروع را بزند. صدور پیام خصوصی فقط پس از /start خود کاربر انجام می‌شود.',
    ].join('\n'));
    await ensureBattlePanel(env, chat, session.sessionId);
    await logEvent(env, { chat, user: ctx.uid, kind: 'event', text: 'newgame' });
  } catch (e) {
    serverEvent('newgame_panel_failed', { chat, error: errorSummary(e) }, 'error');
    return say(ctx, '⚠️ بازی ساخته شد ولی ارسال پنل ثبت‌نام با خطا مواجه شد. دوباره /newgame بزن.');
  }
}

export async function endgame(ctx) {
  const { env, chat } = ctx;
  const game = await getGame(env, chat);

  if (!game || game.status === 'ended') return say(ctx, 'بازی فعالی برای بستن وجود ندارد.');

  // Any current participant may close their own game. Staff can always close.
  if (!isStaff(ctx)) {
    const participant = await getPlayer(env, chat, ctx.uid);
    if (!participant) {
      return say(ctx, 'فقط بازیکنان همین بازی یا مالک/ادمین مجاز می‌توانند بازی را ببندند.');
    }
  }

  // Close only the session that was read. If a concurrent /newgame replaced
  // the lobby in the meantime, this stale /endgame must not end the new game.
  const session = game.session_id ?? null;
  const closedSession = "EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='ended' AND session_id IS ?)";
  const closed = await batch(env.DB, [
    { sql: "UPDATE games SET status='ended' WHERE chat_id=? AND status<>'ended' AND session_id IS ?",
      args: [chat, session] },
    { sql: `UPDATE character_selection_requests SET status='cancelled'
      WHERE chat_id=? AND session_id IS ? AND status='pending' AND ${closedSession}`,
      args: [chat, session, chat, session] },
    { sql: `DELETE FROM pending WHERE chat_id=? AND ${closedSession}`,
      args: [chat, chat, session] },
    { sql: `UPDATE combat_actions SET turn_claim=0 WHERE chat_id=? AND turn_claim=1 AND ${closedSession}`,
      args: [chat, chat, session] },
  ]);
  if ((closed?.[0]?.meta?.changes || 0) === 0) {
    return say(ctx, 'بازی فعالی برای بستن وجود ندارد؛ وضعیت را تازه کن.');
  }

  try {
    await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
  } catch (e) {
    serverEvent('battle_turn_ui_reset_failed', { chat, error: errorSummary(e) }, 'warn');
  }
  await clearTurnPrompt(env, chat);
  await clearAllDefensePrompts(env, chat);

  await logEvent(env, { chat, user: ctx.uid, kind: 'event', text: 'endgame', data: { was: game.status } });
  await say(ctx, '🏁 بازی بسته شد. برای شروع بازی جدید /newgame بزن.');
  await refreshBattlePanel(env, chat);
}

export async function team(ctx) {
  if (!isStaff(ctx)) return say(ctx, 'این دستور فقط برای مالک ربات و ادمین‌های مجاز است.');

  const tid = resolveId(ctx, ctx.args[1]);

  if (!tid || !ctx.args[0]) {
    return say(ctx, 'روی پیام بازیکن ریپلای کن: <code>/team نام_تیم</code> (حذف تیم: <code>/team -</code>)');
  }

  const name = ctx.args[0] === '-' ? '' : ctx.args[0];
  const p = await getPlayer(ctx.env, ctx.chat, tid);

  if (!p) return say(ctx, 'این بازیکن در بازی نیست.');

  await run(ctx.env.DB, 'UPDATE players SET team=? WHERE chat_id=? AND user_id=?', name, ctx.chat, p.user_id);
  await say(ctx, `${mention(p)} → تیم: ${name ? esc(name) : 'بدون تیم'}`);
}

export async function begin(ctx) {
  const { env, chat } = ctx;
  const game = await getGame(env, chat);

  if (!game || game.status !== 'lobby') return say(ctx, 'اول /newgame بزن.');

  const players = await alivePlayers(env, chat);

  if (players.length < 2) return say(ctx, 'حداقل ۲ بازیکن لازم است.');

  // Start only the lobby that was read. A concurrent /newgame replaces the
  // session and clears players; this stale /begin must not start that lobby.
  // The turn owner and the two-player minimum are both re-checked inside the
  // transaction, so a player who left after the read cannot become the first
  // turn just because the in-memory list still contains them.
  const session = game.session_id ?? null;
  const started = await batch(env.DB, [
    { sql: `UPDATE games SET status='active',
        turn_user=(SELECT user_id FROM players
          WHERE chat_id=? AND alive=1 AND departed=0 ORDER BY seat,user_id LIMIT 1)
      WHERE chat_id=? AND status='lobby' AND session_id IS ?
        AND (SELECT COUNT(*) FROM players
          WHERE chat_id=? AND alive=1 AND departed=0)>=2`,
      args: [chat, chat, session, chat] },
    { sql: `UPDATE character_selection_requests SET status='cancelled'
      WHERE chat_id=? AND session_id IS ? AND status='pending'
        AND EXISTS(SELECT 1 FROM games WHERE chat_id=? AND status='active' AND session_id IS ?)`,
      args: [chat, session, chat, session] },
  ]);
  if ((started?.[0]?.meta?.changes || 0) !== 1) {
    await logEvent(env, { chat, user: ctx.uid, kind: 'event', text: 'begin-rejected',
      data: { reason: 'lobby_changed_or_too_few_players' } });
    return say(ctx, 'لابی هم‌زمان بسته شد؛ وضعیت را دوباره بررسی کن.');
  }
  const startedGame = await getGame(env, chat);
  const first = startedGame ? await getPlayer(env, chat, startedGame.turn_user) : null;
  await say(ctx, `🎬 بازی شروع شد!\n🎯 اولین نوبت: ${mention(first || players[0])}`);
  await ensureBattlePanel(env, chat);
}

export async function buff(ctx) {
  if (!isStaff(ctx)) return say(ctx, 'این دستور فقط برای مالک ربات و ادمین‌های مجاز است.');

  const kind = (ctx.args[0] || '').toLowerCase();
  const amount = parseInt(ctx.args[1], 10);
  const tid = resolveId(ctx, ctx.args[2]);

  if (!tid || !['hp', 'np'].includes(kind) || !amount) {
    return say(ctx, 'روی پیام بازیکن ریپلای کن: <code>/buff hp 20</code> یا <code>/buff np 30</code>');
  }

  if (kind === 'hp') {
    const player = await adjustPlayerHp(ctx.env, ctx.chat, tid, amount);
    if (!player) return say(ctx, 'این بازیکن در بازی نیست.');

    if (player.hp <= 0) {
      const game = await getGame(ctx.env, ctx.chat);

      // A dead target can no longer answer a pending defense prompt. Remove
      // only those waits; pending hits aimed at living players stay untouched.
      const cleared = await clearUnavailablePendingDefenses(ctx.env, ctx.chat, tid);
      if (cleared) await clearDefensePrompts(ctx.env, ctx.chat, tid);

      const win = await checkWin(ctx.env, ctx.chat);

      if (win) {
        // Completion through an administrative HP adjustment follows the same cleanup
        // contract as a lethal attack: no turn/defense prompts stay behind.
        await clearTurnPrompt(ctx.env, ctx.chat);
        await clearAllDefensePrompts(ctx.env, ctx.chat);
        await run(ctx.env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', ctx.chat);
        ctx.refreshAfter = true;
        return sayThenRefresh(ctx, `✨ باف جان: ${mention(player)} → ❤️ 0 ☠️ حذف شد\n\n🏆 بازی تمام شد! برنده: ${win.length ? win.map(mention).join('، ') : 'هیچ‌کس'}`);
      }

      let tail = '';
      // The dead player either owned the turn or was blocking it with a
      // pending defense. Once that operation is gone, settle the turn exactly
      // like a departure or a completed defense.
      if (game?.status === 'active' && (game.turn_user === tid || cleared > 0)) {
        const left = await first(ctx.env.DB,
          'SELECT COUNT(*) AS n FROM pending WHERE chat_id=?', ctx.chat);
        if ((left?.n || 0) === 0) {
          const next = await advanceTurn(ctx.env, ctx.chat, game.turn_user);
          await run(ctx.env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', ctx.chat);
          tail = next ? `\n\n🎯 نوبت: ${mention(next)}` : '';
        }
      }

      ctx.refreshAfter = cleared > 0 || Boolean(tail);
      return sayThenRefresh(ctx, `✨ باف جان: ${mention(player)} → ❤️ 0 ☠️ حذف شد${tail}`);
    }

    return say(ctx, `✨ باف جان: ${mention(player)} → ❤️ ${player.hp}`);
  }

  const player = await adjustPlayerNp(ctx.env, ctx.chat, tid, amount);
  if (!player) return say(ctx, 'این بازیکن در بازی نیست.');
  await say(ctx, `✨ باف انرژی: ${mention(player)} → 🔮 ${player.np}`);
}

export async function effect(ctx) {
  if (!isStaff(ctx)) return say(ctx, 'این دستور فقط برای مالک ربات و ادمین‌های مجاز است.');

  const kind = (ctx.args[0] || '').toLowerCase();
  const tid = resolveId(ctx, ctx.args[1]);

  if (!tid || !['poison', 'drain', 'clear'].includes(kind)) {
    return say(ctx, 'روی پیام بازیکن ریپلای کن: <code>/effect poison</code> | <code>drain</code> | <code>clear</code>');
  }

  const p = await getPlayer(ctx.env, ctx.chat, tid);

  if (!p) return say(ctx, 'این بازیکن در بازی نیست.');

  const { env, chat } = ctx;

  if (kind === 'poison') await run(env.DB, 'UPDATE players SET poisoned=1 WHERE chat_id=? AND user_id=?', chat, p.user_id);
  if (kind === 'drain') await run(env.DB, 'UPDATE players SET drained=1 WHERE chat_id=? AND user_id=?', chat, p.user_id);
  if (kind === 'clear') await run(env.DB, 'UPDATE players SET poisoned=0, drained=0 WHERE chat_id=? AND user_id=?', chat, p.user_id);

  await say(ctx, `🌀 وضعیت ${mention(p)} ثبت شد: ${kind}\n(فعلاً فقط نشان داده می‌شود؛ اثرش را مدیر دستی اعمال می‌کند.)`);
}

// Read-only diagnosis by default. Repairs only the inconsistencies it can
// prove from persisted state, never resets a game or replays an update.
// Administrative recovery is deliberately stricter than gameplay commands:
// only the owner and explicitly authorized administrators may run it, even in
// private chat.

const RECOVERY_TEXT = {
  [ISSUE.INVALID_GAME_STATUS]: () =>
    'وضعیت ذخیره‌شده‌ی بازی نامعتبر است؛ اصلاح خودکار انجام نمی‌شود و بررسی دستی لازم است.',
  [ISSUE.ACTIVE_NO_ELIGIBLE_PLAYERS]: () =>
    'بازی فعال است اما هیچ بازیکن زنده و حاضر برای نوبت وجود ندارد؛ تصمیم دستی لازم است.',
  [ISSUE.INVALID_TURN_OWNER]: (issue) =>
    `نوبت روی بازیکن نامعتبر <code>${esc(String(issue.detail?.turn_user ?? '?'))}</code> گیر کرده است.`,
  [ISSUE.STALE_PENDING_DEFENSES]: (issue) =>
    `${issue.count} دفاعِ منتظر برای بازیکن نامعتبر/خارج‌شده باقی مانده است.`,
  [ISSUE.PENDING_OUTSIDE_ACTIVE_GAME]: (issue) =>
    `${issue.count} عملیات منتظر در بازی غیرفعال باقی مانده است.`,
  [ISSUE.STALE_TURN_UI]: () =>
    'شاخص پیام نوبت با نوبت فعلی بازی هم‌خوان نیست.',
  [ISSUE.ORPHANED_TURN_CLAIM]: (issue) =>
    `${issue.count} قفل نوبت متعلق به بازی غیرفعال باقی مانده است.`,
  [ISSUE.PENDING_SELECTION_OUTSIDE_LOBBY]: (issue) =>
    `${issue.count} درخواست انتخاب خصوصی برای لابی بسته باقی مانده است.`,
};

function describeIssue(issue) {
  const write = RECOVERY_TEXT[issue.code];
  return write ? write(issue) : 'وضعیت ناشناخته‌ای ثبت شده است.';
}

function issueData(issues) {
  return issues.map((issue) => ({
    code: issue.code,
    severity: issue.severity,
    recoverable: issue.recoverable,
    count: issue.count,
  }));
}

export async function recover(ctx) {
  if (!isStaff(ctx)) {
    return say(ctx, 'این دستور فقط برای مالک ربات و ادمین‌های مجاز است.');
  }

  const { env, chat } = ctx;
  let diagnosis;
  try {
    diagnosis = await inspectChat(env, chat);
  } catch (error) {
    serverEvent('recover_diagnosis_failed', { chat, error: errorSummary(error) }, 'error');
    return say(ctx, '⚠️ بررسی وضعیت بازی ممکن نشد؛ هیچ تغییری اعمال نشد. کمی بعد دوباره تلاش کن.');
  }

  const game = diagnosis.game;
  if (!game) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-check',
      data: { has_game: false, issues: [] },
    });
    return say(ctx, 'بازی‌ای برای بررسی وجود ندارد.');
  }

  const issues = diagnosis.issues;
  const recoverable = issues.filter((issue) => issue.recoverable);
  const blocked = issues.filter((issue) => !issue.recoverable);

  if (!issues.length) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-check',
      data: { has_game: true, issues: [], recoverable: 0 },
    });
    return say(ctx, '✅ وضعیت ذخیره‌شده‌ی بازی سالم است؛ تغییری نیاز نیست.');
  }

  const confirmed = String(ctx.args[0] || '').toLowerCase() === 'confirm';
  if (!confirmed) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-check',
      data: {
        has_game: true,
        issues: issueData(issues),
        recoverable: recoverable.length,
      },
    });
    return say(ctx, [
      '🩺 <b>گزارش عیب‌یابی</b>',
      ...issues.map((issue) => `• ${describeIssue(issue)}`),
      '',
      ...(recoverable.length
        ? [
          'برای اعمال اصلاحات امن، دستور را با <code>confirm</code> بفرست:',
          '<code>/recover confirm</code>',
          'این کار بازی را ریست یا حذف نمی‌کند و فقط عملیات قابل‌اثباتِ نامعتبر را اصلاح می‌کند.',
        ]
        : [
          '⚠️ این وضعیت با اصلاح خودکار امن نیست؛ هیچ تغییری اعمال نمی‌شود.',
          'وضعیت را دستی بررسی کن و فقط در صورت اطمینان از نتیجه، از دستورهای مدیریتی استفاده کن.',
        ]),
    ].join('\n'));
  }

  // The diagnosis above is a read snapshot. Re-check it before applying repairs
  // so a concurrent /newgame or state change is never "repaired" with stale data.
  const fresh = await inspectChat(env, chat);
  if (!fresh.game || fresh.game.status !== game.status ||
      (fresh.game.session_id ?? null) !== (game.session_id ?? null)) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-blocked',
      data: { reason: 'concurrent_state_change' },
    });
    return say(ctx, '⚠️ وضعیت بازی هم‌زمان تغییر کرد؛ دستور /recover را دوباره بررسی کن.');
  }

  const freshRecoverable = fresh.issues.filter((issue) => issue.recoverable);
  if (!freshRecoverable.length) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-blocked',
      data: { reason: 'no_safe_action', issues: issueData(fresh.issues) },
    });
    return say(ctx, [
      '⚠️ هیچ اصلاح خودکار امنی برای این وضعیت وجود ندارد؛ هیچ تغییری اعمال نشد.',
      ...blocked.map((issue) => `• ${describeIssue(issue)}`),
      'وضعیت را دستی بررسی کن.',
    ].join('\n'));
  }

  const has = (code) => freshRecoverable.some((issue) => issue.code === code);
  const actions = {
    pending_outside_removed: 0,
    stale_pending_removed: 0,
    turn_claims_released: 0,
    selections_cancelled: 0,
    turn_advanced: false,
    turn_ui_cleared: false,
  };

  const session = fresh.game.session_id ?? null;

  // Orphaned combat waits and claims belong to a game that is no longer active.
  // Deletes are conditioned on the same status/session snapshot to avoid racing
  // a concurrent /newgame.
  if (has(ISSUE.PENDING_OUTSIDE_ACTIVE_GAME)) {
    const removed = await run(env.DB,
      `DELETE FROM pending
       WHERE chat_id=?
         AND EXISTS (SELECT 1 FROM games
           WHERE chat_id=? AND status IS ? AND session_id IS ?)`,
      chat, chat, fresh.game.status, session);
    actions.pending_outside_removed = Number(removed?.meta?.changes || 0);
    await clearAllDefensePrompts(env, chat);
  } else if (has(ISSUE.STALE_PENDING_DEFENSES)) {
    const stale = fresh.issues.find((issue) => issue.code === ISSUE.STALE_PENDING_DEFENSES);
    const targets = [...new Set((stale?.detail?.target_ids || []).map(Number))].filter(Number.isInteger);
    for (const targetId of targets) {
      const removed = await run(env.DB,
        `DELETE FROM pending
         WHERE chat_id=? AND target_id=?
           AND EXISTS (SELECT 1 FROM games
             WHERE chat_id=? AND status IS ? AND session_id IS ?)`,
        chat, targetId, chat, fresh.game.status, session);
      actions.stale_pending_removed += Number(removed?.meta?.changes || 0);
      await clearDefensePrompts(env, chat, targetId);
    }
  }

  if (has(ISSUE.ORPHANED_TURN_CLAIM)) {
    const released = await run(env.DB,
      `UPDATE combat_actions SET turn_claim=0
       WHERE chat_id=? AND turn_claim=1
         AND EXISTS (SELECT 1 FROM games
           WHERE chat_id=? AND status<>'active' AND session_id IS ?)`,
      chat, chat, session);
    actions.turn_claims_released = Number(released?.meta?.changes || 0);
  }

  const invalidTurn = has(ISSUE.INVALID_TURN_OWNER);
  let next = null;
  if (fresh.game.status === 'active' && invalidTurn) {
    next = await advanceTurn(env, chat, fresh.game.turn_user);
    const cleared = await run(env.DB,
      `DELETE FROM battle_turn_ui
       WHERE chat_id=?
         AND EXISTS (SELECT 1 FROM games WHERE chat_id=? AND session_id IS ?)`,
      chat, chat, session);
    actions.turn_ui_cleared = Number(cleared?.meta?.changes || 0) > 0;
    await clearTurnPrompt(env, chat);
    actions.turn_advanced = Boolean(next);
  } else if (has(ISSUE.STALE_TURN_UI)) {
    // A stale prompt marker with a valid turn owner only needs the marker to be
    // cleared. Advancing the turn here would silently change gameplay.
    const cleared = await run(env.DB,
      `DELETE FROM battle_turn_ui
       WHERE chat_id=?
         AND EXISTS (SELECT 1 FROM games WHERE chat_id=? AND session_id IS ?)`,
      chat, chat, session);
    actions.turn_ui_cleared = Number(cleared?.meta?.changes || 0) > 0;
    await clearTurnPrompt(env, chat);
  }

  if (has(ISSUE.PENDING_SELECTION_OUTSIDE_LOBBY)) {
    const cancelled = await run(env.DB,
      `UPDATE character_selection_requests SET status='cancelled'
       WHERE chat_id=? AND status='pending'
         AND EXISTS (SELECT 1 FROM games WHERE chat_id=? AND session_id IS ?)`,
      chat, chat, session);
    actions.selections_cancelled = Number(cancelled?.meta?.changes || 0);
  }

  const applied = actions.pending_outside_removed > 0 ||
    actions.stale_pending_removed > 0 ||
    actions.turn_claims_released > 0 ||
    actions.selections_cancelled > 0 ||
    actions.turn_advanced ||
    actions.turn_ui_cleared;

  if (!applied) {
    await logEvent(env, {
      chat, user: ctx.uid, kind: 'event', text: 'recover-blocked',
      data: { reason: 'no_effect', issues: issueData(fresh.issues) },
    });
    return say(ctx, '⚠️ در این لحظه اصلاح قابل‌اعمالی پیدا نشد؛ هیچ تغییری انجام نشد. وضعیت را دوباره بررسی کن.');
  }

  await logEvent(env, {
    chat, user: ctx.uid, kind: 'event', text: 'recover',
    data: {
      issues: issueData(fresh.issues),
      actions,
      turn_advanced: actions.turn_advanced,
    },
  });

  const win = fresh.game.status === 'active' ? await checkWin(env, chat) : null;
  if (win) {
    await clearTurnPrompt(env, chat);
    await clearAllDefensePrompts(env, chat);
  }

  ctx.refreshAfter = true;
  return sayThenRefresh(ctx, [
    '🛠 اصلاحات امن اعمال شد:',
    actions.pending_outside_removed
      ? `• ${actions.pending_outside_removed} عملیات منتظرِ بازی غیرفعال پاک شد.`
      : null,
    actions.stale_pending_removed
      ? `• ${actions.stale_pending_removed} دفاع نامعتبر پاک شد.`
      : null,
    actions.turn_claims_released
      ? `• ${actions.turn_claims_released} قفل نوبتِ بی‌مالک آزاد شد.`
      : null,
    actions.selections_cancelled
      ? `• ${actions.selections_cancelled} درخواست انتخاب خصوصیِ لابی بسته لغو شد.`
      : null,
    next ? `• نوبت به ${mention(next)} منتقل شد.` : null,
    actions.turn_ui_cleared && !actions.turn_advanced
      ? '• نشانگر پیام نوبت پاک شد.'
      : null,
    fresh.game.status === 'active' && invalidTurn && !next
      ? '• نوبت منتقل نشد؛ ممکن است دفاع معتبری در انتظار باشد یا وضعیت هم‌زمان تغییر کرده باشد.'
      : null,
    win ? `🏆 بازی تمام شد! برنده: ${win.length ? win.map(mention).join('، ') : 'هیچ‌کس'}` : null,
  ].filter(Boolean).join('\n'));
}
