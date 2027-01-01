import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Surface } from '@opendfieldmap/ganglia-data';

import { buildRoutes, readRoutes, withRoutes } from '#@/src/indexed/collection.ts';
import { buildGuide, readGuide } from '#@/src/indexed/guide.ts';
import { openPrepared } from '#@/src/indexed/index.ts';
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
test('widening a corridor can search deeper without raising the total expansion limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-depth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const starts: RouteQuery['starts'] = [
    { id: 'direct', position: [0.4, 0.005, 0.4], cost: 0, state: 'available' },
    { id: 'detour', position: [-1, 0.005, 2], cost: 10, state: 'available' },
  ];
  const query: RouteQuery = { starts, goal: [4.6, 0.005, 4.6], interaction: { radius: 0.15 } };
  const terrain = {
    ...flat,
    span: 38.4,
    locomotion: physical.locomotion,
    tiles: [...flat.tiles, { x: 0, z: -1 }, { x: -1, z: -1 }],
    anchors: starts.map((s) => ({ ...s, kind: 'teleport', level: 'flat' })),
    targets: [{ id: 'corner', level: 'flat', goal: query.goal, interaction: query.interaction! }],
  };
  await buildIndex(dir, terrain);
  // The same five-step search frontier is present in three overlapping
  // district sets. Splitting eleven expansions evenly never reaches it.
  const maxExpanded = 11;
  const solver = prepareRegional(terrain, await openIndex(dir, terrain), {
    maxExpanded,
    proposals: 1,
  });
  t.after(() => solver.clear());
  const answer = await ask(solver, query);
  assert.equal(answer.best?.start, 'direct');
  assert.ok(Number(answer.diagnostics?.expanded) <= maxExpanded);
  assert.deepEqual(
    answer.trajectories,
    prepareMotion(physical).execute(answer.plans.map((plan) => ({ query, plan }))),
  );
});

test('synchronous terrain preparation cannot publish past a live deadline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-deadline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await buildIndex(dir, flat);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const world = {
    ...flat,
    span: 38.4,
    locomotion: physical.locomotion,
    withWindow: (async (window, use, signal) => {
      // A timer cannot signal cancellation while the main thread is busy.
      now = 50;
      return flat.withWindow(window, use, signal);
    }) satisfies DistrictSource['withWindow'],
  };
  const solver = prepareRegional(world, await openIndex(dir, flat));
  t.after(() => solver.clear());
  const result = await solver.solve({
    query,
    conditions: {},
    deadline: 25,
    budgetMs: 25,
    signal: new AbortController().signal,
    publish() {
      assert.fail('late delivery');
    },
    partial() {},
  });
  assert.equal(result.reason, 'budget');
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
  const config = { directory: dir, rules: 'standard' } as const;
  const before = await openPrepared(config, world);
  await buildRoutes(dir, binding, world, regional);
  const pinned = { ...config, indexId: before.id };
  await assert.rejects(openPrepared(pinned, world), /changed/i);
  assert.equal(
    (await openPrepared({ ...pinned, options: { routes: false } }, world)).id,
    before.id,
  );
  const { table } = await openPrepared(config, world);
  assert.ok(table);
  const ready = withRoutes(dir, table, world, regional);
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
  await assert.rejects(readRoutes(dir, 'other', world), /binding/i);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(ask(ready, fromBoth, cancelled.signal), { name: 'AbortError' });
  const entry = (await readdir(join(dir, 'routes'))).find((name) => name.endsWith('.zst'));
  assert(entry);
  await writeFile(join(dir, 'routes', entry), 'damaged');
  await assert.rejects(ask(ready, fromBoth), /corrupt/i);
  await rm(join(dir, 'routes', entry));
  const missing = await ask(ready, fromBoth);
  assert.equal(missing.failure, 'input-unavailable');
  assert.match(missing.reason ?? '', /^input-unavailable/);
  assert.equal(missing.plans.length, 0);
});

test('retry around an isolated landing that has no supporting platform pose', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-landing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const feet = (x: number, z: number): Vec3 => [x, 0.005, z];
  const slab = (x: number, z: number, width = 1, depth = 1): Surface => ({
    id: x + ',' + z,
    vertices: [
      [x, 0, z],
      [x, 0, z + depth],
      [x + width, 0, z + depth],
      [x + width, 0, z],
    ],
  });
  // Both districts propose the same two jumps through a swept surface.
  // The bridge around it is outside the first district's halo.
  const banks = [slab(0.5, -50, 1, 52), slab(10.5, -50, 1, 52)];
  const devices = {
    devices: [],
    ropes: [],
    movingSupports: [
      {
        id: 'lift',
        level: 'flat',
        family: 'platform' as const,
        model: 'platform',
        assumption: 'phase-free-swept-support' as const,
        poses: [],
        transfers: [],
        surfaces: [slab(5.5, 0.5)],
        surfacePoses: [[]],
      },
    ],
  };
  const terrain = (surfaces: Surface[]) => {
    const triangles = surfaces.flatMap(({ vertices: [a, b, c, d] }) => [a, b, c, a, c, d]);
    return {
      ...physical,
      ground: { ...physical.ground, surfaces },
      collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
      devices,
    };
  };
  const input = terrain([...banks, slab(0.5, -50, 11, 1.4)]);
  const goal = feet(11, 1);
  const origin = feet(1, 1);
  const query: RouteQuery = {
    starts: [{ id: 'p0', position: origin, cost: 0, state: 'available' }],
    goal,
    interaction,
  };
  const world = {
    ...flat,
    span: 38.4,
    locomotion: input.locomotion,
    devices: input.devices,
    tiles: [0, -1, -2].map((z) => ({ x: 0, z })),
    anchors: [origin, feet(6, 1), feet(1, -25), feet(11, -25), feet(1, -49), feet(11, -49)].map(
      (position, i) => ({
        id: 'p' + i,
        position,
        level: 'flat',
        kind: 'teleport',
      }),
    ),
    targets: [{ id: 'finish', goal, level: 'flat', interaction }],
    withWindow: (async (window, use) =>
      use(window.min[1] <= -50 ? input : terrain(banks))) satisfies DistrictSource['withWindow'],
  };
  await buildIndex(dir, world);
  const solver = prepareRegional(world, await openIndex(dir, world), { proposals: 1 });
  t.after(() => solver.clear());
  const answer = await ask(solver, query);
  assert.ok(answer.best, answer.reason);
  assert.equal(prepareMotion(input).execute([{ query, plan: answer.best }])[0].status, 'valid');
});

