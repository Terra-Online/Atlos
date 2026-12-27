import assert from 'node:assert/strict';

import type { Vec3 } from '#@/src/geometry.ts';
import { motionBinding, type prepareMotion } from '#@/src/model/native.ts';
import type { Action, Checkpoint } from '#@/src/model/plan.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

export type Decision = Action & { mode: 'walk' | 'jump' | 'drop' | 'run-off' };
export type Scenario = {
  id: string;
  physical: PhysicalInput;
  query: RouteQuery;
  actions: Decision[];
};
export type Observation =
  | { status: 'valid'; cost: number; steps: Checkpoint[] }
  | { status: 'rejected' | 'unsupported' | 'missing' | 'error'; reason: string; index: number };

// Independent inventory. Losing a fixture, an entire capability or a native
// response must fail even if both execution loops produce the same short list.
const flightTime = 2 * Math.sqrt((2 * 2) / 10) + 0.2;
const shortRun = Math.sqrt(5 ** 2 + 2 * 0.05) - 5;
const rampRise = -0.095 + 0.3 * (Math.SQRT2 - 1);
// Successful entries are movement seconds. The pickup goal is entered
// 1.9 metres into a four metre flight during its apex dwell.
const required: Record<string, { reason: string } | { elapsed: number }> = {
  // Frozen ledge approach includes the part supported by the foot sphere.
  'ledge-hit': { elapsed: 0.7680418430714994 },
  'early-boost-hit': { elapsed: 0.2 + 0.49143528280123266 },
  'turn-off-ledge': { elapsed: 1.2898101822237655 },
  'first-air-hit': { elapsed: 1 / 5 + (flightTime * 1.9) / 4 },
  'miss-air-hit': { reason: 'goal' },
  'short-approach': { elapsed: shortRun + flightTime },
  'reverse-approach': { elapsed: shortRun + flightTime },
  'no-activation': { reason: 'gait' },
  'dash-across-seam': { elapsed: 0.3 + 3 / 7 },
  'within-support-range': { elapsed: 2 / 5 },
  'beyond-support-range': { reason: 'support' },
  'settle-from-teleport': { elapsed: 2 / 5 },
  'buried-teleport': { elapsed: Math.hypot(2, 0.005) / 5 },
  'low-riser': { elapsed: 0.4044843941971038 },
  'slope-junction': { elapsed: Math.hypot(0.06, rampRise) / 5 },
  'pickup-then-expiry': { elapsed: 1 / 5 + 2 / 10 + 1 / 5 },
  overrun: { reason: 'after-goal' },
  'outside-run-cap': { reason: 'flight' },
  'missed-pad': { elapsed: 2 / 5 },
  'interrupt-dash': { reason: 'gait' },
};

