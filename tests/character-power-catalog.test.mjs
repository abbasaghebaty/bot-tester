import test from 'node:test';
import assert from 'node:assert/strict';
import { CHARACTER_CATALOG } from '../src/data/catalog/characters/index.js';
import { TECHNIQUE_CATALOG } from '../src/data/catalog/techniques/index.js';
import { CHARACTERS } from '../src/data/characters.js';
import { TECHNIQUES } from '../src/data/techniques.js';
import { validateCatalog } from '../src/data/validation/index.js';
import { techDamage, techNpCost } from '../src/game/rules/attack.js';

test('Yaga and Shoko are registered with their confirmed base resources', () => {
  assert.deepEqual(
    { hp: CHARACTERS.yaga.hp, np: CHARACTERS.yaga.np },
    { hp: 195, np: 190 },
  );
  assert.deepEqual(
    { hp: CHARACTERS.shoko.hp, np: CHARACTERS.shoko.np },
    { hp: 185, np: 190 },
  );
  assert.ok(CHARACTER_CATALOG.some((character) => character.key === 'yaga'));
  assert.ok(CHARACTER_CATALOG.some((character) => character.key === 'shoko'));
});

test('confirmed Yaga and Shoko attacks use their exact canonical ranks', () => {
  assert.deepEqual(
    {
      rank: TECHNIQUES.punch_kick.rank,
      damage: techDamage(TECHNIQUES.punch_kick, 1),
      cost: techNpCost(TECHNIQUES.punch_kick, 5),
    },
    { rank: 'pain', damage: 5, cost: 0 },
  );
  assert.deepEqual(
    {
      rank: TECHNIQUES.yaga_reinforced_punch.rank,
      damage: techDamage(TECHNIQUES.yaga_reinforced_punch, 1),
    },
    { rank: 'wound', damage: 20 },
  );
  assert.deepEqual(
    {
      rank: TECHNIQUES.yaga_doll_rush.rank,
      damage: techDamage(TECHNIQUES.yaga_doll_rush, 1),
      kind: TECHNIQUES.yaga_doll_rush.kind,
    },
    { rank: 'blood', damage: 25, kind: 'aoe' },
  );
  assert.deepEqual(
    {
      rank: TECHNIQUES.shoko_blade.rank,
      damage: techDamage(TECHNIQUES.shoko_blade, 1),
    },
    { rank: 'blood', damage: 25 },
  );
});

test('new character technique references and the complete catalog remain valid', () => {
  const techniqueIds = new Set(TECHNIQUE_CATALOG.map((technique) => technique.id));
  for (const key of ['yaga', 'shoko']) {
    const character = CHARACTER_CATALOG.find((item) => item.key === key);
    assert.ok(character);
    assert.ok(character.techniqueIds.every((id) => techniqueIds.has(id)));
  }
  assert.deepEqual(validateCatalog(), []);
});
