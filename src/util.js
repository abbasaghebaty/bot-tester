import { send } from './telegram.js';
import { sendResult } from './game/cleanup.js';
export { isOwner, isAdmin, isStaff, canAccessRuleset } from './access.js';

export const say = (ctx, text) => send(ctx.env, ctx.chat, text, ctx.msgId);

// نتیجه‌ی بازی: در گروه پیام قبلیِ نتیجه حذف می‌شود تا گروه شلوغ نشود
export const sayFlow = (ctx, text) =>
  ctx.private ? say(ctx, text) : sendResult(ctx.env, ctx.chat, text, ctx.interactive ? undefined : ctx.msgId);

// جست‌وجوی امن در آبجکت‌ها: «constructor» و «__proto__» را به‌عنوان کلید قبول نمی‌کند
export function own(obj, key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

// Strict integer parsing for user-provided IDs. parseInt would otherwise
// accept "3abc" or "3.9" as 3 and act on an unintended record.
export function parseIntArg(value, { min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(value ?? '').trim();
  if (!/^-?\d+$/.test(text)) return null;
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) return null;
  return number;
}

export function parsePositiveId(value) {
  return parseIntArg(value, { min: 1 });
}

// d1 → -1 ، d2 → -2 (بازیکن‌های دامی در حالت تست آیدی منفی دارند)
export function dummyId(arg) {
  const m = /^d(\d+)$/i.exec(arg || '');
  return m ? -parseInt(m[1], 10) : null;
}

// هدف: ریپلای (در گروه) یا me / d1 / d2 (در پیوی)
export function resolveId(ctx, arg) {
  if (ctx.reply) return ctx.reply.id;
  if (!arg) return null;
  if (arg.toLowerCase() === 'me') return ctx.uid;
  return dummyId(arg);
}
