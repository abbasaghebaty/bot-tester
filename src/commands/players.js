// Player-facing commands: registration, character lists and status display.
import { all } from '../db.js';
import { CHARACTERS } from '../data/characters.js';
import { TECHNIQUES } from '../data/techniques.js';
import { DEFENSES } from '../data/defenses.js';
import { getGame, getPlayer } from '../game/engine.js';
import { say } from '../util.js';
import { esc, mention } from '../telegram.js';

// Character data is public and non-sensitive; behave like /techs and
// /defenses in both private chat and the group instead of staying silent.
export async function chars(ctx) {
  const lines = Object.entries(CHARACTERS)
    .filter(([, c]) => !c.hidden)
    .map(([k, c]) => `<code>${k}</code> — ${esc(c.name)} (❤️${c.hp} 🔮${c.np})`);

  await say(ctx, '👤 کاراکترها:\n' + lines.join('\n'));
}

export async function techs(ctx) {
  const p = await getPlayer(ctx.env, ctx.chat, ctx.uid);

  if (!p) return say(ctx, 'تو در بازی نیستی.');

  const keys = CHARACTERS[p.char_key]?.techs || [];

  const lines = keys.map((k) => {
    const t = TECHNIQUES[k];
    return t ? `<code>${k}</code> — ${esc(t.name)} (${t.kind})` : '';
  }).filter(Boolean);

  await say(ctx, '⚔️ تکنیک‌های تو:\n' + lines.join('\n'));
}

export async function defenses(ctx) {
  const lines = Object.entries(DEFENSES)
    .map(([k, d]) => `<code>${k}</code> — ${esc(d.name)}`);

  await say(ctx, '🛡 دفاع‌ها:\n' + lines.join('\n'));
}

export async function status(ctx) {
  const { env, chat } = ctx;
  const game = await getGame(env, chat);

  if (!game) return say(ctx, 'بازی‌ای نیست. با /newgame یک بازی جدید بساز.');

  const players = await all(env.DB, 'SELECT * FROM players WHERE chat_id=? ORDER BY seat', chat);

  const lines = players.map((p) => {
    const flags = [
      p.poisoned ? '☠️مسموم' : '',
      p.drained ? '📉کاهش بازدهی' : '',
      p.team ? '👥' + esc(p.team) : ''
    ].filter(Boolean).join(' ');

    const turn = game.status === 'active' && p.user_id === game.turn_user && !p.departed ? '🎯 ' : '';
    const state = p.departed ? '⛔ ' : (p.alive ? '' : '💀 ');

    return `${turn}${state}${mention(p)} (${esc(CHARACTERS[p.char_key]?.name || p.char_key)}) ❤️${p.hp} 🔮${p.np} ${flags}`;
  });

  await say(ctx, `📋 وضعیت (${game.status}):\n` + (lines.join('\n') || 'بازیکنی نیست.'));
}

export async function help(ctx) {
  await say(
    ctx,
    [
      '<b>بازیکن</b>',
      'ساخت بازی جدید: /newgame',
      'انتخاب کاراکتر: دکمه‌ی «👤 انتخاب کاراکتر» را در پنل گروه بزن.',
      'اگر ربات را تازه باز کرده‌ای، در پیوی دکمه‌ی Start را بزن.',
      'اگر پیام انتخاب را نمی‌بینی، از پنل گروه دوباره دکمه را بزن.',
      '/chars /techs /defenses /status /power',
      '/power — نمایش قدرت کاراکتر خودت یا یک کد کاراکتر',
      '/attack کلید_تکنیک — (ریپلای روی هدف)',
      '/defend کلید_دفاع — دفاع',
      '/nodefend — بدون دفاع',
      '/begin — شروع بازی وقتی دست‌کم ۲ بازیکن در لابی هستند',
      '/endgame — بستن بازی (بازیکنان همان بازی)',
      '',
      '<b>مدیریت (مالک ربات و ادمین‌های مجاز)</b>',
      '/team نام — (ریپلای)',
      '/buff hp|np عدد — (ریپلای)',
      '/effect poison|drain|clear — (ریپلای)',
      '/nodefend — (ریپلای) رد کردن دفاع یک بازیکن',
      '/recover — عیب‌یابی بازی؛ تغییرها با confirm',
      '/rules [بخش] — مشاهده‌ی Ruleset محرمانه',
      '',
      '<b>گزارش مشکل</b>',
      '/bug توضیح — (ریپلای روی پیامی که مشکل داشت) ثبت گزارش',
      '/id — آیدی عددی تو و چت',
      '<b>بررسی (فقط مالک/ادمین مجاز):</b> /bugs /bugshow N /bugdone N /bugopen N /bugexport /logs',
    ].join('\n')
  );
}
