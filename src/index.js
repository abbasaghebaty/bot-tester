// ============================================================
// src/index.js
// نقطه‌ی ورود ورکر: وبهوک تلگرام را می‌گیرد، اعتبارسنجی می‌کند،
// آپدیت تکراری را رد می‌کند و به handleUpdate می‌دهد.
// اگر خطایی رخ دهد در جدول logs ثبت و به چت اطلاع داده می‌شود.
// ============================================================
import { handleUpdate } from './commands.js';
import { first, run } from './db.js';
import { logEvent } from './log.js';
import { send, answerCallback, isTelegramDeliveryError } from './telegram.js';
import { healthReport } from './health.js';
import { errorSummary, serverEvent } from './observability.js';

// Health is private: it requires HEALTH_TOKEN and is never exposed anonymously.
function secureEqual(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

function authorizedHealth(req, env) {
  if (!env.HEALTH_TOKEN) return false;
  const header = req.headers.get('authorization') || '';
  const bearer = header.replace(/^Bearer\s+/i, '').trim();
  const query = new URL(req.url).searchParams.get('token') || '';
  return secureEqual(bearer, env.HEALTH_TOKEN) || secureEqual(query, env.HEALTH_TOKEN);
}

// The legacy table has only update_id, so a "done" status cannot be recorded.
// Detect that specific failure so callers can avoid UPDATEs on a missing column.
function isMissingColumn(error, column) {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes(column) &&
    (message.includes('no column named') || message.includes('no such column'));
}

// --- جلوگیری از پردازش دوباره‌ی یک آپدیت (تلگرام گاهی دوباره می‌فرستد) ---
// A reservation is explicit ("processing") so a Worker crash leaves an
// inspectable state instead of a successful update that silently disappeared.
async function reserveUpdate(env, id) {
  if (!Number.isInteger(id)) return { acquired: true, tracked: false, statusTracked: false };

  let r;
  let statusTracked = true;
  try {
    r = await run(
      env.DB,
      "INSERT OR IGNORE INTO processed_updates (update_id,status,reserved_at) VALUES (?, 'processing', datetime('now'))",
      id
    );
  } catch (e) {
    // A missing status column means the table predates migration 0004: dedupe
    // still works through update_id, but there is no status to update later.
    // A missing reserved_at (partially migrated table) keeps status tracking.
    statusTracked = !isMissingColumn(e, 'status');
    // Keep the original (safe) dedupe contract instead of failing open and
    // processing twice.
    try {
      r = await run(env.DB, 'INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)', id);
    } catch (legacyError) {
      serverEvent('update_reservation_unavailable', {
        update_id: id,
        error: errorSummary(legacyError),
      }, 'error');
      return { acquired: true, tracked: false, statusTracked: false };
    }
  }

  if ((r?.meta?.changes || 0) === 0) {
    let previous = null;
    try {
      previous = await first(env.DB,
        'SELECT status,reserved_at FROM processed_updates WHERE update_id=?', id);
    } catch {
      // The duplicate decision is still authoritative.
    }
    serverEvent('duplicate_update', {
      update_id: id,
      status: previous?.status || 'unknown',
      reserved_at: previous?.reserved_at || null,
    }, 'info');
    return { acquired: false, tracked: true, statusTracked };
  }

  // هر چند وقت یک‌بار آپدیت‌های موفق قدیمی پاک می‌شوند؛ رزروهای ناتمام
  // برای بررسی/بازیابی دستی باقی می‌مانند. این پاک‌سازی نباید رزرو را خراب کند.
  if (id % 20 === 0) {
    try {
      await run(env.DB,
        "DELETE FROM processed_updates WHERE update_id < ? AND status='done'", id - 2000);
    } catch {
      try {
        await run(env.DB, 'DELETE FROM processed_updates WHERE update_id < ?', id - 2000);
      } catch {
        // Best-effort housekeeping only.
      }
    }
  }
  return { acquired: true, tracked: true, statusTracked };
}

async function markUpdateDone(env, id) {
  if (!Number.isInteger(id)) return;
  try {
    await run(env.DB,
      "UPDATE processed_updates SET status='done' WHERE update_id=?", id);
  } catch (error) {
    // The handler already committed. Do not turn a bookkeeping failure into a
    // Telegram retry that could replay non-idempotent work.
    serverEvent('update_mark_done_failed', {
      update_id: id,
      error: errorSummary(error),
    }, 'warn');
  }
}

// Keep the reservation while a handler is running. Release it only on failure,
// so Telegram can retry the update; successful updates remain deduplicated.
async function releaseUpdate(env, id) {
  if (!Number.isInteger(id)) return;
  try {
    await run(env.DB,
      "DELETE FROM processed_updates WHERE update_id=? AND status<>'done'", id);
  } catch {
    // Legacy schema without a status column: the reservation is always
    // releasable on failure.
    await run(env.DB, 'DELETE FROM processed_updates WHERE update_id=?', id);
  }
}

export async function processUpdateOnce(env, id, handler) {
  const reservation = await reserveUpdate(env, id);
  if (!reservation.acquired) return false;
  try {
    await handler();
    if (reservation.tracked && reservation.statusTracked) await markUpdateDone(env, id);
    return true;
  } catch (error) {
    // A Telegram delivery error means the state-changing handler may already
    // have committed. Replaying it could duplicate lifecycle work, so keep the
    // reservation and let the webhook layer stop Telegram's retry loop.
    if (isTelegramDeliveryError(error)) {
      if (reservation.tracked && reservation.statusTracked) await markUpdateDone(env, id);
      throw error;
    }
    if (reservation.tracked) {
      try {
        await releaseUpdate(env, id);
      } catch (releaseError) {
        serverEvent('update_release_failed', {
          update_id: id,
          error: errorSummary(releaseError),
        }, 'warn');
      }
    }
    throw error;
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'GET') {
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        if (!authorizedHealth(req, env)) {
          return new Response('forbidden', { status: 403 });
        }
        let report;
        try {
          report = await healthReport(env);
        } catch (error) {
          serverEvent('health_report_failed', { error: errorSummary(error) }, 'error');
          return new Response(JSON.stringify({
            ok: false,
            checked_at: new Date().toISOString(),
            worker_available: true,
            db: false,
          }), {
            status: 503,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          });
        }
        return new Response(JSON.stringify(report), {
          status: report.ok ? 200 : 503,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      return new Response('anime-rpg-bot is running');
    }
    if (req.method !== 'POST') {
      return new Response('method not allowed', { status: 405 });
    }
    if (!env.BOT_TOKEN || !env.DB) {
      serverEvent('configuration_error', {
        missing_bot_token: !env.BOT_TOKEN,
        missing_db_binding: !env.DB,
      }, 'error');
      return new Response('server configuration error', { status: 500 });
    }
    if (env.WEBHOOK_SECRET && req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }

    let update;
    try {
      update = await req.json();
    } catch {
      return new Response('invalid JSON', { status: 400 });
    }

    try {
      const processed = await processUpdateOnce(
        env,
        update.update_id,
        () => handleUpdate(update, env)
      );
      if (!processed) return new Response('duplicate');
    } catch (e) {
      const deliveryFailure = isTelegramDeliveryError(e);
      serverEvent(deliveryFailure ? 'telegram_delivery_failure' : 'update_processing_failure', {
        update_id: update.update_id ?? null,
        method: e?.method || null,
        status: e?.status || null,
        error: errorSummary(e),
      }, 'error');

      const cb = update.callback_query;
      const m = update.message || cb?.message;
      const fromId = update.message?.from?.id ?? cb?.from?.id ?? 0;

      // ثبت خطا در لاگ
      let logId = null;
      try {
        logId = await logEvent(env, {
          chat: m?.chat?.id ?? 0,
          user: fromId,
          kind: 'error',
          msgId: m?.message_id ?? null,
          text: String(e?.stack || e?.message || e),
          data: {
            update_id: update.update_id ?? null,
            delivery_failure: deliveryFailure,
            telegram_method: e?.method || null,
            command: update.message?.text ?? null,
            callback: cb?.data ?? null,
          },
        });
      } catch (logError) {
        serverEvent('error_log_write_failed', { error: errorSummary(logError) }, 'warn');
      }

      // The database work may already be committed. Replaying the update would
      // risk duplicate game creation/session changes, so acknowledge Telegram
      // and leave an administrative trail instead of asking for a retry.
      if (deliveryFailure) {
        return new Response('ok');
      }

      // تشخیص اینکه خطا از خود دستور /bug بوده یا نه
      const command = String(update.message?.text || '')
        .trim()
        .split(/\s+/, 1)[0]
        .split('@')[0]
        .toLowerCase();
      const isBugCommand = ['/bug', '/report', '/باگ', '/مشکل'].includes(command);

      // اگر از دکمه بود، پاپ‌آپ خطا نشان بده
      if (cb?.id) {
        try {
          await answerCallback(env, cb.id, '⚠️ خطایی رخ داد. دوباره امتحان کن.');
        } catch (e3) {
          serverEvent('error_callback_reply_failed', { error: errorSummary(e3) }, 'warn');
        }
      }

      // اطلاع به چت
      if (m?.chat?.id) {
        try {
          if (isBugCommand) {
            await send(
              env,
              m.chat.id,
              '⚠️ ثبت گزارش با خطا مواجه شد؛ خطا برای بررسی در لاگ سرور ثبت شده است. لطفاً فعلاً گزارش را دوباره ارسال نکن.',
              m.message_id
            );
          } else {
            await send(
              env,
              m.chat.id,
              `⚠️ خطای داخلی ربات${logId ? ` (لاگ #${logId})` : ''}.\nروی همین پیام ریپلای بزن و با <code>/bug</code> توضیح بده چه کاری کرده بودی.`,
              m.message_id
            );
          }
        } catch (e2) {
          serverEvent('error_notify_chat_failed', { error: errorSummary(e2) }, 'warn');
        }
      }
      // A non-2xx response asks Telegram to retry the update.
      return new Response('update processing failed', { status: 500 });
    }

    return new Response('ok');
  },
};
