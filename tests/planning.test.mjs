import test from 'node:test';
import assert from 'node:assert/strict';
import { getAbilityByKey } from '../src/data/registry/abilities.js';
import { techDamage, techNpCost, defenseValue } from '../src/game/rules.js';
import { planEffects } from '../src/game/planning/effects.js';
import { calculateAbilityCost } from '../src/game/planning/costs.js';
import { planAbility } from '../src/game/planning/ability.js';

const actor = { user_id: 1 };
const players = [
  { user_id: 1, name: 'Actor', char_key: 'yuji', team: 'red', alive: 1, hp: 100, max_hp: 205, np: 80, max_np: 210 },
  { user_id: 2, name: 'Target', char_key: 'maki', team: 'blue', alive: 1, hp: 120, max_hp: 180, np: 40, max_np: 120 },
];
const baseContext = { game: { status: 'active' }, players };
const technique = (overrides = {}) => ({ ...getAbilityByKey('blackflash'), ...overrides });
const defense = (overrides = {}) => ({ ...getAbilityByKey('dodge'), ...overrides });
const damageContext = (finalRoll = 5) => ({ ...baseContext, calculation: { finalRoll } });

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('damage Effect uses the existing techDamage formula and resolved target IDs', () => {
  const ability = technique();
  const result = planEffects({ ability, context: damageContext(6), targets: [{ id: 2 }] });
  assert.equal(result.ok, true);
  assert.equal(result.effects[0].amount, techDamage(ability.config.legacy, 6));
  assert.deepEqual(result.effects[0].targetIds, [2]);
});

test('damage Effect rejects missing, zero, negative, non-finite and non-numeric finalRoll', () => {
  const ability = technique();
  for (const context of [
    { players }, damageContext(0), damageContext(-1), damageContext(Number.NaN),
    damageContext(Number.POSITIVE_INFINITY), damageContext('5'),
  ]) {
    const result = planEffects({ ability, context, targets: [{ id: 2 }] });
    assert.equal(result.ok, false);
    assert.equal(result.effects.length, 0);
  }
});

test('damage Effect rejects invalid calculation results and reports thrown calculations', () => {
  const invalid = technique({ config: { legacy: { rank: null, base: 'bad', kind: 'normal' } } });
  const invalidResult = planEffects({ ability: invalid, context: damageContext(), targets: [{ id: 2 }] });
  assert.equal(invalidResult.errors[0].code, 'invalid_calculation_result');

  const legacy = {};
  Object.defineProperty(legacy, 'rank', { get() { throw new TypeError('broken config'); } });
  const throwing = technique({ config: { legacy } });
  const thrownResult = planEffects({ ability: throwing, context: damageContext(), targets: [{ id: 2 }] });
  assert.equal(thrownResult.errors[0].code, 'calculation_failed');
});

test('defense Effect uses defenseRoll and the existing defenseValue formula without finalRoll', () => {
  const ability = defense();
  const context = { ...baseContext, calculation: { defenseRoll: 4 } };
  const result = planEffects({ ability, context, targets: [{ id: 1 }] });
  assert.equal(result.ok, true);
  assert.equal(result.effects[0].value, defenseValue(ability.config.legacy, 4));
  assert.deepEqual(result.effects[0].targetIds, [1]);
});

test('defense Effect rejects missing and invalid defenseRoll', () => {
  const ability = defense();
  for (const roll of [undefined, 0, 11, 1.5, '4', Number.NaN]) {
    const context = { ...baseContext, calculation: roll === undefined ? {} : { defenseRoll: roll } };
    const result = planEffects({ ability, context, targets: [{ id: 1 }] });
    assert.equal(result.ok, false);
  }
});

test('defense Effect rejects invalid calculation results', () => {
  const ability = defense({ config: { legacy: { base: 'bad', perDie: 5 } } });
  const result = planEffects({
    ability, context: { ...baseContext, calculation: { defenseRoll: 4 } }, targets: [{ id: 1 }],
  });
  assert.equal(result.errors[0].code, 'invalid_calculation_result');
});

