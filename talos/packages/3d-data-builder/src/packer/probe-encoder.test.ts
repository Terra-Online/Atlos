import assert from 'node:assert/strict';
import { it } from 'node:test';

import { AvifTextureMode, parseAvifTexture } from '@endfield/noclip-format/avif-texture';

import { encodeProbe } from './optimize-package.ts';

const shape = { width: 8, height: 8, slices: 6, levelCount: 4 };

it('keeps six faces and every authored roughness level, including sub-block tail levels', async () => {
	// BC6H mode 10 with zero interpolation indices reads the first endpoint.
	// Rotate which primary is present in each mip and increase its strength by face.
	const raw = Buffer.alloc(6 * 16 * (4 + 1 + 1 + 1));
	let offset = 0;
	for (let mip = 0; mip < 4; mip++) {
		for (let face = 0; face < 6; face++) {
			for (let block = 0; block < (mip === 0 ? 4 : 1); block++) {
				raw.writeBigUInt64LE(3n | (BigInt(400 + 24 * face) << BigInt(5 + (mip % 3) * 10)), offset);
				offset += 16;
			}
		}
	}
	const result = await encodeProbe(
		raw,
		shape,
		{
			async encode(job) {
				assert.equal(job.width, 8);
				assert.equal(job.totalHeight, 48);
				return Buffer.from(job.pixels);
			},
		},
		66,
		8,
	);
	const parsed = parseAvifTexture(result);
	assert.equal(parsed.mode, AvifTextureMode.HdrLogRgb);
	assert.equal(parsed.slices, shape.slices);
	assert.equal(parsed.levelCount, shape.levelCount);
	for (const [index, level] of parsed.levels.entries()) {
		const stride = (shape.width >> index) ** 2 * 3;
		assert.equal(level.kind, index === 0 ? 1 : 0);
		assert.equal(level.data.length, stride * shape.slices);
		let last = 0;
		for (let face = 0; face < shape.slices; face++) {
			const start = face * stride;
			const value = level.data[start + (index % 3)];
			assert.ok(value > last);
			for (let i = 0; i < stride; i++) {
				assert.equal(level.data[start + i], i % 3 === index % 3 ? value : 0);
			}
			last = value;
		}
	}
});

it('rejects missing faces and malformed block lengths before emitting the piece', async () => {
	const tiny = { width: 1, height: 1, slices: 6, levelCount: 1 };
	const worker = {
		async encode(): Promise<Buffer> {
			throw new Error('unexpected AVIF');
		},
	};
	await assert.rejects(encodeProbe(new Uint8Array(96), { ...tiny, slices: 5 }, worker, 66, 8), /dimensions/);
	await assert.rejects(encodeProbe(new Uint8Array(95), tiny, worker, 66, 8), /truncated/);
	await assert.rejects(encodeProbe(new Uint8Array(97), tiny, worker, 66, 8), /trailing/);
});
