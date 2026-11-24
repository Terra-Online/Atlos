import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Surface } from '#@/src/geometry.ts';
import type { Route, GroundConnection } from '#@/src/route.ts';
import type { WindowResources, WindowRequest, WindowJob } from '#@/src/solver/resources.ts';
import { setActionCatalogPhase } from '#@/src/v1/route/action-catalog.ts';
import { createGroundPlanner } from '#@/src/v1/route/ground.ts';
import { validateWaypoints } from '#@/src/v1/route/jump-planner.ts';
import { createPhysicalNogoodCache } from '#@/src/v1/solver/scene/budget.ts';
import {
  createWindowGroundCache,
  createWindowRoute,
  setCoveringWindowCounters,
  type WindowConfig,
} from '#@/src/v1/solver/window-route.ts';

type Job = WindowJob & {
  output: string;
  collision: string;
  result?: { route?: Route; reason?: string; diagnostics?: { truncated: boolean } };
};
type Resources = WindowResources<WindowRequest, Job>;
const groundPath = 'fixture';
const surfaces: Surface[] = [
  {
    id: 'floor',
    vertices: [
      [0, 0, -1],
      [201, 0, -1],
      [201, 0, 1],
      [0, 0, 1],
    ],
  },
];
const resources = (builder: Omit<Resources, 'key' | 'ground' | 'route'>): Resources => ({
  ...builder,
  key: (job) => job.output,
  ground: async () => ({
    surfaces,
    options: { speed: 5, maxVertical: 0.1, walls: [], profile: { radius: 0.1, height: 1.8 } },
  }),
  route: (job) => job.result ?? {},
});
const request: WindowRequest = {
  scene: 'map02',
  source: { buildGuid: 'b', contentHash: 'c' },
  arrival: { id: 'a', position: [0, 0, 0], cost: 0, state: 'available' },
  target: [200, 0, 0],
  walls: [],
};
const settings: WindowConfig = {
  tileSpan: 256 * 0.15,
  gridSpan: 32,
  maxTiles: 8,
  margin: 4,
  locomotion: { speed: 5, sprintSpeed: 5, sprintAcceleration: 1 },
};

test('window hints share the waypoint limit while preserving the supplied sequence', async () => {
  for (const count of [1, 127, 128]) {
    const supplied = Array.from({ length: count }, (_, i) => [i / 100, 0, 0] as const);
    const points = Array.from(
      { length: 131 },
      (_, i) => [i / 100, 0, 0] as [number, number, number],
    );
    let observed: WindowRequest['waypoints'];
    const reached = new Error('validated local request');
    const window = createWindowRoute(
      resources({
        query: async () => ({ status: 'ready', output: groundPath, collision: groundPath }),
        solve: async (_job, local) => {
          observed = local.waypoints;
          validateWaypoints(local.waypoints);
          throw reached;
        },
      }),
      {
        ...request,
        target: points.at(-1)!,
        interaction: { radius: 0.1 },
        waypoints: supplied.map((point) => [...point]),
      },
      points,
      settings,
    );
    await assert.rejects(window.advance(), (error) => error === reached);
    assert.deepEqual(observed?.slice(0, count), supplied);
    assert.equal(observed?.length, 128);
  }
});

