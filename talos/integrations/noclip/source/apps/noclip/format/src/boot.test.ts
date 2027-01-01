import assert from 'node:assert/strict';
import { it } from 'node:test';

import { decodeBlobTable, encodeBlobTable, type BlobRecord } from './blob-table.ts';
import { BlobCodec, BlobKind } from './blobs.ts';
import { bootColumns, restoreBootOffsets, validateBoot } from './boot.ts';
import { applyColourLayer, type ColourLayer } from './colour-layer.ts';
import { decodeTextureTable, encodeTextureTable } from './texture-table.ts';
import { decodeGeometryIndex, encodeGeometryIndex } from './geometry-table.ts';

const member = (archive: number, offset: number, length: number): BlobRecord => ({
	archive,
	offset,
	length,
	rawLength: length,
	kind: BlobKind.Texture,
	codec: BlobCodec.None,
});

it('restores interleaved shards with repeated members and signed rank deltas', () => {
	// archive one visits rank 1, 0, 1. the shared second member starts after padding.
	const packed = [member(1, 2, 7), member(2, 0, 13), member(1, 3, 19), member(1, 0, 7)];
	const bytes = encodeBlobTable(packed);
	const columns = bootColumns(bytes, 'pack');
	const records = decodeBlobTable(bootColumns(columns, 'unpack'));
	assert.deepEqual(records, packed);
	restoreBootOffsets(records);
	assert.deepEqual(
		records.map((row) => row.offset),
		[32, 0, 0, 32],
	);
	assert.throws(() => restoreBootOffsets([member(0, 2, 5), member(0, 1, 5)]), /missing/);
	assert.throws(() => restoreBootOffsets([member(0, 0, 5), member(0, 1, 7)]), /length/);
});

it('restores ranks alongside sparse scene references without reading another scene’s members', () => {
	const info = validateBoot({ version: 2, coreSha256: 'x', sparse: [2] }, 'x');
	const blobs = [member(2, 80, 7), member(1, 0, 3), member(2, 16, 5), member(1, 0, 8), member(2, 80, 7)];
	restoreBootOffsets(blobs, info.sparse);
	assert.deepEqual(blobs.map((b) => b.offset), [80, 0, 16, 16, 80]);
	for (const sparse of [[], [0], [1, 1], [-2], [2.5]]) {
		assert.throws(() => validateBoot({ ...info, sparse }, 'x'), /sparse/);
	}
	assert.throws(() => validateBoot({ ...info, version: 1 }, 'x'), /sparse/);
	assert.throws(() => restoreBootOffsets([], [2]), /unbound/);
	assert.throws(() => restoreBootOffsets([member(2, 1, 5)], [2]), /sparse/);
	assert.throws(() => restoreBootOffsets([member(2, 16, 5), member(2, 16, 7)], [2]), /sparse/);
	assert.throws(() => restoreBootOffsets([member(2, 0, 20), member(2, 16, 7)], [2]), /sparse/);
});

it('preserves empty geometry entries across unsigned delta wraparound', () => {
	const ids = [null, 2, 17, 0, null, 3];
	const index = decodeGeometryIndex(encodeGeometryIndex({ count: ids.length, blob: (id) => ids[id] }));
	assert.deepEqual(
		ids.map((_, id) => index.blob(id)),
		ids,
	);
	assert.equal(index.blob(index.count), null);
	assert.throws(() => decodeGeometryIndex(new Uint8Array(5)), /truncated/);
});

it('binds colour variants to exact piece offsets without changing native blob ids or mask formats', () => {
	const layer: ColourLayer = {
		name: 'assets/colour-0123456789abcdef.czar', size: 96, dataOffset: 32, sha256: 'a'.repeat(64),
		records: [[0, 17, 32]],
	};
	const makeTable = (format: string) => decodeTextureTable(encodeTextureTable([{
		addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
		magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 1, mipBias: 0,
	}], [{
		status: 'ready', width: 8, height: 8, depthOrArrayLayers: 1, kind: '2d', format,
		mipCount: 4, sampler: 0,
		pieces: [{ blob: 1, firstLevel: 1, levelCount: 3 }, { blob: 0, firstLevel: 0, levelCount: 1 }],
	}]));
	const blobs = [member(1, 0, 41), member(1, 48, 30)];
	assert.throws(() => applyColourLayer(layer, 2, makeTable('bc7-rgba-unorm'), blobs));
	const textures = makeTable('bc7-rgba-unorm-srgb');
	applyColourLayer(layer, 2, textures, blobs);
	assert.deepEqual(blobs.map(b => [b.archive, b.offset, b.rawLength]), [[2, 32, 256], [2, 0, 84]]);
	assert.equal(textures.pieceBlob(0, 0), 1);
	const masks = makeTable('bc7-rgba-unorm');
	const maskBlobs = [member(1, 0, 41), member(1, 48, 30)];
	applyColourLayer({ ...layer, redOnly: [0] }, 3, masks, maskBlobs, 'surfaces');
	assert.deepEqual(maskBlobs.map(b => b.rawLength), [64, 21]);
	const packed = decodeTextureTable(encodeTextureTable(masks.samplers, [masks.entry(0)!]));
	const mask = packed.entry(0);
	assert.ok(mask?.status === 'ready');
	assert.equal(mask.format, 'r8unorm');
	assert.equal(mask.authoredMips, true);
	assert.throws(() => applyColourLayer({ ...layer, redOnly: [0] }, 2, makeTable('bc7-rgba-unorm-srgb'), blobs));
	assert.throws(() => applyColourLayer({ ...layer, redOnly: [9] }, 2, makeTable('bc7-rgba-unorm'), maskBlobs, 'surfaces'));
	const linear = makeTable('bc7-rgba-unorm');
	const splat = { layers: [], textureSize: 4, textureLevels: 3, diffuse: [3, 3], normal: [2, 2] };
	const terrain = { ...member(1, 80, 48), kind: BlobKind.TerrainLayer };
	const maps = [...blobs, terrain, terrain];
	applyColourLayer({ ...layer, records: [[1, 64]] }, 3, linear, maps, 'surfaces', splat);
	assert.equal(maps[2].rawLength, 84);
	assert.equal(maps[3], terrain);
	assert.equal(maps[2].archive, 3);
	assert.throws(() => applyColourLayer(layer, 3, linear, maps, 'probes'), /format/);
	assert.throws(() => applyColourLayer({ ...layer, records: [[1, 64]] }, 3, linear, maps, 'surfaces',
		{ ...splat, diffuse: [2] }), /terrain/);
	assert.throws(() => validateBoot({ version: 1, coreSha256: 'x', colours: { ...layer, name: '../x' } }, 'x'));
});

it('rejects a stale boot binding and nested reads outside the named layer', () => {
	const coreSha256 = 'a'.repeat(64);
	const layer = {
		name: 'assets/coarse-0123456789abcdef.czar',
		dataOffset: 32,
		size: 64,
		sha256: 'b'.repeat(64),
	};
	const particles = { offset: 32, length: 32, sha256: 'c'.repeat(64) };
	const info = { version: 1, coreSha256, layer, particles };
	assert.deepEqual(validateBoot(info, coreSha256), info);
	assert.throws(() => validateBoot(info, 'e'.repeat(64)), /binding/);
	assert.throws(
		() => validateBoot({ ...info, layer: { ...layer, name: '../' + layer.name } }, coreSha256),
		/layer/,
	);
	assert.throws(
		() => validateBoot({ ...info, particles: { ...particles, offset: 33 } }, coreSha256),
		/range/,
	);
});
