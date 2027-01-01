import assert from 'node:assert/strict';
import { it } from 'node:test';

import { BlobKind } from '@endfield/noclip-format/blobs';

import { orderForEviction } from './eviction-order.ts';

it('preserves the full eviction order through the last needed byte, including biased ties', () => {
	const items = Array.from({ length: 1500 }, (_, blob) => ({
		blob,
		kind: blob % 3 ? BlobKind.Texture : BlobKind.Geometry,
		coarseTexture: blob % 3 === 1,
		usedFrame: (blob * 7 % 23) * 120,
		resident: { bytes: (blob % 4) * 64 },
		priority: blob % 5,
	}));
	const created = Int32Array.from(items, ({ blob }) => items.length - blob);
	const score = (item: typeof items[number]) =>
		item.usedFrame + (item.kind === BlobKind.Geometry ? 600 : item.coarseTexture ? 120 : 0);
	const all = items.toSorted((a, b) => score(a) - score(b) ||
		b.resident.bytes - a.resident.bytes || a.priority - b.priority || created[a.blob] - created[b.blob]);
	for (const needed of [1, 192, 193, 32768, 1e9]) {
		const candidates = items.slice();
		orderForEviction(candidates, needed, created);
		let n = 0;
		let bytes = 0;
		while (bytes < needed && n < all.length) bytes += all[n++].resident.bytes;
		assert.deepEqual(candidates.slice(0, n), all.slice(0, n));
	}
});
