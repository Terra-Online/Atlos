import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MissingBlock, openSceneLoader } from '3d-data-builder/ganglia/loader';
import { verifyBlocks } from '3d-data-builder/ganglia/prepare';
import { writeScenePack } from '3d-data-builder/ganglia/scene-pack';

const source = { buildGuid: 'client', contentHash: 'content' };
const header = {
  scene: 'plain',
  source,
  selection: {},
  settings: {
    cellSize: 0.15,
    cellHeight: 0.05,
    tileCells: 256,
    stepUp: 0.4,
    stepDown: 0.6,
    maxSlope: 46,
    profile: { radius: 0.35, height: 1.66 },
  },
};

test('a missing tile or damaged block is never an empty terrain result', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ganglia-window-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeScenePack(dir, header, async (append) =>
    append({ positions: [], indices: [], records: [], coverage: {}, exclusions: [] }, [
      { x: 0, z: 0, surfaces: [] },
    ]),
  );
  await verifyBlocks(dir);
  const window = { min: [0, 0] as [number, number], max: [1, 1] as [number, number] };
  await assert.rejects(
    openSceneLoader(dir, 'plain', { ...source, contentHash: 'other' }, 1024 ** 2),
    /source mismatch/,
  );
  const empty = await openSceneLoader(dir, 'plain', source, 1024 ** 2);
  try {
    assert.deepEqual(await empty.withGround(window, undefined, (s) => s.ground.surfaces), []);
    await assert.rejects(
      empty.withGround(window, AbortSignal.abort(), () => {}),
      { name: 'AbortError' },
    );
  } finally {
    await empty.close();
  }
  const small = await openSceneLoader(dir, 'plain', source, 1);
  try {
    await assert.rejects(
      small.withWindow(window, undefined, () => {}),
      /memory budget/,
    );
  } finally {
    await small.close();
  }
  const loader = await openSceneLoader(dir, 'plain', source, 1024 ** 2);
  try {
    assert.throws(
      () => loader.describe({ min: [-1, 0], max: [1, 1] }),
      /Missing physical pack coverage/,
    );
    const { length } = loader.manifest.tiles['0,0'];
    await writeFile(join(dir, 'ground.bin'), Buffer.alloc(length));
    await assert.rejects(verifyBlocks(dir), /digest mismatch/);
    await assert.rejects(
      loader.withGround({ min: [0, 0], max: [1, 1] }, undefined, () => {}),
      MissingBlock,
    );
  } finally {
    await loader.close();
  }
});

test('overlapping sparse windows reuse a verified block and select independent meshes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ganglia-corridor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeScenePack(dir, header, async (append) =>
    append(
      {
        positions: [1, 0, 1, 2, 0, 1, 1, 0, 2, 50, 0, 1, 51, 0, 1, 50, 0, 2],
        indices: [0, 2, 1, 3, 5, 4],
        records: [
          { id: 1, first: 0, count: 1, bounds: { min: [1, 0, 1], max: [2, 0, 2] } },
          { id: 2, first: 1, count: 1, bounds: { min: [50, 0, 1], max: [51, 0, 2] } },
        ],
        coverage: {},
        exclusions: [],
      },
      [0, 1].map((x) => ({ x, z: 0, surfaces: [] })),
    ),
  );
  const loader = await openSceneLoader(dir, header.scene, source, 1024 ** 2);
  t.after(() => loader.close());
  const read = (x: number) =>
    loader.withWindow(
      { min: [0, 0], max: [76, 38], tiles: [{ x, z: 0 }] },
      undefined,
      ({ collision }) => collision,
      'collision',
    );
  const west = await read(0);
  const { collisionReads, reads } = loader.stats();
  assert.equal(reads, collisionReads);
  west.indices.fill(0);
  west.records[0].bounds.min[0] = 50;
  west.records[0].bounds.max[0] = 51;
  const east = await read(1);
  assert.deepEqual(
    east.records.map((r) => r.id),
    [2],
  );
  assert.deepEqual([...east.indices], [0, 2, 1]);
  const again = await read(0);
  assert.deepEqual(
    again.records.map((r) => r.id),
    [1],
  );
  assert.deepEqual([...again.indices], [0, 2, 1]);
  assert.equal(loader.stats().collisionReads, collisionReads);
});

test('deferring navigation preserves the memory admission of a complete replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ganglia-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vertices: [number, number, number][] = [
    [1, 0, 1],
    [2, 0, 1],
    [1, 0, 2],
  ];
  await writeScenePack(dir, header, (append) =>
    append(
      {
        positions: vertices.flat(),
        indices: [0, 2, 1],
        records: [{ id: 1, first: 0, count: 1, bounds: { min: [1, 0, 1], max: [2, 0, 2] } }],
        coverage: {},
        exclusions: [],
      },
      [
        {
          x: 0,
          z: 0,
          surfaces: Array.from({ length: 128 }, (_, i) => ({ id: String(i), vertices })),
        },
      ],
    ),
  );
  const loader = await openSceneLoader(dir, header.scene, source, 4096);
  t.after(() => loader.close());
  const window = {
    min: [0, 0] as [number, number],
    max: [38.4, 38.4] as [number, number],
    tiles: [{ x: 0, z: 0 }],
  };
  for (const layer of ['all', 'collision'] as const)
    await assert.rejects(
      loader.withWindow(window, undefined, () => {}, layer),
      /memory budget/,
    );
});
