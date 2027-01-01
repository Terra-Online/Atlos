import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serialize } from 'node:v8';

import { createRouteCache, readRouteInput } from './route-cache.ts';

const inputs = async (directory: string, suffix = '') => {
	const files = {
		ground: join(directory, 'ground' + suffix),
		collision: join(directory, 'collision' + suffix),
		movement: join(directory, 'movement' + suffix),
	};
	await Promise.all(
		Object.values(files).map((path) =>
			writeFile(path, JSON.stringify({ value: path })),
		),
	);
	return files;
};

test('input changes invalidate decoded regions and reject reads from an older generation', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'route-cache-'));
	try {
		const files = await inputs(directory);
		const other = await inputs(directory, '-other');
		const cache = createRouteCache();
		const generation = await cache.begin(files);
		const value = await cache.read('ground', files.ground);
		assert.equal(await cache.read('ground', files.ground), value);
		await writeFile(files.ground, '{"value":"changed"}');
		await assert.rejects(
			cache.read('ground', files.ground),
			/changed after preparation/,
		);
		const next = await cache.begin(files);
		assert.notEqual(next, generation);
		assert.deepEqual(await cache.read('ground', files.ground), {
			value: 'changed',
		});
		await cache.begin(other);
		await cache.begin(files);
		assert.notEqual(await cache.read('ground', files.ground), value);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('oversized regions are decoded independently', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'route-cache-budget-'));
	try {
		const files = await inputs(directory);
		const disabled = createRouteCache(0);
		await disabled.begin(files);
		assert.notEqual(
			await disabled.read('ground', files.ground),
			await disabled.read('ground', files.ground),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('preserves binary collision precision through both route input readers', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'route-cache-binary-'));
	try {
		const files = { ...(await inputs(directory)), collision: join(directory, 'collision.bin') };
		const geometry = {
			positions: new Float64Array([0.123456789012345, 2, 3, 4, 5, 6, 7, 8, 9]),
			indices: new Uint32Array([0, 1, 2]),
		};
		await writeFile(files.collision, serialize(geometry));
		assert.deepEqual(await readRouteInput(files.collision), geometry);
		const cache = createRouteCache();
		await cache.begin(files);
		const decoded = await cache.read('collision', files.collision);
		assert.deepEqual(decoded, geometry);
		assert.equal(await cache.read('collision', files.collision), decoded);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
