import assert from 'node:assert/strict';
import test from 'node:test';

import { corners } from '@opendfieldmap/ganglia-data/model/placement';

import { prepareTypeScript, type PhysicalInput, type Vec3 } from '#@/src/kernel/index.ts';
import { prepareMotion, prepareWindows } from '#@/src/kernel/native.ts';
import { compare } from '#@/test/conformance.ts';
import { scenarios } from '#@/test/controls.ts';
import { lift, wheel, point, trip, device, liftRide, walk } from '#@/test/devices.ts';
import { physical } from '#@/test/scene.ts';

test('a valid prefix cannot score a goal that has not been reached', () => {
  const request = trip(point(0), [walk(2)]);
  request.query.goal = point(4);
  for (const model of [prepareMotion(physical), prepareTypeScript(physical)]) {
    const [prefix] = model.advance([request]);
    assert(prefix.status === 'valid' && prefix.cost === 0.4);
    assert.deepEqual(model.execute([request]), [{ status: 'rejected', reason: 'goal', index: 0 }]);
  }
});
test('a rider must leave on the selected pose with an authored speed', () => {
  const world = lift();
  const [ok, wrong] = compare(
    world,
    [liftRide, trip(point(0, 1), [{ ...liftRide.plan.actions[0], to: point(0, 7) }])],
    'lift',
  );
  assert(ok.status === 'valid' && ok.cost === 4);
  assert.deepEqual(
    ok.supportBoxes.map((b) => b.role),
    ['board', 'leave'],
  );
  assert(wrong.status === 'rejected' && wrong.reason === 'ride-endpoint');
  world.devices!.movingSupports![0].transfers[0].speed = null;
  assert.deepEqual(compare(world, [liftRide], 'unknown speed')[0], {
    status: 'missing',
    reason: 'ride-speed',
    index: 0,
  });
});
test('a circular transfer pays arc length and stays in its lane', () => {
  const world = wheel();
  const t = world.devices!.movingSupports![0].transfers[0];
  const feet = ([x, y, z]: Vec3): Vec3 => [x, y + 0.01, z];
  const request = (lane: number) =>
    trip(feet(t.from), [
      {
        mode: 'ride',
        to: feet(t.to),
        connection: 'moving-ride/wheel/0/lane' + lane,
        sprint: false,
        dash: false,
      },
    ]);
  const [ok, wrong] = compare(world, [request(2), request(1)], 'wheel');
  assert(ok.status === 'valid' && ok.cost > 0);
  assert(wrong.status === 'rejected');
});
test('a rope pays entry overhead, ascent and landing clearance', () => {
  const world = lift();
  const facts = world.devices!;
  facts.devices = [device('bottom', 'rope', point(0, 1)), device('top', 'rope', point(0, 9))];
  facts.ropes = [{ bottom: 'bottom', top: 'top' }];
  const [result] = compare(
    world,
    [
      trip(point(0, 1), [
        {
          mode: 'rope',
          to: point(0, 9),
          connection: 'rope/bottom/top',
          sprint: false,
          dash: false,
        },
      ]),
    ],
    'rope',
  );
  assert(result.status === 'valid' && Math.abs(result.cost - (0.2 + 8.2 / 3)) < 1e-8);
});
test('a fixed pad controls the launch ray', () => {
  const d = { ...device('pad', 'launch', point(-2)), fixedLaunch: true, aim: point(2) };
  const scene = { ...physical, devices: { devices: [d], ropes: [] } };
  const launch = (x: number) =>
    trip(point(-2), [
      { mode: 'launch', to: point(x), connection: 'launch/pad', sprint: false, dash: false },
    ]);
  const [a, b] = compare(scene, [launch(2), launch(1)], 'fixed pad');
  assert.equal(a.status, 'valid');
  assert(b.status === 'rejected' && b.reason === 'launch-aim');
  const [free] = compare(
    { ...scene, devices: { devices: [{ ...d, fixedLaunch: false, freeLaunch: true }], ropes: [] } },
    [launch(1)],
    'free pad',
  );
  assert.equal(free.status, 'valid');
});
test('joint placement checks all bodies, including a box at spawn', () => {
  const box = (id: string, x: number) => ({
    id,
    level: 'g',
    model: 'box',
    spawn: point(x, 0),
    bodies: [corners({ min: [x - 0.5, 0, -0.5], max: [x + 0.5, 1, 0.5] })],
    geometryKind: 'box' as const,
    assumption: 'placement-within-activity-range' as const,
    initialState: 0,
    maxDistance: 6,
  });
  const scene: PhysicalInput = {
    ...physical,
    devices: { devices: [], ropes: [], followingSupports: [box('a', -3), box('b', 3)] },
  };
  const alone = trip(point(0, 1.005), []);
  alone.plan.placements = [{ device: 'a', position: point(0, 0) }];
  const both = structuredClone(alone);
  both.plan.placements!.push({ device: 'b', position: point(0.2, 0) });
  const [one, two] = compare(scene, [alone, both], 'placement');
  assert(one.status === 'valid' && one.supportBoxes[0].device === 'a');
  assert(two.status === 'rejected' && two.reason === 'placement');
});
test('the hit on the supported approach precedes the fall', () => {
  const { physical, query, actions } = scenarios.find((s) => s.id === 'ledge-hit')!;
  const [result] = compare(
    physical,
    [
      {
        query: { ...query, goal: point(3.85, 5.005), interaction: { radius: 0.1 } },
        plan: { start: 'player', actions },
      },
    ],
    'before-drop',
  );
  assert(result.status === 'valid' && result.steps[0].contact === 'ground');
  assert(Math.abs(result.steps[0].position[0] - 3.75) < 1e-6);
});
test('online initial resources and a pickup expiring mid-walk change the cost', () => {
  const scene = {
    ...physical,
    devices: { devices: [device('pad', 'accelerate', point(1.1))], ropes: [] },
  };
  const q = trip(point(0), [walk(4)]);
  const initial = structuredClone(q);
  initial.query.initial = { boost: { id: 'pad', remaining: 0.05 } };
  const [a, b] = compare(scene, [q, initial], 'mid-walk');
  assert(a.status === 'valid' && Math.abs(a.cost - 0.7) < 1e-8);
  assert(b.status === 'valid' && Math.abs(b.cost - 0.75) < 1e-8);
});

