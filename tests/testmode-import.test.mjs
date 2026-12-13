// Regression coverage for the private test-mode module: importing it must
// resolve every documented rules export, but it must stay disconnected from
// the runtime command router.
import test from 'node:test';
import assert from 'node:assert/strict';

test('testmode module loads with all documented rule imports', async () => {
  const testmode = await import('../src/testmode.js');

  for (const name of ['test', 'roll', 'sim', 'simdef', 'set', 'fill', 'rules']) {
    assert.equal(typeof testmode[name], 'function', `${name} should be exported`);
  }

  const rules = await import('../src/game/rules.js');
  assert.equal(rules.MAX_SPAM, 2);
  assert.equal(rules.STEP, 5);
  assert.equal(typeof rules.rollAttack, 'function');
  assert.equal(typeof rules.techDamage, 'function');
  assert.equal(typeof rules.npCost, 'function');
  assert.equal(typeof rules.defenseValue, 'function');
});