test('shared ground preparation supports concurrent queries and target-side validation', async () => {
  let loads = 0;
  const builder = resources({
    query: async () => ({ status: 'ready', output: groundPath, collision: 'collision' }),
    solve: async (ground, local) => {
      const start = local.arrival.position,
        end = local.target;
      const from: [number, number, number] = [start[0] + 1, 0, 0],
        to: [number, number, number] = [end[0] - 1, 0, 0];
      return {
        ...ground,
        result: {
          route: {
            status: 'complete',
            start: local.arrival.id,
            arrivalCost: 0,
            cost: 102,
            length: end[0] - start[0],
            points: [start, from, to, end],
            segments: [
              { mode: 'walk', points: [start, from], times: [0, 1] },
              { mode: 'launch', points: [from, to], times: [0, 100], connection: 'launcher' },
              { mode: 'walk', points: [to, end], times: [0, 1] },
            ],
          },
        },
      };
    },
  });
  const load = builder.ground;
  builder.ground = async (job) => {
    loads++;
    return load(job);
  };
  const cache = createWindowGroundCache();
  const search = (x: number) =>
    createWindowRoute(
      builder,
      { ...request, target: [x, 0, 0] },
      [
        [0, 0, 0],
        [x, 0, 0],
      ],
      settings,
      cache,
    );
  const finish = async (window: ReturnType<typeof search>) => {
    let result = await window.advance();
    for (let attempt = 0; attempt < 12 && result.status === 'pending'; attempt++)
      result = await window.advance();
    assert.equal(result.status, 'complete');
    if (result.status === 'complete') {
      assert.ok(result.route.segments.every((segment) => segment.mode === 'walk'));
      assert.ok(Math.abs(result.route.cost - result.route.length / 5) < 1e-8);
    }
    return result;
  };
  await Promise.all([finish(search(20)), finish(search(30))]);
  const tail = search(40);
  let result = await tail.advanceTail();
  for (let attempt = 0; attempt < 12 && result.status === 'pending'; attempt++)
    result = await tail.advanceTail();
  assert.equal(result.status, 'partial');
  await finish(tail);
  assert.equal(loads, 1);
});

test('the final point goal keeps its horizontal coordinates on sloped support', async () => {
  const ground = {
    surfaces: [
      {
        id: 'slope',
        vertices: [
          [0, 0, -1],
          [4, 2, -1],
          [4, 2, 1],
          [0, 0, 1],
        ] as Surface['vertices'],
      },
    ],
    options: { speed: 5, maxVertical: 0.5, walls: [], profile: { radius: 0.1, height: 1.8 } },
  };
  const planner = createGroundPlanner(ground.surfaces, ground.options);
  const builder: Resources = {
    key: () => 'slope',
    ground: async () => ground,
    query: async () => ({ status: 'ready', output: 'slope', collision: 'slope' }),
    solve: async (job, local) => ({
      ...job,
      result: { route: planner.plan([local.arrival], local.target) },
    }),
    route: (job) => job.result ?? {},
  };
  const window = createWindowRoute(
    builder,
    {
      ...request,
      target: [2, 1.1, 0],
    },
    [
      [0, 0, 0],
      [2, 1.1, 0],
    ],
    settings,
  );
  let result = await window.advance();
  for (let i = 0; i < 12 && result.status === 'pending'; i++) result = await window.advance();
  assert.equal(result.status, 'complete');
  if (result.status === 'complete') assert.deepEqual(result.route.points.at(-1), [2, 1, 0]);
});

