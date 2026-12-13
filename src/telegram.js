// ============================================================
// src/telegram.js
// همه‌ی ارتباط با API تلگرام اینجاست: ارسال پیام، کیبورد، ویرایش،
// پین، حذف پیام، پاسخ به دکمه‌ها و ارسال فایل.
// Retry/backoff/429 handling is bounded and never logs the bot token.
// ============================================================
import { logEvent, plain } from './log.js';
import { errorSummary, logTelegramFailure, serverEvent } from './observability.js';

// --- escape کردن متن برای parse_mode=HTML ---
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// --- تگ کردن بازیکن (دامی‌ها آیدی منفی دارند و لینک ندارند) ---
export function mention(p) {
  if (!p) return 'بازیکنی نیست';
  if (p.user_id < 0) return `<b>${esc(p.name)} (d${-p.user_id})</b>`;
  return `<a href="tg://user?id=${p.user_id}">${esc(p.name)}</a>`;
}

// A Telegram delivery failure after a successful database commit must be
// distinguishable from a handler/DB failure. The webhook layer uses this flag
// to avoid replaying state-changing work that has already been committed.
export class TelegramError extends Error {
  constructor(message, { method, status = 0, description = '', retryAfter = null } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.telegramDelivery = true;
    this.method = method;
    this.status = status;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

export function isTelegramDeliveryError(error) {
  return error?.telegramDelivery === true;
}

// --- فراخوانی خام API تلگرام ---
export async function callTelegram(env, method, body) {
  const options = {
    method: 'POST',
    ...(body instanceof FormData
      ? { body }
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  };
  // Bound a stuck request; this is not a Telegram retry, just a network guard.
  if (typeof AbortSignal?.timeout === 'function') options.signal = AbortSignal.timeout(10000);

  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, options);
  let result;
  try {
    result = await response.json();
  } catch {
    // پاسخ JSON نبود؛ result خالی می‌ماند
  }
  return { response, result };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEFAULT_SEND_INTERVAL_MS = 1000;
const MAX_SEND_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_MAX_RETRY_WAIT_MS = 15000;
// Telegram normally includes retry_after on 429. If it does not, wait this
// long before the single allowed rate-limit retry instead of hammering.
const DEFAULT_RATE_LIMIT_FALLBACK_MS = 3000;
// A 429 is a shared bot/chat budget, not a transient one-off. Allow at most one
// retry per call, then hand the failure back to the caller.
const MAX_RATE_LIMIT_ATTEMPTS = 2;

// Bounded rate-limit log throttle (one write per method per few seconds).
const rateLimitLogAt = new Map();

function numberSetting(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function sendIntervalMs(env) {
  return numberSetting(env?.TELEGRAM_SEND_INTERVAL_MS, DEFAULT_SEND_INTERVAL_MS, 0);
}

function retryBaseMs(env) {
  return numberSetting(env?.TELEGRAM_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS, 1);
}

function maxRetryWaitMs(env) {
  return numberSetting(env?.TELEGRAM_MAX_RETRY_WAIT_MS, DEFAULT_MAX_RETRY_WAIT_MS, 1);
}

function rateLimitFallbackMs(env) {
  return numberSetting(env?.TELEGRAM_RATE_LIMIT_FALLBACK_MS, DEFAULT_RATE_LIMIT_FALLBACK_MS, 1);
}

function failure(message, { method, status = 0, description = '', retryAfter = null } = {}) {
  return new TelegramError(message, { method, status, description, retryAfter });
}

async function recordRateLimit(env, method, retryAfter, attempt) {
  // A 429 storm could otherwise produce one D1 log write per attempt. Keep one
  // event per method every few seconds; the in-memory guard is best effort and
  // the retry/limit behaviour itself is unaffected.
  const now = Date.now();
  const key = String(method || 'unknown');
  if (now - (rateLimitLogAt.get(key) || 0) < 5000) return;
  rateLimitLogAt.set(key, now);
  try {
    await logEvent(env, {
      kind: 'event',
      text: 'telegram-rate-limit',
      data: { method, retry_after: retryAfter, attempt },
    });
  } catch {
    // Logging must never turn a rate limit into a fatal error.
  }
}

// Bounded retry for transient Telegram/network failures.
// - 429 waits for retry_after (never retries earlier).
// - 5xx and network errors use bounded exponential backoff.
// - 4xx parse/authorization errors are returned immediately so callers can
//   apply their own fallback (for example, plain-text resend).
async function callWithRetry(env, method, body) {
  const base = retryBaseMs(env);
  const maxWait = maxRetryWaitMs(env);
  const fallbackRateLimitMs = rateLimitFallbackMs(env);
  let lastError = null;
  let rateLimitRetries = 0;

  const fail = (error, attempt) => {
    error.attempts = attempt;
    logTelegramFailure({ method, attempts: attempt }, error);
    return error;
  };

  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
    let response;
    let result;
    try {
      ({ response, result } = await callTelegram(env, method, body));
    } catch (error) {
      lastError = failure(`Telegram ${method} request failed: ${error?.message || 'network error'}`, {
        method, status: 0, description: 'network error',
      });
      if (attempt >= MAX_SEND_ATTEMPTS) throw fail(lastError, attempt);
      await sleep(Math.min(maxWait, base * (2 ** (attempt - 1))));
      continue;
    }

    if (response.ok && result?.ok) return { response, result };

    const status = Number(response.status || 0);
    const description = String(result?.description || '');
    // Telegram documents retry_after in the JSON body, but some proxies surface
    // it only as an HTTP Retry-After header. Prefer the body value.
    const headerRetryAfter = Number(
      typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : 0
    );
    const retryAfter = Number(result?.parameters?.retry_after || headerRetryAfter || 0);
    const retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : 0;
    const isRateLimit = status === 429 || retryAfter > 0;
    const isTransient = isRateLimit || status >= 500 || status === 0;

    lastError = failure(
      `Telegram ${method} failed (${status}): ${description || 'unknown error'}`,
      { method, status, description, retryAfter: retryAfter || null }
    );

    if (!isTransient || attempt >= MAX_SEND_ATTEMPTS) throw fail(lastError, attempt);

    if (isRateLimit) {
      rateLimitRetries += 1;
      await recordRateLimit(env, method, retryAfter, attempt);
      if (rateLimitRetries >= MAX_RATE_LIMIT_ATTEMPTS) throw fail(lastError, attempt);

      const waitMs = retryAfter > 0 ? retryAfterMs : fallbackRateLimitMs;
      // Never retry earlier than Telegram asked, and never sleep past the
      // bounded wait. Giving up is safer than an unbounded retry loop.
      if (waitMs > maxWait) throw fail(lastError, attempt);
      await sleep(Math.max(base, waitMs));
    } else {
      await sleep(Math.min(maxWait, base * (2 ** (attempt - 1))));
    }
  }

  lastError ||= failure(`Telegram ${method} failed`, { method });
  throw fail(lastError, MAX_SEND_ATTEMPTS);
}

// --- صف ارسال پیام برای هر چت + رعایت فاصله‌ی ارسال ---
// این صف فقط درون یک Worker isolate است و جای هماهنگی سراسری را نمی‌گیرد.
// هماهنگی واقعی 429 از پاسخ خود Telegram و retry_after انجام می‌شود.
const sendQueues = new Map();
const lastSendAt = new Map();

async function queuedSendMessage(env, chatId, body) {
  const key = String(chatId);
  const previous = sendQueues.get(key) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const interval = sendIntervalMs(env);
    const wait = Math.max(0, interval - (Date.now() - (lastSendAt.get(key) || 0)));
    if (wait) await sleep(wait);
    try {
      return await callWithRetry(env, 'sendMessage', body);
    } finally {
      lastSendAt.set(key, Date.now());
    }
  });

  sendQueues.set(key, task);
  try {
    return await task;
  } finally {
    if (sendQueues.get(key) === task) sendQueues.delete(key);
  }
}

function isParseEntityFailure(error) {
  return /parse entities/i.test(String(error?.description || error?.message || ''));
}

async function sendMessage(env, chatId, body) {
  try {
    return await queuedSendMessage(env, chatId, body);
  } catch (error) {
    if (!isParseEntityFailure(error)) throw error;
    serverEvent('telegram_parse_fallback', {
      operation: 'sendMessage',
      error: errorSummary(error),
    }, 'warn');
    const plainBody = { ...body, text: plain(body.text) };
    delete plainBody.parse_mode;
    return queuedSendMessage(env, chatId, plainBody);
  }
}

// --- ارسال پیام متنی (اگر HTML خراب بود، به‌صورت متن ساده دوباره می‌فرستد) ---
export async function send(env, chatId, text, replyTo) {
  if (!env.BOT_TOKEN) throw failure('BOT_TOKEN is not configured', { method: 'sendMessage' });
  const base = {
    chat_id: chatId,
    ...(replyTo == null ? {} : { reply_to_message_id: replyTo }),
    allow_sending_without_reply: true,
  };
  const { result } = await sendMessage(env, chatId, { ...base, text, parse_mode: 'HTML' });
  await logEvent(env, { chat: chatId, kind: 'out', msgId: result?.result?.message_id, text: plain(text) });
  return result;
}

// --- ارسال فایل (مثلاً خروجی گزارش‌ها) ---
export async function sendDocument(env, chatId, filename, content, caption = '', replyTo) {
  if (!env.BOT_TOKEN) throw failure('BOT_TOKEN is not configured', { method: 'sendDocument' });
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  if (replyTo != null) {
    form.append('reply_to_message_id', String(replyTo));
    form.append('allow_sending_without_reply', 'true');
  }
  form.append('document', new Blob([content], { type: 'application/json' }), filename);
  const { result } = await callWithRetry(env, 'sendDocument', form);
  await logEvent(env, { chat: chatId, kind: 'out', msgId: result?.result?.message_id, text: `[فایل] ${filename}` });
  return result;
}

// --- ارسال پیام همراه با دکمه‌های شیشه‌ای ---
export async function sendKeyboard(env, chatId, text, replyMarkup) {
  if (!env.BOT_TOKEN) throw failure('BOT_TOKEN is not configured', { method: 'sendMessage' });
  const { result } = await sendMessage(env, chatId, {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: replyMarkup,
    disable_web_page_preview: true,
  });
  await logEvent(env, { chat: chatId, kind: 'out', msgId: result?.result?.message_id, text: plain(text) });
  return result;
}

// --- ویرایش پیام (اگر محتوا تغییری نکرده باشد خطا حساب نمی‌شود) ---
export async function editMessage(env, chatId, messageId, text, replyMarkup) {
  const base = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    reply_markup: replyMarkup,
    disable_web_page_preview: true,
  };

