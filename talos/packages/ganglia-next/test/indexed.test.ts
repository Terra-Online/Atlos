import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Surface } from '@opendfieldmap/ganglia-data';

import { buildRoutes, withRoutes } from '#@/src/indexed/collection.ts';
import { prepareRegional } from '#@/src/indexed/solver.ts';
import { buildIndex, openIndex, type DistrictSource } from '#@/src/indexed/store.ts';
import { longActions } from '#@/src/indexed/world.ts';
import { prepareMotion } from '#@/src/kernel/native.ts';
import type { Vec3, RouteQuery, Plan, Execution } from '#@/src/kernel/types.ts';
import type { Conditions } from '#@/src/solver.ts';
import { physical } from '#@/test/scene.ts';

const goal: Vec3 = [3, 0.005, 2];
const interaction = { radius: 0.2 };
const starts: RouteQuery['starts'] = [
  { id: 'near', position: [2, 0.005, 2], cost: 4, state: 'available' },
  { id: 'far', position: [-3, 0.005, 2], cost: 0, state: 'available' },
];
const flat: DistrictSource = {
  binding: 'flat',
  tiles: [
    { x: -1, z: 0 },
    { x: 0, z: 0 },
  ],
  anchors: starts.map((s) => ({ ...s, kind: 'teleport', level: 'flat' })),
  targets: [{ id: 'goal', level: 'flat', goal, interaction }],
  async withWindow(_window, use) {
    return use(physical);
  },
};
const query: RouteQuery = { starts, goal, interaction };

async function ask(
  solver: ReturnType<typeof prepareRegional>,
  query: RouteQuery,
  signal = new AbortController().signal,
  conditions: Conditions = {},
) {
  const plans: Plan[] = [];
  const trajectories: Execution[] = [];
  const outcome = await solver.solve({
    query,
    signal,
    conditions,
    deadline: performance.now() + 5000,
    budgetMs: 5000,
    publish(plan, replay) {
      plans.push(plan);
      trajectories.push(replay);
    },
    partial() {},
  });
  return { ...outcome, plans, trajectories, best: plans.at(-1) };
}
test('online prices, resource state and unlocks can change on a single loaded network', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-flat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await buildIndex(dir, flat);
  const region = prepareRegional(
    { ...flat, span: 38.4, locomotion: physical.locomotion },
    await openIndex(dir, flat),
  );
  t.after(() => region.clear());
  const first = await ask(region, query);
  assert.equal(first.best?.start, 'far', JSON.stringify(first));
  const outcomes = prepareMotion(physical).execute(first.plans.map((plan) => ({ query, plan })));
  assert.deepEqual(first.trajectories, outcomes);
  let cost = Infinity;
  for (const result of outcomes) {
    assert(result.status === 'valid' && result.cost < cost);
    cost = result.cost;
  }
  const switched = structuredClone(query);
  switched.starts[0].cost = 0;
  switched.starts[1].state = 'locked';
  assert.equal((await ask(region, switched)).best?.start, 'near');
  const interrupted = new AbortController();
  interrupted.abort();
  await assert.rejects(ask(region, query, interrupted.signal), { name: 'AbortError' });
  assert.equal((await ask(region, query)).best?.start, 'far');
  const online: RouteQuery = {
    starts: [{ ...starts[1], position: [-3.1, 0.005, 2], id: 'player' }],
    goal: [3.6, 0.005, 2],
    initial: { velocity: [1, 0, 0] },
  };
  const nav = await ask(region, online);
  assert(nav.best, JSON.stringify(nav));
  assert.equal(
    prepareMotion(physical).execute([{ query: online, plan: nav.best }])[0].status,
    'valid',
  );
});
test('a one-way ledge remains directional across the seam until a higher jump is proved', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-cliff-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const high: Vec3 = [-52, 5.005, 6],
    low: Vec3 = [52, 0.005, 6];
  const anchors = [
    { id: 'west', position: high },
    { id: 'east', position: low },
  ];
  function request(i: number): RouteQuery {
    return {
      starts: [{ ...anchors[i], cost: 0, state: 'available' }],
      goal: anchors[1 - i].position,
      interaction,
    };
  }
  const floors = Array.from({ length: 30 }, (_, i) => {
    const west = i < 15;
    const a = west ? (i - 15) * 4 - 1 : (i - 15) * 4 + 1;
    const y = west ? 5 : 0;
    const vertices: Vec3[] = [
      [a, y, 5],
      [a, y, 7],
      [a + 4, y, 7],
      [a + 4, y, 5],
    ];
    return { id: String(i), vertices };
  });
  function lane(height: number): DistrictSource {
    return {
      binding: 'cliff' + height,
      tiles: [-2, -1, 0, 1].map((x) => ({ x, z: 0 })),
      anchors: anchors.map((a) => ({ ...a, kind: 'teleport', level: 'cliff' })),
      targets: [
        { id: 'low', level: 'cliff', goal: low, interaction },
        { id: 'high', level: 'cliff', goal: high, interaction },
      ],
      async withWindow(window, use) {
        const surfaces = floors.filter(
          (s) => s.vertices[0][0] < window.max[0] && s.vertices[2][0] > window.min[0],
        );
        const triangles = surfaces.flatMap(({ vertices: [a, b, c, d] }) => [a, b, c, a, c, d]);
        return use({
          ...physical,
          ground: {
            ...physical.ground,
            surfaces,
            tiles: window.tiles?.slice(),
            build: { bounds: window, tileCells: 256, cellSize: 0.15, cellHeight: 0.01 },
          },
          collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
          movement: {
            ...physical.movement,
            model: { ...physical.movement.model, maxJumpHeight: height },
          },
        });
      },
    };
  }
  const standard = lane(2),
    upgraded = lane(7);
  const cliffs = join(path, 'cliff'),
    climb = join(path, 'climb');
  await buildIndex(cliffs, standard);

  const solver = prepareRegional(
    { ...standard, span: 38.4, locomotion: physical.locomotion },
    await openIndex(cliffs, standard),
  );
  t.after(() => solver.clear());
  const down = await ask(solver, request(0));
  assert(
    down.best?.actions.some((a) => a.mode === 'drop' || a.mode === 'jump'),
    JSON.stringify(down),
  );
  assert.equal((await ask(solver, request(1))).best, undefined);
  await assert.rejects(openIndex(cliffs, upgraded), /binding/);
  await buildIndex(climb, upgraded);
  const after = prepareRegional(
    { ...upgraded, span: 38.4, locomotion: physical.locomotion },
    await openIndex(climb, upgraded),
  );
  t.after(() => after.clear());
  const reverse = await ask(after, request(1));
  assert(
    reverse.best?.actions.some((a) => a.mode === 'jump'),
    JSON.stringify(reverse),
  );
});

