import test from 'node:test';
import assert from 'node:assert/strict';
import { TECHNIQUES } from '../src/data/techniques.js';
import { DEFENSES } from '../src/data/defenses.js';
import {
  ATTACK_RANKS,
  DEFENSE_RANKS,
  BUFF_RANKS,
  DICE_WEIGHTS,
  POSITIVE_DICE_WEIGHTS,
  getAttackRankBaseDamage,
  getDefenseRankBaseValue,
  getBuffRankBaseValue,
  buffValue,
  buffNpCost,
  hpBuffNpCost,
  weightedDie,
  d10,
  rollAttack,
  techDamage,
  selfDamageFromMirrorDamage,
  techSelfDamage,
  standardNpCost,
  npCost,
  techNpCost,
  defenseValue,
  defenseNpCost,
  absoluteDefense,
  reflectDefense,
  reversalResult,
} from '../src/game/rules.js';

test('rank tables expose the canonical values without changing their shape', () => {
  assert.equal(getAttackRankBaseDamage('blood'), 25);
  assert.equal(getDefenseRankBaseValue('advanced'), 30);
  assert.equal(getBuffRankBaseValue('special'), 25);
  assert.equal(ATTACK_RANKS.pain.baseDamage, 5);
  assert.equal(DEFENSE_RANKS.dodge.baseValue, 5);
  assert.equal(BUFF_RANKS.simple.free, true);
});

test('buff value scales from its base and NP cost stays free only for the simple rank', () => {
  assert.equal(buffValue('simple', 1), 5);
  assert.equal(buffValue('super', 1), 10);
  assert.equal(buffValue('super', 4), 25);
  assert.equal(buffValue('special', 9), 65);
  assert.throws(() => buffValue('unknown', 1), RangeError);
  assert.equal(buffNpCost(5, 'simple'), 0);
  assert.equal(buffNpCost(25, 'super'), 10);
  assert.equal(getBuffRankBaseValue('super'), 10);
  assert.equal(buffNpCost(10, 'super'), 5);
  assert.equal(buffNpCost(15, 'reinforced'), 5);
  assert.equal(buffNpCost(25, 'special'), 10);
  assert.equal(buffNpCost(29, 'special'), 10);
  assert.equal(buffNpCost(0, 'special'), 0);
  assert.equal(hpBuffNpCost(30), 15);
  assert.equal(hpBuffNpCost(5), 0);
  assert.throws(() => buffNpCost(10, 'unknown'), RangeError);
  assert.throws(() => buffNpCost(-1, 'special'), RangeError);
  assert.throws(() => buffNpCost(Number.NaN, 'special'), RangeError);
  assert.throws(() => hpBuffNpCost(-1), RangeError);
  assert.throws(() => hpBuffNpCost(Number.NaN), RangeError);
});

test('dice tables remain valid weighted distributions', () => {
  assert.equal(Object.values(DICE_WEIGHTS).reduce((a, b) => a + b, 0), 100);
  assert.equal(Object.values(POSITIVE_DICE_WEIGHTS).reduce((a, b) => a + b, 0), 100);
  for (let i = 0; i < 100; i += 1) {
    assert.ok(Number.isInteger(weightedDie()));
    const defenseRoll = d10();
    assert.ok(defenseRoll >= 1 && defenseRoll <= 10);
    const roll = rollAttack();
    assert.ok(roll.pos >= 1 && roll.pos <= 10);
    assert.ok(roll.neg >= 1 && roll.neg <= 10);
    assert.equal(roll.result, roll.pos - roll.neg);
    assert.ok(roll.result >= -9 && roll.result <= 9);
  }
});

test('live techniques resolve their explicit attack rank before calculating damage', () => {
  assert.equal(TECHNIQUES.punch.rank, 'scratch');
  assert.equal(TECHNIQUES.blackflash.rank, 'disaster');
  assert.equal(TECHNIQUES.test_aoe.rank, 'shadow');
  assert.equal(TECHNIQUES.test_undef.rank, 'shadow');
  assert.equal(techDamage(TECHNIQUES.punch, 1), 10);
  assert.equal(techDamage(TECHNIQUES.blackflash, 1), 40);
  assert.equal(techDamage(TECHNIQUES.test_aoe, 2), 35);
  assert.equal(techDamage({ rank: 'unknown', base: 17 }, 1), 17);
});

test('pain attack rank is free while other ranks retain the configured NP formula', () => {
  assert.equal(techNpCost({ rank: 'pain', kind: 'normal' }, 5), 0);
  assert.equal(techNpCost({ rank: 'scratch', kind: 'normal' }, 20), npCost(20, 'normal'));
  assert.equal(techNpCost({ free: true, kind: 'normal' }, 20), 0);
});

test('every additional positive finalRoll point adds five to the base value', () => {
  const tech = { base: 20 };
  assert.equal(techDamage(tech, 1), 20);
  assert.equal(techDamage(tech, 2), 25);
  assert.equal(techDamage(tech, 5), 40);
  assert.equal(techDamage(tech, 6), 45);
  assert.equal(techDamage(tech, 9), 60);
  assert.equal(techDamage({ base: 35 }, 4), 50);
  assert.equal(techDamage(tech, 0), 0);
  assert.equal(techDamage(tech, -3), 0);
  assert.equal(techSelfDamage(tech, -3), 15);
  assert.equal(techSelfDamage(tech, 0), 0);
});