test('windows retain true exits, enforce tile budget and retime the whole trajectory', async () => {
  const starts: number[][] = [];
  const builder: Omit<Resources, 'key' | 'ground' | 'route'> = {
    query: async (_scene, _source, _start, _target, options) => {
      assert.ok(options.corridor.tiles.length <= 8);
      return { status: 'ready', message: '', output: groundPath, collision: 'collision' };
    },
    solve: async (_ground, local) => {
      starts.push(local.arrival.position);
      const exit = [...local.target] as [number, number, number];
      if (exit[0] !== 200) exit[0] -= 0.1;
      return {
        status: 'ready',
        message: '',
        output: 'route',
        collision: 'collision',
        result: {
          route: {
            status: 'complete',
            start: 'a',
            arrivalCost: 0,
            cost: 1,
            length: exit[0] - local.arrival.position[0],
            points: [local.arrival.position, exit],
            segments: [{ mode: 'walk', points: [local.arrival.position, exit], times: [0, 1] }],
          },
        },
      };
    },
  };
  const search = createWindowRoute(
    resources(builder),
    request,
    [
      [40, 0, 0],
      [80, 0, 0],
      [120, 0, 0],
      [160, 0, 0],
      [200, 0, 0],
    ],
    settings,
  );
  let result = await search.advance();
  for (let i = 0; i < 20 && result.status === 'pending'; i++) result = await search.advance();
  assert.equal(result.status, 'complete');
  assert.ok(starts.length > 1);
  assert.ok(Math.abs((starts[1][0] % 40) - 39.9) < 1e-8);
  if (result.status === 'complete') assert.ok(Math.abs(result.route.cost - 40) < 1e-8);
});
test('target-side validation publishes only a partial route without validating the prefix', async () => {
  const starts: number[] = [];
  const builder: Omit<Resources, 'key' | 'ground' | 'route'> = {
    query: async () => ({
      status: 'ready',
      message: '',
      output: groundPath,
      collision: 'collision',
    }),
    solve: async (_ground, local) => {
      starts.push(local.arrival.position[0]);
      return {
        status: 'ready',
        message: '',
        output: 'route',
        collision: 'collision',
        result: {
          route: {
            status: 'complete',
            start: local.arrival.id,
            arrivalCost: 0,
            cost: 1,
            length: local.target[0] - local.arrival.position[0],
            points: [local.arrival.position, local.target],
            segments: [
              { mode: 'walk', points: [local.arrival.position, local.target], times: [0, 1] },
            ],
          },
        },
      };
    },
  };
  const search = createWindowRoute(
    resources(builder),
    request,
    [
      [40, 0, 0],
      [80, 0, 0],
      [120, 0, 0],
      [160, 0, 0],
      [200, 0, 0],
    ],
    settings,
  );
  let result = await search.advanceTail();
  for (let i = 0; i < 10 && result.status === 'pending'; i++) result = await search.advanceTail();
  assert.equal(result.status, 'partial');
  assert.ok(starts[0] > 0);
  const prefix = await search.advance({ maxWindows: 0 });
  assert.equal(prefix.status, 'incomplete');
  if (prefix.status === 'incomplete') assert.equal(prefix.completedWindows, 0);
  assert.equal(starts.length, 1);
  assert.equal((await search.advance()).status, 'pending');
  assert.equal(starts[1], 0);
});

test('sparse straight ground guides split into bounded windows without depending on polygon density', async () => {
  const targets: number[] = [];
  const builder: Omit<Resources, 'key' | 'ground' | 'route'> = {
    query: async (_scene, _source, _start, _target, options) => {
      assert.ok(options.corridor.tiles.length <= 8);
      return { status: 'ready', message: '', output: groundPath, collision: 'c' };
    },
    solve: async (_ground, local) => {
      targets.push(local.target[0]);
      return {
        status: 'ready',
        message: '',
        output: 'r',
        collision: 'c',
        result: {
          route: {
            status: 'complete',
            start: local.arrival.id,
            arrivalCost: 0,
            cost: 1,
            length: Math.abs(local.target[0] - local.arrival.position[0]),
            points: [local.arrival.position, local.target],
            segments: [
              { mode: 'walk', points: [local.arrival.position, local.target], times: [0, 1] },
            ],
          },
        },
      };
    },
  };
  const search = createWindowRoute(
    resources(builder),
    request,
    [
      [0, 0, 0],
      [200, 0, 0],
    ],
    settings,
  );
  let result = await search.advance();
  for (let i = 0; i < 20 && result.status === 'pending'; i++) result = await search.advance();
  assert.equal(result.status, 'complete');
  assert.ok(targets.some((x) => x > 0 && x < 200));
  assert.equal(targets.at(-1), 200);
});

test('unknown airborne transfers cannot become invented grounded intermediate destinations', async () => {
  const builder: Omit<Resources, 'key' | 'ground' | 'route'> = {
    query: async () => {
      throw new Error('An oversized action must not be grounded halfway');
    },
    solve: async () => null,
  };
  const trajectory: [number, number, number][] = [
    [0, 0, 0],
    [200, 0, 0],
  ];
  const search = createWindowRoute(resources(builder), request, trajectory, {
    ...settings,
    transfers: [trajectory],
  });
  const result = await search.advance();
  assert.equal(result.status, 'incomplete');
  if (result.status === 'incomplete') assert.equal(result.reason, 'coverage-budget');
});

