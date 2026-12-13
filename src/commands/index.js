// Command router: route private selection updates separately from group commands and combat callbacks.
import { deleteMessage } from '../telegram.js';
import { logEvent } from '../log.js';
import { own, say } from '../util.js';
import { consumeRateLimit, createDuplicateGuard } from '../rate-limit.js';
import * as R from '../report.js';
import { handleBattleCallback } from '../game/ui.js';
import { syncPlayerCatalogCaps } from '../game/engine.js';
import { handleSelectionCallback, handleSelectionText, startCharacterSelection } from '../game/selection/index.js';
import { newgame, endgame, team, begin, buff, effect, recover } from './admin.js';
import { chars, techs, defenses, status, help } from './players.js';
import { attack, defend, nodefend, handleMemberDeparture } from './combat.js';
import { rules } from './rules.js';
import { power } from './power.js';

const ANON_ADMIN_ID = 1087968824; // Telegram's fixed id for anonymous group admins

// Catalog ceilings only need reconciliation when a group gameplay command runs.
const CATALOG_SYNC_COMMANDS = new Set([
  'begin', 'endgame', 'team', 'attack', 'defend', 'nodefend',
  'buff', 'effect', 'status', 'power',
]);

// Different operation classes get different budgets so ordinary rapid play is
// never mistaken for abuse. D1 makes these limits shared by all isolates.
const COMMAND_RATE_LIMITS = Object.freeze({
  newgame: 'newgame',
  begin: 'admin', endgame: 'admin', team: 'admin', buff: 'admin',
  effect: 'admin', recover: 'admin', rules: 'admin',
  attack: 'combat', defend: 'combat', nodefend: 'combat',
  bug: 'report', report: 'report', 'باگ': 'report', 'مشکل': 'report',
});

export function commandRateCategory(cmd) {
  return COMMAND_RATE_LIMITS[cmd] || 'command';
}

// Informational commands are cheap to repeat, but a double send or an
// accidental multi-tap only produces the same message twice. Suppress an
// identical read-only command from the same user for a short moment. Gameplay
// commands are deliberately excluded: their own limits and the turn engine
// decide whether a repeated action is legal.
const QUIET_REPEAT_COMMANDS = new Set([
  'start', 'help', 'chars', 'techs', 'defenses', 'power', 'status', 'id',
]);
const readCommandDuplicates = createDuplicateGuard({ windowMs: 1200, maxEntries: 500 });

