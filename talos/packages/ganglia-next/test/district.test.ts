import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { indexDirectory } from '#@/src/indexed/directory.ts';
import { buildIndex, openIndex, type DistrictSource } from '#@/src/indexed/store.ts';
import { nativeLibrary, nativeInput } from '#@/src/kernel/binary.ts';
import type { Vec3 } from '#@/src/kernel/types.ts';
import { physical, step } from '#@/test/scene.ts';

const origin: Vec3 = [-3, 0.005, 2],
  goal: Vec3 = [3, 0.005, 2];
function source(): DistrictSource {
  return {
    binding: 'flat',
    tiles: [
      { x: -1, z: 0 },
      { x: 0, z: 0 },
    ],
    anchors: [{ id: 'origin', position: origin, kind: 'teleport', level: 'flat' }],
    targets: [{ id: 'mark', level: 'flat', goal, interaction: { radius: 0.25 } }],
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
  const changed = { ...world, binding: 'higher-jump' };
  await assert.rejects(openIndex(directory, changed), /binding/);
  await assert.rejects(openIndex(directory, world, 'approach-speed'), /binding/);
  const other = {
    ...world,
    targets: [{ id: 'mark', level: 'flat', goal, interaction: { radius: 0.5 } }],
  };
  await assert.rejects(openIndex(directory, other), /binding/);
  await writeFile(join(directory, 'blocks', '-1,0.json.zst'), Buffer.from('broken'));
  await assert.rejects(map.load({ x: -1, z: 0 }), /Corrupt/);
  await rm(join(directory, 'blocks', '-1,0.json.zst'));
  await assert.rejects(openIndex(directory, world), /Missing region/);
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

test('a one-way step stays directed until the ascent limit changes', async () => {
  async function directions(stepUp: number) {
    const input = step(0.4);
    input.movement = { ...input.movement, stepUp, stepDown: 0.5 };
    const builder = new (nativeLibrary().library.DistrictBuilder)();
    const { data } = await builder.compile(
      ...nativeInput(input, {
        core: { min: [-2, -2], max: [2, 2] },
        arrivals: [
          { id: 'low', position: [-1, 0.005, 0] },
          { id: 'high', position: [1, 0.405, 0] },
        ],
        marks: [],
      }),
    );
    const map: {
      entrances: { contact: { Attached: number } }[];
      outgoing: { to: number; choice: unknown }[][];
    } = JSON.parse(data.toString());
    const [low, high] = map.entrances.map((e) => e.contact.Attached);
    function reaches(a: number, b: number) {
      const seen = new Set([a]);
      for (const i of seen)
        for (const link of map.outgoing[i]) if (link.choice === 'Walk') seen.add(link.to);
      return seen.has(b);
    }
    return { ascent: reaches(low, high), descent: reaches(high, low) };
  }
  assert.deepEqual(await directions(0.3), { ascent: false, descent: true });
  assert.deepEqual(await directions(0.5), { ascent: true, descent: true });
});

test('benchmark discovers a matching index under a different physics key and separates rules', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-lookup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const world = source();
  const legacy = join(root, 'a'.repeat(64));
  const destination = await indexDirectory(root, world, 'standard');
  await buildIndex(legacy, world);
  assert.equal(await indexDirectory(root, world, 'standard'), legacy);
  await buildIndex(destination, world);
  assert.equal(await indexDirectory(root, world, 'standard'), destination);
  await rm(join(destination, 'blocks', '-1,0.json.zst'));
  assert.equal(await indexDirectory(root, world, 'standard'), legacy);
  await assert.rejects(openIndex(destination, world), /Missing region/);
  const duplicate = join(root, 'b'.repeat(64));
  await buildIndex(duplicate, world);
  await assert.rejects(indexDirectory(root, world, 'standard'), /Ambiguous.*--index/);
  const other = await indexDirectory(root, world, 'approach-speed');
  assert.notEqual(other, legacy);
  assert.notEqual(other, destination);
  await buildIndex(other, world, { rules: 'approach-speed' });
  assert.equal(await indexDirectory(root, world, 'approach-speed'), other);
});