for (const phase of ['disabled', 'frozen'] as const)
  test(`walking replaces a device excursion across two windows with catalog ${phase}`, async (t) => {
    setActionCatalogPhase(phase);
    t.after(() => setActionCatalogPhase('disabled'));
    const builder: Omit<Resources, 'key' | 'ground' | 'route'> = {
      query: async () => ({
        status: 'ready',
        message: '',
        output: groundPath,
        collision: 'collision',
      }),
      solve: async (_ground, local, _start, stage) => {
        if (stage.step === 0)
          return {
            status: 'ready',
            message: '',
            output: 'r',
            collision: 'c',
            result: { reason: 'no-verified-route' },
          };
        const start = local.arrival.position,
          exit = local.target;
        const a = [start[0] + 1, start[1], 0] as [number, number, number];
        const b = [exit[0] - 1, exit[1], 0] as [number, number, number];
        return {
          status: 'ready',
          message: '',
          output: 'r',
          collision: 'c',
          result: {
            route: {
              status: 'complete',
              start: local.arrival.id,
              arrivalCost: 0,
              cost: 102,
              length: 120,
              points: [start, a, b, exit],
              segments: [
                { mode: 'walk', points: [start, a], times: [0, 1] },
                { mode: 'launch', points: [a, b], times: [0, 100], connection: 'launcher' },
                { mode: 'walk', points: [b, exit], times: [0, 1] },
              ],
            },
          },
        };
      },
    };
    const search = createWindowRoute(
      resources(builder),
      { ...request, target: [120, 0, 0] },
      [
        [80, 5, 0],
        [120, 0, 0],
      ],
      { ...settings, maxTiles: 8 },
    );
    let result = await search.advance();
    for (let i = 0; i < 12 && result.status === 'pending'; i++) result = await search.advance();
    assert.equal(result.status, 'complete');
    if (result.status === 'complete') {
      assert.equal(result.evidence.length, 2);
      assert.deepEqual(result.route.points[0], [0, 0, 0]);
      assert.deepEqual(result.route.points.at(-1), [120, 0, 0]);
      const evidence = result.evidence as { detours?: { replacements: number } }[];
      if (phase === 'frozen') assert.equal(evidence[0].detours, undefined);
      else assert.ok(evidence[0].detours);
      assert.ok(evidence[1].detours!.replacements > 0);
      assert.ok(result.route.segments.every((s) => s.mode === 'walk'));
      assert.ok(Math.abs(result.route.cost - 24) < 1e-8);
    }
  });

const floor = (id: string, from: number, to: number, height = 0): Surface => ({
  id,
  vertices: [
    [from, height, -1],
    [to, height, -1],
    [to, height, 1],
    [from, height, 1],
  ],
});

// A real disconnected ground planner fails until the full physical pass receives
// a verified transfer. The ground key stays fixed when that transfer becomes usable.
const attemptFixture = ({
  certified,
  changes = false,
  split = false,
}: {
  certified: boolean;
  changes?: boolean;
  split?: boolean;
}) => {
  const ground = [floor('origin', 0, 4), floor('landing', 7, 12)];
  if (split) ground.push(floor('far', 18, 22));
  const options = { speed: 5, maxVertical: 0.1, walls: [], profile: { radius: 0.1, height: 1.8 } };
  const planner = createGroundPlanner(ground, options);
  const transfer: GroundConnection = {
    id: 'cross-gap',
    mode: 'launch',
    state: 'open',
    points: [
      [3, 0, 0],
      [8, 0, 0],
    ],
    times: [0, 1],
  };
  const full: { from: number; to: number; status: Route['status'] }[] = [];
  let queries = 0;
  const builder: Resources = {
    query: async () => {
      queries++;
      return {
        status: 'ready',
        output: 'same-ground',
        collision: changes && full.length ? 'open' : 'closed',
      };
    },
    key: () => 'same-ground',
    ground: async () => ({ surfaces: ground, options }),
    ...(certified ? { physicalRevision: (job: Job) => `physics/${job.collision}` } : {}),
    solve: async (job, local, _start, work) => {
      const connections = work.step === 2 && (split || job.collision === 'open') ? [transfer] : [];
      const route = planner.plan([local.arrival], local.target, { connections });
      if (work.step === 2)
        full.push({ from: local.arrival.position[0], to: local.target[0], status: route.status });
      return {
        ...job,
        result: {
          route,
          reason: route.status === 'complete' ? undefined : 'gap-budget',
          diagnostics: { truncated: work.step === 2 && route.status !== 'complete' },
        },
      };
    },
    route: (job) => job.result ?? {},
  };
  const search = () =>
    createWindowRoute(
      builder,
      { ...request, target: [split ? 20 : 10, 0, 0] },
      split
        ? [
            [0, 0, 0],
            [10, 0, 0],
            [20, 0, 0],
          ]
        : [
            [0, 0, 0],
            [10, 0, 0],
          ],
      settings,
    );
  return { search, full, builder, queries: () => queries };
};
const finishWindow = async (search: ReturnType<typeof createWindowRoute>, signal?: AbortSignal) => {
  let result = await search.advance({ signal });
  for (let index = 0; index < 30 && result.status === 'pending'; index++)
    result = await search.advance({ signal });
  assert.notEqual(result.status, 'pending');
  return result;
};

