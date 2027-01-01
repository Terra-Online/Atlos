import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { registered, unchanged } from '3d-data-builder/client';

test('resolve exact offline builds without inspecting the install or picking between duplicate labels', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'game-registration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'clients');
  await mkdir(dir);
  const keys = ['a'.repeat(64), 'b'.repeat(64)];
  for (const identity of keys)
    await writeFile(
      join(dir, identity + '.json'),
      JSON.stringify({
        version: 'dev',
        identity,
        platform: 'PC',
        stamp: 'offline',
        config: join(root, 'missing'),
        source: { buildGuid: 'pc', contentHash: identity },
      }),
    );
  await assert.rejects(registered(root, 'dev'), /Ambiguous/);
  const chosen = await registered(root, keys[0]);
  assert.equal(chosen.source.contentHash, keys[0]);
  await assert.rejects(unchanged(chosen), /ENOENT|installation/i);
});
