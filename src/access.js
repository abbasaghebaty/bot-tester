// Role checks shared by commands, reports and the confidential Ruleset.
// The game has no "Master" role. OWNER_IDS identifies the bot owner and
// ADMIN_IDS identifies explicitly authorized administrators.
const idList = (value) =>
  String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

function hasConfiguredId(env, uid, names) {
  const id = String(uid);
  return names.some((name) => idList(env?.[name]).includes(id));
}

export function isOwner(ctx) {
  return hasConfiguredId(ctx?.env, ctx?.uid, ['OWNER_IDS']);
}

export function isAdmin(ctx) {
  return hasConfiguredId(ctx?.env, ctx?.uid, ['ADMIN_IDS']);
}

// The Ruleset is confidential. Only the bot owner and explicitly authorized
// administrators may read it. Private chat, group anonymity or being a player
// never grants access.
export function canAccessRuleset(ctx) {
  return isOwner(ctx) || isAdmin(ctx);
}

// Reports, logs and recovery are administrative surfaces. Keep the historical
// "staff" name for existing callers, but base it on the new owner/admin roles.
export function isStaff(ctx) {
  return canAccessRuleset(ctx);
}
