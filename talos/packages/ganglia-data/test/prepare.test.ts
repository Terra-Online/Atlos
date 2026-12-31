import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { build, clean } from '#@/src/cache.ts';
import { pc164 as source } from '#@/src/client.ts';
import { prepare, preview } from '#@/src/prepare.ts';
import { writeScenePack } from '#@/src/scene-pack.ts';

async function installed(
  t: TestContext,
  missing?: 'supports' | 'motion' | 'transfers' | 'gravity',
) {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-installed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = 'a'.repeat(64),
    scene = 'map01';
  await mkdir(join(root, 'clients'));
  await writeFile(
    join(root, 'clients', client + '.json'),
    JSON.stringify({
      version: '1.6.4',
      platform: 'PC',
      identity: client,
      source,
      stamp: 'offline',
      config: join(root, 'removed'),
    }),
  );
  const inputs = {
    client,
    source,
    scene,
    extractor: 'b'.repeat(64),
    node: 'v26.0.0',
    recipe: ['old'],
  };
  const catalog = await build(root, { kind: 'catalog', inputs, budget: 1024 }, (dir) =>
    writeFile(
      join(dir, 'catalog.json'),
      JSON.stringify({
        catalog: {
          scene,
          source,
          anchors: [{ id: 'start', scene, level: 'level', kind: 'teleport', position: [0, 0, 0] }],
          targets: [{ id: 'goal', level: 'level', goal: [1, 0, 0], interaction: { radius: 1 } }],
          moving: missing === 'motion' ? [{}] : [],
        },
        excluded: {},
      }),
    ),
  );
  const physics = await build(
    root,
    {
      kind: 'physics',
      inputs: { ...inputs, navigationMask: 1177, states: [0, 1, 4, 5, 8, 11] },
      budget: 1024,
    },
    async (dir) => {
      const profile = { radius: 0.35, height: 1.66 };
      await writeFile(
        join(dir, 'facts.json'),
        JSON.stringify({
          scene,
          source,
          options: { profile, walls: [] },
          staticSupports: Array.from({ length: 102 }, (_, id) => ({ id: String(id), indices: [] })),
          devices: {
            movingSupports: Array(missing === 'supports' ? 0 : 110).fill(
              missing === 'transfers' ? {} : { transfers: [] },
            ),
            devices: [],
            ropes: [],
          },
          motion: {
            model: {
              gravity: missing === 'gravity' ? undefined : 10,
              fallingGravity: 10,
              maxJumpHeight: 2,
              maxFallingSpeed: 20,
              apexTime: 0.2,
              maxHorizontalSpeed: 5,
              startHorizontalSpeed: 5,
              airAcceleration: 10,
              airDeceleration: 10,
              airOverspeedDeceleration: 5,
            },
            maxSlope: 46,
            runAirSpeed: 5,
            stepUp: 0.3,
            stepDown: 0.3,
          },
          locomotion: {
            speed: 5,
            sprintSpeed: 7,
            sprintAcceleration: 10,
            stamina: { initial: 10, capacity: 10, recoveryRate: 1, recoveryDelay: 1, reserve: 0 },
          },
        }),
      );
      await writeScenePack(
        dir,
        {
          scene,
          source,
          selection: { sceneStates: [0, 1, 4, 5, 8, 11] },
          settings: {
            cellSize: 0.15,
            cellHeight: 0.05,
            tileCells: 256,
            stepUp: 0.4,
            stepDown: 0.6,
            maxSlope: 46,
            profile,
          },
        },
        async (append) =>
          append({ positions: [], indices: [], records: [], coverage: {}, exclusions: [] }, [
            { x: 0, z: 0, surfaces: [] },
          ]),
      );
    },
  );
  return { request: { root, game: '1.6.4', scene }, catalog, physics, inputs };
}

test('a unique existing world is usable offline and stays selected across producer changes', async (t) => {
  const { request, catalog, physics, inputs } = await installed(t);
  assert.equal((await preview(request)).additionalBytes, 0);
  const ready = await prepare(request);
  try {
    assert.equal(ready.snapshot.physics.key, physics.key);
    assert.equal(ready.report.extractor, inputs.extractor);
  } finally {
    ready.release();
  }
  await build(
    request.root,
    { kind: 'catalog', inputs: { ...inputs, node: 'v26.1.0' }, budget: 1024 },
    (dir) => writeFile(join(dir, 'catalog.json'), '{}'),
  );
  const again = await prepare(request);
  try {
    assert.equal(again.snapshot.catalog.key, catalog.key);
  } finally {
    again.release();
  }
});

test('extra files do not hide reusable artifacts or become eligible for deletion', async (t) => {
  const { request, catalog, physics } = await installed(t);
  for (const stage of [catalog, physics])
    await writeFile(join(stage.directory, '.DS_Store'), 'foreign');
  assert.equal((await preview(request)).additionalBytes, 0);
  assert.equal((await clean(request.root, true, physics.key)).objects.length, 0);
  const ready = await prepare(request);
  try {
    assert.equal(ready.snapshot.physics.key, physics.key);
  } finally {
    ready.release();
  }
});

test('refresh previews producer work, and a failed refresh leaves the selected pair protected', async (t) => {
  const { request, catalog, physics } = await installed(t);
  (await prepare(request)).release();
  const refresh = { ...request, refresh: true };
  assert.ok((await preview(refresh)).additionalBytes > 0);
  await assert.rejects(prepare(refresh), /removed|installation/);
  const cleanup = await clean(request.root, true);
  assert.equal(cleanup.objects.length, 0);
  assert.equal(cleanup.protectedItems.length, 2);
  const again = await prepare(request);
  try {
    assert.equal(again.snapshot.physics.key, physics.key);
  } finally {
    again.release();
  }
  await writeFile(join(catalog.directory, 'catalog.json'), 'broken');
  await assert.rejects(prepare(request), /Damaged/);
  assert.equal((await clean(request.root, true, catalog.key)).objects.length, 1);
  await assert.rejects(prepare(request), /--refresh/);
});

test('cannot select a world with mismatched physical support coverage, even with a valid receipt', async (t) => {
  const { request } = await installed(t, 'supports');
  await assert.rejects(preview(request), /support coverage.*--refresh/i);
  await assert.rejects(prepare(request), /support coverage.*--refresh/i);
  assert.equal((await clean(request.root, false)).protectedItems.length, 0);
});

test('incomplete movement facts or moving targets cannot become the selected world', async (t) => {
  for (const field of ['motion', 'transfers', 'gravity'] as const) {
    const { request } = await installed(t, field);
    await assert.rejects(prepare(request), new RegExp(field + '.*--refresh', 'is'));
    assert.equal((await clean(request.root, false)).protectedItems.length, 0);
  }
});
