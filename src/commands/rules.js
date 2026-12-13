// Confidential Ruleset access command. Only the bot owner and explicitly
// authorized administrators may see these values.
import { say } from '../util.js';
import { esc } from '../telegram.js';
import { logEvent } from '../log.js';
import { getRuleset, getRulesetSection, canAccessRuleset, RulesetAccessError } from '../game/ruleset/index.js';

function fit(text, limit = 3400) {
  return text.length <= limit ? text : `${text.slice(0, limit - 20)}\n… (بریده شد)`;
}

function summary(ruleset) {
  const sections = ruleset.powerCatalog.sections.map((section) =>
    `• <code>${esc(section.id)}</code> — ${esc(section.fa)} (${esc(section.status)})`
  );
  return [
    '🔐 <b>Ruleset محرمانه</b>',
    `نسخه: <code>${esc(ruleset.version)}</code>`,
    'دسترسی: مالک ربات و ادمین‌های مجاز',
    '',
    '<b>بخش‌های Power</b>',
    ...sections,
    '',
    'برای دیدن جزئیات یک بخش: <code>/rules attack</code>',
    'نمونه‌ها: <code>attack</code>, <code>defense</code>, <code>dice</code>, <code>buff</code>, <code>powerCatalog</code>',
  ].join('\n');
}

export async function rules(ctx) {
  if (!canAccessRuleset(ctx)) {
    await logEvent(ctx.env, {
      chat: ctx.chat,
      user: ctx.uid,
      kind: 'event',
      text: 'ruleset-access-denied',
      data: { private: ctx.private },
    });
    return say(ctx, 'این اطلاعات محرمانه است و فقط مالک ربات و ادمین‌های مجاز به آن دسترسی دارند.');
  }

  try {
    const ruleset = getRuleset(ctx);
    const key = String(ctx.args[0] || '').trim();
    if (!key) return say(ctx, summary(ruleset));

    const section = getRulesetSection(ctx, key);
    if (!section) {
      return say(ctx, `بخش <code>${esc(key)}</code> در Ruleset پیدا نشد.\nبرای دیدن فهرست، <code>/rules</code> را بزن.`);
    }

    const body = JSON.stringify(section.value, null, 2);
    return say(ctx, [
      `🔐 <b>Ruleset · ${esc(section.title)}</b>`,
      `<pre>${esc(fit(body))}</pre>`,
    ].join('\n'));
  } catch (error) {
    if (error instanceof RulesetAccessError) {
      return say(ctx, 'دسترسی به Ruleset مجاز نیست.');
    }
    throw error;
  }
}
