import assert from 'node:assert/strict';
import test from 'node:test';

import { compare } from '#@/test/conformance.ts';
import { required, scenarios } from '#@/test/controls.ts';
test('every required plan has an independent motion ruling', () => {
  assert(Object.keys(required).length > 0);
  assert.deepEqual(scenarios.map((s) => s.id).sort(), Object.keys(required).sort());
});
for (const { id, query, actions, physical: world } of scenarios) {
  test(id, () => {
    const [actual] = compare(world, [{ query, plan: { start: query.starts[0].id, actions } }], id);
    const ruling = required[id];
    if ('elapsed' in ruling) {
      assert.equal(actual.status, 'valid');
      const expected = ruling.elapsed + query.starts[0].cost;
      assert(
        Math.abs(actual.cost - expected) <= 1e-8,
        id + ' expected ' + expected + ' got ' + actual.cost,
      );
    } else {
      assert.equal(actual.status, 'rejected');
      assert.equal(actual.reason, ruling.reason);
    }
  });
}
