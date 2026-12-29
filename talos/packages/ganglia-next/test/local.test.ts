import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareMotion } from '#@/src/kernel/native.ts';
import type { PhysicalInput, Plan, RouteQuery, Vec3 } from '#@/src/kernel/types.ts';
import { localSolver } from '#@/src/local/index.ts';
import { scenarios } from '#@/test/controls.ts';
import { device, lift, liftRide, point, trip, walk } from '#@/test/devices.ts';
import { physical, step } from '#@/test/scene.ts';

function fixture(input: PhysicalInput, backend: 'ts' | 'rust-single' | 'rust') {
  const solver = localSolver(
    {
      span: 2,
      async withWindow(_w, use) {
        return use(input);
      },
      async close() {},
      stats: () => ({ readBytes: 0, peakReservedBytes: 0, residentBytes: 0 }),
    },
    'standard',
    { backend, expansions: 10 },
  );
  const judge = prepareMotion(input);
  return async (query: RouteQuery, controller = new AbortController(), cancel = false) => {
    const plans: Plan[] = [];
    const result = await solver.solve({
      query,
      conditions: {},
      deadline: performance.now() + 5000,
      budgetMs: 5000,
      signal: controller.signal,
      partial() {},
      publish(p) {
        plans.push(p);
        if (cancel) controller.abort();
      },
    });
    let best = Infinity;
    for (const plan of plans) {
      const [proof] = judge.execute([{ query, plan }]);
      assert(proof.status === 'valid', JSON.stringify(proof));
      assert(proof.cost < best);
      best = proof.cost;
    }
    return { best: plans.at(-1), cost: best, plans, result };
  };
}
for (const backend of ['ts', 'rust-single', 'rust'] as const) {
  test(
    backend + ' handles changed live starts and a cancelled search on the same scene',
    async () => {
      const solve = fixture(physical, backend);
      const query = trip(point(-2), [walk(2)]).query;
      query.starts.unshift({ id: 'near', state: 'available', position: point(1), cost: 8 });
      query.interaction = { radius: 0.25 };
      const first = await solve(query, new AbortController(), true);
      assert.equal(first.best?.start, 'p');
      const switched = structuredClone(query);
      switched.starts[1].state = 'locked';
      assert.equal((await solve(switched)).best?.start, 'near');
      switched.starts[0].state = 'unknown';
      const locked = await solve(switched);
      assert.equal(locked.result.reason, 'no-available-start');
      assert.equal(locked.result.diagnostics?.entryAttached, undefined);
      assert((await solve(query)).cost <= first.cost);
    },
  );
  test(
    backend + ' discovers a moving transfer and the faster rope from actual entry contacts',
    async () => {
      const input = lift();
      const ride = await fixture(input, backend)(liftRide.query);
      assert(
        ride.best?.actions.some((a) => a.mode === 'ride'),
        JSON.stringify(ride.result),
      );
      input.devices!.devices = [
        device('low', 'rope', point(0, 1)),
        device('high', 'rope', point(0, 9)),
      ];
      input.devices!.ropes = [{ bottom: 'low', top: 'high' }];
      const rope = await fixture(input, backend)(liftRide.query);
      assert(rope.best?.actions.some((a) => a.mode === 'rope'));
      assert(rope.cost < ride.cost);
    },
  );
}
test('a narrow change of level can require an airborne crossing', async () => {
  const query = trip(point(-1), [walk(1, 0.405)]).query;
  const input = step(0.4);
  const result = await fixture(input, 'ts')(query);
  assert(result.best?.actions.some((a) => a.mode === 'jump'));
});
test('unsupported goals never receive a target-side fragment', async () => {
  const query = trip(point(0), [walk(7)]).query;
  query.goal = [4, 40, 0] as Vec3;
  assert.equal((await fixture(physical, 'ts')(query)).plans.length, 0);
});

test('an airborne collection can finish mid-flight without a floor at the target', async () => {
  const { physical: scene, query } = scenarios.find((s) => s.id === 'first-air-hit')!;
  const result = await fixture(scene, 'ts')(query);
  assert.equal(result.best?.actions.at(-1)?.mode, 'jump');
  const grounded = await fixture(
    scene,
    'ts',
  )({ ...query, interaction: { ...query.interaction!, airborne: false } });
  assert.equal(grounded.plans.length, 0);
});

test('a high teleport arrival and an expiring boost use the actual ground and clock', async () => {
  const { physical: scene, query } = scenarios.find((s) => s.id === 'settle-from-teleport')!;
  const d = device('pad', 'accelerate', point(-1));
  const solve = fixture({ ...scene, devices: { devices: [d], ropes: [] } }, 'rust');
  const live = (remaining: number) =>
    solve({ ...query, initial: { boost: { id: d.id, remaining } } });
  const short = await live(0.01),
    long = await live(0.1);
  assert(short.best && long.best && short.cost > long.cost);
});
