import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';
import type { ReadyTexture } from '@endfield/noclip-format/textures';
import { limitMaterialMips, trimUnusedMaps } from './valley-materials.ts';

const image: ReadyTexture = {
	status: 'ready', kind: '2d', format: 'bc7-rgba-unorm-srgb', width: 4096, height: 2048,
	depthOrArrayLayers: 1, mipCount: 13, sampler: 0,
	pieces: [
		{ blob: 0, firstLevel: 3, levelCount: 10 },
		{ blob: 1, firstLevel: 2, levelCount: 1 },
		{ blob: 2, firstLevel: 1, levelCount: 1 },
		{ blob: 3, firstLevel: 0, levelCount: 1 },
	],
};
const fixture = (entries: ReadyTexture[]) => {
	const table = decodeTextureTable(encodeTextureTable([{
		addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
		magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 1, mipBias: 0,
	}], entries));
	const blobs: BlobRecord[] = image.pieces.map(({ blob }) => ({
		kind: BlobKind.Texture, codec: BlobCodec.Zstd, archive: 1, offset: blob * 128,
		length: 64 + blob, rawLength: 2 ** (18 + 2 * blob),
	}));
	return { table, blobs };
};

it('keeps authored Valley mip payloads, rebases the tail, and retains ids for boot offsets', () => {
	const { table, blobs } = fixture([image]);
	const [tail, top] = structuredClone(blobs);
	limitMaterialMips(table, blobs, new Set([0]));
	assert.deepEqual(table.entry(0), {
		...image, width: 1024, height: 512, mipCount: 11, droppedMips: 2,
		pieces: [{ blob: 0, firstLevel: 1, levelCount: 10 }, { blob: 1, firstLevel: 0, levelCount: 1 }],
	});
	assert.deepEqual(blobs, [tail, top, top, top]);
});

it('does not reassign a shared mip or remove an entire packed tail', () => {
	for (const input of [[image, image], [{ ...image, pieces: [{ blob: 0, firstLevel: 0, levelCount: 13 }] }]]) {
		const { table, blobs } = fixture(input);
		const before = structuredClone(blobs);
		limitMaterialMips(table, blobs, new Set([0]));
		assert.deepEqual(table.entry(0), input[0]);
		assert.deepEqual(blobs, before);
	}
});

it('retains active and externally bound maps and only compacts unreferenced 2D mip chains', () => {
	const source = {
		...image, width: 2048, height: 1024, mipCount: 12,
		pieces: [{ blob: 0, firstLevel: 3, levelCount: 9 }, ...image.pieces.slice(1)],
	};
	const { table, blobs } = fixture([source]);
	trimUnusedMaps(table, blobs, new Set([0]), { entries: [] });
	assert.deepEqual(table.entry(0), source);
	trimUnusedMaps(table, blobs, new Set(), { entries: [{
		status: 'ready', cull: 'back', renderQueue: 2000, gaps: [],
		surface: { kind: 'transparentDepthOnly' },
		motion: { duration: 1, tracks: [{ path: ['alpha'], values: [0, 1] }] },
	}] });
	assert.deepEqual(table.entry(0), source);
	trimUnusedMaps(table, blobs, new Set(), { entries: [] });
	assert.deepEqual(table.entry(0), {
		...source, width: 256, height: 128, mipCount: 9, droppedMips: 3,
		pieces: [{ blob: 0, firstLevel: 0, levelCount: 9 }],
	});
});

it('skips orphan pruning if animation blobs could refer to textures', () => {
	const source = {
		...image, width: 2048, height: 1024, mipCount: 12,
		pieces: [{ blob: 0, firstLevel: 3, levelCount: 9 }, ...image.pieces.slice(1)],
	};
	const { table, blobs } = fixture([source]);
	blobs.push({ ...blobs[0], kind: BlobKind.Animation });
	trimUnusedMaps(table, blobs, new Set(), { entries: [] });
	assert.deepEqual(table.entry(0), source);
});
