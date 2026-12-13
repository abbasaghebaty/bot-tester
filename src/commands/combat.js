// Combat handlers; calculations live in rules and persistent mutations in engine.
import { all, first, run } from '../db.js';
import { CHARACTERS } from '../data/characters.js';
import { TECHNIQUES } from '../data/techniques.js';
import { DEFENSES } from '../data/defenses.js';
import { rollAttack, techSelfDamage, d10 } from '../game/rules.js';
import { getAbilityByKey } from '../data/registry/abilities.js';
import { planAbility } from '../game/planning/ability.js';
import { getGame, getPlayer, alivePlayers, checkWin, advanceTurn, markPlayerDeparted, resolvePendingDefense, clearUnavailablePendingDefenses, clearPendingDefenseForTarget, commitAttack, commitSelfDamage } from '../game/engine.js';
import { say, sayFlow, isStaff, resolveId, own } from '../util.js';
import { mention, esc } from '../telegram.js';
import { clearResults, clearTurnPrompt, clearAllDefensePrompts } from '../game/cleanup.js';
import { closeUserSelectionRequests } from '../game/selection/requests.js';
import { logEvent } from '../log.js';
import { refreshBattlePanel, sendDefensePrompt, clearDefensePrompts } from '../game/ui.js';
import { sayThenRefresh } from './helpers.js';

