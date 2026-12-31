import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { rangeCache, inspect, build, clean, lease, plan } from '#@/src/cache.ts';

test('a failed preparation publishes nothing, existing snapshots survive and live readers exclude cleanup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const step = { kind: 'catalog' as const, inputs: { scene: 'map01' }, budget: 1024 };
  const first = await build(root, step, (dir) => writeFile(join(dir, 'facts'), 'first'));
  const changed = { ...step, inputs: { scene: 'map02' } };
  await assert.rejects(
    build(root, changed, async (dir) => {
      await writeFile(join(dir, 'facts'), 'incomplete');
      throw Error('interrupted');
    }),
    /interrupted/,
  );
  assert.equal((await plan(root, changed)).hit, false);
  assert.equal((await plan(root, step)).hit, true);
  const release = await lease(root);
  try {
    await assert.rejects(clean(root, true), /in use/);
    const during = await clean(root, false);
    assert.equal(during.objects.length, 0);
    assert.match(during.protectedItems[0].protectedBy ?? '', /Active/);
  } finally {
    release();
  }
  await symlink(first.directory, join(root, 'objects', 'f'.repeat(64)));
  assert.equal((await clean(root, false)).objects.length, 1);
  assert.equal(await readFile(join(first.directory, 'facts'), 'utf8'), 'first');
  assert.equal((await clean(root, true)).objects.length, 1);
  assert.equal((await plan(root, step)).hit, false);
});

test('two processes publish one snapshot and cleanup respects pins and foreign files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = `
 import {build} from './src/cache.ts'
 import {writeFile} from 'node:fs/promises'
 import {join} from 'node:path'
 import {setTimeout} from 'node:timers/promises'
 const result=await build(process.argv[1],{kind:'physics',inputs:{client:'a'},budget:128},async dir=>{
 await setTimeout(200)
 await writeFile(join(dir,'ground.bin'),String(process.pid))
 })
 console.log(JSON.stringify(result))
 `;
  const run = async () =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, ['--input-type=module', '-e', command, root], {
          cwd: join(import.meta.dirname, '..'),
        })
      ).stdout,
    );
  const pair = await Promise.all([run(), run()]);
  assert.equal(pair.filter((it) => it.hit).length, 1);
  const [item] = pair;
  const other = await build(
    root,
    { kind: 'physics', inputs: { client: 'b' }, budget: 128 },
    (dir) => writeFile(join(dir, 'ground.bin'), 'other'),
  );
  await mkdir(join(root, 'pins'));
  await writeFile(join(root, 'pins', item.key), '');
  await writeFile(join(other.directory, 'private'), 'keep');
  assert.equal((await clean(root, true)).objects.length, 0);
  await inspect(item.directory, item.key, true);
  await writeFile(join(other.directory, 'ground.bin'), 'error');
  await assert.rejects(inspect(other.directory, other.key, true), /Damaged/);
  await rm(join(other.directory, 'private'));
  await writeFile(join(other.directory, 'ground.bin'), '');
  assert.equal((await clean(root, true, other.key)).objects.length, 1);
  await inspect(item.directory, item.key, true);
  await assert.rejects(
    build(
      root,
      { kind: 'physics', inputs: { client: 'c' }, budget: Number.MAX_SAFE_INTEGER },
      async () => assert.fail(),
    ),
    /Insufficient/,
  );
});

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