test('unsupported Effect types and resolvers are explicit', () => {
  const unknownType = planEffects({
    ability: technique({ effects: [{ type: 'buff' }] }),
    context: damageContext(), targets: [{ id: 2 }],
  });
  const unknownResolver = planEffects({
    ability: technique({ effects: [{ type: 'damage', resolver: 'other' }] }),
    context: damageContext(), targets: [{ id: 2 }],
  });
  assert.equal(unknownType.errors[0].code, 'unsupported_effect');
  assert.equal(unknownResolver.errors[0].code, 'unsupported_effect_resolver');
});

test('none Cost produces an empty cost list', () => {
  assert.deepEqual(calculateAbilityCost({ ability: defense(), effects: [] }),
    { ok: true, costs: [], errors: [] });
});

test('fixed Cost accepts only finite non-negative NP amounts', () => {
  const valid = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'np', amount: 20 } }), effects: [],
  });
  assert.deepEqual(valid.costs, [{ mode: 'fixed', resource: 'np', amount: 20 }]);
  assert.equal(valid.ok, true);
  for (const amount of [-1, '20', Number.NaN, Number.POSITIVE_INFINITY]) {
    const invalid = calculateAbilityCost({
      ability: technique({ cost: { mode: 'fixed', resource: 'np', amount } }), effects: [],
    });
    assert.equal(invalid.errors[0].code, 'invalid_fixed_cost_amount');
  }
});

test('fixed Cost explicitly rejects HP and unknown resources', () => {
  const hp = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'hp', amount: 20 } }), effects: [],
  });
  const unknown = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'mana', amount: 20 } }), effects: [],
  });
  assert.equal(hp.errors[0].code, 'fixed_cost_resource_forbidden');
  assert.equal(unknown.errors[0].code, 'unsupported_fixed_cost_resource');
});

test('fixed Cost rejects incomplete definitions', () => {
  for (const cost of [{ mode: 'fixed', amount: 20 }, { mode: 'fixed', resource: 'np' }]) {
    const result = calculateAbilityCost({ ability: technique({ cost }), effects: [] });
    assert.equal(result.errors[0].code, 'malformed_fixed_cost');
  }
});

test('unsupported Cost modes and legacy resolvers are explicit', () => {
  const mode = calculateAbilityCost({
    ability: technique({ cost: { mode: 'dynamic' } }), effects: [],
  });
  const resolver = calculateAbilityCost({
    ability: technique({ cost: { mode: 'legacy', resolver: 'other' } }), effects: [],
  });
  assert.equal(mode.errors[0].code, 'unsupported_cost_mode');
  assert.equal(resolver.errors[0].code, 'unsupported_legacy_cost_resolver');
});

test('legacy Cost reuses techNpCost with the already-planned damage value', () => {
  const ability = technique();
  const damage = techDamage(ability.config.legacy, 6);
  const result = calculateAbilityCost({ ability, effects: [{ type: 'damage', amount: damage }] });
  assert.equal(result.ok, true);
  assert.equal(result.costs[0].amount, techNpCost(ability.config.legacy, damage));
});

test('legacy Cost rejects missing damage, missing config and thrown calculation', () => {
  const noDamage = calculateAbilityCost({ ability: technique(), effects: [] });
  const missingConfig = calculateAbilityCost({
    ability: technique({ config: {} }), effects: [{ type: 'damage', amount: 10 }],
  });
  const legacy = {};
  Object.defineProperty(legacy, 'free', { get() { throw new TypeError('broken config'); } });
  const throwing = calculateAbilityCost({
    ability: technique({ config: { legacy }, cost: { mode: 'legacy', resolver: 'techNpCost' } }),
    effects: [{ type: 'damage', amount: 10 }],
  });
  assert.equal(noDamage.errors[0].code, 'legacy_cost_requires_damage');
  assert.equal(missingConfig.errors[0].code, 'missing_legacy_calculation_data');
  assert.equal(throwing.errors[0].code, 'calculation_failed');
});

