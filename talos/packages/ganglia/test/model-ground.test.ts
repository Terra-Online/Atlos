import assert from 'node:assert/strict';
import { test } from 'node:test';

import { routeQuerySchema } from '#@/bench/query-schema.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import type { Request } from '#@/src/model/plan.ts';
import { planFromRoute, toRoute } from '#@/src/model/plan.ts';
import { createPhysicalWorld } from '#@/src/model/world.ts';
import { prepareGangliaV2, gangliaV2Defaults } from '#@/src/solver/ganglia-v2-rust.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { reference } from '#@/test/conformance/reference.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

function arrival(y: number, groundRange?: [number, number]): Request {
  return {
    query: {
      starts: [{ id: 'player', state: 'available', cost: 0, position: [-1, y, 0], groundRange }],
      goal: [1, 0.005, 0],
    },
    plan: {
      start: 'player',
      actions: [{ mode: 'walk', to: [1, 0.005, 0], sprint: false, dash: false }],
    },
  };
}

test('arrival settling uses the step-down allowance plus one voxel in replay and v2', async () => {
  const input = {
    ...physical,
    ground: { ...physical.ground, build: { cellHeight: 0.05 } },
    movement: { ...physical.movement, stepDown: 0.7 },
  };
  const requests = [arrival(0.74), arrival(0.76)];
  const [accepted, rejected] = prepareMotion(input).execute(requests);
  assert.equal(prepareMotion(physical).execute([arrival(0.504)])[0].status, 'rejected');
  assert.equal(accepted.status, 'valid');
  assert.deepEqual(accepted.segments[0].points[0], [-1, 0.005, 0]);
  assert.equal(rejected.status, 'rejected');
  const solver = await prepareGangliaV2(gangliaV2Defaults, input, []);
  try {
    const first = await solver.solve(requests[0].query);
    assert.equal(first.route.status, 'complete');
    assert.deepEqual(
      first.diagnostics.v2.initialization.starts[0].projected,
      accepted.segments[0].points[0],
    );
    const second = await solver.solve(requests[1].query);
    assert.equal(second.diagnostics.v2.initialization.starts[0].projected, null);
  } finally {
    await solver.close();
  }
});

function floors(rectangles: [number, number, number][]): PhysicalInput {
  const surfaces = rectangles.map(([left, right, y], i) => ({
    id: String(i),
    vertices: [
      [left, y, -2],
      [left, y, 2],
      [right, y, 2],
      [right, y, -2],
    ] as Vec3[],
  }));
  const vertices = surfaces.flatMap((s) => s.vertices);
  const indices = rectangles.flatMap((_, i) => [0, 1, 2, 0, 2, 3].map((x) => 4 * i + x));
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: { positions: vertices.flat(), indices },
  };
}

test('an absolute source range selects the specified floor before clearance is added', async () => {
  const input = floors([
    [-2, 2, 0],
    [-2, 2, 3],
  ]);
  const lower = arrival(3.2, [0, 0]);
  const noFloor = arrival(3.2, [1, 2]);
  const [accepted, missed] = prepareMotion(input).execute([lower, noFloor]);
  assert.equal(accepted.status, 'valid');
  assert.equal(accepted.segments[0].points[0][1], 0.005);
  const compared = reference({
    id: 'base',
    query: lower.query,
    physical: input,
    actions: [{ ...lower.plan.actions[0], mode: 'walk' }],
  });
  assert.equal(compared.status, 'valid');
  assert.deepEqual(compared.steps[0].position, accepted.steps[0].position);
  assert.equal(missed.status, 'rejected');
  // A navigation polygon at the lower bound cannot raise an out-of-band
  // collision face into the range by adding clearance.
  const below = floors([[-2, 2, -0.004]]);
  below.ground.surfaces = input.ground.surfaces;
  assert.deepEqual(prepareMotion(below).execute([lower])[0], {
    status: 'rejected',
    reason: 'support',
    index: 0,
  });
  assert.deepEqual(routeQuerySchema.parse(lower.query), lower.query);
  assert.throws(() => routeQuerySchema.parse(arrival(3, [2, 1]).query));
  const solver = await prepareGangliaV2(gangliaV2Defaults, input, []);
  try {
    const [first, second] = await Promise.all([
      solver.solve(lower.query),
      solver.solve(noFloor.query),
    ]);
    assert.equal(first.diagnostics.v2.initialization.starts[0].projected?.[1], 0.005);
    assert.equal(second.diagnostics.v2.initialization.starts[0].projected, null);
  } finally {
    await solver.close();
  }
});

