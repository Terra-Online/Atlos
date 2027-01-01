import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { clean } from '3d-data-builder/ganglia/cache';
import { pc164 as source } from '3d-data-builder/ganglia/client';
import { prepare, preview, travelPoints, type Producer } from '3d-data-builder/ganglia/prepare';
import { openWorld } from '3d-data-builder/ganglia/world';

import { installed, makePhysics } from './installed.ts';
import { build } from './legacy.ts';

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

async function cold(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-cold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'clients'));
  const identity = 'c'.repeat(64);
  await writeFile(
    join(root, 'clients', identity + '.json'),
    JSON.stringify({
      version: '1.6.4',
      source,
      identity,
      platform: 'PC',
      stamp: 'stub',
      config: 'unavailable',
    }),
  );
  const scene = 'map01',
    level = 'map01_lv001';
  const rules = { source: { ...source, path: 'template' } };
  const producer: Producer = {
    compatibility: 'fixture-1',
    async open() {
      return {
        async travel() {
          return {
            source,
            points: [{ id: 'start', level, scene, kind: 'teleport', position: [0, 0, 0] }],
          };
        },
        async interactions() {
          return {
            source,
            scene,
            points: [
              {
                id: 'goal',
                level,
                baseTemplate: 'int_trchest_common',
                template: 'chest',
                templatePath: 'template',
                source: 'test',
                position: [3, 0, 0],
                rules,
                navigationUnresolved: [],
                navigationGoal: {
                  ...rules,
                  model: 'normal-trigger-probe-v1',
                  position: [1, 0, 0],
                  interaction: { radius: 1 },
                },
              },
            ],
          };
        },
        async check() {},
        async physics(dir) {
          await makePhysics(dir);
        },
      };
    },
  };
  return { root, game: identity, scene, producer };
}

test('prepare from a minimal extractor and open the snapshot offline', async (t) => {
  const input = await cold(t);
  input.producer.compatibility = 'pc164-v1';
  const built: string[] = [];
  const request = { ...input, jobs: 2, onBuild: (name: string) => built.push(name) };
  assert.deepEqual(
    (await preview(request)).stages.map((s) => s.hit),
    [false, false],
  );
  const travel = await travelPoints(input);
  assert.equal(travel.points[0].id, 'start');
  const r = await prepare(request);
  r.release();
  assert.deepEqual(built.sort(), ['catalog', 'physics']);
  const cached = await prepare({
    ...request,
    jobs: 1,
    refresh: true,
    producer: {
      ...input.producer,
      open: async () => {
        throw Error('offline');
      },
    },
  });
  try {
    assert.equal(cached.report.extractor, r.report.extractor);
    assert.ok(cached.report.stages.every((s) => s.hit));
    const world = await openWorld({ scene: input.scene, snapshot: cached.snapshot });
    try {
      assert.equal(world.catalog?.catalog.targets[0].id, 'map01/map01_lv001/goal');
      assert.deepEqual(world.catalog?.catalog.targets[0].goal, [1, 0, 0]);
      assert.equal(world.catalog?.catalog.anchors[0].id, 'start');
      await world.withWindow({ min: [0, 0], max: [1, 1] }, (p) =>
        assert.equal(p.movement.model.gravity, 10),
      );
    } finally {
      await world.close();
    }
  } finally {
    cached.release();
  }
});

test('a foreign travel source prevents publication even when the interaction export is unavailable', async (t) => {
  const input = await cold(t);
  const { open } = input.producer;
  input.producer.open = async (...args) => ({
    ...(await open(...args)),
    async travel() {
      return { source: { ...source, buildGuid: 'different' }, points: [] };
    },
    async interactions() {
      throw Error('unavailable interactions');
    },
  });
  await assert.rejects(prepare(input), /Travel source mismatch/);
});

test('a combined export with foreign anchors cannot replace a selected snapshot', async (t) => {
  const input = await cold(t);
  const ready = await prepare(input);
  ready.release();
  const producer: Producer = {
    compatibility: 'fixture-2',
    async open(...args) {
      const reader = await input.producer.open(...args);
      return {
        ...reader,
        async catalog() {
          return {
            travel: { source: { ...source, buildGuid: 'foreign' }, points: [] },
            interactions: await reader.interactions(),
          };
        },
      };
    },
  };
  await assert.rejects(prepare({ ...input, producer, refresh: true }), /Travel source mismatch/);
  const current = await prepare({ ...input, readyOnly: true });
  try {
    assert.equal(current.snapshot.catalog.key, ready.snapshot.catalog.key);
  } finally {
    current.release();
  }
});

test('a failed cold build keeps completed steps, and a late first selection cannot displace a refresh', async (t) => {
  const input = await cold(t);
  const { open } = input.producer;
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const initial = prepare({
    ...input,
    producer: {
      ...input.producer,
      async open(...args) {
        return {
          ...(await open(...args)),
          async physics(dir) {
            start.resolve();
            await finish.promise;
            await makePhysics(dir);
          },
        };
      },
    },
  });
  await start.promise;
  const fresh = await prepare({
    ...input,
    refresh: true,
    producer: { ...input.producer, compatibility: 'fixture-2' },
  });
  fresh.release();
  finish.resolve();
  await assert.rejects(initial, /selection changed/i);
  const r = await prepare(input);
  assert.equal(r.snapshot.physics.key, fresh.snapshot.physics.key);
  r.release();
});

test('missing stages resume from the published sibling after a failed first attempt', async (t) => {
  const input = await cold(t);
  let fail = true;
  const { open } = input.producer;
  const request = {
    ...input,
    producer: {
      ...input.producer,
      async open(...args: Parameters<typeof open>) {
        return {
          ...(await open(...args)),
          async physics(dir: string) {
            if (fail) throw Error('source changed');
            await makePhysics(dir);
          },
        };
      },
    },
  };
  await assert.rejects(prepare(request), /source changed/);
  fail = false;
  const r = await prepare(request);
  r.release();
  assert.deepEqual(
    r.report.stages.map((s) => s.hit),
    [true, false],
  );
});

test('opening a managed scene never extracts a missing world or silently substitutes another progression', async (t) => {
  const { request } = await installed(t);
  await assert.rejects(prepare({ ...request, readyOnly: true }), /prepare-world/);
  const base = await prepare(request);
  const before = base.snapshot.physics;
  base.release();
  const enabled = { ...request, progression: 'fully-enabled' as const };
  const intent = await preview(enabled);
  assert.ok(intent.additionalBytes > 0);
  assert.ok(intent.additionalBytes < 1024 ** 3);
  await assert.rejects(prepare({ ...enabled, readyOnly: true }), /fully-enabled/);
  const current = await prepare({ ...request, readyOnly: true });
  try {
    assert.deepEqual(current.snapshot.physics, before);
  } finally {
    current.release();
  }
});