test('unified planner produces a technique plan with resolved targets and calculated cost', () => {
  const ability = technique();
  const result = planAbility({
    ability, actor, context: damageContext(6), selectedTargetIds: [2],
  });
  assert.equal(result.status, 'planned');
  assert.equal(result.abilityId, ability.id);
  assert.deepEqual(result.targets, [{ type: 'player', id: 2, name: 'Target' }]);
  assert.equal(result.effects[0].type, 'damage');
  assert.equal(result.costs[0].resource, 'np');
});

test('unified planner produces a defense plan without requiring finalRoll', () => {
  const result = planAbility({
    ability: defense(), actor, context: { ...baseContext, calculation: { defenseRoll: 4 } },
  });
  assert.equal(result.status, 'planned');
  assert.equal(result.effects[0].type, 'defense');
  assert.equal(result.effects[0].value, 20);
  assert.deepEqual(result.costs, []);
});

test('target resolution failure never produces a successful or partial plan', () => {
  const result = planAbility({
    ability: technique(), actor, context: damageContext(), selectedTargetIds: [999],
  });
  assert.equal(result.status, 'rejected');
  assert.equal(result.effects.length, 0);
  assert.equal(result.costs.length, 0);
  assert.equal(result.errors[0].stage, 'targets');
});

test('unsupported target, Effect and Cost definitions are surfaced', () => {
  const target = planAbility({
    ability: technique({ targeting: { mode: 'custom', selection: 'manual' } }),
    actor, context: damageContext(), selectedTargetIds: [2],
  });
  const effect = planAbility({
    ability: technique({ effects: [{ type: 'heal' }] }),
    actor, context: damageContext(), selectedTargetIds: [2],
  });
  const cost = planAbility({
    ability: technique({ cost: { mode: 'percentage', resource: 'np' } }),
    actor, context: damageContext(), selectedTargetIds: [2],
  });
  assert.equal(target.status, 'unsupported');
  assert.equal(effect.status, 'unsupported');
  assert.equal(cost.status, 'unsupported');
});

test('invalid Ability, Actor, Context and Actor resource snapshot are rejected', () => {
  const invalidAbility = planAbility({ ability: {}, actor, context: baseContext });
  const invalidActor = planAbility({ ability: technique(), actor: { user_id: 0 }, context: damageContext() });
  const invalidContext = planAbility({ ability: technique(), actor, context: { players: 'bad' } });
  const invalidSnapshot = planAbility({
    ability: technique(), actor,
    context: { ...damageContext(), players: [{ ...players[0], np: -1 }, players[1] ] },
    selectedTargetIds: [2],
  });
  assert.equal(invalidAbility.status, 'rejected');
  assert.equal(invalidActor.errors[0].code, 'invalid_actor');
  assert.equal(invalidContext.errors[0].code, 'invalid_context');
  assert.equal(invalidSnapshot.errors[0].code, 'invalid_actor_snapshot');
});

test('integrated planner rejects fixed HP Cost', () => {
  const result = planAbility({
    ability: technique({ cost: { mode: 'fixed', resource: 'hp', amount: 10 } }),
    actor, context: damageContext(), selectedTargetIds: [2],
  });
  assert.equal(result.status, 'rejected');
  assert.equal(result.errors[0].code, 'fixed_cost_resource_forbidden');
});

test('planner does not mutate inputs, use randomness, or depend on resource affordability', () => {
  const ability = deepFreeze(technique({ cost: { mode: 'fixed', resource: 'np', amount: 20 } }));
  const context = deepFreeze({
    ...damageContext(6),
    players: [{ ...players[0], np: 0 }, players[1]],
  });
  const frozenActor = deepFreeze({ ...actor });
  const previousRandom = Math.random;
  Math.random = () => { throw new Error('planner must not use randomness'); };
  try {
    const first = planAbility({ ability, actor: frozenActor, context, selectedTargetIds: [2] });
    const second = planAbility({ ability, actor: frozenActor, context, selectedTargetIds: [2] });
    assert.deepEqual(first, second);
    assert.equal(first.status, 'planned');
    assert.equal(first.costs[0].amount, 20);
    assert.equal(context.players[0].hp, 100);
    assert.equal(context.players[0].np, 0);
    assert.equal(context.players[1].hp, 120);
  } finally {
    Math.random = previousRandom;
  }
});


