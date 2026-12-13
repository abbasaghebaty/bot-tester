import { first, run } from '../../db.js';
import { searchCharacters } from '../../data/registry/search.js';
import {
  getCharacterById,
  getCharacterByKey,
  getTechniquesByCharacter,
} from '../../data/registry/index.js';
import {
  createSelectionRequest,
  getActiveSelectionRequest,
  validateSelectionRequest,
  updateSelectionSearch,
  setSelectionCandidate,
  completeCharacterSelection,
  cancelSelectionRequest,
  normalizeBotUsername,
} from './requests.js';
import { send, answerCallback, esc } from '../../telegram.js';
import { refreshBattlePanel } from '../ui/panel.js';
import { sendResult, sendTracked, sendTrackedKeyboard, clearTrackedKind } from '../cleanup.js';
import { consumeRateLimit, createDuplicateGuard } from '../../rate-limit.js';
import { logEvent } from '../../log.js';

const PAGE_SIZE = 5;

// Short-lived duplicate guards: deep-link double taps, repeated identical
// searches and repeated clicks on the same selection button. Expiry is quick,
// so the user can legitimately retry after a moment.
const duplicateStarts = createDuplicateGuard({ windowMs: 3000, maxEntries: 300 });
const duplicateSearches = createDuplicateGuard({ windowMs: 1500, maxEntries: 300 });
const duplicateChoices = createDuplicateGuard({ windowMs: 1200, maxEntries: 300 });

function retryText(result) {
  return `⏳ کمی آرام‌تر! چند ثانیه دیگر دوباره تلاش کن (${Math.max(1, result.retryAfter)} ثانیه).`;
}

// Every selection UI message (instruction, search page, confirmation) for one
// request is tracked under one kind. Sending the next step rotates the previous
// keyboard, so outdated private messages do not pile up.
function selectionKind(requestId) {
  return `sel:${requestId}`;
}

async function clearSelectionMessages(env, chatId, request, extraMessageIds = []) {
  if (!request?.request_id) return 0;
  let tracked = 0;
  try {
    const row = await first(env.DB,
      'SELECT COUNT(*) AS n FROM bot_msgs WHERE chat_id=? AND kind=?',
      chatId, selectionKind(request.request_id));
    tracked = Number(row?.n || 0);
  } catch {
    // Tracking is best effort; fall back to the legacy prompt id below.
  }
  // Only reuse the legacy prompt id when this request has no tracked messages.
  // Otherwise an already-deleted prompt would be sent to Telegram a second time.
  const fallback = tracked === 0 && request.prompt_message_id
    ? [request.prompt_message_id]
    : [];
  return clearTrackedKind(env, chatId, selectionKind(request.request_id), [
    ...fallback,
    ...extraMessageIds,
  ]);
}

function privateSelectionLink(env, payload) {
  const sessionId = String(payload ?? '').replace(/^cs_/, '');
  if (!/^[a-f0-9]{32}$/i.test(sessionId)) throw new Error('Invalid selection payload');
  return `https://t.me/${normalizeBotUsername(env?.BOT_USERNAME)}?start=cs_${sessionId}`;
}

function privateEntryText(env, payload) {
  let link = '';
  try {
    link = privateSelectionLink(env, payload);
  } catch {
    // A missing BOT_USERNAME must not produce an incomplete URL.
  }
  if (!link) {
    return 'انتخاب کاراکتر در پیوی ربات انجام می‌شود. اگر ربات را استارت نکرده‌ای، ابتدا Start را بزن و از پنل گروه دوباره دکمه‌ی انتخاب کاراکتر را بزن.';
  }
  return [
    '🔒 انتخاب کاراکتر در پیوی ربات انجام می‌شود.',
    'برای باز کردن پیوی و ادامه، روی این لینک بزن:',
    link,
    '',
    'اگر ربات را قبلاً استارت نکرده‌ای، بعد از باز شدن پیوی دکمه‌ی Start را بزن.',
  ].join('\n');
}

function selectionPromptMarkup(requestId) {
  return { inline_keyboard: [[{ text: 'لغو انتخاب', callback_data: `cs:x:${requestId}` }]] };
}

