import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';

import { artifact, Store } from '3d-data-builder';
import { pc164 as source } from '@atlos/endfield-install/layout';
import { clean, open, prepare, preview } from '@atlos/world-data';
import { encodeGeometryTable } from '@atlos/world-format/geometry-table';
import { CORE_PATHS, PACKAGE_FORMAT, PACKAGE_VERSION } from '@atlos/world-format/manifest';
import { encodeArchive } from '@mary-ext/czar';

import { installed } from './installed.ts';

// The tiny synthetic catalog does not need a full PC installation's disk reserve.
process.env.GANGLIA_RESERVE_GIB = '0';

async function catalog(root: string, scene = 'map01') {
  const release = 'ac6f4a280111ad73';
  const dir = join(root, 'source', release);
  const path = 'packages/map01/';
  await mkdir(join(dir, path), { recursive: true });
  const generation = 'a'.repeat(16);
  const json = (data: unknown) => Buffer.from(JSON.stringify(data));
  const manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    generation,
    source,
    scene: { id: 'map01' },
    subset: null,
    archives: [{ name: 'core.czar', role: 'core' }],
    levels: [{ id: 'map01_lv001', instances: 1 }],
    states: {
      categories: [],
      controls: [],
      missions: [],
      mainStory: [],
      conditionalSets: [],
      groups: [],
      streamAreas: null,
    },
  };
  const core = encodeArchive([
    { path: CORE_PATHS.manifest, data: zstdCompressSync(json(manifest)) },
    { path: CORE_PATHS.materials, data: zstdCompressSync(json({ entries: [] })) },
    { path: CORE_PATHS.geometries, data: zstdCompressSync(encodeGeometryTable([])) },
  ]);
  await writeFile(join(dir, path, 'core.czar'), core);
  await writeFile(
    join(dir, 'index.json'),
    json({
      version: 1,
      format: 'oem-noclip',
      release,
      source,
      packages: { map01: { path, generation, version: PACKAGE_VERSION } },
      pointIndex: { '1': 'VL_1' },
      pointScenes: { '1': scene },
      files: { VL_1: 'partition.json' },
    }),
  );
  await writeFile(
    join(dir, 'partition.json'),
    json({
      release,
      version: 1,
      controls: [],
      missions: [],
      labels: {},
      points: [
        {
          id: '1',
          scene: 'map01',
          region: 'Valley_4',
          subregion: 'VL_1',
          level: 'map01_lv001',
          position: [0, 1, 2],
          tier: 0,
          condition: null,
          presets: [{ id: 'default', label: 'Default', picks: {}, satisfies: true }],
          locks: [],
          drivers: [],
          unknown: [],
          source: { path: 'test', kind: 'interactives', createState: 0 },
        },
      ],
    }),
  );
  return dir;
}

test('a bad replacement is rejected before it can break an offline selection', async (t) => {
  const { root, game } = await installed(t);
  const req = { root, game, target: 'catalog' as const, from: await catalog(root) };
  const first = await prepare(req);
  await catalog(root, 'map02');
  await assert.rejects(prepare(req), /scene/i);
  await rm(req.from, { recursive: true });
  const current = await open({ root, game, target: 'catalog', deep: true });
  try {
    assert.equal(current.content, first.content);
  } finally {
    current.release();
  }
});

