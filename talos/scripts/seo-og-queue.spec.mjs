import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { enqueueSeoOgPublishChanges, readSeoOgPublishQueue, SEO_OG_OBJECT_PATTERN, staleSeoOgTokens } from './seo-og-publish-queue.js';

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
    assert.deepEqual(staleSeoOgTokens(
      ['0000Vuq', '0000Vur', 'region-ES', 'region-WL', 'sub-WL_11'],
      new Set(['0000Vuq']),
      queue.entries,
    ), ['0000Vur', 'region-ES']);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('sub-ES_1'), true);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('layer-sub-WL_11'), true);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('satellite-region-WL'), true);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('layer-0000Vuq'), false);
    assert.equal(SEO_OG_OBJECT_PATTERN.test('not-a-region'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
