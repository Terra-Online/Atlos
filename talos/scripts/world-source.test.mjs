import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertWorldBuild, rendererIdentity, routeIdentity, sourceDigest } from './world-source.mjs';

test('World receipts resolve their inputs in the installed workspace', async () => {
    const [renderer, routes] = await Promise.all([rendererIdentity(), routeIdentity()]);
    assert.match(renderer, /^[0-9a-f]{64}$/);
    assert.match(routes, /^[0-9a-f]{64}$/);
    assert.notEqual(renderer, routes);
});

test('World rejects changed delivery files, unpublished shader edits and missing source receipts', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'world-renderer-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src/shaders'), { recursive: true });
    const file = join(root, 'src/shaders/material.wgsl');
    await writeFile(file, 'first shader');
    const current = () => sourceDigest(root, ['src']);
    const renderer = await current();
    const files = { 'index.html': 'a' };
    const delivery = { release: 'a', materialized: true };
    const receipt = { app: 'world', renderer, files, delivery };
    assertWorldBuild(receipt, renderer, files, delivery);
    assert.throws(() => assertWorldBuild(receipt, renderer, { 'index.html': 'b' }, delivery), /rebuild/);
    assert.throws(() => assertWorldBuild({ app: 'world', files, delivery }, renderer, files, delivery), /rebuild/);
    await mkdir(join(root, 'src/node_modules'));
    await writeFile(join(root, 'src/node_modules/ignored.ts'), 'local');
    assert.equal(await current(), renderer);
    await writeFile(file, 'different shader');
    const changed = await current();
    assert.throws(() => assertWorldBuild(receipt, changed, files, delivery), /rebuild/);
});