test('fixed heal Effect creates a deterministic intent for every resolved target', () => {
  const ability = technique({ effects: [{ type: 'heal', resolver: 'fixed', amount: 35 }] });
  const targets = [{ id: 2 }, { id: 3 }];
  const result = planEffects({ ability, context: baseContext, targets });
  assert.deepEqual(result, {
    ok: true,
    effects: [{ type: 'heal', resolver: 'fixed', amount: 35, targetIds: [2, 3] }],
    errors: [],
  });
});

test('heal Effect rejects missing, malformed, zero, negative and non-finite amounts', () => {
  const targets = [{ id: 2 }];
  for (const definition of [
    { type: 'heal', resolver: 'fixed' },
    { type: 'heal', resolver: 'fixed', amount: '20' },
    { type: 'heal', resolver: 'fixed', amount: 0 },
    { type: 'heal', resolver: 'fixed', amount: -1 },
    { type: 'heal', resolver: 'fixed', amount: Number.NaN },
    { type: 'heal', resolver: 'fixed', amount: Number.POSITIVE_INFINITY },
  ]) {
    const result = planEffects({
      ability: technique({ effects: [definition] }), context: baseContext, targets,
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'invalid_heal_amount');
    assert.deepEqual(result.effects, []);
  }
});

test('heal Effect rejects unsupported resolvers and empty or malformed resolved targets', () => {
  const unsupported = planEffects({
    ability: technique({ effects: [{ type: 'heal', resolver: 'reversalResult' }] }),
    context: baseContext, targets: [{ id: 2 }],
  });
  const empty = planEffects({
    ability: technique({ effects: [{ type: 'heal', resolver: 'fixed', amount: 20 }] }),
    context: baseContext, targets: [],
  });
  const malformed = planEffects({
    ability: technique({ effects: [{ type: 'heal', resolver: 'fixed', amount: 20 }] }),
    context: baseContext, targets: [{ id: 0 }],
  });
  assert.equal(unsupported.errors[0].code, 'unsupported_effect_resolver');
  assert.equal(empty.errors[0].code, 'heal_requires_targets');
  assert.equal(malformed.errors[0].code, 'invalid_resolved_targets');
});

test('per-target Fixed NP Cost multiplies its unit amount by one, two, or three resolved targets', () => {
  for (const [targetCount, expected] of [[1, 25], [2, 50], [3, 75]]) {
    const targets = Array.from({ length: targetCount }, (_, index) => ({ id: index + 2 }));
    const result = calculateAbilityCost({
      ability: technique({ cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true } }),
      effects: [], targets,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.costs, [{
      mode: 'fixed', resource: 'np', perTarget: true,
      unitAmount: 25, targetCount, amount: expected,
    }]);
  }
});

test('per-target Fixed NP Cost produces zero for an empty resolved target set', () => {
  const result = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true } }),
    effects: [], targets: [],
  });
  assert.equal(result.ok, true);
  assert.equal(result.costs[0].targetCount, 0);
  assert.equal(result.costs[0].amount, 0);
});

test('per-target Fixed NP Cost rejects invalid amounts, flags and malformed target sets', () => {
  for (const amount of [-1, '25', Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = calculateAbilityCost({
      ability: technique({ cost: { mode: 'fixed', resource: 'np', amount, perTarget: true } }),
      effects: [], targets: [{ id: 2 }],
    });
    assert.equal(result.errors[0].code, 'invalid_fixed_cost_amount');
  }
  const invalidFlag = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: 'yes' } }),
    effects: [], targets: [{ id: 2 }],
  });
  const invalidTargets = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true } }),
    effects: [], targets: [{ id: 2 }, { id: 2 }],
  });
  assert.equal(invalidFlag.errors[0].code, 'invalid_per_target_flag');
  assert.equal(invalidTargets.errors[0].code, 'invalid_resolved_targets');
});

