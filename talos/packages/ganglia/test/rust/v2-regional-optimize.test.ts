import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Vec3, Wall } from '#@/src/geometry.ts';
import { prepareMotion, type Action, type Plan, type Request } from '#@/src/model/native.ts';
import { encode, nativeLibrary, type Refinement } from '#@/src/native.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

type Budget = { shortcuts?: number; joins?: number; gaits?: number };
const point = (x: number, z = 0): Vec3 => [x, 0.005, z];
const walk = (from: Vec3, to: Vec3, sprint = true): Action => ({
  mode: 'walk',
  from,
  to,
  sprint,
  dash: false,
});

function detour(): Request {
  const [start, a, b, goal] = [point(-4), point(-3, 3), point(3, 3), point(4)];
  return {
    query: { starts: [{ id: 'player', position: start, state: 'available', cost: 2 }], goal },
    plan: { start: 'player', actions: [walk(start, a), walk(a, b), walk(b, goal)] },
  };
}

function withWall(wall: Wall): PhysicalInput {
  return {
    ...physical,
    ground: {
      ...physical.ground,
      options: { ...physical.ground.options, walls: [wall] },
    },
  };
}

function fixture(input: PhysicalInput = physical) {
  const { library } = nativeLibrary();
  const network = new library.NativeNetwork(
    encode({
      locomotion: input.locomotion,
      devices: input.devices?.devices ?? [],
      rules: 'v1-reference',
    }),
  );
  const model = prepareMotion(input);
  async function refine(request: Request, budget: Budget = {}) {
    return JSON.parse(
      await network.refine(model.native, encode({ ...request, ...budget })),
    ) as Refinement;
  }
  function check(request: Request, report: Refinement) {
    assert.equal(report.verification.status, 'verified');
    assert.equal(report.error, undefined);
    const { query, plan } = request;
    const results = model.execute([request, ...report.plans.map((plan) => ({ query, plan }))]);
    let cost = Infinity;
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 'valid');
      if (!index) assert.equal(result.cost, report.verification.initialCost);
      else {
        const candidate = report.plans[index - 1];
        assert.equal(candidate.start, plan.start);
        assert.deepEqual(candidate.placements, plan.placements ?? []);
      }
      assert.ok(result.cost < cost);
      cost = result.cost;
    }
    assert.equal(cost, report.verification.bestCost);
    assert.equal(
      report.plans.length,
      report.shortcuts.accepted + report.joins.accepted + report.gaits.accepted,
    );
  }
  return { network, model, refine, check };
}

test('one shortcut attempt can remove an entire detour and retains the source price', async () => {
  const { refine, check } = fixture();
  const request = detour();
  const result = await refine(request, { shortcuts: 1 });
  check(request, result);
  assert.equal(result.shortcuts.attempts, 1);
  assert.equal(result.shortcuts.limited, false);
  assert.equal(result.plans[0].actions.length, 1);
  assert.equal(result.verification.status, 'verified');
  assert.ok(result.verification.bestCost > 2);
  assert.deepEqual(await refine(request, { shortcuts: 1 }), result);
});

test('a shortcut can hit the interaction before an obstacle on the old goal boundary', async () => {
  const { refine, check } = fixture(
    withWall({ min: [-0.9, -1, 1.5], max: [-0.7, 5, 1.7], state: 'active' }),
  );
  const request = detour();
  const start = point(-4),
    bend = point(0, 4),
    goal = point(0);
  request.query = { ...request.query, goal, interaction: { radius: 2 } };
  request.plan.actions = [walk(start, bend), walk(bend, goal)];
  // The old hit is at (0, 2). Heading there directly reaches (-1.6, 1.2)
  // before the wall, so only the prefix of this chord needs clearance.
  const result = await refine(request, { shortcuts: 1 });
  check(request, result);
  assert.equal(result.shortcuts.accepted, 1);
  assert.equal(result.plans[0].actions[0].mode, 'walk');
});

test('a replacement jump can carry sprint into a span that originally switched to running', async () => {
  const { refine, check } = fixture({
    ...withWall({ min: [-0.1, -1, -1], max: [0.1, 1, 1], state: 'active' }),
    movement: {
      ...physical.movement,
      model: { ...physical.movement.model, maxHorizontalSpeed: 6.5, startHorizontalSpeed: 9 },
    },
  });
  const start = point(-4.8),
    takeoff = point(-4),
    bend = point(0, 4),
    goal = point(4);
  const request: Request = {
    query: { starts: [{ id: 'player', position: start, cost: 0, state: 'available' }], goal },
    plan: {
      start: 'player',
      actions: [walk(start, takeoff), walk(takeoff, bend, false), walk(bend, goal, false)],
    },
  };
  const result = await refine(request, { shortcuts: 2 });
  check(request, result);
  assert.equal(result.shortcuts.accepted, 1);
  const jump = result.plans[0].actions[1];
  assert.ok(jump.mode === 'jump' && jump.takeoff === 'sprint');
});

test('adjusting a jump landing removes the suffix after a newly earlier goal hit', async () => {
  const { refine, check } = fixture();
  const a = point(-4),
    b = point(0, 2),
    goal = point(2);
  const request: Request = {
    query: {
      starts: [{ id: 'player', position: a, cost: 0, state: 'available' }],
      goal,
      interaction: { radius: 0.3 },
    },
    plan: {
      start: 'player',
      actions: [
        { mode: 'jump', from: a, to: b, takeoff: 'run', sprint: false, dash: false },
        walk(b, goal),
      ],
    },
  };
  const result = await refine(request, { shortcuts: 0, joins: 4 });
  check(request, result);
  assert.equal(result.joins.accepted, 1);
  assert.equal(result.plans[0].actions.length, 1);
  assert.equal(result.plans[0].actions[0].mode, 'jump');
});