test('a body crossing a tile seam distinguishes unloaded, absent, empty, blocked and clear', () => {
  const query = arrival(0.005);
  query.query.starts[0].position = [1, 0.005, 1];
  query.query.goal = query.plan.actions[0].to = [5, 0.005, 1];
  const tiles = [0, 1, 2].map((x) => ({ x, z: 0 }));
  function run(state: 'unloaded' | 'source-missing' | 'empty' | 'blocked' | 'clear') {
    const input = floors(
      state === 'empty'
        ? [
            [0, 2, 0],
            [4, 6, 0],
          ]
        : [[0, 6, 0]],
    );
    input.ground.build = { cellSize: 1, tileCells: 2, bounds: { min: [0, 0], max: [6, 2] } };
    input.ground.tiles =
      state === 'unloaded' || state === 'source-missing' ? [tiles[0], tiles[2]] : tiles;
    if (state === 'source-missing') input.ground.missingTiles = [tiles[1]];
    if (state === 'blocked')
      input.ground.options = {
        ...input.ground.options,
        walls: [
          {
            min: [2, 0, 0],
            max: [4, 2, 2],
            state: 'active',
            polygon: [
              [2, 1],
              [3, 0],
              [4, 1],
              [3, 2],
            ],
          },
        ],
      };
    return prepareMotion(input).execute([query])[0];
  }
  assert.deepEqual(run('unloaded'), { status: 'missing', reason: 'unloaded', index: 0 });
  assert.deepEqual(run('source-missing'), {
    status: 'missing',
    reason: 'source-missing',
    index: 0,
  });
  assert.deepEqual(run('empty'), { status: 'rejected', reason: 'support', index: 0 });
  assert.deepEqual(run('blocked'), { status: 'rejected', reason: 'collision', index: 0 });
  assert.equal(run('clear').status, 'valid');
});

test('a diagonal walk needs coverage along each sweep, including the capsule radius', async () => {
  const input = structuredClone(physical);
  input.ground.surfaces = [];
  input.ground.build = { cellSize: 1, tileCells: 2, bounds: { min: [-4, -4], max: [4, 4] } };
  const axis = [-2, -1, 0, 1];
  input.ground.tiles = axis
    .flatMap((x) => axis.map((z) => ({ x, z })))
    .filter(({ x, z }) => x !== -2 || z !== 1);
  const request = arrival(0.005);
  request.query.starts[0].position = [-3, 0.005, -3];
  request.query.goal = request.plan.actions[0].to = [3, 0.005, 3];
  const solver = await prepareGangliaV2(gangliaV2Defaults, input, []);
  try {
    const { route } = await solver.solve(request.query);
    assert.equal(route.status, 'complete');
    assert.equal(prepareMotion(input).execute([request])[0].status, 'valid');
  } finally {
    await solver.close();
  }
  // The centre line does not enter this neighbouring tile, but the body does.
  input.ground.tiles = input.ground.tiles.filter(({ x, z }) => x !== -1 || z !== 0);
  assert.deepEqual(prepareMotion(input).execute([request])[0], {
    status: 'missing',
    reason: 'unloaded',
    index: 0,
  });
});

