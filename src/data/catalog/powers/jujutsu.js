// Canonical Power records for the initial Jujutsu catalog.
// Sections reference stable technique/defense IDs. Numeric attack/defense
// values stay in the confidential Ruleset; this catalog is player-visible.
import { emptyPowerSections } from './sections.js';

function power(id, characterId, sections = {}) {
  return {
    id,
    characterId,
    sections: { ...emptyPowerSections(), ...sections },
    active: true,
  };
}

export const JUJUTSU_POWERS = [
  power('power_jjk_maki', 'char_jjk_maki', {
    attack: ['tech_jjk_punch'],
    defense: ['def_jjk_dodge'],
  }),
  power('power_jjk_yuji', 'char_jjk_yuji', {
    attack: ['tech_jjk_punch', 'tech_jjk_blackflash'],
    defense: ['def_jjk_dodge'],
  }),
  power('power_jjk_yaga', 'char_jjk_yaga', {
    attack: [
      'tech_jjk_punch_kick',
      'tech_jjk_yaga_reinforced_punch',
      'tech_jjk_yaga_doll_rush',
    ],
    defense: ['def_jjk_dodge'],
  }),
  power('power_jjk_shoko', 'char_jjk_shoko', {
    attack: ['tech_jjk_punch_kick'],
    attackWithTools: ['tech_jjk_shoko_blade'],
    defense: ['def_jjk_dodge'],
  }),
  power('power_jjk_dummy', 'char_jjk_dummy', {
    attack: [
      'tech_jjk_punch',
      'tech_jjk_blackflash',
      'tech_jjk_test_aoe',
      'tech_jjk_test_undef',
    ],
    defense: ['def_jjk_dodge'],
  }),
];
