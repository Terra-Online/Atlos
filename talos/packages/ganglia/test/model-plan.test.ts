import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareMotion, type Action, type Request } from '#@/src/model/native.ts';
import { planFromRoute, toRoute } from '#@/src/model/plan.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import { scenarios } from '#@/test/conformance/cases.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const feet = (x: number): [number, number, number] => [x, 0.005, 0];
const walk = (x: number): Action => ({ mode: 'walk', to: feet(x), sprint: false, dash: false });
const goal: RouteQuery = {
  starts: [{ id: 'source', state: 'available', position: feet(-4), cost: 1.75 }],
  goal: feet(0),
  interaction: { radius: 1 },
};
function request(actions: Action[], query = goal): Request {
  return { query, plan: { start: 'source', actions } };
}

test('a ground interaction stops the walk at the first supported hit and charges arrival once', () => {
  const [hit, extra, already, late] = prepareMotion(physical).execute([
    request([walk(-2), walk(3)]),
    request([walk(0), walk(-2)]),
    request([], { ...goal, goal: feet(-4) }),
    request([walk(1)], { ...goal, goal: feet(-4) }),
  ]);
  assert.equal(hit.status, 'valid');
  assert.ok(Math.abs(hit.cost - (1.75 + 3 / 5)) < 1e-7);
  const route = toRoute(hit);
  assert.ok(Math.abs(route.goalHit!.position[0] + 1) < 1e-6);
  assert.equal(route.cost, hit.cost);
  assert.deepEqual(extra, { status: 'rejected', reason: 'after-goal', index: 0 });
  assert.equal(already.status, 'valid');
  assert.equal(already.cost, 1.75);
  assert.deepEqual(toRoute(already).points, [feet(-4)]);
  assert.deepEqual(late, { status: 'rejected', reason: 'after-goal', index: 0 });
});

test('a declared takeoff and its scheduling choice are independent, with no teleport at the seam', () => {
  const jump: Action = {
    mode: 'jump',
    from: feet(-4),
    to: feet(0),
    dash: false,
    sprint: true,
    takeoff: 'run',
  };
  const [run, fast, warp, locked] = prepareMotion(physical).execute([
    request([jump]),
    request([{ ...jump, takeoff: 'sprint' }]),
    request([walk(-2), { ...jump, from: feet(-1) }]),
    request([jump], { ...goal, starts: [{ ...goal.starts[0], state: 'locked' }] }),
  ]);
  assert.equal(run.status, 'valid');
  assert.ok(Math.abs(run.cost - (1.75 + 2 * Math.sqrt(0.4) + 0.2)) < 1e-9);
  assert.deepEqual(fast, { status: 'rejected', reason: 'gait', index: 0 });
  assert.deepEqual(warp, { status: 'rejected', reason: 'seam', index: 1 });
  assert.deepEqual(locked, { status: 'rejected', reason: 'start', index: 0 });
});

test('ground interaction requires contact inside the cone and height band', () => {
  const cone: RouteQuery = {
    ...goal,
    interaction: { radius: 1, facing: [1, 0, 0], halfAngle: 60, maxVertical: 0.25 },
  };
  const [side, beyond, invalid] = prepareMotion(physical).execute([
    request([walk(3)], cone),
    request([walk(3)], { ...cone, goal: [0, 0.26, 0] }),
    request([walk(3)], { ...cone, interaction: { ...cone.interaction!, halfAngle: 0 } }),
  ]);
  assert.equal(side.status, 'valid');
  assert.ok(Math.abs(side.cost - (1.75 + 4 / 5)) < 1e-7);
  assert.deepEqual(beyond, { status: 'rejected', reason: 'goal', index: 0 });
  assert.deepEqual(invalid, { status: 'rejected', reason: 'interaction', index: 0 });
});

test('scheduled controls recover a clipped flight without trusting sample clocks or a reported model', () => {
  const query: RouteQuery = {
    ...goal,
    goal: [0, 2.005, 0],
    interaction: { radius: 0.25, airborne: true },
  };
  const motion = prepareMotion(physical);
  const [original] = motion.execute([
    request([walk(-2), { mode: 'jump', to: feet(2), sprint: false, dash: false }], query),
  ]);
  assert.equal(original.status, 'valid');
  const route = toRoute(original);
  assert.equal(planFromRoute(route), undefined);
  route.cost = 0;
  const scheduled = structuredClone(route.segments);
  route.schedule = [{ segments: scheduled, allowDash: false, allowSprint: false }];
  const arc = scheduled.at(-1)!;
  arc.times.fill(0);
  arc.flight!.model.gravity = 100000;
  const plan = planFromRoute(route);
  assert.ok(plan);
  const [replayed] = motion.execute([{ plan, query }]);
  assert.equal(replayed.status, 'valid');
  assert.ok(Math.abs(replayed.cost - original.cost) < 1e-8);
  assert.ok(Math.abs(replayed.steps.at(-1)!.position[0] + 0.25) < 1e-6);
  arc.points[0] = feet(-1);
  assert.equal(planFromRoute(route), undefined);
});

test('airborne collection also admits a supported start and a ground approach before a gap', () => {
  const interaction = { radius: 1, airborne: true };
  const [start, approach, extra] = prepareMotion(physical).execute([
    request([], { ...goal, interaction, goal: feet(-4) }),
    request([walk(8)], { ...goal, interaction }),
    request([walk(0), { mode: 'jump', to: feet(1), sprint: false, dash: false }], {
      ...goal,
      interaction,
    }),
  ]);
  assert.equal(start.status, 'valid');
  assert.equal(start.cost, 1.75);
  assert.equal(approach.status, 'valid');
  assert.ok(Math.abs(approach.cost - (1.75 + 3 / 5)) < 1e-7);
  assert.equal(approach.steps.at(-1)!.contact, 'ground');
  assert.deepEqual(extra, { status: 'rejected', reason: 'after-goal', index: 0 });
});

test('run-off can collect on the supported approach before leaving the ledge', () => {
  const { physical, query, actions } = scenarios.find((c) => c.id === 'ledge-hit')!;
  const [hit] = prepareMotion(physical).execute([
    {
      query: { ...query, goal: [3.85, 5.005, 0], interaction: { radius: 0.1 } },
      plan: { start: 'player', actions },
    },
  ]);
  assert.equal(hit.status, 'valid');
  assert.equal(hit.steps[0].contact, 'ground');
  assert.ok(Math.abs(hit.steps[0].position[0] - 3.75) < 1e-6);
  assert.ok(hit.cost > query.starts[0].cost && hit.cost < query.starts[0].cost + 0.3);
});
