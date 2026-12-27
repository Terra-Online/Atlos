import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIndex, openIndex, type DistrictSource } from '#@/bench/regions/index.ts';
import type { Surface } from '#@/src/geometry.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import { prepareRegional } from '#@/src/solver/regions/solver.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

test('a detour may leave the common district of the origin and goal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-detour-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const starts: RouteQuery['starts'] = [
    { id: 'west', position: [50, 0.005, 52], state: 'available', cost: 0 },
  ];
  const query: RouteQuery = { starts, goal: [78, 0.005, 52], interaction: { radius: 0.25 } };
  // A U-shaped balcony connects 244 m beyond the southern boundary.
  // No district or direct jump can cover both arms at their northern ends.
  const road: Surface[] = [];
  function square(x: number, z: number) {
    road.push({
      id: String(road.length),
      vertices: [
        [x - 2, 0, z - 2],
        [x - 2, 0, z + 2],
        [x + 2, 0, z + 2],
        [x + 2, 0, z - 2],
      ],
    });
  }
  for (let z = -244; z <= 52; z += 4) {
    square(50, z);
    square(78, z);
  }
  for (let x = 54; x < 78; x += 4) square(x, -244);
  const world: DistrictSource = {
    inputs: { scene: 'balcony' },
    anchors: starts,
    targets: [{ goal: query.goal, interaction: query.interaction! }],
    tiles: [1, 2].flatMap((x) => [-7, -6, -5, -4, -3, -2, -1, 0, 1].map((z) => ({ x, z }))),
    async withWindow(window, use) {
      const surfaces = road.filter(
        (s) => s.vertices[0][2] < window.max[1] && s.vertices[1][2] > window.min[1],
      );
      const triangles = surfaces.flatMap(({ vertices: [a, b, c, d] }) => [a, b, c, a, c, d]);
      return use({
        ...physical,
        ground: {
          ...physical.ground,
          surfaces,
          tiles: window.tiles,
          build: { bounds: window, cellSize: 0.15, tileCells: 256, cellHeight: 0.01 },
        },
        collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
      });
    },
  };
  const path = join(root, 'index');
  await buildIndex(path, world);
  const index = await openIndex(path, world);
  const direct = prepareRegional(world, index, physical, { detourRegions: 0 });
  t.after(() => direct.close());
  assert.equal((await direct.solve(query)).route.status, 'no-verified-route');
  const expanded = prepareRegional(world, index, physical);
  t.after(() => expanded.close());
  const result = await expanded.solve(query);
  assert.equal(result.route.status, 'complete', JSON.stringify(result.diagnostics));
  assert.ok(result.route.points.some((p) => p[2] < -238));
});
