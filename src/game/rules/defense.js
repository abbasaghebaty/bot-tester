// Pure defense-value calculation. No D1/Telegram access.
import { getDefenseRankBaseValue } from './ranks/defense.js';
import { scaledValue } from './scaling.js';
import { standardNpCost } from './energy.js';

const STANDARD_NP_DEFENSE_RANKS = Object.freeze(['simple', 'reinforced', 'advanced']);

// Ranked defenses use the shared scaling rule: base value at roll 1, +5 per
// additional point. Unranked legacy defenses keep the old base + perDie * roll.
export function defenseValue(defense, roll) {
  if (!defense) return 0;
  if (defense.rank) {
    const rankBase = getDefenseRankBaseValue(defense.rank);
    if (rankBase !== null) return scaledValue(rankBase, roll);
  }
  return Math.max(0, Number(defense.base) + Number(defense.perDie) * Number(roll));
}

// Simple, reinforced and advanced defenses consume the standard half value.
// Dodge is not in the confirmed standard-cost list, so its cost stays unspecified.
export function defenseNpCost(rankId, defenseAmount) {
  if (getDefenseRankBaseValue(rankId) === null) {
    throw new RangeError('unknown defense rank: ' + String(rankId));
  }
  if (!STANDARD_NP_DEFENSE_RANKS.includes(rankId)) return null;
  return standardNpCost(defenseAmount);
}
