import assert from 'node:assert/strict';
import { it } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { decodeBc7, splitBc7 } from './bc7-planes.ts';
import { probePlanes } from './probe-planes.ts';

it('round-trips every bit in all eight BC7 modes, even from a sliced range', () => {
	const input = Buffer.alloc(16 * 8 * 128);
	for (let i = 0; i < input.length / 16; i++) {
		const mode = i % 8;
		const bit = i >>> 3;
		input[i * 16] = 1 << mode;
		if (bit > mode) input[i * 16 + (bit >>> 3)] |= 1 << (bit & 7);
	}
	const planes = splitBc7(input);
	assert(planes);
	const data = Buffer.concat([Buffer.alloc(7), zstdCompressSync(planes)]);
	data.writeUInt32LE(planes.length, 3);
	const read = (bytes: Uint8Array, length: number) => zstdDecompressSync(bytes, { maxOutputLength: length });
	assert.deepEqual(Buffer.from(decodeBc7(data.subarray(3), input.length, read)), input);
});

it('retains reserved blocks and prevents invalid planes from sizing a decode', () => {
	assert.equal(splitBc7(new Uint8Array(16)), null);
	assert.equal(splitBc7(new Uint8Array(15)), null);
	const bytes = Buffer.alloc(5);
	bytes.writeUInt32LE(0xffffffff);
	assert.throws(() => decodeBc7(bytes, 16, () => assert.fail()), /plane size/);
	bytes.writeUInt32LE(18);
	assert.throws(() => decodeBc7(bytes, 16, () => new Uint8Array(18).fill(8)), /mode/);
	assert.throws(() => decodeBc7(bytes, 16, () => new Uint8Array(18)), /inconsistent/);
});

it('keeps probe deltas, modulo wraps and a partial last row reversible', () => {
	const cell = Uint8Array.from({ length: 413 }, (_, i) => (i * 71) ^ (i >>> 3));
	for (const stride of [4, 16]) {
		assert.deepEqual(probePlanes(probePlanes(cell, stride, false), stride, true), cell);
	}
	assert.throws(() => probePlanes(cell, 0, true), /stride/);
});