test('zero finalRoll stays neutral and negative finalRoll preserves the existing self-damage path', () => {
  const tech = { base: 20 };
  assert.equal(techDamage(tech, 0), 0);
  assert.equal(techDamage(tech, -3), 0);
  assert.equal(techSelfDamage(tech, -3), 15);
  assert.equal(techSelfDamage(tech, 0), 0);
});

test('self-damage rounds half of mirrored damage down to the nearest multiple of five', () => {
  assert.equal(selfDamageFromMirrorDamage(45), 20);
  assert.equal(selfDamageFromMirrorDamage(50), 25);
  assert.equal(selfDamageFromMirrorDamage(35), 15);
  assert.equal(selfDamageFromMirrorDamage(10), 5);
  assert.equal(selfDamageFromMirrorDamage(4), 0);
  assert.equal(selfDamageFromMirrorDamage(0), 0);
  assert.equal(selfDamageFromMirrorDamage(-10), 0);
});

test('negative finalRoll uses the mirrored positive attack damage before self-damage rounding', () => {
  const tech = { base: 45 };
  assert.equal(techSelfDamage(tech, -1), 20);
  assert.equal(techSelfDamage(tech, 0), 0);
  assert.equal(techSelfDamage(tech, 1), 0);
});

test('NP cost uses half rounded down to five, then applies type extras', () => {
  assert.equal(techDamage(null, 3), 0);
  assert.equal(standardNpCost(50), 25);
  assert.equal(standardNpCost(45), 20);
  assert.equal(standardNpCost(29), 10);
  assert.equal(standardNpCost(5), 0);
  assert.equal(npCost(20), 10);
  assert.equal(npCost(20, 'aoe'), 20);
  assert.equal(npCost(20, 'universal'), 20);
  assert.equal(npCost(20, 'undefendable'), 15);
  assert.equal(npCost(20, 'undodgeable'), 15);
  assert.equal(npCost(20, 'revealing'), 15);
  assert.equal(npCost(35, 'normal'), 15);
  assert.equal(npCost(50, 'undefendable'), 30);
  assert.equal(npCost(50, 'revealing'), 30);
  assert.equal(npCost(50, 'universal'), 35);
});

test('live dodge defense reads its value from the canonical defense rank', () => {
  assert.equal(DEFENSES.dodge.rank, 'dodge');
  assert.equal(DEFENSES.dodge.perDie, DEFENSE_RANKS.dodge.baseValue);
  assert.equal(defenseValue(DEFENSES.dodge, 1), 5);
  assert.equal(defenseValue(DEFENSES.dodge, 10), 50);
});

test('ranked defenses scale from their base and standard-cost ranks use half value', () => {
  assert.equal(defenseValue({ rank: 'simple' }, 1), 15);
  assert.equal(defenseValue({ rank: 'simple' }, 4), 30);
  assert.equal(defenseValue({ rank: 'reinforced' }, 1), 25);
  assert.equal(defenseValue({ rank: 'advanced' }, 9), 70);
  assert.equal(defenseNpCost('simple', 15), 5);
  assert.equal(defenseNpCost('reinforced', 40), 20);
  assert.equal(defenseNpCost('advanced', 30), 15);
  assert.equal(defenseNpCost('dodge', 50), null);
  assert.throws(() => defenseNpCost('unknown', 10), RangeError);
});

test('legacy defense calculation preserves its base-plus-roll formula', () => {
  assert.equal(defenseValue({ base: 5, perDie: 2 }, 3), 11);
  assert.equal(defenseValue(null, 3), 0);
});

test('absolute defense follows the documented half/full prevention tiers', () => {
  assert.deepEqual(absoluteDefense(45, 1), {
    incoming: 45, prevented: 23, remaining: 22, reflected: 0, npCost: 20,
  });
  assert.deepEqual(absoluteDefense(45, 4), {
    incoming: 45, prevented: 45, remaining: 0, reflected: 0, npCost: 25,
  });
  assert.equal(absoluteDefense(0, 2).remaining, 0);
  assert.throws(() => absoluteDefense(20, 0), RangeError);
  assert.throws(() => absoluteDefense(-1, 2), RangeError);
});

test('reflect defense returns half/full damage and applies the matching fixed cost', () => {
  assert.deepEqual(reflectDefense(45, 3), {
    incoming: 45, prevented: 23, remaining: 22, reflected: 23, npCost: 25,
  });
  assert.deepEqual(reflectDefense(45, 4), {
    incoming: 45, prevented: 45, remaining: 0, reflected: 45, npCost: 30,
  });
  assert.throws(() => reflectDefense(20, 5), RangeError);
});

test('reversal result table maps each documented roll band exactly', () => {
  assert.deepEqual(reversalResult(1), { roll: 1, hpBuff: 60, npCost: 40 });
  assert.deepEqual(reversalResult(3), { roll: 3, hpBuff: 60, npCost: 40 });
  assert.deepEqual(reversalResult(4), { roll: 4, hpBuff: 65, npCost: 45 });
  assert.deepEqual(reversalResult(6), { roll: 6, hpBuff: 65, npCost: 45 });
  assert.deepEqual(reversalResult(7), { roll: 7, hpBuff: 70, npCost: 50 });
  assert.deepEqual(reversalResult(9), { roll: 9, hpBuff: 70, npCost: 50 });
  assert.throws(() => reversalResult(0), RangeError);
  assert.throws(() => reversalResult(10), RangeError);
});
