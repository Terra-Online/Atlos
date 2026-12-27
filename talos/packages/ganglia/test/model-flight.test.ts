import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion, type Action } from '#@/src/model/native.ts';
import { toRoute } from '#@/src/model/plan.ts';
import { composeRoutes } from '#@/src/v1/solver/route-result.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

function request(start: Vec3, actions: Action[], airGoal?: Vec3) {
  return {
    query: {
      starts: [{ id: 'player', position: start, cost: 0, state: 'available' as const }],
      goal: airGoal ?? actions.at(-1)!.to,
      ...(airGoal && { interaction: { radius: 0.02, airborne: true } }),
    },
    plan: { start: 'player', actions },
  };
}
const pad = (
  id: string,
  x: number,
  multiplier: number,
  duration = 3,
  y = 0.005,
  radius = 0.125,
) => {
  const position: Vec3 = [x, y, 0];
  return {
    id,
    position,
    kind: 'accelerate',
    goal: { position, interaction: { radius } },
    seeds: [],
    resolved: true,
    unitScale: true,
    duration,
    boostMultiplier: multiplier,
    speed: 0,
    overhead: 0,
    fixedLaunch: false,
    aim: null,
    height: 0,
    aimClearance: 0,
  };
};

const straight: Action = { mode: 'jump', to: [0.5, 0.005, 0], sprint: false, dash: false };

test('the chosen air waypoint or split controls which volume the jump enters', () => {
  const start: Vec3 = [-0.5, 0.005, 0],
    goal: Vec3 = [0, 2.005, 0.45];
  const [miss, turn, split, impossible] = prepareMotion(physical).execute([
    request(start, [straight], goal),
    request(start, [{ ...straight, control: { horizontalWaypoint: [0, 0.45] } }], goal),
    request(start, [{ ...straight, control: { horizontalSplit: 0.25 } }], [-0.25, 2.005, 0]),
    request(start, [{ ...straight, control: { horizontalWaypoint: [4, 4] } }]),
  ]);
  assert.deepEqual(miss, { status: 'rejected', reason: 'goal', index: 0 });
  for (const result of [turn, split]) {
    assert.equal(result.status, 'valid');
    assert.ok(result.cost < Math.sqrt(0.4));
    assert.equal(result.steps[0].contact, 'air');
  }
  assert.deepEqual(impossible, { status: 'rejected', reason: 'flight', index: 0 });
});

test('a jump through boost expiry brakes to the ordinary cap and cannot borrow a missing pad', () => {
  const source = {
    ...physical,
    devices: { ropes: [], devices: [pad('boost', -3.9, 2, 0.2, 0.005, 0.1)] },
  };
  const from: Vec3 = [-4.5, 0.005, 0],
    pickup: Action = { mode: 'walk', to: [-4, 0.005, 0], sprint: false, dash: false };
  const jump: Action = { ...straight, to: [4.5, 0.005, 0], boost: 'boost' };
  const [arrival, without, expired] = prepareMotion(source).execute([
    request(from, [pickup, jump]),
    request(from, [jump]),
    request(from, [pickup, { ...pickup, to: [-2, 0.005, 0] }, { ...jump, to: [4.5, 0.005, 0] }]),
  ]);
  assert.equal(arrival.status, 'valid');
  const flight = arrival.segments.at(-1)!;
  assert.ok(Math.abs(flight.flight!.control.expireAfter! - 0.2) < 1e-9);
  assert.equal(flight.flight?.control.expiredHorizontalSpeed, 5);
  assert.equal(composeRoutes([toRoute(arrival)], source.locomotion).status, 'complete');
  const dx = flight.points.at(-1)![0] - flight.points.at(-2)![0];
  const dt = flight.times.at(-1)! - flight.times.at(-2)!;
  assert.ok(Math.abs(dx / dt - 5) < 1e-6);
  assert.equal(arrival.steps.at(-1)!.remaining, 0);
  assert.deepEqual(without, { status: 'rejected', reason: 'boost', index: 0 });
  assert.deepEqual(expired, { status: 'rejected', reason: 'boost', index: 2 });
});

test('the starting pad is consumed before takeoff, then a new pickup replaces it once', () => {
  const first = pad('first', -4, 2),
    second = pad('second', -3.125, 3);
  const input = { ...physical, devices: { ropes: [], devices: [first, second] } };
  const jump: Action = { ...straight, boost: 'first', to: [4.5, 0.005, 0] };
  const walk: Action = { mode: 'walk', sprint: false, dash: false, to: [-3.25, 0.005, 0] };
  const from: Vec3 = [-4, 0.005, 0];
  const [inAir, returned, stale] = prepareMotion(input).execute([
    request(from, [jump]),
    request(from, [walk, { ...walk, to: from }]),
    request(from, [walk, { ...jump, to: [4, 0.005, 0] }]),
  ]);
  assert.equal(inAir.status, 'valid');
  assert.deepEqual(inAir.steps[0].consumed, ['first']);
  assert.equal(returned.status, 'valid');
  assert.deepEqual(returned.steps.at(-1)!.consumed, ['first', 'second']);
  assert.ok(Math.abs(returned.cost - (0.75 / 10 + 0.75 / 15)) < 1e-9);
  assert.deepEqual(stale, { status: 'rejected', reason: 'boost', index: 1 });
});

test('simultaneous and overlapping airborne pickups cover consecutive proof intervals', () => {
  const first = pad('first', -4, 2);
  const weak = pad('weak', -1.875, 1.1, 0.45, 1.65);
  const bridge = pad('bridge', -1.875, 2, 0.45, 1.65);
  const last = pad('last', 0.25, 2, 1, 2.005);
  const fly = (...devices: ReturnType<typeof pad>[]) =>
    prepareMotion({ ...physical, devices: { devices: [first, ...devices], ropes: [] } }).execute([
      request([-4, 0.005, 0], [{ ...straight, to: [4.5, 0.005, 0], boost: 'first' }]),
    ])[0];
  assert.equal(fly(bridge).status, 'rejected');
  assert.equal(fly(weak, last).status, 'rejected');
  const result = fly(weak, bridge, last);
  assert.equal(result.status, 'valid');
  assert.deepEqual(result.steps[0].consumed, ['first', 'weak', 'bridge', 'last']);
});
