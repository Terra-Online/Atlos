import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { enqueueSeoOgPublishChanges, readSeoOgPublishQueue, SEO_OG_OBJECT_PATTERN } from './seo-og-publish-queue.js';

test('region overview names share the point image publish queue', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlos-og-queue-'));
  try {
    await enqueueSeoOgPublishChanges(dir, {
      uploadTokens: ['0000Vuq', 'region-WL', 'sub-WL_11', 'region-wl', '../region-VL', 'sub-'],
      deleteTokens: ['region-ES'],
    });
    const queue = await readSeoOgPublishQueue(dir);
    assert.equal(queue.invalid, false);
    assert.deepEqual(Object.keys(queue.entries).sort(), ['0000Vuq', 'region-ES', 'region-WL', 'sub-WL_11']);
    assert.equal(queue.entries['region-WL'].action, 'upload');
    assert.equal(queue.entries['region-ES'].action, 'delete');
    assert.equal(SEO_OG_OBJECT_PATTERN.test('sub-ES_1'), true);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('not-a-region'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
