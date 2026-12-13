// Confidential Ruleset boundary and the player-visible Power projection.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canAccessRuleset,
  getRuleset,
  getRulesetSection,
  RulesetAccessError,
} from '../src/game/ruleset/index.js';
import { POWER_SECTION_KEYS } from '../src/data/catalog/powers/sections.js';
import {
  getPublicPowerByCharacterKey,
  listPublicPowers,
} from '../src/data/registry/powers.js';
import { assertValidCatalog } from '../src/data/validation/index.js';

const context = (env = {}, extra = {}) => ({
  env,
  uid: 5,
  private: false,
  anonAdmin: false,
  ...extra,
});

test('the Ruleset is denied to players, private chat and anonymous admins', () => {
  assert.equal(canAccessRuleset(context()), false);
  assert.equal(canAccessRuleset(context({}, { private: true })), false);
  assert.equal(canAccessRuleset(context({}, { private: true, anonAdmin: true })), false);
  assert.throws(() => getRuleset(context()), RulesetAccessError);
  assert.throws(() => getRuleset(context({ OWNER_IDS: '7' })), RulesetAccessError);
});

test('only the owner and explicitly authorized administrators can read the Ruleset', () => {
  const owner = context({ OWNER_IDS: '7' }, { uid: 7 });
  const admin = context({ OWNER_IDS: '7', ADMIN_IDS: '9, 10' }, { uid: 10 });

  assert.equal(canAccessRuleset(owner), true);
  assert.equal(canAccessRuleset(admin), true);
  assert.equal(getRuleset(owner).authority.masterless, true);
  assert.equal(getRuleset(admin).confidentiality.level, 'confidential');

  const attack = getRulesetSection(admin, 'attack');
  assert.equal(attack.id, 'attack');
  assert.equal(attack.value.ranks.pain.baseDamage, 5);
});

test('the Ruleset exposes the confirmed damage and NP formulas', () => {
  const owner = context({ OWNER_IDS: '7' }, { uid: 7 });
  const attack = getRulesetSection(owner, 'attack');
  assert.equal(attack.value.damage.formula, 'baseDamage + STEP * (finalRoll - 1)');
  assert.equal(attack.value.npCost.formula, 'floor((value / 2) / 5) * 5');
  assert.equal(attack.value.npCost.universalExtra, 10);
  assert.equal(attack.value.npCost.undefendableExtra, 5);
  assert.equal(attack.value.npCost.revealingExtra, 5);
  const defense = getRulesetSection(owner, 'defense');
  assert.deepEqual(defense.value.npCost.standardRanks, ['simple', 'reinforced', 'advanced']);
  assert.equal(defense.value.npCost.dodge, 'unspecified');
});

test('the Ruleset catalog declares every required Power section without inventing rules', () => {
  const owner = context({ OWNER_IDS: '7' }, { uid: 7 });
  const ruleset = getRuleset(owner);
  const declared = ruleset.powerCatalog.sections.map((section) => section.id);

  assert.deepEqual(declared, [...POWER_SECTION_KEYS]);
  for (const id of ['moodAttack', 'summonAttack', 'domainExpansion', 'antiDomain', 'seal', 'mood', 'summon', 'specialTechnique']) {
    assert.equal(ruleset.mechanics[id], 'pending-rules');
    assert.equal(ruleset.powerCatalog.sections.find((section) => section.id === id).status, 'pending-rules');
  }
});

test('the public Power projection carries identity/resources and no confidential numbers', () => {
  assert.equal(assertValidCatalog(), true);

  const yuji = getPublicPowerByCharacterKey('yuji');
  assert.ok(yuji);
  assert.deepEqual(
    { hp: yuji.character.hp, np: yuji.character.np },
    { hp: 205, np: 210 },
  );
  assert.deepEqual(
    yuji.sections.map((section) => section.id),
    [...POWER_SECTION_KEYS],
  );

  const serialized = JSON.stringify(yuji);
  for (const secret of ['baseDamage', 'baseValue', 'perDie', '"rank"', '"base"']) {
    assert.equal(serialized.includes(secret), false, `${secret} must not leak into public Power`);
  }

  const all = listPublicPowers();
  assert.ok(all.length > 0);
  for (const power of all) {
    assert.ok(power.character.key);
    assert.equal(power.sections.length, POWER_SECTION_KEYS.length);
  }
});