export async function handleUpdate(update, env) {
  if (update.callback_query) {
    if (String(update.callback_query.data || '').startsWith('cs:')) {
      return handleSelectionCallback(update.callback_query, env);
    }
    // The battle callback handler applies the callback/malformed limit before
    // any catalog reconciliation or game read.
    return handleBattleCallback(update.callback_query, env, { attack, defend, nodefend });
  }

  const m = update.message;

  // Remove the service message generated when the bot pins its lobby/battle panel.
  if (m?.pinned_message && m.from?.is_bot) {
    const sender = String(m.from.username || '').replace(/^@/, '').toLowerCase();
    const configuredBot = String(env.BOT_USERNAME || '').replace(/^@/, '').toLowerCase();
    if (!configuredBot || sender === configuredBot) await deleteMessage(env, m.chat.id, m.message_id);
    return;
  }


  // A group member leaving cannot answer any outstanding defense prompt or
  // take future turns. This is a service message, not a transient API error.
  if (m?.left_chat_member?.id && m.chat?.type !== 'private') {
    await handleMemberDeparture({
      env,
      chat: m.chat.id,
      uid: m.left_chat_member.id,
      uname: [m.left_chat_member.first_name, m.left_chat_member.last_name].filter(Boolean).join(' ') || 'بازیکن',
      msgId: m.message_id,
      private: false,
      interactive: false,
      refreshAfter: false,
    }, m.left_chat_member.id);
    return;
  }

  if (!m || !m.from || typeof m.text !== 'string') return;
  const priv = m.chat.type === 'private';
  const isCommand = m.text.trim().startsWith('/');
  // Ordinary text is accepted only in private chat, where an active selection request owns it.
  if (!isCommand && !priv) return;

  const parts = isCommand ? m.text.trim().split(/\s+/) : [];
  const [cmdName = '', cmdTarget] = isCommand ? parts[0].slice(1).split('@') : ['', null];

  // Ignore commands explicitly addressed to another bot.
  if (cmdTarget && env.BOT_USERNAME &&
      cmdTarget.toLowerCase() !== String(env.BOT_USERNAME).replace(/^@/, '').toLowerCase()) return;

  const cmd = cmdName.toLowerCase();
  const ctx = {
    env,
    operationId: Number.isInteger(update.update_id) ? `update:${update.update_id}` : null,
    private: priv,
    chat: m.chat.id,
    uid: m.from.id,
    uname: [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || 'بازیکن',
    args: parts.slice(1),
    rawArgs: isCommand ? m.text.trim().replace(/^\S+\s*/, '') : m.text,
    msgId: m.message_id,
    reply: !priv && m.reply_to_message ? m.reply_to_message.from || null : null,
    replyMsg: m.reply_to_message || null,
    anonAdmin: !priv && m.from.id === ANON_ADMIN_ID && m.sender_chat?.id === m.chat.id,
  };

  if (!isCommand) {
    return handleSelectionText(ctx, m.text);
  }

  // Selection deep links are rate limited by their own (stricter) category,
  // including the group-chat case that only explains private selection.
  if (cmd === 'start' && ctx.args[0]?.startsWith('cs_')) {
    return startCharacterSelection(ctx, ctx.args[0]);
  }

  const handler = own(HANDLERS, cmd);
  if (!handler) {
    const malformed = await consumeRateLimit(env, 'malformed', `${ctx.chat}:${ctx.uid}`);
    // Unknown commands stay silent. Log only the first malformed request in
    // each window so a malformed-command flood cannot produce a log storm.
    if (malformed.count === 1) {
      await logEvent(env, {
        chat: ctx.chat,
        user: ctx.uid,
        kind: 'event',
        text: 'malformed-command',
        data: { command: String(m.text || '').slice(0, 80) },
      });
    }
    return;
  }

  const category = commandRateCategory(cmd);
  const limit = await consumeRateLimit(env, category, `${ctx.chat}:${ctx.uid}`);
  if (!limit.allowed) {
    // One notice per window; further attempts are dropped before Telegram and
    // before another log write. The window resets automatically, so this is a
    // temporary slowdown rather than a permanent user restriction.
    if (limit.noticeAllowed) {
      await logEvent(env, {
        chat: ctx.chat,
        user: ctx.uid,
        kind: 'event',
        text: 'rate-limited',
        data: { category, retry_after: limit.retryAfter, command: cmd },
      });
      await say(ctx, `⏳ کمی آرام‌تر! این دستور را چند ثانیه دیگر دوباره بزن (${Math.max(1, limit.retryAfter)} ثانیه).`);
    }
    return;
  }

  if (QUIET_REPEAT_COMMANDS.has(cmd) &&
      readCommandDuplicates.isDuplicate(`${ctx.chat}:${ctx.uid}:${cmd}:${ctx.rawArgs}`)) {
    return;
  }

  await logEvent(env, { chat: ctx.chat, user: ctx.uid, kind: 'in', msgId: ctx.msgId, text: m.text });

  if (!priv && CATALOG_SYNC_COMMANDS.has(cmd)) {
    await syncPlayerCatalogCaps(env, m.chat.id);
  }
  await handler(ctx);
}

// Explicit registry: commands stay separate from their implementation modules.
const HANDLERS = {
  start: help, help, newgame, chars, team, begin, endgame, techs, defenses,
  power, attack, defend, nodefend, status, buff, effect, recover, rules,
  bug: R.bug, report: R.bug, باگ: R.bug, مشکل: R.bug,
  bugs: R.bugs, bugshow: R.bugshow, bugdone: R.bugdone, bugopen: R.bugopen,
  bugexport: R.bugexport, logs: R.logs, id: R.id,
};

export { attack, defend, nodefend };