async function afterResolve(ctx) {
  const { env, chat } = ctx;
  await clearUnavailablePendingDefenses(env, chat);
  const left = await first(env.DB, 'SELECT COUNT(*) AS n FROM pending WHERE chat_id=?', chat);
  if (left.n > 0) return '';
  const currentGame = await getGame(env, chat);
  const win = await checkWin(env, chat);
  if (win) {
    await clearTurnPrompt(env, chat);
    await clearAllDefensePrompts(env, chat);
    await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
    ctx.refreshAfter = true;
    return `\n\n🏆 بازی تمام شد! برنده: ${win.length ? win.map(mention).join('، ') : 'هیچ‌کس'}`;
  }
  const next = await advanceTurn(env, chat, currentGame?.turn_user);
  await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
  ctx.refreshAfter = true;
  if (!next) {
    await logEvent(env, { chat, kind: 'event', text: 'turn-advance-rejected',
      data: { expected: currentGame?.turn_user ?? null, status: currentGame?.status ?? null } });
  }
  return next ? `\n\n🎯 نوبت: ${mention(next)}` : '';
}
async function passTurn(ctx) {
  const next = await advanceTurn(ctx.env, ctx.chat, ctx.uid);
  await run(ctx.env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', ctx.chat);
  ctx.refreshAfter = true;
  if (!next) {
    await logEvent(ctx.env, { chat: ctx.chat, kind: 'event', text: 'turn-advance-rejected',
      data: { expected: ctx.uid, reason: 'pass_turn' } });
  }
  return next ? `\n\n🎯 نوبت: ${mention(next)}` : '';
}

// A Telegram left-chat service message is direct evidence that the member is
// no longer available to this group. Mark them as departed (without deleting
// their historical row), cancel defenses aimed at them, and advance only when
// the turn engine would otherwise wait for them forever.
export async function handleMemberDeparture(ctx, targetId) {
  const { env, chat } = ctx;
  const game = await getGame(env, chat);
  const player = await getPlayer(env, chat, targetId);
  if (!game || !player) return false;

  await markPlayerDeparted(env, chat, targetId);
  // Close only this player's open private selection request. Without this, a
  // prompt opened before leaving could still complete selection and silently
  // put an absent member back into the lobby (departed=0).
  await closeUserSelectionRequests(env, chat, targetId, game.session_id ?? null);
  const cleared = await clearPendingDefenseForTarget(env, chat, targetId);
  await clearDefensePrompts(env, chat, targetId);

  if (game.status === 'lobby') {
    ctx.refreshAfter = true;
    await sayThenRefresh(ctx,
      `⚠️ ${mention(player)} از گروه خارج شد و از فهرست بازیکنان لابی کنار گذاشته شد.`);
    return true;
  }

  if (game.status !== 'active') {
    ctx.refreshAfter = true;
    await sayThenRefresh(ctx, `⚠️ ${mention(player)} از گروه خارج شد.`);
    return true;
  }

  const win = await checkWin(env, chat);
  if (win) {
    await clearTurnPrompt(env, chat);
    await clearAllDefensePrompts(env, chat);
    await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
    ctx.refreshAfter = true;
    await sayThenRefresh(ctx,
      `⚠️ ${mention(player)} از گروه خارج شد.\n\n🏆 بازی تمام شد! برنده: ${win.length ? win.map(mention).join('، ') : 'هیچ‌کس'}`);
    return true;
  }

  const left = await first(env.DB, 'SELECT COUNT(*) AS n FROM pending WHERE chat_id=?', chat);
  let tail = '';
  // The departed player cannot answer a current prompt, and canceled pending
  // hits belong to an action that is already resolved. Advance only when no
  // other defense is still outstanding.
  if ((game.turn_user === targetId || cleared > 0) && (left?.n || 0) === 0) {
    const next = await advanceTurn(env, chat, game.turn_user);
    await run(env.DB, 'DELETE FROM battle_turn_ui WHERE chat_id=?', chat);
    tail = next ? `\n\n🎯 نوبت: ${mention(next)}` : '';
  }

  ctx.refreshAfter = true;
  const clearedText = cleared > 0 ? ` ${cleared} حمله‌ی منتظر بدون اعمال دمیج پاک شد.` : '';
  await sayThenRefresh(ctx,
    `⚠️ ${mention(player)} از گروه خارج شد و دیگر در نوبت‌ها شرکت نمی‌کند.${clearedText}${tail}`);
  return true;
}
async function resolveHits(ctx, target, defValue, label) {
  const { env, chat } = ctx;
  const operationId = ctx.operationId || `message:${chat}:${ctx.msgId}:${ctx.uid}`;
  const resolved = await resolvePendingDefense(env, chat, target.user_id, defValue, operationId);
  if (!resolved.applied) {
    await logEvent(env, { chat, user: target.user_id, kind: 'event', text: 'defense-rejected',
      data: { target: target.user_id, reason: 'not_pending_or_already_resolved' } });
    return say(ctx, 'این حمله قبلاً حل شده یا دیگر منتظر دفاع نیست.');
  }
  await clearResults(env, chat);
  const out = [];
  let simulatedHp = Number(target.hp) || 0;
  for (const r of resolved.rows) {
    const final = Math.max(0, r.dmg - defValue);
    simulatedHp = Math.max(0, simulatedHp - final);
    const dead = simulatedHp <= 0;
    out.push(`${label}: دفاع ${defValue} از ${r.dmg} دمیج ← ${final} دمیج خورد.\n❤️ جان ${mention(target)}: ${simulatedHp}${dead ? ' ☠️ حذف شد' : ''}`);
    await logEvent(env, { chat, user: target.user_id, kind: 'event', text: 'defend',
      data: { attacker: r.attacker_id, tech: r.tech, dmg: r.dmg, defense: defValue, final, hp_after: simulatedHp, dead } });
  }
  if (resolved.player) target.hp = resolved.player.hp;
  await clearDefensePrompts(env, chat, target.user_id);
  const tail = await afterResolve(ctx);
  await sayThenRefresh(ctx, out.join('\n') + tail);
}

export async function nodefend(ctx) {
  // A player can only skip their own defense. Staff may clear a defense on
  // behalf of a player who can no longer answer it.
  const canManageOthers = isStaff(ctx);
  let targetId = ctx.uid;
  if (canManageOthers) targetId = resolveId(ctx, ctx.args[0]) || ctx.uid;
  const p = await getPlayer(ctx.env, ctx.chat, targetId);
  if (!p || !p.alive || p.departed) {
    if (!canManageOthers) return say(ctx, 'این بازیکن دیگر قادر به دفاع نیست. برای پاک‌سازی حمله‌ی منتظر، از مالک یا ادمین مجاز بخواه /nodefend بزند.');
    const cleared = await clearUnavailablePendingDefenses(ctx.env, ctx.chat, targetId);
    if (!cleared) return say(ctx, 'برای این بازیکن حمله منتظرِ قابل پاک‌سازی وجود ندارد.');
    await clearDefensePrompts(ctx.env, ctx.chat, targetId);
    const tail = await afterResolve(ctx);
    return sayThenRefresh(ctx, `⚠️ ${targetId} دیگر در بازی فعال نیست؛ ${cleared} حمله منتظر بدون اعمال دمیج پاک شد.${tail}`);
  }
  await resolveHits(ctx, p, 0, 'بدون دفاع');
}

export async function attack(ctx) {
  const { env, chat } = ctx;
  const uid = ctx.uid;
  const game = await getGame(env, chat);
  if (!game || game.status !== 'active') return say(ctx, 'بازی فعال نیست.');
  if (game.turn_user !== uid) return say(ctx, 'نوبت تو نیست.');
  const me = await getPlayer(env, chat, uid);
  if (!me || !me.alive || me.departed) return say(ctx, 'تو در بازی نیستی یا حذف شده‌ای.');
  const waiting = await first(env.DB, 'SELECT COUNT(*) AS n FROM pending WHERE chat_id=?', chat);
  if (waiting.n > 0) return say(ctx, 'هنوز دفاع حمله‌ی قبلی تمام نشده.');
  const key = (ctx.args[0] || '').toLowerCase();
  const tech = own(TECHNIQUES, key);
  if (!tech || !CHARACTERS[me.char_key]?.techs?.includes(key)) return say(ctx, 'این تکنیک مال تو نیست. لیست: /techs');
  let targets = [];
  if (tech.kind === 'aoe') {
    const everyone = await alivePlayers(env, chat);
    targets = everyone.filter((p) => p.user_id !== uid && (!me.team || p.team !== me.team));
  } else {
    const tid = resolveId(ctx, ctx.args[1]);
    if (!tid) return say(ctx, 'روی پیام هدف ریپلای کن.');
    const t = await getPlayer(env, chat, tid);
    if (!t || !t.alive || t.departed || t.user_id === uid) return say(ctx, 'هدف نامعتبر است.');
    if (me.team && t.team === me.team) return say(ctx, 'هم‌تیمی را نمی‌شود زد.');
    targets = [t];
  }
  if (!targets.length) return say(ctx, 'هدفی نیست.');
  await clearResults(env, chat);
  const roll = rollAttack();
  const head = `🎲 ${mention(me)}: مثبت ${roll.pos} − منفی ${roll.neg} = ${roll.result}`;
  if (roll.result === 0) {
    await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack-neutral', data: { tech: key, roll } });
    return sayThenRefresh(ctx, `${head}\n😶 خنثی شد، اتفاقی نیفتاد.${await passTurn(ctx)}`);
  }
  if (roll.result < 0) {
    const selfDmg = techSelfDamage(tech, roll.result);
    const operationId = ctx.operationId || `message:${chat}:${ctx.msgId}:${uid}`;
    const res = await commitSelfDamage(env, chat, uid, selfDmg, operationId);
    if (!res.applied) {
      await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack-self-damage-rejected',
        data: { tech: key, roll, reason: 'turn_or_actor_changed' } });
      return say(ctx, 'این عملیات قبلاً اجرا شده یا نوبت تغییر کرده است.');
    }
    const dead = !res.player?.alive;
    await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack-self-damage',
      data: { tech: key, roll, dmg: selfDmg, hp_after: res.player.hp, dead } });
    const tail = await afterResolve(ctx);
    const death = dead ? ' ☠️ خودزنی باعث حذف تو شد.' : '';
    return sayThenRefresh(ctx, `${head}\n💥 ${roll.label}؛ حمله شکست خورد و ${selfDmg} دمیج به خودت وارد کردی. ❤️ جان: ${res.player.hp}${death}${tail}`);
  }
  // The shared Ability planner is now the source of live attack calculations.
  // Existing atomic engine operations remain responsible for all D1 mutations.
  const ability = getAbilityByKey(key);
  const playerSnapshots = await all(env.DB,
    'SELECT * FROM players WHERE chat_id=? AND departed=0', chat);
  const plan = planAbility({
    ability,
    actor: { user_id: uid },
    context: { players: playerSnapshots, game: { status: game.status }, calculation: { finalRoll: roll.result } },
    selectedTargetIds: tech.kind === 'aoe' ? undefined : targets.map((target) => target.user_id),
  });
  if (plan.status !== 'planned') {
    await logEvent(env, { chat, user: uid, kind: 'event', text: 'ability-plan-rejected',
      data: { ability: key, errors: plan.errors } });
    return say(ctx, 'برنامه اجرای این قابلیت معتبر نیست؛ عملیات انجام نشد.');
  }
  const plannedTargetIds = new Set(plan.targets.map((target) => target.id));
  if (plannedTargetIds.size !== targets.length || targets.some((target) => !plannedTargetIds.has(target.user_id))) {
    return say(ctx, 'اهداف قابلیت تغییر کرده‌اند؛ دوباره هدف را انتخاب کن.');
  }
  const dmg = plan.effects.find((effect) => effect.type === 'damage')?.amount;
  const cost = plan.costs.reduce((sum, item) => sum + item.amount, 0);
  if (!Number.isFinite(dmg) || dmg <= 0 || !Number.isFinite(cost) || cost < 0) {
    return say(ctx, 'محاسبات قابلیت معتبر نیست؛ عملیات انجام نشد.');
  }
  if (me.np < cost) {
    await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack-no-np', data: { tech: key, roll, dmg, cost, np: me.np } });
    return sayThenRefresh(ctx, `${head}\n💥 دمیج ${dmg}، هزینه ${cost} NP ولی فقط ${me.np} داری. تکنیک شکست خورد و نوبت پرید.${await passTurn(ctx)}`);
  }
  const operationId = ctx.operationId || `message:${chat}:${ctx.msgId}:${uid}`;
  const committed = await commitAttack(env, {
    chat, actorId: uid, actorTeam: me.team || '', cost, damage: dmg,
    targetIds: targets.map((t) => t.user_id), tech: key, operationId,
    undefendable: tech.kind === 'undefendable',
  });
  if (!committed.applied) {
    await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack-rejected',
      data: { tech: key, targets: targets.length, reason: 'turn_np_or_targets_changed' } });
    return say(ctx, 'عملیات اجرا نشد؛ ممکن است نوبت، انرژی یا هدف‌ها تغییر کرده باشند. وضعیت را تازه کن و دوباره بررسی کن.');
  }
  // The actor's turn is consumed immediately; remove their actionable prompt
  // so it cannot be clicked again while defenses are pending.
  await clearTurnPrompt(env, chat);
  await logEvent(env, { chat, user: uid, kind: 'event', text: 'attack',
    data: { tech: key, kind: tech.kind, roll, dmg, cost, np_before: me.np, targets: targets.map((t) => t.user_id) } });
  let text = `${head}\n⚔️ ${esc(tech.name)}: ${dmg} دمیج (هزینه ${cost} NP)`;
  if (tech.kind === 'undefendable') {
    for (const t of committed.targets) {
      text += `\n💢 ${mention(t)} ${dmg} دمیج خورد (غیرقابل‌دفاع). ❤️ ${t.hp}${!t.alive ? ' ☠️ حذف شد' : ''}`;
    }
    text += await afterResolve(ctx);
    return sayThenRefresh(ctx, text);
  }
  text += `\n\n🛡 منتظر دفاع: ${targets.map(mention).join('، ')}`;
  await sayFlow(ctx, text);
  for (const t of targets) {
    const ok = await sendDefensePrompt(env, chat, t, me, dmg);
    if (!ok) await say(ctx, `⚠️ ارسال دکمه‌های دفاع ${mention(t)} ناموفق بود. با <code>/defend dodge</code> یا /nodefend دفاع کن.`);
  }
  await refreshBattlePanel(env, chat);
}
export async function defend(ctx) {
  const key = (ctx.args[0] || '').toLowerCase();
  const def = own(DEFENSES, key);
  const ability = getAbilityByKey(key);
  if (!def || !ability) return say(ctx, 'دفاع نامعتبر. لیست: /defenses');
  const me = await getPlayer(ctx.env, ctx.chat, ctx.uid);
  if (!me || !me.alive || me.departed) return say(ctx, 'بازیکن در بازی نیست.');
  const pending = await all(ctx.env.DB, 'SELECT id FROM pending WHERE chat_id=? AND target_id=?', ctx.chat, me.user_id);
  if (!pending.length) return say(ctx, 'حمله‌ای منتظر دفاع تو نیست.');
  const game = await getGame(ctx.env, ctx.chat);
  if (!game || game.status !== 'active') return say(ctx, 'بازی فعال نیست.');
  await clearResults(ctx.env, ctx.chat);
  const roll = d10();
  const playerSnapshots = await all(ctx.env.DB,
    'SELECT * FROM players WHERE chat_id=? AND departed=0', ctx.chat);
  const plan = planAbility({
    ability,
    actor: { user_id: ctx.uid },
    context: { players: playerSnapshots, game: { status: game.status }, calculation: { defenseRoll: roll } },
  });
  if (plan.status !== 'planned') {
    await logEvent(ctx.env, { chat: ctx.chat, user: ctx.uid, kind: 'event', text: 'ability-plan-rejected',
      data: { ability: key, errors: plan.errors } });
    return say(ctx, 'برنامه اجرای این دفاع معتبر نیست؛ عملیات انجام نشد.');
  }
  const value = plan.effects.find((effect) => effect.type === 'defense')?.value;
  if (!Number.isFinite(value) || value < 0) return say(ctx, 'محاسبه دفاع معتبر نیست؛ عملیات انجام نشد.');
  await resolveHits(ctx, me, value, `🛡 ${esc(def.name)} (تاس ${roll})`);
}
