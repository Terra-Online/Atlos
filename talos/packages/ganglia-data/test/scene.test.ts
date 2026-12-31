import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MissingBlock, openSceneLoader } from '@opendfieldmap/ganglia-data/loader';
import { writeScenePack } from '@opendfieldmap/ganglia-data/scene-pack';

import { verifyBlocks } from '#@/src/prepare.ts';

test('a missing tile or damaged block is never an empty terrain result', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ganglia-window-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = { buildGuid: 'client', contentHash: 'content' };
  await writeScenePack(
    dir,
    {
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
    },
    async (append) =>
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