test('a single ledge checks ascent and descent at separate limits, including corner clearance', () => {
  const input = floors([
    [-2, 0, 0],
    [0, 2, 0.4],
  ]);
  const low: Vec3 = [-0.31, 0.005, 0],
    high: Vec3 = [0.01, 0.405, 0];
  const step = (from: Vec3, to: Vec3): Request => ({
    query: { starts: [{ id: 'player', position: from, state: 'available', cost: 0 }], goal: to },
    plan: { start: 'player', actions: [{ mode: 'walk', to, sprint: false, dash: false }] },
  });
  // The wider span samples a sphere contact at the upper rim before reaching
  // the top face. Both approaches climb the same physical ledge.
  const outerLow: Vec3 = [-0.5, 0.005, 0],
    outerHigh: Vec3 = [0.14, 0.405, 0];
  const requests = [
    step(low, high),
    step(high, low),
    step(outerLow, outerHigh),
    step(outerHigh, outerLow),
  ];
  function check(up: boolean, down: boolean) {
    const ref = createPhysicalWorld(input, 'complete').configured();
    const results = prepareMotion(input).execute(requests);
    for (const [i, allowed] of [up, down, up, down].entries()) {
      const { query } = requests[i];
      assert.equal(!!ref.stepTrace(query.starts[0].position, query.goal), allowed);
      assert.equal(results[i].status, allowed ? 'valid' : 'rejected');
    }
  }
  input.movement = { ...physical.movement, stepUp: 0.4, stepDown: 0.39999 };
  check(true, false);
  const model = prepareMotion(input);
  const [climb] = model.execute([requests[0]]);
  assert.equal(climb.status, 'valid');
  const route = toRoute(climb);
  const corner: Vec3 = [low[0], high[1], low[2]];
  route.schedule = [
    {
      allowDash: false,
      allowSprint: false,
      segments: [
        [low, corner],
        [corner, high],
      ].map((points) => ({ points, times: [0, 1], mode: 'walk' })),
    },
  ];
  const split = planFromRoute(route);
  assert.ok(split);
  const [again] = model.execute([{ plan: split, query: requests[0].query }]);
  assert.equal(again.status, 'valid');
  assert.equal(again.cost, climb.cost);
  input.movement = { ...physical.movement, stepUp: 0.39999, stepDown: 0.4 };
  check(false, true);
  // A longer approach can touch the rounded rim before the body needs a
  // vertical correction. That correction alone understates the step.
  const runUp: Vec3 = [-1, 0.005, 0],
    landing: Vec3 = [1, 0.405, 0];
  const [ascending, descending] = prepareMotion(input).execute([
    step(runUp, landing),
    step(landing, runUp),
  ]);
  assert.deepEqual(ascending, { status: 'rejected', reason: 'step', index: 0 });
  assert.equal(descending.status, 'valid');
  input.ground.options = {
    ...physical.ground.options,
    walls: [
      {
        min: [-0.4, 1.8, -1],
        max: [-0.3, 2.5, 1],
        state: 'active',
      },
    ],
  };
  check(false, false);
});

test('a prepared one-way step survives either anchor order without inventing the reverse walk', async () => {
  const input = floors([
    [-13, 0, 0],
    [0, 13, 0.4],
  ]);
  // The wall blocks the direct walk. Only the pair of hand-placed contacts
  // reaches around it, one on each side of the step.
  input.ground.surfaces = [];
  input.ground.options = {
    ...physical.ground.options,
    walls: [{ min: [-0.1, 0, -1.2], max: [0.1, 2, -0.8], state: 'active' }],
  };
  input.movement = {
    ...input.movement,
    stepUp: 0.3,
    stepDown: 0.4,
    model: {
      ...input.movement.model,
      maxJumpHeight: 0,
      maxHorizontalSpeed: 0,
      startHorizontalSpeed: 0,
    },
  };
  const anchors: Vec3[] = [
    [-0.31, 0.005, 0],
    [0.01, 0.405, 0],
  ];
  const low: Vec3 = [-12.1, 0.005, -1],
    high: Vec3 = [11.8, 0.405, -1];
  const query = (position: Vec3, goal: Vec3) => ({
    starts: [{ id: 'player', state: 'available' as const, position, cost: 0 }],
    goal,
  });
  for (const order of [anchors, anchors.toReversed()]) {
    const solver = await prepareGangliaV2(gangliaV2Defaults, input, [], order);
    try {
      const down = await solver.solve(query(high, low));
      assert.equal(down.route.status, 'complete');
      assert.ok(down.route.segments.every((s) => s.mode === 'walk'));
      assert.equal((await solver.solve(query(low, high))).route.status, 'no-verified-route');
    } finally {
      await solver.close();
    }
  }
});

