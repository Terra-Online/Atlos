import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIndex, openIndex, type DistrictSource } from '#@/bench/regions/index.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { prepareMotion } from '#@/src/model/native.ts';
import type { RouteQuery } from '#@/src/solver/contract.ts';
import { prepareRegional } from '#@/src/solver/regions/solver.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

test('repair finds an unsampled jump only when the entire crossing can be executed', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'ganglia-repair-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const floor = (a: number, b: number): Vec3[] => [
    [a, 0, 1],
    [a, 0, 3],
    [b, 0, 3],
    [b, 0, 1],
  ];
  for (const gap of [6.9, 9]) {
    const surfaces = [
      { id: 'left', vertices: floor(2, 6) },
      { id: 'right', vertices: floor(6 + gap, 10 + gap) },
    ];
    const triangles = surfaces.flatMap(({ vertices: [a, b, c, d] }) => [a, b, c, a, c, d]);
    const scene = {
      ...physical,
      ground: { ...physical.ground, surfaces },
      collision: { positions: triangles.flat(), indices: triangles.map((_, i) => i) },
    };
    const starts: RouteQuery['starts'] = [
      { id: 'left', position: [3, 0, 2], cost: 0, state: 'available' },
    ];
    const target = { goal: [9 + gap, 0, 2] as Vec3, interaction: { radius: 0.2 } };
    const query = { starts, ...target };
    const world: DistrictSource = {
      inputs: { gap: String(gap) },
      tiles: [{ x: 0, z: 0 }],
      anchors: starts,
      targets: [target],
      async withWindow(_window, use) {
        return use(scene);
      },
    };
    const folder = join(base, String(gap));
    await buildIndex(folder, world);
    const index = await openIndex(folder, world);
    const sparse = prepareRegional(world, index, scene, { repairPatches: 0 });
    const solver = prepareRegional(world, index, scene);
    t.after(() => Promise.all([sparse.close(), solver.close()]).then(() => {}));
    assert.equal((await sparse.solve(query)).reason, 'regional-connectivity');
    const result = await solver.solve(query);
    if (gap === 9) {
      assert.equal(result.route.status, 'no-verified-route');
      continue;
    }
    assert.equal(result.route.status, 'complete', JSON.stringify(result.diagnostics));
    assert.ok(result.plan);
    assert.ok(result.plan.actions.some((action) => action.mode === 'jump'));
    const [replay] = prepareMotion(scene).execute([{ query, plan: result.plan }]);
    assert.equal(replay.status, 'valid');
    assert.equal(replay.cost, result.route.cost);
  }
});
