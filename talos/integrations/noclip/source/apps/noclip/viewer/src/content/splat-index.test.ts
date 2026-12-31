import assert from 'node:assert/strict';
import { it } from 'node:test';

import { TERRAIN_SPLAT_CELLS as cells, TERRAIN_SURFACE_TEXELS as side } from '@endfield/noclip-format/terrain';

import { splatIndex } from './splat-index.ts';

it('keeps a one-texel contribution across both edges and retains residual layers independently of water', () => {
	const index = Uint8Array.from({ length: cells * cells * 4 }, (_, i) => (i % 4) + 1);
	const control = new Uint8Array(4 * side * side + 3).subarray(3);
	const page = { cells, side, index, control, tint: new Uint8Array(0) };
	control[(18 * side + 18) * 4] = 1;
	control[(16 * side + 16) * 4 + 1] = 128;
	control[(2 * side + 2) * 4 + 3] = 255;
	control[((side - 2) * side + side - 2) * 4 + 2] = 1;
	const result = splatIndex(page);
	assert.deepEqual([...result.subarray(0, 8)], [1, 2, 4, 4, 1, 4, 4, 4]);
	assert.deepEqual([...result.subarray(-4)], [4, 4, 3, 4]);
	assert.deepEqual([...index.subarray(0, 4)], [1, 2, 3, 4]);
	assert.deepEqual(splatIndex({ ...page, side: 1 }), index);
});
