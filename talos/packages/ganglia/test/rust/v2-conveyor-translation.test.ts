import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIndex, openIndex, type DistrictSource } from '#@/bench/regions/index.ts';
import type { Surface, Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import { planFromRoute, toRoute } from '#@/src/model/plan.ts';
import { createPhysicalWorld } from '#@/src/model/world.ts';
import { prepareGangliaV2, gangliaV2Defaults } from '#@/src/solver/ganglia-v2-rust.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { prepareRegional } from '#@/src/solver/regions/solver.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const roof = (left: number, right: number, id: string): Surface => ({
  id,
  vertices: [
    [left, 1, -1],
    [left, 1, 1],
    [right, 1, 1],
    [right, 1, -1],
  ],
});
function conveyor(wrongBody = false): PhysicalInput {
  return {
    ...physical,
    ground: { ...physical.ground, surfaces: [] },
    collision: { positions: [], indices: [] },
    movement: { ...physical.movement, model: { ...physical.movement.model, maxJumpHeight: 0 } },
    devices: {
      devices: [],
      ropes: [],
      movingSupports: [
        {
          id: 'conveyor',
          family: 'conveyor',
          level: 'test',
          model: 'conveyor',
          assumption: 'phase-free-swept-support',
          surfaces: [roof(-1, 1, 'from'), roof(5, 7, 'to'), roof(-1, 7, 'sweep')],
          poses: [
            { min: [-1, 0, -1], max: [1, 1, 1] },
            { min: [5, 0, -1], max: [7, 1, 1] },
          ],
          surfacePoses: [
            [{ body: 0, fromPose: 0, toPose: 0 }],
            [{ body: wrongBody ? 1 : 0, fromPose: 1, toPose: 1 }],
            [{ body: 0, fromPose: 0, toPose: 1 }],
          ],
          // A fixed intermediate pose does not invent movement speed or a ride.
          transfers: [
            { from: [0, 1, 0], to: [6, 1, 0], fromPose: 0, toPose: 1, body: 0, speed: null },
          ],
        },
      ],
    },
  };
}