test('each product can clean its own old data without discarding another closed product', async (t) => {
  const { root, game, client } = await installed(t);
  const other = new Store(root, { owner: 'other' });
  const snapshot = artifact({
    name: 'snapshot',
    version: 1,
    budget: 1024,
    inputs: { client },
    run: (_, out) => writeFile(join(out, 'scene.txt'), 'map01'),
  });
  const load = () => other.use(async (s) => (await s.build({ snapshot })).snapshot);
  const foreign = await load();
  const from = await catalog(root);
  const req = { root, game, target: 'catalog' as const, from };
  const first = await prepare(req);
  assert.equal((await preview(req)).stages[0].status, 'hit');
  const file = join(from, 'partition.json');
  const contents = await readFile(file, 'utf8');
  await writeFile(file, contents.replace('[0,1,2]', '[3,4,5]'));
  const second = await prepare(req);
  assert.notEqual(first.key, second.key);
  await rm(from, { recursive: true });
  assert.deepEqual((await other.clean({ key: second.key, apply: true })).objects, []);
  const world = await open({ root, game, target: 'catalog', deep: true });
  try {
    assert.equal(world.content, second.content);
    await assert.rejects(clean({ root, apply: true }), /in use/i);
  } finally {
    world.release();
  }
  assert.equal((await clean({ root, key: foreign.key, apply: true })).objects.length, 0);
  const plan = await clean({ root });
  assert.deepEqual(
    plan.objects.map((o) => o.key),
    [first.key],
  );
  assert.deepEqual(
    plan.protectedItems.map((o) => o.key),
    [second.key],
  );
  const removed = await clean({ root, apply: true });
  assert.deepEqual(
    removed.objects.map((o) => o.key),
    [first.key],
  );
  await assert.rejects(open({ root, key: first.key }), /missing/i);
  assert.equal((await load()).hit, true);
});

async function selectedPreview(root: string, client: string) {
  const dir = await catalog(root);
  const source = artifact({
    name: 'preview',
    version: 1,
    budget: 2 * 1024 ** 2,
    inputs: { client, scenes: ['map01'] },
    async run(_, out) {
      const release = join(out, 'releases', 'ac6f4a280111ad73');
      await mkdir(release, { recursive: true });
      await writeFile(join(release, 'index.json'), await readFile(join(dir, 'index.json')));
      await writeFile(join(release, 'textures.czar'), Buffer.alloc(1024 ** 2 + 1));
    },
  });
  const store = new Store(root, { owner: 'world-data' });
  return store.use(async (s) => (await s.build({ source })).source);
}

test('an explicit scene projection has its own release even for a single-scene input', async (t) => {
  const { root, game, client } = await installed(t);
  const { key } = await selectedPreview(root, client);
  const req = { root, game, target: 'delivery' as const, inputKey: key };
  const preserved = await preview(req);
  const projected = await preview({ ...req, scenes: ['map01'] });
  assert.notEqual(preserved.stages[0].key, projected.stages[0].key);
});

test('delivery rejects a same-size archive replacement before using the preview', async (t) => {
  const { root, game, client } = await installed(t);
  const { key, directory } = await selectedPreview(root, client);
  await writeFile(
    join(directory, 'releases', 'ac6f4a280111ad73', 'textures.czar'),
    Buffer.alloc(1024 ** 2 + 1, 1),
  );
  await assert.rejects(
    preview({ root, game, target: 'delivery', inputKey: key }),
    /damaged.*textures.czar/i,
  );
});

test('opening a materialized delivery verifies its shards even when the byte counts match', async (t) => {
  const { root, client } = await installed(t);
  const delivery = artifact({
    name: 'delivery',
    version: 1,
    budget: 2 * 1024 ** 2,
    inputs: { client, scenes: ['map01'] },
    async run(_, out) {
      const dir = join(out, 'delivery/public/Valley_4/v1');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'index.json'), '{}');
      await writeFile(join(dir, '0.bin'), Buffer.alloc(1024 ** 2 + 1));
    },
  });
  const store = new Store(root, { owner: 'world-data' });
  const d = await store.use(async (s) => (await s.build({ delivery })).delivery);
  await writeFile(
    join(d.directory, 'delivery/public/Valley_4/v1/0.bin'),
    Buffer.alloc(1024 ** 2 + 1, 2),
  );
  await assert.rejects(
    open({ root, key: d.key }).then((r) => r.release()),
    /damaged.*0.bin/i,
  );
});
