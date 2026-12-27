import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIndex, openIndex, type DistrictSource } from '#@/bench/regions/index.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import type { RouteQuery, RouteResult } from '#@/src/solver/contract.ts';
import { prepareRegional } from '#@/src/solver/regions/solver.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const goal: Vec3 = [3, 0.005, 2];
const interaction = { radius: 0.2 };
const starts: RouteQuery['starts'] = [
  { id: 'near', position: [2, 0.005, 2], cost: 4, state: 'available' },
  { id: 'far', position: [-3, 0.005, 2], cost: 0, state: 'available' },
];
const flat: DistrictSource = {
  inputs: { pack: 'flat' },
  tiles: [
    { x: -1, z: 0 },
    { x: 0, z: 0 },
  ],
  anchors: starts,
  targets: [{ goal, interaction }],
  async withWindow(_window, use) {
    return use(physical);
  },
};
const query: RouteQuery = { starts, goal, interaction };

function verify(input: RouteQuery, result: RouteResult) {
  assert.equal(result.route.status, 'complete', JSON.stringify(result.diagnostics));
  assert.ok(result.plan);
  const [check] = prepareMotion(physical).execute([{ query: input, plan: result.plan }]);
  assert.equal(check.status, 'valid');
  assert.equal(result.route.cost, check.cost);
  return check;
}

test('regional search chooses among the current arrivals on every request and survives cancellation', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-search-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const directory = join(path, 'flat');
  await buildIndex(directory, flat);
  const first = await openIndex(directory, flat);
  const service = prepareRegional(flat, first, physical);
  t.after(() => service.close());
  const navigation: RouteQuery = {
    starts: [{ id: 'player', position: [-3.8, 0.005, 2], state: 'available', cost: 0 }],
    goal: [3.7, 0.005, 2],
  };
  assert.equal(verify(navigation, await service.solve(navigation)).arrival.id, 'player');
  const fieldGoal: RouteQuery = { ...navigation, interaction: { radius: 0.6 } };
  verify(fieldGoal, await service.solve(fieldGoal));
  const moved: RouteQuery = { ...query, starts: [{ ...starts[0], position: [-3.8, 0.005, 2] }] };
  assert.equal(verify(moved, await service.solve(moved)).arrival.id, 'near');
  const smaller: RouteQuery = { ...query, interaction: { radius: 0.1 } };
  verify(smaller, await service.solve(smaller));
  const events: RouteResult[] = [];
  const result = await service.solve(query, {
    onEvent(event) {
      if (event.type === 'candidate') events.push(event.result);
    },
  });
  assert.equal(verify(query, result).arrival.id, 'far');
  assert.ok(events.length);
  let previous = Infinity;
  for (const event of events) {
    const { cost } = verify(query, event);
    assert.ok(cost < previous);
    previous = cost;
  }
  const onlyNear: RouteQuery = { ...query, starts: [starts[0], { ...starts[1], state: 'locked' }] };
  const locked = await service.solve(onlyNear);
  assert.equal(verify(onlyNear, locked).arrival.id, 'near');
  const unavailable = await service.solve({ ...query, starts: [] });
  assert.equal(unavailable.reason, 'no-available-start');
  const missing = await service.solve({ ...query, goal: [600, 0, 1] });
  assert.match(missing.reason!, /^input-unavailable:/);
  const constrained = prepareRegional(flat, first, physical, { cacheBytes: 1 });
  t.after(() => constrained.close());
  const limited = await constrained.solve(query);
  assert.equal(limited.diagnostics.truncated, true);
  assert.equal(limited.reason, 'regional-cache-limit');
  const stop = new AbortController();
  await assert.rejects(
    service.solve(query, {
      signal: stop.signal,
      onEvent(event) {
        if (event.type === 'candidate') stop.abort();
      },
    }),
    { name: 'AbortError' },
  );
  const again = prepareRegional(flat, await openIndex(directory, flat), physical);
  t.after(() => again.close());
  verify(onlyNear, await again.solve(onlyNear));
  assert.equal(verify(query, await again.solve(query)).cost, previous);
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
      inputs: { geometry: 'cliff', height: String(height) },
      tiles: [-2, -1, 0, 1].map((x) => ({ x, z: 0 })),
      anchors,
      targets: [
        { goal: low, interaction },
        { goal: high, interaction },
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
            tiles: window.tiles,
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
  const solver = prepareRegional(standard, await openIndex(cliffs, standard), physical);
  t.after(() => solver.close());
  for (const [limits, reason] of [
    [{ maxRegions: 0 }, 'regional-coverage-limit'],
    [{ maxRegions: 1 }, 'regional-coverage-limit'],
    [{ maxExpanded: 0 }, 'search-limit'],
  ] as const) {
    const capped = prepareRegional(standard, await openIndex(cliffs, standard), physical, {
      ...limits,
      detourRegions: 0,
    });
    t.after(() => capped.close());
    const limited = await capped.solve(request(0));
    assert.equal(limited.reason, reason);
    assert.equal(limited.diagnostics.truncated, true);
  }
  const downhill = await solver.solve(request(0));
  assert.equal(downhill.route.status, 'complete', JSON.stringify(downhill.diagnostics));
  assert.ok(downhill.plan?.actions.some((a) => a.mode === 'drop' || a.mode === 'jump'));
  const alternative = await solver.solve({
    ...request(0),
    starts: [...request(0).starts, { ...anchors[1], cost: 100, state: 'available' }],
  });
  assert.equal(alternative.plan?.start, 'west');
  const uphill = await solver.solve(request(1));
  assert.equal(uphill.route.status, 'no-verified-route');
  await assert.rejects(openIndex(cliffs, upgraded), /binding/);
  await buildIndex(climb, upgraded);
  const after = prepareRegional(upgraded, await openIndex(climb, upgraded), physical);
  t.after(() => after.close());
  const reverse = await after.solve(request(1));
  assert.equal(reverse.route.status, 'complete', JSON.stringify(reverse.diagnostics));
  assert.ok(reverse.plan?.actions.some((a) => a.mode === 'jump'));
});
