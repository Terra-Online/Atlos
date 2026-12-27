import assert from 'node:assert/strict';
import { test } from 'node:test';

import { prepareMotion } from '#@/src/model/native.ts';
import { toRoute } from '#@/src/model/plan.ts';
import { sampleJourney } from '#@/src/playback.ts';
import { check, scenarios } from '#@/test/conformance/cases.ts';
import { reference } from '#@/test/conformance/reference.ts';

test('the fixed control plans retain the v1 motion rulings', () => {
  check(
    scenarios,
    ({ physical, query, actions }) => {
      const executor = prepareMotion(physical, 'v1-reference');
      const [outcome] = executor.execute([{ query, plan: { start: 'player', actions } }]);
      return outcome;
    },
    reference,
  );
});

test('batch replay prices the first hit and rejects an unsupported landing', () => {
  const { physical, query, actions } = scenarios.find((c) => c.id === 'first-air-hit')!;
  const forged = { start: 'player', actions, cost: 0, times: [0], model: { gravity: 0 } };
  const executor = prepareMotion(physical);
  const [accepted, missed] = executor.execute([
    { query, plan: forged },
    {
      query: { starts: query.starts, goal: [5.7, 0.005, 0] },
      plan: { start: 'player', actions: [actions[0], { ...actions[1], to: [5.7, 0.005, 0] }] },
    },
  ]);
  assert.equal(accepted.status, 'valid');
  const route = toRoute(accepted);
  assert.ok(Math.abs(route.cost - 1.145832755431992) < 1e-8);
  assert.equal(sampleJourney(route, 0.4).mode, 'jump');
  const end = sampleJourney(route, 2).position;
  assert.ok(Math.abs(end[0] - 0.9) < 1e-6);
  assert.deepEqual(missed, { status: 'rejected', reason: 'support', index: 1 });
});

test('an approach-speed experiment cannot change the reference profile', () => {
  const { physical, query, actions } = scenarios.find((c) => c.id === 'reverse-approach')!;
  const request = { query, plan: { start: 'player', actions } };
  const experiment = prepareMotion(physical, 'approach-speed');
  const frozen = prepareMotion(physical, 'v1-reference');
  assert.deepEqual(prepareMotion(physical).binding, frozen.binding);
  assert.notEqual(experiment.binding.snapshot, frozen.binding.snapshot);
  assert.deepEqual(experiment.execute([request])[0], {
    status: 'rejected',
    reason: 'gait',
    index: 1,
  });
  assert.equal(frozen.execute([request])[0].status, 'valid');
});