test('a continuous walk cannot change the phase of a conveyor with unknown speed', async (t) => {
  const input = conveyor();
  input.movement = physical.movement;
  const anchors = Array.from({ length: 13 }, (_, i) => ({
    id: String(i),
    position: [i * 0.5, 1, 0] as Vec3,
    state: 'available' as const,
    cost: 0,
  }));
  const targets = anchors.map((a) => ({ goal: a.position, interaction: { radius: 0.1 } }));
  const world: DistrictSource = {
    inputs: { scene: 'conveyor' },
    tiles: [
      { x: 0, z: -1 },
      { x: 0, z: 0 },
    ],
    anchors,
    targets,
    async withWindow(_window, use) {
      return use(input);
    },
  };
  const root = await mkdtemp(join(tmpdir(), 'ganglia-conveyor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'index');
  await buildIndex(folder, world);
  const service = prepareRegional(world, await openIndex(folder, world), input);
  t.after(() => service.close());
  const query = { starts: [anchors[0]], ...targets[10] };
  const result = await service.solve(query);
  assert.ok(result.plan, JSON.stringify(result.diagnostics));
  assert.ok(result.plan.actions.some((a) => a.mode === 'jump'));
  const [proof] = prepareMotion(input).execute([{ query, plan: result.plan }]);
  assert.equal(proof.status, 'valid');
});

test('an unrelated moving support cannot cancel static arrival clearance', () => {
  const position: Vec3 = [-3, -0.0000006, 0];
  const [result] = prepareMotion({ ...physical, devices: conveyor().devices }).execute([
    {
      query: { starts: [{ id: 'p', position, state: 'available', cost: 0 }], goal: [-3, 0.005, 0] },
      plan: { start: 'p', actions: [] },
    },
  ]);
  assert.equal(result.status, 'valid');
  assert.deepEqual(result.arrival.position, [-3, 0.005, 0]);
});

test('replay distinguishes a translated pose from a priced ride on the same source body', () => {
  const request = (from: number, x: number, connection?: string) => {
    const position: Vec3 = [from, 1, 0],
      to: Vec3 = [x, 1, 0];
    const action = connection ? { mode: 'ride' as const, connection } : { mode: 'walk' as const };
    return {
      query: { starts: [{ id: 'p', position, state: 'available' as const, cost: 0 }], goal: to },
      plan: { start: 'p', actions: [{ ...action, to, sprint: false, dash: false }] },
    };
  };
  const id = 'moving-ride/conveyor/0';
  const ride = request(0, 6, id);
  const input = conveyor();
  const overrun = request(0, 6);
  overrun.plan.actions.push(request(6, 5.9).plan.actions[0]);
  const [failure] = prepareMotion(input).execute([overrun]);
  assert.deepEqual(failure, { status: 'rejected', reason: 'contact', index: 0 });
  const [masked] = prepareMotion(input).execute([
    {
      ...overrun,
      plan: {
        start: 'p',
        actions: [overrun.plan.actions[0], { ...overrun.plan.actions[1], from: [2, 1, 0] }],
      },
    },
  ]);
  assert.deepEqual(masked, failure);
  const [stand, cross, missing] = prepareMotion(input).execute([
    request(2.7, 3.3),
    request(0, 6),
    ride,
  ]);
  assert.equal(stand.status, 'valid');
  assert.equal(stand.supportBoxes[0].role, 'use');
  assert.equal(cross.status, 'rejected');
  assert.deepEqual(missing, { status: 'missing', reason: 'ride-speed', index: 0 });
  const transfer = input.devices!.movingSupports![0].transfers[0];
  transfer.speed = 2;
  const [priced, wrongDirection, wrongExit] = prepareMotion(input).execute([
    ride,
    request(6, 0, id),
    request(0, 5.9, id),
  ]);
  assert.equal(priced.status, 'valid');
  assert.equal(priced.cost, 3);
  const route = toRoute(priced);
  route.schedule = [{ segments: route.segments, allowSprint: false, allowDash: false }];
  const selected = planFromRoute(route);
  assert.ok(selected);
  const [replayed] = prepareMotion(input).execute([{ query: ride.query, plan: selected }]);
  assert.equal(replayed.status, 'valid');
  assert.equal(replayed.cost, 3);
  assert.equal(replayed.segments[0].connection, id);
  assert.deepEqual(
    priced.supportBoxes.map((b) => [b.device, b.role]),
    [
      ['conveyor', 'board'],
      ['conveyor', 'leave'],
    ],
  );
  assert.equal(wrongDirection.status, 'rejected');
  assert.equal(wrongExit.status, 'rejected');
  transfer.to = [5.25, 1, 0];
  assert.notEqual(prepareMotion(input).execute([request(0, 5.25, id)])[0].status, 'valid');
  transfer.to = [6, 1, 0];
  const poses = input.devices!.movingSupports![0].poses!;
  const destination = poses[1];
  poses[1] = { min: [99, 99, 99], max: [100, 100, 100] };
  assert.notEqual(prepareMotion(input).execute([ride])[0].status, 'valid');
  poses[1] = destination;
  const disconnected = conveyor(true);
  const mismatched = disconnected.devices!.movingSupports![0].transfers[0];
  mismatched.speed = 2;
  delete mismatched.body;
  assert.notEqual(prepareMotion(disconnected).execute([ride])[0].status, 'valid');
  transfer.body = 1;
  assert.equal(prepareMotion(input).execute([ride])[0].status, 'rejected');
  delete transfer.toPose;
  assert.deepEqual(prepareMotion(input).execute([ride])[0], {
    status: 'missing',
    reason: 'ride-pose',
    index: 0,
  });
});

test('replay cannot spawn on a swept hull with no matching body at that position', () => {
  const position: Vec3 = [3, 1, 0];
  const request = {
    query: {
      starts: [{ id: 'p', position, state: 'available' as const, cost: 0 }],
      goal: position,
    },
    plan: { start: 'p', actions: [] },
  };
  const [stand] = prepareMotion(conveyor()).execute([request]);
  assert.equal(stand.status, 'valid');
  assert.equal(stand.supportBoxes[0].device, 'conveyor');
  const [hull] = prepareMotion(conveyor(true)).execute([request]);
  assert.equal(hull.status, 'rejected');
});

test('replay keeps a translated walking pose until takeoff, then permits landing on a cap', () => {
  const input = conveyor();
  input.movement = physical.movement;
  const goal: Vec3 = [6, 1, 0];
  const [result] = prepareMotion(input).execute([
    {
      query: { starts: [{ id: 'p', position: [2.7, 1, 0], state: 'available', cost: 0 }], goal },
      plan: {
        start: 'p',
        actions: [
          { mode: 'walk', to: [3.3, 1, 0], sprint: false, dash: false },
          { mode: 'jump', to: goal, sprint: false, dash: false },
        ],
      },
    },
  ]);
  assert.equal(result.status, 'valid');
  assert.ok(result.supportBoxes.some((b) => b.min[0] > -1 && b.max[0] < 7));
});

test('run-off replay must reach the lip on one pose before falling to static ground', () => {
  const input = conveyor();
  input.collision = {
    positions: [7.5, 0, -2, 7.5, 0, 2, 10, 0, 2, 10, 0, -2],
    indices: [0, 1, 2, 0, 2, 3],
  };
  const goal: Vec3 = [8.5, 0.005, 0];
  const run = (position: Vec3) => ({
    query: { starts: [{ id: 'p', position, state: 'available' as const, cost: 0 }], goal },
    plan: {
      start: 'p',
      actions: [{ mode: 'run-off' as const, to: goal, sprint: false, dash: false }],
    },
  });
  const [far, near] = prepareMotion(input).execute([run([0, 1, 0]), run([6, 1, 0])]);
  assert.equal(near.status, 'valid');
  assert.equal(far.status, 'rejected');
});

for (const wrongBody of [false, true])
  test(`v2 proves an intermediate conveyor pose from matching body caps (${wrongBody})`, async () => {
    const solver = await prepareGangliaV2(gangliaV2Defaults, conveyor(wrongBody), []);
    try {
      const prepared = solver.preparationStats();
      const result = await solver.solve({
        starts: [{ id: 'player', position: [2.7, 1, 0], state: 'available', cost: 0 }],
        goal: [3.3, 1, 0],
      });
      assert.equal(result.route.status, wrongBody ? 'no-verified-route' : 'complete');
      if (result.route.status === 'complete') {
        assert.ok(result.route.segments.every((s) => s.mode === 'walk'));
        assert.equal(result.supportBoxes?.length, 1);
        const box = result.supportBoxes![0];
        assert.equal(box.role, 'use');
        assert.ok(Math.abs(box.max[0] - box.min[0] - 2) < 1e-8);
        assert.ok(box.min[0] > -1 && box.max[0] < 7);
        assert.deepEqual(box.min.slice(1), [0, -1]);
        assert.deepEqual(box.max.slice(1), [1, 1]);
        const fixed = conveyor();
        fixed.devices!.movingSupports = [
          {
            ...fixed.devices!.movingSupports![0],
            surfaces: [roof(box.min[0], box.max[0], 'selected')],
            poses: [{ min: box.min, max: box.max }],
            surfacePoses: [[{ body: 0, fromPose: 0, toPose: 0 }]],
            transfers: [],
          },
        ];
        const contact = createPhysicalWorld(fixed, 'complete').configured();
        assert.ok(
          result.route.segments.every((segment) =>
            segment.points
              .slice(1)
              .every((point, i) => contact.supportedSpan(segment.points[i], point, 0.025)),
          ),
        );
      }
      assert.deepEqual(solver.preparationStats(), prepared);
    } finally {
      await solver.close();
    }
  });

test('v2 cannot change the interpolated pose while walking across a swept hull', async () => {
  const solver = await prepareGangliaV2(gangliaV2Defaults, conveyor(), []);
  try {
    const result = await solver.solve({
      starts: [{ id: 'player', position: [1.4, 1, 0], state: 'available', cost: 0 }],
      goal: [4.6, 1, 0],
    });
    assert.equal(result.route.status, 'no-verified-route');
  } finally {
    await solver.close();
  }
});

test('v2 preserves source-world conveyor contacts when a horizontal normal rounds below one', async () => {
  // Source conveyor 2800000050/76574/0, pose caps 12 and 13. Their normalized
  // horizontal normal has y=0.9999999999999999; exact feet must remain usable.
  const y = 177.79699730873108;
  const cap = (left: number, right: number, id: string): Surface => ({
    id,
    vertices: [
      [left, y, 726.4849143028259],
      [right, y, 726.4849143028259],
      [right, y, 725.5792946815491],
      [left, y, 725.5792946815491],
    ],
  });
  const input = conveyor();
  input.ground.options.profile = { radius: 0.3499999940395355, height: 1.659999966621399 };
  input.devices!.movingSupports = [
    {
      ...input.devices!.movingSupports![0],
      surfaces: [
        cap(-62.92643737792969, -60.99926829338074, 'from'),
        cap(-69.68844604492188, -67.76127696037292, 'to'),
        cap(-69.68844604492188, -60.99926829338074, 'sweep'),
      ],
      poses: [
        {
          min: [-62.92643737792969, 175.29699683189392, 725.5792946815491],
          max: [-60.99926829338074, y, 726.4849143028259],
        },
        {
          min: [-69.68844604492188, 175.29699683189392, 725.5792946815491],
          max: [-67.76127696037292, y, 726.4849143028259],
        },
      ],
      transfers: [
        {
          from: [-61.96285283565521, y, 726.0321044921875],
          to: [-68.7248615026474, y, 726.0321044921875],
          fromPose: 0,
          toPose: 1,
          body: 0,
          speed: null,
        },
      ],
    },
  ];
  const solver = await prepareGangliaV2(gangliaV2Defaults, input, []);
  try {
    const result = await solver.solve({
      starts: [
        {
          id: 'player',
          position: [-65.7292909860611, y, 726.0321044921875],
          state: 'available',
          cost: 0,
        },
      ],
      goal: [-64.95842335224151, y, 726.0321044921875],
    });
    assert.equal(result.route.status, 'complete');
    assert.equal(result.supportBoxes?.length, 1);
    assert.equal(result.supportBoxes![0].role, 'use');
  } finally {
    await solver.close();
  }
});