const coveringFixture = (requireSplit = false) => {
  // The last interpolated span rounds above half a tile. A second subdivision
  // adds an extra waypoint and changes the effective physical request.
  const target: WindowRequest['target'] = [3 * (settings.tileSpan / 2), 0, 0];
  const arrival: WindowRequest['arrival'] = {
    ...request.arrival,
    position: [0, 0.125, 0],
    cost: 7,
  };
  const calls: WindowRequest[] = [];
  const builder = resources({
    query: async () => ({ status: 'ready', output: groundPath, collision: groundPath }),
    solve: async (job, local) => {
      calls.push(local);
      if (requireSplit && local.arrival.position[0] === 0 && local.target[0] === target[0])
        return { ...job, result: { route: { status: 'no-verified-route' } } };
      const start: WindowRequest['target'] = [
        local.arrival.position[0],
        0,
        local.arrival.position[2],
      ];
      const length = local.target[0] - start[0];
      const duration = length / settings.locomotion.speed;
      return {
        ...job,
        result: {
          diagnostics: { truncated: true },
          route: {
            status: 'complete',
            start: local.arrival.id,
            arrivalCost: local.arrival.cost,
            cost: local.arrival.cost + duration,
            length,
            points: [start, local.target],
            segments: [{ mode: 'walk', points: [start, local.target], times: [0, duration] }],
          },
        },
      };
    },
  });
  const search = createWindowRoute(
    builder,
    {
      ...request,
      arrival,
      target,
      waypoints: [
        [2, 0, 0],
        [1, 0, 0],
      ],
    },
    [arrival.position, target],
    settings,
  );
  return { search, calls };
};

const finishCoveringTail = async (search: ReturnType<typeof createWindowRoute>) => {
  let tail = await search.advanceTail();
  for (let attempt = 0; attempt < 20 && tail.status === 'pending'; attempt++)
    tail = await search.advanceTail();
  assert.ok(tail.status === 'partial');
  assert.equal(tail.coversStart, false);
  return tail;
};

test('a covering tail uses the canonical forward guide and hands off its exact result', async () => {
  const baseline = coveringFixture();
  const expected = await finishWindow(baseline.search);
  assert.ok(expected.status === 'complete');
  assert.equal(baseline.calls.length, 1);
  assert.equal(baseline.calls[0].waypoints?.length, 4);

  const { search, calls } = coveringFixture();
  const tail = await finishCoveringTail(search);
  assert.deepEqual(calls, baseline.calls);
  assert.deepEqual(tail.route.points[0], [0, 0, 0]);
  const forward = await search.advance({ maxWindows: 1 });
  assert.deepEqual(forward, expected);
  assert.deepEqual(await search.advance(), expected);
  assert.equal(calls.length, 1);
});

test('a covering tail cannot satisfy an exhausted forward window budget', async () => {
  const { search, calls } = coveringFixture();
  const tail = await finishCoveringTail(search);
  const blocked = await search.advance({ maxWindows: 0 });
  assert.ok(blocked.status === 'incomplete');
  assert.equal(blocked.reason, 'window-budget');
  assert.equal(blocked.completedWindows, 0);
  assert.equal(calls.length, 1);
  const forward = await finishWindow(search);
  assert.ok(forward.status === 'complete');
  assert.deepEqual(forward.route, tail.route);
  assert.equal(calls.length, 2);
});