export async function startCharacterSelection(ctx, payload) {
  // Apply the stricter selection budget before the private-chat explanation or
  // any game/request lookup. Group deep links therefore cannot be used to spam
  // "open the bot in private" messages.
  const limit = await consumeRateLimit(ctx.env, 'selection_start', ctx.uid);
  if (!limit.allowed) {
    if (limit.noticeAllowed) await send(ctx.env, ctx.chat, retryText(limit));
    return;
  }

  await logEvent(ctx.env, {
    chat: ctx.chat,
    user: ctx.uid,
    kind: 'event',
    text: 'selection-start',
    data: { private: ctx.private },
  });

  if (!ctx.private) {
    // The panel button normally opens the private chat directly. If someone
    // runs the command in the group (or has never started the bot), give them
    // a tappable deep link instead of a dead-end sentence.
    return send(ctx.env, ctx.chat, privateEntryText(ctx.env, payload));
  }

  // A double tap on the same deep link should not replace the request twice.
  if (duplicateStarts.isDuplicate(`${ctx.uid}:${String(payload ?? '')}`)) return;

  const previous = await getActiveSelectionRequest(ctx.env, ctx.uid, ctx.chat);
  const result = await createSelectionRequest(ctx.env, {
    payload,
    userId: ctx.uid,
    privateChatId: ctx.chat,
    userName: ctx.uname,
    promptMessageId: ctx.msgId,
  });
  if (!result.ok) {
    return send(ctx.env, ctx.chat,
      result.reason === 'invalid_link'
        ? 'لینک انتخاب معتبر نیست. از پنل گروه دوباره دکمه‌ی «👤 انتخاب کاراکتر» را بزن.'
        : 'این لینک مربوط به مسابقه‌ای قدیمی است یا لابی آن بسته شده. از پنل فعلی گروه دوباره دکمه‌ی «👤 انتخاب کاراکتر» را بزن.\nاگر پیام انتخاب را نمی‌بینی، ابتدا ربات را در پیوی استارت کن و دوباره تلاش کن.');
  }

  const kind = selectionKind(result.request.request_id);
  const sent = await sendTrackedKeyboard(
    ctx.env,
    ctx.chat,
    'نام فارسی، نام انگلیسی یا کد کاراکتر را بفرست. برای تغییر انتخاب هم می‌توانی کاراکتر دیگری جست‌وجو کنی.\nبرای لغو، دکمه‌ی زیر را بزن.',
    selectionPromptMarkup(result.request.request_id),
    kind,
  );
  await run(ctx.env.DB,
    'UPDATE character_selection_requests SET prompt_message_id=? WHERE request_id=? AND status=\'pending\'',
    sent.result.message_id, result.request.request_id);

  // A replacement /start should not leave the previous request UI behind.
  // Clearing happens after the new prompt is delivered so a failed send cannot
  // delete the only usable entry point.
  if (previous && previous.request_id !== result.request.request_id) {
    await clearSelectionMessages(ctx.env, ctx.chat, previous);
  }
}

async function showSearchResults(env, request, query, offset = 0) {
  const result = searchCharacters(query, { limit: PAGE_SIZE, offset });
  const kind = selectionKind(request.request_id);
  if (!result.total) {
    return sendTracked(env, request.private_chat_id,
      'کاراکتری با این نام یا کد پیدا نشد. املای دیگری را امتحان کن یا کد اختصاصی را بفرست.',
      undefined, kind);
  }

  const rows = result.items.map(({ character, matchType, distance }) => [{
    text: `${character.name.fa} · ${character.code}`.slice(0, 60),
    callback_data: `cs:s:${request.request_id}:${character.id}`,
  }]);

  const navigation = [];
  if (offset > 0) navigation.push({
    text: 'صفحه قبل',
    callback_data: `cs:p:${request.request_id}:${Math.max(0, offset - PAGE_SIZE)}`,
  });
  if (result.hasMore) navigation.push({
    text: 'صفحه بعد',
    callback_data: `cs:p:${request.request_id}:${offset + PAGE_SIZE}`,
  });
  if (navigation.length) rows.push(navigation);
  rows.push([{ text: 'لغو', callback_data: `cs:x:${request.request_id}` }]);

  const exact = result.items.every((item) => item.matchType !== 'fuzzy');
  const heading = exact ? 'نتایج منطبق:' : 'پیشنهادهای نزدیک (برای انتخاب، خودت روی مورد درست بزن):';
  return sendTrackedKeyboard(env, request.private_chat_id,
    `${heading}\nنتیجه ${offset + 1} تا ${offset + result.items.length} از ${result.total}`,
    { inline_keyboard: rows }, kind);
}

