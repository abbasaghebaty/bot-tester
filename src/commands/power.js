// Player-visible Power catalog command. It only reads the sanitized public
// projection, so attack/defense base values never appear here.
import { getPlayer } from '../game/engine.js';
import { getCharacterByKey, getCharacterByCode, getCharacterById } from '../data/registry/characters.js';
import { getPublicPowerByCharacterKey } from '../data/registry/powers.js';
import { say } from '../util.js';
import { esc } from '../telegram.js';

function resolveCharacter(arg) {
  if (!arg) return null;
  return getCharacterByKey(arg) || getCharacterByCode(arg) || getCharacterById(arg) || null;
}

function renderPower(power, current) {
  const lines = [
    `⚡ <b>قدرت ${esc(power.character.name.fa)}</b> <code>${esc(power.character.code)}</code>`,
    `❤️ HP: ${power.character.hp}${current ? ` (فعلی ${current.hp}/${current.max_hp})` : ''}`,
    `🔮 NP: ${power.character.np}${current ? ` (فعلی ${current.np}/${current.max_np})` : ''}`,
  ];

  for (const section of power.sections) {
    lines.push('', `<b>${esc(section.title)}</b>`);
    if (!section.entries.length) {
      lines.push('—');
      continue;
    }
    for (const entry of section.entries) {
      lines.push(`• ${esc(entry.name.fa)} <code>${esc(entry.code)}</code>`);
    }
  }

  return lines.join('\n');
}

export async function power(ctx) {
  const { env, chat } = ctx;
  const requested = resolveCharacter(ctx.args[0]);
  const me = await getPlayer(env, chat, ctx.uid);

  if (ctx.args[0] && !requested) {
    return say(ctx, 'کاراکتر پیدا نشد. از کد دقیق کاراکتر استفاده کن. فهرست: /chars');
  }

  const characterKey = requested?.key || me?.char_key;
  if (!characterKey) {
    return say(ctx, 'اول کاراکترت را انتخاب کن یا یک کد کاراکتر بفرست: <code>/power YUJI</code>');
  }

  const publicPower = getPublicPowerByCharacterKey(characterKey);
  if (!publicPower) {
    return say(ctx, 'این کاراکتر در فهرست قدرت‌های قابل‌نمایش نیست.');
  }

  const current = me && me.char_key === characterKey ? me : null;
  return say(ctx, renderPower(publicPower, current));
}