test('a covering tail that needed a split respects a one-window forward budget', async () => {
  const { search, calls } = coveringFixture(true);
  const tail = await finishCoveringTail(search);
  assert.equal(tail.evidence.length, 2);
  const tailCalls = calls.length;

  let blocked = await search.advance({ maxWindows: 1 });
  for (let attempt = 0; attempt < 20 && blocked.status === 'pending'; attempt++)
    blocked = await search.advance({ maxWindows: 1 });
  assert.ok(blocked.status === 'incomplete');
  assert.equal(blocked.reason, 'window-budget');
  assert.equal(blocked.completedWindows, 1);
  assert.ok(calls.length > tailCalls);

  const forward = await finishWindow(search);
  assert.ok(forward.status === 'complete');
  assert.deepEqual(forward.route, tail.route);
  assert.deepEqual(forward.evidence, tail.evidence);
});

test('covering handoff honors abort and records counters only with the environment gate', async (t) => {
  const env = process.env.GANGLIA_COVERING_WINDOW_COUNTERS;
  t.after(() => {
    setCoveringWindowCounters();
    if (env === undefined) delete process.env.GANGLIA_COVERING_WINDOW_COUNTERS;
    else process.env.GANGLIA_COVERING_WINDOW_COUNTERS = env;
  });
  const zero = {
    tailCoveringStarts: 0,
    tailCoveringCompletes: 0,
    forwardReuses: 0,
    forwardReuseSkips: 0,
  };
  const counters = { ...zero };
  delete process.env.GANGLIA_COVERING_WINDOW_COUNTERS;
  setCoveringWindowCounters(counters);
  const uninstrumented = coveringFixture();
  await finishCoveringTail(uninstrumented.search);
  assert.equal((await uninstrumented.search.advance()).status, 'complete');
  assert.deepEqual(counters, zero);
  assert.equal(uninstrumented.calls.length, 1);

  process.env.GANGLIA_COVERING_WINDOW_COUNTERS = '1';
  setCoveringWindowCounters(counters);
  const { search, calls } = coveringFixture();
  await finishCoveringTail(search);
  const blocked = await search.advance({ signal: AbortSignal.abort() });
  assert.ok(blocked.status === 'incomplete');
  assert.equal(blocked.reason, 'aborted');
  assert.equal(blocked.completedWindows, 0);
  assert.deepEqual(counters, {
    tailCoveringStarts: 1,
    tailCoveringCompletes: 1,
    forwardReuses: 0,
    forwardReuseSkips: 1,
  });
  assert.equal((await search.advance()).status, 'complete');
  assert.equal(calls.length, 1);
  assert.equal(counters.forwardReuses, 1);
});

test('a certified repeated full failure preserves the result while still checking expanded coverage', async () => {
  const original = attemptFixture({ certified: false });
  const reused = attemptFixture({ certified: true });
  const expected = await finishWindow(original.search());
  const actual = await finishWindow(reused.search());
  assert.deepEqual(actual, expected);
  assert.equal(actual.status, 'incomplete');
  assert.equal(actual.diagnostics.truncated, true);
  assert.equal(original.full.length, 2);
  assert.equal(reused.full.length, 1);
  assert.equal(reused.queries(), original.queries());
  assert.deepEqual(await finishWindow(reused.search()), expected);
  assert.equal(reused.full.length, 2);
});

test('a new complete physics revision can discover a route with the same ground key', async () => {
  const fixture = attemptFixture({ certified: true, changes: true });
  const result = await finishWindow(fixture.search());
  assert.equal(result.status, 'complete');
  if (result.status === 'complete') {
    assert.deepEqual(result.route.points[0], [0, 0, 0]);
    assert.deepEqual(result.route.points.at(-1), [10, 0, 0]);
    assert.ok(result.route.segments.some((segment) => segment.connection === 'cross-gap'));
  }
  assert.deepEqual(
    fixture.full.map((query) => query.status),
    ['no-verified-route', 'complete'],
  );
});