test('join adjustment can tighten a bend without clipping through a wall', async () => {
  const { refine, check } = fixture(
    withWall({ min: [-0.1, -1, -1], max: [0.1, 5, 1], state: 'active' }),
  );
  const request = detour();
  const a = point(-4),
    b = point(0, 4),
    goal = point(4);
  request.plan.actions = [walk(a, b), walk(b, goal)];
  const capped = await refine(request, { shortcuts: 1, joins: 1 });
  assert.equal(capped.shortcuts.limited, false);
  assert.equal(capped.joins.limited, true);
  const result = await refine(request, { shortcuts: 0, joins: 10 });
  check(request, result);
  assert.ok(result.joins.accepted > 0);
  const [left, right] = result.plans.at(-1)!.actions;
  assert.deepEqual(left.to, right.from);
  assert.ok(left.to[2] < 4 && left.to[2] > 1);
});

const stamina = {
  capacity: 2,
  initial: 2,
  activationCost: 1,
  sprintDrain: 0.5,
  recoveryRate: 0,
  recoveryDelay: 0,
  reserve: 0,
  recoveryDuringSprint: false,
  recoveryDuringNonWalk: false,
};

test('gait refinement can save energy for sustained sprint by disabling an expensive dash', async () => {
  const { refine, check } = fixture({
    ...physical,
    locomotion: {
      ...physical.locomotion,
      stamina,
      dash: { speed: 10, duration: 0.1, cooldown: 1, cost: 2 },
    },
  });
  const request = detour();
  request.plan.actions = [{ ...walk(point(-4), point(4)), dash: true }];
  const disabled = await refine(request, { shortcuts: 0 });
  check(request, disabled);
  assert.deepEqual(disabled.plans, []);
  const result = await refine(request, { shortcuts: 0, gaits: 1 });
  check(request, result);
  assert.equal(result.gaits.accepted, 1);
  assert.equal(result.plans[0].actions[0].dash, false);
  assert.equal(result.plans[0].actions[0].sprint, true);
});

test('a faster prefix cannot spend stamina reserved for the next takeoff', async () => {
  const input: PhysicalInput = {
    ...physical,
    locomotion: { ...physical.locomotion, stamina: { ...stamina, sprintDrain: 2 } },
  };
  const { model, refine, check } = fixture(input);
  const a = point(-4),
    b = point(0),
    c = point(2),
    goal = point(4);
  const request: Request = {
    query: { starts: [{ id: 'player', position: a, cost: 0, state: 'available' }], goal },
    plan: {
      start: 'player',
      actions: [
        walk(a, b, false),
        walk(b, c),
        { mode: 'jump', from: c, to: goal, takeoff: 'sprint', sprint: true, dash: false },
      ],
    },
  };
  const invalid = structuredClone(request);
  invalid.plan.actions[0].sprint = true;
  const [trial] = model.execute([invalid]);
  assert.deepEqual(trial, { status: 'rejected', reason: 'gait', index: 2 });
  const result = await refine(request, { shortcuts: 0, gaits: 8 });
  check(request, result);
  assert.ok(result.gaits.attempts > 0);
  assert.deepEqual(result.plans, []);
});

test('cancelling a refinement does not revive it when the same network starts another query', async () => {
  const { network, refine, check } = fixture();
  const long = detour();
  const points = Array.from({ length: 201 }, (_, i) => point(-4 + i * 0.04, i % 2 ? 1 : 0));
  long.plan.actions = points.slice(1).map((p, i) => walk(points[i], p));
  const pending = refine(long, { shortcuts: 0, joins: 256 });
  network.cancel();
  const next = refine(detour());
  const cancelled = await pending;
  assert.equal(cancelled.cancelled, true);
  const result = await next;
  check(detour(), result);
  assert.equal(result.cancelled, false);
  assert.equal(result.shortcuts.accepted, 1);
});

test('a moved box stays in the way during refinement and its placement survives a legal detour', async () => {
  const { refine, check } = fixture({
    ...physical,
    devices: {
      devices: [],
      ropes: [],
      followingSupports: [
        {
          id: 'crate',
          level: 'local',
          model: 'box',
          geometryKind: 'box',
          initialState: 0,
          spawn: [0, 0, -3],
          maxDistance: 4,
          assumption: 'placement-within-activity-range',
          bodies: [
            Array.from({ length: 8 }, (_, i): Vec3 => [
              i & 1 ? 0.5 : -0.5,
              i & 2 ? 4 : 0,
              -3 + (i & 4 ? 0.5 : -0.5),
            ]),
          ],
        },
      ],
    },
  });
  const request = detour();
  request.plan.placements = [{ device: 'crate', position: [0, 0, 0] }];
  const blocked = await refine(request, { shortcuts: 1 });
  assert.equal(blocked.shortcuts.limited, true);
  const result = await refine(request, { shortcuts: 8, joins: 12 });
  check(request, result);
  assert.ok(result.plans.length > 0);
  assert.ok(result.plans.every((p) => p.actions.length > 1));
});
