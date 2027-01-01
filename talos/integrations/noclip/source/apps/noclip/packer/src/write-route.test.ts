import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { routeWriter } from './write-route.ts';

test('concurrent candidate writes preserve publication order', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'noclip-route-writer-'));
	try {
		const output = join(directory, 'route.json');
		const write = routeWriter(output, []);
		const candidate = {
			status: 'candidate',
			optimizing: true,
			route: { points: Array.from({ length: 2000 }, (_, i) => [i, i + 1, i + 2]) },
		};
		const final = { status: 'candidate', optimizing: false, route: { points: [[0, 0, 0]] } };
		await Promise.all([...Array.from({ length: 8 }, () => write(candidate)), write(final)]);
		assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), final);
		assert.deepEqual(await readdir(directory), ['route.json']);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