test('per-target Fixed Cost retains NP-only restrictions', () => {
  const hp = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'hp', amount: 25, perTarget: true } }),
    effects: [], targets: [{ id: 2 }],
  });
  const unknown = calculateAbilityCost({
    ability: technique({ cost: { mode: 'fixed', resource: 'mana', amount: 25, perTarget: true } }),
    effects: [], targets: [{ id: 2 }],
  });
  assert.equal(hp.errors[0].code, 'fixed_cost_resource_forbidden');
  assert.equal(unknown.errors[0].code, 'unsupported_fixed_cost_resource');
});

test('unified planner creates a healing plan and charges NP per resolved teammate', () => {
  const ability = technique({
    category: 'support',
    targeting: { mode: 'all_allies', selection: 'automatic' },
    effects: [{ type: 'heal', resolver: 'fixed', amount: 35 }],
    cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true },
  });
  const context = {
    game: { status: 'active' },
    players: [
      players[0],
      { ...players[1], team: 'red' },
      { user_id: 3, name: 'Ally Two', char_key: 'maki', team: 'red', alive: 1,
        hp: 90, max_hp: 180, np: 30, max_np: 120 },
      { user_id: 4, name: 'Enemy', char_key: 'maki', team: 'blue', alive: 1,
        hp: 100, max_hp: 180, np: 30, max_np: 120 },
    ],
  };
  const result = planAbility({ ability, actor, context });
  assert.equal(result.status, 'planned');
  assert.deepEqual(result.targets.map((target) => target.id), [2, 3]);
  assert.deepEqual(result.effects, [{
    type: 'heal', resolver: 'fixed', amount: 35, targetIds: [2, 3],
  }]);
  assert.equal(result.costs[0].amount, 50);
  assert.equal(result.costs[0].targetCount, 2);
});

test('unified planner rejects healing when Target Resolver cannot resolve any target', () => {
  const ability = technique({
    category: 'support',
    targeting: { mode: 'all_allies', selection: 'automatic' },
    effects: [{ type: 'heal', resolver: 'fixed', amount: 35 }],
    cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true },
  });
  const result = planAbility({
    ability, actor, context: { ...baseContext, players: [players[0]] },
  });
  assert.equal(result.status, 'rejected');
  assert.equal(result.errors[0].stage, 'targets');
  assert.deepEqual(result.effects, []);
  assert.deepEqual(result.costs, []);
});

test('healing planning is deterministic and does not mutate Ability, Actor, or Context', () => {
  const ability = deepFreeze(technique({
    category: 'support',
    targeting: { mode: 'all_allies', selection: 'automatic' },
    effects: [{ type: 'heal', resolver: 'fixed', amount: 35 }],
    cost: { mode: 'fixed', resource: 'np', amount: 25, perTarget: true },
  }));
  const context = deepFreeze({
    game: { status: 'active' },
    players: [
      players[0],
      { ...players[1], team: 'red' },
    ],
  });
  const frozenActor = deepFreeze({ ...actor });
  const first = planAbility({ ability, actor: frozenActor, context });
  const second = planAbility({ ability, actor: frozenActor, context });
  assert.deepEqual(first, second);
  assert.equal(first.status, 'planned');
  assert.equal(context.players[1].hp, 120);
  assert.equal(context.players[0].np, 80);
});


test('live catalog attack and defense Abilities produce complete plans from D1-shaped snapshots', () => {
  const attack = planAbility({
    ability: getAbilityByKey('blackflash'), actor,
    context: damageContext(6), selectedTargetIds: [2],
  });
  assert.equal(attack.status, 'planned');
  assert.equal(attack.effects[0].type, 'damage');
  assert.equal(attack.costs[0].resource, 'np');
  assert.deepEqual(attack.targets.map((target) => target.id), [2]);

  const defensePlan = planAbility({
    ability: getAbilityByKey('dodge'), actor,
    context: { ...baseContext, calculation: { defenseRoll: 4 } },
  });
  assert.equal(defensePlan.status, 'planned');
  assert.equal(defensePlan.effects[0].type, 'defense');
  assert.equal(defensePlan.effects[0].value, 20);
});
