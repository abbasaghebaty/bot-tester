// پاک‌سازی پیام‌های قدیمی ربات در گروه تا گروه پر نشود.
// مالک واحد چرخه‌ی عمر پیام‌های موقت (bot_msgs) همین ماژول است:
// - result: نتیجه‌ی حمله/دفاع (فقط آخرین نتیجه می‌ماند)
// - prompt: پیام نوبت با دکمه‌ها (فقط آخرین پیام نوبت می‌ماند)
// - def:<user_id>: پیام دفاع همان بازیکن
import { all, first, run } from '../db.js';
import { send, sendKeyboard, deleteMessage } from '../telegram.js';

// هیچ‌وقت نباید بازی را خراب کند؛ هر خطایی فقط لاگ می‌شود.
// A message is deleted from Telegram at most once per cleanup, even if it was
// tracked twice. Rows are still removed afterwards so a failed Telegram delete
// is never retried forever by a later rotation.
async function deleteRows(env, chat, rows) {
  const seen = new Set();
  for (const row of rows) {
    const messageId = Number(row?.message_id);
    if (!Number.isInteger(messageId) || messageId <= 0 || seen.has(messageId)) continue;
    seen.add(messageId);
    await deleteMessage(env, chat, messageId);
  }
  for (const row of rows) {
    if (!row?.id) continue;
    try {
      await run(env.DB, 'DELETE FROM bot_msgs WHERE id=?', row.id);
    } catch (error) {
      console.error('Could not remove tracked bot message row:', error?.message || error);
    }
  }
}

function positiveIds(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function trackMessage(env, chat, messageId, kind) {
  if (!messageId || !kind) return;
  try {
    await run(env.DB, 'INSERT INTO bot_msgs (chat_id, message_id, kind) VALUES (?,?,?)', chat, messageId, kind);
  } catch (error) {
    console.error('Could not track bot message:', error?.message || error);
  }
}

async function rotate(env, chat, messageId, kind) {
  try {
    if (!messageId) return;
    const old = await all(env.DB,
      'SELECT id, message_id FROM bot_msgs WHERE chat_id=? AND kind=?', chat, kind);
    // A retried send can theoretically return an id that was already tracked.
    // Never delete the message we are about to make current, and never track it twice.
    const previous = old.filter((row) => Number(row.message_id) !== Number(messageId));
    if (previous.length !== old.length) {
      await deleteRows(env, chat, previous);
      return;
    }
    await run(env.DB, 'INSERT INTO bot_msgs (chat_id, message_id, kind) VALUES (?,?,?)', chat, messageId, kind);
    await deleteRows(env, chat, previous);
  } catch (e) {
    console.error('rotate failed (did you create bot_msgs?):', e?.message || e);
  }
}

// پاک‌کردن نتیجه‌ی قبلی پیش از شروع تاس بعدی؛ فقط پیام‌های نتیجه‌ی ثبت‌شده حذف می‌شوند.
export async function clearResults(env, chat) {
  try {
    const old = await all(env.DB,
      'SELECT id, message_id FROM bot_msgs WHERE chat_id=? AND kind=?', chat, 'result');
    await deleteRows(env, chat, old);
  } catch (e) {
    console.error('clearResults failed:', e?.message || e);
  }
}

// Send a normal message and make it the only tracked message of its kind.
export async function sendTracked(env, chat, text, replyTo, kind) {
  const r = await send(env, chat, text, replyTo);
  await rotate(env, chat, r.result?.message_id, kind);
  return r;
}

// Send a keyboard message and make it the only tracked message of its kind.
// Selection steps and defense prompts reuse this owner instead of inventing a
// second cleanup path.
export async function sendTrackedKeyboard(env, chat, text, markup, kind) {
  const r = await sendKeyboard(env, chat, text, markup);
  await rotate(env, chat, r.result?.message_id, kind);
  return r;
}

export async function sendResult(env, chat, text, replyTo) {
  return sendTracked(env, chat, text, replyTo, 'result');
}

export async function sendPrompt(env, chat, text, markup) {
  return sendTrackedKeyboard(env, chat, text, markup, 'prompt');
}

// حذف همه‌ی پیام‌های ردیابی‌شده‌ی یک نوع مشخص (مثلاً پیام نوبت).
// `extraMessageIds` lets a caller remove a bot-owned callback message that may
// predate tracking. Duplicates (including ids already tracked) are ignored.
export async function clearTrackedKind(env, chat, kind, extraMessageIds = []) {
  try {
    const rows = await all(env.DB,
      'SELECT id, message_id FROM bot_msgs WHERE chat_id=? AND kind=?', chat, kind);
    const tracked = new Set(positiveIds(rows.map((row) => row.message_id)));
    const extras = positiveIds(extraMessageIds).filter((id) => !tracked.has(id));
    const targets = [
      ...rows.map((row) => ({ id: row.id, message_id: row.message_id })),
      ...extras.map((messageId) => ({ id: null, message_id: messageId })),
    ];
    await deleteRows(env, chat, targets);
    return rows.length;
  } catch (e) {
    console.error('clearTrackedKind failed:', e?.message || e);
    return 0;
  }
}

export async function clearTurnPrompt(env, chat) {
  return clearTrackedKind(env, chat, 'prompt');
}

export async function clearAllDefensePrompts(env, chat) {
  try {
    const rows = await all(env.DB,
      "SELECT id, message_id FROM bot_msgs WHERE chat_id=? AND kind LIKE 'def:%'", chat);
    await deleteRows(env, chat, rows);
    return rows.length;
  } catch (e) {
    console.error('clearAllDefensePrompts failed:', e?.message || e);
    return 0;
  }
}

// حذف یک پیام مشخص (مثلاً پیام نوبتی که کارش تمام شده)
export async function dropMessage(env, chat, messageId) {
  try {
    await deleteMessage(env, chat, messageId);
    await run(env.DB, 'DELETE FROM bot_msgs WHERE chat_id=? AND message_id=?', chat, messageId);
  } catch (e) {
    console.error('dropMessage failed:', e?.message || e);
  }
}

// Permanently remove the pinned lobby/battle panel message tracked in battle_ui.
// Used only when a game is recreated; normal game end keeps the panel visible.
export async function clearBattlePanel(env, chat) {
  try {
    const row = await first(env.DB, 'SELECT message_id FROM battle_ui WHERE chat_id=?', chat);
    if (row?.message_id) await deleteMessage(env, chat, row.message_id);
    await run(env.DB, 'DELETE FROM battle_ui WHERE chat_id=?', chat);
  } catch (e) {
    console.error('clearBattlePanel failed:', e?.message || e);
  }
}

// پاک کردن همه‌ی پیام‌های ردیابی‌شده‌ی این چت (مثلاً بعد از لغو بازی)
export async function purgeAll(env, chat) {
  try {
    const old = await all(env.DB, 'SELECT id, message_id FROM bot_msgs WHERE chat_id=?', chat);
    await deleteRows(env, chat, old);
  } catch (e) {
    console.error('purgeAll failed:', e?.message || e);
  }
}
