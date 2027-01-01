import assert from 'node:assert/strict';
import test from 'node:test';

import { modelStride, pc164 } from './layout.ts';

test('only a matching PC build can select a dynamic scene layout', () => {
	const source = { guid: pc164.buildGuid, contentHash: pc164.contentHash };
	assert.equal(modelStride(source), 96);
	assert.throws(() => modelStride(source, { contentHash: source.contentHash, bytes: 104 }), /conflict/);
	const other = { guid: 'other', contentHash: 'other' };
	assert.throws(() => modelStride(other), /Unknown/);
	assert.throws(() => modelStride(other, { contentHash: source.contentHash, bytes: 104 }), /conflict/);
	assert.equal(modelStride(other, { contentHash: 'other', bytes: 104 }), 104);
});