test('a public corridor can leave the start and goal district to get around a gap', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-detour-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start: Vec3 = [2, 0.005, 2];
  const goal: Vec3 = [2, 0.005, 26];
  const west: Vec3 = [-44, 0.005, 26];
  const near: Vec3 = [4, 0.005, 26];
  const query: RouteQuery = {
    starts: [{ id: 'east', position: start, cost: 0, state: 'available' }],
    goal,
    interaction,
  };
  // Two parallel paths connect only beyond the western edge of the halo.
  const floor: Surface[] = [];
  function strip(x: number, z: number) {
    floor.push({
      id: String(floor.length),
      vertices: [
        [x, 0, z],
        [x, 0, z + 4],
        [x + 4, 0, z + 4],
        [x + 4, 0, z],
      ],
    });
  }
  for (let x = -48; x < 8; x += 4) {
    strip(x, 0);
    strip(x, 24);
  }
  for (let z = 4; z < 24; z += 4) strip(-48, z);
  const world = {
    ...flat,
    span: 38.4,
    locomotion: physical.locomotion,
    tiles: [-2, -1, 0].map((x) => ({ x, z: 0 })),
    anchors: [
      { id: 'east', position: start, level: 'flat', kind: 'teleport' },
      { id: 'west', position: west, level: 'flat', kind: 'teleport' },
      { id: 'near', position: near, level: 'flat', kind: 'teleport' },
    ],
    targets: [{ id: 'finish', level: 'flat', goal, interaction }],
    withWindow: (async (window, use) => {
      const surfaces = floor.filter((s) => s.vertices[0][0] >= window.min[0]);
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
      });
    }) satisfies DistrictSource['withWindow'],
  };
  await buildIndex(dir, world);
  const index = await openIndex(dir, world);
  const config = { directory: dir, rules: 'standard' } as const;
  const before = await openPrepared(config, world);
  await buildGuide(dir, index, world);
  const pinned = { ...config, indexId: before.id };
  await assert.rejects(openPrepared(pinned, world), /changed/i);
  assert.equal(
    (await openPrepared({ ...pinned, options: { corridors: false } }, world)).id,
    before.id,
  );
  const guide = await readGuide(dir, index, world);
  const solver = prepareRegional(world, { ...index, guide }, { detourRegions: 0 });
  t.after(() => solver.clear());
  const answer = await ask(solver, query);
  assert.ok(
    answer.best?.actions.some((a) => a.to[0] < -40),
    JSON.stringify(answer.diagnostics),
  );
  const locked = await ask(solver, { ...query, starts: [{ ...query.starts[0], state: 'locked' }] });
  assert.equal(locked.best, undefined);

  const priced: RouteQuery = {
    ...query,
    starts: [
      { id: 'near', position: near, state: 'available', cost: 100 },
      { id: 'west', position: west, state: 'available', cost: 0 },
    ],
  };
  assert.equal((await ask(solver, priced)).best?.start, 'west');
  // The preferred start is beyond the eastern window. A full opening
  // does not fit, but the more expensive nearby arrival is still legal.
  const cacheBytes = index.manifest.regions.find((r) => r.x === 0)!.rawBytes;
  const small = prepareRegional(world, { ...index, guide }, { cacheBytes });
  t.after(() => small.clear());
  const fallback = await ask(small, priced);
  assert.equal(fallback.best?.start, 'near', fallback.reason);
  assert.ok(Number(fallback.diagnostics?.cacheBytes) <= cacheBytes);
});

test('collision replay gets the floor when an arrival needs navigation settling', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'district-floor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The raised start is inside the settling band but outside the tolerance
  // for direct collision support. Only the navigation mesh can locate it.
  const raised = { ...starts[0], id: 'raised', position: [2, 0.44, 2] as Vec3 };
  const terrain = {
    ...flat,
    span: 38.4,
    locomotion: physical.locomotion,
    anchors: [...flat.anchors, { ...raised, kind: 'teleport', level: 'flat' }],
  };
  await buildIndex(dir, terrain);
  let offline = true;
  const solver = prepareRegional(
    {
      ...terrain,
      async withSurfaces(_window, use) {
        if (offline) throw Error('navigation layer offline');
        return use(physical.ground.surfaces);
      },
      async withWindow(window, use) {
        if (window.deferNavigation)
          return use({ ...physical, ground: { ...physical.ground, surfaces: [] } });
        if (offline) throw Error('navigation layer offline');
        return use(physical);
      },
    },
    await openIndex(dir, terrain),
  );
  t.after(() => solver.clear());
  const ordinary = await ask(solver, { ...query, starts: [starts[0]] });
  assert.ok(ordinary.best);
  offline = false;
  const elevated = { ...query, starts: [raised] };
  const answer = await ask(solver, elevated);
  assert.ok(answer.best, JSON.stringify(answer.diagnostics));
  assert.deepEqual(
    answer.trajectories,
    prepareMotion(physical).execute(answer.plans.map((plan) => ({ query: elevated, plan }))),
  );
});
