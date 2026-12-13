// Structured server-side logging helpers.
//
// These logs go to the Worker runtime (Wrangler tail / observability), not to
// Telegram and not to unauthenticated callers. They never include the bot token,
// webhook secrets, authorization headers or message arguments. D1-backed user
// logs stay in log.js; this module is for operational events only.

const MAX_FIELD_STRING = 800;
const MAX_ERROR_MESSAGE = 400;

// Telegram Bot API URLs and standalone bot tokens.
const TELEGRAM_BOT_URL = /https:\/\/api\.telegram\.org\/bot[^/\s]+\/?/gi;
// Bot tokens appear both standalone and prefixed with "bot" in API URLs/logs.
const TELEGRAM_TOKEN = /(?:bot)?\d{6,}:[A-Za-z0-9_-]{20,}/g;
// Query strings and common key/value secret forms.
const SECRET_QUERY = /([?&](?:token|secret|key|password|auth)=)[^&\s]+/gi;
const SECRET_KEY_VALUE = /\b((?:bot_?token|health_?token|webhook_?secret|authorization|password|secret|token)\s*[:=]\s*)[^\s,;]+/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const AUTH_HEADER = /((?:authorization|x-telegram-bot-api-secret-token)\s*[:=]\s*)[^\s,;]+/gi;

export function redactSensitive(value) {
  let text = String(value ?? '');
  text = text.replace(TELEGRAM_BOT_URL, 'https://api.telegram.org/bot[redacted]/');
  text = text.replace(TELEGRAM_TOKEN, '[redacted]');
  text = text.replace(SECRET_QUERY, '$1[redacted]');
  text = text.replace(SECRET_KEY_VALUE, '$1[redacted]');
  text = text.replace(BEARER, '$1[redacted]');
  text = text.replace(AUTH_HEADER, '$1[redacted]');
  return text;
}

export function safeErrorMessage(value, max = MAX_ERROR_MESSAGE) {
  const text = redactSensitive(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function errorSummary(error) {
  if (error == null) return { name: 'Error', message: 'unknown error' };

  const summary = {
    name: safeErrorMessage(error.name || 'Error', 80),
    message: safeErrorMessage(error.message || error.description || error, MAX_ERROR_MESSAGE),
  };

  if (error.code != null) summary.code = safeErrorMessage(error.code, 80);
  const status = Number(error.status);
  if (Number.isFinite(status) && status > 0) summary.status = status;
  if (error.method) summary.method = safeErrorMessage(error.method, 80);
  const retryAfter = Number(error.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) summary.retry_after = retryAfter;
  if (error.telegramDelivery === true) summary.delivery = true;
  return summary;
}

function sanitizeValue(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return safeErrorMessage(value, MAX_FIELD_STRING);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object' && depth < 3) {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 40)) {
      out[safeErrorMessage(key, 80)] = sanitizeValue(item, depth + 1);
    }
    return out;
  }
  return safeErrorMessage(value, 80);
}

// Emit one JSON line. Logging must never throw or change controller behaviour.
export function serverEvent(event, fields = {}, level = 'info') {
  const entry = {
    event: safeErrorMessage(event, 100),
    ts: new Date().toISOString(),
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    entry[safeErrorMessage(key, 80)] = sanitizeValue(value);
  }

  let line;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({ event: entry.event, ts: entry.ts, detail: 'unserializable_log_fields' });
  }

  const write = level === 'error'
    ? console.error
    : level === 'warn'
      ? console.warn
      : console.info;
  try {
    write.call(console, line);
  } catch {
    // Observability is best effort.
  }
  return entry;
}

export function sqlFingerprint(sql) {
  const text = String(sql || '').replace(/\s+/g, ' ').trim();
  const verb = (text.match(/^([A-Za-z]+)/) || [])[1] || 'sql';
  const table = (text.match(/\b(?:FROM|INTO|UPDATE|TABLE|JOIN)\s+([A-Za-z_][\w]*)/i) || [])[1] || '';
  return `${verb.toUpperCase()}${table ? ` ${table}` : ''}`.slice(0, 100);
}

const recentDbErrors = new Map();
const DB_ERROR_LOG_INTERVAL_MS = 5000;
const MAX_DB_ERROR_KEYS = 200;

// D1 errors are logged once per statement/error pair in a short window. A
// repeated legacy-schema fallback or a retry loop cannot flood the logs.
export function logDbFailure({ operation = 'db', sql = '' } = {}, error) {
  const summary = errorSummary(error);
  const fingerprint = sqlFingerprint(sql);
  const key = `${operation}:${fingerprint}:${summary.name}:${summary.message}`;
  const now = Date.now();
  const previous = recentDbErrors.get(key);
  if (previous != null && now - previous < DB_ERROR_LOG_INTERVAL_MS) return;

  recentDbErrors.set(key, now);
  if (recentDbErrors.size > MAX_DB_ERROR_KEYS) recentDbErrors.clear();

  const schemaIssue = /no such table|no such column|no column named/i.test(summary.message);
  const constraint = /unique constraint|constraint failed|constraint violation/i.test(summary.message);
  serverEvent('db_error', {
    operation,
    statement: fingerprint,
    schema_issue: schemaIssue,
    constraint,
    error: summary,
  }, schemaIssue || constraint ? 'warn' : 'error');
}

export function logTelegramFailure(context, error) {
  serverEvent('telegram_api_failure', {
    ...context,
    error: errorSummary(error),
  }, 'error');
}