function launchScene(aim: Vec3, originX: number) {
  const [x, upperY] = aim;
  const upperX = x - 1;
  const surfaces: Surface[] = [
    {
      id: 'lower',
      vertices: [
        [originX - 4, 0, -2],
        [originX + 1, 0, -2],
        [originX + 1, 0, 2],
        [originX - 4, 0, 2],
      ],
    },
    {
      id: 'upper',
      vertices: [
        [upperX, upperY, -2],
        [upperX + 8, upperY, -2],
        [upperX + 8, upperY, 2],
        [upperX, upperY, 2],
      ],
    },
  ];
  const triangles = surfaces.flatMap(({ vertices: v }) => [v[0], v[2], v[1], v[0], v[3], v[2]]);
  return {
    ...physical,
    ground: { ...physical.ground, surfaces },
    collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
    devices: {
      devices: [
        {
          id: 'pad',
          kind: 'launch',
          position: [originX, 0, 0] as [number, number, number],
          goal: {
            position: [originX, 0, 0] as [number, number, number],
            interaction: { radius: 0.4 },
          },
          seeds: [[originX, 0, 0] as [number, number, number]],
          unitScale: true,
          resolved: true,
          fixedLaunch: true,
          freeLaunch: false,
          aim,
          height: 10,
          aimClearance: 1,
          speed: Number.NaN,
          overhead: Number.NaN,
          duration: null,
          boostMultiplier: 1,
        },
      ],
      ropes: [],
    },
  };
}

