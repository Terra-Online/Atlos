import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { rangeCache } from '3d-data-builder/client/storage';
import { inspect, clean } from '3d-data-builder/ganglia/cache';

import { build } from './legacy.ts';

test('only an explicit download selection reclaims owned ranges', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-ranges-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = 'b'.repeat(64);
  const ranges = await rangeCache(root, key);
  await writeFile(join(ranges, key, '0-32-10'), '0123456789');
  const plan = await clean(root, true);
  assert.equal(plan.objects.length, 0);
  assert.match(plan.protectedItems[0].protectedBy ?? '', /download/);
  const file = join(ranges, key, 'unmanaged');
  await writeFile(file, 'private');
  assert.equal((await clean(root, true, key)).objects.length, 0);
  await rm(file);
  assert.equal((await clean(root, true, key)).objects.length, 1);
  await assert.rejects(readFile(join(ranges, key, '0-32-10')), { code: 'ENOENT' });
});

test('CLI previews and JSON cleanup apply the same key selection', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-clean-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const create = (scene: string) =>
    build(root, { kind: 'catalog', inputs: { scene }, budget: 128 }, (dir) =>
      writeFile(join(dir, 'catalog.json'), '{}'),
    );
  const selected = await create('map01'),
    other = await create('map02');
  const run = async (...args: string[]) =>
    (
      await promisify(execFile)(
        process.execPath,
        ['scripts/ganglia/cli.ts', 'clean', '--key', selected.key, ...args],
        {
          cwd: join(import.meta.dirname, '../..'),
          env: { ...process.env, GANGLIA_HOME: root },
        },
      )
    ).stdout;
  const preview = await run('--dry-run');
  assert.match(preview, /map01/);
  assert.doesNotMatch(preview, /map02/);
  await inspect(selected.directory, selected.key);
  const applied = JSON.parse(await run('--json', '--apply'));
  assert.equal(applied.objects.length, 1);
  assert.equal(applied.objects[0].key, selected.key);
  await assert.rejects(readFile(join(selected.directory, 'catalog.json')), { code: 'ENOENT' });
  await inspect(other.directory, other.key);
});
