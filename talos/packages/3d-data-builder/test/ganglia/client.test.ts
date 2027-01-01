import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { candidate } from '3d-data-builder/client/install';
import { pc164, select } from '3d-data-builder/ganglia/client';

test('a version label cannot bypass compatibility checks or a changed installation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ganglia-clients-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'clients');
  await mkdir(dir);
  const config = join(root, 'config');
  await writeFile(config, JSON.stringify({ gameData: join(root, 'client') }));
  for (const name of [
    'StreamingAssets/VFS/test.blc',
    'il2cpp_data/Metadata/global-metadata.dat',
    '../GameAssembly.dll',
  ]) {
    await mkdir(join(root, 'client', name, '..'), { recursive: true });
    await writeFile(join(root, 'client', name), 'changed');
  }
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64);
  for (const identity of [a, b])
    await writeFile(
      join(dir, identity + '.json'),
      JSON.stringify({
        identity,
        version: '1.6.4',
        platform: 'PC',
        stamp: 'before',
        config,
        source: identity === a ? pc164 : { ...pc164, contentHash: 'other' },
      }),
    );
  await assert.rejects(select(root, '1.6.4'), /Ambiguous/);
  await assert.rejects(select(root, a), /installation changed/);
  await assert.rejects(select(root, b), /Unverified/);
  await writeFile(config, '{"token":"secret"');
  await assert.rejects(select(root, a), /Invalid private configuration/);
  await assert.rejects(candidate(config), /Invalid launcher response/);
});
