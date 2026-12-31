import assert from 'node:assert/strict';
import { it } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';

import {
	CLOTH_META_RECORD_BYTES,
	CLOTH_NODE_RECORD_BYTES,
	CLOTH_PAIR_RECORD_BYTES,
	clothOffsets,
	decodeClothDataBlob,
} from '@endfield/noclip-format/cloth';

import { splitCloth } from './cloth-pages.ts';

it('keeps shared cloth constraints and absolute skeleton offsets across independent pages', () => {
	const meta = new Uint8Array(CLOTH_META_RECORD_BYTES * 3);
	// the first two cloths share a simulation group. the third group starts at
	// node 5, batch word 2 and cache word 4, even if it arrives first.
	const offsets = new DataView(meta.buffer, 2 * CLOTH_META_RECORD_BYTES + 32);
	offsets.setUint32(0, 5, true);
	offsets.setUint32(4, 2, true);
	offsets.setUint32(8, 4, true);
	const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);
	const original = {
		clothCount: 3,
		nodeCount: 9,
		batchVec4Count: 3,
		cacheVec4Count: 5,
		meta,
		nodes: bytes(9 * CLOTH_NODE_RECORD_BYTES),
		batches: bytes(3 * CLOTH_PAIR_RECORD_BYTES),
		cache: bytes(5 * CLOTH_PAIR_RECORD_BYTES),
	};
	const pieces = splitCloth(original);
	assert.deepEqual(
		pieces.map((p) => p.first),
		[0, 2],
	);
	const pages = pieces.map((p) => decodeClothDataBlob(zstdDecompressSync(p.data)));
	assert.deepEqual(clothOffsets(pages[1].meta, 0), { node: 5, batch: 1, cache: 2 });
	for (const field of ['meta', 'nodes', 'batches', 'cache'] as const) {
		assert.ok(Buffer.concat(pages.map((page) => page[field])).equals(original[field]));
	}
	offsets.setUint32(4, 1, true);
	assert.throws(() => splitCloth(original), /offsets/);
});