  let attempt;
  try {
    attempt = await callWithRetry(env, 'editMessageText', base);
  } catch (error) {
    if (/message is not modified/i.test(String(error?.description || error?.message || ''))) return null;
    if (!isParseEntityFailure(error)) throw error;
    serverEvent('telegram_parse_fallback', {
      operation: 'editMessageText',
      error: errorSummary(error),
    }, 'warn');
    const plainBody = { ...base, text: plain(text) };
    delete plainBody.parse_mode;
    attempt = await callWithRetry(env, 'editMessageText', plainBody);
  }
  return attempt.result;
}

// --- پین کردن پیام (بدون نوتیفیکیشن) ---
export async function pinMessage(env, chatId, messageId) {
  const { result } = await callWithRetry(env, 'pinChatMessage', {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: true,
  });
  return result;
}

// --- پاسخ به کلیک روی دکمه (پاپ‌آپ یا اعلان کوچک) ---
export async function answerCallback(env, callbackId, text, showAlert = false) {
  try {
    const { result } = await callWithRetry(env, 'answerCallbackQuery', {
      callback_query_id: callbackId,
      text,
      show_alert: showAlert,
    });
    return result;
  } catch (error) {
    serverEvent('telegram_callback_answer_failed', {
      status: error?.status || 0,
      description: error?.description || String(error?.message || error),
    }, 'warn');
    return null;
  }
}

// --- حذف پیام؛ true اگر حذف شد، false اگر نشد (هیچ‌وقت خطا پرت نمی‌کند) ---
// Cleanup paths deliberately do not retry forever. A failed deletion is
// non-fatal; the tracked row is still removed by the caller.
export async function deleteMessage(env, chatId, messageId) {
  if (!chatId || !messageId) return false;
  try {
    const { response, result } = await callTelegram(env, 'deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
    if (response.ok && result?.ok) return true;
    const description = String(result?.description || '');
    if (!/message to delete not found|message can't be deleted/i.test(description)) {
      serverEvent('telegram_delete_failed', {
        status: response.status,
        description,
      }, 'warn');
    }
    return false;
  } catch (error) {
    serverEvent('telegram_delete_failed', {
      status: 0,
      description: String(error?.message || error),
    }, 'warn');
    return false;
  }
}