test('an overhead swept face does not move the boarding or disembarkation pose', () => {
  const world = lift(),
    d = world.devices!.movingSupports![0];
  d.surfaces.push({
    ...d.surfaces[0],
    id: 'higher',
    vertices: d.surfaces[0].vertices.map(([x, , z]) => [x, 1.1, z]),
  });
  d.surfacePoses!.push([{ body: 0, fromPose: 0, toPose: 1 }]);
  const [verdict] = compare(world, [liftRide], 'stacked boarding');
  assert.equal(verdict.status, 'valid');
});

test('a conveyor walk must fit one pose between the two sampled ends', () => {
  const world = lift(),
    d = world.devices!.movingSupports![0];
  d.family = 'conveyor';
  d.surfaces = [
    [-4, -2],
    [2, 4],
    [-4, 4],
  ].map(([x, b], i) => ({
    id: String(i),
    vertices: [
      [x, 1, -1],
      [x, 1, 1],
      [b, 1, 1],
      [b, 1, -1],
    ],
  }));
  d.surfacePoses = [
    [{ body: 0, fromPose: 0, toPose: 0 }],
    [{ body: 0, fromPose: 1, toPose: 1 }],
    [{ body: 0, fromPose: 0, toPose: 1 }],
  ];
  d.poses = [
    { min: [-4, 0.8, -1], max: [-2, 1, 1] },
    { min: [2, 0.8, -1], max: [4, 1, 1] },
  ];
  d.transfers = [{ from: [-3, 1, 0], to: [3, 1, 0], body: 0, fromPose: 0, toPose: 1, speed: null }];
  const [one, two] = compare(
    world,
    [trip(point(-0.6, 1), [walk(0.6, 1)]), trip(point(-1.6, 1), [walk(0, 1), walk(1.6, 1)])],
    'translation',
  );
  assert(one.status === 'valid' && one.supportBoxes.length === 1);
  assert(two.status === 'rejected' && two.reason === 'contact');
});

test('motion windows honor a replacement device catalog at identical coordinates', () => {
  const world = lift();
  const other = structuredClone(world);
  other.devices!.movingSupports![0].transfers[0].speed = null;
  const open = prepareWindows(world.devices, 'standard');
  const first = open(world).motion;
  assert.deepEqual(open(other).motion.execute([liftRide]), [
    { status: 'missing', reason: 'ride-speed', index: 0 },
  ]);
  const [ride] = first.execute([liftRide]);
  assert(ride.status === 'valid' && ride.cost === 4);
});