test('training repeats physical work even when the provider certifies unchanged inputs', async (t) => {
  setActionCatalogPhase('training');
  t.after(() => setActionCatalogPhase('disabled'));
  const fixture = attemptFixture({ certified: true });
  const result = await finishWindow(fixture.search());
  assert.equal(result.status, 'incomplete');
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(fixture.full.length, 2);
});

test('unknown reports or resource progress require a fresh full physical attempt', async () => {
  const expected = await finishWindow(attemptFixture({ certified: false }).search());
  for (const uncertain of ['missing-report', 'pending-ground', 'unknown-revision']) {
    const fixture = attemptFixture({ certified: true });
    if (uncertain === 'missing-report') {
      const solve = fixture.builder.solve;
      fixture.builder.solve = async (...args) => {
        const job = await solve(...args);
        return args[3].step === 2 && fixture.full.length === 1 && job
          ? { ...job, result: { reason: 'gap-budget', diagnostics: { truncated: true } } }
          : job;
      };
    } else if (uncertain === 'pending-ground') {
      const query = fixture.builder.query,
        solve = fixture.builder.solve;
      let waiting = false;
      let previousStep: number | undefined;
      fixture.builder.solve = (...args) => {
        previousStep = args[3].step;
        return solve(...args);
      };
      fixture.builder.query = async (...args) => {
        const job = await query(...args);
        if (!waiting && fixture.full.length === 1 && previousStep === 1 && job) {
          waiting = true;
          return { ...job, status: 'building' };
        }
        return job;
      };
    } else
      fixture.builder.physicalRevision = () => (fixture.full.length ? undefined : 'physics/closed');
    assert.deepEqual(await finishWindow(fixture.search()), expected, uncertain);
    assert.equal(fixture.full.length, 2, uncertain);
  }
});

test('lower-work failures with no route do not discard the last full failure', async () => {
  const fixture = attemptFixture({ certified: true });
  const solve = fixture.builder.solve;
  fixture.builder.solve = async (...args) => {
    const job = await solve(...args);
    return args[3].step !== 2 && job ? { ...job, result: { reason: 'no-verified-route' } } : job;
  };
  const result = await finishWindow(fixture.search());
  assert.equal(result.status, 'incomplete');
  assert.equal(result.diagnostics.truncated, true);
  if (result.status === 'incomplete') assert.equal(result.reason, 'gap-budget');
  assert.equal(fixture.full.length, 1);
});

test('cancellation during repeated-attempt resource loading still stops before fallback', async () => {
  const run = async (certified: boolean) => {
    const fixture = attemptFixture({ certified });
    const controller = new AbortController();
    const solve = fixture.builder.solve,
      query = fixture.builder.query,
      route = fixture.builder.route;
    let previousStep: number | undefined;
    let routeReads = 0;
    fixture.builder.route = (job) => {
      routeReads++;
      return route(job);
    };
    fixture.builder.solve = (...args) => {
      previousStep = args[3].step;
      return solve(...args);
    };
    fixture.builder.query = async (...args) => {
      const job = await query(...args);
      if (fixture.full.length === 1 && previousStep === 1) controller.abort();
      return job;
    };
    return {
      result: await finishWindow(fixture.search(), controller.signal),
      calls: fixture.full.length,
      routeReads,
    };
  };
  const original = await run(false),
    reused = await run(true);
  assert.deepEqual(reused.result, original.result);
  assert.equal(reused.result.status, 'incomplete');
  if (reused.result.status === 'incomplete') assert.equal(reused.result.reason, 'aborted');
  assert.equal(reused.calls, 1);
  assert.equal(original.calls, 2);
  assert.equal(reused.routeReads, 5);
  assert.equal(original.routeReads, 5);
});

test('a failed distant window cannot suppress a useful shorter physical query', async () => {
  const fixture = attemptFixture({ certified: true, split: true });
  const result = await finishWindow(fixture.search());
  assert.equal(result.status, 'incomplete');
  assert.equal(result.completedWindows, 1);
  assert.deepEqual(fixture.full, [
    { from: 0, to: 20, status: 'no-verified-route' },
    { from: 0, to: 10, status: 'complete' },
    { from: 10, to: 20, status: 'no-verified-route' },
  ]);
});