const point = (x: number, y = 0.005): Vec3 => [x, y, 0];
const walk = (x: number, sprint = false, dash = false): Decision => ({
  mode: 'walk',
  to: point(x),
  sprint,
  dash,
});
const jump = (x: number, sprint = false): Decision => ({
  mode: 'jump',
  to: point(x),
  sprint,
  dash: false,
});
const stamina = {
  capacity: 8,
  initial: 8,
  activationCost: 1,
  recoveryRate: 0,
  recoveryDelay: 0.5,
  reserve: 0,
};
const athlete = {
  ...physical,
  locomotion: { ...physical.locomotion, sprintAcceleration: 1, stamina },
  movement: {
    ...physical.movement,
    model: { ...physical.movement.model, maxHorizontalSpeed: 6.5, startHorizontalSpeed: 9 },
  },
};
function plan(
  id: string,
  start: Vec3,
  actions: Decision[],
  world = physical,
  airGoal?: Vec3,
): Scenario {
  return {
    id,
    physical: world,
    actions,
    query: {
      starts: [{ id: 'player', position: start, cost: 0.25, state: 'available' }],
      goal: airGoal ?? actions.at(-1)!.to,
      ...(airGoal && { interaction: { radius: 0.1, airborne: true } }),
    },
  };
}
const runner = {
  ...athlete,
  locomotion: { ...athlete.locomotion, dash: { speed: 10, cost: 2, duration: 0.3, cooldown: 1 } },
};
const pad = {
  ...physical,
  devices: {
    ropes: [],
    devices: [
      {
        id: 'pad',
        kind: 'accelerate',
        position: point(-0.9),
        goal: { position: point(-0.9), interaction: { radius: 0.1 } },
        seeds: [],
        unitScale: true,
        resolved: true,
        speed: 0,
        overhead: 0,
        duration: 0.2,
        fixedLaunch: false,
        aim: null,
        height: 0,
        aimClearance: 0,
        boostMultiplier: 2,
      },
    ],
  },
};
// Probe ordinary contact at the walk target, keeping the goal at the actual
// feet and the start independent of arrival settling.
function contact(id: string, height: number) {
  const sample = plan(id, point(-1), [walk(1)]);
  sample.actions[0].to = point(1, height);
  return sample;
}
const floors = (left: number, y: number, right: number): Vec3[] => [
  [left, y, -3],
  [right, y, -3],
  [right, y, 3],
  [left, y, 3],
];
const terrace = (shelves: [Vec3[], Vec3[]]): PhysicalInput => ({
  ...physical,
  ground: {
    ...physical.ground,
    surfaces: shelves.map((vertices, id) => ({ id: String(id), vertices })),
  },
  collision: { positions: shelves.flat(2), indices: [0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6] },
});
const ledge = terrace([floors(0, 5, 4), floors(4.5, 0, 10)]);
const incline = terrace([floors(-2, 0, 0), floors(0, 0, 2).map(([x, , z]) => [x, x, z])]);
incline.movement = { ...physical.movement, stepUp: 0.1 };
// Only the upper face is navigable. Its voxel height already includes
// 5 mm of clearance. The lower mesh would put the body through that face.
const buried = terrace([floors(-2, 0, 2), floors(-2, 0.25, 2)]);
buried.ground.build = { cellHeight: 0.05 };
buried.ground.surfaces = [{ id: 'voxel', vertices: floors(-2, 0.255, 2) }];
export const scenarios = [
  plan(
    'slope-junction',
    point(-0.155),
    [{ ...walk(-0.095), to: point(-0.095, 0.005 + rampRise) }],
    incline,
  ),
  plan('buried-teleport', point(-1), [{ ...walk(1), to: point(1, 0.255) }], buried),
  plan(
    'low-riser',
    point(-1),
    [{ ...walk(1), to: point(1, 0.105) }],
    terrace([floors(-2, 0, 0), floors(0, 0.1, 2)]),
  ),
  plan(
    'ledge-hit',
    point(3.5, 5.005),
    [{ mode: 'run-off', to: point(6), sprint: false, dash: false }],
    ledge,
    point(5.25, 3.25),
  ),
  plan(
    'early-boost-hit',
    point(-2),
    [
      walk(-1),
      {
        mode: 'jump',
        sprint: false,
        dash: false,
        to: point(0),
        boost: 'pad',
        control: { horizontalWaypoint: [-0.5, 0.45] },
      },
    ],
    {
      ...pad,
      devices: { ropes: [], devices: [{ ...pad.devices.devices[0], duration: 0.7 }] },
    },
    [-0.5, 2.005, 0.45],
  ),

  plan(
    'turn-off-ledge',
    point(3.5, 5.005),
    [
      {
        mode: 'run-off',
        to: [6, 0.005, 0.9],
        sprint: false,
        dash: false,
        control: { exit: [4.5, 0], speedFraction: 0.5, terminal: 'balanced' },
      },
    ],
    ledge,
  ),
  plan('first-air-hit', point(-2), [walk(-1), jump(3)], physical, point(1, 2.005)),
  plan('miss-air-hit', point(-2), [walk(-1), jump(3)], physical, point(1, 2.106)),
  plan('short-approach', point(-4.05), [walk(-4, true), jump(4.5, true)], athlete),
  plan('reverse-approach', point(-3.95), [walk(-4, true), jump(4.5, true)], athlete),
  plan('no-activation', point(-4.05), [walk(-4, true), jump(4.5, true)], {
    ...athlete,
    locomotion: { ...athlete.locomotion, stamina: { ...stamina, initial: 0 } },
  }),
  plan('dash-across-seam', point(-3), [walk(-2, true, true), walk(3, true, true)], runner),
  plan('interrupt-dash', point(-3), [walk(-2, true, true), walk(3)], runner),
  plan('overrun', point(-2), [walk(-1), jump(3), jump(-1)], physical, point(1, 2.005)),
  plan('outside-run-cap', point(-4), [jump(4.5)], athlete, point(0, 2.005)),
  contact('within-support-range', 0.31),
  contact('beyond-support-range', 0.311),
  plan('settle-from-teleport', point(-1, 0.64), [walk(1)], {
    ...physical,
    movement: { ...physical.movement, stepDown: 0.6 },
    ground: {
      ...physical.ground,
      build: { cellHeight: 0.05 },
      surfaces: [{ id: 'voxel', vertices: [point(-5, 0.02), [5, 0.02, -5], [5, 0.02, 5]] }],
    },
  }),
  plan('pickup-then-expiry', point(-2), [walk(-1), walk(1), walk(2)], pad),
  plan('missed-pad', point(-2), [walk(-1.01), walk(-2.02)], pad),
];

