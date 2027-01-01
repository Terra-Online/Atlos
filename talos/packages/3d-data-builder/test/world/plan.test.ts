import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { pc164 } from '3d-data-builder/install/layout';
import { preview } from '3d-data-builder/world';

test('planning a texture or a partial pack does not read the client or schedule unrelated stages', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'world-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const identity = 'd'.repeat(64);
  await mkdir(join(root, 'clients'));
  await writeFile(
    join(root, 'clients', identity + '.json'),
    JSON.stringify({
      identity,
      source: pc164,
      version: 'dev',
      stamp: 'offline',
      platform: 'PC',
      config: join(root, 'missing'),
    }),
  );
  const input = { root, game: 'dev' };
  const texture = await preview({ ...input, target: 'texture', asset: '0x123' });
  assert.deepEqual(
    texture.stages.map((s) => s.name),
    ['texture'],
  );
  const pack = { ...input, target: 'pack' as const, scene: 'map01' };
  const partial = await preview({ ...pack, level: 'map01_lv003' });
  assert.deepEqual(
    partial.stages.map((s) => s.name),
    ['pack'],
  );
  assert.notEqual(partial.stages[0].key, (await preview(pack)).stages[0].key);
  assert.equal(
    (await preview({ ...pack, jobs: 4 })).stages[0].key,
    (await preview(pack)).stages[0].key,
  );
  await assert.rejects(preview({ ...pack, scene: '../map01' }), /scene/);
});

test('correcting an unprofiled model layout only invalidates consumers of model rows', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'world-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const identity = 'd'.repeat(64);
  await mkdir(join(root, 'clients'));
  async function plan(modelBytes: number) {
    await writeFile(
      join(root, 'clients', identity + '.json'),
      JSON.stringify({
        identity,
        modelBytes,
        source: { buildGuid: 'custom', contentHash: 'custom' },
        version: 'dev',
        stamp: 'offline',
        platform: 'PC',
        config: join(root, 'missing'),
      }),
    );
    const input = { root, game: identity };
    const box = await preview({ ...input, target: 'pack', scene: 'map01' });
    const texture = await preview({ ...input, target: 'texture', asset: '0x123' });
    return { box: box.stages[0].key, texture: texture.stages[0].key };
  }
  const first = await plan(104);
  const corrected = await plan(96);
  assert.notEqual(first.box, corrected.box);
  assert.equal(first.texture, corrected.texture);
});