export async function handleSelectionText(ctx, text) {
  if (!ctx.private) return false;

  // Limit before the request lookup (which also expires stale rows) so a
  // private-text flood cannot generate unbounded D1 reads/writes.
  const limit = await consumeRateLimit(ctx.env, 'selection_search', ctx.uid);
  if (!limit.allowed) {
    if (limit.noticeAllowed) await send(ctx.env, ctx.chat, retryText(limit));
    return true;
  }

  const request = await getActiveSelectionRequest(ctx.env, ctx.uid, ctx.chat);
  if (!request) {
    // Expired or already-used selection links used to leave private text
    // unanswered. Only guide users who actually had a recent selection request;
    // unrelated private chatter stays silent instead of getting bot noise.
    const recent = await first(ctx.env.DB,
      "SELECT 1 AS present FROM character_selection_requests WHERE user_id=? AND private_chat_id=? AND created_at>=datetime('now','-1 day') LIMIT 1",
      ctx.uid, ctx.chat);
    if (!recent) return false;
    await send(ctx.env, ctx.chat,
      'درخواست انتخاب فعالی نداری یا مهلت آن تمام شده.\nاز پنل گروه دکمه‌ی «👤 انتخاب کاراکتر» را بزن و دوباره تلاش کن.\nاگر ربات را تازه باز کرده‌ای، ابتدا دکمه‌ی Start را بزن.');
    return true;
  }

  const query = String(text || '').trim();
  if (!query) {
    await send(ctx.env, ctx.chat, 'نام یا کد کاراکتر را بفرست.');
    return true;
  }

  if (duplicateSearches.isDuplicate(`${ctx.uid}:${query}`)) return true;

  await logEvent(ctx.env, { chat: ctx.chat, user: ctx.uid, kind: 'in', msgId: ctx.msgId, text });

  const normalized = query.slice(0, 100);
  if (normalized !== request.search_query) {
    await updateSelectionSearch(ctx.env, request, normalized);
    // The update only changes these two fields; reuse the row instead of a
    // second SELECT after every search.
    await showSearchResults(ctx.env,
      { ...request, search_query: normalized, selected_char_key: null }, normalized, 0);
  } else {
    await showSearchResults(ctx.env, request, normalized, 0);
  }
  return true;
}

function renderCharacterConfirmation(character) {
  const techniques = getTechniquesByCharacter(character)
    .map((item) => item.name.fa)
    .join('، ') || 'بدون تکنیک ثبت‌شده';
  return [
    '<b>تأیید کاراکتر</b>',
    `نام: ${esc(character.name.fa)}`,
    `کد: <code>${esc(character.code)}</code>`,
    `❤️ حداکثر HP: ${character.stats.hp}`,
    `🔮 حداکثر NP: ${character.stats.np}`,
    `تکنیک‌ها: ${esc(techniques)}`,
    '',
    'با تأیید، انتخابت در لابی ثبت می‌شود. اگر قبلاً بازیکن این لابی باشی، مقدار فعلی HP و NP فقط در صورت بالاتر بودن از سقف جدید محدود می‌شود.',
  ].join('\n');
}

