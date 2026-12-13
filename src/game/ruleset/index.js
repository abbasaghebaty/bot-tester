// Confidential game Ruleset.
//
// This is the internal source of attack/defense base values, formulas and
// lifecycle rules. It must only be read through getRuleset()/getRulesetSection(),
// which enforce owner/admin access. Player-facing code must use the sanitized
// Power catalog projection in data/registry/powers.js instead.
import { canAccessRuleset } from '../../access.js';
import { POWER_SECTIONS } from '../../data/catalog/powers/sections.js';
import { ATTACK_RANKS } from '../rules/ranks/attack.js';
import { DEFENSE_RANKS } from '../rules/ranks/defense.js';
import { BUFF_RANKS } from '../rules/ranks/buffs.js';
import { STEP, AOE_EXTRA, UNDEFENDABLE_EXTRA, REVEALING_EXTRA, MAX_SPAM } from '../rules/constants.js';
import { DICE_WEIGHTS, POSITIVE_DICE_WEIGHTS, RESULT_LABELS } from '../rules/dice.js';
import { REVERSAL_RESULTS } from '../rules/reversal.js';

export class RulesetAccessError extends Error {
  constructor(message = 'Ruleset access is restricted to the bot owner and authorized administrators.') {
    super(message);
    this.name = 'RulesetAccessError';
    this.code = 'ruleset_access_denied';
  }
}

const POWER_SECTION_RULES = Object.freeze(POWER_SECTIONS.map((section) => Object.freeze({
  id: section.id,
  fa: section.fa,
  en: section.en,
  description: section.description,
  status: section.status,
})));

const RULESET = Object.freeze({
  id: 'anime-rpg-ruleset',
  version: '1.1.0',
  updatedAt: '2026-12-12',
  confidentiality: Object.freeze({
    level: 'confidential',
    audience: Object.freeze(['owner', 'admin']),
    publicProjection: 'power-catalog',
    note: 'Attack/defense base values and internal formulas must never appear in player-facing output.',
  }),
  authority: Object.freeze({
    masterless: true,
    start: 'Any group member may create a lobby and start the game; no Master role exists.',
    rulesAuthority: 'ruleset',
    playerVisibleData: 'power-catalog',
  }),
  gameFlow: Object.freeze({
    lobby: 'A game starts in lobby status with a shared private-selection session.',
    begin: 'At least two eligible players are required; the first player by seat owns the first turn.',
    turns: 'A player may act only on their own turn. Pending defenses block the next turn.',
    victory: 'When one player or one team remains eligible, the game ends.',
  }),
  powerCatalog: Object.freeze({
    sections: POWER_SECTION_RULES,
    note: 'Sections marked pending-rules have no costs, conditions or mechanics until additional rules are supplied.',
  }),
  dice: Object.freeze({
    attack: Object.freeze({
      positive: POSITIVE_DICE_WEIGHTS,
      negative: DICE_WEIGHTS,
      result: 'positive - negative',
    }),
    defense: Object.freeze({ die: 'd10', range: Object.freeze([1, 10]) }),
    labels: RESULT_LABELS,
  }),
  attack: Object.freeze({
    damage: Object.freeze({
      formula: 'baseDamage + STEP * (finalRoll - 1)',
      step: STEP,
    }),
    ranks: ATTACK_RANKS,
    npCost: Object.freeze({
      formula: 'floor((value / 2) / 5) * 5',
      universalExtra: AOE_EXTRA,
      undefendableExtra: UNDEFENDABLE_EXTRA,
      revealingExtra: REVEALING_EXTRA,
      freeRanks: Object.freeze(['pain']),
    }),
    selfDamage: Object.freeze({
      formula: 'floor((mirrorDamage / 2) / 5) * 5',
    }),
    spamLimit: MAX_SPAM,
  }),
  defense: Object.freeze({
    formula: 'baseValue + STEP * (roll - 1)',
    legacyFormula: 'base + perDie * roll',
    ranks: DEFENSE_RANKS,
    npCost: Object.freeze({
      standardRanks: Object.freeze(['simple', 'reinforced', 'advanced']),
      formula: 'floor((defenseValue / 2) / 5) * 5',
      dodge: 'unspecified',
    }),
    advanced: Object.freeze({
      absolute: Object.freeze({
        rollRange: Object.freeze([1, 4]),
        halfPrevented: 'ceil(incoming / 2)',
        fullPreventedRoll: 4,
        npCostHalf: 20,
        npCostFull: 25,
      }),
      reflect: Object.freeze({
        rollRange: Object.freeze([1, 4]),
        halfReflected: 'ceil(incoming / 2)',
        fullReflectedRoll: 4,
        npCostHalf: 25,
        npCostFull: 30,
      }),
    }),
  }),
  buff: Object.freeze({
    ranks: BUFF_RANKS,
    valueFormula: 'baseValue + STEP * (positiveDice - 1)',
    npCost: Object.freeze({
      freeRanks: Object.freeze(['simple']),
      formula: 'floor((buffValue / 2) / 5) * 5',
      hpBuff: 'floor((hpBuffValue / 2) / 5) * 5',
      rct: 'explicit table: 40/45/50 NP',
    }),
    hp: 'Permanent increase to current and maximum HP.',
    np: 'Increase to current NP; the numeric value still requires a separate decision.',
  }),
  reversal: Object.freeze({
    results: REVERSAL_RESULTS,
    note: 'Dice source, HP ceiling and turn consumption remain undecided.',
  }),
  mechanics: Object.freeze({
    attack: 'implemented',
    attackWithTools: 'catalog-only',
    defense: 'implemented',
    moodAttack: 'pending-rules',
    summonAttack: 'pending-rules',
    domainExpansion: 'pending-rules',
    antiDomain: 'pending-rules',
    seal: 'pending-rules',
    mood: 'pending-rules',
    summon: 'pending-rules',
    buff: 'partial',
    specialTechnique: 'pending-rules',
  }),
});

export { canAccessRuleset };

// Throwing accessor for all confidential reads. The raw object is intentionally
// not exported, so accidental player-facing imports cannot bypass this check.
export function getRuleset(ctx) {
  if (!canAccessRuleset(ctx)) throw new RulesetAccessError();
  return RULESET;
}

export function getRulesetSection(ctx, sectionId) {
  const ruleset = getRuleset(ctx);
  const id = String(sectionId || '').trim();
  if (Object.hasOwn(ruleset, id)) return { id, title: id, value: ruleset[id] };
  const powerSection = ruleset.powerCatalog.sections.find((section) => section.id === id);
  if (powerSection) return { id, title: powerSection.fa, value: powerSection };
  return null;
}

export function listRulesetSections(ctx) {
  const ruleset = getRuleset(ctx);
  return Object.keys(ruleset).filter((key) => !['id', 'version', 'updatedAt', 'confidentiality'].includes(key));
}
