import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertWorldBuild, sourceDigest } from './world-source.mjs';

test('World rejects changed delivery files, unpublished shader edits and missing source receipts', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'world-renderer-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src/shaders'), { recursive: true });
    const file = join(root, 'src/shaders/material.wgsl');
    await writeFile(file, 'first shader');
    const current = () => sourceDigest(root, ['src']);
    const renderer = await current();
    const files = { 'index.html': 'a' };
    const receipt = { app: 'world', renderer, files };
    assertWorldBuild(receipt, renderer, files);
    assert.throws(() => assertWorldBuild(receipt, renderer, { 'index.html': 'b' }), /rebuild/);
    assert.throws(() => assertWorldBuild({ app: 'world', files }, renderer, files), /rebuild/);
    await writeFile(file, 'different shader');
    const changed = await current();
    assert.throws(() => assertWorldBuild(receipt, changed, files), /rebuild/);
});