export async function handleSelectionCallback(query, env) {
  const data = String(query.data || '');
  const message = query.message;
  const userId = query.from?.id;

  if (!userId) {
    return answerCallback(env, query.id, 'این دکمه فقط در پیوی و برای صاحب درخواست معتبر است.', true);
  }

  // Limit before validating the message/data shape, so malformed or repeated
  // selection callbacks cannot spam alert answers or D1 reads.
  const limit = await consumeRateLimit(env, 'selection_choice', userId);
  if (!limit.allowed) {
    if (!limit.noticeAllowed) return answerCallback(env, query.id);
    return answerCallback(env, query.id, retryText(limit), true);
  }

  if (!message || message.chat?.type !== 'private' || !data.startsWith('cs:')) {
    return answerCallback(env, query.id, 'این دکمه فقط در پیوی و برای صاحب درخواست معتبر است.', true);
  }

  if (duplicateChoices.isDuplicate(`${userId}:${data}`)) {
    return answerCallback(env, query.id);
  }

  const [, action, requestId, value] = data.split(':');
  const checked = await validateSelectionRequest(env, requestId, userId, message.chat.id);
  if (!checked.ok) {
    // Expired/closed requests belong to this user and private chat, so their
    // outdated keyboards can be removed safely. An inactive request may belong
    // to another user (forwarded callback) and is left untouched.
    if (checked.reason === 'expired_request' || checked.reason === 'session_closed') {
      await clearSelectionMessages(env, message.chat.id, { request_id: requestId }, [message.message_id]);
    }
    return answerCallback(env, query.id,
      checked.reason === 'expired_request' ? 'مهلت درخواست تمام شده. از پنل گروه دوباره دکمه‌ی انتخاب کاراکتر را بزن.' :
        checked.reason === 'session_closed' ? 'این لابی بسته شده یا مسابقه تغییر کرده. از پنل فعلی گروه دوباره دکمه‌ی انتخاب کاراکتر را بزن.' :
          'این درخواست دیگر فعال نیست. از پنل فعلی گروه دوباره دکمه‌ی انتخاب کاراکتر را بزن.',
      true);
  }
  const request = checked.request;

  if (action === 'x') {
    await cancelSelectionRequest(env, request);
    await clearSelectionMessages(env, message.chat.id, request, [message.message_id]);
    await answerCallback(env, query.id, 'درخواست لغو شد.');
    return send(env, message.chat.id, 'انتخاب کاراکتر لغو شد. برای شروع دوباره از پنل گروه اقدام کن.');
  }

  if (action === 'p') {
    const offset = Math.max(0, Math.min(10000, Number(value) || 0));
    const current = await first(env.DB,
      'SELECT * FROM character_selection_requests WHERE request_id=?',
      requestId);
    await answerCallback(env, query.id, 'صفحه نتایج');
    return showSearchResults(env, current, current.search_query, offset);
  }

  if (action === 's') {
    const character = getCharacterById(value);
    if (!character || !character.active || character.hidden) {
      return answerCallback(env, query.id, 'این کاراکتر قابل انتخاب نیست.', true);
    }
    const saved = await setSelectionCandidate(env, request, character.key);
    if (!saved) return answerCallback(env, query.id, 'درخواست تغییر کرده؛ دوباره جست‌وجو کن.', true);
    await answerCallback(env, query.id, 'کاراکتر انتخاب شد؛ تأیید نهایی لازم است.');
    return sendTrackedKeyboard(env, message.chat.id, renderCharacterConfirmation(character), {
      inline_keyboard: [[
        { text: 'تأیید و ثبت', callback_data: `cs:y:${requestId}` },
        { text: 'لغو', callback_data: `cs:x:${requestId}` },
      ]],
    }, selectionKind(request.request_id));
  }

  if (action === 'y') {
    const selected = getCharacterByKey(request.selected_char_key);
    if (!selected || !selected.active || selected.hidden) {
      return answerCallback(env, query.id, 'ابتدا یک کاراکتر معتبر انتخاب کن.', true);
    }
    const result = await completeCharacterSelection(env, request, selected);
    if (!result.applied) {
      return answerCallback(env, query.id, 'ثبت انجام نشد؛ احتمالاً لابی بسته شده یا درخواست هم‌زمان تغییر کرده است.', true);
    }
    await clearSelectionMessages(env, message.chat.id, request, [message.message_id]);
    await answerCallback(env, query.id, 'انتخاب ثبت شد.');
    await send(env, message.chat.id,
      `✅ ${esc(selected.name.fa)} برای این مسابقه ثبت شد.\n❤️ ${result.player.hp}/${result.player.max_hp}  🔮 ${result.player.np}/${result.player.max_np}`);
    await refreshBattlePanel(env, request.chat_id);
    // Persistence succeeded before this group status update; a Telegram
    // failure here must not cause the selection to be reported as failed.
    try {
      await sendResult(env, request.chat_id,
        `✅ ${esc(result.player.name)} کاراکتر ${esc(selected.name.fa)} را انتخاب کرد.`);
    } catch (error) {
      console.error('selection group confirmation failed:', error?.message || error);
    }
    return;
  }

  return answerCallback(env, query.id, 'عملیات انتخاب ناشناخته است.', true);
}