for (const scenario of [
  {
    name: 'a replacement mesh projects onto its own floor',
    surfaces: [floor('raised', 0, 201, 1)],
    height: 1,
    interaction: undefined,
  },
  {
    name: 'a replacement mesh cannot prune a transfer across its gap',
    surfaces: [floor('left', 0, 90), floor('right', 100, 201)],
    height: 0,
    interaction: undefined,
  },
  {
    name: 'a final interaction cannot reuse an earlier window mesh for pruning',
    surfaces: [floor('left', 0, 90), floor('right', 100, 201)],
    height: 0,
    interaction: { radius: 1 },
  },
]) {
  test(scenario.name, async () => {
    const builder = resources({
      query: async (_scene, _source, start) => ({
        status: 'ready',
        output: start[0] === 0 ? 'first' : 'second',
        collision: 'collision',
      }),
      solve: async (ground, local, _start, work) => {
        if (work.step === 0) return { ...ground, result: { reason: 'requires-launch' } };
        const start = local.arrival.position,
          exit = local.target;
        const from: [number, number, number] = [start[0] + 1, start[1], 0];
        const to: [number, number, number] = [exit[0] - 1, exit[1], 0];
        return {
          ...ground,
          result: {
            route: {
              status: 'complete',
              start: local.arrival.id,
              arrivalCost: 0,
              cost: 102,
              length: 120,
              points: [start, from, to, exit],
              segments: [
                { mode: 'walk', points: [start, from], times: [0, 1] },
                { mode: 'launch', points: [from, to], times: [0, 100], connection: 'launcher' },
                { mode: 'walk', points: [to, exit], times: [0, 1] },
              ],
              ...(local.interaction ? { goalHit: { segment: 2, time: 1, position: exit } } : {}),
            },
          },
        };
      },
    });
    builder.ground = async (job) => ({
      surfaces: job.output === 'first' ? surfaces : scenario.surfaces,
      options: { speed: 5, maxVertical: 0.1, walls: [], profile: { radius: 0.1, height: 1.8 } },
    });
    const search = createWindowRoute(
      builder,
      { ...request, target: [120, 0, 0], interaction: scenario.interaction },
      [
        [80, 0, 0],
        [120, 0, 0],
      ],
      settings,
    );
    let result = await search.advance();
    for (let attempt = 0; attempt < 12 && result.status === 'pending'; attempt++)
      result = await search.advance();
    assert.equal(result.status, 'complete');
    if (result.status === 'complete') {
      assert.equal(result.evidence.length, 2);
      assert.deepEqual(result.route.points.at(-1), [120, scenario.height, 0]);
      assert.ok(result.route.segments.some((segment) => segment.mode === 'launch'));
      assert.ok(result.route.cost > 24);
      if (scenario.interaction) assert.deepEqual(result.route.goalHit?.position, [120, 0, 0]);
    }
  });
}

test('a shared query-scoped PhysicalNogoodCache reuses certified stage-2 failures across window instances', async () => {
  const fixture = attemptFixture({ certified: true });
  const nogoods = createPhysicalNogoodCache();
  const makeWindow = () =>
    createWindowRoute(
      fixture.builder,
      { ...request, target: [10, 0, 0] },
      [
        [0, 0, 0],
        [10, 0, 0],
      ],
      settings,
      createWindowGroundCache(),
      nogoods,
    );
  const first = await finishWindow(makeWindow());
  assert.equal(first.status, 'incomplete');
  assert.equal(fixture.full.length, 1);
  const hitsAfterFirst = nogoods.hits;
  assert.ok(hitsAfterFirst >= 1);

  const second = await finishWindow(makeWindow());
  assert.deepEqual(second, first);
  // Second window instance must hit the shared query nogood cache without a
  // second stage-2 solve.
  assert.equal(fixture.full.length, 1);
  assert.ok(nogoods.hits > hitsAfterFirst);
});
