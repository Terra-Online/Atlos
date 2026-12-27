import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildIndex, openIndex, type DistrictSource } from '#@/bench/regions/index.ts';
import type { Vec3 } from '#@/src/geometry.ts';
import { physical } from '#@/test/fixtures/v2-scene.ts';

const origin: Vec3 = [-3, 0.005, 2],
  goal: Vec3 = [3, 0.005, 2];
function source(): DistrictSource {
  return {
    inputs: { scene: 'flat', pack: 'fixture', movement: 'base' },
    tiles: [
      { x: -1, z: 0 },
      { x: 0, z: 0 },
    ],
    anchors: [{ id: 'origin', position: origin }],
    targets: [{ goal, interaction: { radius: 0.25 } }],
    async withWindow(window, use) {
      assert.deepEqual(window.tiles, [
        { x: -1, z: 0 },
        { x: 0, z: 0 },
      ]);
      return use(physical);
    },
  };
}

test('adjacent districts share their boundary, load after restart and reject stale input', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-region-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const directory = join(path, 'flat'),
    world = source();
  const stats = await buildIndex(directory, world);
  assert.equal(stats.regions.length, 2);
  assert.ok(stats.regions.every((r) => r.nodes > 1 && r.links > 0 && r.seams > 0));
  const map = await openIndex(directory, world);
  const first = await map.load({ x: -1, z: 0 });
  function ports(data: Buffer) {
    const { nodes, seams }: { nodes: Vec3[]; seams: number[] } = JSON.parse(data.toString());
    return new Set(seams.map((i) => JSON.stringify(nodes[i])));
  }
  const east = ports(await map.load({ x: 0, z: 0 }));
  assert.ok([...ports(first)].some((p) => east.has(p)));
  const changed = { ...world, inputs: { ...world.inputs, movement: 'higher-jump' } };
  await assert.rejects(openIndex(directory, changed), /binding/);
  await assert.rejects(openIndex(directory, world, 'approach-speed'), /binding/);
  const other = { ...world, targets: [{ goal, interaction: { radius: 0.5 } }] };
  await assert.rejects(openIndex(directory, other), /binding/);
  await writeFile(join(directory, '-1,0.json.zst'), Buffer.from('broken'));
  await assert.rejects(map.load({ x: -1, z: 0 }), /Corrupt/);
});

test('a long launcher crossing the district boundary loads the full directed flight', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-launch-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const world: DistrictSource = {
    ...source(),
    tiles: [-2, -1, 0, 1].map((x) => ({ x, z: 0 })),
    crossings: [
      [
        [-40, 0, 5],
        [40, 8, 5],
      ],
    ],
    async withWindow(window, use) {
      assert.deepEqual(
        window.tiles.map((t) => t.x),
        [-2, -1, 0, 1],
      );
      return use(physical);
    },
  };
  await buildIndex(join(path, 'launch'), world);
});

test('interruption leaves no readable partial map', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'ganglia-interrupted-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const controller = new AbortController();
  const directory = join(path, 'flat'),
    world = source();
  await assert.rejects(
    buildIndex(directory, world, {
      signal: controller.signal,
      onRegion() {
        controller.abort();
      },
    }),
    { name: 'AbortError' },
  );
  await assert.rejects(openIndex(directory, world), { code: 'ENOENT' });
});