test('a jump may cross a loaded empty tile, but a missing swept tile is inconclusive', () => {
  const input = floors([
    [0, 2, 0],
    [4, 6, 0],
  ]);
  input.ground.build = { cellSize: 1, tileCells: 2, bounds: { min: [0, 0], max: [6, 2] } };
  input.ground.tiles = [
    { x: 0, z: 0 },
    { x: 2, z: 0 },
  ];
  const request = arrival(0.005);
  request.query.starts[0].position = [1, 0.005, 1];
  request.query.goal = request.plan.actions[0].to = [5, 0.005, 1];
  request.plan.actions[0].mode = 'jump';
  assert.deepEqual(prepareMotion(input).execute([request])[0], {
    status: 'missing',
    reason: 'unloaded',
    index: 0,
  });
  input.ground.tiles.push({ x: 1, z: 0 });
  assert.equal(prepareMotion(input).execute([request])[0].status, 'valid');
});

test('a grounded aim resolves to the same clear feet for a walk and a landing', () => {
  const walk = arrival(0.005);
  walk.query.goal = walk.plan.actions[0].to = [1, 0, 0];
  const jump = structuredClone(walk);
  jump.plan.actions[0].mode = 'jump';
  const high = structuredClone(jump);
  high.plan.actions[0].to = [1, 0.1, 0];
  const [walked, landed, unsupported] = prepareMotion(physical).execute([walk, jump, high]);
  assert.equal(walked.status, 'valid');
  assert.equal(landed.status, 'valid');
  assert.deepEqual(walked.steps[0].position, [1, 0.005, 0]);
  assert.deepEqual(landed.steps[0].position, [1, 0.005, 0]);
  assert.deepEqual(unsupported, { status: 'rejected', reason: 'support', index: 0 });
  const sequence = structuredClone(jump);
  sequence.query.interaction = { airborne: true, radius: 0.1 };
  sequence.query.goal = [2.5, 2.005, 0];
  sequence.plan.actions.push({ ...jump.plan.actions[0], to: [4, 0.005, 0] });
  const [collected] = prepareMotion(physical).execute([sequence]);
  assert.equal(collected.status, 'valid');
  assert.deepEqual(collected.segments[1].points[0], [1, 0.005, 0]);
  assert.equal(collected.steps[1].contact, 'air');
});

test('stationary capsule clearance preserves a supported foot and rejects a tangent ceiling', () => {
  const request = arrival(0.008);
  const [clear] = prepareMotion(physical).execute([request]);
  assert.equal(clear.status, 'valid');
  assert.deepEqual(clear.segments[0].points[0], [-1, 0.008, 0]);
  // Binary-exact height, feet and radius put the top of the body on the plane.
  const input = floors([
    [-2, 2, 0],
    [-2, 2, 1.5078125],
  ]);
  input.ground.options = { ...physical.ground.options, profile: { height: 1.5, radius: 0.25 } };
  assert.equal(
    createPhysicalWorld(input, 'complete').configured().standing([-1, 0.0078125, 0]),
    null,
  );
  const [blocked] = prepareMotion(input).execute([arrival(0.0078125)]);
  assert.deepEqual(blocked, { status: 'rejected', reason: 'collision', index: 0 });
});

test('a loaded physical tile with no collision cannot borrow a navigation polygon for support', () => {
  const input = floors([[-2, 2, 0]]);
  input.ground.tiles = [
    { x: -1, z: -1 },
    { x: -1, z: 0 },
    { x: 0, z: -1 },
    { x: 0, z: 0 },
  ];
  input.ground.build = { cellSize: 1, tileCells: 2, bounds: { min: [-2, -2], max: [2, 2] } };
  input.collision = { positions: [], indices: [] };
  const [result] = prepareMotion(input).execute([arrival(0.005)]);
  assert.deepEqual(result, { status: 'rejected', reason: 'support', index: 0 });
});