test('a long launcher crossing the district boundary loads the full directed flight', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-launch-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const aim: Vec3 = [40, 8, 0];
  const scene = launchScene(aim, -40);
  const start = {
    id: 'pad',
    position: [-40, 0.005, 0] as Vec3,
    cost: 0,
    state: 'available' as const,
  };
  const target = { goal: aim, interaction: { radius: 0.25 } };
  const world: DistrictSource = {
    binding: 'launch',
    tiles: [-2, -1, 0, 1].flatMap((x) => [-1, 0].map((z) => ({ x, z }))),
    anchors: [{ ...start, kind: 'teleport', level: 'pad' }],
    targets: [{ ...target, id: 'goal', level: 'pad' }],
    crossings: longActions(scene.devices),
    async withWindow(window, use) {
      return use({
        ...scene,
        ground: {
          ...scene.ground,
          tiles: window.tiles?.slice(),
          build: { bounds: window, tileCells: 256, cellSize: 0.15, cellHeight: 0.01 },
        },
      });
    },
  };
  const directory = join(path, 'launch');
  await buildIndex(directory, world);

  const solver = prepareRegional(
    { ...world, span: 38.4, locomotion: scene.locomotion, devices: scene.devices },
    await openIndex(directory, world),
  );
  t.after(() => solver.clear());
  const result = await ask(solver, { starts: [start], ...target });
  assert(
    result.best?.actions.some((a) => a.mode === 'launch' && a.connection === 'launch/pad'),
    JSON.stringify(result),
  );
});

test('a prepared collection route is scoped to its physics, live starts and interaction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'indexed-collection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const world = { ...flat, span: 38.4, locomotion: physical.locomotion };
  await buildIndex(dir, world);
  const index = await openIndex(dir, world);
  const regional = prepareRegional(world, index);
  t.after(() => regional.clear());
  const binding = index.manifest.binding;
  await buildRoutes(dir, binding, world, regional);
  const ready = await withRoutes(dir, binding, world, regional);
  const fromBoth = { ...query, starts: starts.map((s) => ({ ...s, cost: 3 })) };
  const cached = await ask(ready, fromBoth);
  assert.equal(cached.diagnostics?.preparedRoute, true);
  assert.equal(cached.best?.start, 'near');
  assert.deepEqual(
    cached.trajectories,
    prepareMotion(physical).execute(cached.plans.map((plan) => ({ query: fromBoth, plan }))),
  );
  const subset = await ask(ready, { ...fromBoth, starts: fromBoth.starts.slice(0, 1) });
  assert.equal(subset.diagnostics?.preparedRoute, true);
  assert.deepEqual(subset.trajectories, cached.trajectories);
  const bounded = await ask(ready, fromBoth, undefined, {
    bounds: { min: [20, 20], max: [22, 22] },
  });
  assert.equal(bounded.reason, 'outside-coverage');
  assert.equal(bounded.best, undefined);
  const actual = await ask(ready, query);
  assert.equal(actual.best?.start, 'far');
  assert.notEqual(actual.diagnostics?.preparedRoute, true);
  const locked = await ask(ready, {
    ...query,
    starts: [{ ...starts[0], state: 'locked' }, starts[1]],
  });
  assert.equal(locked.best?.start, 'far');
  assert.notEqual(locked.diagnostics?.preparedRoute, true);
  for (const modified of [
    { ...fromBoth, initial: { velocity: [1, 0, 0] as Vec3 } },
    { ...fromBoth, interaction: { radius: 0.35 } },
    { ...fromBoth, starts: [...fromBoth.starts, fromBoth.starts[0]] },
    { ...fromBoth, starts: [{ ...fromBoth.starts[0], groundRange: [0, 1] as [number, number] }] },
    { ...fromBoth, starts: [{ ...fromBoth.starts[0], position: [1, 0.005, 2] as Vec3 }] },
  ])
    assert.notEqual((await ask(ready, modified)).diagnostics?.preparedRoute, true);
  await assert.rejects(withRoutes(dir, 'other', world, regional), /binding/i);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(ask(ready, fromBoth, cancelled.signal), { name: 'AbortError' });
  const entry = (await readdir(join(dir, 'routes'))).find((name) => name.endsWith('.zst'));
  assert(entry);
  await writeFile(join(dir, 'routes', entry), 'damaged');
  await assert.rejects(ask(ready, fromBoth), /corrupt/i);
});