export function check(
  cases: Scenario[],
  prepare: typeof prepareMotion,
  anchor: (sample: Scenario) => Observation,
) {
  const seen = new Set<string>();
  const pending = new Set(Object.keys(required));
  assert.ok(pending.size, 'no conformance rules');
  for (const sample of cases) {
    const { id } = sample;
    assert.ok(pending.delete(id), 'duplicate or unknown motion case ' + id);
    const input = structuredClone(sample);
    const executor = prepare(input.physical, 'v1-reference');
    assert.deepEqual(
      executor.binding,
      motionBinding(sample.physical, 'v1-reference'),
      id + ' different world, model or rules',
    );
    if (id === 'short-approach' || id === 'reverse-approach') {
      const dx = input.actions[0].to[0] - input.query.starts[0].position[0];
      assert.equal(Math.sign(dx), id === 'short-approach' ? 1 : -1, id + ' approach direction');
    }
    const { query, actions } = input;
    const request = { query, plan: { start: query.starts[0].id, actions } };
    const identity = JSON.stringify([executor.binding.snapshot, request]);
    assert.ok(!seen.has(identity), id + ' duplicated a required control plan');
    seen.add(identity);
    const [actual] = executor.execute([request]);
    assert.deepEqual(input, sample, id + ' changed its bound world, query or controls');
    const expected = anchor(input);
    assert.deepEqual(input, sample, id + ' reference mutated its inputs');
    for (const outcome of [expected, actual]) {
      const ruling = required[id];
      if ('elapsed' in ruling) {
        assert.equal(outcome.status, 'valid', id + ' must execute');
        assert.equal(outcome.steps.length, sample.actions.length, id);
        const seconds = ruling.elapsed + sample.query.starts[0].cost;
        assert.ok(
          Math.abs(outcome.cost - seconds) <= 1e-8,
          id + ' expected ' + seconds + ' s, got ' + outcome.cost + ' s (tolerance 1e-8 s)',
        );
      } else {
        assert.equal(outcome.status, 'rejected', id + ' must be rejected');
        assert.equal(outcome.reason, ruling.reason, id);
      }
    }
    equivalent(id, expected, actual);
  }
  assert.deepEqual([...pending], [], 'missing motion cases: ' + [...pending].join(', '));
}

// Fixed-world coordinates are in metres, clocks in seconds, velocity in m/s.
// The contact and event checks below stay exact. Even a micron cannot excuse
// missing a surface. Relative error accounts for accumulation along long spans.
export function equivalent(id: string, expected: Observation, actual: Observation) {
  if (expected.status !== 'valid' || actual.status !== 'valid')
    return assert.deepEqual(actual, expected, id);
  function near(field: string, a: number, b: number, abs: number) {
    const tolerance = abs + 1e-10 * Math.abs(a);
    assert.ok(
      Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tolerance,
      id + ' ' + field + ' expected ' + a + ' got ' + b + ' tolerance ' + tolerance,
    );
  }
  near('cost', expected.cost, actual.cost, 1e-8);
  assert.equal(actual.steps.length, expected.steps.length, id + ' action count');
  for (const [index, a] of expected.steps.entries()) {
    const b: Checkpoint = actual.steps[index],
      field = 'step ' + index + ' ';
    assert.equal(b.contact, a.contact, id + ' ' + field + 'contact');
    assert.deepEqual(b.consumed, a.consumed, id + ' ' + field + 'pickup order');
    near(field + 'elapsed', a.elapsed, b.elapsed, 1e-8);
    near(field + 'remaining', a.remaining, b.remaining, 1e-8);
    for (const [axis, x] of a.position.entries())
      near(field + 'position[' + axis + ']', x, b.position[axis], 1e-6);
    for (const key of ['sprinting', 'hasActivated', 'dashCount'] as const)
      assert.equal(b.state[key], a.state[key], id + ' ' + field + key);
    for (const key of [
      'velocity',
      'energy',
      'minimum',
      'delay',
      'dashCooldown',
      'dashRemaining',
    ] as const) {
      const x = a.state[key],
        y = b.state[key];
      if (x === undefined || y === undefined) assert.equal(y, x, id + ' ' + field + key);
      else near(field + key, x, y, 1e-8);
    }
    const x = a.state.previousDirection,
      y = b.state.previousDirection;
    if (!x || !y) assert.deepEqual(y, x, id + ' ' + field + 'direction');
    else {
      assert.equal(y.length, x.length, id + ' ' + field + 'direction length');
      x.forEach((v, i) => near(field + 'direction[' + i + ']', v, y[i], 1e-9));
    }
  }
}
