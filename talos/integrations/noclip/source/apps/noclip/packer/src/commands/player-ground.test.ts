import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deserialize } from 'node:v8';

import { encodeCollision, run } from '@opendfieldmap/ganglia-data/extractor/commands/player-ground';

const args = (bounds: string, cellSize = '0.15') => [
	'map01',
	`--bounds=${bounds}`,
	'--scene-state',
	'0',
	'--area',
	'0',
	'--movement-settings',
	'unused.json',
	'--collision-output',
	'unused-collision.json',
	'-o',
	'unused-ground.json',
	'--cell-size',
	cellSize,
];

test('rejects unbounded source-cell loops before reading installation inputs', async () => {
	await assert.rejects(run(args('1e24,0,2e24,10')), /collision cell budget/);
	await assert.rejects(run(args('0,0,100000,100000')), /collision cell budget/);
});

test('rejects invalid voxel resolution and excessive tile work before extraction', async () => {
	await assert.rejects(run(args('0,0,10,10', '0')), /resolution or tile budget/);
	await assert.rejects(run(args('0,0,100,100', '0.0001')), /resolution or tile budget/);
	await assert.rejects(run([...args('0,0,10,10'), '--collision-format=unsupported']), /invalid collision format/);
});

test('local v8 collision snapshots retain float64 coordinates, uint32 indices and exporter metadata', () => {
	const value = {
		positions: [-0, Math.PI, 1 + Number.EPSILON, 2 ** 40 + 0.125, -(2 ** 40) - 0.5, Number.MIN_VALUE, 1, 2, 3],
		indices: [2, 0, 1],
		scene: 'scene', source: { buildGuid: 'build', contentHash: 'content' },
		selection: { sceneState: 0, area: 0, solidsOnly: true },
		coverage: { complete: false }, records: [{ first: 0, count: 1, walkable: false }],
		exclusions: [], options: { profile: { radius: 0.25, height: 1 }, bounds: { min: [0, 0], max: [10, 10] } },
		exportRevision: 2, generator: 'generator', absent: [{ x: 1, z: 2 }],
	};
	assert.equal(encodeCollision(value), JSON.stringify(value));
	const encoded = encodeCollision(value, 'v8');
	assert.ok(Buffer.isBuffer(encoded));
	const decoded = deserialize(encoded);
	assert.ok(decoded.positions instanceof Float64Array);
	assert.ok(decoded.indices instanceof Uint32Array);
	assert.deepEqual(Array.from(decoded.positions), value.positions);
	assert.deepEqual(Array.from(decoded.indices), value.indices);
	assert.deepEqual({ ...decoded, positions: value.positions, indices: value.indices }, value);
	assert.throws(() => encodeCollision({ ...value, indices: [2 ** 32, 0, 1] }, 'v8'), /invalid collision/);
	assert.throws(() => encodeCollision({ ...value, indices: [0.5, 0, 1] }, 'v8'), /invalid collision/);
	const invalid = { ...value, positions: [...value.positions] };
	Object.assign(invalid.positions, { 0: false });
	assert.throws(() => encodeCollision(invalid, 'v8'), /invalid collision/);
});
